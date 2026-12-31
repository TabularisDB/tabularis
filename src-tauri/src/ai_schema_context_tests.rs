use crate::ai_schema_context::{add_referenced, format_for_prompt, SchemaReference};
use crate::drivers::driver_trait::DatabaseDriver;
use crate::models::{AiSchemaContext, ConnectionParams, ForeignKey, TableColumn, TableSchema};
use crate::plugins::driver::{test_driver_result, test_driver_with_manifest};
use serde_json::{json, Value};

fn column(name: &str, data_type: &str, is_pk: bool, is_nullable: bool) -> TableColumn {
    TableColumn {
        name: name.to_string(),
        data_type: data_type.to_string(),
        is_pk,
        is_nullable,
        is_auto_increment: false,
        is_generated: false,
        is_invisible: false,
        default_value: None,
        character_maximum_length: None,
        numeric_precision: None,
        numeric_scale: None,
        comment: None,
        full_type: None,
        default_sql: None,
        on_update: None,
    }
}

#[test]
fn formats_columns_relationships_and_truncation() {
    let context = AiSchemaContext {
        tables: vec![TableSchema {
            name: "users".to_string(),
            columns: vec![
                column("id", "bigint", true, false),
                column("team_id", "bigint", false, false),
            ],
            foreign_keys: vec![ForeignKey {
                name: "users_team_id_fkey".to_string(),
                column_name: "team_id".to_string(),
                ref_table: "teams".to_string(),
                ref_column: "id".to_string(),
                ref_schema: None,
                on_delete: None,
                on_update: None,
                seq_in_fk: None,
            }],
        }],
        total_table_count: 3,
    };

    let prompt = format_for_prompt(&context, &[], "\"", None);

    assert!(prompt.contains("Table: \"users\""));
    assert!(prompt.contains("  - id bigint PK NOT NULL"));
    assert!(prompt.contains("  FK: team_id -> teams.id"));
    assert!(prompt.contains("... and 2 more tables (not shown)"));
}

#[test]
fn uses_double_quotes_when_driver_quote_is_empty() {
    let context = AiSchemaContext {
        tables: vec![TableSchema {
            name: "events".to_string(),
            columns: Vec::new(),
            foreign_keys: Vec::new(),
        }],
        total_table_count: 1,
    };

    assert_eq!(
        format_for_prompt(&context, &[], "", None),
        "Table: \"events\""
    );
    assert_eq!(
        format_for_prompt(&context, &[], "[", None),
        "Table: [events]"
    );
}

fn customer_reference_prompt(ref_schema: Option<&str>, schema: Option<&str>) -> String {
    let context = AiSchemaContext {
        tables: vec![TableSchema {
            name: "orders".to_string(),
            columns: Vec::new(),
            foreign_keys: vec![ForeignKey {
                name: "fk_customer".to_string(),
                column_name: "customer_id".to_string(),
                ref_table: "customers".to_string(),
                ref_column: "id".to_string(),
                ref_schema: ref_schema.map(str::to_string),
                on_delete: None,
                on_update: None,
                seq_in_fk: None,
            }],
        }],
        total_table_count: 1,
    };
    format_for_prompt(&context, &[], "`", schema)
}

#[test]
fn qualifies_foreign_keys_to_another_schema_or_database() {
    for schema in [Some("shop"), None] {
        let prompt = customer_reference_prompt(Some("crm"), schema);
        assert!(prompt.contains("FK: customer_id -> crm.customers.id"));
    }
}

#[test]
fn keeps_foreign_keys_within_the_schema_unqualified() {
    for ref_schema in [Some("shop"), Some(""), None] {
        let prompt = customer_reference_prompt(ref_schema, Some("shop"));
        assert!(prompt.contains("FK: customer_id -> customers.id"));
    }
}

fn reference(schema: Option<&str>, name: &str) -> SchemaReference {
    SchemaReference {
        schema: schema.map(str::to_string),
        name: name.to_string(),
    }
}

/// A plugin with 30 tables and a view in `public`, and invoices and orders in `sales`.
fn large_schema(method: &str, params: &Value) -> Result<Value, String> {
    let sales = params["schema"] == "sales";
    match method {
        "get_ai_schema_context" => Err("Method not found (-32601)".into()),
        "get_schemas" => Ok(json!(["public", "sales"])),
        "get_tables" if sales => Ok((1..=20)
            .map(|n| json!({"name": format!("order_{n}")}))
            .chain(std::iter::once(json!({"name": "Invoices"})))
            .collect()),
        "get_tables" => Ok((1..=30)
            .map(|n| json!({"name": format!("t{n:02}")}))
            .collect()),
        "get_views" if sales => Ok(json!([])),
        "get_views" => Ok(json!([{"name": "active_users", "definition": null}])),
        "get_foreign_keys" => Ok(json!([])),
        "get_columns" if params["table"] == "t29" => Err("permission denied".into()),
        "get_columns" | "get_view_columns" => Ok(json!([{
            "name": "id", "data_type": "bigint", "is_pk": false,
            "is_nullable": true, "is_auto_increment": false
        }])),
        method => Err(format!("Unexpected method: {method}")),
    }
}

async fn prompt(references: &[SchemaReference]) -> String {
    let mut manifest = test_driver_result(|_| Ok(Value::Null)).manifest().clone();
    manifest.capabilities.schemas = true;
    manifest.capabilities.views = true;
    let driver = test_driver_with_manifest(manifest, |request| {
        large_schema(&request.method, &request.params)
    });
    let params = ConnectionParams::default();
    let mut context = driver
        .get_ai_schema_context(&params, Some("public"), 20)
        .await
        .expect("driver context");
    let others = add_referenced(
        &driver,
        &params,
        Some("public"),
        20,
        references,
        &mut context,
    )
    .await;
    assert!(context.tables.len() + others.len() <= 20);
    format_for_prompt(&context, &others, "\"", Some("public"))
}

#[tokio::test]
async fn keeps_the_driver_context_when_the_sql_names_nothing_else() {
    let plain = prompt(&[]).await;
    assert!(plain.starts_with("Table: \"t01\""));
    assert!(!plain.contains("t25"));
    assert!(plain.ends_with("... and 10 more tables (not shown)"));
    // Columns and aliases are not relations.
    assert_eq!(
        prompt(&[reference(None, "id"), reference(Some("o"), "id")]).await,
        plain
    );
}

#[tokio::test]
async fn puts_referenced_tables_and_views_of_a_large_schema_first() {
    let prompt = prompt(&[
        reference(None, "T25"),
        reference(None, "t05"),
        reference(None, "active_users"),
    ])
    .await;
    let tables: Vec<_> = prompt
        .lines()
        .filter(|line| line.starts_with("Table:"))
        .collect();
    assert_eq!(
        tables[..4],
        [
            "Table: \"t25\"",
            "Table: \"active_users\"",
            "Table: \"t05\"",
            "Table: \"t01\"",
        ]
    );
    assert_eq!(tables.len(), 20);
    // 19 of the 30 base tables are shown: the view does not count as one.
    assert!(prompt.ends_with("... and 11 more tables (not shown)"));
}

#[tokio::test]
async fn describes_tables_of_another_schema_with_their_qualifier() {
    let prompt = prompt(&[reference(Some("SALES"), "invoices")]).await;
    assert!(prompt.starts_with("Table: \"sales\".\"Invoices\"\n  - id bigint"));
}

#[tokio::test]
async fn leaves_out_a_referenced_table_that_cannot_be_read() {
    let prompt = prompt(&[reference(None, "t29"), reference(None, "t30")]).await;
    assert!(prompt.starts_with("Table: \"t30\""));
    assert!(!prompt.contains("t29"));
}

#[tokio::test]
async fn other_schemas_can_use_the_entire_table_budget() {
    let references: Vec<_> = (1..=20)
        .map(|n| reference(Some("sales"), &format!("order_{n}")))
        .collect();
    let result = prompt(&references).await;
    assert_eq!(result.matches("Table: \"sales\".").count(), 20);
    assert!(result.ends_with("... and 30 more tables (not shown)"));
}
