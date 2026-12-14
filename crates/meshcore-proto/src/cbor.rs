//! MeshCore Deterministic CBOR (MDCBOR), protocol spec §1.
//!
//! A deliberately small codec: one canonical encoding per value, strict decoding with
//! depth/length limits, no tags/floats/indefinite lengths, safe-integer range only.

use std::collections::BTreeMap;

/// Maximum absolute integer value (2^53 - 1).
pub const MAX_SAFE_INT: i64 = 9_007_199_254_740_991;
/// Maximum nesting depth of a decoded item.
pub const MAX_DEPTH: usize = 16;
/// Maximum number of entries in an array or map.
pub const MAX_ENTRIES: usize = 4096;

/// A CBOR value in the MDCBOR subset. Maps always have text keys and are kept sorted
/// in canonical order by construction (see [`Value::map`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Value {
    Int(i64),
    Bytes(Vec<u8>),
    Text(String),
    Array(Vec<Value>),
    /// Entries sorted by canonical key order, keys unique.
    Map(Vec<(String, Value)>),
    Bool(bool),
    Null,
}

/// Errors from decoding (and the few encoding preconditions).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CborError {
    #[error("unexpected end of input")]
    Eof,
    #[error("trailing bytes after item")]
    Trailing,
    #[error("unsupported or forbidden item (major {0}, info {1})")]
    Forbidden(u8, u8),
    #[error("non-shortest encoding")]
    NonCanonicalLength,
    #[error("integer outside safe range")]
    IntRange,
    #[error("invalid UTF-8 in text string")]
    Utf8,
    #[error("map key is not a text string")]
    KeyType,
    #[error("map keys not in canonical order or duplicated")]
    KeyOrder,
    #[error("nesting too deep")]
    Depth,
    #[error("too many entries")]
    TooManyEntries,
    #[error("length exceeds input")]
    Length,
}

/// Canonical ordering of text keys: bytewise order of their encodings, which for text keys
/// equals ordering by (encoded length header, bytes) i.e. shorter first, then lexicographic.
pub fn key_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let ea = encode(&Value::Text(a.to_owned()));
    let eb = encode(&Value::Text(b.to_owned()));
    ea.cmp(&eb)
}

impl Value {
    /// Build a canonical map from (key, value) pairs; later duplicates overwrite earlier ones.
    pub fn map<K: Into<String>>(entries: impl IntoIterator<Item = (K, Value)>) -> Value {
        let mut m: BTreeMap<Vec<u8>, (String, Value)> = BTreeMap::new();
        for (k, v) in entries {
            let k = k.into();
            m.insert(encode(&Value::Text(k.clone())), (k, v));
        }
        Value::Map(m.into_values().collect())
    }
    pub fn text(s: impl Into<String>) -> Value {
        Value::Text(s.into())
    }
    pub fn bytes(b: impl Into<Vec<u8>>) -> Value {
        Value::Bytes(b.into())
    }
    /// Look up a key in a map value.
    pub fn get(&self, key: &str) -> Option<&Value> {
        match self {
            Value::Map(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
    pub fn as_int(&self) -> Option<i64> {
        match self {
            Value::Int(i) => Some(*i),
            _ => None,
        }
    }
    pub fn as_text(&self) -> Option<&str> {
        match self {
            Value::Text(s) => Some(s),
            _ => None,
        }
    }
    pub fn as_bytes(&self) -> Option<&[u8]> {
        match self {
            Value::Bytes(b) => Some(b),
            _ => None,
        }
    }
    pub fn as_array(&self) -> Option<&[Value]> {
        match self {
            Value::Array(a) => Some(a),
            _ => None,
        }
    }
    pub fn as_map(&self) -> Option<&[(String, Value)]> {
        match self {
            Value::Map(m) => Some(m),
            _ => None,
        }
    }
    /// Nesting depth (scalars = 0).
    pub fn depth(&self) -> usize {
        match self {
            Value::Array(a) => 1 + a.iter().map(Value::depth).max().unwrap_or(0),
            Value::Map(m) => 1 + m.iter().map(|(_, v)| v.depth()).max().unwrap_or(0),
            _ => 0,
        }
    }
}

fn write_head(out: &mut Vec<u8>, major: u8, arg: u64) {
    let m = major << 5;
    if arg < 24 {
        out.push(m | arg as u8);
    } else if arg <= 0xff {
        out.push(m | 24);
        out.push(arg as u8);
    } else if arg <= 0xffff {
        out.push(m | 25);
        out.extend_from_slice(&(arg as u16).to_be_bytes());
    } else if arg <= 0xffff_ffff {
        out.push(m | 26);
        out.extend_from_slice(&(arg as u32).to_be_bytes());
    } else {
        out.push(m | 27);
        out.extend_from_slice(&arg.to_be_bytes());
    }
}

/// Encode a value canonically. Map entries are re-sorted defensively, so any `Value::Map`
/// (even one built by hand) encodes canonically; duplicate keys keep the last entry.
/// Integers outside the safe range are clamped by the type invariant callers must keep;
/// [`encode_checked`] verifies it.
pub fn encode(v: &Value) -> Vec<u8> {
    let mut out = Vec::new();
    encode_into(v, &mut out);
    out
}

/// Encode after checking the safe-integer range, depth and entry limits.
pub fn encode_checked(v: &Value) -> Result<Vec<u8>, CborError> {
    check(v, 0)?;
    Ok(encode(v))
}

fn check(v: &Value, depth: usize) -> Result<(), CborError> {
    if depth > MAX_DEPTH {
        return Err(CborError::Depth);
    }
    match v {
        Value::Int(i) if i.unsigned_abs() > MAX_SAFE_INT as u64 => Err(CborError::IntRange),
        Value::Array(a) => {
            if a.len() > MAX_ENTRIES {
                return Err(CborError::TooManyEntries);
            }
            a.iter().try_for_each(|x| check(x, depth + 1))
        }
        Value::Map(m) => {
            if m.len() > MAX_ENTRIES {
                return Err(CborError::TooManyEntries);
            }
            m.iter().try_for_each(|(_, x)| check(x, depth + 1))
        }
        _ => Ok(()),
    }
}

fn encode_into(v: &Value, out: &mut Vec<u8>) {
    match v {
        Value::Int(i) if *i >= 0 => write_head(out, 0, *i as u64),
        Value::Int(i) => write_head(out, 1, (-1 - *i) as u64),
        Value::Bytes(b) => {
            write_head(out, 2, b.len() as u64);
            out.extend_from_slice(b);
        }
        Value::Text(s) => {
            write_head(out, 3, s.len() as u64);
            out.extend_from_slice(s.as_bytes());
        }
        Value::Array(a) => {
            write_head(out, 4, a.len() as u64);
            for x in a {
                encode_into(x, out);
            }
        }
        Value::Map(m) => {
            let mut entries: BTreeMap<Vec<u8>, &Value> = BTreeMap::new();
            for (k, x) in m {
                let mut kb = Vec::new();
                write_head(&mut kb, 3, k.len() as u64);
                kb.extend_from_slice(k.as_bytes());
                entries.insert(kb, x);
            }
            write_head(out, 5, entries.len() as u64);
            for (kb, x) in entries {
                out.extend_from_slice(&kb);
                encode_into(x, out);
            }
        }
        Value::Bool(false) => out.push(0xf4),
        Value::Bool(true) => out.push(0xf5),
        Value::Null => out.push(0xf6),
    }
}

struct Decoder<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Decoder<'a> {
    fn byte(&mut self) -> Result<u8, CborError> {
        let b = *self.buf.get(self.pos).ok_or(CborError::Eof)?;
        self.pos += 1;
        Ok(b)
    }
    fn take(&mut self, n: u64) -> Result<&'a [u8], CborError> {
        let n = usize::try_from(n).map_err(|_| CborError::Length)?;
        let end = self.pos.checked_add(n).ok_or(CborError::Length)?;
        if end > self.buf.len() {
            return Err(CborError::Length);
        }
        let s = &self.buf[self.pos..end];
        self.pos = end;
        Ok(s)
    }
    fn head(&mut self) -> Result<(u8, u8, u64), CborError> {
        let b = self.byte()?;
        let major = b >> 5;
        let info = b & 0x1f;
        if major == 7 {
            return match info {
                20..=22 => Ok((7, info, 0)),
                _ => Err(CborError::Forbidden(major, info)),
            };
        }
        if major == 6 {
            return Err(CborError::Forbidden(major, info));
        }
        let arg = match info {
            0..=23 => info as u64,
            24 => {
                let v = self.byte()? as u64;
                if v < 24 {
                    return Err(CborError::NonCanonicalLength);
                }
                v
            }
            25 => {
                let s = self.take(2)?;
                let v = u16::from_be_bytes([s[0], s[1]]) as u64;
                if v <= 0xff {
                    return Err(CborError::NonCanonicalLength);
                }
                v
            }
            26 => {
                let s = self.take(4)?;
                let v = u32::from_be_bytes([s[0], s[1], s[2], s[3]]) as u64;
                if v <= 0xffff {
                    return Err(CborError::NonCanonicalLength);
                }
                v
            }
            27 => {
                let s = self.take(8)?;
                let mut a = [0u8; 8];
                a.copy_from_slice(s);
                let v = u64::from_be_bytes(a);
                if v <= 0xffff_ffff {
                    return Err(CborError::NonCanonicalLength);
                }
                v
            }
            _ => return Err(CborError::Forbidden(major, info)),
        };
        Ok((major, info, arg))
    }
    fn item(&mut self, depth: usize) -> Result<Value, CborError> {
        if depth > MAX_DEPTH {
            return Err(CborError::Depth);
        }
        let (major, info, arg) = self.head()?;
        Ok(match major {
            0 => {
                if arg > MAX_SAFE_INT as u64 {
                    return Err(CborError::IntRange);
                }
                Value::Int(arg as i64)
            }
            1 => {
                if arg >= MAX_SAFE_INT as u64 {
                    return Err(CborError::IntRange);
                }
                Value::Int(-1 - arg as i64)
            }
            2 => Value::Bytes(self.take(arg)?.to_vec()),
            3 => {
                let s = self.take(arg)?;
                Value::Text(
                    std::str::from_utf8(s)
                        .map_err(|_| CborError::Utf8)?
                        .to_owned(),
                )
            }
            4 => {
                if arg > MAX_ENTRIES as u64 {
                    return Err(CborError::TooManyEntries);
                }
                // Each entry needs at least one byte: reject impossible counts before allocating.
                if arg as usize > self.buf.len() - self.pos {
                    return Err(CborError::Length);
                }
                let mut a = Vec::with_capacity(arg as usize);
                for _ in 0..arg {
                    a.push(self.item(depth + 1)?);
                }
                Value::Array(a)
            }
            5 => {
                if arg > MAX_ENTRIES as u64 {
                    return Err(CborError::TooManyEntries);
                }
                if (arg as usize).saturating_mul(2) > self.buf.len() - self.pos {
                    return Err(CborError::Length);
                }
                let mut m: Vec<(String, Value)> = Vec::with_capacity(arg as usize);
                let mut prev_key: Option<&[u8]> = None;
                for _ in 0..arg {
                    let kstart = self.pos;
                    let k = match self.item(depth + 1)? {
                        Value::Text(s) => s,
                        _ => return Err(CborError::KeyType),
                    };
                    let kenc = &self.buf[kstart..self.pos];
                    if let Some(p) = prev_key {
                        if p >= kenc {
                            return Err(CborError::KeyOrder);
                        }
                    }
                    prev_key = Some(kenc);
                    let v = self.item(depth + 1)?;
                    m.push((k, v));
                }
                Value::Map(m)
            }
            7 => match info {
                20 => Value::Bool(false),
                21 => Value::Bool(true),
                _ => Value::Null,
            },
            _ => return Err(CborError::Forbidden(major, info)),
        })
    }
}

/// Decode exactly one MDCBOR item occupying the whole input.
pub fn decode(buf: &[u8]) -> Result<Value, CborError> {
    let mut d = Decoder { buf, pos: 0 };
    let v = d.item(0)?;
    if d.pos != buf.len() {
        return Err(CborError::Trailing);
    }
    Ok(v)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rt(v: Value) {
        let e = encode_checked(&v).expect("encodable");
        assert_eq!(decode(&e).expect("decodes"), v);
    }

    #[test]
    fn roundtrip_scalars() {
        for i in [
            0,
            1,
            23,
            24,
            255,
            256,
            65535,
            65536,
            1 << 32,
            MAX_SAFE_INT,
            -1,
            -24,
            -25,
            -MAX_SAFE_INT,
        ] {
            rt(Value::Int(i));
        }
        rt(Value::Null);
        rt(Value::Bool(true));
        rt(Value::text("héllo"));
        rt(Value::bytes(vec![0u8; 300]));
    }

    #[test]
    fn known_encodings() {
        assert_eq!(encode(&Value::Int(0)), [0x00]);
        assert_eq!(encode(&Value::Int(24)), [0x18, 24]);
        assert_eq!(encode(&Value::Int(-1)), [0x20]);
        assert_eq!(encode(&Value::Int(500)), [0x19, 0x01, 0xf4]);
        // keys sorted: shorter encodings first ("b" < "aa")
        let m = Value::map([("aa", Value::Int(1)), ("b", Value::Int(2))]);
        assert_eq!(encode(&m), [0xa2, 0x61, b'b', 0x02, 0x62, b'a', b'a', 0x01]);
    }

    #[test]
    fn security_rejects_noncanonical_and_forbidden() {
        assert_eq!(decode(&[0x18, 0x05]), Err(CborError::NonCanonicalLength));
        assert_eq!(
            decode(&[0x19, 0x00, 0x05]),
            Err(CborError::NonCanonicalLength)
        );
        assert_eq!(decode(&[0xf9, 0, 0]), Err(CborError::Forbidden(7, 25))); // half float
        assert_eq!(decode(&[0xc0, 0x00]), Err(CborError::Forbidden(6, 0))); // tag
        assert_eq!(decode(&[0x9f, 0xff]), Err(CborError::Forbidden(4, 31))); // indefinite
        assert_eq!(decode(&[0xf7]), Err(CborError::Forbidden(7, 23))); // undefined
        assert_eq!(decode(&[0x00, 0x00]), Err(CborError::Trailing));
        assert_eq!(decode(&[0x62, 0xff, 0xfe]), Err(CborError::Utf8));
        // unsorted keys
        assert_eq!(
            decode(&[0xa2, 0x62, b'a', b'a', 0x01, 0x61, b'b', 0x02]),
            Err(CborError::KeyOrder)
        );
        // duplicate keys
        assert_eq!(
            decode(&[0xa2, 0x61, b'a', 0x01, 0x61, b'a', 0x02]),
            Err(CborError::KeyOrder)
        );
        // non-text key
        assert_eq!(decode(&[0xa1, 0x01, 0x02]), Err(CborError::KeyType));
        // 2^53 out of range
        assert_eq!(
            decode(&[0x1b, 0, 0x20, 0, 0, 0, 0, 0, 0]),
            Err(CborError::IntRange)
        );
        // huge claimed lengths do not allocate
        assert_eq!(
            decode(&[0x5b, 0, 0, 0, 1, 0, 0, 0, 0]),
            Err(CborError::Length)
        );
        assert_eq!(decode(&[0x99, 0x0f, 0xff]), Err(CborError::Length));
        assert_eq!(decode(&[0x9a, 0, 1, 0, 0]), Err(CborError::TooManyEntries));
    }

    #[test]
    fn security_depth_limit() {
        let mut deep = vec![0x81u8; MAX_DEPTH + 2];
        deep.push(0x00);
        assert_eq!(decode(&deep), Err(CborError::Depth));
        let mut ok = vec![0x81u8; MAX_DEPTH];
        ok.push(0x00);
        assert!(decode(&ok).is_ok());
    }
}
