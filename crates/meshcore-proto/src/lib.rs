//! MeshCore wire protocol: deterministic CBOR, identities, signed operations, session
//! messages, tickets and beacons. Pure: no I/O. See `specifications/protocol/`.
#![forbid(unsafe_code)]

pub mod cbor;
pub mod crypto;
mod field;
pub mod limits;
pub mod msg;
pub mod op;

pub use cbor::Value;
pub use crypto::{Identity, OpId, PeerId, WorkspaceId};
pub use msg::{Beacon, IdentityProof, Message, Ticket, VersionVector};
pub use op::{Body, CharId, DelRange, Op, Role, SignedOp};

/// Protocol-level validation errors.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ProtoError {
    #[error("cbor: {0}")]
    Cbor(#[from] cbor::CborError),
    #[error("missing field {0}")]
    Missing(&'static str),
    #[error("invalid: {0}")]
    Invalid(&'static str),
    #[error("unknown key in {0}")]
    UnknownKey(&'static str),
    #[error("signature verification failed")]
    BadSignature,
    #[error("too large")]
    TooLarge,
}
