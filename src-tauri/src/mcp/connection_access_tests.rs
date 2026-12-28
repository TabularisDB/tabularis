//! Unit tests for MCP per-connection opt-in and opt-out filtering.

use super::connection_access::{
    build_resources, connections_resource_json, connections_tool_result, ensure_connection_enabled,
    filter_enabled_connections,
};
use super::output::ToolOutputFormat;
use crate::config::AppConfig;
use crate::models::{ConnectionParams, DatabaseSelection, SavedConnection};
use serde_json::Value;

fn sample_connection(id: &str, name: &str) -> SavedConnection {
    SavedConnection {
        id: id.to_string(),
        name: name.to_string(),
        params: ConnectionParams {
            driver: "postgres".to_string(),
            host: Some("localhost".to_string()),
            database: DatabaseSelection::Single("app".to_string()),
            ..Default::default()
        },
        plugin_secret_keys: Vec::new(),
        group_id: None,
        sort_order: None,
        detect_json_in_text_columns: None,
        appearance: None,
        tag_ids: None,
        environment: None,
        managed: false,
        managed_by: None,
    }
}

#[test]
fn default_config_exposes_all_connections() {
    let conns = vec![
        sample_connection("prod-1", "Production"),
        sample_connection("stage-1", "Staging"),
    ];
    let cfg = AppConfig::default();

    let filtered = filter_enabled_connections(&conns, &cfg);
    assert_eq!(filtered.len(), 2);
    assert!(ensure_connection_enabled(&conns[0], &cfg, "prod-1").is_ok());
    assert!(ensure_connection_enabled(&conns[1], &cfg, "stage-1").is_ok());
}

#[test]
fn opt_out_mode_hides_and_blocks_listed_connections() {
    let prod = sample_connection("prod-1", "Production");
    let stage = sample_connection("stage-1", "Staging");
    let conns = vec![prod.clone(), stage.clone()];
    let cfg = AppConfig {
        mcp_disabled_default: Some(false),
        mcp_disabled_connections: Some(vec!["prod-1".to_string()]),
        ..AppConfig::default()
    };

    let filtered = filter_enabled_connections(&conns, &cfg);
    assert_eq!(filtered.len(), 1);
    assert_eq!(filtered[0].id, "stage-1");

    let err =
        ensure_connection_enabled(&prod, &cfg, "Production").expect_err("prod should be blocked");
    assert_eq!(err.code, -32000);
    assert_eq!(err.message, "Connection not found: Production");
    assert!(!err.message.contains("disabled"));
    assert!(ensure_connection_enabled(&stage, &cfg, "stage-1").is_ok());

    let resources = build_resources(&conns, &cfg);
    let uris: Vec<&str> = resources.iter().map(|r| r.uri.as_str()).collect();
    assert_eq!(
        uris,
        vec!["tabularis://connections", "tabularis://stage-1/schema"]
    );

    let resource_items: Vec<Value> =
        serde_json::from_str(&connections_resource_json(&conns, &cfg)).unwrap();
    assert_eq!(resource_items.len(), 1);
    assert_eq!(resource_items[0]["id"], "stage-1");

    let tool_res = connections_tool_result(&conns, &cfg, ToolOutputFormat::Json).unwrap();
    let text = tool_res["content"][0]["text"].as_str().unwrap();
    let tool_items: Vec<Value> = serde_json::from_str(text).unwrap();
    assert_eq!(tool_items.len(), 1);
    assert_eq!(tool_items[0]["id"], "stage-1");
}

#[test]
fn opt_in_mode_hides_all_unless_explicitly_enabled() {
    let prod = sample_connection("prod-1", "Production");
    let stage = sample_connection("stage-1", "Staging");
    let conns = vec![prod.clone(), stage.clone()];

    // Disable all by default, empty allow list -> nothing exposed.
    let cfg_none = AppConfig {
        mcp_disabled_default: Some(true),
        mcp_disabled_connections: Some(vec![]),
        ..AppConfig::default()
    };
    assert!(filter_enabled_connections(&conns, &cfg_none).is_empty());
    assert!(ensure_connection_enabled(&stage, &cfg_none, "stage-1").is_err());
    let resources_none = build_resources(&conns, &cfg_none);
    assert_eq!(resources_none.len(), 1);
    assert_eq!(resources_none[0].uri, "tabularis://connections");

    // Opt in only staging -> only staging exposed; production stays blocked even if listed in disabled list.
    let cfg_stage_only = AppConfig {
        mcp_disabled_default: Some(true),
        mcp_disabled_connections: Some(vec!["prod-1".to_string()]),
        mcp_allowed_connections: Some(vec!["stage-1".to_string()]),
        ..AppConfig::default()
    };
    let filtered = filter_enabled_connections(&conns, &cfg_stage_only);
    assert_eq!(filtered.len(), 1);
    assert_eq!(filtered[0].id, "stage-1");
    assert!(ensure_connection_enabled(&stage, &cfg_stage_only, "stage-1").is_ok());
    assert!(ensure_connection_enabled(&prod, &cfg_stage_only, "prod-1").is_err());
}
