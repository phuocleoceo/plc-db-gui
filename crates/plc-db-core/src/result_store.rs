use crate::{ColumnMeta, DbError, DbResult, DbValue};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, BufWriter, Seek, SeekFrom, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tempfile::NamedTempFile;
use tokio::sync::{Mutex, RwLock};
use uuid::Uuid;

/// Maximum rows kept directly in RAM per result buffer before spilling to an indexed
/// temporary JSONL file (U-02).
pub const DEFAULT_IN_MEMORY_ROW_CAP: usize = 25_000;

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

struct SpillBuffer {
    file: NamedTempFile,
    /// Byte offset in `file` for every spilled row (`row_index - in_memory_len`).
    offsets: Vec<u64>,
    write_pos: u64,
}

impl SpillBuffer {
    fn create() -> DbResult<Self> {
        let file = NamedTempFile::new()
            .map_err(|e| DbError::Io(format!("Failed to create result spill file: {e}")))?;
        Ok(Self {
            file,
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

    /// O(1) seek directly to `start_idx` using the offset index — never scans from row 0.
    fn read_slice(&self, start_idx: usize, count: usize) -> DbResult<Vec<Vec<DbValue>>> {
        if start_idx >= self.offsets.len() || count == 0 {
            return Ok(Vec::new());
        }
        let end_idx = (start_idx + count).min(self.offsets.len());
        let mut file = File::open(self.file.path())?;
        file.seek(SeekFrom::Start(self.offsets[start_idx]))?;
        let mut reader = BufReader::with_capacity(64 * 1024, file);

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
    pub has_more: bool,
    pub elapsed_ms: u64,
    pub created_at: Instant,
}

impl ResultBuffer {
    pub fn total_loaded(&self) -> usize {
        self.in_memory_rows.len() + self.spill.as_ref().map_or(0, |s| s.offsets.len())
    }

    pub fn push_rows(&mut self, mut rows: Vec<Vec<DbValue>>) -> DbResult<()> {
        let remaining_mem = self.in_memory_cap.saturating_sub(self.in_memory_rows.len());
        if remaining_mem >= rows.len() {
            self.in_memory_rows.append(&mut rows);
            return Ok(());
        }

        if remaining_mem > 0 {
            let overflow = rows.split_off(remaining_mem);
            self.in_memory_rows.append(&mut rows);
            rows = overflow;
        }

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
            has_more,
            elapsed_ms,
            created_at: Instant::now(),
        };
        let buf = if rows.len() > self.in_memory_cap {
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
    ) -> DbResult<String> {
        let handle = self.get_buffer_handle(result_id).await?;
        let ranges = ranges.to_vec();
        let table_name = table_name.unwrap_or("result").to_string();
        blocking(move || {
            let guard = handle.blocking_lock();
            format_result_ranges(&guard, &ranges, format, &table_name)
        })
        .await
    }
}

fn format_result_ranges(
    buf: &ResultBuffer,
    ranges: &[CellRange],
    format: CopyFormat,
    table_name: &str,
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
            let quoted_cols: Vec<String> = col_names
                .iter()
                .map(|c| format!("\"{}\"", c.replace('"', "\"\"")))
                .collect();
            let cols_str = quoted_cols.join(", ");
            let tbl = format!("\"{}\"", table_name.replace('"', "\"\""));
            for (start, end) in merged {
                let mut pos = start;
                while pos <= end {
                    let take = (end - pos + 1).min(chunk_size);
                    let slice = buf.get_slice(pos, take)?;
                    for row in &slice {
                        let vals: Vec<String> = col_indices
                            .iter()
                            .map(|&c| format_sql_val(row.get(c)))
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
            let tbl = format!("\"{}\"", table_name.replace('"', "\"\""));
            let pk_indices: Vec<usize> = buf
                .columns
                .iter()
                .enumerate()
                .filter(|(_, c)| c.is_primary_key)
                .map(|(i, _)| i)
                .collect();
            let key_cols: Vec<usize> = if pk_indices.is_empty() {
                vec![0]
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
                                format!(
                                    "\"{}\" = {}",
                                    buf.columns[c].name.replace('"', "\"\""),
                                    format_sql_val(row.get(c))
                                )
                            })
                            .collect();
                        let wheres: Vec<String> = key_cols
                            .iter()
                            .map(|&c| {
                                let name = buf.columns[c].name.replace('"', "\"\"");
                                match row.get(c) {
                                    None | Some(DbValue::Null) => format!("\"{name}\" IS NULL"),
                                    v => format!("\"{name}\" = {}", format_sql_val(v)),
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

fn format_sql_val(val: Option<&DbValue>) -> String {
    match val {
        None | Some(DbValue::Null) => "NULL".into(),
        Some(DbValue::Bool(b)) => if *b { "TRUE" } else { "FALSE" }.into(),
        Some(DbValue::Int64(s)) | Some(DbValue::Decimal(s)) => s.clone(),
        Some(DbValue::Float64(f)) => f.to_string(),
        Some(other) => format!("'{}'", other.to_display_string().replace('\'', "''")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
