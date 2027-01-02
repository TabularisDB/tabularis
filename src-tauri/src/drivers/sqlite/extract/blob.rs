use sqlx::Row;

pub(super) fn extract_blob_value(
    row: &sqlx::sqlite::SqliteRow,
    index: usize,
    encode: fn(&[u8]) -> String,
) -> Option<serde_json::Value> {
    row.try_get::<Vec<u8>, _>(index)
        .ok()
        .map(|value| serde_json::Value::String(encode(&value)))
}
