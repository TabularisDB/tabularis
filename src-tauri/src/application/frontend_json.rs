//! Keeps JavaScript from changing the integers in JSON columns.
//!
//! The MySQL driver sends JSON columns as parsed values. The frontend would
//! round an integer a double cannot hold and write it back on the next edit,
//! while its JSON editor keeps the digits of text. Only results on their way to
//! the app are converted: MCP, transfers and exports stay in Rust, where the
//! parsed value is exact.

use crate::models::{BatchStatementResult, QueryResult};
use serde_json::Value;
use std::borrow::Cow;

/// Turns the JSON values of a MySQL result that JavaScript would change into
/// their text. Everything else is left as it is.
pub(super) fn prepare_result(driver: &str, result: &mut QueryResult) {
    if !sends_parsed_json(driver) {
        return;
    }
    for value in result.rows.iter_mut().flatten() {
        if holds_lossy_integer(value) {
            *value = Value::String(value.to_string());
        }
    }
    for result in result.additional_results.iter_mut().flatten() {
        prepare_result(driver, result);
    }
}

/// [`prepare_result`] for a statement the driver still owns. Copies it only
/// when a value has to change.
pub(super) fn prepared_statement<'a>(
    driver: &str,
    statement: &'a BatchStatementResult,
) -> Cow<'a, BatchStatementResult> {
    let changes = sends_parsed_json(driver) && statement.result.as_ref().is_some_and(is_lossy);
    if !changes {
        return Cow::Borrowed(statement);
    }
    let mut statement = statement.clone();
    if let Some(result) = &mut statement.result {
        prepare_result(driver, result);
    }
    Cow::Owned(statement)
}

fn sends_parsed_json(driver: &str) -> bool {
    matches!(driver, "mysql" | "mariadb")
}

fn is_lossy(result: &QueryResult) -> bool {
    result.rows.iter().flatten().any(holds_lossy_integer)
        || result.additional_results.iter().flatten().any(is_lossy)
}

/// Whether JavaScript would write an integer in `value` with other digits. Like
/// `jsonTextLosesDigits` in the frontend, this lets one past 2^53 through when
/// a double holds it and prints it the same.
fn holds_lossy_integer(value: &Value) -> bool {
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn result(rows: Vec<Vec<Value>>) -> QueryResult {
        serde_json::from_value(json!({"columns": ["data"], "rows": rows, "affected_rows": 0}))
            .unwrap()
    }

    #[test]
    fn json_with_integers_javascript_would_change_becomes_text() {
        for unsafe_json in [
            json!({"a": [{"id": 9_007_199_254_740_993_i64}]}),
            json!([-9_007_199_254_740_993_i64]),
            json!({"id": u64::MAX}),
            // A double holds 2^60, but JavaScript prints 1152921504606847000.
            json!({"id": 1_152_921_504_606_846_976_i64}),
        ] {
            let text = unsafe_json.to_string();
            let mut result = result(vec![vec![unsafe_json]]);
            prepare_result("mysql", &mut result);
            assert_eq!(result.rows, [[json!(text)]]);
        }
        for safe_json in [
            json!({"id": 9_007_199_254_740_991_i64, "price": 0.1, "big": 1e300}),
            json!({"id": 9_007_199_254_740_994_i64}),
            json!([-9_007_199_254_740_992_i64, 1_000_000_000_000_000_000_i64]),
            json!({"id": "9007199254740993"}),
            json!(null),
        ] {
            let mut result = result(vec![vec![safe_json.clone()]]);
            prepare_result("mysql", &mut result);
            assert_eq!(result.rows, [[safe_json]]);
        }
    }

    #[test]
    fn further_result_sets_are_converted_and_other_drivers_are_not() {
        let document = json!({"id": 9_007_199_254_740_993_i64});
        let mut outer = result(vec![]);
        outer.additional_results = Some(vec![result(vec![vec![document.clone()]])]);
        let statement = BatchStatementResult::from_outcome(std::time::Instant::now(), Ok(outer));
        let value = |statement: &BatchStatementResult| {
            let sets = &statement.result.as_ref().unwrap().additional_results;
            sets.as_ref().unwrap()[0].rows[0][0].clone()
        };

        let sent = prepared_statement("mysql", &statement);
        assert_eq!(value(&sent), json!(document.to_string()));
        assert_eq!(value(&statement), document);
        let sent = prepared_statement("sqlite", &statement);
        assert_eq!(value(&sent), document);
    }
}
