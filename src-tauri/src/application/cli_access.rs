//! Pure helpers for the CLI's per-connection access gate and its capabilities
//! report.
//!
//! The first CLI release is read-only. A saved connection is visible to the
//! CLI only when its id is in the CLI allow-list; MCP access is a separate
//! setting and is never consulted here.

use crate::config::{is_connection_cli_enabled, AppConfig};
use crate::drivers::driver_trait::DriverCapabilities;
use crate::models::SavedConnection;
use serde::{Deserialize, Serialize};

/// Default row cap for CLI reads. A later command flag may lower it.
pub const CLI_MAX_ROWS: u32 = 100;
/// Default timeout for a CLI query, in seconds.
pub const CLI_TIMEOUT_SECONDS: u32 = 30;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliConnectionError {
    NotFound(String),
    Ambiguous {
        requested: String,
        candidates: Vec<String>,
    },
}

impl std::fmt::Display for CliConnectionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotFound(requested) => write!(f, "Connection not found: {requested}"),
            Self::Ambiguous {
                requested,
                candidates,
            } => write!(
                f,
                "Connection name \"{requested}\" is ambiguous. Use the connection ID instead. Matching IDs: {}",
                candidates.join(", ")
            ),
        }
    }
}

impl std::error::Error for CliConnectionError {}

/// Saved connections whose id is in the CLI allow-list.
pub fn filter_cli_connections<'a>(
    connections: &'a [SavedConnection],
    config: &AppConfig,
) -> Vec<&'a SavedConnection> {
    connections
        .iter()
        .filter(|conn| is_connection_cli_enabled(config, &conn.id))
        .collect()
}

/// Resolve an exact connection id, or an exact name among CLI-visible
/// connections only.
///
/// Filtering happens before the name lookup: a hidden connection can neither
/// be found by name nor cause an ambiguity with a visible one of the same
/// name. NotFound is also the answer for a hidden connection addressed by id.
pub fn resolve_cli_connection<'a>(
    connections: &'a [SavedConnection],
    config: &AppConfig,
    requested: &str,
) -> Result<&'a SavedConnection, CliConnectionError> {
    let visible = filter_cli_connections(connections, config);

    if let Some(conn) = visible.iter().copied().find(|conn| conn.id == requested) {
        return Ok(conn);
    }

    let matches: Vec<&SavedConnection> = visible
        .iter()
        .copied()
        .filter(|conn| conn.name == requested)
        .collect();
    match matches.as_slice() {
        [conn] => Ok(*conn),
        [] => Err(CliConnectionError::NotFound(requested.to_string())),
        _ => Err(CliConnectionError::Ambiguous {
            requested: requested.to_string(),
            candidates: matches.iter().map(|conn| conn.id.clone()).collect(),
        }),
    }
}

/// Re-check that an already-loaded connection is still allowed by the latest
/// config read from disk before a command acts on it.
pub fn ensure_cli_connection_allowed(
    conn: &SavedConnection,
    config: &AppConfig,
) -> Result<(), CliConnectionError> {
    if is_connection_cli_enabled(config, &conn.id) {
        Ok(())
    } else {
        Err(CliConnectionError::NotFound(conn.id.clone()))
    }
}

/// Effective limits reported by `tabularis capabilities`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CliLimits {
    pub max_rows: u32,
    pub timeout_seconds: u32,
}

/// A connection's read-only CLI capabilities.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CliCapabilities {
    pub connection_id: String,
    pub connection_name: String,
    pub operations: Vec<String>,
    pub limits: CliLimits,
}

/// The read-only capability vocabulary the driver and CLI policy allow on
/// this connection. These are capability names (not command names): the
/// corresponding commands ship with #2056/#2057. This report says what the
/// connection supports, not whether a command is registered in this build.
pub fn cli_operations(capabilities: &DriverCapabilities) -> Vec<String> {
    // `databases`, `tables`, `search` and `describe` are backed by required
    // DatabaseDriver methods (there is no separate capability flag for
    // them). `schemas` and `views` only appear when the driver declares them;
    // `query` only when the driver can enforce read-only execution.
    let mut operations = vec!["databases".to_string()];
    if capabilities.schemas {
        operations.push("schemas".to_string());
    }
    operations.push("tables".to_string());
    if capabilities.views {
        operations.push("views".to_string());
    }
    operations.push("search".to_string());
    operations.push("describe".to_string());
    if capabilities.read_only_queries || capabilities.readonly {
        operations.push("query".to_string());
    }
    operations
}

/// Effective CLI limits for this connection. The CLI-wide cap is
/// `CLI_MAX_ROWS`; a connection's saved query timeout can tighten the
/// `CLI_TIMEOUT_SECONDS` ceiling, but can never raise it.
pub fn cli_limits(conn: &SavedConnection, capabilities: &DriverCapabilities) -> CliLimits {
    let timeout_seconds = if capabilities.query_timeout {
        conn.params
            .query_timeout_secs
            .filter(|seconds| *seconds > 0)
            .map(|seconds| seconds.min(CLI_TIMEOUT_SECONDS))
            .unwrap_or(CLI_TIMEOUT_SECONDS)
    } else {
        // The saved timeout only reaches drivers that opted in to query_timeout.
        CLI_TIMEOUT_SECONDS
    };
    CliLimits {
        max_rows: CLI_MAX_ROWS,
        timeout_seconds,
    }
}

pub fn cli_capabilities(
    conn: &SavedConnection,
    capabilities: &DriverCapabilities,
) -> CliCapabilities {
    CliCapabilities {
        connection_id: conn.id.clone(),
        connection_name: conn.name.clone(),
        operations: cli_operations(capabilities),
        limits: cli_limits(conn, capabilities),
    }
}
