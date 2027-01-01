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
    if holds_lossy_integer(&value) {
        serde_json::Value::String(value.to_string())
    } else {
        value
    }
}

/// Whether JavaScript would write an integer in `value` with other digits. Like
/// `jsonTextLosesDigits` in the frontend, this lets one past 2^53 through when
/// a double holds it and prints it the same.
fn holds_lossy_integer(value: &serde_json::Value) -> bool {
    use serde_json::Value;

    match value {
        // Any other number is a double already.
        Value::Number(n) if n.is_i64() || n.is_u64() => n
            .as_f64()
            .map_or(true, |double| double.to_string() != n.to_string()),
        Value::Array(items) => items.iter().any(holds_lossy_integer),
        Value::Object(fields) => fields.values().any(holds_lossy_integer),
        _ => false,
    }
}
