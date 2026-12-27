use crate::progress::{IoJobStatus, IoProgressEvent};
use calamine::{open_workbook_auto, Reader};
use plc_db_core::{DbError, DbResult, DbSession, DbValue};
use plc_db_sql::{build_insert_sql, SqlDialect};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeSet;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ImportFormat {
    Csv,
    Json,
    Ndjson,
    Xlsx,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportColumnMapping {
    pub source_column: String,
    pub target_column: String,
    pub skip: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    pub source_columns: Vec<String>,
    pub sample_rows: Vec<Vec<String>>,
    pub total_file_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ImportRequest {
    pub job_id: String,
    pub session_id: String,
    pub file_path: String,
    pub format: ImportFormat,
    pub schema: Option<String>,
    pub target_table: String,
    pub mappings: Vec<ImportColumnMapping>,
    #[serde(default = "default_import_batch")]
    pub batch_size: usize,
    #[serde(default)]
    pub truncate_before_import: bool,
    /// All or nothing: a failed or cancelled import leaves the table as it was.
    #[serde(default = "default_true")]
    pub use_transaction: bool,
}

fn default_import_batch() -> usize {
    2000
}

fn default_true() -> bool {
    true
}

/// Reads the first `max_rows` (typically 20) from CSV, JSON, NDJSON, or XLSX
/// for the Import Wizard preview & column mapping screen.
pub fn preview_import_file(
    file_path: &str,
    format: ImportFormat,
    max_rows: usize,
) -> DbResult<ImportPreview> {
    let total_file_bytes = std::fs::metadata(file_path)?.len();
    let mut source_columns = Vec::new();
    let mut sample_rows = Vec::new();

    match format {
        ImportFormat::Csv => {
            let mut rdr = csv::ReaderBuilder::new()
                .has_headers(true)
                .from_path(file_path)
                .map_err(|e| DbError::Io(format!("CSV open failed: {e}")))?;
            source_columns = rdr
                .headers()
                .map_err(|e| DbError::Io(e.to_string()))?
                .iter()
                .map(ToString::to_string)
                .collect();
            for rec in rdr.records().take(max_rows) {
                let rec = rec.map_err(|e| DbError::Io(e.to_string()))?;
                sample_rows.push(rec.iter().map(ToString::to_string).collect());
            }
        }
        ImportFormat::Ndjson => {
            let file = File::open(file_path)?;
            let reader = BufReader::new(file);
            let mut objects = Vec::new();
            let mut keys = BTreeSet::new();
            for line in reader.lines().take(max_rows) {
                let line = line?;
                if line.trim().is_empty() {
                    continue;
                }
                let val: serde_json::Value = serde_json::from_str(&line)?;
                if let Some(obj) = val.as_object() {
                    for k in obj.keys() {
                        keys.insert(k.clone());
                    }
                    objects.push(obj.clone());
                }
            }
            source_columns = keys.into_iter().collect();
            for obj in objects {
                sample_rows.push(
                    source_columns
                        .iter()
                        .map(|k| json_val_to_preview(obj.get(k)))
                        .collect(),
                );
            }
        }
        ImportFormat::Json => {
            let raw = std::fs::read_to_string(file_path)?;
            let val: serde_json::Value = serde_json::from_str(&raw)?;
            let arr = val
                .as_array()
                .ok_or_else(|| DbError::Io("JSON import expects a top-level array".into()))?;
            let mut keys = BTreeSet::new();
            for item in arr.iter().take(max_rows) {
                if let Some(obj) = item.as_object() {
                    for k in obj.keys() {
                        keys.insert(k.clone());
                    }
                }
            }
            source_columns = keys.into_iter().collect();
            for item in arr.iter().take(max_rows) {
                if let Some(obj) = item.as_object() {
                    sample_rows.push(
                        source_columns
                            .iter()
                            .map(|k| json_val_to_preview(obj.get(k)))
                            .collect(),
                    );
                }
            }
        }
        ImportFormat::Xlsx => {
            let mut workbook = open_workbook_auto(file_path)
                .map_err(|e| DbError::Io(format!("XLSX open failed: {e}")))?;
            let sheet_name = workbook
                .sheet_names()
                .first()
                .cloned()
                .ok_or_else(|| DbError::Io("XLSX file has no worksheets".into()))?;
            let range = workbook
                .worksheet_range(&sheet_name)
                .map_err(|e| DbError::Io(format!("XLSX sheet error: {e}")))?;
            let mut iter = range.rows();
            if let Some(header_row) = iter.next() {
                source_columns = header_row.iter().map(ToString::to_string).collect();
            }
            for row in iter.take(max_rows) {
                sample_rows.push(row.iter().map(ToString::to_string).collect());
            }
        }
    }

    Ok(ImportPreview {
        source_columns,
        sample_rows,
        total_file_bytes,
    })
}

fn json_val_to_preview(v: Option<&serde_json::Value>) -> String {
    match v {
        None | Some(serde_json::Value::Null) => String::new(),
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

fn json_val_to_db_value(v: Option<&serde_json::Value>) -> DbValue {
    match v {
        None | Some(serde_json::Value::Null) => DbValue::Null,
        Some(serde_json::Value::Bool(b)) => DbValue::Bool(*b),
        Some(serde_json::Value::Number(n)) => {
            if let Some(i) = n.as_i64() {
                DbValue::int64(i)
            } else if let Some(f) = n.as_f64() {
                DbValue::Float64(f)
            } else {
                DbValue::Decimal(n.to_string())
            }
        }
        Some(serde_json::Value::String(s)) => DbValue::Text(s.clone()),
        Some(other) => DbValue::Json(other.to_string()),
    }
}

/// A batch of parsed rows plus how far into the file the reader has got.
struct ImportBatch {
    rows: Vec<Vec<DbValue>>,
    bytes_read: u64,
}

struct ReaderConfig {
    path: String,
    format: ImportFormat,
    source_columns: Vec<String>,
    batch_size: usize,
}

/// Collects rows into batches and ships them to the importer. `push` returns
/// `false` once the importer has gone away (cancelled / failed).
struct BatchSender<'a> {
    tx: &'a tokio::sync::mpsc::Sender<DbResult<ImportBatch>>,
    rows: Vec<Vec<DbValue>>,
    batch_size: usize,
}

impl BatchSender<'_> {
    fn push(&mut self, row: Vec<DbValue>, bytes_read: u64) -> bool {
        self.rows.push(row);
        if self.rows.len() >= self.batch_size {
            return self.flush(bytes_read);
        }
        true
    }

    fn flush(&mut self, bytes_read: u64) -> bool {
        if self.rows.is_empty() {
            return true;
        }
        let rows = std::mem::replace(&mut self.rows, Vec::with_capacity(self.batch_size));
        self.tx
            .blocking_send(Ok(ImportBatch { rows, bytes_read }))
            .is_ok()
    }
}

fn json_obj_row(obj: &serde_json::Map<String, serde_json::Value>, cols: &[String]) -> Vec<DbValue> {
    cols.iter()
        .map(|c| json_val_to_db_value(obj.get(c)))
        .collect()
}

/// Runs on a blocking thread: parses `cfg.path` and streams batches into `tx`.
fn read_import_file(
    cfg: &ReaderConfig,
    tx: &tokio::sync::mpsc::Sender<DbResult<ImportBatch>>,
) -> DbResult<()> {
    let mut out = BatchSender {
        tx,
        rows: Vec::with_capacity(cfg.batch_size),
        batch_size: cfg.batch_size,
    };
    let text_cell = |s: Option<&str>| match s {
        None | Some("") => DbValue::Null,
        Some(s) => DbValue::Text(s.to_string()),
    };

    match cfg.format {
        ImportFormat::Csv => {
            let mut rdr = csv::ReaderBuilder::new()
                .has_headers(true)
                .from_path(&cfg.path)
                .map_err(|e| DbError::Io(e.to_string()))?;
            let headers: Vec<String> = rdr
                .headers()
                .map_err(|e| DbError::Io(e.to_string()))?
                .iter()
                .map(ToString::to_string)
                .collect();
            let col_indices: Vec<Option<usize>> = cfg
                .source_columns
                .iter()
                .map(|c| headers.iter().position(|h| h == c))
                .collect();
            let mut rec = csv::StringRecord::new();
            while rdr
                .read_record(&mut rec)
                .map_err(|e| DbError::Io(e.to_string()))?
            {
                let vals = col_indices
                    .iter()
                    .map(|idx| text_cell(idx.and_then(|i| rec.get(i))))
                    .collect();
                if !out.push(vals, rdr.position().byte()) {
                    return Ok(());
                }
            }
            out.flush(rdr.position().byte());
        }
        ImportFormat::Ndjson => {
            let reader = BufReader::with_capacity(256 * 1024, File::open(&cfg.path)?);
            let mut read = 0u64;
            for line in reader.lines() {
                let line = line?;
                read += line.len() as u64 + 1;
                if line.trim().is_empty() {
                    continue;
                }
                let val: serde_json::Value = serde_json::from_str(&line)?;
                if let Some(obj) = val.as_object() {
                    if !out.push(json_obj_row(obj, &cfg.source_columns), read) {
                        return Ok(());
                    }
                }
            }
            out.flush(read);
        }
        ImportFormat::Json => {
            // Visit the top-level array one element at a time instead of
            // building a `serde_json::Value` for the whole document.
            use serde::de::{Deserializer as _, SeqAccess, Visitor};
            struct ArrayVisitor<'a, 'b> {
                out: &'a mut BatchSender<'b>,
                cols: &'a [String],
            }
            impl<'de> Visitor<'de> for ArrayVisitor<'_, '_> {
                type Value = ();
                fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                    f.write_str("a top-level JSON array")
                }
                fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
                    while let Some(item) = seq.next_element::<serde_json::Value>()? {
                        if let Some(obj) = item.as_object() {
                            // Byte position is unknown mid-stream: report 0 and
                            // let the final flush report the whole file.
                            if !self.out.push(json_obj_row(obj, self.cols), 0) {
                                return Ok(());
                            }
                        }
                    }
                    Ok(())
                }
            }
            let file = BufReader::with_capacity(256 * 1024, File::open(&cfg.path)?);
            let total = std::fs::metadata(&cfg.path)?.len();
            let mut de = serde_json::Deserializer::from_reader(file);
            de.deserialize_seq(ArrayVisitor {
                out: &mut out,
                cols: &cfg.source_columns,
            })
            .map_err(|e| DbError::Io(format!("Expected top-level JSON array: {e}")))?;
            out.flush(total);
        }
        ImportFormat::Xlsx => {
            let mut wb = open_workbook_auto(&cfg.path).map_err(|e| DbError::Io(e.to_string()))?;
            let sheet_name = wb
                .sheet_names()
                .first()
                .cloned()
                .ok_or_else(|| DbError::Io("XLSX has no sheets".into()))?;
            let range = wb
                .worksheet_range(&sheet_name)
                .map_err(|e| DbError::Io(e.to_string()))?;
            let mut iter = range.rows();
            let headers: Vec<String> = iter
                .next()
                .map(|r| r.iter().map(ToString::to_string).collect())
                .unwrap_or_default();
            let col_indices: Vec<Option<usize>> = cfg
                .source_columns
                .iter()
                .map(|c| headers.iter().position(|h| h == c))
                .collect();
            let total = std::fs::metadata(&cfg.path)?.len();
            let rows_total = range.height().max(1) as u64;
            for (i, row) in iter.enumerate() {
                let vals = col_indices
                    .iter()
                    .map(|idx| match idx.and_then(|i| row.get(i)) {
                        None => DbValue::Null,
                        Some(cell) => {
                            let s = cell.to_string();
                            if s.is_empty() {
                                DbValue::Null
                            } else {
                                DbValue::Text(s)
                            }
                        }
                    })
                    .collect();
                if !out.push(vals, total * (i as u64 + 2) / rows_total) {
                    return Ok(());
                }
            }
            out.flush(total);
        }
    }
    Ok(())
}

/// Streams records from disk into the target table.
///
/// With `use_transaction` the whole file (and emptying the table before it) is one
/// transaction where the engine allows it. A session in manual-commit mode keeps
/// the imported rows pending, like any other change made in it.
pub async fn import_streaming<F>(
    session: Arc<dyn DbSession>,
    request: &ImportRequest,
    cancel: CancellationToken,
    mut on_progress: F,
) -> DbResult<IoProgressEvent>
where
    F: FnMut(IoProgressEvent) + Send,
{
    if session.is_read_only() {
        return Err(DbError::ReadOnly);
    }
    let start = Instant::now();
    let total_bytes = std::fs::metadata(&request.file_path)?.len();
    let mut progress = ImportProgress {
        rows: 0,
        bytes: 0,
        last_emit: start,
    };
    let event = |progress: &ImportProgress, status| IoProgressEvent {
        job_id: request.job_id.clone(),
        rows_processed: progress.rows,
        bytes_processed: progress.bytes,
        total_bytes: Some(total_bytes),
        elapsed_ms: start.elapsed().as_millis() as u64,
        status,
        message: None,
        error: None,
    };

    let atomic = request.use_transaction && session.begin_transaction().await?;
    let manual = session.transaction_state().manual;
    let mut result = import_rows(&session, request, atomic, &cancel, &mut progress, |p| {
        let mut evt = event(p, IoJobStatus::Running);
        evt.message = Some(format!("Imported {} rows...", p.rows));
        on_progress(evt);
    })
    .await;
    if atomic && !manual && result.is_ok() {
        result = session.commit().await;
    }

    let mut kept = String::new();
    if result.is_err() {
        if atomic {
            // Best effort: closing the connection rolls back as well.
            let _ = session.rollback().await;
            progress.rows = 0;
            kept.push_str("; no rows were saved");
        } else if progress.rows > 0 {
            kept = format!("; {} rows were already saved", progress.rows);
        }
    }
    let (evt, outcome) = match result {
        Ok(()) => {
            progress.bytes = total_bytes;
            let mut evt = event(&progress, IoJobStatus::Completed);
            let pending = if manual { " (not committed yet)" } else { "" };
            evt.message = Some(format!(
                "Imported {} rows into {}{pending}",
                progress.rows, request.target_table
            ));
            (evt, Ok(()))
        }
        Err(DbError::Cancelled) => {
            let mut evt = event(&progress, IoJobStatus::Cancelled);
            evt.message = Some(format!("Import cancelled{kept}"));
            (evt, Ok(()))
        }
        Err(err) => {
            let mut evt = event(&progress, IoJobStatus::Failed);
            evt.message = Some(format!("Import failed{kept}"));
            evt.error = Some(err.to_string());
            (evt, Err(err))
        }
    };
    on_progress(evt.clone());
    outcome.map(|()| evt)
}

struct ImportProgress {
    rows: u64,
    bytes: u64,
    last_emit: Instant,
}

async fn import_rows(
    session: &Arc<dyn DbSession>,
    request: &ImportRequest,
    atomic: bool,
    cancel: &CancellationToken,
    progress: &mut ImportProgress,
    mut on_batch: impl FnMut(&ImportProgress) + Send,
) -> DbResult<()> {
    let dialect = SqlDialect::from(session.engine());
    let schema = request.schema.as_deref();
    let table = &request.target_table;
    let active_mappings: Vec<&ImportColumnMapping> =
        request.mappings.iter().filter(|m| !m.skip).collect();
    if active_mappings.is_empty() {
        return Err(DbError::InvalidConfig(
            "At least one mapped column is required for import".into(),
        ));
    }
    let target_cols: Vec<String> = active_mappings
        .iter()
        .map(|m| m.target_column.clone())
        .collect();

    if request.truncate_before_import {
        let empty_table = if atomic {
            plc_db_sql::build_transactional_truncate_sql(schema, table, dialect)
        } else {
            plc_db_sql::build_truncate_sql(schema, table, dialect)
        };
        session
            .execute_transaction(&[empty_table], cancel.clone())
            .await?;
    }

    // A blocking reader thread parses the file and hands over `batch_size`
    // rows at a time through a small channel, so memory stays at a couple of
    // batches whatever the file size. It stops at its next send once `rx` is gone.
    let (tx, mut rx) = tokio::sync::mpsc::channel::<DbResult<ImportBatch>>(2);
    let reader_cfg = ReaderConfig {
        path: request.file_path.clone(),
        format: request.format,
        source_columns: active_mappings
            .iter()
            .map(|m| m.source_column.clone())
            .collect(),
        batch_size: request.batch_size.clamp(10, 5000),
    };
    let reader = tokio::task::spawn_blocking(move || {
        if let Err(e) = read_import_file(&reader_cfg, &tx) {
            let _ = tx.blocking_send(Err(e));
        }
    });

    // U-44: Prefer native bulk import (`COPY FROM STDIN` on Postgres, batched multi-row INSERT on MySQL/MSSQL)
    while let Some(batch) = rx.recv().await {
        let batch = batch?;
        if cancel.is_cancelled() {
            return Err(DbError::Cancelled);
        }
        let imported = session
            .bulk_import_rows(
                schema,
                table,
                &target_cols,
                &batch.rows,
                request.use_transaction,
                cancel.clone(),
            )
            .await;
        match imported {
            Err(DbError::Unsupported { .. }) => {
                let statements: Vec<String> = batch
                    .rows
                    .iter()
                    .map(|row| build_insert_sql(schema, table, &target_cols, row, dialect))
                    .collect();
                session
                    .execute_transaction(&statements, cancel.clone())
                    .await?;
            }
            other => {
                other?;
            }
        }
        progress.rows += batch.rows.len() as u64;
        progress.bytes = progress.bytes.max(batch.bytes_read);
        if progress.last_emit.elapsed() >= Duration::from_millis(100) {
            on_batch(progress);
            progress.last_emit = Instant::now();
        }
    }
    reader
        .await
        .map_err(|e| DbError::Io(format!("Import reader failed: {e}")))
}

#[cfg(test)]
mod reader_tests {
    use super::*;

    fn read_all(format: ImportFormat, contents: &str, batch_size: usize) -> Vec<Vec<Vec<DbValue>>> {
        let path = std::env::temp_dir().join(format!(
            "plc-import-test-{}-{:?}-{batch_size}",
            std::process::id(),
            format
        ));
        std::fs::write(&path, contents).unwrap();
        let cfg = ReaderConfig {
            path: path.to_string_lossy().into_owned(),
            format,
            source_columns: vec!["id".into(), "name".into()],
            batch_size,
        };
        let (tx, mut rx) = tokio::sync::mpsc::channel(2);
        let reader = std::thread::spawn(move || read_import_file(&cfg, &tx).unwrap());
        let mut batches = Vec::new();
        while let Some(b) = rx.blocking_recv() {
            batches.push(b.unwrap().rows);
        }
        reader.join().unwrap();
        let _ = std::fs::remove_file(&path);
        batches
    }

    #[test]
    fn csv_is_read_in_batches_with_mapped_columns() {
        let batches = read_all(ImportFormat::Csv, "name,id,extra\na,1,x\nb,2,y\n,3,z\n", 2);
        assert_eq!(batches.len(), 2);
        assert_eq!(
            batches[0][0],
            vec![DbValue::Text("1".into()), DbValue::Text("a".into())]
        );
        assert_eq!(
            batches[1][0],
            vec![DbValue::Text("3".into()), DbValue::Null]
        );
    }

    #[test]
    fn json_array_is_streamed_element_by_element() {
        let batches = read_all(
            ImportFormat::Json,
            r#"[{"id":1,"name":"a"},{"id":2},{"id":3,"name":null}]"#,
            2,
        );
        let rows: Vec<_> = batches.into_iter().flatten().collect();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0], vec![DbValue::int64(1), DbValue::Text("a".into())]);
        assert_eq!(rows[1], vec![DbValue::int64(2), DbValue::Null]);
    }

    #[test]
    fn ndjson_skips_blank_lines() {
        let batches = read_all(
            ImportFormat::Ndjson,
            "{\"id\":1}\n\n{\"id\":2,\"name\":\"b\"}\n",
            10,
        );
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].len(), 2);
    }

    #[test]
    fn json_rejects_non_array() {
        let path = std::env::temp_dir().join(format!("plc-import-bad-{}", std::process::id()));
        std::fs::write(&path, r#"{"id":1}"#).unwrap();
        let cfg = ReaderConfig {
            path: path.to_string_lossy().into_owned(),
            format: ImportFormat::Json,
            source_columns: vec!["id".into()],
            batch_size: 10,
        };
        let (tx, _rx) = tokio::sync::mpsc::channel(2);
        assert!(read_import_file(&cfg, &tx).is_err());
        let _ = std::fs::remove_file(&path);
    }
}
