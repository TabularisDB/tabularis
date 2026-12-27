//! Pure helpers for filtering and gating saved connections exposed via MCP.

use crate::config::{self, AppConfig};
use crate::models::SavedConnection;

use super::output::ToolOutputFormat;
use super::protocol::{JsonRpcError, Resource};
use super::tool_result;
use serde_json::{json, Value};

/// Refuses a request while the user has MCP access turned off. The answer is the
/// same for every request, so it never tells whether a connection exists.
pub(super) fn ensure_mcp_enabled(config: &AppConfig) -> Result<(), JsonRpcError> {
    if config.mcp_enabled.unwrap_or(config::DEFAULT_MCP_ENABLED) {
        return Ok(());
    }
    Err(JsonRpcError {
        code: -32000,
        message:
            "MCP access is disabled in Tabularis. The user can enable it in MCP Server → Safety."
                .to_string(),
        data: None,
    })
}

/// Reads the saved settings again and refuses the request while MCP access is
/// off. Unreadable settings refuse it too.
pub(super) fn load_enabled_config() -> Result<AppConfig, JsonRpcError> {
    let config = config::load_trusted_config_from_disk().map_err(|message| JsonRpcError {
        code: -32000,
        message,
        data: None,
    })?;
    ensure_mcp_enabled(&config)?;
    Ok(config)
}

/// Returns references to saved connections currently enabled for MCP.
pub(super) fn filter_enabled_connections<'a>(
    connections: &'a [SavedConnection],
    config: &AppConfig,
) -> Vec<&'a SavedConnection> {
    connections
        .iter()
        .filter(|conn| config::is_connection_mcp_enabled(config, &conn.id))
        .collect()
}

/// Rejects access when `conn` has been disabled or not opted in for MCP.
/// Returns the same "Connection not found" error as missing connections so
/// callers cannot probe whether a hidden connection exists.
pub(super) fn ensure_connection_enabled(
    conn: &SavedConnection,
    config: &AppConfig,
    requested_conn_id: &str,
) -> Result<(), JsonRpcError> {
    if config::is_connection_mcp_enabled(config, &conn.id) {
        return Ok(());
    }
    Err(super::connection_not_found_error(requested_conn_id))
}

/// Builds MCP resource descriptors for enabled connections only.
pub(super) fn build_resources(
    connections: &[SavedConnection],
    config: &AppConfig,
) -> Vec<Resource> {
    let mut resources = vec![Resource {
        uri: "tabularis://connections".to_string(),
        name: "Connections List".to_string(),
        description: Some("List of all configured database connections".to_string()),
        mime_type: Some("application/json".to_string()),
    }];

    for conn in filter_enabled_connections(connections, config) {
        resources.push(Resource {
            uri: format!("tabularis://{}/schema", conn.id),
            name: format!("Schema: {}", conn.name),
            description: Some(format!("Database schema for {}", conn.name)),
            mime_type: Some("application/json".to_string()),
        });
    }

    resources
}

/// Encodes the `tabularis://connections` resource payload for enabled connections.
pub(super) fn connections_resource_json(
    connections: &[SavedConnection],
    config: &AppConfig,
) -> String {
    let safe_list: Vec<_> = filter_enabled_connections(connections, config)
        .into_iter()
        .map(|c| {
            json!({
                "id": c.id,
                "name": c.name,
                "driver": c.params.driver,
                "host": c.params.host,
                "database": c.params.database
            })
        })
        .collect();
    serde_json::to_string_pretty(&safe_list).unwrap_or_else(|_| "[]".to_string())
}

/// Encodes the `list_connections` tool response for enabled connections.
pub(super) fn connections_tool_result(
    connections: &[SavedConnection],
    config: &AppConfig,
    format: ToolOutputFormat,
) -> Result<Value, JsonRpcError> {
    let list: Vec<_> = filter_enabled_connections(connections, config)
        .into_iter()
        .map(|c| {
            json!({
                "id": c.id,
                "name": c.name,
                "driver": c.params.driver,
                "host": c.params.host,
                "database": c.params.database.as_vec()
            })
        })
        .collect();

    tool_result(&json!(list), format)
}
