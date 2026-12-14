use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum IoJobStatus {
    Running,
    Completed,
    Cancelled,
    Failed,
}

/// Progress update streamed from Rust to the UI (~every 100ms) during
/// streaming Export, Import, or large `.sql` file execution.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct IoProgressEvent {
    pub job_id: String,
    pub rows_processed: u64,
    pub bytes_processed: u64,
    pub total_bytes: Option<u64>,
    pub elapsed_ms: u64,
    pub status: IoJobStatus,
    pub message: Option<String>,
    pub error: Option<String>,
}
