//! Identity keys, domain-separated signatures and hashing (protocol spec §2).

use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use std::fmt;
use zeroize::Zeroizing;

/// Domain strings (ASCII, no terminator). Every signature/hash uses a distinct one.
pub mod domain {
    pub const WORKSPACE: &[u8] = b"meshcore/ws/v1";
    pub const OP_ID: &[u8] = b"meshcore/op/v1";
    pub const SIG_OP: &[u8] = b"meshcore/sig/op/v1";
    pub const SIG_NOISE: &[u8] = b"meshcore/sig/noise/v1";
    pub const LAN_TAG: &[u8] = b"meshcore/lan/v1";
}

/// BLAKE3-256 over the concatenation of `parts`.
pub fn hash(parts: &[&[u8]]) -> [u8; 32] {
    let mut h = blake3::Hasher::new();
    for p in parts {
        h.update(p);
    }
    *h.finalize().as_bytes()
}

/// Fill a buffer from the OS CSPRNG.
pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    // getrandom only fails if the OS RNG is unavailable, in which case nothing is safe to do.
    #[allow(clippy::expect_used)]
    getrandom::fill(&mut b).expect("OS random number generator unavailable");
    b
}

macro_rules! id32 {
    ($name:ident, $doc:literal) => {
        #[doc = $doc]
        #[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
        pub struct $name(pub [u8; 32]);
        impl $name {
            pub fn to_hex(&self) -> String {
                hex::encode(self.0)
            }
            pub fn from_hex(s: &str) -> Option<Self> {
                let v = hex::decode(s).ok()?;
                Self::from_slice(&v)
            }
            pub fn from_slice(b: &[u8]) -> Option<Self> {
                <[u8; 32]>::try_from(b).ok().map(Self)
            }
            pub fn as_bytes(&self) -> &[u8; 32] {
                &self.0
            }
        }
        impl fmt::Debug for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "{}({}…)", stringify!($name), &self.to_hex()[..12])
            }
        }
        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.to_hex())
            }
        }
    };
}
id32!(PeerId, "A peer identity: 32-byte Ed25519 public key.");
id32!(
    WorkspaceId,
    "Self-certifying workspace id: H(domain ‖ owner ‖ nonce)."
);
id32!(OpId, "Operation id: H(domain ‖ op bytes).");

impl WorkspaceId {
    pub fn derive(owner: &PeerId, nonce: &[u8; 16]) -> Self {
        WorkspaceId(hash(&[domain::WORKSPACE, &owner.0, nonce]))
    }
    /// LAN discovery tag (protocol §6).
    pub fn lan_tag(&self) -> [u8; 8] {
        let h = hash(&[domain::LAN_TAG, &self.0]);
        let mut t = [0u8; 8];
        t.copy_from_slice(&h[..8]);
        t
    }
}

/// A device identity (Ed25519 signing key). The secret never leaves this type except via
/// [`Identity::secret_bytes`], which returns a zeroizing buffer for persistence.
pub struct Identity {
    key: SigningKey,
}

impl fmt::Debug for Identity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Identity({:?})", self.peer_id())
    }
}

impl Identity {
    pub fn generate() -> Self {
        let seed = Zeroizing::new(random_bytes::<32>());
        Identity {
            key: SigningKey::from_bytes(&seed),
        }
    }
    pub fn from_secret(seed: &[u8; 32]) -> Self {
        Identity {
            key: SigningKey::from_bytes(seed),
        }
    }
    pub fn secret_bytes(&self) -> Zeroizing<[u8; 32]> {
        Zeroizing::new(self.key.to_bytes())
    }
    pub fn peer_id(&self) -> PeerId {
        PeerId(self.key.verifying_key().to_bytes())
    }
    /// Sign `domain ‖ msg`.
    pub fn sign(&self, domain: &[u8], msg: &[u8]) -> [u8; 64] {
        let mut buf = Vec::with_capacity(domain.len() + msg.len());
        buf.extend_from_slice(domain);
        buf.extend_from_slice(msg);
        self.key.sign(&buf).to_bytes()
    }
}

/// Strictly verify an Ed25519 signature over `domain ‖ msg` (rejects small-order keys and
/// non-canonical encodings).
pub fn verify(peer: &PeerId, domain: &[u8], msg: &[u8], sig: &[u8; 64]) -> bool {
    let Ok(vk) = VerifyingKey::from_bytes(&peer.0) else {
        return false;
    };
    if vk.is_weak() {
        return false;
    }
    let mut buf = Vec::with_capacity(domain.len() + msg.len());
    buf.extend_from_slice(domain);
    buf.extend_from_slice(msg);
    vk.verify_strict(&buf, &Signature::from_bytes(sig)).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sign_verify_domain_separated() {
        let id = Identity::generate();
        let sig = id.sign(domain::SIG_OP, b"hello");
        assert!(verify(&id.peer_id(), domain::SIG_OP, b"hello", &sig));
        assert!(!verify(&id.peer_id(), domain::SIG_NOISE, b"hello", &sig));
        assert!(!verify(&id.peer_id(), domain::SIG_OP, b"hellp", &sig));
        let other = Identity::generate();
        assert!(!verify(&other.peer_id(), domain::SIG_OP, b"hello", &sig));
    }

    #[test]
    fn security_rejects_small_order_key() {
        // Identity point (small order) encoded: 0x01 followed by zeros.
        let mut pk = [0u8; 32];
        pk[0] = 1;
        assert!(!verify(&PeerId(pk), domain::SIG_OP, b"", &[0u8; 64]));
    }

    #[test]
    fn identity_roundtrip() {
        let id = Identity::generate();
        let id2 = Identity::from_secret(&id.secret_bytes());
        assert_eq!(id.peer_id(), id2.peer_id());
    }
}
