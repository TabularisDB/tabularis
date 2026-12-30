use super::*;
use crate::drivers::common::encode_blob;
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

fn one_value(value: String) -> OutputTable {
    OutputTable::from_query_result(result(&["b"], vec![vec![json!(value)]]), None)
}

#[test]
fn a_blob_preview_is_a_value_cut() {
    let preview = encode_blob(&vec![7; MAX_BLOB_PREVIEW_SIZE + 1]);
    let whole = encode_blob(&vec![7; MAX_BLOB_PREVIEW_SIZE]);

    assert_eq!(
        one_value(preview).truncated_by,
        Some(TruncationReason::Value)
    );
    assert_eq!(one_value(whole).truncated_by, None);
}

#[test]
fn text_that_only_looks_like_a_blob_is_complete() {
    let preview_data = base64::Engine::encode(
        &base64::engine::general_purpose::STANDARD,
        vec![7; MAX_BLOB_PREVIEW_SIZE],
    );
    let lookalikes = [
        "BLOB:x".to_string(),
        "BLOB:99999:x".to_string(),
        "BLOB:99999:text/plain:AAAA".to_string(),
        format!("BLOB:99999::{preview_data}"),
        format!("BLOB:99999:text plain:{preview_data}"),
        format!("BLOB:99999:text/plain:{preview_data}!"),
    ];

    for text in lookalikes {
        let shown = text.chars().take(30).collect::<String>();
        assert_eq!(one_value(text).truncated_by, None, "{shown}");
    }
}

#[test]
fn further_result_sets_are_a_result_sets_cut() {
    let mut first = result(&["id"], numbered(1));
    first.additional_results = Some(vec![result(&["n"], numbered(1))]);
    let mut none_left = result(&["id"], numbered(1));
    none_left.additional_results = Some(Vec::new());

    let table = OutputTable::from_query_result(first, None);

    assert_eq!(table.rows, numbered(1));
    assert_eq!(table.truncated_by, Some(TruncationReason::ResultSets));
    assert_eq!(
        OutputTable::from_query_result(none_left, None).truncated_by,
        None
    );
}

#[test]
fn one_reason_wins_limit_then_driver_then_result_sets_then_value() {
    let preview = json!(encode_blob(&vec![7; MAX_BLOB_PREVIEW_SIZE + 1]));
    let cut_everywhere = |driver_cut: bool, more_sets: bool| {
        let mut all = result(&["b"], vec![vec![preview.clone()]; 3]);
        all.truncated = driver_cut;
        if more_sets {
            all.additional_results = Some(vec![result(&["n"], numbered(1))]);
        }
        all
    };

    let reason = |all: QueryResult, limit| OutputTable::from_query_result(all, limit).truncated_by;

    assert_eq!(
        reason(cut_everywhere(true, true), Some(2)),
        Some(TruncationReason::Limit)
    );
    assert_eq!(
        reason(cut_everywhere(true, true), None),
        Some(TruncationReason::Driver)
    );
    assert_eq!(
        reason(cut_everywhere(false, true), None),
        Some(TruncationReason::ResultSets)
    );
    assert_eq!(
        reason(cut_everywhere(false, false), None),
        Some(TruncationReason::Value)
    );
}

#[test]
fn a_limit_of_zero_is_no_limit() {
    let table = OutputTable::from_query_result(result(&["id"], numbered(3)), Some(0));

    assert_eq!(table.rows, numbered(3));
    assert_eq!(table.limit, None);
    assert_eq!(table.truncated_by, None);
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
        TruncationReason::ResultSets,
        TruncationReason::Value,
    ];

    assert_eq!(
        json!(reasons),
        json!(["limit", "driver", "result_sets", "value"])
    );
}
