use crate::drivers::common::{i64_to_json, u64_to_json};
use sqlx::Row;

pub(super) fn extract_json_value(
    row: &sqlx::mysql::MySqlRow,
    index: usize,
    effective_type: &str,
) -> Option<serde_json::Value> {
    if effective_type != "JSON" {
        return None;
    }

    if let Ok(value) = row.try_get::<serde_json::Value, _>(index) {
        return Some(value);
    }

    if let Ok(raw_value) = row.try_get_raw(index) {
        use sqlx::ValueRef;

        if !raw_value.is_null() {
            if let Ok(bytes) = <Vec<u8> as sqlx::Decode<sqlx::MySql>>::decode(raw_value) {
                if let Ok(text) = String::from_utf8(bytes) {
                    if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&text) {
                        return Some(parsed);
                    }
                    return Some(serde_json::Value::String(text));
                }
            }
        }
    }

    None
}

/// Turns a decoded value into its JSON text when it holds an integer
/// JavaScript cannot hold, which the frontend would otherwise round and write
/// back on the next edit. Its JSON editor keeps the digits of text. Any other
/// value is returned as it is.
pub fn json_for_frontend(value: serde_json::Value) -> serde_json::Value {
    if holds_unsafe_integer(&value) {
        serde_json::Value::String(value.to_string())
    } else {
        value
    }
}

fn holds_unsafe_integer(value: &serde_json::Value) -> bool {
    use serde_json::Value;

    match value {
        Value::Number(n) => match (n.as_i64(), n.as_u64()) {
            (Some(n), _) => i64_to_json(n).is_string(),
            (None, Some(n)) => u64_to_json(n).is_string(),
            // A double, which JavaScript holds as it is.
            (None, None) => false,
        },
        Value::Array(items) => items.iter().any(holds_unsafe_integer),
        Value::Object(fields) => fields.values().any(holds_unsafe_integer),
        _ => false,
    }
}
