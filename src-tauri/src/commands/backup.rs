//! Native CLI Backup & Restore runner (`pg_dump`, `pg_restore`, `psql`, `mysqldump`, `mysql`, `mongodump`, `mongorestore`, `sqlite3`) (P3-08).
//!
//! Credentials are never placed on the command line; they are injected exclusively
//! through process environment variables (`PGPASSWORD`, `MYSQL_PWD`).

use crate::state::{blocking, AppState};
use plc_db_core::{DatabaseEngine, DbError, EnvironmentTag, ErrorPayload};
use plc_db_storage::{HybridVault, SecretVault};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use tauri::{ipc::Channel, State};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct NativeBackupToolInfo {
    pub name: String,
    pub available: bool,
    pub path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct NativeBackupRequest {
    pub job_id: String,
    pub connection_id: String,
    /// `"backup"` or `"restore"`.
    pub operation: String,
    pub database: String,
    pub output_path: String,
    /// PostgreSQL format: `"custom"` (`-Fc`), `"plain"` (`-Fp`), or `"dir"` (`-Fd`).
    pub pg_format: Option<String>,
    pub schema_only: bool,
    pub confirmed_prod: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct NativeBackupLogEvent {
    pub job_id: String,
    pub line: String,
    pub is_stderr: bool,
    pub finished: bool,
    pub exit_code: Option<i32>,
}

fn find_binary_in_path(name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    #[cfg(windows)]
    let candidates = [format!("{name}.exe"), name.to_string()];
    #[cfg(not(windows))]
    let candidates = [name.to_string()];

    for dir in std::env::split_paths(&path_var) {
        for cand in &candidates {
            let full = dir.join(cand);
            if full.is_file() {
                return Some(full);
            }
        }
    }
    None
}

#[tauri::command]
#[specta::specta]
pub async fn detect_native_backup_tools() -> Result<Vec<NativeBackupToolInfo>, ErrorPayload> {
    let tools = [
        "pg_dump",
        "pg_restore",
        "psql",
        "mysqldump",
        "mysql",
        "sqlite3",
        "mongodump",
        "mongorestore",
    ];
    let mut out = Vec::with_capacity(tools.len());
    for name in tools {
        let found = find_binary_in_path(name);
        out.push(NativeBackupToolInfo {
            name: name.to_string(),
            available: found.is_some(),
            path: found.map(|p| p.to_string_lossy().into_owned()),
        });
    }
    Ok(out)
}

#[tauri::command]
#[specta::specta]
pub async fn run_native_backup_restore(
    state: State<'_, AppState>,
    request: NativeBackupRequest,
    on_log: Channel<NativeBackupLogEvent>,
) -> Result<i32, ErrorPayload> {
    let is_restore = request.operation.eq_ignore_ascii_case("restore");
    let conn_id = request.connection_id.clone();
    let (store, vault) = (Arc::clone(&state.store), Arc::clone(&state.vault));

    let (config, password) = blocking(move || {
        let cfg = store
            .get_connection(&conn_id)?
            .ok_or_else(|| DbError::InvalidConfig(format!("Connection {conn_id} not found")))?;
        let pw = vault
            .get_secret(&HybridVault::db_password_key(&cfg.id))
            .ok()
            .flatten();
        Ok::<_, DbError>((cfg, pw))
    })
    .await?;

    if is_restore && config.read_only {
        return Err(DbError::ReadOnly.into());
    }
    if is_restore
        && config.environment == EnvironmentTag::Prod
        && !request.confirmed_prod.unwrap_or(false)
    {
        return Err(ErrorPayload {
            code: "DANGEROUS_PROD_QUERY".into(),
            message: format!(
                "Restoring into Production connection '{}' requires explicit confirmation.",
                config.name
            ),
            detail: None,
            line: None,
            col: None,
            affected_rows: None,
        });
    }

    let output_path = request.output_path.trim().to_string();
    if output_path.is_empty() {
        return Err(DbError::InvalidConfig("Output/input file path is required.".into()).into());
    }
    if state.is_inside_data_dir(std::path::Path::new(&output_path)) {
        return Err(DbError::InvalidConfig(
            "Cannot write or read backup files inside application internal data directory.".into(),
        )
        .into());
    }

    let host = config
        .host
        .clone()
        .filter(|h| !h.is_empty())
        .unwrap_or_else(|| "localhost".into());
    let port = config
        .port
        .or_else(|| config.engine.default_port())
        .unwrap_or(0);
    let user = config.username.clone().unwrap_or_default();
    let db = if request.database.trim().is_empty() {
        config.database.clone().unwrap_or_default()
    } else {
        request.database.trim().to_string()
    };

    type CliSpec<'a> = (
        &'a str,
        Vec<String>,
        Vec<(&'a str, String)>,
        Option<String>,
        Option<String>,
    );
    let (program, args, env_pairs, stdin_file, stdout_file): CliSpec<'_> = match config.engine {
        DatabaseEngine::Postgres => {
            let mut env = Vec::new();
            if let Some(pw) = password.filter(|s| !s.is_empty()) {
                env.push(("PGPASSWORD", pw));
            }
            let fmt = request.pg_format.as_deref().unwrap_or("custom");
            if is_restore {
                if fmt == "plain" {
                    let mut a = vec![
                        "-h".into(),
                        host,
                        "-p".into(),
                        port.to_string(),
                        "-d".into(),
                        db.clone(),
                        "-f".into(),
                        output_path.clone(),
                    ];
                    if !user.is_empty() {
                        a.push("-U".into());
                        a.push(user);
                    }
                    ("psql", a, env, None, None)
                } else {
                    let mut a = vec![
                        "-h".into(),
                        host,
                        "-p".into(),
                        port.to_string(),
                        "-d".into(),
                        db.clone(),
                        "--clean".into(),
                        "--if-exists".into(),
                        output_path.clone(),
                    ];
                    if !user.is_empty() {
                        a.push("-U".into());
                        a.push(user);
                    }
                    ("pg_restore", a, env, None, None)
                }
            } else {
                let fmt_flag = match fmt {
                    "plain" => "-Fp",
                    "dir" => "-Fd",
                    _ => "-Fc",
                };
                let mut a = vec![
                    "-h".into(),
                    host,
                    "-p".into(),
                    port.to_string(),
                    fmt_flag.into(),
                    "-f".into(),
                    output_path.clone(),
                ];
                if !user.is_empty() {
                    a.push("-U".into());
                    a.push(user);
                }
                if request.schema_only {
                    a.push("--schema-only".into());
                }
                a.push(db.clone());
                ("pg_dump", a, env, None, None)
            }
        }
        DatabaseEngine::MySql => {
            let mut env = Vec::new();
            if let Some(pw) = password.filter(|s| !s.is_empty()) {
                env.push(("MYSQL_PWD", pw));
            }
            if is_restore {
                let mut a = vec!["-h".into(), host, "-P".into(), port.to_string()];
                if !user.is_empty() {
                    a.push("-u".into());
                    a.push(user);
                }
                a.push(db.clone());
                ("mysql", a, env, Some(output_path.clone()), None)
            } else {
                let mut a = vec!["-h".into(), host, "-P".into(), port.to_string()];
                if !user.is_empty() {
                    a.push("-u".into());
                    a.push(user);
                }
                if request.schema_only {
                    a.push("--no-data".into());
                } else {
                    a.push("--single-transaction".into());
                    a.push("--routines".into());
                    a.push("--triggers".into());
                }
                a.push(db.clone());
                ("mysqldump", a, env, None, Some(output_path.clone()))
            }
        }
        DatabaseEngine::MongoDb => {
            let mut a = vec![
                "--host".into(),
                host,
                "--port".into(),
                port.to_string(),
                "--db".into(),
                db.clone(),
            ];
            if !user.is_empty() {
                a.push("--username".into());
                a.push(user);
            }
            if is_restore {
                a.push(output_path.clone());
                ("mongorestore", a, Vec::new(), None, None)
            } else {
                a.push("--out".into());
                a.push(output_path.clone());
                ("mongodump", a, Vec::new(), None, None)
            }
        }
        DatabaseEngine::Sqlite => {
            let src = config
                .file_path
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| db.clone());
            let escaped_out = output_path.replace('\'', "''");
            if is_restore {
                let a = vec![src, format!(".restore '{escaped_out}'")];
                ("sqlite3", a, Vec::new(), None, None)
            } else if request.schema_only {
                let a = vec![src, ".schema".into()];
                ("sqlite3", a, Vec::new(), None, Some(output_path.clone()))
            } else {
                let a = vec![src, format!(".backup '{escaped_out}'")];
                ("sqlite3", a, Vec::new(), None, None)
            }
        }
        other => {
            return Err(DbError::Unsupported {
                engine: other.display_name().into(),
                operation: "native CLI backup/restore".into(),
            }
            .into());
        }
    };

    let Some(bin_path) = find_binary_in_path(program) else {
        return Err(DbError::InvalidConfig(format!(
            "Native tool `{program}` was not found in your PATH. Install it or copy the command to run manually."
        ))
        .into());
    };

    let mut cmd = Command::new(&bin_path);
    cmd.args(&args);
    for (k, v) in env_pairs {
        cmd.env(k, v);
    }
    if let Some(in_path) = stdin_file {
        let f = std::fs::File::open(&in_path)
            .map_err(|e| DbError::Io(format!("Failed to open restore file {in_path}: {e}")))?;
        cmd.stdin(Stdio::from(f));
    } else {
        cmd.stdin(Stdio::null());
    }
    if let Some(out_path) = stdout_file {
        let f = std::fs::File::create(&out_path)
            .map_err(|e| DbError::Io(format!("Failed to create output file {out_path}: {e}")))?;
        cmd.stdout(Stdio::from(f));
    } else {
        cmd.stdout(Stdio::piped());
    }
    cmd.stderr(Stdio::piped());

    let _ = on_log.send(NativeBackupLogEvent {
        job_id: request.job_id.clone(),
        line: format!("$ {} {}", program, args.join(" ")),
        is_stderr: false,
        finished: false,
        exit_code: None,
    });

    let mut child = cmd
        .spawn()
        .map_err(|e| DbError::Io(format!("Failed to spawn `{program}`: {e}")))?;

    let cancel = state
        .register_execution(&request.connection_id, &request.job_id)
        .await;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let job_id_out = request.job_id.clone();
    let log_out = on_log.clone();
    let out_task = tokio::spawn(async move {
        if let Some(s) = stdout {
            let mut lines = BufReader::new(s).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let _ = log_out.send(NativeBackupLogEvent {
                    job_id: job_id_out.clone(),
                    line,
                    is_stderr: false,
                    finished: false,
                    exit_code: None,
                });
            }
        }
    });

    let job_id_err = request.job_id.clone();
    let log_err = on_log.clone();
    let err_task = tokio::spawn(async move {
        if let Some(s) = stderr {
            let mut lines = BufReader::new(s).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let _ = log_err.send(NativeBackupLogEvent {
                    job_id: job_id_err.clone(),
                    line,
                    is_stderr: true,
                    finished: false,
                    exit_code: None,
                });
            }
        }
    });

    let status = tokio::select! {
        res = child.wait() => {
            res.map_err(|e| DbError::Io(format!("Failed waiting for `{program}`: {e}")))?
        }
        _ = cancel.cancelled() => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            state.unregister_execution(&request.job_id).await;
            let _ = out_task.await;
            let _ = err_task.await;
            let _ = on_log.send(NativeBackupLogEvent {
                job_id: request.job_id.clone(),
                line: "Cancelled by user.".into(),
                is_stderr: true,
                finished: true,
                exit_code: Some(-1),
            });
            return Err(DbError::Cancelled.into());
        }
    };

    state.unregister_execution(&request.job_id).await;
    let _ = out_task.await;
    let _ = err_task.await;

    let code = status.code().unwrap_or(-1);
    let _ = on_log.send(NativeBackupLogEvent {
        job_id: request.job_id.clone(),
        line: if code == 0 {
            "Completed successfully (exit code 0).".into()
        } else {
            format!("Process exited with code {code}.")
        },
        is_stderr: code != 0,
        finished: true,
        exit_code: Some(code),
    });

    state.record_audit_for_config(
        &config,
        if is_restore { "RESTORE" } else { "BACKUP" },
        format!(
            "Native {program} {} for database '{db}'",
            if is_restore { "restore" } else { "backup" }
        ),
        format!("{program} ({output_path})"),
        if code == 0 { "success" } else { "error" },
        Some(format!("exit_code={code}")),
    );

    if code != 0 {
        return Err(DbError::QueryFailed {
            message: format!("`{program}` exited with code {code}. See CLI output for details."),
            detail: None,
            line: None,
            col: None,
        }
        .into());
    }
    Ok(code)
}
