//! Protocol value ↔ JSON mapping (docs/development/api.md).
use meshcore_proto::cbor::MAX_SAFE_INT;
use meshcore_proto::Value;
use serde_json::{Map, Value as J};

pub fn to_json(v: &Value) -> J {
    match v {
        Value::Int(i) => J::from(*i),
        Value::Bytes(b) => {
            let mut m = Map::new();
            m.insert("$hex".into(), J::String(hex::encode(b)));
            J::Object(m)
        }
        Value::Text(s) => J::String(s.clone()),
        Value::Array(a) => J::Array(a.iter().map(to_json).collect()),
        Value::Map(m) => J::Object(m.iter().map(|(k, v)| (k.clone(), to_json(v))).collect()),
        Value::Bool(b) => J::Bool(*b),
        Value::Null => J::Null,
    }
}

pub fn from_json(j: &J, depth: usize) -> Result<Value, String> {
    if depth > 16 {
        return Err("value nested too deeply".into());
    }
    Ok(match j {
        J::Null => Value::Null,
        J::Bool(b) => Value::Bool(*b),
        J::Number(n) => match n.as_i64() {
            Some(i) if i.unsigned_abs() <= MAX_SAFE_INT as u64 => Value::Int(i),
            _ => {
                return Err(format!(
                    "number {n} is not a safe integer (floats are not supported)"
                ))
            }
        },
        J::String(s) => Value::Text(s.clone()),
        J::Array(a) => Value::Array(
            a.iter()
                .map(|x| from_json(x, depth + 1))
                .collect::<Result<_, _>>()?,
        ),
        J::Object(m) => {
            if m.len() == 1 {
                if let Some(J::String(h)) = m.get("$hex") {
                    return hex::decode(h)
                        .map(Value::Bytes)
                        .map_err(|_| "invalid $hex".to_string());
                }
            }
            Value::map(
                m.iter()
                    .map(|(k, v)| from_json(v, depth + 1).map(|v| (k.clone(), v)))
                    .collect::<Result<Vec<_>, _>>()?,
            )
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn roundtrip() {
        let j: J = serde_json::json!({"a": 1, "b": [true, null, "x"], "c": {"$hex": "00ff"}, "d": {"e": -5}});
        assert_eq!(to_json(&from_json(&j, 0).unwrap()), j);
        assert!(from_json(&serde_json::json!(1.5), 0).is_err());
        assert!(from_json(&serde_json::json!(9007199254740992u64), 0).is_err());
    }
}
