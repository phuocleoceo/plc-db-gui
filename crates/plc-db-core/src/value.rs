use base64::Engine as _;
use serde::{Deserialize, Serialize};
use specta::Type;

/// Threshold (64 KiB) above which text/binary cells are sent as a preview
/// to the DataGrid and lazily loaded in full by the Cell Inspector.
pub const LARGE_CELL_PREVIEW_BYTES: usize = 64 * 1024;
const PREVIEW_CHAR_LIMIT: usize = 512;
const PREVIEW_BYTE_LIMIT: usize = 256;

/// Lossless intermediate representation of database values.
///
/// Big integers (> JS `Number.MAX_SAFE_INTEGER`), decimals, timestamps,
/// UUIDs, and binary payloads retain exact string/base64 representations
/// over IPC so editing another column in the same row never corrupts data.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "type", content = "value", rename_all = "camelCase")]
pub enum DbValue {
    Null,
    Bool(bool),
    /// Serialized as string to preserve full 64-bit integer precision in JS.
    Int64(String),
    Float64(f64),
    /// Arbitrary precision decimal preserved as string.
    Decimal(String),
    Text(String),
    /// Base64-encoded binary data.
    Bytes {
        base64: String,
        byte_len: u64,
    },
    Date(String),
    Time(String),
    Timestamp(String),
    Json(String),
    Uuid(String),
    Array(Vec<DbValue>),
    /// Large cell (>64KB) sent as preview to keep DataGrid IPC lightweight.
    Truncated {
        kind: TruncatedKind,
        preview: String,
        total_bytes: u64,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum TruncatedKind {
    Text,
    Json,
    Bytes,
}

impl DbValue {
    pub fn int64(v: i64) -> Self {
        Self::Int64(v.to_string())
    }

    pub fn uint64(v: u64) -> Self {
        Self::Int64(v.to_string())
    }

    pub fn bytes(data: &[u8]) -> Self {
        Self::Bytes {
            base64: base64::engine::general_purpose::STANDARD.encode(data),
            byte_len: data.len() as u64,
        }
    }

    /// Binary cell for the grid: values over [`LARGE_CELL_PREVIEW_BYTES`] become a
    /// hex preview of their first bytes **without** base64-encoding the whole
    /// payload first (a 50 MB blob used to cost ~67 MB encode + 50 MB decode).
    pub fn bytes_for_grid(data: &[u8]) -> Self {
        if data.len() > LARGE_CELL_PREVIEW_BYTES {
            Self::Truncated {
                kind: TruncatedKind::Bytes,
                preview: format!("0x{}", hex::encode(&data[..PREVIEW_BYTE_LIMIT])),
                total_bytes: data.len() as u64,
            }
        } else {
            Self::bytes(data)
        }
    }

    /// Text cell for the grid: copies only the preview prefix of large values.
    pub fn text_for_grid(s: &str) -> Self {
        if s.len() > LARGE_CELL_PREVIEW_BYTES {
            Self::Truncated {
                kind: TruncatedKind::Text,
                preview: s.chars().take(PREVIEW_CHAR_LIMIT).collect(),
                total_bytes: s.len() as u64,
            }
        } else {
            Self::Text(s.to_owned())
        }
    }

    /// Converts large text/json/binary values into `DbValue::Truncated`
    /// for grid rendering while keeping full values for export or inspector.
    pub fn into_grid_preview(self) -> Self {
        match self {
            Self::Text(s) if s.len() > LARGE_CELL_PREVIEW_BYTES => {
                let total_bytes = s.len() as u64;
                let preview: String = s.chars().take(PREVIEW_CHAR_LIMIT).collect();
                Self::Truncated {
                    kind: TruncatedKind::Text,
                    preview,
                    total_bytes,
                }
            }
            Self::Json(s) if s.len() > LARGE_CELL_PREVIEW_BYTES => {
                let total_bytes = s.len() as u64;
                let preview: String = s.chars().take(PREVIEW_CHAR_LIMIT).collect();
                Self::Truncated {
                    kind: TruncatedKind::Json,
                    preview,
                    total_bytes,
                }
            }
            Self::Bytes { base64, byte_len } if byte_len as usize > LARGE_CELL_PREVIEW_BYTES => {
                // Decode only the prefix that covers PREVIEW_BYTE_LIMIT bytes
                // (4 base64 chars per 3 bytes), not the whole payload.
                let prefix_chars = PREVIEW_BYTE_LIMIT.div_ceil(3) * 4;
                let prefix = &base64[..base64.len().min(prefix_chars)];
                let preview = base64::engine::general_purpose::STANDARD
                    .decode(prefix)
                    .map(|raw| {
                        let slice = &raw[..raw.len().min(PREVIEW_BYTE_LIMIT)];
                        format!("0x{}", hex::encode(slice))
                    })
                    .unwrap_or_else(|_| base64.chars().take(PREVIEW_CHAR_LIMIT).collect());
                Self::Truncated {
                    kind: TruncatedKind::Bytes,
                    preview,
                    total_bytes: byte_len,
                }
            }
            other => other,
        }
    }

    /// Human-readable string representation used for CSV export & display.
    pub fn to_display_string(&self) -> String {
        match self {
            Self::Null => String::new(),
            Self::Bool(b) => b.to_string(),
            Self::Int64(s) | Self::Decimal(s) | Self::Text(s) => s.clone(),
            Self::Float64(f) => f.to_string(),
            Self::Date(s) | Self::Time(s) | Self::Timestamp(s) | Self::Json(s) | Self::Uuid(s) => {
                s.clone()
            }
            Self::Bytes { base64, .. } => base64::engine::general_purpose::STANDARD
                .decode(base64)
                .map(|b| format!("0x{}", hex::encode(b)))
                .unwrap_or_else(|_| base64.clone()),
            Self::Array(items) => {
                let inner: Vec<String> = items.iter().map(Self::to_display_string).collect();
                format!("[{}]", inner.join(", "))
            }
            Self::Truncated {
                preview,
                total_bytes,
                ..
            } => format!("{preview}... ({total_bytes} bytes)"),
        }
    }

    pub fn to_json_value(&self) -> serde_json::Value {
        match self {
            Self::Null => serde_json::Value::Null,
            Self::Bool(b) => serde_json::Value::Bool(*b),
            Self::Int64(s) => {
                if let Ok(n) = s.parse::<i64>() {
                    serde_json::Value::Number(n.into())
                } else {
                    serde_json::Value::String(s.clone())
                }
            }
            Self::Float64(f) => serde_json::Number::from_f64(*f)
                .map(serde_json::Value::Number)
                .unwrap_or(serde_json::Value::Null),
            Self::Decimal(s)
            | Self::Text(s)
            | Self::Date(s)
            | Self::Time(s)
            | Self::Timestamp(s)
            | Self::Uuid(s) => serde_json::Value::String(s.clone()),
            Self::Json(s) => {
                serde_json::from_str(s).unwrap_or_else(|_| serde_json::Value::String(s.clone()))
            }
            Self::Bytes { base64, .. } => serde_json::Value::String(base64.clone()),
            Self::Array(items) => {
                serde_json::Value::Array(items.iter().map(Self::to_json_value).collect())
            }
            Self::Truncated { preview, .. } => serde_json::Value::String(preview.clone()),
        }
    }

    /// Rough heap + inline size, used to bound buffered rows by memory.
    pub fn approx_bytes(&self) -> usize {
        let heap = match self {
            Self::Null | Self::Bool(_) | Self::Float64(_) => 0,
            Self::Int64(s)
            | Self::Decimal(s)
            | Self::Text(s)
            | Self::Date(s)
            | Self::Time(s)
            | Self::Timestamp(s)
            | Self::Json(s)
            | Self::Uuid(s) => s.len(),
            Self::Bytes { base64, .. } => base64.len(),
            Self::Array(items) => items.iter().map(Self::approx_bytes).sum(),
            Self::Truncated { preview, .. } => preview.len(),
        };
        std::mem::size_of::<Self>() + heap
    }

    pub fn is_null(&self) -> bool {
        matches!(self, Self::Null)
    }
}

/// Full cell payload returned when the user opens Cell Inspector on a large cell.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CellInspectorPayload {
    pub column_name: String,
    pub value: DbValue,
    pub byte_len: u64,
    pub hex_dump: Option<String>,
    pub pretty_json: Option<String>,
}

#[cfg(test)]
mod grid_preview_tests {
    use super::*;

    #[test]
    fn small_values_are_kept_whole() {
        assert_eq!(
            DbValue::bytes_for_grid(&[1, 2, 3]),
            DbValue::bytes(&[1, 2, 3])
        );
        assert_eq!(DbValue::text_for_grid("hi"), DbValue::Text("hi".into()));
    }

    #[test]
    fn large_values_match_into_grid_preview() {
        let blob: Vec<u8> = (0..LARGE_CELL_PREVIEW_BYTES + 10)
            .map(|i| i as u8)
            .collect();
        assert_eq!(
            DbValue::bytes_for_grid(&blob),
            DbValue::bytes(&blob).into_grid_preview()
        );
        let text = "é".repeat(LARGE_CELL_PREVIEW_BYTES);
        assert_eq!(
            DbValue::text_for_grid(&text),
            DbValue::Text(text.clone()).into_grid_preview()
        );
    }
}
