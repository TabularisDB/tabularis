use super::*;
use crate::runtime::{
    events::NoopRuntimeEvents, paths::FixedRuntimePaths, secrets::RuntimeSecrets,
};
use std::fs;

#[derive(Default)]
struct NoopSecrets;

impl RuntimeSecrets for NoopSecrets {
    fn get(&self, _account: &str) -> Result<Option<String>, String> {
        Ok(None)
    }

    fn set(&self, _account: &str, _secret: &str) -> Result<(), String> {
        Ok(())
    }

    fn delete(&self, _account: &str) -> Result<(), String> {
        Ok(())
    }
}

fn runtime(root: &std::path::Path) -> RuntimeContext {
    RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            root.to_path_buf(),
            root.to_path_buf(),
        )),
        Arc::new(NoopRuntimeEvents),
        Arc::new(NoopSecrets),
    )
}

#[test]
fn persists_and_clears_selected_schemas_without_losing_other_settings() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());
    fs::write(
        temp.path().join("config.json"),
        serde_json::json!({ "theme": "light" }).to_string(),
    )
    .unwrap();

    set_selected_schemas(
        &runtime,
        "connection-1".to_string(),
        vec!["public".to_string(), "analytics".to_string()],
        None,
    )
    .unwrap();
    assert_eq!(
        get_selected_schemas(&runtime, "connection-1", None),
        vec!["public", "analytics"]
    );

    set_selected_schemas(&runtime, "connection-1".to_string(), Vec::new(), None).unwrap();
    assert!(get_selected_schemas(&runtime, "connection-1", None).is_empty());
    assert_eq!(load_config(&runtime).theme.as_deref(), Some("light"));
}

#[test]
fn persists_schema_preferences_per_connection() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());

    set_schema_preference(
        &runtime,
        "connection-1".to_string(),
        "public".to_string(),
        None,
    )
    .unwrap();
    set_schema_preference(
        &runtime,
        "connection-2".to_string(),
        "analytics".to_string(),
        None,
    )
    .unwrap();

    assert_eq!(
        get_schema_preference(&runtime, "connection-1", None).as_deref(),
        Some("public")
    );
    assert_eq!(
        get_schema_preference(&runtime, "connection-2", None).as_deref(),
        Some("analytics")
    );
}

#[test]
fn schema_selection_and_preferences_are_scoped_to_database() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());
    set_schema_preference(&runtime, "connection".into(), "legacy".into(), None).unwrap();
    assert_eq!(
        get_schema_preference(&runtime, "connection", Some("one".into())),
        Some("legacy".into())
    );
    set_schema_preference(
        &runtime,
        "connection".into(),
        "analytics".into(),
        Some("one".into()),
    )
    .unwrap();
    assert_eq!(
        get_schema_preference(&runtime, "connection", Some("one".into())),
        Some("analytics".into())
    );
    assert_eq!(
        get_schema_preference(&runtime, "connection", Some("two".into())),
        Some("legacy".into())
    );
    set_selected_schemas(
        &runtime,
        "connection".into(),
        vec!["public".into()],
        Some("one".into()),
    )
    .unwrap();
    set_selected_schemas(
        &runtime,
        "connection".into(),
        vec!["reporting".into()],
        Some("two".into()),
    )
    .unwrap();
    assert_eq!(
        get_selected_schemas(&runtime, "connection", Some("one".into())),
        vec!["public"]
    );
    assert_eq!(
        get_selected_schemas(&runtime, "connection", Some("two".into())),
        vec!["reporting"]
    );
}

#[tokio::test]
async fn get_ai_schema_context_wires_other_schema_notes_and_respects_schemaless_drivers() {
    use crate::ai_schema_context::SchemaReference;
    use crate::application::connections::{execute as execute_connection, ConnectionCommand};
    use crate::application::schema_notes::{set_ai_context, set_note};
    use crate::drivers::registry::{register_driver, unregister_driver};
    use crate::models::{ConnectionParams, DatabaseSelection, SavedConnection};
    use crate::plugins::driver::{test_driver_result, test_driver_with_manifest};
    use crate::runtime::state::ApplicationState;
    use crate::schema_notes::SchemaNoteTarget;
    use serde_json::{json, Value};

    let temp = tempfile::tempdir().unwrap();
    let runtime = runtime(temp.path());
    let state = Arc::new(ApplicationState::default());

    let schema_driver_id = "__test_ai_qualified_notes_driver__";
    let mut schema_manifest = test_driver_result(|_| Ok(Value::Null)).manifest().clone();
    schema_manifest.id = schema_driver_id.to_string();
    schema_manifest.capabilities.schemas = true;
    let schema_driver = test_driver_with_manifest(schema_manifest, |request| {
        let sales = request.params["schema"] == "sales";
        match request.method.as_str() {
            "get_ai_schema_context" => Err("Method not found (-32601)".into()),
            "get_schemas" => Ok(json!(["public", "sales"])),
            "get_tables" if sales => Ok(json!([{"name": "invoices"}])),
            "get_tables" => Ok(json!([{"name": "customers"}])),
            "get_foreign_keys" => Ok(json!([])),
            "get_columns" => Ok(json!([{
                "name": "amount", "data_type": "integer", "is_pk": false,
                "is_nullable": false, "is_auto_increment": false
            }])),
            other => Err(format!("Unexpected method: {other}")),
        }
    });

    let schemaless_driver_id = "__test_ai_schemaless_notes_driver__";
    let mut schemaless_manifest = test_driver_result(|_| Ok(Value::Null)).manifest().clone();
    schemaless_manifest.id = schemaless_driver_id.to_string();
    schemaless_manifest.capabilities.schemas = false;
    let schemaless_driver = test_driver_with_manifest(schemaless_manifest, |request| match request
        .method
        .as_str()
    {
        "get_ai_schema_context" => Err("Method not found (-32601)".into()),
        "get_tables" => Ok(json!([{"name": "customers"}])),
        "get_foreign_keys" => Ok(json!([])),
        "get_columns" => Ok(json!([{
            "name": "id", "data_type": "integer", "is_pk": true,
            "is_nullable": false, "is_auto_increment": false
        }])),
        other => Err(format!("Unexpected method: {other}")),
    });

    register_driver(schema_driver).await;
    register_driver(schemaless_driver).await;

    let saved_schema: SavedConnection = serde_json::from_value(
        execute_connection(
            &runtime,
            &state,
            ConnectionCommand::SaveConnection {
                name: "Schema DB".into(),
                params: ConnectionParams {
                    driver: schema_driver_id.to_string(),
                    database: DatabaseSelection::Single("app_db".into()),
                    ..Default::default()
                },
                plugin_secret_changes: None,
                detect_json_in_text_columns: None,
                environment: None,
            },
        )
        .await
        .unwrap(),
    )
    .unwrap();
    let saved_schemaless: SavedConnection = serde_json::from_value(
        execute_connection(
            &runtime,
            &state,
            ConnectionCommand::SaveConnection {
                name: "Schemaless DB".into(),
                params: ConnectionParams {
                    driver: schemaless_driver_id.to_string(),
                    database: DatabaseSelection::Single("app_db".into()),
                    ..Default::default()
                },
                plugin_secret_changes: None,
                detect_json_in_text_columns: None,
                environment: None,
            },
        )
        .await
        .unwrap(),
    )
    .unwrap();

    let config_dir = runtime.paths.config_dir();
    set_note(
        config_dir,
        &saved_schema.id,
        Some(SchemaNoteTarget {
            database: Some("app_db".into()),
            schema: Some("sales".into()),
            table: "invoices".into(),
            column: Some("amount".into()),
        }),
        None,
        "Amounts are in cents".into(),
    )
    .unwrap();
    set_note(
        config_dir,
        &saved_schema.id,
        Some(SchemaNoteTarget {
            database: Some("app_db".into()),
            schema: Some("archive".into()),
            table: "invoices".into(),
            column: Some("amount".into()),
        }),
        None,
        "Archive amounts".into(),
    )
    .unwrap();
    set_note(
        config_dir,
        &saved_schema.id,
        Some(SchemaNoteTarget {
            database: Some("app_db".into()),
            schema: Some("public".into()),
            table: "customers".into(),
            column: None,
        }),
        None,
        "Current schema customers".into(),
    )
    .unwrap();

    set_note(
        config_dir,
        &saved_schemaless.id,
        Some(SchemaNoteTarget {
            database: None,
            schema: None,
            table: "customers".into(),
            column: None,
        }),
        None,
        "Flat customers".into(),
    )
    .unwrap();
    set_note(
        config_dir,
        &saved_schemaless.id,
        Some(SchemaNoteTarget {
            database: None,
            schema: Some("sales".into()),
            table: "invoices".into(),
            column: Some("amount".into()),
        }),
        None,
        "Should not appear on schemaless driver".into(),
    )
    .unwrap();
    set_ai_context(config_dir, &saved_schemaless.id, true).unwrap();

    let refs = [SchemaReference {
        schema: Some("sales".into()),
        name: "invoices".into(),
    }];

    let opt_out = get_ai_schema_context(
        &runtime,
        None,
        &saved_schema.id,
        Some("public".into()),
        Some("app_db".into()),
        &refs,
    )
    .await;

    set_ai_context(config_dir, &saved_schema.id, true).unwrap();
    let opt_in = get_ai_schema_context(
        &runtime,
        None,
        &saved_schema.id,
        Some("public".into()),
        Some("app_db".into()),
        &refs,
    )
    .await;

    let schemaless_out =
        get_ai_schema_context(&runtime, None, &saved_schemaless.id, None, None, &refs).await;

    unregister_driver(schema_driver_id).await;
    unregister_driver(schemaless_driver_id).await;

    let opt_out = opt_out.unwrap();
    assert!(opt_out.contains("Table: \"sales\".\"invoices\""));
    assert!(!opt_out.contains("Amounts are in cents"));
    assert!(!opt_out.contains("Current schema customers"));

    let opt_in = opt_in.unwrap();
    assert!(opt_in.contains("Table: \"sales\".\"invoices\""));
    assert!(opt_in.contains("- column \"sales\".\"invoices\".\"amount\": \"Amounts are in cents\""));
    assert!(opt_in.contains("- table \"public\".\"customers\": \"Current schema customers\""));
    assert!(!opt_in.contains("Archive amounts"));

    let schemaless_out = schemaless_out.unwrap();
    assert!(schemaless_out.contains("- table \"customers\": \"Flat customers\""));
    assert!(!schemaless_out.contains("Should not appear on schemaless driver"));
}
