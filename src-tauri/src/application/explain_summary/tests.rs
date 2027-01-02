use super::*;
use crate::models::RawExplainOutput;

fn raw(format: &str, payload: impl ToString) -> ExplainQueryOutput {
    ExplainQueryOutput::Raw {
        raw: RawExplainOutput {
            engine: "test".into(),
            format: format.into(),
            payload: payload.to_string(),
            original_query: "SELECT 1".into(),
        },
    }
}

#[test]
fn postgres_plans_keep_operators_estimates_and_order() {
    let payload = json!([{ "Plan": {
        "Node Type": "Hash Join", "Join Type": "Inner", "Hash Cond": "(o.user_id = u.id)",
        "Startup Cost": 1.5, "Total Cost": 42.0, "Plan Rows": 100, "Plan Width": 8,
        "Plans": [
            { "Node Type": "Seq Scan", "Relation Name": "orders", "Filter": "(total > 5)",
              "Startup Cost": 0.0, "Total Cost": 20.0, "Plan Rows": 100 },
            { "Node Type": "Hash", "Plans": [
                { "Node Type": "Index Scan", "Relation Name": "users", "Index Name": "users_pkey",
                  "Index Cond": "(id > 0)", "Actual Rows": 7 }
            ] }
        ]
    } }]);
    assert_eq!(
        summarize(&raw("postgres-json", payload)),
        json!({ "format": "postgres-json", "truncated": false, "operations": [
            { "depth": 0, "operation": "Hash Join", "join_type": "Inner",
              "join_condition": "(o.user_id = u.id)", "estimated_rows": 100,
              "startup_cost": 1.5, "total_cost": 42.0 },
            { "depth": 1, "operation": "Seq Scan", "relation": "orders", "filter": "(total > 5)",
              "estimated_rows": 100, "startup_cost": 0.0, "total_cost": 20.0 },
            { "depth": 1, "operation": "Hash" },
            { "depth": 2, "operation": "Index Scan", "relation": "users", "index": "users_pkey",
              "index_condition": "(id > 0)" },
        ] })
    );
}

#[test]
fn a_parsed_plugin_plan_drops_missing_metrics_and_runtime_numbers() {
    let plan = json!({
        "root": {
            "id": "n0", "node_type": "Index Scan", "relation": "users", "startup_cost": null,
            "total_cost": 8.17, "plan_rows": 1, "actual_rows": 3, "actual_time_ms": 1.5,
            "filter": null, "index_condition": "id = 42", "children": [],
            "extra": { "Index Name": "users_pkey" }
        },
        "original_query": "SELECT 1", "raw_output": "long text"
    });
    assert_eq!(
        summarize(&ExplainQueryOutput::Plan { plan })["operations"],
        json!([{ "depth": 0, "operation": "Index Scan", "relation": "users", "index": "users_pkey",
                 "total_cost": 8.17, "estimated_rows": 1, "index_condition": "id = 42" }])
    );
}

#[test]
fn mysql_json_lists_sorts_joins_and_table_access() {
    let payload = json!({ "query_block": {
        "select_id": 1,
        "cost_info": { "query_cost": "12.50" },
        "ordering_operation": {
            "using_filesort": true,
            "nested_loop": [
                { "table": { "table_name": "o", "access_type": "range", "key": "ix_created",
                    "possible_keys": ["ix_created"], "rows_examined_per_scan": 40,
                    "filtered": "100.00", "cost_info": { "read_cost": "1.00", "prefix_cost": "5.25" },
                    "attached_condition": "(`o`.`created` > 1)" } },
                { "table": { "table_name": "u", "access_type": "eq_ref", "key": "PRIMARY",
                    "using_index": true, "rows_examined_per_scan": 1,
                    "cost_info": { "prefix_cost": "9.75" } } }
            ]
        }
    } });
    assert_eq!(
        summarize(&raw("mysql-json", payload))["operations"],
        json!([
            { "depth": 0, "operation": "query_block", "total_cost": 12.5 },
            { "depth": 1, "operation": "ordering_operation", "flags": ["using_filesort"] },
            { "depth": 2, "operation": "nested_loop" },
            { "depth": 3, "operation": "Range Scan", "relation": "o", "index": "ix_created",
              "filter": "(`o`.`created` > 1)", "estimated_rows": 40, "filtered_percent": 100.0,
              "total_cost": 5.25 },
            { "depth": 3, "operation": "Unique Index Lookup", "relation": "u", "index": "PRIMARY",
              "flags": ["using_index"], "estimated_rows": 1, "total_cost": 9.75 },
        ])
    );
}

#[test]
fn mariadb_json_and_tabular_rows_are_read_too() {
    let payload = json!({ "query_block": { "filesort": { "temporary_table": { "nested_loop": [
        { "table": { "table_name": "t", "access_type": "ALL", "rows": 9, "cost": 0.01 } }
    ] } } } });
    let summary = summarize(&raw("mysql-json", payload));
    assert_eq!(
        summary["operations"][4],
        json!({ "depth": 4, "operation": "Full Table Scan", "relation": "t",
                "estimated_rows": 9, "total_cost": 0.01 })
    );

    let rows = json!([{ "select_type": "SIMPLE", "table": "t", "access_type": "ref", "key": "ix",
                        "possible_keys": "ix", "rows": 3, "filtered": null, "extra": "Using where" }]);
    assert_eq!(
        summarize(&raw("mysql-tabular-rows", rows))["operations"],
        json!([{ "depth": 0, "operation": "Index Lookup", "relation": "t", "index": "ix",
                 "estimated_rows": 3, "detail": "Using where" }])
    );
}

#[test]
fn sqlite_steps_keep_their_nesting() {
    let rows = json!([
        { "id": 2, "parent": 0, "detail": "CO-ROUTINE x" },
        { "id": 5, "parent": 2, "detail": "SCAN t" },
        { "id": 9, "parent": 0, "detail": "SCAN x" }
    ]);
    assert_eq!(
        summarize(&raw("sqlite-eqp-rows", rows))["operations"],
        json!([
            { "depth": 0, "operation": "CO-ROUTINE x" },
            { "depth": 1, "operation": "SCAN t" },
            { "depth": 0, "operation": "SCAN x" },
        ])
    );
}

#[test]
fn long_plans_are_cut_and_say_so() {
    let row = json!({ "id": 1, "parent": 0, "detail": "é".repeat(MAX_TEXT_CHARS + 1) });
    let one = summarize(&raw("sqlite-eqp-rows", json!([row])));
    assert_eq!(one["truncated"], true);
    let detail = one["operations"][0]["operation"].as_str().unwrap();
    assert_eq!(detail.chars().count(), MAX_TEXT_CHARS + 1);
    assert!(detail.ends_with("é…"));

    let rows: Vec<Value> = (1..5_000)
        .map(|id| json!({ "id": id, "parent": 0, "detail": format!("SCAN t{id}") }))
        .collect();
    let many = summarize(&raw("sqlite-eqp-rows", json!(rows)));
    assert_eq!(many["truncated"], true);
    assert_eq!(many["operations"][0]["operation"], "SCAN t1");
    let size = many["operations"].to_string().len();
    assert!(
        size <= MAX_PLAN_BYTES && size > MAX_PLAN_BYTES - 100,
        "{size}"
    );
}

#[test]
fn an_unknown_or_unreadable_format_comes_back_as_bounded_text() {
    let summary = summarize(&raw("graphdb-text", "NodeByLabelScan"));
    assert_eq!(
        summary,
        json!({ "format": "graphdb-text", "plan_text": "NodeByLabelScan", "truncated": false })
    );

    let long = summarize(&raw("mysql-json", "é".repeat(MAX_PLAN_BYTES)));
    assert_eq!(long["truncated"], true);
    assert!(long["plan_text"].as_str().unwrap().len() <= MAX_PLAN_BYTES);
}
