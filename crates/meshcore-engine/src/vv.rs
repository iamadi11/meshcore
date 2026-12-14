//! Compact version vector: sorted (author, seq) pairs.
use meshcore_proto::PeerId;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Vv(Vec<(PeerId, u64)>);

impl Vv {
    pub fn get(&self, p: &PeerId) -> u64 {
        self.0
            .binary_search_by(|(k, _)| k.cmp(p))
            .map(|i| self.0[i].1)
            .unwrap_or(0)
    }
    pub fn set(&mut self, p: PeerId, seq: u64) {
        match self.0.binary_search_by(|(k, _)| k.cmp(&p)) {
            Ok(i) => self.0[i].1 = seq,
            Err(i) => self.0.insert(i, (p, seq)),
        }
    }
    pub fn merge(&mut self, other: &Vv) {
        for (p, s) in &other.0 {
            if *s > self.get(p) {
                self.set(*p, *s);
            }
        }
    }
    pub fn iter(&self) -> impl Iterator<Item = (PeerId, u64)> + '_ {
        self.0.iter().copied()
    }
}
