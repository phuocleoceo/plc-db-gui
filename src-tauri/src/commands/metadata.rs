use crate::state::AppState;
use plc_db_core::{
    CachedColumnMeta, CachedTableMeta, DatabaseInfo, ErrorPayload, MongoCollectionInfo,
    RedisKeyDetail, RedisKeyTreeNode, RoutineDef, SchemaCache, SchemaInfo, TableStructure,
    TableSummary, TriggerDef,
};
use std::collections::HashMap;
use tauri::State;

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
    let existing = {
        state
            .sessions
            .read()
            .await
            .get(&session_id)
            .and_then(|e| e.schema_cache.clone())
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
            if let Ok(Some(new_hashes)) = session.schema_fingerprints(database.as_deref()).await {
                if new_hashes == prev.table_hashes {
                    // Nothing changed in catalog — return existing cache with same version
                    return Ok(prev);
                }

                let mut by_key: HashMap<String, CachedTableMeta> = prev
                    .tables
                    .into_iter()
                    .map(|t| {
                        let key = format!(
                            "{}.{}",
                            t.schema.as_deref().unwrap_or("main"),
                            t.name
                        );
                        (key, t)
                    })
                    .collect();

                // Remove dropped tables
                by_key.retain(|k, _| new_hashes.contains_key(k));

                // Reload only added or modified tables
                let mut partial = false;
                let mut first_error: Option<String> = None;
                for (key, hash) in &new_hashes {
                    let unchanged = prev
                        .table_hashes
                        .get(key)
                        .is_some_and(|old_hash| old_hash == hash);
                    if unchanged && by_key.contains_key(key) {
                        continue;
                    }
                    let (sch, tbl) = match key.split_once('.') {
                        Some((s, t)) => (Some(s), t),
                        None => (None, key.as_str()),
                    };
                    match session.get_table_structure(sch, tbl).await {
                        Ok(st) => {
                            by_key.insert(
                                key.clone(),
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
                tables.sort_by(|a, b| a.schema.cmp(&b.schema).then_with(|| a.name.cmp(&b.name)));

                let mut schemas_set: Vec<String> = tables
                    .iter()
                    .filter_map(|t| t.schema.clone())
                    .collect();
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
                    entry.schema_version = next_version;
                    entry.schema_cache = Some(updated.clone());
                }
                return Ok(updated);
            }
        }
    }

    let mut cache = session
        .build_schema_cache(database.as_deref())
        .await
        .map_err(ErrorPayload::from)?;

    if let Some(entry) = state.sessions.write().await.get_mut(&session_id) {
        entry.schema_version += 1;
        cache.version = entry.schema_version;
        entry.schema_cache = Some(cache.clone());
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
