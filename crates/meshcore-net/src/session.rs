//! Noise XX handshake with identity proofs (spec §4.2), encrypted record stream (§4.3) and
//! `hello` version negotiation (§4.5 step 1).
use crate::transport::{self, FrameReader, FrameWriter, MAX_FRAME};
use crate::{NetError, HANDSHAKE_TIMEOUT, NOISE_PARAMS, PROLOGUE, VERSIONS};
use meshcore_proto::crypto::{self, domain};
use meshcore_proto::limits::{MAX_HANDSHAKE_MSG, MAX_RECORD_BYTES};
use meshcore_proto::{Identity, IdentityProof, Message, PeerId};
use snow::StatelessTransportState;
use std::sync::Arc;

const TAG: usize = 16;
const MAX_CHUNK: usize = MAX_FRAME - TAG;

/// An authenticated, encrypted session with a remote peer.
#[derive(Debug)]
pub struct Conn {
    pub remote: PeerId,
    /// Transport address of the remote, e.g. `tcp://1.2.3.4:5678`.
    pub remote_addr: String,
    pub version: u64,
    pub agent: String,
    pub initiator: bool,
    pub reader: ConnReader,
    pub writer: ConnWriter,
}

#[derive(Debug)]
pub struct ConnReader {
    frames: FrameReader,
    ts: Arc<StatelessTransportState>,
    nonce: u64,
    buf: Vec<u8>,
}

#[derive(Debug)]
pub struct ConnWriter {
    frames: FrameWriter,
    ts: Arc<StatelessTransportState>,
    nonce: u64,
}

impl ConnReader {
    /// Receive the next session message.
    pub async fn recv(&mut self) -> Result<Message, NetError> {
        loop {
            if self.buf.len() >= 4 {
                let len = u32::from_be_bytes([self.buf[0], self.buf[1], self.buf[2], self.buf[3]])
                    as usize;
                if len > MAX_RECORD_BYTES {
                    return Err(NetError::TooLarge);
                }
                if self.buf.len() >= 4 + len {
                    let rec: Vec<u8> = self.buf.drain(..4 + len).skip(4).collect();
                    return Ok(Message::decode(&rec)?);
                }
            }
            let frame = self.frames.recv().await?;
            let mut pt = vec![0u8; frame.len()];
            let n = self
                .ts
                .read_message(self.nonce, &frame, &mut pt)
                .map_err(|e| NetError::Noise(e.to_string()))?;
            self.nonce += 1;
            self.buf.extend_from_slice(&pt[..n]);
        }
    }
}

impl ConnWriter {
    /// Send one session message.
    pub async fn send(&mut self, m: &Message) -> Result<(), NetError> {
        let enc = m.encode();
        if enc.len() > MAX_RECORD_BYTES {
            return Err(NetError::TooLarge);
        }
        let mut rec = Vec::with_capacity(enc.len() + 4);
        rec.extend_from_slice(&(enc.len() as u32).to_be_bytes());
        rec.extend_from_slice(&enc);
        let mut ct = vec![0u8; MAX_FRAME];
        for chunk in rec.chunks(MAX_CHUNK) {
            let n = self
                .ts
                .write_message(self.nonce, chunk, &mut ct)
                .map_err(|e| NetError::Noise(e.to_string()))?;
            self.nonce += 1;
            self.frames.send(&ct[..n]).await?;
        }
        Ok(())
    }

    pub async fn close(&mut self) {
        self.frames.close().await;
    }
}

fn noise_err(e: snow::Error) -> NetError {
    NetError::Noise(e.to_string())
}

fn verify_proof(payload: &[u8], remote_static: Option<&[u8]>) -> Result<PeerId, NetError> {
    let proof = IdentityProof::decode(payload).map_err(|_| NetError::BadIdentity)?;
    let rs = remote_static.ok_or(NetError::BadIdentity)?;
    if !crypto::verify(&proof.id, domain::SIG_NOISE, rs, &proof.sig) {
        return Err(NetError::BadIdentity);
    }
    Ok(proof.id)
}

async fn recv_hs(r: &mut FrameReader) -> Result<Vec<u8>, NetError> {
    let f = r.recv().await?;
    if f.len() > MAX_HANDSHAKE_MSG {
        return Err(NetError::TooLarge);
    }
    Ok(f)
}

async fn handshake(
    r: &mut FrameReader,
    w: &mut FrameWriter,
    id: &Identity,
    initiator: bool,
) -> Result<(PeerId, StatelessTransportState), NetError> {
    let params = NOISE_PARAMS.parse().map_err(noise_err)?;
    let builder = snow::Builder::new(params);
    let kp = builder.generate_keypair().map_err(noise_err)?;
    let builder = snow::Builder::new(NOISE_PARAMS.parse().map_err(noise_err)?)
        .local_private_key(&kp.private)
        .map_err(noise_err)?
        .prologue(PROLOGUE)
        .map_err(noise_err)?;
    let proof = IdentityProof {
        id: id.peer_id(),
        sig: id.sign(domain::SIG_NOISE, &kp.public),
    }
    .encode();
    let mut out = vec![0u8; MAX_HANDSHAKE_MSG];
    let mut payload = vec![0u8; MAX_HANDSHAKE_MSG];
    let remote;
    let mut hs;
    if initiator {
        hs = builder.build_initiator().map_err(noise_err)?;
        let n = hs.write_message(&[], &mut out).map_err(noise_err)?;
        w.send(&out[..n]).await?;
        let m2 = recv_hs(r).await?;
        let n = hs.read_message(&m2, &mut payload).map_err(noise_err)?;
        remote = verify_proof(&payload[..n], hs.get_remote_static())?;
        let n = hs.write_message(&proof, &mut out).map_err(noise_err)?;
        w.send(&out[..n]).await?;
    } else {
        hs = builder.build_responder().map_err(noise_err)?;
        let m1 = recv_hs(r).await?;
        hs.read_message(&m1, &mut payload).map_err(noise_err)?;
        let n = hs.write_message(&proof, &mut out).map_err(noise_err)?;
        w.send(&out[..n]).await?;
        let m3 = recv_hs(r).await?;
        let n = hs.read_message(&m3, &mut payload).map_err(noise_err)?;
        remote = verify_proof(&payload[..n], hs.get_remote_static())?;
    }
    Ok((
        remote,
        hs.into_stateless_transport_mode().map_err(noise_err)?,
    ))
}

async fn establish(
    mut r: FrameReader,
    mut w: FrameWriter,
    remote_addr: String,
    id: &Identity,
    initiator: bool,
    expected: Option<PeerId>,
    agent: &str,
) -> Result<Conn, NetError> {
    let fut = async {
        let (remote, ts) = handshake(&mut r, &mut w, id, initiator).await?;
        if let Some(exp) = expected {
            if exp != remote {
                return Err(NetError::IdentityMismatch {
                    expected: exp.to_hex(),
                    got: remote.to_hex(),
                });
            }
        }
        let ts = Arc::new(ts);
        let mut reader = ConnReader {
            frames: r,
            ts: ts.clone(),
            nonce: 0,
            buf: Vec::new(),
        };
        let mut writer = ConnWriter {
            frames: w,
            ts,
            nonce: 0,
        };
        writer
            .send(&Message::Hello {
                versions: VERSIONS.to_vec(),
                agent: agent.to_owned(),
            })
            .await?;
        let (versions, ragent) = match reader.recv().await? {
            Message::Hello { versions, agent } => (versions, agent),
            // Only the message type is reported: payloads may be large or sensitive (T-20).
            other => {
                let kind = std::mem::discriminant(&other);
                return Err(NetError::Protocol(format!(
                    "expected hello, got another message type ({kind:?})"
                )));
            }
        };
        let version = VERSIONS
            .iter()
            .filter(|v| versions.contains(v))
            .max()
            .copied();
        let Some(version) = version else {
            let _ = writer
                .send(&Message::error(
                    "unsupported_version",
                    None,
                    "no common version",
                ))
                .await;
            return Err(NetError::Version);
        };
        Ok(Conn {
            remote,
            remote_addr,
            version,
            agent: ragent,
            initiator,
            reader,
            writer,
        })
    };
    tokio::time::timeout(HANDSHAKE_TIMEOUT, fut)
        .await
        .map_err(|_| NetError::Timeout)?
}

/// Dial `addr` (`tcp://` or `ws://`) and authenticate. If `expected` is set, the remote must
/// prove that identity.
pub async fn dial(
    addr: &str,
    id: &Identity,
    expected: Option<PeerId>,
    agent: &str,
) -> Result<Conn, NetError> {
    let a = transport::parse_addr(addr)?;
    let (r, w, remote_addr) = transport::connect(&a).await?;
    establish(r, w, remote_addr, id, true, expected, agent).await
}

/// Authenticate an accepted TCP connection (optionally a WebSocket upgrade).
pub async fn accept(
    stream: tokio::net::TcpStream,
    websocket: bool,
    id: &Identity,
    agent: &str,
) -> Result<Conn, NetError> {
    let (r, w, remote_addr) = transport::from_accepted(stream, websocket).await?;
    establish(r, w, remote_addr, id, false, None, agent).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use meshcore_proto::WorkspaceId;
    use tokio::net::TcpListener;

    async fn pair(
        websocket: bool,
        expected: Option<PeerId>,
    ) -> (
        Result<Conn, NetError>,
        Result<Conn, NetError>,
        PeerId,
        PeerId,
    ) {
        let a = Identity::generate();
        let b = Identity::generate();
        let (pa, pb) = (a.peer_id(), b.peer_id());
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let srv = tokio::spawn(async move {
            let (s, _) = l.accept().await.unwrap();
            accept(s, websocket, &b, "server").await
        });
        let scheme = if websocket { "ws" } else { "tcp" };
        let c = dial(
            &format!("{scheme}://127.0.0.1:{port}"),
            &a,
            expected.or(Some(pb)),
            "client",
        )
        .await;
        (c, srv.await.unwrap(), pa, pb)
    }

    #[tokio::test]
    async fn tcp_and_ws_sessions_exchange_messages() {
        for ws in [false, true] {
            let (c, s, pa, pb) = pair(ws, None).await;
            let (mut c, mut s) = (c.unwrap(), s.unwrap());
            assert_eq!(c.remote, pb);
            assert_eq!(s.remote, pa);
            assert_eq!(c.version, 1);
            // A record larger than one Noise frame is split and reassembled.
            let big = Message::Ops {
                ws: WorkspaceId([1; 32]),
                ops: vec![vec![7u8; 200_000]],
            };
            c.writer.send(&big).await.unwrap();
            c.writer.send(&Message::Ping { n: 1 }).await.unwrap();
            assert_eq!(s.reader.recv().await.unwrap(), big);
            assert_eq!(s.reader.recv().await.unwrap(), Message::Ping { n: 1 });
            s.writer.send(&Message::Pong { n: 1 }).await.unwrap();
            assert_eq!(c.reader.recv().await.unwrap(), Message::Pong { n: 1 });
        }
    }

    #[tokio::test]
    async fn security_identity_mismatch_rejected() {
        let wrong = Identity::generate().peer_id();
        let (c, _s, _, _) = pair(false, Some(wrong)).await;
        assert!(matches!(c, Err(NetError::IdentityMismatch { .. })));
    }

    #[tokio::test]
    async fn security_garbage_handshake_rejected() {
        let b = Identity::generate();
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let srv = tokio::spawn(async move {
            let (s, _) = l.accept().await.unwrap();
            accept(s, false, &b, "server").await
        });
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        use tokio::io::AsyncWriteExt;
        s.write_all(&[0x00, 0x05, 1, 2, 3, 4, 5]).await.unwrap(); // too short for msg1 -> noise error
        s.write_all(&[0xff, 0xff]).await.unwrap();
        drop(s);
        assert!(srv.await.unwrap().is_err());
    }

    #[tokio::test]
    async fn security_oversized_handshake_frame_rejected() {
        let b = Identity::generate();
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let srv = tokio::spawn(async move {
            let (s, _) = l.accept().await.unwrap();
            accept(s, false, &b, "server").await
        });
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        use tokio::io::AsyncWriteExt;
        let mut f = vec![0x08, 0x00];
        f.extend(vec![0u8; 2048]);
        s.write_all(&f).await.unwrap();
        assert!(matches!(srv.await.unwrap(), Err(NetError::TooLarge)));
    }
}
