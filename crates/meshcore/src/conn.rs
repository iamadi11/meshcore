//! Session runtime: accept/dial loops, reconnection, LAN discovery, and the sync protocol
//! state machine (protocol spec §4.5–4.6).
use crate::{
    now_ms, BlobWait, ConnState, Error, Event, Node, St, Target, AGENT, MAX_BLOB_BYTES,
    MAX_CONNECTIONS,
};
use meshcore_engine::{Ingested, Workspace};
use meshcore_net::Conn;
use meshcore_proto::limits::{MAX_BLOB_CHUNK, MAX_OPS_PER_BATCH};
use meshcore_proto::{Beacon, Message, PeerId, Role, SignedOp, WorkspaceId};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};

const OUT_QUEUE: usize = 4096;
const PING_EVERY: Duration = Duration::from_secs(20);
const IDLE_CLOSE: Duration = Duration::from_secs(60);
const MAX_BACKOFF: Duration = Duration::from_secs(60);
/// Unauthenticated handshakes in progress per listener (threat model T-11).
const MAX_HANDSHAKES: usize = 64;
/// Backlog streams keep at most this many `ops` records queued per session (~2 MiB), so a
/// large or repeated `sync` cannot exhaust memory or overflow the live-forwarding queue.
const STREAM_WINDOW: usize = 64;
/// A remaining backlog at most this many ops is sent atomically with the live subscription.
const INLINE_TAIL: usize = 1024;
/// Delay before re-requesting sync after receiving ops with missing dependencies; doubles
/// (up to `RESYNC_MAX_DELAY`) while resyncs make no progress, and stops after
/// `RESYNC_MAX_IDLE` such rounds for the session (e.g. dependents of an equivocation fork the
/// peer can never supply, or ops deferred by clock skew). Progress resets the backoff.
const RESYNC_DELAY: Duration = Duration::from_secs(1);
const RESYNC_MAX_DELAY: Duration = Duration::from_secs(300);
const RESYNC_MAX_IDLE: u32 = 5;
/// LAN discovery: minimum interval between dials to the same peer, and global dial budget.
const LAN_REDIAL: Duration = Duration::from_secs(30);
const LAN_DIALS_PER_MINUTE: usize = 16;

/// Target size of one `ops` record. Small records let sync make progress on links that drop
/// connections frequently (a record is only usable once fully received).
const BATCH_BYTES: usize = 32 * 1024;

/// Split encoded ops into batches of at most 256 ops and ~32 KiB (at least one op each).
pub(crate) fn batches(encoded: &[Vec<u8>]) -> Vec<Vec<Vec<u8>>> {
    let mut out: Vec<Vec<Vec<u8>>> = vec![];
    let mut cur: Vec<Vec<u8>> = vec![];
    let mut size = 0;
    for e in encoded {
        if !cur.is_empty() && (cur.len() >= MAX_OPS_PER_BATCH || size + e.len() > BATCH_BYTES) {
            out.push(std::mem::take(&mut cur));
            size = 0;
        }
        size += e.len();
        cur.push(e.clone());
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn send(c: &ConnState, m: Message) -> bool {
    // A full queue means a slow or stuck peer: drop the message and let the session close.
    c.tx.try_send(m).is_ok()
}

pub(crate) async fn accept_loop(node: Node, l: tokio::net::TcpListener, websocket: bool) {
    let mut sd = node.inner.shutdown.subscribe();
    let handshakes = Arc::new(tokio::sync::Semaphore::new(MAX_HANDSHAKES));
    loop {
        tokio::select! {
            _ = sd.changed() => return,
            r = l.accept() => {
                let Ok((stream, _)) = r else { continue };
                if node.st().conns.len() >= MAX_CONNECTIONS {
                    continue; // drop: connection cap (threat model T-7/T-11)
                }
                let Ok(permit) = handshakes.clone().try_acquire_owned() else {
                    continue; // drop: too many unauthenticated handshakes in progress
                };
                let n = node.clone();
                tokio::spawn(async move {
                    let r = meshcore_net::accept(stream, websocket, &n.inner.identity, AGENT).await;
                    drop(permit);
                    match r {
                        Ok(c) => spawn_conn(n, c),
                        Err(e) => tracing::debug!("inbound handshake failed: {e}"),
                    }
                });
            }
        }
    }
}

pub(crate) fn add_target(st: &mut St, addr: String, peer: Option<PeerId>) -> Result<(), Error> {
    if let Some(t) = st.targets.iter_mut().find(|t| t.addr == addr) {
        if peer.is_some() {
            t.peer = peer;
        }
    } else {
        st.targets.push(Target {
            addr,
            peer,
            next_attempt: Instant::now(),
            backoff: Duration::from_secs(1),
            dialing: false,
            last_error: None,
        });
    }
    let list: Vec<(String, Option<String>)> = st
        .targets
        .iter()
        .map(|t| (t.addr.clone(), t.peer.map(|p| p.to_hex())))
        .collect();
    st.store
        .kv_set("targets", &serde_json::to_vec(&list).unwrap_or_default())?;
    Ok(())
}

pub(crate) fn persist_wanted(st: &St) -> Result<(), Error> {
    let m: HashMap<String, String> = st
        .wanted
        .iter()
        .map(|(w, p)| (w.to_hex(), p.to_hex()))
        .collect();
    st.store
        .kv_set("wanted", &serde_json::to_vec(&m).unwrap_or_default())?;
    Ok(())
}

pub(crate) fn kick_connector(node: &Node) {
    node.inner.kick.notify_one();
}

fn jitter(d: Duration) -> Duration {
    let r: [u8; 1] = meshcore_proto::crypto::random_bytes();
    d + d * (r[0] as u32) / 1024
}

/// Reconnect loop: dial remembered targets with exponential backoff (1 s → 60 s, jitter).
pub(crate) async fn connector_loop(node: Node) {
    let mut sd = node.inner.shutdown.subscribe();
    loop {
        let due: Vec<(usize, String, Option<PeerId>)> = {
            let mut st = node.st();
            let connected: HashSet<PeerId> = st.conns.values().map(|c| c.remote).collect();
            let now = Instant::now();
            let mut v = vec![];
            for (i, t) in st.targets.iter_mut().enumerate() {
                if t.dialing
                    || t.next_attempt > now
                    || t.peer.is_some_and(|p| connected.contains(&p))
                {
                    continue;
                }
                t.dialing = true;
                v.push((i, t.addr.clone(), t.peer));
            }
            v
        };
        for (_, addr, peer) in due {
            let n = node.clone();
            tokio::spawn(async move {
                let r = meshcore_net::dial(&addr, &n.inner.identity, peer, AGENT).await;
                let mut st = n.st();
                let Some(t) = st.targets.iter_mut().find(|t| t.addr == addr) else {
                    return;
                };
                t.dialing = false;
                match r {
                    Ok(c) => {
                        t.backoff = Duration::from_secs(1);
                        t.last_error = None;
                        t.peer = Some(c.remote);
                        t.next_attempt = Instant::now() + Duration::from_secs(1);
                        let _ = st.store.mark_peer_ok(&c.remote, &addr, now_ms() as i64);
                        drop(st);
                        spawn_conn(n, c);
                    }
                    Err(e) => {
                        t.last_error = Some(format!("{}: {e}", e.kind()));
                        t.next_attempt = Instant::now() + jitter(t.backoff);
                        t.backoff = (t.backoff * 2).min(MAX_BACKOFF);
                    }
                }
            });
        }
        tokio::select! {
            _ = sd.changed() => return,
            _ = node.inner.kick.notified() => {}
            _ = tokio::time::sleep(Duration::from_millis(500)) => {}
        }
    }
}

pub(crate) fn start_lan(node: Node, lan_port: u16, tcp_port: u16) -> Result<(), Error> {
    let sock = Arc::new(meshcore_net::lan::bind(lan_port)?);
    let (n1, s1) = (node.clone(), sock.clone());
    tokio::spawn(async move {
        let mut sd = n1.inner.shutdown.subscribe();
        loop {
            let tags: Vec<[u8; 8]> = {
                let st = n1.st();
                st.wss
                    .keys()
                    .chain(st.wanted.keys())
                    .map(|w| w.lan_tag())
                    .collect()
            };
            let b = Beacon {
                peer: n1.peer_id(),
                port: tcp_port,
                tags,
            };
            if let Err(e) = meshcore_net::lan::send(&s1, &b, lan_port).await {
                tracing::debug!("lan beacon send failed: {e}");
            }
            tokio::select! { _ = sd.changed() => return, _ = tokio::time::sleep(Duration::from_secs(5)) => {} }
        }
    });
    tokio::spawn(async move {
        let mut sd = node.inner.shutdown.subscribe();
        // Beacons are unauthenticated and replayable: dedupe dials per peer and cap the rate.
        let mut last_dial: HashMap<PeerId, Instant> = HashMap::new();
        let mut recent: std::collections::VecDeque<Instant> = std::collections::VecDeque::new();
        loop {
            let r = tokio::select! { _ = sd.changed() => return, r = meshcore_net::lan::recv(&sock) => r };
            let Ok((b, from)) = r else { continue };
            if b.peer == node.peer_id() {
                continue;
            }
            let should_dial = {
                let st = node.st();
                let connected = st.conns.values().any(|c| c.remote == b.peer);
                let shares =
                    st.wss.values().any(|w| {
                        b.tags.contains(&w.id().lan_tag()) && w.role(&b.peer) >= Role::Reader
                    }) || st
                        .wanted
                        .iter()
                        .any(|(w, p)| *p == b.peer && b.tags.contains(&w.lan_tag()));
                !connected && shares
            };
            let now = Instant::now();
            while recent
                .front()
                .is_some_and(|t| now.duration_since(*t) > Duration::from_secs(60))
            {
                recent.pop_front();
            }
            last_dial.retain(|_, t| now.duration_since(*t) < LAN_REDIAL);
            let allowed = !last_dial.contains_key(&b.peer) && recent.len() < LAN_DIALS_PER_MINUTE;
            if should_dial && allowed {
                last_dial.insert(b.peer, now);
                recent.push_back(now);
                let addr = format!("tcp://{}:{}", from.ip(), b.port);
                let n = node.clone();
                tokio::spawn(async move {
                    if let Ok(c) =
                        meshcore_net::dial(&addr, &n.inner.identity, Some(b.peer), AGENT).await
                    {
                        spawn_conn(n, c);
                    }
                });
            }
        }
    });
    Ok(())
}

/// Register a session and run its reader/writer tasks.
pub(crate) fn spawn_conn(node: Node, c: Conn) {
    tokio::spawn(run_conn(node, c));
}

async fn run_conn(node: Node, c: Conn) {
    let Conn {
        remote,
        remote_addr,
        mut reader,
        mut writer,
        initiator,
        ..
    } = c;
    if remote == node.peer_id() {
        writer.close().await;
        return;
    }
    let id = node.inner.next_conn.fetch_add(1, Ordering::Relaxed);
    let (tx, mut rx) = mpsc::channel::<Message>(OUT_QUEUE);
    {
        let mut st = node.st();
        st.conns.insert(
            id,
            ConnState {
                remote,
                addr: remote_addr.clone(),
                outbound: initiator,
                tx,
                subs: HashSet::new(),
                sent_sync: HashSet::new(),
                streaming: HashSet::new(),
                resync: HashMap::new(),
            },
        );
        on_connected(&mut st, id);
    }
    node.emit(Event::Peer {
        peer: remote,
        addr: remote_addr.clone(),
        connected: true,
        error: None,
    });
    let mut sd = node.inner.shutdown.subscribe();
    let wtask = tokio::spawn(async move {
        let mut ping = 0u64;
        loop {
            let m = tokio::select! {
                m = rx.recv() => match m { Some(m) => m, None => break },
                _ = tokio::time::sleep(PING_EVERY) => { ping += 1; Message::Ping { n: ping } }
            };
            if writer.send(&m).await.is_err() {
                break;
            }
        }
        writer.close().await;
    });
    let err: Option<String> = loop {
        let r = tokio::select! {
            _ = sd.changed() => break None,
            r = tokio::time::timeout(IDLE_CLOSE, reader.recv()) => r,
        };
        match r {
            Err(_) => break Some("idle timeout".into()),
            Ok(Err(meshcore_net::NetError::Closed)) => break None,
            Ok(Err(e)) => break Some(format!("{}: {e}", e.kind())),
            Ok(Ok(m)) => {
                if !handle(&node, id, m) {
                    break Some("send queue overflow".into());
                }
            }
        }
    };
    {
        let mut st = node.st();
        st.conns.remove(&id);
        // Outstanding blob requests to this peer can no longer be answered.
        for w in st.blob_waits.values_mut() {
            w.partial.remove(&id);
        }
    }
    wtask.abort();
    node.emit(Event::Peer {
        peer: remote,
        addr: remote_addr,
        connected: false,
        error: err,
    });
    kick_connector(&node);
}

/// Send `sync` for workspaces the remote should share with us (spec §4.5 step 2).
fn on_connected(st: &mut St, id: u64) {
    let Some(c) = st.conns.get(&id) else { return };
    let remote = c.remote;
    let mut to_sync: Vec<(WorkspaceId, Vec<(PeerId, u64)>)> = st
        .wss
        .values()
        .filter(|w| w.role(&remote) >= Role::Reader)
        .map(|w| (w.id(), w.version_vector()))
        .collect();
    for (ws, inviter) in &st.wanted {
        if *inviter == remote && !to_sync.iter().any(|(w, _)| w == ws) {
            let vv = st
                .wss
                .get(ws)
                .map(Workspace::version_vector)
                .unwrap_or_default();
            to_sync.push((*ws, vv));
        }
    }
    let Some(c) = st.conns.get_mut(&id) else {
        return;
    };
    for (ws, vv) in to_sync {
        if send(c, Message::Sync { ws, vv }) {
            c.sent_sync.insert(ws);
        }
    }
}

pub(crate) fn sync_wanted_on_existing(node: &Node, ws: &WorkspaceId) {
    let mut st = node.st();
    let Some(inviter) = st.wanted.get(ws).copied() else {
        return;
    };
    let vv = st
        .wss
        .get(ws)
        .map(Workspace::version_vector)
        .unwrap_or_default();
    for c in st.conns.values_mut() {
        if c.remote == inviter
            && !c.sent_sync.contains(ws)
            && send(
                c,
                Message::Sync {
                    ws: *ws,
                    vv: vv.clone(),
                },
            )
        {
            c.sent_sync.insert(*ws);
        }
    }
}

/// Persist newly applied ops and forward them to subscribed, authorised sessions.
pub(crate) fn persist_and_forward(
    node: &Node,
    st: &mut St,
    ws: &WorkspaceId,
    applied: &[Arc<SignedOp>],
    source: Option<u64>,
) -> Result<(), Error> {
    if applied.is_empty() {
        return Ok(());
    }
    if applied
        .iter()
        .any(|a| matches!(a.op.body, meshcore_proto::Body::Genesis { .. }))
    {
        st.store.add_workspace(ws, now_ms() as i64)?;
    }
    st.store
        .append_ops(ws, applied.iter().map(|a| a.as_ref()))?;
    let Some(w) = st.wss.get(ws) else {
        return Ok(());
    };
    let mut overflow = vec![];
    for (cid, c) in st.conns.iter() {
        if Some(*cid) == source || !c.subs.contains(ws) {
            continue;
        }
        // Authorised peers get everything; a peer that lost access only learns of the
        // membership changes that concern it (so it stops writing), nothing else.
        let authorised = w.role(&c.remote) >= Role::Reader;
        let encoded: Vec<Vec<u8>> = applied
            .iter()
            .filter(|a| authorised || matches!(a.op.body, meshcore_proto::Body::Member { peer, .. } if peer == c.remote))
            .map(|a| a.encode())
            .collect();
        for chunk in batches(&encoded) {
            if !send(
                c,
                Message::Ops {
                    ws: *ws,
                    ops: chunk,
                },
            ) {
                overflow.push(*cid);
                break;
            }
        }
    }
    for cid in overflow {
        // Dropping the sender closes the writer; the reader loop ends on the closed socket.
        if let Some(c) = st.conns.remove(&cid) {
            tracing::warn!("closing slow session to {}", c.remote);
        }
    }
    let _ = node;
    Ok(())
}

/// Stream the ops `their_vv` lacks, with backpressure, then subscribe the peer to live ops.
/// The final (small) remainder is sent under the state lock together with the subscription,
/// so no op applied meanwhile is missed or delivered ahead of its dependencies.
async fn stream_backlog(
    node: Node,
    id: u64,
    ws: WorkspaceId,
    their_vv: Vec<(PeerId, u64)>,
    tx: mpsc::Sender<Message>,
) {
    let mut vv: HashMap<PeerId, u64> = their_vv.into_iter().collect();
    loop {
        let ops = {
            let mut st = node.st();
            let (Some(w), Some(c)) = (st.wss.get(&ws), st.conns.get(&id)) else {
                return;
            };
            if w.role(&c.remote) < Role::Reader {
                // Revoked while streaming (live forwarding was paused): still deliver the
                // membership ops that target this peer so it learns of the change (spec §4.5).
                let remote = c.remote;
                let notice: Vec<Vec<u8>> = w
                    .ops()
                    .filter(|o| matches!(o.op.body, meshcore_proto::Body::Member { peer, .. } if peer == remote))
                    .map(|o| o.encode())
                    .collect();
                let c = st.conns.get_mut(&id).expect("checked above");
                c.streaming.remove(&ws);
                for chunk in batches(&notice) {
                    let _ = send(c, Message::Ops { ws, ops: chunk });
                }
                let _ = send(c, Message::error("not_member", Some(ws), "access revoked"));
                return;
            }
            let cur: Vec<(PeerId, u64)> = vv.iter().map(|(k, v)| (*k, *v)).collect();
            let ops = w.ops_missing_from(&cur);
            if ops.len() <= INLINE_TAIL {
                let encoded: Vec<Vec<u8>> = ops.iter().map(|o| o.encode()).collect();
                let my_vv = w.version_vector();
                let c = st.conns.get_mut(&id).expect("checked above");
                c.streaming.remove(&ws);
                let mut ok = batches(&encoded)
                    .into_iter()
                    .all(|chunk| send(c, Message::Ops { ws, ops: chunk }));
                c.subs.insert(ws);
                ok = ok && send(c, Message::Synced { ws });
                if ok && !c.sent_sync.contains(&ws) {
                    c.sent_sync.insert(ws);
                    ok = send(c, Message::Sync { ws, vv: my_vv });
                }
                if !ok {
                    st.conns.remove(&id); // queue overflow: close the session
                }
                return;
            }
            for o in &ops {
                let e = vv.entry(o.op.author).or_default();
                *e = (*e).max(o.op.seq);
            }
            ops
        };
        // Encode lazily, one batch at a time: memory per stream is the op handles (shared with
        // the engine) plus at most one batch, independent of backlog size.
        let mut i = 0;
        while i < ops.len() {
            let (mut chunk, mut size) = (Vec::new(), 0);
            while i < ops.len() && chunk.len() < MAX_OPS_PER_BATCH {
                let e = ops[i].encode();
                if !chunk.is_empty() && size + e.len() > BATCH_BYTES {
                    break;
                }
                size += e.len();
                chunk.push(e);
                i += 1;
            }
            while tx.max_capacity() - tx.capacity() > STREAM_WINDOW {
                if tx.is_closed() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            if tx.send(Message::Ops { ws, ops: chunk }).await.is_err() {
                return;
            }
        }
    }
}

/// Ask `id` for `ws` again later (it sent ops whose dependencies we lack, or that we could not
/// buffer). At most one request per session and workspace is outstanding; see `RESYNC_*`.
fn schedule_resync(node: &Node, st: &mut St, id: u64, ws: WorkspaceId) {
    let Some(c) = st.conns.get_mut(&id) else {
        return;
    };
    if !c.sent_sync.contains(&ws) {
        return;
    }
    let r = c.resync.entry(ws).or_default();
    if r.scheduled {
        return;
    }
    if !r.fired || r.progressed {
        r.delay = RESYNC_DELAY;
        r.idle_rounds = 0;
    } else {
        r.idle_rounds += 1;
        if r.idle_rounds > RESYNC_MAX_IDLE {
            return; // give up on this session; a new session or new progress starts over
        }
        r.delay = (r.delay * 2).min(RESYNC_MAX_DELAY);
    }
    r.scheduled = true;
    r.progressed = false;
    let delay = r.delay;
    let node = node.clone();
    tokio::spawn(async move {
        tokio::time::sleep(delay).await;
        let mut st = node.st();
        let vv = st
            .wss
            .get(&ws)
            .map(Workspace::version_vector)
            .unwrap_or_default();
        if let Some(c) = st.conns.get_mut(&id) {
            if let Some(r) = c.resync.get_mut(&ws) {
                r.scheduled = false;
                r.fired = true;
            }
            let _ = send(c, Message::Sync { ws, vv });
        }
    });
}

/// Handle one inbound message. Returns false if the session must be closed.
fn handle(node: &Node, id: u64, m: Message) -> bool {
    let mut st = node.st();
    let Some(remote) = st.conns.get(&id).map(|c| c.remote) else {
        return false;
    };
    match m {
        Message::Sync { ws, vv } => {
            if let Some(w) = st.wss.get(&ws) {
                if w.role(&remote) < Role::Reader {
                    let c = &st.conns[&id];
                    return send(
                        c,
                        Message::error(
                            "not_member",
                            Some(ws),
                            "peer is not a member of this workspace",
                        ),
                    );
                }
                let Some(c) = st.conns.get_mut(&id) else {
                    return false;
                };
                if !c.streaming.insert(ws) {
                    return true; // a backlog stream for this workspace is already running
                }
                // Pause live forwarding while the backlog streams (a resync of a subscribed
                // peer): the stream's final step re-subscribes atomically, so live ops never
                // overtake the backlog they depend on.
                c.subs.remove(&ws);
                let tx = c.tx.clone();
                drop(st);
                tokio::spawn(stream_backlog(node.clone(), id, ws, vv, tx));
                true
            } else if st.wanted.get(&ws) == Some(&remote) {
                let c = st.conns.get_mut(&id).expect("checked above");
                if !c.sent_sync.contains(&ws) {
                    c.sent_sync.insert(ws);
                    return send(c, Message::Sync { ws, vv: vec![] });
                }
                true
            } else {
                send(
                    &st.conns[&id],
                    Message::error("unknown_workspace", Some(ws), "workspace not held here"),
                )
            }
        }
        Message::Ops { ws, ops } => {
            let c = &st.conns[&id];
            if !c.sent_sync.contains(&ws) && !c.subs.contains(&ws) {
                return send(
                    c,
                    Message::error("bad_message", Some(ws), "ops without a sync session"),
                );
            }
            if !st.wss.contains_key(&ws) {
                if st.wanted.contains_key(&ws) {
                    st.wss.insert(ws, Workspace::new(ws));
                } else {
                    return true;
                }
            }
            let now = now_ms();
            let mut applied = vec![];
            let mut rejected: Option<String> = None;
            let mut incomplete = false; // ops we could not apply yet: ask this peer again later
            {
                let w = st.wss.get_mut(&ws).expect("inserted above");
                for b in ops {
                    match SignedOp::decode(&b) {
                        Err(e) => rejected = Some(e.to_string()),
                        Ok(s) => match w.ingest(s, now) {
                            Ok(Ingested::Applied(v)) => applied.extend(v),
                            Ok(Ingested::Duplicate) => {}
                            Ok(Ingested::Pending) => incomplete = true,
                            Err(e) if e.is_transient() => incomplete = true,
                            Err(e) => rejected = Some(e.to_string()),
                        },
                    }
                }
            }
            if !applied.is_empty() {
                if let Some(r) = st.conns.get_mut(&id).and_then(|c| c.resync.get_mut(&ws)) {
                    r.progressed = true;
                }
            }
            if incomplete {
                schedule_resync(node, &mut st, id, ws);
            }
            if let Err(e) = persist_and_forward(node, &mut st, &ws, &applied, Some(id)) {
                tracing::error!("persisting received ops failed: {e}");
                return false;
            }
            // Joined successfully once we hold the genesis and are a member.
            let joined = st.wanted.contains_key(&ws)
                && st.wss.get(&ws).is_some_and(|w| {
                    w.owner().is_some() && w.role(&node.peer_id()) >= Role::Reader
                });
            if joined {
                st.wanted.remove(&ws);
                let _ = persist_wanted(&st);
                if let Some(c) = st.conns.get_mut(&id) {
                    c.subs.insert(ws);
                }
            }
            if let Some(e) = &rejected {
                if let Some(c) = st.conns.get(&id) {
                    let _ = send(c, Message::error("invalid_op", Some(ws), e));
                }
            }
            drop(st);
            let me = node.peer_id();
            for a in &applied {
                node.emit(Event::Op {
                    ws,
                    op: a.id,
                    kind: a.op.body.kind(),
                    author: a.op.author,
                    local: a.op.author == me,
                });
            }
            if let Some(e) = rejected {
                node.emit(Event::Rejected {
                    ws,
                    peer: remote,
                    error: e,
                });
            }
            true
        }
        Message::Synced { ws } => {
            drop(st);
            node.emit(Event::Synced { ws, peer: remote });
            true
        }
        Message::BlobGet { ws, hash } => {
            let authorised = st
                .wss
                .get(&ws)
                .is_some_and(|w| w.role(&remote) >= Role::Reader);
            if !authorised {
                return send(
                    &st.conns[&id],
                    Message::error("not_member", Some(ws), "not a member"),
                );
            }
            let data = st.store.get_blob_for(&ws, &hash).ok().flatten();
            let c = &st.conns[&id];
            match data {
                None => send(c, Message::BlobMissing { ws, hash }),
                Some(d) => {
                    let total = d.len() as u64;
                    if d.is_empty() {
                        return send(
                            c,
                            Message::BlobData {
                                ws,
                                hash,
                                offset: 0,
                                total: 0,
                                data: vec![],
                            },
                        );
                    }
                    for (i, chunk) in d.chunks(MAX_BLOB_CHUNK).enumerate() {
                        if !send(
                            c,
                            Message::BlobData {
                                ws,
                                hash,
                                offset: (i * MAX_BLOB_CHUNK) as u64,
                                total,
                                data: chunk.to_vec(),
                            },
                        ) {
                            return false;
                        }
                    }
                    true
                }
            }
        }
        Message::BlobData {
            ws,
            hash,
            offset,
            total,
            data,
        } => {
            let Some(wait) = st.blob_waits.get_mut(&(ws, hash)) else {
                return true;
            };
            if total as usize > MAX_BLOB_BYTES {
                return true;
            }
            let buf = wait.partial.entry(id).or_default();
            if offset as usize != buf.len() || buf.len() + data.len() > total as usize {
                wait.partial.remove(&id);
                return true;
            }
            buf.extend_from_slice(&data);
            if buf.len() == total as usize {
                let full = wait.partial.remove(&id).unwrap_or_default();
                if blake3::hash(&full).as_bytes() == &hash {
                    let r = st
                        .store
                        .put_blob(&ws, &hash, &full)
                        .map(|_| full.len())
                        .map_err(Error::from);
                    if let Some(w) = st.blob_waits.remove(&(ws, hash)) {
                        for tx in w.tx {
                            let _ = tx
                                .send(r.as_ref().map(|n| *n).map_err(|e| Error::Io(e.to_string())));
                        }
                    }
                } else {
                    tracing::warn!("blob hash mismatch from {remote}");
                }
            }
            true
        }
        Message::BlobMissing { ws, hash } => {
            if let Some(w) = st.blob_waits.get_mut(&(ws, hash)) {
                w.outstanding = w.outstanding.saturating_sub(1);
                if w.outstanding == 0 {
                    if let Some(w) = st.blob_waits.remove(&(ws, hash)) {
                        for tx in w.tx {
                            let _ = tx.send(Err(Error::NotFound));
                        }
                    }
                }
            }
            true
        }
        Message::Error { code, msg, .. } => {
            drop(st);
            node.emit(Event::RemoteError {
                peer: remote,
                code,
                msg,
            });
            true
        }
        Message::Ping { n } => send(&st.conns[&id], Message::Pong { n }),
        Message::Pong { .. } | Message::Hello { .. } | Message::Unknown { .. } => true,
    }
}

pub(crate) fn request_blob(
    node: &Node,
    ws: &WorkspaceId,
    hash: &[u8; 32],
) -> Result<oneshot::Receiver<Result<usize, Error>>, Error> {
    let mut st = node.st();
    let w = st.wss.get(ws).ok_or(Error::UnknownWorkspace)?;
    let peers: Vec<u64> = st
        .conns
        .iter()
        .filter(|(_, c)| w.role(&c.remote) >= Role::Reader)
        .map(|(i, _)| *i)
        .collect();
    if peers.is_empty() {
        return Err(Error::Network("no connected member to fetch from".into()));
    }
    let (tx, rx) = oneshot::channel();
    let first = !st.blob_waits.contains_key(&(*ws, *hash));
    let wait = st.blob_waits.entry((*ws, *hash)).or_insert(BlobWait {
        outstanding: 0,
        tx: vec![],
        partial: HashMap::new(),
    });
    wait.tx.push(tx);
    if first {
        wait.outstanding = peers.len();
        for p in peers {
            if let Some(c) = st.conns.get(&p) {
                send(
                    c,
                    Message::BlobGet {
                        ws: *ws,
                        hash: *hash,
                    },
                );
            }
        }
    }
    Ok(rx)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batches_respect_count_and_size_limits() {
        let small: Vec<Vec<u8>> = (0..600).map(|_| vec![0u8; 10]).collect();
        let b = batches(&small);
        assert!(b.iter().all(|x| x.len() <= MAX_OPS_PER_BATCH));
        assert_eq!(b.iter().map(Vec::len).sum::<usize>(), 600);

        let big: Vec<Vec<u8>> = (0..10).map(|_| vec![0u8; 20_000]).collect();
        let b = batches(&big);
        assert!(b
            .iter()
            .all(|x| x.len() == 1 || x.iter().map(Vec::len).sum::<usize>() <= BATCH_BYTES));
        assert_eq!(b.iter().map(Vec::len).sum::<usize>(), 10);

        // An op larger than the size target still travels (alone).
        let huge = vec![vec![0u8; 100_000]];
        assert_eq!(batches(&huge).len(), 1);
        assert!(batches(&[]).is_empty());
    }
}
