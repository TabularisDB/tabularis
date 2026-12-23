//! MySQL stores a quoted value in a BIT column as the bytes of its text
//! (`'7'` is `0x37`), so a number typed into a BIT cell is written as a number.

use std::collections::{HashMap, HashSet};

use super::row_identity::get_where_column_types;
use super::TextProto;

/// The number a cell's text holds when it is all decimal digits, as the grid
/// shows a BIT value.
pub(super) fn typed_bit_number(value: &serde_json::Value) -> Option<u64> {
    let text = value.as_str()?;
    if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

/// `value` as a number when it is a number typed for one of `bit_columns`
/// (lowercased names, as a query may spell the column in any case).
pub(super) fn bit_number_for_column(
    bit_columns: &HashSet<String>,
    column: &str,
    value: serde_json::Value,
) -> serde_json::Value {
    match typed_bit_number(&value) {
        Some(number) if bit_columns.contains(&column.to_lowercase()) => number.into(),
        _ => value,
    }
}

/// `values` with each number typed for a BIT column turned into a number.
/// Reads the table's BIT columns only when a value could be one.
pub(super) async fn bit_numbers_for_columns(
    pool: &sqlx::MySqlPool,
    text: TextProto,
    table: &str,
    values: HashMap<String, serde_json::Value>,
) -> Result<HashMap<String, serde_json::Value>, String> {
    if !values
        .values()
        .any(|value| typed_bit_number(value).is_some())
    {
        return Ok(values);
    }
    let no_row_identity = HashMap::new();
    let bit_columns = get_where_column_types(pool, text, table, &no_row_identity, None, true)
        .await?
        .bit_columns;
    Ok(values
        .into_iter()
        .map(|(column, value)| {
            let value = bit_number_for_column(&bit_columns, &column, value);
            (column, value)
        })
        .collect())
}
