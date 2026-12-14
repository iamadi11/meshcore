//! Protocol limits (spec §1, §3, §4). Implementations must not exceed these.
pub const MAX_DEPS: usize = 32;
pub const MAX_NAME_BYTES: usize = 64;
pub const MAX_ID_BYTES: usize = 128;
pub const MAX_WS_NAME_BYTES: usize = 256;
pub const MAX_FIELDS: usize = 128;
pub const MAX_VALUE_DEPTH: usize = 8;
pub const MAX_TEXT_BYTES: usize = 16384;
pub const MAX_DEL_RANGES: usize = 256;
pub const MAX_SIGNED_OP_BYTES: usize = 262_144;
pub const MAX_RECORD_BYTES: usize = 1_048_576;
pub const MAX_OPS_PER_BATCH: usize = 256;
pub const MAX_VV_ENTRIES: usize = 4096;
pub const MAX_BLOB_CHUNK: usize = 262_144;
pub const MAX_HANDSHAKE_MSG: usize = 1024;
pub const MAX_ERROR_MSG_BYTES: usize = 256;
pub const MAX_AGENT_BYTES: usize = 64;
pub const MAX_BEACON_BYTES: usize = 1200;
pub const PROTOCOL_VERSION: i64 = 1;
/// Ops whose physical clock is further than this in our future are deferred (semantics §3).
pub const MAX_FUTURE_SKEW_MS: u64 = 24 * 3600 * 1000;
