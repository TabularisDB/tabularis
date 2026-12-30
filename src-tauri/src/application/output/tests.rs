use super::*;
use crate::models::Pagination;
use serde_json::json;

fn result(columns: &[&str], rows: Vec<Vec<Value>>) -> QueryResult {
    QueryResult {
        columns: columns.iter().map(|name| name.to_string()).collect(),
        rows,
        affected_rows: 0,
        truncated: false,
        pagination: None,
        additional_results: None,
        column_sources: None,
        server_time_ms: None,
        fetch_time_ms: None,
    }
}

fn numbered(count: usize) -> Vec<Vec<Value>> {
    (1..=count).map(|id| vec![json!(id)]).collect()
}

fn more_from_driver(mut result: QueryResult) -> QueryResult {
    result.pagination = Some(Pagination {
        page: 1,
        page_size: 2,
        total_rows: None,
        has_more: true,
    });
    result
}

#[test]
fn keeps_duplicate_columns_in_order() {
    let table = OutputTable::from_query_result(
        result(&["id", "id"], vec![vec![json!(1), json!(2)]]),
        Some(100),
    );

    let names: Vec<_> = table.columns.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(names, ["id", "id"]);
    assert_eq!(table.rows, [vec![json!(1), json!(2)]]);
    assert_eq!(table.row_count, 1);
    assert_eq!(table.limit, Some(100));
    assert_eq!(table.truncated_by, None);
}

#[test]
fn keeps_values_as_the_driver_sent_them() {
    let row = vec![
        json!(null),
        json!(""),
        json!("9007199254740993"),
        json!("é😀"),
    ];
    let table =
        OutputTable::from_query_result(result(&["a", "b", "c", "d"], vec![row.clone()]), None);

    assert_eq!(table.rows, [row]);
}

#[test]
fn cuts_rows_beyond_the_limit() {
    let table = OutputTable::from_query_result(result(&["id"], numbered(3)), Some(2));

    assert_eq!(table.rows, numbered(2));
    assert_eq!(table.row_count, 2);
    assert_eq!(table.truncated_by, Some(TruncationReason::Limit));
}

#[test]
fn more_rows_at_the_limit_is_a_limit_cut() {
    let table =
        OutputTable::from_query_result(more_from_driver(result(&["id"], numbered(2))), Some(2));

    assert_eq!(table.truncated_by, Some(TruncationReason::Limit));
}

#[test]
fn more_rows_below_the_limit_is_a_driver_cut() {
    let mut cut = result(&["id"], numbered(1));
    cut.truncated = true;

    let below_limit = OutputTable::from_query_result(cut, Some(2));
    let no_limit =
        OutputTable::from_query_result(more_from_driver(result(&["id"], numbered(1))), None);

    assert_eq!(below_limit.truncated_by, Some(TruncationReason::Driver));
    assert_eq!(no_limit.truncated_by, Some(TruncationReason::Driver));
}

#[test]
fn a_blob_preview_is_a_value_cut() {
    let preview = format!("BLOB:{}:image/png:AAAA", MAX_BLOB_PREVIEW_SIZE + 1);
    let whole = format!("BLOB:{MAX_BLOB_PREVIEW_SIZE}:image/png:AAAA");

    let cut = OutputTable::from_query_result(result(&["b"], vec![vec![json!(preview)]]), None);
    let full = OutputTable::from_query_result(result(&["b"], vec![vec![json!(whole)]]), None);
    let text = OutputTable::from_query_result(result(&["b"], vec![vec![json!("BLOB:x")]]), None);

    assert_eq!(cut.truncated_by, Some(TruncationReason::Value));
    assert_eq!(full.truncated_by, None);
    assert_eq!(text.truncated_by, None);
}

#[test]
fn zero_rows_keep_their_columns() {
    let table = OutputTable::from_query_result(result(&["id", "id"], Vec::new()), Some(0));

    assert_eq!(table.columns.len(), 2);
    assert_eq!(table.row_count, 0);
    assert_eq!(table.truncated_by, None);
}

#[test]
fn truncation_reasons_serialize_in_snake_case() {
    let reasons = [
        TruncationReason::Limit,
        TruncationReason::Driver,
        TruncationReason::Value,
    ];

    assert_eq!(json!(reasons), json!(["limit", "driver", "value"]));
}
