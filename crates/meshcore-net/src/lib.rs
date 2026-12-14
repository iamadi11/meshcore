//! MeshCore networking: framed transports (TCP, WebSocket), Noise XX handshake with Ed25519
//! identity proofs, encrypted record streams carrying session messages, and LAN beacons.
//! Protocol spec §4 and §6. This crate moves messages; sync logic lives in `meshcore`.
#![forbid(unsafe_code)]

pub mod lan;
mod session;
mod transport;

pub use session::{accept, dial, Conn, ConnReader, ConnWriter};
pub use transport::{parse_addr, Addr, FrameReader, FrameWriter};

use std::time::Duration;

/// Handshake must complete within this time (spec §4.2).
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// Dial (TCP connect + WS upgrade) timeout.
pub const DIAL_TIMEOUT: Duration = Duration::from_secs(10);
/// Noise protocol name.
pub const NOISE_PARAMS: &str = "Noise_XX_25519_ChaChaPoly_BLAKE2s";
/// Noise prologue.
pub const PROLOGUE: &[u8] = b"meshcore/1";
/// Supported session protocol versions.
pub const VERSIONS: &[u64] = &[1];

#[derive(Debug, thiserror::Error)]
pub enum NetError {
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("websocket: {0}")]
    Ws(String),
    #[error("noise: {0}")]
    Noise(String),
    #[error("connection closed")]
    Closed,
    #[error("timeout")]
    Timeout,
    #[error("frame or record too large")]
    TooLarge,
    #[error("identity proof invalid")]
    BadIdentity,
    #[error("remote identity {got} does not match expected {expected}")]
    IdentityMismatch { expected: String, got: String },
    #[error("protocol: {0}")]
    Protocol(String),
    #[error("no common protocol version")]
    Version,
    #[error("bad address: {0}")]
    BadAddr(String),
}

impl NetError {
    /// Short stable kind for diagnostics (`dial_failed`, `handshake_failed`, ...).
    pub fn kind(&self) -> &'static str {
        match self {
            NetError::Io(_) | NetError::BadAddr(_) => "dial_failed",
            NetError::Timeout => "timeout",
            NetError::IdentityMismatch { .. } => "identity_mismatch",
            NetError::BadIdentity | NetError::Noise(_) => "handshake_failed",
            NetError::Version => "unsupported_version",
            NetError::Closed => "closed",
            _ => "protocol_error",
        }
    }
}

impl From<meshcore_proto::ProtoError> for NetError {
    fn from(e: meshcore_proto::ProtoError) -> Self {
        NetError::Protocol(e.to_string())
    }
}
