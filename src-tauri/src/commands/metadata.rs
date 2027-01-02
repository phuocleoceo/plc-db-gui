use crate::state::AppState;
use futures::StreamExt;
use plc_db_core::{
    CachedColumnMeta, CachedTableMeta, DatabaseInfo, ErrorPayload, MongoCollectionInfo,
    RedisKeyDetail, RedisKeyTreeNode, RoutineDef, SchemaCache, SchemaInfo, SequenceDef, TableRef,
    TableStructure, TableSummary, TriggerDef, TypeDef,
};
use std::collections::HashMap;
use std::sync::Arc;
use tauri::State;

/// Above this many changed tables, rebuild the schema cache in bulk instead.
const INCREMENTAL_REFRESH_MAX_TABLES: usize = 24;
/// Structure lookups in flight at once during an incremental refresh.
const INCREMENTAL_REFRESH_CONCURRENCY: usize = 6;

/// All metadata commands route through `state.get_meta_session(...)` so long-running
/// user queries never block the Object Tree, DDL viewer, or autocomplete (U-05).
#[tauri::command]
#[specta::specta]
pub async fn list_databases(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Vec<DatabaseInfo>, ErrorPayload> {
    let session = state
        .get_meta_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session.list_databases().await.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn list_schemas(
    state: State<'_, AppState>,
    session_id: String,
    database: Option<String>,
) -> Result<Vec<SchemaInfo>, ErrorPayload> {
    let session = state
        .get_meta_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session
        .list_schemas(database.as_deref())
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn list_tables(
    state: State<'_, AppState>,
    session_id: String,
    database: Option<String>,
    schema: Option<String>,
) -> Result<Vec<TableSummary>, ErrorPayload> {
    let session = state
        .get_meta_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session
        .list_tables(database.as_deref(), schema.as_deref())
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn list_triggers(
    state: State<'_, AppState>,
    session_id: String,
    database: Option<String>,
    schema: Option<String>,
) -> Result<Vec<TriggerDef>, ErrorPayload> {
    let session = state
        .get_meta_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session
        .list_triggers(database.as_deref(), schema.as_deref())
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn list_routines(
    state: State<'_, AppState>,
    session_id: String,
    database: Option<String>,
    schema: Option<String>,
) -> Result<Vec<RoutineDef>, ErrorPayload> {
    let session = state
        .get_meta_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session
        .list_routines(database.as_deref(), schema.as_deref())
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn list_sequences(
    state: State<'_, AppState>,
    session_id: String,
    database: Option<String>,
    schema: Option<String>,
) -> Result<Vec<SequenceDef>, ErrorPayload> {
    let session = state
        .get_meta_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session
        .list_sequences(database.as_deref(), schema.as_deref())
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn list_types(
    state: State<'_, AppState>,
    session_id: String,
    database: Option<String>,
    schema: Option<String>,
) -> Result<Vec<TypeDef>, ErrorPayload> {
    let session = state
        .get_meta_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session
        .list_types(database.as_deref(), schema.as_deref())
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn get_table_structure(
    state: State<'_, AppState>,
    session_id: String,
    schema: Option<String>,
    table: String,
) -> Result<TableStructure, ErrorPayload> {
    let session = state
        .get_meta_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session
        .get_table_structure(schema.as_deref(), &table)
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn list_referencing_tables(
    state: State<'_, AppState>,
    session_id: String,
    schema: Option<String>,
    table: String,
) -> Result<Vec<TableRef>, ErrorPayload> {
    let session = state
        .get_meta_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session
        .list_referencing_tables(schema.as_deref(), &table)
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn get_ddl(
    state: State<'_, AppState>,
    session_id: String,
    object_type: String,
    schema: Option<String>,
    name: String,
) -> Result<String, ErrorPayload> {
    let session = state
        .get_meta_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session
        .get_ddl(&object_type, schema.as_deref(), &name)
        .await
        .map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn get_schema_cache(
    state: State<'_, AppState>,
    session_id: String,
    database: Option<String>,
    force_refresh: bool,
) -> Result<SchemaCache, ErrorPayload> {
    let (existing, visible, build_lock) = {
        let guard = state.sessions.read().await;
        let entry = guard.get(&session_id);
        (
            entry.and_then(|e| e.schema_cache.clone()),
            entry.and_then(|e| e.config.visible_schemas.clone()),
            entry.map(|e| Arc::clone(&e.schema_build_lock)),
        )
    };
    let scope: &[String] = visible.as_deref().unwrap_or_default();

    if !force_refresh {
        if let Some(cached) = existing {
            return Ok(cached);
        }
    }

    // Deduplicate concurrent schema cache rebuilds across open tabs (P1-04).
    let _build_guard = match build_lock {
        Some(ref lock) => Some(lock.lock().await),
        None => None,
    };

    // Re-check cache after acquiring the build lock in case a sibling tab just built it.
    let existing = {
        let guard = state.sessions.read().await;
        guard.get(&session_id).and_then(|e| e.schema_cache.clone())
    };
    if !force_refresh {
        if let Some(cached) = existing {
            return Ok(cached);
        }
    }

    let session = state
        .get_meta_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;

    // U-10: Incremental schema cache refresh using lightweight catalog fingerprints
    if let Some(prev) = existing {
        if !prev.table_hashes.is_empty() {
            if let Ok(Some(new_hashes)) = session
                .schema_fingerprints_for(database.as_deref(), scope)
                .await
            {
                if new_hashes == prev.table_hashes {
                    // Nothing changed in catalog — return existing cache with same version
                    return Ok(prev);
                }

                // Added or modified tables.
                let cached_keys: std::collections::HashSet<String> = prev
                    .tables
                    .iter()
                    .map(|t| format!("{}.{}", t.schema.as_deref().unwrap_or("main"), t.name))
                    .collect();
                let changed: Vec<&String> = new_hashes
                    .iter()
                    .filter(|(key, hash)| {
                        prev.table_hashes.get(*key) != Some(*hash) || !cached_keys.contains(*key)
                    })
                    .map(|(key, _)| key)
                    .collect();

                // After a big migration one bulk rebuild beats hundreds of
                // per-table structure round trips: fall through to it.
                if changed.len() <= INCREMENTAL_REFRESH_MAX_TABLES {
                    let mut by_key: HashMap<String, CachedTableMeta> = prev
                        .tables
                        .into_iter()
                        .map(|t| {
                            let key =
                                format!("{}.{}", t.schema.as_deref().unwrap_or("main"), t.name);
                            (key, t)
                        })
                        .collect();

                    // Remove dropped tables
                    by_key.retain(|k, _| new_hashes.contains_key(k));

                    // Reload the changed tables a few at a time (they were fetched
                    // one after another: N round trips back to back).
                    let mut partial = false;
                    let mut first_error: Option<String> = None;
                    let known_schemas: Vec<String> = prev.schemas.clone();
                    let fetched: Vec<(String, plc_db_core::DbResult<TableStructure>)> =
                        futures::stream::iter(changed.into_iter().cloned())
                            .map(|key| {
                                let session = Arc::clone(&session);
                                let known_schemas = known_schemas.clone();
                                async move {
                                    // Prefer matching a known schema prefix so table/schema names
                                    // containing '.' are split unambiguously (P1-04).
                                    let (sch, tbl) = known_schemas
                                        .iter()
                                        .filter_map(|s| {
                                            key.strip_prefix(s.as_str())
                                                .and_then(|rest| rest.strip_prefix('.'))
                                                .map(|t| (Some(s.clone()), t.to_string()))
                                        })
                                        .max_by_key(|(s, _)| s.as_ref().map_or(0, String::len))
                                        .unwrap_or_else(|| match key.split_once('.') {
                                            Some((s, t)) => (Some(s.to_string()), t.to_string()),
                                            None => (None, key.clone()),
                                        });
                                    let res =
                                        session.get_table_structure(sch.as_deref(), &tbl).await;
                                    (key, res)
                                }
                            })
                            .buffer_unordered(INCREMENTAL_REFRESH_CONCURRENCY)
                            .collect()
                            .await;
                    for (key, res) in fetched {
                        match res {
                            Ok(st) => {
                                by_key.insert(
                                    key,
                                    CachedTableMeta {
                                        schema: st.schema,
                                        name: st.name,
                                        kind: st.kind,
                                        columns: st
                                            .columns
                                            .into_iter()
                                            .map(|c| CachedColumnMeta {
                                                name: c.name,
                                                data_type: c.data_type,
                                                is_primary_key: c.is_primary_key,
                                            })
                                            .collect(),
                                    },
                                );
                            }
                            Err(err) => {
                                partial = true;
                                if first_error.is_none() {
                                    first_error = Some(err.to_string());
                                }
                            }
                        }
                    }

                    let mut tables: Vec<CachedTableMeta> = by_key.into_values().collect();
                    tables
                        .sort_by(|a, b| a.schema.cmp(&b.schema).then_with(|| a.name.cmp(&b.name)));

                    let mut schemas_set: Vec<String> =
                        tables.iter().filter_map(|t| t.schema.clone()).collect();
                    schemas_set.sort();
                    schemas_set.dedup();

                    let next_version = prev.version + 1;
                    let updated = SchemaCache {
                        database: prev.database,
                        schemas: if schemas_set.is_empty() {
                            prev.schemas
                        } else {
                            schemas_set
                        },
                        tables,
                        version: next_version,
                        partial,
                        error: first_error,
                        table_hashes: new_hashes,
                    };

                    if let Some(entry) = state.sessions.write().await.get_mut(&session_id) {
                        // Not stored if the user changed the visible schemas meanwhile.
                        if entry.config.visible_schemas == visible {
                            entry.schema_version = next_version;
                            entry.schema_cache = Some(updated.clone());
                        }
                    }
                    return Ok(updated);
                }
            }
        }
    }

    let mut cache = session
        .build_schema_cache_for(database.as_deref(), scope)
        .await
        .map_err(ErrorPayload::from)?;

    if let Some(entry) = state.sessions.write().await.get_mut(&session_id) {
        entry.schema_version += 1;
        cache.version = entry.schema_version;
        // Not stored if the user changed the visible schemas meanwhile.
        if entry.config.visible_schemas == visible {
            entry.schema_cache = Some(cache.clone());
        }
    }

    Ok(cache)
}

#[tauri::command]
#[specta::specta]
pub async fn redis_scan_key_tree(
    state: State<'_, AppState>,
    session_id: String,
    pattern: String,
    count: u32,
) -> Result<Vec<RedisKeyTreeNode>, ErrorPayload> {
    let session = state
        .get_meta_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    let keys = session
        .redis_scan_keys(&pattern, count)
        .await
        .map_err(ErrorPayload::from)?;
    Ok(plc_db_drivers::redis::build_redis_key_tree(&keys, ':'))
}

#[tauri::command]
#[specta::specta]
pub async fn redis_get_key(
    state: State<'_, AppState>,
    session_id: String,
    key: String,
) -> Result<RedisKeyDetail, ErrorPayload> {
    let session = state
        .get_meta_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session.redis_get_key(&key).await.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn mongo_list_collections(
    state: State<'_, AppState>,
    session_id: String,
    database: String,
) -> Result<Vec<MongoCollectionInfo>, ErrorPayload> {
    let session = state
        .get_meta_session(&session_id)
        .await
        .map_err(ErrorPayload::from)?;
    session
        .mongo_list_collections(&database)
        .await
        .map_err(Into::into)
}
