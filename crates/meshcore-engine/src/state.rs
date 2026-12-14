//! Materialised CRDT state: LWW records with remove-wins deletion (semantics §6) and
//! RGA text (§7). `apply` is commutative over effective ops given validity, so the
//! result does not depend on apply order.
use crate::{order_key, OrderKey};
use meshcore_proto::{Body, CharId, OpId, SignedOp, Value};
use std::collections::{BTreeMap, HashMap};

/// A materialised record: field name → value.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Record {
    pub fields: BTreeMap<String, Value>,
}

#[derive(Debug, Default)]
struct RecState {
    fields: BTreeMap<String, (OrderKey, Value)>,
    exists: bool,
    deleted: bool,
}

#[derive(Debug)]
struct Run {
    key: OrderKey,
    chars: Vec<char>,
    deleted: Vec<bool>,
    visible: bool,
}

#[derive(Debug, Default)]
struct Text {
    runs: HashMap<OpId, Run>,
    /// Anchor (None = root) → inserting ops, sorted by descending order key.
    children: HashMap<Option<CharId>, Vec<(OrderKey, OpId)>>,
    /// Deletions that arrived before the run they target (cannot happen for valid ops in
    /// topological order, but kept for robustness of arbitrary-order application).
    early_dels: HashMap<OpId, Vec<(u64, u64)>>,
}

impl Text {
    fn insert(&mut self, s: &SignedOp, after: Option<CharId>, text: &str, visible: bool) {
        let chars: Vec<char> = text.chars().collect();
        let mut deleted = vec![false; chars.len()];
        if let Some(ds) = self.early_dels.remove(&s.id) {
            for (start, len) in ds {
                for d in deleted.iter_mut().skip(start as usize).take(len as usize) {
                    *d = true;
                }
            }
        }
        let key = order_key(s);
        let sibs = self.children.entry(after).or_default();
        let pos = sibs.partition_point(|(k, _)| *k > key);
        sibs.insert(pos, (key, s.id));
        self.runs.insert(
            s.id,
            Run {
                key,
                chars,
                deleted,
                visible,
            },
        );
    }

    fn delete(&mut self, op: OpId, start: u64, len: u64) {
        match self.runs.get_mut(&op) {
            Some(run) => {
                for d in run
                    .deleted
                    .iter_mut()
                    .skip(start as usize)
                    .take(len as usize)
                {
                    *d = true;
                }
            }
            None => self.early_dels.entry(op).or_default().push((start, len)),
        }
    }

    /// Pre-order traversal; within a run, anchored children of char i (all with greater
    /// keys than the run, by validity) come before char i+1.
    fn walk(&self, mut f: impl FnMut(CharId, char)) {
        let mut stack: Vec<(OpId, usize)> = Vec::new();
        if let Some(roots) = self.children.get(&None) {
            for (_, id) in roots.iter().rev() {
                stack.push((*id, 0));
            }
        }
        while let Some((op, i)) = stack.pop() {
            let Some(run) = self.runs.get(&op) else {
                continue;
            };
            if i >= run.chars.len() {
                continue;
            }
            let cid = CharId { op, idx: i as u64 };
            if run.visible && !run.deleted[i] {
                f(cid, run.chars[i]);
            }
            stack.push((op, i + 1));
            if let Some(kids) = self.children.get(&Some(cid)) {
                // Continuation must come after anchored children: only valid when the run's
                // key is smaller than every child's key. Children with smaller keys (not
                // produced by valid ops) are placed after the continuation per the generic
                // descending-key rule.
                let (bigger, smaller): (Vec<_>, Vec<_>) =
                    kids.iter().partition(|(k, _)| *k > run.key);
                if !smaller.is_empty() {
                    stack.pop();
                    for (_, id) in smaller.iter().rev() {
                        stack.push((*id, 0));
                    }
                    stack.push((op, i + 1));
                }
                for (_, id) in bigger.iter().rev() {
                    stack.push((*id, 0));
                }
            }
        }
    }

    fn render(&self) -> String {
        let mut s = String::new();
        self.walk(|_, c| s.push(c));
        s
    }
}

/// Materialised workspace state.
#[derive(Debug, Default)]
pub struct State {
    records: BTreeMap<(String, String), RecState>,
    texts: BTreeMap<(String, String, String), Text>,
}

impl State {
    pub(crate) fn apply(&mut self, s: &SignedOp, effective: bool) {
        match &s.op.body {
            Body::RecPut { coll, id, fields } if effective => {
                let r = self.records.entry((coll.clone(), id.clone())).or_default();
                r.exists = true;
                let key = order_key(s);
                for (k, v) in fields {
                    match r.fields.get(k) {
                        Some((ek, _)) if *ek >= key => {}
                        _ => {
                            r.fields.insert(k.clone(), (key, v.clone()));
                        }
                    }
                }
            }
            Body::RecDel { coll, id } if effective => {
                self.records
                    .entry((coll.clone(), id.clone()))
                    .or_default()
                    .deleted = true;
            }
            Body::TextIns {
                coll,
                id,
                field,
                after,
                text,
            } => {
                self.texts
                    .entry((coll.clone(), id.clone(), field.clone()))
                    .or_default()
                    .insert(s, *after, text, effective);
            }
            Body::TextDel {
                coll,
                id,
                field,
                ranges,
            } if effective => {
                let t = self
                    .texts
                    .entry((coll.clone(), id.clone(), field.clone()))
                    .or_default();
                for r in ranges {
                    t.delete(r.op, r.start, r.len);
                }
            }
            _ => {}
        }
    }

    fn live(&self, coll: &str, id: &str) -> Option<&RecState> {
        self.records
            .get(&(coll.to_owned(), id.to_owned()))
            .filter(|r| r.exists && !r.deleted)
    }

    fn deleted(&self, coll: &str, id: &str) -> bool {
        self.records
            .get(&(coll.to_owned(), id.to_owned()))
            .is_some_and(|r| r.deleted)
    }

    /// A live record.
    pub fn get(&self, coll: &str, id: &str) -> Option<Record> {
        self.live(coll, id).map(|r| Record {
            fields: r
                .fields
                .iter()
                .map(|(k, (_, v))| (k.clone(), v.clone()))
                .collect(),
        })
    }

    /// Live records of a collection, sorted by id.
    pub fn list(&self, coll: &str) -> Vec<(String, Record)> {
        self.records
            .range((coll.to_owned(), String::new())..)
            .take_while(|((c, _), _)| c == coll)
            .filter(|(_, r)| r.exists && !r.deleted)
            .map(|((_, id), r)| {
                (
                    id.clone(),
                    Record {
                        fields: r
                            .fields
                            .iter()
                            .map(|(k, (_, v))| (k.clone(), v.clone()))
                            .collect(),
                    },
                )
            })
            .collect()
    }

    /// Collection names with at least one live record.
    pub fn collections(&self) -> Vec<String> {
        let mut v: Vec<String> = self
            .records
            .iter()
            .filter(|(_, r)| r.exists && !r.deleted)
            .map(|((c, _), _)| c.clone())
            .collect();
        v.dedup();
        v
    }

    /// Visible text of a field; None if no insert exists or the record is deleted.
    pub fn text(&self, coll: &str, id: &str, field: &str) -> Option<String> {
        if self.deleted(coll, id) {
            return None;
        }
        self.texts
            .get(&(coll.to_owned(), id.to_owned(), field.to_owned()))
            .map(Text::render)
    }

    pub(crate) fn text_char_ids(&self, coll: &str, id: &str, field: &str) -> Vec<CharId> {
        let mut out = Vec::new();
        if let Some(t) = self
            .texts
            .get(&(coll.to_owned(), id.to_owned(), field.to_owned()))
        {
            t.walk(|c, _| out.push(c));
        }
        out
    }

    pub(crate) fn canonical(&self) -> (Value, Value) {
        let mut recs: BTreeMap<String, Vec<(String, Value)>> = BTreeMap::new();
        for ((c, id), r) in &self.records {
            if r.exists && !r.deleted {
                let fields = Value::map(r.fields.iter().map(|(k, (_, v))| (k.clone(), v.clone())));
                recs.entry(c.clone())
                    .or_default()
                    .push((id.clone(), fields));
            }
        }
        let mut texts: BTreeMap<String, BTreeMap<String, Vec<(String, Value)>>> = BTreeMap::new();
        for ((c, id, f), t) in &self.texts {
            if !self.deleted(c, id) {
                texts
                    .entry(c.clone())
                    .or_default()
                    .entry(id.clone())
                    .or_default()
                    .push((f.clone(), Value::text(t.render())));
            }
        }
        (
            Value::map(recs.into_iter().map(|(c, v)| (c, Value::map(v)))),
            Value::map(texts.into_iter().map(|(c, ids)| {
                (
                    c,
                    Value::map(ids.into_iter().map(|(id, fs)| (id, Value::map(fs)))),
                )
            })),
        )
    }
}
