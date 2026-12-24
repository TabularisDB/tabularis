use super::*;

fn encoded<T: serde::Serialize>(value: &T) -> Value {
    serde_json::to_value(value).expect("a decoded result serializes")
}

fn rich_result() -> Value {
    json!({
        "columns": ["id", "name", "note", "doc", "tags", "score", "active"],
        "rows": [
            [1, "Ada", null, { "nested": { "list": [1, "two", null], "ok": true } }, ["a", "b"], 1.5, true],
            [i64::MIN, "", "null", {}, [], -0.25, false],
            [u64::MAX, "line\nbreak \"quoted\" ✓ 日本語", "x", [{ "k": null }, [[]]], [null], null, null]
        ],
        "affected_rows": 3,
        "truncated": true,
        "pagination": { "page": 2, "page_size": 100, "total_rows": null, "has_more": true },
        "additional_results": [{
            "columns": ["n"],
            "rows": [[null], ["x"], [{ "deep": [1, { "x": "y" }] }]],
            "affected_rows": 0,
            "truncated": false,
            "pagination": null
        }],
        "column_sources": [
            { "schema": "public", "table": "users", "column": "id" },
            { "table": "users", "column": "name", "table_alias": "u" },
            null, null, null, null, null
        ],
        "server_time_ms": 1.25,
        "fetch_time_ms": 0.5
    })
}

fn rich_batch() -> Value {
    json!([
        { "result": rich_result(), "error": null, "execution_time_ms": 4.0 },
        { "result": null, "error": "boom", "execution_time_ms": 1.5 },
        {
            "result": {
                "columns": [],
                "rows": [],
                "affected_rows": 7,
                "truncated": false,
                "pagination": null
            },
            "error": null,
            "execution_time_ms": null
        }
    ])
}

#[test]
fn parse_query_response_accepts_a_bare_query_result() {
    // The shape a plugin built before session pinning answers with.
    let value = serde_json::json!({
        "columns": ["id"],
        "rows": [[1]],
        "affected_rows": 0,
        "pagination": null
    });
    let (result, in_transaction) =
        parse_query_response(value).expect("bare QueryResult is a valid response");
    assert_eq!(result.columns, vec!["id".to_string()]);
    assert!(!in_transaction);
}

#[test]
fn parse_query_response_reads_the_session_aware_wrapper() {
    let value = serde_json::json!({
        "result": {
            "columns": ["id"],
            "rows": [[1]],
            "affected_rows": 0,
            "pagination": null
        },
        "in_transaction": true
    });
    let (result, in_transaction) =
        parse_query_response(value).expect("wrapper form is a valid response");
    assert_eq!(result.columns, vec!["id".to_string()]);
    assert!(in_transaction);
}

#[test]
fn parse_session_error_reads_a_failed_statement_and_its_state() {
    let failed = serde_json::json!({ "error": "deferred FK violated", "in_transaction": false });
    assert_eq!(
        parse_session_error(&failed),
        Some(("deferred FK violated".to_string(), false))
    );
    // A result wrapper, or a bare result, is not an error.
    let ok = serde_json::json!({ "result": { "columns": [] }, "in_transaction": true });
    assert_eq!(parse_session_error(&ok), None);
    let bare = serde_json::json!({ "columns": ["error"], "rows": [] });
    assert_eq!(parse_session_error(&bare), None);
}

#[test]
fn parse_query_response_reads_a_null_flag_as_false() {
    let value = serde_json::json!({
        "result": {
            "columns": ["id"],
            "rows": [[1]],
            "affected_rows": 0,
            "pagination": null
        },
        "in_transaction": null
    });
    let (result, in_transaction) =
        parse_query_response(value).expect("a null flag still marks the wrapper");
    assert_eq!(result.columns, vec!["id".to_string()]);
    assert!(!in_transaction);
}

#[test]
fn parse_query_response_treats_a_result_column_as_a_bare_result() {
    // A query selecting a column literally named "result" must not be
    // mistaken for the wrapper, which is why the wrapper is recognised
    // by `in_transaction` being present too.
    let value = serde_json::json!({
        "columns": ["result"],
        "rows": [["ok"]],
        "affected_rows": 0,
        "pagination": null,
        "result": "not a wrapper"
    });
    let (result, in_transaction) =
        parse_query_response(value).expect("a result column is not a wrapper");
    assert_eq!(result.columns, vec!["result".to_string()]);
    assert!(!in_transaction);
}

#[test]
fn parse_batch_response_accepts_a_bare_array() {
    // The shape a plugin built before session pinning answers with.
    let value = serde_json::json!([
        { "result": null, "error": "boom", "execution_time_ms": 1.5 }
    ]);
    let (results, in_transaction) =
        parse_batch_response(value).expect("bare array is a valid response");
    assert_eq!(results.len(), 1);
    assert!(!in_transaction);
}

#[test]
fn parse_batch_response_reads_the_session_aware_object() {
    let value = serde_json::json!({
        "results": [{ "result": null, "error": "boom", "execution_time_ms": 1.5 }],
        "in_transaction": true
    });
    let (results, in_transaction) =
        parse_batch_response(value).expect("object form is a valid response");
    assert_eq!(results.len(), 1);
    assert!(in_transaction);
}

#[test]
fn parse_batch_response_defaults_in_transaction_to_false() {
    let value = serde_json::json!({ "results": [] });
    let (results, in_transaction) =
        parse_batch_response(value).expect("object without the flag is valid");
    assert!(results.is_empty());
    assert!(!in_transaction);
}

#[test]
fn parse_query_response_decodes_a_wrapped_result_like_the_bare_one() {
    let (bare, _) = parse_query_response(rich_result()).expect("bare result decodes");
    let (wrapped, in_transaction) =
        parse_query_response(json!({ "result": rich_result(), "in_transaction": true }))
            .expect("wrapped result decodes");

    assert!(in_transaction);
    assert_eq!(encoded(&wrapped), encoded(&bare));
    assert_eq!(encoded(&wrapped), rich_result());
    assert_eq!(wrapped.rows.len(), 3);
    assert_eq!(wrapped.rows[0][3]["nested"]["list"][1], "two");
    assert!(wrapped.rows[2][5].is_null());
    assert_eq!(wrapped.additional_results.as_ref().map(Vec::len), Some(1));
}

#[test]
fn parse_query_response_reads_only_a_true_flag_as_in_transaction() {
    for (flag, expected) in [
        (json!(true), true),
        (json!(false), false),
        (json!(null), false),
        (json!("true"), false),
        (json!(1), false),
    ] {
        let value = json!({ "result": rich_result(), "in_transaction": flag.clone() });
        let (result, in_transaction) =
            parse_query_response(value).expect("any flag still marks the wrapper");
        assert_eq!(in_transaction, expected, "flag {flag}");
        assert_eq!(encoded(&result), rich_result(), "flag {flag}");
    }
}

#[test]
fn parse_query_response_reports_a_malformed_result_as_decoding_it_directly_would() {
    let mut missing_rows = rich_result();
    missing_rows
        .as_object_mut()
        .expect("fixture is an object")
        .remove("rows");
    for inner in [
        json!("oops"),
        json!(null),
        json!([]),
        missing_rows,
        json!({ "columns": ["id"], "rows": "not rows", "affected_rows": 0, "pagination": null }),
    ] {
        let expected = serde_json::from_value::<QueryResult>(inner.clone())
            .expect_err("fixture is malformed")
            .to_string();
        let error =
            parse_query_response(json!({ "result": inner.clone(), "in_transaction": true }))
                .expect_err("a malformed wrapped result is an error");
        assert_eq!(error, expected, "wrapped {inner}");
        let error =
            parse_query_response(inner.clone()).expect_err("a malformed bare result is an error");
        assert_eq!(error, expected, "bare {inner}");
    }
}

#[test]
fn parse_batch_response_decodes_a_wrapped_array_like_the_bare_one() {
    let (bare, bare_in_transaction) =
        parse_batch_response(rich_batch()).expect("bare array decodes");
    let (wrapped, in_transaction) =
        parse_batch_response(json!({ "results": rich_batch(), "in_transaction": true }))
            .expect("wrapped array decodes");

    assert!(!bare_in_transaction);
    assert!(in_transaction);
    assert_eq!(encoded(&wrapped), encoded(&bare));
    assert_eq!(encoded(&wrapped), rich_batch());
    assert!(wrapped[0].result.is_some());
    assert_eq!(wrapped[1].error.as_deref(), Some("boom"));
    assert_eq!(wrapped[2].result.as_ref().map(|r| r.affected_rows), Some(7));
}

#[test]
fn parse_batch_response_reads_only_a_true_flag_as_in_transaction() {
    for (flag, expected) in [
        (Some(json!(true)), true),
        (Some(json!(false)), false),
        (Some(json!(null)), false),
        (Some(json!("true")), false),
        (None, false),
    ] {
        let mut value = json!({ "results": rich_batch() });
        if let Some(flag) = flag.clone() {
            value["in_transaction"] = flag;
        }
        let (results, in_transaction) =
            parse_batch_response(value).expect("any flag still reads the array");
        assert_eq!(in_transaction, expected, "flag {flag:?}");
        assert_eq!(encoded(&results), rich_batch(), "flag {flag:?}");
    }
}

#[test]
fn parse_batch_response_reports_a_malformed_array_as_decoding_it_directly_would() {
    for inner in [
        json!("oops"),
        json!(null),
        json!({ "result": null }),
        json!([{ "result": "not a result", "error": null, "execution_time_ms": 1.0 }]),
    ] {
        let expected = serde_json::from_value::<Vec<BatchStatementResult>>(inner.clone())
            .expect_err("fixture is malformed")
            .to_string();
        let error =
            parse_batch_response(json!({ "results": inner.clone(), "in_transaction": true }))
                .expect_err("a malformed wrapped array is an error");
        assert_eq!(error, expected, "wrapped {inner}");
        let error =
            parse_batch_response(inner.clone()).expect_err("a malformed bare array is an error");
        assert_eq!(error, expected, "bare {inner}");
    }
}

#[test]
fn parse_batch_response_rejects_an_object_without_results() {
    let error = parse_batch_response(json!({ "in_transaction": true }))
        .expect_err("an object without results is not a batch");
    assert!(
        error.contains("expected a sequence"),
        "unexpected error: {error}"
    );
}
