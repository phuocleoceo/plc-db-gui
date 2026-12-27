use crate::progress::{IoJobStatus, IoProgressEvent};
use plc_db_core::{
    ColumnMeta, ColumnSort, DbError, DbResult, DbSession, DbValue, FetchLimits, KeysetCursor,
    QueryResult, RowBatch, SortDirection,
};
use plc_db_sql::{build_insert_sql, build_select_page_sql_with_keyset, SqlDialect};
use rust_xlsxwriter::Workbook;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ExportFormat {
    Csv,
    Json,
    Ndjson,
    SqlInsert,
    Xlsx,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    pub job_id: String,
    pub session_id: String,
    pub format: ExportFormat,
    pub output_path: String,
    /// Either export a table (paginated streaming) or a custom SQL query.
    pub schema: Option<String>,
    pub table: Option<String>,
    pub custom_sql: Option<String>,
    #[serde(default = "default_batch_size")]
    pub batch_size: u32,
    #[serde(default = "default_true")]
    pub include_headers: bool,
}

fn default_batch_size() -> u32 {
    1000
}

fn default_true() -> bool {
    true
}

/// The output file, in any of the export formats.
struct ExportWriter {
    sink: Sink,
    format: ExportFormat,
    path: String,
    include_headers: bool,
    schema: Option<String>,
    table: String,
    dialect: SqlDialect,
    /// `None` until the first batch told the columns.
    headers: Option<Vec<String>>,
    rows: u64,
    bytes: u64,
}

enum Sink {
    Csv(Box<csv::Writer<File>>),
    Text(BufWriter<File>),
    /// The sheet and its next free row.
    Xlsx(Box<Workbook>, u32),
}

fn io_err(e: impl std::fmt::Display) -> DbError {
    DbError::Io(e.to_string())
}

fn first_sheet(wb: &mut Workbook) -> DbResult<&mut rust_xlsxwriter::Worksheet> {
    wb.worksheets_mut()
        .first_mut()
        .ok_or_else(|| DbError::Internal("Workbook has no worksheet".into()))
}

impl ExportWriter {
    fn create(request: &ExportRequest, table: String, dialect: SqlDialect) -> DbResult<Self> {
        let path = request.output_path.clone();
        let mut bytes = 0;
        let sink = match request.format {
            ExportFormat::Csv => {
                Sink::Csv(Box::new(csv::Writer::from_path(&path).map_err(|e| {
                    DbError::Io(format!("Failed to create CSV file: {e}"))
                })?))
            }
            ExportFormat::Json | ExportFormat::Ndjson | ExportFormat::SqlInsert => {
                let mut w = BufWriter::with_capacity(64 * 1024, File::create(&path)?);
                if request.format == ExportFormat::Json {
                    w.write_all(b"[\n")?;
                    bytes = 2;
                }
                Sink::Text(w)
            }
            ExportFormat::Xlsx => {
                let mut wb = Workbook::new();
                // Constant-memory mode streams finished rows to a temp file instead
                // of keeping every cell in RAM. Rows must be written in order.
                wb.add_worksheet_with_constant_memory().map_err(io_err)?;
                Sink::Xlsx(Box::new(wb), 0)
            }
        };
        Ok(Self {
            sink,
            format: request.format,
            path,
            include_headers: request.include_headers,
            schema: request.schema.clone(),
            table,
            dialect,
            headers: None,
            rows: 0,
            bytes,
        })
    }

    fn write_batch(&mut self, batch: &RowBatch) -> DbResult<()> {
        if self.headers.is_none() {
            self.write_headers(&batch.columns)?;
        }
        for row in &batch.rows {
            self.write_row(row)?;
        }
        // Respect backpressure by flushing buffered writers per batch (U-45)
        match &mut self.sink {
            Sink::Csv(w) => w.flush()?,
            Sink::Text(w) => w.flush()?,
            Sink::Xlsx(..) => {}
        }
        Ok(())
    }

    fn write_headers(&mut self, columns: &[ColumnMeta]) -> DbResult<()> {
        let headers: Vec<String> = columns.iter().map(|c| c.name.clone()).collect();
        if self.include_headers {
            match &mut self.sink {
                Sink::Csv(w) => w.write_record(&headers).map_err(io_err)?,
                Sink::Xlsx(wb, next_row) => {
                    let ws = first_sheet(wb)?;
                    for (col, name) in headers.iter().enumerate() {
                        ws.write_string(0, col as u16, name).map_err(io_err)?;
                    }
                    *next_row = 1;
                }
                Sink::Text(_) => {}
            }
        }
        self.headers = Some(headers);
        Ok(())
    }

    fn write_row(&mut self, row: &[DbValue]) -> DbResult<()> {
        let headers = self.headers.as_deref().unwrap_or_default();
        match &mut self.sink {
            Sink::Csv(w) => {
                let rec: Vec<String> = row.iter().map(DbValue::to_display_string).collect();
                self.bytes += rec.iter().map(|s| s.len() as u64 + 1).sum::<u64>();
                w.write_record(&rec).map_err(io_err)?;
            }
            Sink::Text(w) => {
                let line = match self.format {
                    ExportFormat::Json => {
                        let sep = if self.rows > 0 { ",\n  " } else { "  " };
                        format!(
                            "{sep}{}",
                            serde_json::to_string(&row_to_json_map(headers, row))?
                        )
                    }
                    ExportFormat::SqlInsert => {
                        let schema = self.schema.as_deref();
                        let sql = build_insert_sql(schema, &self.table, headers, row, self.dialect);
                        format!("{sql};\n")
                    }
                    _ => format!(
                        "{}\n",
                        serde_json::to_string(&row_to_json_map(headers, row))?
                    ),
                };
                w.write_all(line.as_bytes())?;
                self.bytes += line.len() as u64;
            }
            Sink::Xlsx(wb, next_row) => {
                let ws = first_sheet(wb)?;
                for (col, cell) in row.iter().enumerate() {
                    let col = col as u16;
                    match cell {
                        DbValue::Null => {}
                        DbValue::Bool(b) => {
                            ws.write_boolean(*next_row, col, *b).map_err(io_err)?;
                        }
                        DbValue::Float64(f) => {
                            ws.write_number(*next_row, col, *f).map_err(io_err)?;
                        }
                        other => {
                            let s = other.to_display_string();
                            self.bytes += s.len() as u64;
                            ws.write_string(*next_row, col, &s).map_err(io_err)?;
                        }
                    }
                }
                *next_row += 1;
            }
        }
        self.rows += 1;
        Ok(())
    }

    fn finish(&mut self) -> DbResult<()> {
        match &mut self.sink {
            Sink::Csv(w) => w.flush()?,
            Sink::Text(w) => {
                if self.format == ExportFormat::Json {
                    w.write_all(b"\n]\n")?;
                    self.bytes += 3;
                }
                w.flush()?;
            }
            Sink::Xlsx(wb, _) => {
                wb.save(&self.path)
                    .map_err(|e| DbError::Io(format!("Failed to write XLSX: {e}")))?;
                if let Ok(meta) = std::fs::metadata(&self.path) {
                    self.bytes = meta.len();
                }
            }
        }
        Ok(())
    }
}

/// Sends the rows to export through `out`; returns early once nobody receives.
async fn read_rows(
    session: &Arc<dyn DbSession>,
    request: &ExportRequest,
    table: &str,
    cancel: &CancellationToken,
    out: mpsc::Sender<RowBatch>,
) -> DbResult<()> {
    let batch_size = request.batch_size.clamp(100, 10_000);
    let schema = request.schema.as_deref();
    if let Some(sql) = &request.custom_sql {
        return session
            .stream_statement(sql, cancel.clone(), batch_size as usize, out)
            .await;
    }
    if !session.engine().is_sql() {
        return session
            .stream_collection(schema, table, cancel.clone(), batch_size as usize, out)
            .await;
    }

    let dialect = SqlDialect::from(session.engine());
    let key_columns: Vec<String> = session
        .get_table_structure(schema, table)
        .await
        .ok()
        .and_then(|t| t.primary_key)
        .map(|pk| pk.columns)
        .unwrap_or_default();
    // One pass over a table without a key. Paging it by OFFSET would re-read every
    // skipped row and, without an order, repeat or miss rows between pages.
    if key_columns.is_empty() {
        let sql = format!("SELECT * FROM {}", dialect.quote_table(schema, table));
        return session
            .stream_statement(&sql, cancel.clone(), batch_size as usize, out)
            .await;
    }

    // With a primary key, page by it (`WHERE pk > last ORDER BY pk`): each page is
    // a short query, so the session stays usable while a big table is exported.
    let sorts: Vec<ColumnSort> = key_columns
        .iter()
        .map(|c| ColumnSort {
            column: c.clone(),
            direction: SortDirection::Asc,
        })
        .collect();
    let mut keyset: Option<KeysetCursor> = None;
    loop {
        let sql = build_select_page_sql_with_keyset(
            schema,
            table,
            None,
            &sorts,
            batch_size,
            0,
            keyset.as_ref(),
            dialect,
        );
        let limits = FetchLimits {
            max_rows: Some(batch_size),
            full_values: true,
        };
        let page = session
            .execute_statement(&sql, cancel.clone(), limits)
            .await?
            .pop()
            .ok_or_else(|| DbError::Io("Query returned no result set".into()))?;
        // A full page means there may be more rows.
        let full = page.rows.len() >= batch_size as usize;
        keyset = next_keyset(&page, &key_columns);
        if full && keyset.is_none() {
            return Err(DbError::Internal(
                "The primary key is missing from the exported rows".into(),
            ));
        }
        let batch = RowBatch {
            columns: Arc::new(page.columns),
            rows: page.rows,
        };
        if out.send(batch).await.is_err() || !full {
            return Ok(());
        }
    }
}

/// Streams rows from `session` directly to `request.output_path`, holding only a
/// few batches in memory whatever the size of the result.
pub async fn export_streaming<F>(
    session: Arc<dyn DbSession>,
    request: &ExportRequest,
    cancel: CancellationToken,
    mut on_progress: F,
) -> DbResult<IoProgressEvent>
where
    F: FnMut(IoProgressEvent) + Send,
{
    let start = Instant::now();
    let table = request
        .table
        .clone()
        .unwrap_or_else(|| "exported_data".into());
    let dialect = SqlDialect::from(session.engine());
    let mut writer = ExportWriter::create(request, table.clone(), dialect)?;
    let event = |writer: &ExportWriter, status, message: Option<String>| IoProgressEvent {
        job_id: request.job_id.clone(),
        rows_processed: writer.rows,
        bytes_processed: writer.bytes,
        total_bytes: None,
        elapsed_ms: start.elapsed().as_millis() as u64,
        status,
        message,
        error: None,
    };

    let (tx, mut rx) = mpsc::channel::<RowBatch>(2);
    let (read, written) = {
        let writer = &mut writer;
        let on_progress = &mut on_progress;
        let event = &event;
        let write_rows = async move {
            let mut last_emit = Instant::now();
            // Returning early on an error drops `rx`, which stops the reader.
            while let Some(batch) = rx.recv().await {
                writer.write_batch(&batch)?;
                if last_emit.elapsed() >= Duration::from_millis(100) {
                    let message = format!("Exported {} rows...", writer.rows);
                    on_progress(event(writer, IoJobStatus::Running, Some(message)));
                    last_emit = Instant::now();
                }
            }
            Ok::<(), DbError>(())
        };
        tokio::join!(
            read_rows(&session, request, &table, &cancel, tx),
            write_rows
        )
    };

    let result = written.and(read).and_then(|()| {
        if cancel.is_cancelled() {
            return Err(DbError::Cancelled);
        }
        if writer.headers.is_none() {
            return Err(DbError::Io("Query returned no result set".into()));
        }
        writer.finish()
    });
    match result {
        Ok(()) => {
            let message = format!("Exported {} rows successfully", writer.rows);
            let mut evt = event(&writer, IoJobStatus::Completed, Some(message));
            evt.total_bytes = Some(writer.bytes);
            on_progress(evt.clone());
            Ok(evt)
        }
        Err(DbError::Cancelled) => {
            let message = Some("Export cancelled".into());
            let evt = event(&writer, IoJobStatus::Cancelled, message);
            on_progress(evt.clone());
            Ok(evt)
        }
        Err(err) => {
            // U-45: Never silently finish as "Completed" on stream/write failure
            let mut evt = event(&writer, IoJobStatus::Failed, None);
            evt.error = Some(err.to_string());
            on_progress(evt);
            Err(err)
        }
    }
}

/// Keyset cursor positioned after the last row of `page` (`None` if the key
/// columns are not in the result or the page is empty).
fn next_keyset(page: &QueryResult, key_columns: &[String]) -> Option<KeysetCursor> {
    let last = page.rows.last()?;
    let values = key_columns
        .iter()
        .map(|k| {
            page.columns
                .iter()
                .position(|c| c.name.eq_ignore_ascii_case(k))
                .and_then(|i| last.get(i).cloned())
        })
        .collect::<Option<Vec<DbValue>>>()?;
    Some(KeysetCursor {
        columns: key_columns.to_vec(),
        values,
        direction: SortDirection::Asc,
    })
}

fn row_to_json_map(
    headers: &[String],
    row: &[DbValue],
) -> serde_json::Map<String, serde_json::Value> {
    let mut map = serde_json::Map::with_capacity(headers.len());
    for (idx, name) in headers.iter().enumerate() {
        let val = row
            .get(idx)
            .map(DbValue::to_json_value)
            .unwrap_or(serde_json::Value::Null);
        map.insert(name.clone(), val);
    }
    map
}
