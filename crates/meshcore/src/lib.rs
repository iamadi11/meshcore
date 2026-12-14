//! MeshCore: an embeddable, serverless peer-to-peer data node.
//!
//! A [`Node`] owns a device identity, a local SQLite database, replicas of the workspaces it
//! belongs to, and authenticated sessions with other peers. Applications create workspaces,
//! invite peers, write records/text/blobs, and receive [`Event`]s; MeshCore replicates
//! everything directly between peers. See `docs/development/api.md` and the protocol spec.
#![forbid(unsafe_code)]

mod api;
mod conn;
pub mod json;

use meshcore_engine::{IngestError, Ingested, Workspace};
use meshcore_net::NetError;
use meshcore_proto::op::hlc_next;
use meshcore_proto::{
    Body, Identity, Message, Op, OpId, PeerId, Role, SignedOp, Ticket, Value, WorkspaceId,
};
use meshcore_store::Store;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, mpsc, oneshot, watch};

pub use meshcore_engine::Record;
pub use meshcore_proto as proto;

/// Agent string sent in `hello`.
pub const AGENT: &str = concat!("meshcore-rs/", env!("CARGO_PKG_VERSION"));
/// Maximum blob size accepted or created (64 MiB).
pub const MAX_BLOB_BYTES: usize = 64 * 1024 * 1024;
/// Maximum concurrent sessions.
pub const MAX_CONNECTIONS: usize = 64;

/// Node configuration.
#[derive(Debug, Clone)]
pub struct Config {
    /// Directory for `meshcore.db` and `identity.key`. `None` = in-memory, ephemeral identity.
    pub data_dir: Option<PathBuf>,
    /// TCP listen address (e.g. `0.0.0.0:7400`, port 0 = ephemeral).
    pub listen_tcp: Option<String>,
    /// WebSocket listen address for browser peers.
    pub listen_ws: Option<String>,
    /// Addresses to advertise in tickets; derived from listeners when empty.
    pub advertise: Vec<String>,
    /// Enable LAN multicast discovery.
    pub lan: bool,
    /// LAN discovery UDP port (default 7499).
    pub lan_port: u16,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            data_dir: None,
            listen_tcp: None,
            listen_ws: None,
            advertise: vec![],
            lan: false,
            lan_port: meshcore_net::lan::PORT,
        }
    }
}

/// Errors returned by the node API.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("bad arguments: {0}")]
    BadArgs(String),
    #[error("unknown workspace")]
    UnknownWorkspace,
    #[error("not authorized: {0}")]
    NotAuthorized(String),
    #[error("invalid op: {0}")]
    InvalidOp(String),
    #[error("not found")]
    NotFound,
    #[error("storage: {0}")]
    Io(String),
    #[error("network: {0}")]
    Network(String),
    #[error("unknown method {0}")]
    UnknownMethod(String),
}

impl Error {
    pub fn code(&self) -> &'static str {
        match self {
            Error::BadArgs(_) => "bad_args",
            Error::UnknownWorkspace => "unknown_workspace",
            Error::NotAuthorized(_) => "not_authorized",
            Error::InvalidOp(_) => "invalid_op",
            Error::NotFound => "not_found",
            Error::Io(_) => "io",
            Error::Network(_) => "network",
            Error::UnknownMethod(_) => "unknown_method",
        }
    }
}

impl From<meshcore_store::StoreError> for Error {
    fn from(e: meshcore_store::StoreError) -> Self {
        Error::Io(e.to_string())
    }
}
impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::Io(e.to_string())
    }
}
impl From<NetError> for Error {
    fn from(e: NetError) -> Self {
        Error::Network(format!("{}: {e}", e.kind()))
    }
}

/// Notifications for applications.
#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Op {
        ws: WorkspaceId,
        op: OpId,
        kind: &'static str,
        author: PeerId,
        local: bool,
    },
    Peer {
        peer: PeerId,
        addr: String,
        connected: bool,
        error: Option<String>,
    },
    Synced {
        ws: WorkspaceId,
        peer: PeerId,
    },
    Rejected {
        ws: WorkspaceId,
        peer: PeerId,
        error: String,
    },
    RemoteError {
        peer: PeerId,
        code: String,
        msg: String,
    },
}

impl Event {
    pub fn to_json(&self) -> serde_json::Value {
        use serde_json::json;
        match self {
            Event::Op {
                ws,
                op,
                kind,
                author,
                local,
            } => {
                json!({"type":"op","ws":ws.to_hex(),"op":op.to_hex(),"kind":kind,"author":author.to_hex(),"local":local})
            }
            Event::Peer {
                peer,
                addr,
                connected,
                error,
            } => {
                json!({"type":"peer","peer":peer.to_hex(),"addr":addr,"state": if *connected {"connected"} else {"disconnected"},"error":error})
            }
            Event::Synced { ws, peer } => {
                json!({"type":"synced","ws":ws.to_hex(),"peer":peer.to_hex()})
            }
            Event::Rejected { ws, peer, error } => {
                json!({"type":"rejected","ws":ws.to_hex(),"peer":peer.to_hex(),"error":error})
            }
            Event::RemoteError { peer, code, msg } => {
                json!({"type":"remote_error","peer":peer.to_hex(),"code":code,"msg":msg})
            }
        }
    }
}

/// Snapshot of one session for diagnostics.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnInfo {
    pub peer: PeerId,
    pub addr: String,
    pub outbound: bool,
}

/// A dial target with reconnect backoff.
#[derive(Debug, Clone)]
pub(crate) struct Target {
    pub(crate) addr: String,
    pub(crate) peer: Option<PeerId>,
    pub(crate) next_attempt: Instant,
    pub(crate) backoff: Duration,
    pub(crate) dialing: bool,
    pub(crate) last_error: Option<String>,
}

pub(crate) struct ConnState {
    pub(crate) remote: PeerId,
    pub(crate) addr: String,
    pub(crate) outbound: bool,
    pub(crate) tx: mpsc::Sender<Message>,
    /// Workspaces this peer receives live ops for (it sent `sync` and is authorised).
    pub(crate) subs: HashSet<WorkspaceId>,
    /// Workspaces we sent `sync` for on this session.
    pub(crate) sent_sync: HashSet<WorkspaceId>,
    /// Workspaces whose backlog is being streamed to this peer (one stream per workspace).
    pub(crate) streaming: HashSet<WorkspaceId>,
    /// Re-`sync` state per workspace (missing deps / transient refusals seen from this peer).
    pub(crate) resync: HashMap<WorkspaceId, ResyncState>,
}

/// Backoff state for re-requesting `sync` from one peer for one workspace.
#[derive(Default)]
pub(crate) struct ResyncState {
    pub(crate) scheduled: bool,
    /// A resync was already sent on this session.
    pub(crate) fired: bool,
    /// Ops were applied from this peer since the last resync was scheduled.
    pub(crate) progressed: bool,
    pub(crate) delay: std::time::Duration,
    /// Consecutive resyncs that applied nothing.
    pub(crate) idle_rounds: u32,
}

pub(crate) struct BlobWait {
    pub(crate) outstanding: usize,
    pub(crate) tx: Vec<oneshot::Sender<Result<usize, Error>>>,
    pub(crate) partial: HashMap<u64, Vec<u8>>,
}

pub(crate) struct St {
    pub(crate) store: Store,
    pub(crate) wss: HashMap<WorkspaceId, Workspace>,
    pub(crate) conns: HashMap<u64, ConnState>,
    /// Workspaces being joined: ws → inviter.
    pub(crate) wanted: HashMap<WorkspaceId, PeerId>,
    pub(crate) blob_waits: HashMap<(WorkspaceId, [u8; 32]), BlobWait>,
    pub(crate) targets: Vec<Target>,
}

pub(crate) struct Inner {
    pub(crate) identity: Identity,
    pub(crate) st: Mutex<St>,
    pub(crate) events: broadcast::Sender<Event>,
    pub(crate) listen: Mutex<Vec<String>>,
    pub(crate) advertise: Vec<String>,
    pub(crate) next_conn: AtomicU64,
    pub(crate) shutdown: watch::Sender<bool>,
    pub(crate) kick: tokio::sync::Notify,
}

/// An embeddable MeshCore peer. Cheap to clone (shared handle).
#[derive(Clone)]
pub struct Node {
    pub(crate) inner: Arc<Inner>,
}

impl std::fmt::Debug for Node {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Node({})", self.peer_id())
    }
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn load_identity(dir: &Path) -> Result<Identity, Error> {
    let path = dir.join("identity.key");
    if path.exists() {
        let b = std::fs::read(&path)?;
        let seed: [u8; 32] = b
            .as_slice()
            .try_into()
            .map_err(|_| Error::Io("identity.key must be 32 bytes".into()))?;
        return Ok(Identity::from_secret(&seed));
    }
    let id = Identity::generate();
    let tmp = dir.join("identity.key.tmp");
    {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let _ = std::fs::remove_file(&tmp);
        let mut f = opts.open(&tmp)?;
        f.write_all(&id.secret_bytes()[..])?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, &path)?;
    Ok(id)
}

fn local_addrs(bound: std::net::SocketAddr, scheme: &str) -> Vec<String> {
    if !bound.ip().is_unspecified() {
        return vec![format!("{scheme}://{bound}")];
    }
    let mut v = vec![format!("{scheme}://127.0.0.1:{}", bound.port())];
    // Discover the primary LAN address without sending traffic.
    if let Ok(s) = std::net::UdpSocket::bind("0.0.0.0:0") {
        if s.connect("239.255.42.99:7499").is_ok() {
            if let Ok(a) = s.local_addr() {
                if !a.ip().is_loopback() && !a.ip().is_unspecified() {
                    v.push(format!("{scheme}://{}:{}", a.ip(), bound.port()));
                }
            }
        }
    }
    v
}

impl Node {
    /// Open (or create) a node. Must be called inside a tokio runtime.
    pub async fn open(config: Config) -> Result<Node, Error> {
        let (store, identity) = match &config.data_dir {
            Some(d) => {
                std::fs::create_dir_all(d)?;
                (Store::open(&d.join("meshcore.db"))?, load_identity(d)?)
            }
            None => (Store::open_in_memory()?, Identity::generate()),
        };
        let mut wss = HashMap::new();
        for ws in store.workspaces()? {
            let mut w = Workspace::new(ws);
            for (i, bytes) in store.load_ops(&ws)?.into_iter().enumerate() {
                let s = SignedOp::decode(&bytes)
                    .map_err(|e| Error::Io(format!("corrupt op row {i} in workspace {ws}: {e}")))?;
                // The local log was validated when first ingested and is stored in apply order;
                // the far-future clock policy does not apply to replay (the wall clock may have
                // moved backwards since), so replay with an unbounded "now".
                match w.ingest(s, u64::MAX) {
                    Ok(_) => {}
                    Err(e) => {
                        return Err(Error::Io(format!(
                            "stored op {i} in workspace {ws} fails validation: {e}"
                        )))
                    }
                }
            }
            wss.insert(ws, w);
        }
        let wanted = match store.kv_get("wanted")? {
            Some(b) => serde_json::from_slice::<HashMap<String, String>>(&b)
                .unwrap_or_default()
                .into_iter()
                .filter_map(|(w, p)| Some((WorkspaceId::from_hex(&w)?, PeerId::from_hex(&p)?)))
                .collect(),
            None => HashMap::new(),
        };
        let targets = match store.kv_get("targets")? {
            Some(b) => serde_json::from_slice::<Vec<(String, Option<String>)>>(&b)
                .unwrap_or_default()
                .into_iter()
                .map(|(addr, p)| Target {
                    addr,
                    peer: p.and_then(|p| PeerId::from_hex(&p)),
                    next_attempt: Instant::now(),
                    backoff: Duration::from_secs(1),
                    dialing: false,
                    last_error: None,
                })
                .collect(),
            None => vec![],
        };
        let (events, _) = broadcast::channel(1024);
        let (shutdown, _) = watch::channel(false);
        let node = Node {
            inner: Arc::new(Inner {
                identity,
                st: Mutex::new(St {
                    store,
                    wss,
                    conns: HashMap::new(),
                    wanted,
                    blob_waits: HashMap::new(),
                    targets,
                }),
                events,
                listen: Mutex::new(vec![]),
                advertise: config.advertise.clone(),
                next_conn: AtomicU64::new(1),
                shutdown,
                kick: tokio::sync::Notify::new(),
            }),
        };
        let mut lan_port = None;
        if let Some(a) = &config.listen_tcp {
            let l = tokio::net::TcpListener::bind(a).await?;
            let bound = l.local_addr()?;
            lan_port = Some(bound.port());
            node.inner
                .listen
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .extend(local_addrs(bound, "tcp"));
            tokio::spawn(conn::accept_loop(node.clone(), l, false));
        }
        if let Some(a) = &config.listen_ws {
            let l = tokio::net::TcpListener::bind(a).await?;
            let bound = l.local_addr()?;
            node.inner
                .listen
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .extend(local_addrs(bound, "ws"));
            tokio::spawn(conn::accept_loop(node.clone(), l, true));
        }
        tokio::spawn(conn::connector_loop(node.clone()));
        if config.lan {
            if let Some(port) = lan_port {
                conn::start_lan(node.clone(), config.lan_port, port)?;
            }
        }
        Ok(node)
    }

    pub(crate) fn st(&self) -> MutexGuard<'_, St> {
        // A panic while holding the lock leaves state consistent at op granularity; continue.
        self.inner.st.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub(crate) fn emit(&self, e: Event) {
        let _ = self.inner.events.send(e);
    }

    pub fn peer_id(&self) -> PeerId {
        self.inner.identity.peer_id()
    }

    /// Subscribe to events.
    pub fn subscribe(&self) -> broadcast::Receiver<Event> {
        self.inner.events.subscribe()
    }

    /// Listening addresses (`tcp://…`, `ws://…`).
    pub fn listen_addrs(&self) -> Vec<String> {
        self.inner
            .listen
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    fn advertised(&self) -> Vec<String> {
        if self.inner.advertise.is_empty() {
            self.listen_addrs()
        } else {
            self.inner.advertise.clone()
        }
    }

    /// Stop accepting/dialling and close sessions.
    pub fn shutdown(&self) {
        let _ = self.inner.shutdown.send(true);
    }

    /// Current sessions.
    pub fn connections(&self) -> Vec<ConnInfo> {
        let st = self.st();
        let mut v: Vec<ConnInfo> = st
            .conns
            .values()
            .map(|c| ConnInfo {
                peer: c.remote,
                addr: c.addr.clone(),
                outbound: c.outbound,
            })
            .collect();
        v.sort_by(|a, b| a.peer.cmp(&b.peer).then(a.addr.cmp(&b.addr)));
        v
    }

    /// Create a workspace owned by this node.
    pub fn create_workspace(&self, name: &str) -> Result<WorkspaceId, Error> {
        let nonce: [u8; 16] = meshcore_proto::crypto::random_bytes();
        let me = self.peer_id();
        let ws = WorkspaceId::derive(&me, &nonce);
        let now = now_ms();
        let op = Op {
            ws,
            author: me,
            seq: 1,
            deps: vec![],
            ts: hlc_next(now, 0),
            body: Body::Genesis {
                name: name.to_owned(),
                nonce,
            },
        };
        let s =
            SignedOp::sign(&self.inner.identity, op).map_err(|e| Error::BadArgs(e.to_string()))?;
        let mut st = self.st();
        let mut w = Workspace::new(ws);
        w.ingest(s.clone(), now)
            .map_err(|e| Error::InvalidOp(e.to_string()))?;
        st.store.add_workspace(&ws, now as i64)?;
        st.store.append_ops(&ws, [&s])?;
        st.wss.insert(ws, w);
        drop(st);
        self.emit(Event::Op {
            ws,
            op: s.id,
            kind: "genesis",
            author: me,
            local: true,
        });
        Ok(ws)
    }

    /// Workspaces held locally.
    pub fn workspaces(&self) -> Vec<WorkspaceId> {
        let mut v: Vec<_> = self.st().wss.keys().copied().collect();
        v.sort();
        v
    }

    /// Create, apply, persist and broadcast a local op.
    pub fn local_op(&self, ws: &WorkspaceId, body: Body) -> Result<OpId, Error> {
        let me = self.peer_id();
        let now = now_ms();
        let mut st = self.st();
        let w = st.wss.get_mut(ws).ok_or(Error::UnknownWorkspace)?;
        let op = w.prepare(me, body, now);
        let s =
            SignedOp::sign(&self.inner.identity, op).map_err(|e| Error::BadArgs(e.to_string()))?;
        let id = s.id;
        let applied = match w.ingest(s, now) {
            Ok(Ingested::Applied(v)) => v,
            Ok(other) => return Err(Error::InvalidOp(format!("local op not applied: {other:?}"))),
            Err(IngestError::Unauthorized) => {
                return Err(Error::NotAuthorized(
                    "role does not permit this operation".into(),
                ))
            }
            Err(e) => return Err(Error::InvalidOp(e.to_string())),
        };
        conn::persist_and_forward(self, &mut st, ws, &applied, None)?;
        drop(st);
        for a in &applied {
            self.emit(Event::Op {
                ws: *ws,
                op: a.id,
                kind: a.op.body.kind(),
                author: a.op.author,
                local: a.op.author == me,
            });
        }
        Ok(id)
    }

    pub fn put(
        &self,
        ws: &WorkspaceId,
        coll: &str,
        id: &str,
        fields: Vec<(String, Value)>,
    ) -> Result<OpId, Error> {
        self.local_op(
            ws,
            Body::RecPut {
                coll: coll.into(),
                id: id.into(),
                fields,
            },
        )
    }
    pub fn delete(&self, ws: &WorkspaceId, coll: &str, id: &str) -> Result<OpId, Error> {
        self.local_op(
            ws,
            Body::RecDel {
                coll: coll.into(),
                id: id.into(),
            },
        )
    }
    pub fn set_role(&self, ws: &WorkspaceId, peer: PeerId, role: Role) -> Result<OpId, Error> {
        if role == Role::Owner {
            return Err(Error::BadArgs("owner role cannot be assigned".into()));
        }
        self.local_op(ws, Body::Member { peer, role })
    }

    pub fn get(&self, ws: &WorkspaceId, coll: &str, id: &str) -> Result<Option<Record>, Error> {
        let mut st = self.st();
        Ok(st
            .wss
            .get_mut(ws)
            .ok_or(Error::UnknownWorkspace)?
            .state()
            .get(coll, id))
    }
    pub fn list(&self, ws: &WorkspaceId, coll: &str) -> Result<Vec<(String, Record)>, Error> {
        let mut st = self.st();
        Ok(st
            .wss
            .get_mut(ws)
            .ok_or(Error::UnknownWorkspace)?
            .state()
            .list(coll))
    }
    pub fn text(
        &self,
        ws: &WorkspaceId,
        coll: &str,
        id: &str,
        field: &str,
    ) -> Result<Option<String>, Error> {
        let mut st = self.st();
        Ok(st
            .wss
            .get_mut(ws)
            .ok_or(Error::UnknownWorkspace)?
            .state()
            .text(coll, id, field))
    }
    pub fn members(&self, ws: &WorkspaceId) -> Result<Vec<(PeerId, Role)>, Error> {
        let st = self.st();
        Ok(st
            .wss
            .get(ws)
            .ok_or(Error::UnknownWorkspace)?
            .members()
            .into_iter()
            .collect())
    }
    pub fn role(&self, ws: &WorkspaceId, peer: &PeerId) -> Result<Role, Error> {
        let st = self.st();
        Ok(st.wss.get(ws).ok_or(Error::UnknownWorkspace)?.role(peer))
    }

    pub fn text_insert(
        &self,
        ws: &WorkspaceId,
        coll: &str,
        id: &str,
        field: &str,
        pos: usize,
        text: &str,
    ) -> Result<OpId, Error> {
        let body = {
            let mut st = self.st();
            st.wss
                .get_mut(ws)
                .ok_or(Error::UnknownWorkspace)?
                .text_insert_body(coll, id, field, pos, text)
        };
        self.local_op(ws, body)
    }

    /// Delete `len` visible characters at `pos`; returns the last op id (None if nothing to delete).
    pub fn text_delete(
        &self,
        ws: &WorkspaceId,
        coll: &str,
        id: &str,
        field: &str,
        pos: usize,
        len: usize,
    ) -> Result<Option<OpId>, Error> {
        let mut remaining = len;
        let mut last = None;
        while remaining > 0 {
            let body = {
                let mut st = self.st();
                st.wss
                    .get_mut(ws)
                    .ok_or(Error::UnknownWorkspace)?
                    .text_delete_body(coll, id, field, pos, remaining)
            };
            let Some(body) = body else { break };
            let n: u64 = match &body {
                Body::TextDel { ranges, .. } => ranges.iter().map(|r| r.len).sum(),
                _ => 0,
            };
            last = Some(self.local_op(ws, body)?);
            remaining = remaining.saturating_sub(n as usize);
        }
        Ok(last)
    }

    /// Grant `role` to `peer` and return an invitation ticket with this node's addresses.
    pub fn invite(&self, ws: &WorkspaceId, peer: PeerId, role: Role) -> Result<Ticket, Error> {
        if self.role(ws, &peer)? != role {
            self.set_role(ws, peer, role)?;
        }
        Ok(Ticket {
            ws: *ws,
            peer: self.peer_id(),
            addrs: self.advertised(),
        })
    }

    /// Accept a ticket: remember the workspace and dial the inviter.
    pub fn join(&self, ticket: &Ticket) -> Result<(), Error> {
        {
            let mut st = self.st();
            if !st.wss.contains_key(&ticket.ws) {
                st.wanted.insert(ticket.ws, ticket.peer);
                conn::persist_wanted(&st)?;
            }
            for a in &ticket.addrs {
                conn::add_target(&mut st, a.clone(), Some(ticket.peer))?;
            }
        }
        conn::kick_connector(self);
        // Already connected to the inviter? Start syncing right away.
        conn::sync_wanted_on_existing(self, &ticket.ws);
        Ok(())
    }

    /// Dial a peer now. Remembered for automatic reconnection when `remember` is true.
    pub async fn connect(
        &self,
        addr: &str,
        expected: Option<PeerId>,
        remember: bool,
    ) -> Result<PeerId, Error> {
        let c = meshcore_net::dial(addr, &self.inner.identity, expected, AGENT).await?;
        let peer = c.remote;
        if remember {
            let mut st = self.st();
            conn::add_target(&mut st, addr.to_owned(), Some(peer))?;
        }
        conn::spawn_conn(self.clone(), c);
        Ok(peer)
    }

    /// Store a blob locally (associated with `ws`) and return its hash.
    pub fn blob_put(&self, ws: &WorkspaceId, data: &[u8]) -> Result<[u8; 32], Error> {
        if data.len() > MAX_BLOB_BYTES {
            return Err(Error::BadArgs("blob too large".into()));
        }
        let hash = *blake3::hash(data).as_bytes();
        let mut st = self.st();
        if !st.wss.contains_key(ws) {
            return Err(Error::UnknownWorkspace);
        }
        st.store.put_blob(ws, &hash, data)?;
        Ok(hash)
    }

    pub fn blob_get(&self, ws: &WorkspaceId, hash: &[u8; 32]) -> Result<Option<Vec<u8>>, Error> {
        Ok(self.st().store.get_blob_for(ws, hash)?)
    }

    /// Fetch a blob from connected members of `ws` (verifying its hash).
    pub async fn blob_fetch(
        &self,
        ws: &WorkspaceId,
        hash: &[u8; 32],
        timeout: Duration,
    ) -> Result<usize, Error> {
        if let Some(b) = self.blob_get(ws, hash)? {
            return Ok(b.len());
        }
        let rx = conn::request_blob(self, ws, hash)?;
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => Err(Error::NotFound),
            Err(_) => {
                self.st().blob_waits.remove(&(*ws, *hash));
                Err(Error::Network("timeout fetching blob".into()))
            }
        }
    }

    /// Recent ops, newest first: (op id, author, seq, ts, kind, target).
    pub fn history(&self, ws: &WorkspaceId, limit: usize) -> Result<Vec<Arc<SignedOp>>, Error> {
        let st = self.st();
        let w = st.wss.get(ws).ok_or(Error::UnknownWorkspace)?;
        let all: Vec<_> = w.ops().cloned().collect();
        Ok(all.into_iter().rev().take(limit).collect())
    }

    /// Canonical state document (semantics §8), for conformance checks and debugging.
    pub fn canonical_state(&self, ws: &WorkspaceId) -> Result<Value, Error> {
        let mut st = self.st();
        Ok(st
            .wss
            .get_mut(ws)
            .ok_or(Error::UnknownWorkspace)?
            .canonical_state())
    }

    /// Number of ops held for a workspace.
    pub fn op_count(&self, ws: &WorkspaceId) -> Result<usize, Error> {
        Ok(self.st().wss.get(ws).ok_or(Error::UnknownWorkspace)?.len())
    }

    /// JSON call interface shared with the C ABI, CLI REPL and TypeScript SDK.
    pub async fn call(
        &self,
        method: &str,
        args: serde_json::Value,
    ) -> Result<serde_json::Value, Error> {
        api::call(self, method, args).await
    }
}

impl Node {
    /// Feed a remote op through the normal ingest path (tests and tooling). Returns whether it
    /// was newly applied.
    #[doc(hidden)]
    pub fn ingest_for_test(&self, ws: &WorkspaceId, op: SignedOp) -> Result<bool, Error> {
        let mut st = self.st();
        let w = st.wss.get_mut(ws).ok_or(Error::UnknownWorkspace)?;
        match w.ingest(op, now_ms()) {
            Ok(Ingested::Applied(v)) => {
                conn::persist_and_forward(self, &mut st, ws, &v, None)?;
                Ok(true)
            }
            Ok(_) => Ok(false),
            Err(e) => Err(Error::InvalidOp(e.to_string())),
        }
    }
}
