//! MeshCore replication engine (pure, no I/O): causal ingest with the validity rules of
//! `specifications/protocol/semantics.md` §3, membership (§4), revocation-wins (§5),
//! LWW records (§6) and RGA text (§7).
//!
//! Invariant: the materialised state is a pure function of the set of valid ops.
#![forbid(unsafe_code)]

mod state;
mod vv;

use meshcore_proto::limits::{MAX_DEPS, MAX_FUTURE_SKEW_MS};
use meshcore_proto::op::{char_len, hlc_next};
use meshcore_proto::{
    Body, CharId, DelRange, Op, OpId, PeerId, Role, SignedOp, Value, WorkspaceId,
};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;

pub use state::{Record, State};
pub use vv::Vv;

/// Maximum number of ops buffered while waiting for missing deps.
pub const MAX_PENDING: usize = 10_000;
/// Maximum buffered ops per author.
pub const MAX_PENDING_PER_AUTHOR: usize = 2_000;
/// Maximum total encoded bytes of buffered ops.
pub const MAX_PENDING_BYTES: usize = 64 * 1024 * 1024;
/// Maximum buffered bytes per author. With the per-author count this means one misbehaving
/// writer can use at most 1/8 of the byte budget and 1/5 of the count budget.
pub const MAX_PENDING_BYTES_PER_AUTHOR: usize = MAX_PENDING_BYTES / 8;
/// Buffered ops older than this are evicted when the buffer is under pressure. Evicted ops
/// are not lost: they are offered again by the next sync with any peer that holds them.
pub const PENDING_TTL_MS: u64 = 10 * 60 * 1000;

#[derive(Debug)]
struct PendingOp {
    op: Arc<SignedOp>,
    at_ms: u64,
    bytes: usize,
}

/// Why an op was rejected. Transient variants (`is_transient`) are not verdicts on the op.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum IngestError {
    #[error("op belongs to another workspace")]
    WrongWorkspace,
    #[error("author chain broken (seq does not follow author's previous op)")]
    ChainBroken,
    #[error("equivocation: author already has a different op at this seq")]
    Equivocation,
    #[error("ts not greater than deps' ts")]
    TsNotMonotonic,
    #[error("genesis missing or duplicated")]
    Genesis,
    #[error("author not authorised for this op in its causal past")]
    Unauthorized,
    #[error("invalid text reference")]
    BadTextRef,
    #[error("op timestamp too far in the future (deferred)")]
    Deferred,
    #[error("pending buffer full")]
    PendingFull,
    #[error("missing dependencies and author is not a current writer (not buffered)")]
    NotPendable,
}

impl IngestError {
    /// Wire error code (protocol §4.4).
    pub fn code(&self) -> &'static str {
        match self {
            IngestError::PendingFull | IngestError::Deferred | IngestError::NotPendable => {
                "rate_limited"
            }
            _ => "invalid_op",
        }
    }

    /// True if the op was not judged invalid and may be accepted when offered again later
    /// (after its dependencies arrive, the clock catches up, or the buffer drains).
    pub fn is_transient(&self) -> bool {
        matches!(
            self,
            IngestError::PendingFull | IngestError::Deferred | IngestError::NotPendable
        )
    }
}

/// Result of offering an op to the engine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ingested {
    /// Newly applied ops, in apply (topological) order: the op itself plus any pending ops it
    /// unblocked. Callers must persist these in order.
    Applied(Vec<Arc<SignedOp>>),
    /// Already known.
    Duplicate,
    /// Buffered until missing deps arrive.
    Pending,
}

/// Per-op index entry.
#[derive(Debug)]
pub(crate) struct Entry {
    pub(crate) op: Arc<SignedOp>,
    pub(crate) vv: Vv,
}

/// Order key `(ts, author, opid)` (semantics §1).
pub(crate) type OrderKey = (u64, [u8; 32], [u8; 32]);
pub(crate) fn order_key(s: &SignedOp) -> OrderKey {
    (s.op.ts, s.op.author.0, s.id.0)
}

/// Replica of one workspace.
#[derive(Debug)]
pub struct Workspace {
    ws: WorkspaceId,
    owner: Option<PeerId>,
    name: Option<String>,
    entries: HashMap<OpId, Entry>,
    order: Vec<OpId>,
    by_author_seq: HashMap<(PeerId, u64), OpId>,
    member_ops_by_target: HashMap<PeerId, Vec<OpId>>,
    vv: Vv,
    heads: BTreeSet<OpId>,
    max_ts: u64,
    pending: HashMap<OpId, PendingOp>,
    pending_bytes: usize,
    /// Per author: (buffered op count, buffered bytes).
    pending_by_author: HashMap<PeerId, (usize, usize)>,
    state: State,
    state_dirty: bool,
}

impl Workspace {
    pub fn new(ws: WorkspaceId) -> Self {
        Workspace {
            ws,
            owner: None,
            name: None,
            entries: HashMap::new(),
            order: Vec::new(),
            by_author_seq: HashMap::new(),
            member_ops_by_target: HashMap::new(),
            vv: Vv::default(),
            heads: BTreeSet::new(),
            max_ts: 0,
            pending: HashMap::new(),
            pending_bytes: 0,
            pending_by_author: HashMap::new(),
            state: State::default(),
            state_dirty: false,
        }
    }

    pub fn id(&self) -> WorkspaceId {
        self.ws
    }
    pub fn owner(&self) -> Option<PeerId> {
        self.owner
    }
    pub fn name(&self) -> Option<&str> {
        self.name.as_deref()
    }
    pub fn len(&self) -> usize {
        self.order.len()
    }
    pub fn is_empty(&self) -> bool {
        self.order.is_empty()
    }
    pub fn pending_len(&self) -> usize {
        self.pending.len()
    }
    /// Current version vector (sorted).
    pub fn version_vector(&self) -> Vec<(PeerId, u64)> {
        self.vv.iter().collect()
    }
    pub fn contains(&self, id: &OpId) -> bool {
        self.entries.contains_key(id)
    }
    pub fn get_op(&self, id: &OpId) -> Option<&Arc<SignedOp>> {
        self.entries.get(id).map(|e| &e.op)
    }

    /// All ops in apply (topological) order.
    pub fn ops(&self) -> impl Iterator<Item = &Arc<SignedOp>> {
        self.order
            .iter()
            .filter_map(|id| self.entries.get(id).map(|e| &e.op))
    }

    /// Ops the holder of `remote` lacks, in topological order (semantics §9).
    pub fn ops_missing_from(&self, remote: &[(PeerId, u64)]) -> Vec<Arc<SignedOp>> {
        let rv: HashMap<PeerId, u64> = remote.iter().copied().collect();
        self.ops()
            .filter(|o| o.op.seq > rv.get(&o.op.author).copied().unwrap_or(0))
            .cloned()
            .collect()
    }

    /// Offer a decoded, signature-checked op. `now_ms` is the local wall clock.
    pub fn ingest(&mut self, op: SignedOp, now_ms: u64) -> Result<Ingested, IngestError> {
        let op = Arc::new(op);
        match self.try_apply(&op, now_ms)? {
            Some(Ingested::Duplicate) => Ok(Ingested::Duplicate),
            None => self.buffer(op, now_ms),
            Some(_) => {
                let mut applied = vec![op];
                self.drain_pending(&mut applied, now_ms);
                Ok(Ingested::Applied(applied))
            }
        }
    }

    /// Buffer an op whose dependencies are missing (threat model T-7). Only ops by authors who
    /// are writers in the current state are buffered, within per-author, count and byte quotas,
    /// so throwaway identities cannot fill the buffer. Refused ops are not invalid: any later
    /// sync re-offers them once their dependencies are known.
    fn buffer(&mut self, op: Arc<SignedOp>, now_ms: u64) -> Result<Ingested, IngestError> {
        if self.pending.contains_key(&op.id) {
            return Ok(Ingested::Pending);
        }
        let author = op.op.author;
        if self.role(&author) < Role::Writer {
            return Err(IngestError::NotPendable);
        }
        let bytes = op.encode().len();
        let over = |w: &Self| {
            let (n, b) = w.pending_by_author.get(&author).copied().unwrap_or((0, 0));
            w.pending.len() >= MAX_PENDING
                || w.pending_bytes + bytes > MAX_PENDING_BYTES
                || n >= MAX_PENDING_PER_AUTHOR
                || b + bytes > MAX_PENDING_BYTES_PER_AUTHOR
        };
        if over(self) {
            self.evict_expired(now_ms);
            if over(self) {
                return Err(IngestError::PendingFull);
            }
        }
        self.pending_bytes += bytes;
        let e = self.pending_by_author.entry(author).or_default();
        e.0 += 1;
        e.1 += bytes;
        self.pending.insert(
            op.id,
            PendingOp {
                op,
                at_ms: now_ms,
                bytes,
            },
        );
        Ok(Ingested::Pending)
    }

    fn unbuffer(&mut self, id: &OpId) -> Option<Arc<SignedOp>> {
        let p = self.pending.remove(id)?;
        self.pending_bytes -= p.bytes;
        if let Some(e) = self.pending_by_author.get_mut(&p.op.op.author) {
            e.0 -= 1;
            e.1 -= p.bytes;
            if e.0 == 0 {
                self.pending_by_author.remove(&p.op.op.author);
            }
        }
        Some(p.op)
    }

    /// Drop buffered ops older than `PENDING_TTL_MS` (e.g. dependents of a rejected fork,
    /// whose dependencies can never arrive).
    fn evict_expired(&mut self, now_ms: u64) {
        let old: Vec<OpId> = self
            .pending
            .iter()
            .filter(|(_, p)| now_ms.saturating_sub(p.at_ms) > PENDING_TTL_MS)
            .map(|(id, _)| *id)
            .collect();
        for id in old {
            self.unbuffer(&id);
        }
    }

    fn drain_pending(&mut self, applied: &mut Vec<Arc<SignedOp>>, now_ms: u64) {
        loop {
            let ready: Vec<OpId> = self
                .pending
                .values()
                .filter(|p| p.op.op.deps.iter().all(|d| self.entries.contains_key(d)))
                .map(|p| p.op.id)
                .collect();
            if ready.is_empty() {
                return;
            }
            let mut ready_ops: Vec<Arc<SignedOp>> =
                ready.iter().filter_map(|id| self.unbuffer(id)).collect();
            ready_ops.sort_by_key(|o| order_key(o)); // deterministic attempt order
            for p in ready_ops {
                // Invalid pending ops are dropped; deferred ones are dropped too (re-sent later).
                if let Ok(Some(Ingested::Applied(_))) = self.try_apply(&p, now_ms) {
                    applied.push(p);
                }
            }
        }
    }

    /// Returns Ok(None) if deps are missing, Ok(Some(Duplicate)) if known, Ok(Some(Applied)) if applied.
    fn try_apply(
        &mut self,
        s: &Arc<SignedOp>,
        now_ms: u64,
    ) -> Result<Option<Ingested>, IngestError> {
        let op = &s.op;
        if op.ws != self.ws {
            return Err(IngestError::WrongWorkspace);
        }
        if self.entries.contains_key(&s.id) {
            return Ok(Some(Ingested::Duplicate));
        }
        if op.deps.iter().any(|d| !self.entries.contains_key(d)) {
            return Ok(None);
        }
        // Causal past vector and ts monotonicity (rule 5).
        let mut past = Vv::default();
        for d in &op.deps {
            let e = &self.entries[d];
            if op.ts <= e.op.op.ts {
                return Err(IngestError::TsNotMonotonic);
            }
            past.merge(&e.vv);
        }
        // Author chain + uniqueness (rule 4).
        if let Some(existing) = self.by_author_seq.get(&(op.author, op.seq)) {
            if *existing != s.id {
                return Err(IngestError::Equivocation);
            }
        }
        if past.get(&op.author) != op.seq - 1 {
            return Err(IngestError::ChainBroken);
        }
        // Genesis (rule 6).
        match (&op.body, self.owner) {
            (Body::Genesis { .. }, None) => {}
            (Body::Genesis { .. }, Some(_)) => return Err(IngestError::Genesis),
            (_, None) => return Err(IngestError::Genesis),
            (_, Some(owner)) => {
                if past.get(&owner) < 1 {
                    return Err(IngestError::Genesis);
                }
            }
        }
        // Local clock policy: defer far-future ops (not invalid).
        if op.ts / 1024 > now_ms.saturating_add(MAX_FUTURE_SKEW_MS) {
            return Err(IngestError::Deferred);
        }
        // Authorization in causal past (rule 7).
        if !matches!(op.body, Body::Genesis { .. }) {
            let r = self.role_at(&op.author, &past);
            let ok = match &op.body {
                Body::Member { peer, role } => {
                    if Some(*peer) == self.owner {
                        false
                    } else if r == Role::Owner {
                        true
                    } else if r == Role::Admin {
                        self.role_at(peer, &past) <= Role::Writer && *role <= Role::Writer
                    } else {
                        false
                    }
                }
                _ => r >= Role::Writer,
            };
            if !ok {
                return Err(IngestError::Unauthorized);
            }
        }
        // Text references (rule 8).
        match &op.body {
            Body::TextIns {
                coll,
                id,
                field,
                after: Some(c),
                ..
            } => self.check_text_ref(&past, (coll, id, field), &c.op, c.idx, 1)?,
            Body::TextDel {
                coll,
                id,
                field,
                ranges,
                ..
            } => {
                for r in ranges {
                    self.check_text_ref(&past, (coll, id, field), &r.op, r.start, r.len)?;
                }
            }
            _ => {}
        }
        // Apply.
        let mut own = past;
        own.set(op.author, op.seq);
        self.vv.set(op.author, self.vv.get(&op.author).max(op.seq));
        for d in &op.deps {
            self.heads.remove(d);
        }
        self.heads.insert(s.id);
        self.max_ts = self.max_ts.max(op.ts);
        self.by_author_seq.insert((op.author, op.seq), s.id);
        self.order.push(s.id);
        match &op.body {
            Body::Genesis { name, .. } => {
                self.owner = Some(op.author);
                self.name = Some(name.clone());
            }
            Body::Member { peer, .. } => {
                self.member_ops_by_target
                    .entry(*peer)
                    .or_default()
                    .push(s.id);
                self.state_dirty = true; // effectiveness may change (semantics §5)
            }
            _ => {}
        }
        self.entries.insert(
            s.id,
            Entry {
                op: s.clone(),
                vv: own,
            },
        );
        if !self.state_dirty && s.op.body.is_data() {
            let eff = self.effective(s.id);
            let e = &self.entries[&s.id];
            self.state.apply(&e.op, eff);
        }
        Ok(Some(Ingested::Applied(Vec::new())))
    }

    fn check_text_ref(
        &self,
        past: &Vv,
        target: (&String, &String, &String),
        ref_op: &OpId,
        start: u64,
        len: u64,
    ) -> Result<(), IngestError> {
        let e = self.entries.get(ref_op).ok_or(IngestError::BadTextRef)?;
        if past.get(&e.op.op.author) < e.op.op.seq {
            return Err(IngestError::BadTextRef);
        }
        match &e.op.op.body {
            Body::TextIns {
                coll,
                id,
                field,
                text,
                ..
            } if (coll, id, field) == target
                && start
                    .checked_add(len)
                    .is_some_and(|end| end <= char_len(text)) =>
            {
                Ok(())
            }
            _ => Err(IngestError::BadTextRef),
        }
    }

    /// `a ≤ b` for known ops.
    fn le(&self, a: &OpId, b: &OpId) -> bool {
        let (ea, eb) = (&self.entries[a], &self.entries[b]);
        eb.vv.get(&ea.op.op.author) >= ea.op.op.seq
    }

    /// Role of `peer` in the downward-closed cut described by `cut` (semantics §4).
    pub fn role_at(&self, peer: &PeerId, cut: &Vv) -> Role {
        if Some(*peer) == self.owner {
            return Role::Owner;
        }
        let in_cut: Vec<&OpId> = self
            .member_ops_by_target
            .get(peer)
            .map(|v| {
                v.iter()
                    .filter(|m| {
                        cut.get(&self.entries[*m].op.op.author) >= self.entries[*m].op.op.seq
                    })
                    .collect()
            })
            .unwrap_or_default();
        in_cut
            .iter()
            .filter(|m| !in_cut.iter().any(|o| o != *m && self.le(m, o)))
            .filter_map(|m| match self.entries[*m].op.op.body {
                Body::Member { role, .. } => Some(role),
                _ => None,
            })
            .min()
            .unwrap_or(Role::None)
    }

    /// Current role of a peer given all known ops.
    pub fn role(&self, peer: &PeerId) -> Role {
        self.role_at(peer, &self.vv)
    }

    /// All peers with a current role above `none`, including the owner.
    pub fn members(&self) -> BTreeMap<PeerId, Role> {
        let mut out = BTreeMap::new();
        if let Some(o) = self.owner {
            out.insert(o, Role::Owner);
        }
        for p in self.member_ops_by_target.keys() {
            let r = self.role(p);
            if r > Role::None {
                out.insert(*p, r);
            }
        }
        out
    }

    /// Semantics §5: a data op is effective unless a valid downgrade of its author below
    /// writer is concurrent with it.
    fn effective(&self, x: OpId) -> bool {
        let author = self.entries[&x].op.op.author;
        let Some(ms) = self.member_ops_by_target.get(&author) else {
            return true;
        };
        !ms.iter().any(|m| {
            matches!(self.entries[m].op.op.body, Body::Member { role, .. } if role < Role::Writer)
                && !self.le(m, &x)
                && !self.le(&x, m)
        })
    }

    fn ensure_state(&mut self) {
        if !self.state_dirty {
            return;
        }
        let mut st = State::default();
        for id in &self.order {
            let e = &self.entries[id];
            if e.op.op.body.is_data() {
                st.apply(&e.op, self.effective(*id));
            }
        }
        self.state = st;
        self.state_dirty = false;
    }

    /// Force a full rebuild of the materialised state on next access (benchmarks, diagnostics).
    pub fn invalidate_state(&mut self) {
        self.state_dirty = true;
    }

    /// Materialised state (rebuilt lazily after membership changes).
    pub fn state(&mut self) -> &State {
        self.ensure_state();
        &self.state
    }

    /// Build the next local op for `author` (deps = heads, seq = next, HLC ts).
    pub fn prepare(&self, author: PeerId, body: Body, now_ms: u64) -> Op {
        let seq = self.vv.get(&author) + 1;
        let mut deps: Vec<OpId> = self.heads.iter().copied().collect();
        if deps.len() > MAX_DEPS {
            let own_last = self.by_author_seq.get(&(author, seq - 1)).copied();
            deps.truncate(MAX_DEPS - 1);
            if let Some(o) = own_last {
                if !deps.contains(&o) {
                    deps.push(o);
                }
            } else {
                deps.truncate(MAX_DEPS);
            }
            deps.sort();
        }
        let dep_ts = deps
            .iter()
            .filter_map(|d| self.entries.get(d))
            .map(|e| e.op.op.ts)
            .max()
            .unwrap_or(0);
        Op {
            ws: self.ws,
            author,
            seq,
            deps,
            ts: hlc_next(now_ms, dep_ts.max(self.max_ts)),
            body,
        }
    }

    /// Visible character ids of a text field, in document order.
    pub fn text_char_ids(&mut self, coll: &str, id: &str, field: &str) -> Vec<CharId> {
        self.ensure_state();
        self.state.text_char_ids(coll, id, field)
    }

    /// Body for inserting `text` at visible position `pos` (clamped to the end).
    pub fn text_insert_body(
        &mut self,
        coll: &str,
        id: &str,
        field: &str,
        pos: usize,
        text: &str,
    ) -> Body {
        let ids = self.text_char_ids(coll, id, field);
        let after = if pos == 0 || ids.is_empty() {
            None
        } else {
            Some(ids[pos.min(ids.len()) - 1])
        };
        Body::TextIns {
            coll: coll.into(),
            id: id.into(),
            field: field.into(),
            after,
            text: text.into(),
        }
    }

    /// Body deleting visible chars `pos..pos+len`, or None if the range is empty.
    pub fn text_delete_body(
        &mut self,
        coll: &str,
        id: &str,
        field: &str,
        pos: usize,
        len: usize,
    ) -> Option<Body> {
        let ids = self.text_char_ids(coll, id, field);
        let end = pos.saturating_add(len).min(ids.len());
        if pos >= end {
            return None;
        }
        let mut ranges: Vec<DelRange> = Vec::new();
        for c in &ids[pos..end] {
            match ranges.last_mut() {
                Some(r) if r.op == c.op && r.start + r.len == c.idx => r.len += 1,
                _ => ranges.push(DelRange {
                    op: c.op,
                    start: c.idx,
                    len: 1,
                }),
            }
        }
        // Respect the per-op range limit by splitting into the first chunk only; callers loop.
        ranges.truncate(meshcore_proto::limits::MAX_DEL_RANGES);
        Some(Body::TextDel {
            coll: coll.into(),
            id: id.into(),
            field: field.into(),
            ranges,
        })
    }

    /// Canonical state document (semantics §8) as a CBOR-like value tree.
    pub fn canonical_state(&mut self) -> Value {
        let members = Value::map(
            self.members()
                .into_iter()
                .map(|(p, r)| (p.to_hex(), Value::text(r.as_str()))),
        );
        self.ensure_state();
        let (records, texts) = self.state.canonical();
        Value::map([("members", members), ("records", records), ("texts", texts)])
    }
}
