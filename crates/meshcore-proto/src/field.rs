//! Helper for extracting fields from decoded maps with strict or lenient unknown-key policy.
use crate::cbor::Value;
use crate::ProtoError;

#[derive(Debug)]
pub(crate) struct Fields {
    entries: Vec<(String, Value)>,
    strict: bool,
    what: &'static str,
}

impl Fields {
    /// Unknown keys are rejected at [`Fields::finish`] (signed structures).
    pub(crate) fn strict(v: &Value, what: &'static str) -> Result<Self, ProtoError> {
        Self::new(v, what, true)
    }
    /// Unknown keys are ignored (session messages, forward compatibility).
    pub(crate) fn lenient(v: &Value, what: &'static str) -> Result<Self, ProtoError> {
        Self::new(v, what, false)
    }
    fn new(v: &Value, what: &'static str, strict: bool) -> Result<Self, ProtoError> {
        let m = v.as_map().ok_or(ProtoError::Invalid(what))?;
        Ok(Fields {
            entries: m.to_vec(),
            strict,
            what,
        })
    }
    pub(crate) fn opt(&mut self, k: &str) -> Option<Value> {
        let i = self.entries.iter().position(|(key, _)| key == k)?;
        Some(self.entries.swap_remove(i).1)
    }
    pub(crate) fn take(&mut self, k: &'static str) -> Result<Value, ProtoError> {
        self.opt(k).ok_or(ProtoError::Missing(k))
    }
    pub(crate) fn text(&mut self, k: &'static str) -> Result<String, ProtoError> {
        match self.take(k)? {
            Value::Text(s) => Ok(s),
            _ => Err(ProtoError::Invalid(k)),
        }
    }
    pub(crate) fn bytes(&mut self, k: &'static str) -> Result<Vec<u8>, ProtoError> {
        match self.take(k)? {
            Value::Bytes(b) => Ok(b),
            _ => Err(ProtoError::Invalid(k)),
        }
    }
    pub(crate) fn bytes_n<const N: usize>(
        &mut self,
        k: &'static str,
    ) -> Result<[u8; N], ProtoError> {
        <[u8; N]>::try_from(self.bytes(k)?.as_slice()).map_err(|_| ProtoError::Invalid(k))
    }
    pub(crate) fn int(&mut self, k: &'static str) -> Result<i64, ProtoError> {
        self.take(k)?.as_int().ok_or(ProtoError::Invalid(k))
    }
    pub(crate) fn uint(&mut self, k: &'static str) -> Result<u64, ProtoError> {
        match self.int(k)? {
            i if i >= 0 => Ok(i as u64),
            _ => Err(ProtoError::Invalid(k)),
        }
    }
    pub(crate) fn finish(self) -> Result<(), ProtoError> {
        if self.strict && !self.entries.is_empty() {
            return Err(ProtoError::UnknownKey(self.what));
        }
        Ok(())
    }
}
