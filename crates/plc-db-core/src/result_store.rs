use crate::{ColumnMeta, DatabaseEngine, DbError, DbResult, DbValue};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, BufWriter, Seek, SeekFrom, Write};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tempfile::NamedTempFile;
use tokio::sync::{Mutex, RwLock};
use uuid::Uuid;

/// Maximum rows kept directly in RAM per result buffer before spilling to an indexed
/// temporary JSONL file (U-02).
pub const DEFAULT_IN_MEMORY_ROW_CAP: usize = 25_000;

/// Approximate memory all result buffers together may keep in RAM. Rows beyond it
/// are spilled to disk, whatever their number: 25k wide rows can take gigabytes.
pub const DEFAULT_MEMORY_BUDGET_BYTES: usize = 512 * 1024 * 1024;

/// Safety net for buffers the UI never released (crashed tab, lost event):
/// beyond this many live results the least recently used one is dropped.
pub const MAX_LIVE_BUFFERS: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CellRange {
    pub r1: u32,
    pub c1: u32,
    pub r2: u32,
    pub c2: u32,
}

impl CellRange {
    pub fn normalized(&self) -> (usize, usize, usize, usize) {
        (
            self.r1.min(self.r2) as usize,
            self.c1.min(self.c2) as usize,
            self.r1.max(self.r2) as usize,
            self.c1.max(self.c2) as usize,
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum CopyFormat {
    Csv,
    Tsv,
    Json,
    Markdown,
    SqlInsert,
    SqlUpdate,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ResultRowsPage {
    pub result_id: String,
    pub offset: u32,
    pub rows: Vec<Vec<DbValue>>,
    pub total_loaded: u32,
    pub has_more: bool,
}

/// Dialect-specific quoting for "Copy as SQL". This crate knows nothing about SQL
/// dialects, so the caller passes in the two functions it needs.
#[derive(Clone, Copy)]
pub struct SqlCopyStyle {
    pub quote_ident: fn(DatabaseEngine, &str) -> String,
    pub literal: fn(DatabaseEngine, &DbValue) -> String,
    pub engine: DatabaseEngine,
}

impl SqlCopyStyle {
    fn ident(&self, name: &str) -> String {
        (self.quote_ident)(self.engine, name)
    }

    /// Quotes an optionally schema-qualified table reference (`schema.table` -> `"schema"."table"`, P1-03).
    fn table_ref(&self, raw: &str) -> String {
        if let Some((schema, table)) = raw.split_once('.') {
            if !schema.is_empty() && !table.is_empty() && !table.contains('.') {
                return format!("{}.{}", self.ident(schema), self.ident(table));
            }
        }
        self.ident(raw)
    }

    fn value(&self, value: Option<&DbValue>) -> String {
        (self.literal)(self.engine, value.unwrap_or(&DbValue::Null))
    }
}

/// Memory used by the in-RAM rows of every live buffer.
type MemoryUse = Arc<AtomicUsize>;

struct SpillBuffer {
    file: NamedTempFile,
    /// Reused read handle so `read_slice` avoids `File::open` on every scroll page (P1-03).
    read_file: std::sync::Mutex<File>,
    /// Byte offset in `file` for every spilled row (`row_index - in_memory_len`).
    offsets: Vec<u64>,
    write_pos: u64,
}

impl SpillBuffer {
    fn create() -> DbResult<Self> {
        let file = NamedTempFile::new()
            .map_err(|e| DbError::Io(format!("Failed to create result spill file: {e}")))?;
        let read_file = file
            .reopen()
            .map_err(|e| DbError::Io(format!("Failed to open spill read handle: {e}")))?;
        Ok(Self {
            file,
            read_file: std::sync::Mutex::new(read_file),
            offsets: Vec::new(),
            write_pos: 0,
        })
    }

    fn append_rows(&mut self, rows: &[Vec<DbValue>]) -> DbResult<()> {
        let file_ref = self.file.as_file_mut();
        file_ref.seek(SeekFrom::Start(self.write_pos))?;
        let mut writer = BufWriter::with_capacity(64 * 1024, file_ref);
        for row in rows {
            self.offsets.push(self.write_pos);
            let encoded = serde_json::to_vec(row)?;
            writer.write_all(&encoded)?;
            writer.write_all(b"\n")?;
            self.write_pos += encoded.len() as u64 + 1;
        }
        writer.flush()?;
        Ok(())
    }

    /// O(1) seek directly to `start_idx` using the offset index and reused file handle.
    fn read_slice(&self, start_idx: usize, count: usize) -> DbResult<Vec<Vec<DbValue>>> {
        if start_idx >= self.offsets.len() || count == 0 {
            return Ok(Vec::new());
        }
        let end_idx = (start_idx + count).min(self.offsets.len());
        let mut guard = self
            .read_file
            .lock()
            .map_err(|e| DbError::Io(format!("Spill handle lock poisoned: {e}")))?;
        guard.seek(SeekFrom::Start(self.offsets[start_idx]))?;
        let mut reader = BufReader::with_capacity(64 * 1024, &*guard);

        let mut out = Vec::with_capacity(end_idx - start_idx);
        let mut line = String::new();
        for _ in start_idx..end_idx {
            line.clear();
            let n = reader.read_line(&mut line)?;
            if n == 0 {
                break;
            }
            let row: Vec<DbValue> = serde_json::from_str(line.trim_end())?;
            out.push(row);
        }
        Ok(out)
    }
}

pub struct ResultBuffer {
    pub result_id: String,
    pub session_id: String,
    pub source_sql: Option<String>,
    pub columns: Vec<ColumnMeta>,
    pub in_memory_rows: Vec<Vec<DbValue>>,
    spill: Option<SpillBuffer>,
    pub in_memory_cap: usize,
    /// Bytes this buffer has added to `memory`.
    in_memory_bytes: usize,
    memory: MemoryUse,
    memory_budget: usize,
    pub has_more: bool,
    pub elapsed_ms: u64,
    pub created_at: Instant,
}

impl Drop for ResultBuffer {
    fn drop(&mut self) {
        self.memory
            .fetch_sub(self.in_memory_bytes, Ordering::Relaxed);
    }
}

impl ResultBuffer {
    pub fn total_loaded(&self) -> usize {
        self.in_memory_rows.len() + self.spill.as_ref().map_or(0, |s| s.offsets.len())
    }

    /// How many of `rows` may stay in RAM (row cap and shared memory budget), and
    /// their approximate size.
    fn memory_share(&self, rows: &[Vec<DbValue>]) -> (usize, usize) {
        // Rows are read back in order: once some are on disk, later ones follow.
        if self.spill.is_some() {
            return (0, 0);
        }
        let max_rows = self.in_memory_cap.saturating_sub(self.in_memory_rows.len());
        let free = self
            .memory_budget
            .saturating_sub(self.memory.load(Ordering::Relaxed));
        let mut bytes = 0usize;
        for (i, row) in rows.iter().take(max_rows).enumerate() {
            let size = row.iter().map(DbValue::approx_bytes).sum::<usize>();
            if bytes + size > free {
                return (i, bytes);
            }
            bytes += size;
        }
        (rows.len().min(max_rows), bytes)
    }

    /// Atomically reserves up to `free` bytes from the shared memory budget (P1-03).
    fn reserve_memory_share(&self, rows: &[Vec<DbValue>]) -> (usize, usize) {
        if self.spill.is_some() {
            return (0, 0);
        }
        let max_rows = self.in_memory_cap.saturating_sub(self.in_memory_rows.len());
        if max_rows == 0 || rows.is_empty() {
            return (0, 0);
        }
        let row_sizes: Vec<usize> = rows
            .iter()
            .take(max_rows)
            .map(|r| r.iter().map(DbValue::approx_bytes).sum())
            .collect();

        let mut cur = self.memory.load(Ordering::Acquire);
        loop {
            let free = self.memory_budget.saturating_sub(cur);
            let mut acc = 0usize;
            let mut count = 0usize;
            for &sz in &row_sizes {
                if acc + sz > free {
                    break;
                }
                acc += sz;
                count += 1;
            }
            match self.memory.compare_exchange_weak(
                cur,
                cur + acc,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return (count, acc),
                Err(actual) => cur = actual,
            }
        }
    }

    /// Whether adding `rows` would write to the spill file.
    fn would_spill(&self, rows: &[Vec<DbValue>]) -> bool {
        self.memory_share(rows).0 < rows.len()
    }

    pub fn push_rows(&mut self, mut rows: Vec<Vec<DbValue>>) -> DbResult<()> {
        let (keep, bytes) = self.reserve_memory_share(&rows);
        self.in_memory_bytes += bytes;
        let overflow = rows.split_off(keep);
        self.in_memory_rows.append(&mut rows);
        rows = overflow;

        if !rows.is_empty() {
            if self.spill.is_none() {
                self.spill = Some(SpillBuffer::create()?);
            }
            if let Some(spill) = self.spill.as_mut() {
                spill.append_rows(&rows)?;
            }
        }
        Ok(())
    }

    pub fn replace_rows(&mut self, rows: Vec<Vec<DbValue>>, has_more: bool) -> DbResult<()> {
        self.in_memory_rows.clear();
        self.memory
            .fetch_sub(self.in_memory_bytes, Ordering::Relaxed);
        self.in_memory_bytes = 0;
        self.spill = None;
        self.has_more = has_more;
        self.push_rows(rows)
    }

    pub fn get_slice(&self, offset: usize, limit: usize) -> DbResult<Vec<Vec<DbValue>>> {
        let total = self.total_loaded();
        if offset >= total || limit == 0 {
            return Ok(Vec::new());
        }
        let end = (offset + limit).min(total);
        let mem_len = self.in_memory_rows.len();
        let mut out = Vec::with_capacity(end - offset);

        if offset < mem_len {
            let mem_end = end.min(mem_len);
            out.extend_from_slice(&self.in_memory_rows[offset..mem_end]);
        }

        if end > mem_len {
            let spill_start = offset.saturating_sub(mem_len);
            let spill_count = end - offset.max(mem_len);
            if let Some(spill) = &self.spill {
                let mut spilled = spill.read_slice(spill_start, spill_count)?;
                out.append(&mut spilled);
            }
        }

        Ok(out)
    }
}

/// A buffer plus the bookkeeping that must be readable without locking it.
struct StoredBuffer {
    /// Kept outside the buffer mutex so `release_session` never has to lock
    /// (it used to `try_lock` and silently skip — leaking — busy buffers).
    session_id: String,
    /// Monotonic access stamp for LRU eviction.
    last_access: AtomicU64,
    handle: Arc<Mutex<ResultBuffer>>,
}

/// Thread-safe Rust-side Result Store with per-buffer locking (no global read lock, U-02).
pub struct ResultStore {
    buffers: RwLock<HashMap<String, StoredBuffer>>,
    in_memory_cap: usize,
    max_buffers: usize,
    clock: AtomicU64,
    memory: MemoryUse,
    memory_budget: usize,
}

impl Default for ResultStore {
    fn default() -> Self {
        Self::new(DEFAULT_IN_MEMORY_ROW_CAP)
    }
}

/// Runs spill-file IO (and big formatting work) off the async runtime.
async fn blocking<T, F>(f: F) -> DbResult<T>
where
    F: FnOnce() -> DbResult<T> + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| DbError::Internal(format!("Result store task failed: {e}")))?
}

impl ResultStore {
    pub fn new(in_memory_cap: usize) -> Self {
        Self {
            buffers: RwLock::new(HashMap::new()),
            in_memory_cap: in_memory_cap.max(1),
            max_buffers: MAX_LIVE_BUFFERS,
            clock: AtomicU64::new(0),
            memory: MemoryUse::default(),
            memory_budget: DEFAULT_MEMORY_BUDGET_BYTES,
        }
    }

    fn tick(&self) -> u64 {
        self.clock.fetch_add(1, Ordering::Relaxed) + 1
    }

    pub async fn create_buffer(
        &self,
        session_id: String,
        source_sql: Option<String>,
        columns: Vec<ColumnMeta>,
        rows: Vec<Vec<DbValue>>,
        has_more: bool,
        elapsed_ms: u64,
    ) -> DbResult<String> {
        let result_id = Uuid::new_v4().to_string();
        let mut buf = ResultBuffer {
            result_id: result_id.clone(),
            session_id: session_id.clone(),
            source_sql,
            columns,
            in_memory_rows: Vec::with_capacity(rows.len().min(self.in_memory_cap)),
            spill: None,
            in_memory_cap: self.in_memory_cap,
            in_memory_bytes: 0,
            memory: Arc::clone(&self.memory),
            memory_budget: self.memory_budget,
            has_more,
            elapsed_ms,
            created_at: Instant::now(),
        };
        let buf = if buf.would_spill(&rows) {
            // Spilling writes a temp file: keep that off the async workers.
            blocking(move || {
                buf.push_rows(rows)?;
                Ok(buf)
            })
            .await?
        } else {
            buf.push_rows(rows)?;
            buf
        };

        let stored = StoredBuffer {
            session_id,
            last_access: AtomicU64::new(self.tick()),
            handle: Arc::new(Mutex::new(buf)),
        };
        let mut map = self.buffers.write().await;
        map.insert(result_id.clone(), stored);
        while map.len() > self.max_buffers {
            let Some(oldest) = map
                .iter()
                .min_by_key(|(_, b)| b.last_access.load(Ordering::Relaxed))
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            map.remove(&oldest);
        }
        Ok(result_id)
    }

    pub async fn get_buffer_handle(&self, result_id: &str) -> DbResult<Arc<Mutex<ResultBuffer>>> {
        let map = self.buffers.read().await;
        let stored = map
            .get(result_id)
            .ok_or_else(|| DbError::Internal(format!("Result buffer not found: {result_id}")))?;
        stored.last_access.store(self.tick(), Ordering::Relaxed);
        Ok(Arc::clone(&stored.handle))
    }

    pub async fn get_rows(
        &self,
        result_id: &str,
        offset: usize,
        limit: usize,
    ) -> DbResult<ResultRowsPage> {
        let handle = self.get_buffer_handle(result_id).await?;
        let page = move |guard: &ResultBuffer| -> DbResult<ResultRowsPage> {
            Ok(ResultRowsPage {
                result_id: guard.result_id.clone(),
                offset: offset as u32,
                rows: guard.get_slice(offset, limit)?,
                total_loaded: guard.total_loaded() as u32,
                has_more: guard.has_more,
            })
        };
        {
            let guard = handle.lock().await;
            // In-memory slices are cheap; only spill reads go to a blocking thread.
            if offset + limit <= guard.in_memory_rows.len() || guard.spill.is_none() {
                return page(&guard);
            }
        }
        blocking(move || page(&handle.blocking_lock())).await
    }

    pub async fn release(&self, result_id: &str) -> bool {
        self.buffers.write().await.remove(result_id).is_some()
    }

    pub async fn release_session(&self, session_id: &str) -> usize {
        let mut map = self.buffers.write().await;
        let before = map.len();
        map.retain(|_, b| b.session_id != session_id);
        before - map.len()
    }

    /// Formats one or more rectangular `CellRange`s directly in Rust without
    /// materializing millions of objects in the WebView JS heap (U-06 & U-43).
    /// Runs on a blocking thread: large copies read spill files and build big strings.
    pub async fn copy_ranges(
        &self,
        result_id: &str,
        ranges: &[CellRange],
        format: CopyFormat,
        table_name: Option<&str>,
        style: SqlCopyStyle,
    ) -> DbResult<String> {
        let handle = self.get_buffer_handle(result_id).await?;
        let ranges = ranges.to_vec();
        let table_name = table_name.unwrap_or("result").to_string();
        blocking(move || {
            let guard = handle.blocking_lock();
            format_result_ranges(&guard, &ranges, format, &table_name, style)
        })
        .await
    }
}

fn format_result_ranges(
    buf: &ResultBuffer,
    ranges: &[CellRange],
    format: CopyFormat,
    table_name: &str,
    style: SqlCopyStyle,
) -> DbResult<String> {
    if ranges.is_empty() || buf.columns.is_empty() {
        return Ok(String::new());
    }

    let total_rows = buf.total_loaded();
    let total_cols = buf.columns.len();
    if total_rows == 0 {
        return Ok(String::new());
    }

    // Collect distinct sorted row indices and column indices across all ranges
    let mut row_ranges: Vec<(usize, usize)> = Vec::new();
    let mut col_set = std::collections::BTreeSet::new();
    for range in ranges {
        let (r1, c1, r2, c2) = range.normalized();
        if r1 >= total_rows || c1 >= total_cols {
            continue;
        }
        let r2 = r2.min(total_rows - 1);
        let c2 = c2.min(total_cols - 1);
        row_ranges.push((r1, r2));
        for c in c1..=c2 {
            col_set.insert(c);
        }
    }

    if row_ranges.is_empty() || col_set.is_empty() {
        return Ok(String::new());
    }

    // Merge overlapping row ranges so we read each row once in sequential chunks
    row_ranges.sort_by_key(|&(start, _)| start);
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for (s, e) in row_ranges {
        if let Some(last) = merged.last_mut() {
            if s <= last.1 + 1 {
                last.1 = last.1.max(e);
                continue;
            }
        }
        merged.push((s, e));
    }

    let col_indices: Vec<usize> = col_set.into_iter().collect();
    let col_names: Vec<&str> = col_indices
        .iter()
        .map(|&c| buf.columns[c].name.as_str())
        .collect();

    let mut out = String::new();
    let chunk_size = 2_000usize;

    match format {
        CopyFormat::Csv | CopyFormat::Tsv => {
            let sep = if format == CopyFormat::Csv { ',' } else { '\t' };
            // Header row when selecting multiple rows or multiple columns
            let total_selected: usize = merged.iter().map(|(s, e)| e - s + 1).sum();
            if total_selected > 1 || col_indices.len() > 1 {
                for (i, name) in col_names.iter().enumerate() {
                    if i > 0 {
                        out.push(sep);
                    }
                    push_delimited(&mut out, name, sep);
                }
                out.push('\n');
            }
            for (start, end) in merged {
                let mut pos = start;
                while pos <= end {
                    let take = (end - pos + 1).min(chunk_size);
                    let slice = buf.get_slice(pos, take)?;
                    for row in &slice {
                        for (i, &c) in col_indices.iter().enumerate() {
                            if i > 0 {
                                out.push(sep);
                            }
                            let cell = row.get(c);
                            let s = match cell {
                                None | Some(DbValue::Null) => String::new(),
                                Some(v) => v.to_display_string(),
                            };
                            push_delimited(&mut out, &s, sep);
                        }
                        out.push('\n');
                    }
                    pos += take;
                }
            }
            if out.ends_with('\n') {
                out.pop();
            }
        }
        CopyFormat::Json => {
            out.push_str("[\n");
            let mut first = true;
            for (start, end) in merged {
                let mut pos = start;
                while pos <= end {
                    let take = (end - pos + 1).min(chunk_size);
                    let slice = buf.get_slice(pos, take)?;
                    for row in &slice {
                        if !first {
                            out.push_str(",\n");
                        }
                        first = false;
                        let mut obj = serde_json::Map::with_capacity(col_indices.len());
                        for (&c, &name) in col_indices.iter().zip(&col_names) {
                            let v = row
                                .get(c)
                                .map(DbValue::to_json_value)
                                .unwrap_or(serde_json::Value::Null);
                            obj.insert(name.to_string(), v);
                        }
                        out.push_str("  ");
                        out.push_str(&serde_json::to_string(&obj)?);
                    }
                    pos += take;
                }
            }
            out.push_str("\n]");
        }
        CopyFormat::Markdown => {
            out.push_str("| ");
            out.push_str(&col_names.join(" | "));
            out.push_str(" |\n| ");
            out.push_str(
                &col_names
                    .iter()
                    .map(|_| "---")
                    .collect::<Vec<_>>()
                    .join(" | "),
            );
            out.push_str(" |\n");
            for (start, end) in merged {
                let mut pos = start;
                while pos <= end {
                    let take = (end - pos + 1).min(chunk_size);
                    let slice = buf.get_slice(pos, take)?;
                    for row in &slice {
                        out.push_str("| ");
                        for (i, &c) in col_indices.iter().enumerate() {
                            if i > 0 {
                                out.push_str(" | ");
                            }
                            let s = row
                                .get(c)
                                .map(|v| {
                                    if v.is_null() {
                                        "NULL".to_string()
                                    } else {
                                        v.to_display_string().replace('|', "\\|").replace('\n', " ")
                                    }
                                })
                                .unwrap_or_else(|| "NULL".into());
                            out.push_str(&s);
                        }
                        out.push_str(" |\n");
                    }
                    pos += take;
                }
            }
            if out.ends_with('\n') {
                out.pop();
            }
        }
        CopyFormat::SqlInsert => {
            let quoted_cols: Vec<String> = col_names.iter().map(|c| style.ident(c)).collect();
            let cols_str = quoted_cols.join(", ");
            let tbl = style.table_ref(table_name);
            for (start, end) in merged {
                let mut pos = start;
                while pos <= end {
                    let take = (end - pos + 1).min(chunk_size);
                    let slice = buf.get_slice(pos, take)?;
                    for row in &slice {
                        let vals: Vec<String> = col_indices
                            .iter()
                            .map(|&c| style.value(row.get(c)))
                            .collect();
                        out.push_str(&format!(
                            "INSERT INTO {tbl} ({cols_str}) VALUES ({});\n",
                            vals.join(", ")
                        ));
                    }
                    pos += take;
                }
            }
            if out.ends_with('\n') {
                out.pop();
            }
        }
        CopyFormat::SqlUpdate => {
            let tbl = style.table_ref(table_name);
            let pk_indices: Vec<usize> = buf
                .columns
                .iter()
                .enumerate()
                .filter(|(_, c)| c.is_primary_key)
                .map(|(i, _)| i)
                .collect();
            // Without a known key, match on every column: guessing that the first
            // one is unique can produce UPDATEs that hit many rows.
            let key_cols: Vec<usize> = if pk_indices.is_empty() {
                (0..total_cols).collect()
            } else {
                pk_indices
            };
            for (start, end) in merged {
                let mut pos = start;
                while pos <= end {
                    let take = (end - pos + 1).min(chunk_size);
                    let slice = buf.get_slice(pos, take)?;
                    for row in &slice {
                        let sets: Vec<String> = col_indices
                            .iter()
                            .map(|&c| {
                                let name = style.ident(&buf.columns[c].name);
                                format!("{name} = {}", style.value(row.get(c)))
                            })
                            .collect();
                        let wheres: Vec<String> = key_cols
                            .iter()
                            .map(|&c| {
                                let name = style.ident(&buf.columns[c].name);
                                match row.get(c) {
                                    None | Some(DbValue::Null) => format!("{name} IS NULL"),
                                    v => format!("{name} = {}", style.value(v)),
                                }
                            })
                            .collect();
                        out.push_str(&format!(
                            "UPDATE {tbl} SET {} WHERE {};\n",
                            sets.join(", "),
                            wheres.join(" AND ")
                        ));
                    }
                    pos += take;
                }
            }
            if out.ends_with('\n') {
                out.pop();
            }
        }
    }

    Ok(out)
}

fn push_delimited(out: &mut String, val: &str, sep: char) {
    if val.contains(sep) || val.contains('"') || val.contains('\n') || val.contains('\r') {
        out.push('"');
        for ch in val.chars() {
            if ch == '"' {
                out.push('"');
            }
            out.push(ch);
        }
        out.push('"');
    } else {
        out.push_str(val);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const STYLE: SqlCopyStyle = SqlCopyStyle {
        quote_ident: |_, name| format!("`{name}`"),
        literal: |_, v| match v {
            DbValue::Null => "NULL".into(),
            other => format!("'{}'", other.to_display_string()),
        },
        engine: DatabaseEngine::MySql,
    };

    #[tokio::test]
    async fn rows_over_the_memory_budget_go_to_disk_and_free_it_on_release() {
        let mut store = ResultStore::new(1_000);
        store.memory_budget = 4 * 1024;
        let rows: Vec<Vec<DbValue>> = (0..20)
            .map(|i| vec![DbValue::Text(format!("{i:0>1000}"))])
            .collect();
        let id = store
            .create_buffer("s".into(), None, one_col(), rows, false, 1)
            .await
            .unwrap();
        assert!(store.memory.load(Ordering::Relaxed) <= 4 * 1024);
        let page = store.get_rows(&id, 0, 100).await.unwrap();
        assert_eq!(page.rows.len(), 20);
        assert_eq!(page.rows[19][0], DbValue::Text(format!("{:0>1000}", 19)));
        store.release(&id).await;
        assert_eq!(store.memory.load(Ordering::Relaxed), 0);
    }

    #[tokio::test]
    async fn sql_copy_uses_the_dialect_and_never_guesses_a_key() {
        let store = ResultStore::new(10);
        let mut cols = one_col();
        cols[0].is_primary_key = false;
        cols.push(ColumnMeta {
            name: "name".into(),
            ..cols[0].clone()
        });
        let rows = vec![vec![DbValue::int64(1), DbValue::Null]];
        let id = store
            .create_buffer("s".into(), None, cols, rows, false, 1)
            .await
            .unwrap();
        let range = [CellRange {
            r1: 0,
            c1: 1,
            r2: 0,
            c2: 1,
        }];
        let sql = store
            .copy_ranges(&id, &range, CopyFormat::SqlUpdate, Some("t"), STYLE)
            .await
            .unwrap();
        assert_eq!(
            sql,
            "UPDATE `t` SET `name` = NULL WHERE `id` = '1' AND `name` IS NULL;"
        );
    }

    #[tokio::test]
    async fn spills_large_results_and_reads_in_o1_seek() {
        let store = ResultStore::new(5);
        let cols = vec![ColumnMeta {
            name: "id".into(),
            data_type: "int".into(),
            nullable: false,
            is_primary_key: true,
            fk_ref_table: None,
            fk_ref_column: None,
            comment: None,
        }];
        let rows: Vec<Vec<DbValue>> = (0..15).map(|i| vec![DbValue::int64(i)]).collect();
        let id = store
            .create_buffer("sess-1".into(), None, cols, rows, false, 1)
            .await
            .unwrap();

        let page = store.get_rows(&id, 3, 5).await.unwrap();
        assert_eq!(page.total_loaded, 15);
        assert_eq!(page.rows.len(), 5);
        assert_eq!(page.rows[0][0], DbValue::int64(3));
        assert_eq!(page.rows[4][0], DbValue::int64(7));

        let csv = store
            .copy_ranges(
                &id,
                &[CellRange {
                    r1: 10,
                    c1: 0,
                    r2: 12,
                    c2: 0,
                }],
                CopyFormat::Csv,
                Some("users"),
                STYLE,
            )
            .await
            .unwrap();
        assert_eq!(csv, "id\n10\n11\n12");

        assert!(store.release(&id).await);
    }

    fn one_col() -> Vec<ColumnMeta> {
        vec![ColumnMeta {
            name: "id".into(),
            data_type: "int".into(),
            nullable: false,
            is_primary_key: true,
            fk_ref_table: None,
            fk_ref_column: None,
            comment: None,
        }]
    }

    #[tokio::test]
    async fn release_session_frees_buffers_even_while_locked() {
        let store = ResultStore::new(5);
        let id = store
            .create_buffer("s".into(), None, one_col(), vec![], false, 1)
            .await
            .unwrap();
        let handle = store.get_buffer_handle(&id).await.unwrap();
        let _busy = handle.lock().await;
        assert_eq!(store.release_session("s").await, 1);
        assert!(store.get_buffer_handle(&id).await.is_err());
    }

    #[tokio::test]
    async fn evicts_least_recently_used_buffer_over_the_cap() {
        let mut store = ResultStore::new(5);
        store.max_buffers = 2;
        let a = store
            .create_buffer("s".into(), None, one_col(), vec![], false, 1)
            .await
            .unwrap();
        let b = store
            .create_buffer("s".into(), None, one_col(), vec![], false, 1)
            .await
            .unwrap();
        store.get_rows(&a, 0, 1).await.unwrap(); // `a` is now more recent than `b`
        let c = store
            .create_buffer("s".into(), None, one_col(), vec![], false, 1)
            .await
            .unwrap();
        assert!(store.get_buffer_handle(&a).await.is_ok());
        assert!(store.get_buffer_handle(&b).await.is_err());
        assert!(store.get_buffer_handle(&c).await.is_ok());
    }
}
