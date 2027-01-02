//! Integration test helpers for `plc-db-gui`.

use chrono::Utc;
use plc_db_core::{ConnectionConfig, DatabaseEngine, EnvironmentTag, SslConfig};
use uuid::Uuid;

pub fn make_test_config(engine: DatabaseEngine) -> ConnectionConfig {
    let now = Utc::now().to_rfc3339();
    ConnectionConfig {
        id: Uuid::new_v4().to_string(),
        name: format!("test-{engine:?}"),
        folder_id: None,
        engine,
        host: Some("127.0.0.1".into()),
        port: engine.default_port(),
        username: None,
        password: None,
        has_password: false,
        database: None,
        file_path: None,
        connection_uri: None,
        ssl: SslConfig::default(),
        ssh_tunnel: None,
        environment: EnvironmentTag::Dev,
        color: None,
        read_only: false,
        redis_db: None,
        oracle_use_sid: false,
        auto_commit: false,
        visible_schemas: None,
        connect_timeout_secs: None,
        query_timeout_secs: None,
        keepalive_secs: None,
        tls_server_name: None,
        created_at: now.clone(),
        updated_at: now,
    }
}
