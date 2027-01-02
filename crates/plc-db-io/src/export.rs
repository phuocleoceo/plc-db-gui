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
    /// When exporting as SQL INSERT from a table, prepend the table's CREATE TABLE DDL.
    #[serde(default)]
    pub include_ddl: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SchemaDumpTable {
    pub schema: Option<String>,
    pub name: String,
    #[serde(default)]
    pub is_view: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SchemaDumpRequest {
    pub job_id: String,
    pub session_id: String,
    pub output_path: String,
    pub tables: Vec<SchemaDumpTable>,
    #[serde(default = "default_true")]
    pub include_ddl: bool,
    #[serde(default = "default_true")]
    pub include_data: bool,
    #[serde(default = "default_batch_size")]
    pub batch_size: u32,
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

    fn write_ddl(&mut self, ddl: &str) -> DbResult<()> {
        let trimmed = ddl.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        if let Sink::Text(w) = &mut self.sink {
            let block = if trimmed.ends_with(';') {
                format!("{trimmed}\n\n")
            } else {
                format!("{trimmed};\n\n")
            };
            w.write_all(block.as_bytes())?;
            self.bytes += block.len() as u64;
        }
        Ok(())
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
                const XLSX_MAX_ROWS: u32 = 1_048_576;
                const XLSX_MAX_COLS: usize = 16_384;
                const MAX_SAFE_IEEE754_INT: i64 = 9_007_199_254_740_991; // 2^53 - 1
                if *next_row >= XLSX_MAX_ROWS {
                    return Err(DbError::Io(format!(
                        "XLSX row limit exceeded ({XLSX_MAX_ROWS} rows max); use CSV or NDJSON for larger exports."
                    )));
                }
                if row.len() > XLSX_MAX_COLS {
                    return Err(DbError::Io(format!(
                        "XLSX column limit exceeded ({XLSX_MAX_COLS} columns max)."
                    )));
                }
                let ws = first_sheet(wb)?;
                for (col, cell) in row.iter().enumerate() {
                    let col = col as u16;
                    match cell {
                        DbValue::Null => {}
                        DbValue::Bool(b) => {
                            ws.write_boolean(*next_row, col, *b).map_err(io_err)?;
                        }
                        DbValue::Int64(s) => {
                            if let Ok(n) = s.trim().parse::<i64>() {
                                if (-MAX_SAFE_IEEE754_INT..=MAX_SAFE_IEEE754_INT).contains(&n) {
                                    ws.write_number(*next_row, col, n as f64).map_err(io_err)?;
                                } else {
                                    self.bytes += s.len() as u64;
                                    ws.write_string(*next_row, col, s).map_err(io_err)?;
                                }
                            } else {
                                self.bytes += s.len() as u64;
                                ws.write_string(*next_row, col, s).map_err(io_err)?;
                            }
                        }
                        DbValue::Float64(f) if f.is_finite() => {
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
/// few batches in memory whatever the size of the result. All synchronous disk I/O
/// (CSV / JSON / SQL / XLSX serialization & flush) runs on `spawn_blocking` (P1-01).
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
    let ddl_prefix = if request.format == ExportFormat::SqlInsert
        && request.include_ddl
        && request.table.is_some()
        && request.custom_sql.is_none()
        && session.engine().is_sql()
    {
        session
            .get_ddl("table", request.schema.as_deref(), &table)
            .await
            .ok()
    } else {
        None
    };

    let (tx, mut rx) = mpsc::channel::<RowBatch>(32);
    let (prog_tx, mut prog_rx) = mpsc::channel::<(u64, u64)>(16);

    let req_clone = request.clone();
    let table_clone = table.clone();
    let cancel_writer = cancel.clone();
    let writer_handle = tokio::task::spawn_blocking(move || -> DbResult<(u64, u64, bool)> {
        let mut writer = ExportWriter::create(&req_clone, table_clone, dialect)?;
        if let Some(ddl) = ddl_prefix.as_deref() {
            writer.write_ddl(ddl)?;
        }
        let mut last_emit = Instant::now();
        while let Some(batch) = rx.blocking_recv() {
            if cancel_writer.is_cancelled() {
                return Err(DbError::Cancelled);
            }
            writer.write_batch(&batch)?;
            if last_emit.elapsed() >= Duration::from_millis(100) {
                let _ = prog_tx.try_send((writer.rows, writer.bytes));
                last_emit = Instant::now();
            }
        }
        if cancel_writer.is_cancelled() {
            return Err(DbError::Cancelled);
        }
        let has_headers = writer.headers.is_some();
        if !has_headers {
            return Ok((writer.rows, writer.bytes, false));
        }
        writer.finish()?;
        Ok((writer.rows, writer.bytes, true))
    });

    let job_id = request.job_id.clone();
    let make_evt =
        |rows: u64, bytes: u64, status: IoJobStatus, message: Option<String>| IoProgressEvent {
            job_id: job_id.clone(),
            rows_processed: rows,
            bytes_processed: bytes,
            total_bytes: None,
            elapsed_ms: start.elapsed().as_millis() as u64,
            status,
            message,
            error: None,
        };

    let progress_pump = async {
        let mut latest = (0u64, 0u64);
        while let Some((rows, bytes)) = prog_rx.recv().await {
            latest = (rows, bytes);
            on_progress(make_evt(
                rows,
                bytes,
                IoJobStatus::Running,
                Some(format!("Exported {rows} rows...")),
            ));
        }
        latest
    };

    let (read_res, (last_rows, last_bytes)) = tokio::join!(
        read_rows(&session, request, &table, &cancel, tx),
        progress_pump
    );

    let write_res = writer_handle
        .await
        .map_err(|e| DbError::Internal(format!("Export writer task panicked: {e}")))?;

    let final_res = match (read_res, write_res) {
        (Ok(()), Ok((rows, bytes, true))) => Ok((rows, bytes)),
        (Ok(()), Ok((_, _, false))) => Err(DbError::Io("Query returned no result set".into())),
        (Err(e), _) => Err(e),
        (Ok(()), Err(e)) => Err(e),
    };

    match final_res {
        Ok((rows, bytes)) => {
            let message = format!("Exported {rows} rows successfully");
            let mut evt = make_evt(rows, bytes, IoJobStatus::Completed, Some(message));
            evt.total_bytes = Some(bytes);
            on_progress(evt.clone());
            Ok(evt)
        }
        Err(DbError::Cancelled) => {
            let evt = make_evt(
                last_rows,
                last_bytes,
                IoJobStatus::Cancelled,
                Some("Export cancelled".into()),
            );
            on_progress(evt.clone());
            Ok(evt)
        }
        Err(err) => {
            let mut evt = make_evt(last_rows, last_bytes, IoJobStatus::Failed, None);
            evt.error = Some(err.to_string());
            on_progress(evt);
            Err(err)
        }
    }
}

/// Orders dump tables topologically by foreign-key dependencies (parents first,
/// views last) using Kahn's algorithm so restored SQL dumps satisfy FK constraints (P3-08).
async fn order_tables_for_dump(
    session: &Arc<dyn DbSession>,
    tables: &[SchemaDumpTable],
) -> Vec<SchemaDumpTable> {
    if tables.len() <= 1 || !session.engine().is_sql() {
        return tables.to_vec();
    }
    let key_of = |schema: Option<&str>, name: &str| {
        format!(
            "{}.{}",
            schema.unwrap_or("").to_ascii_lowercase(),
            name.to_ascii_lowercase()
        )
    };
    let mut table_indices: std::collections::HashMap<String, usize> =
        std::collections::HashMap::new();
    for (i, t) in tables.iter().enumerate() {
        if !t.is_view {
            table_indices.insert(key_of(t.schema.as_deref(), &t.name), i);
        }
    }

    let mut in_degree = vec![0usize; tables.len()];
    let mut dependents: Vec<Vec<usize>> = vec![Vec::new(); tables.len()];

    for (i, t) in tables.iter().enumerate() {
        if t.is_view {
            continue;
        }
        if let Ok(st) = session
            .get_table_structure(t.schema.as_deref(), &t.name)
            .await
        {
            let mut seen_parents = std::collections::HashSet::new();
            for fk in st.foreign_keys {
                let ref_schema = fk.ref_schema.as_deref().or(t.schema.as_deref());
                let parent_key = key_of(ref_schema, &fk.ref_table);
                if let Some(&parent_idx) = table_indices.get(&parent_key) {
                    if parent_idx != i && seen_parents.insert(parent_idx) {
                        dependents[parent_idx].push(i);
                        in_degree[i] += 1;
                    }
                }
            }
        }
    }

    let mut queue: std::collections::VecDeque<usize> = (0..tables.len())
        .filter(|&i| !tables[i].is_view && in_degree[i] == 0)
        .collect();
    let mut ordered = Vec::with_capacity(tables.len());
    let mut visited = vec![false; tables.len()];

    while let Some(u) = queue.pop_front() {
        visited[u] = true;
        ordered.push(tables[u].clone());
        for &v in &dependents[u] {
            in_degree[v] = in_degree[v].saturating_sub(1);
            if in_degree[v] == 0 {
                queue.push_back(v);
            }
        }
    }
    // Append any cycle participants in original order, followed by views.
    for (i, t) in tables.iter().enumerate() {
        if !t.is_view && !visited[i] {
            ordered.push(t.clone());
        }
    }
    for t in tables {
        if t.is_view {
            ordered.push(t.clone());
        }
    }
    ordered
}

/// Streams a multi-table SQL dump (optional DDL + optional INSERT statements)
/// directly to `request.output_path` using constant memory per table.
pub async fn export_schema_dump_streaming<F>(
    session: Arc<dyn DbSession>,
    request: &SchemaDumpRequest,
    cancel: CancellationToken,
    mut on_progress: F,
) -> DbResult<IoProgressEvent>
where
    F: FnMut(IoProgressEvent) + Send,
{
    let start = Instant::now();
    let dialect = SqlDialect::from(session.engine());
    let mut out_file = BufWriter::with_capacity(64 * 1024, File::create(&request.output_path)?);
    let mut total_rows: u64 = 0;
    let mut total_bytes: u64 = 0;

    let write_chunk = |file: &mut BufWriter<File>, bytes: &mut u64, text: &str| -> DbResult<()> {
        file.write_all(text.as_bytes())?;
        *bytes += text.len() as u64;
        Ok(())
    };

    let header = format!(
        "-- SQL Dump generated by plc-db-gui\n-- Objects: {}\n\n",
        request.tables.len()
    );
    write_chunk(&mut out_file, &mut total_bytes, &header)?;

    let make_evt =
        |rows: u64, bytes: u64, status: IoJobStatus, message: Option<String>| IoProgressEvent {
            job_id: request.job_id.clone(),
            rows_processed: rows,
            bytes_processed: bytes,
            total_bytes: None,
            elapsed_ms: start.elapsed().as_millis() as u64,
            status,
            message,
            error: None,
        };

    let ordered_tables = order_tables_for_dump(&session, &request.tables).await;

    for (idx, tbl) in ordered_tables.iter().enumerate() {
        if cancel.is_cancelled() {
            let evt = make_evt(
                total_rows,
                total_bytes,
                IoJobStatus::Cancelled,
                Some("Schema dump cancelled".into()),
            );
            on_progress(evt.clone());
            return Ok(evt);
        }

        let qualified = match tbl.schema.as_deref().filter(|s| !s.is_empty()) {
            Some(s) => format!("{s}.{}", tbl.name),
            None => tbl.name.clone(),
        };
        on_progress(make_evt(
            total_rows,
            total_bytes,
            IoJobStatus::Running,
            Some(format!(
                "Dumping {}/{}: {qualified}...",
                idx + 1,
                request.tables.len()
            )),
        ));

        let banner = format!(
            "-- ------------------------------------------------------------\n\
             -- Object: {qualified}\n\
             -- ------------------------------------------------------------\n"
        );
        write_chunk(&mut out_file, &mut total_bytes, &banner)?;

        if request.include_ddl {
            let obj_type = if tbl.is_view { "view" } else { "table" };
            let ddl = session
                .get_ddl(obj_type, tbl.schema.as_deref(), &tbl.name)
                .await
                .unwrap_or_else(|_| format!("-- DDL unavailable for {qualified}"));
            let trimmed = ddl.trim();
            if !trimmed.is_empty() {
                let block = if trimmed.ends_with(';') || trimmed.starts_with("--") {
                    format!("{trimmed}\n\n")
                } else {
                    format!("{trimmed};\n\n")
                };
                write_chunk(&mut out_file, &mut total_bytes, &block)?;
            }
        }

        if request.include_data && !tbl.is_view {
            let table_req = ExportRequest {
                job_id: request.job_id.clone(),
                session_id: request.session_id.clone(),
                format: ExportFormat::SqlInsert,
                output_path: request.output_path.clone(),
                schema: tbl.schema.clone(),
                table: Some(tbl.name.clone()),
                custom_sql: None,
                batch_size: request.batch_size,
                include_headers: false,
                include_ddl: false,
            };

            let (tx, mut rx) = mpsc::channel::<RowBatch>(2);
            let mut last_emit = Instant::now();
            let (read_res, write_res) = {
                let out_ref = &mut out_file;
                let rows_ref = &mut total_rows;
                let bytes_ref = &mut total_bytes;
                let on_progress_ref = &mut on_progress;
                let tbl_schema = tbl.schema.as_deref();
                let tbl_name = tbl.name.as_str();
                let qualified_ref = qualified.as_str();
                let write_fut = async move {
                    let mut headers: Option<Vec<String>> = None;
                    while let Some(batch) = rx.recv().await {
                        let cols = headers.get_or_insert_with(|| {
                            batch.columns.iter().map(|c| c.name.clone()).collect()
                        });
                        for row in &batch.rows {
                            let sql = build_insert_sql(tbl_schema, tbl_name, cols, row, dialect);
                            let line = format!("{sql};\n");
                            out_ref.write_all(line.as_bytes())?;
                            *bytes_ref += line.len() as u64;
                            *rows_ref += 1;
                        }
                        out_ref.flush()?;
                        if last_emit.elapsed() >= Duration::from_millis(120) {
                            on_progress_ref(make_evt(
                                *rows_ref,
                                *bytes_ref,
                                IoJobStatus::Running,
                                Some(format!(
                                    "Dumping {qualified_ref} ({} rows total)...",
                                    *rows_ref
                                )),
                            ));
                            last_emit = Instant::now();
                        }
                    }
                    Ok::<(), DbError>(())
                };
                tokio::join!(
                    read_rows(&session, &table_req, &tbl.name, &cancel, tx),
                    write_fut
                )
            };

            if let Err(err) = write_res.and(read_res) {
                if matches!(err, DbError::Cancelled) {
                    let evt = make_evt(
                        total_rows,
                        total_bytes,
                        IoJobStatus::Cancelled,
                        Some("Schema dump cancelled".into()),
                    );
                    on_progress(evt.clone());
                    return Ok(evt);
                }
                let mut evt = make_evt(total_rows, total_bytes, IoJobStatus::Failed, None);
                evt.error = Some(err.to_string());
                on_progress(evt);
                return Err(err);
            }

            write_chunk(&mut out_file, &mut total_bytes, "\n")?;
        }
    }

    out_file.flush()?;
    let mut done = make_evt(
        total_rows,
        total_bytes,
        IoJobStatus::Completed,
        Some(format!(
            "Dumped {} objects ({total_rows} rows)",
            request.tables.len()
        )),
    );
    done.total_bytes = Some(total_bytes);
    on_progress(done.clone());
    Ok(done)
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
