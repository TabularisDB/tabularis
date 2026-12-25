//! The `open_in_editor` tool: shows a query in the running desktop app.

use serde::Serialize;
use serde_json::{json, Value};

use super::approval::{query_approval, QueryApproval};
use super::protocol::{JsonRpcError, Tool};
use super::{
    database_arg, find_connection, output_format_schema, resolve_loaded_db_driver, tool_result,
    CallAudit, ToolOutputFormat,
};
use crate::application::read_only::connection_is_read_only;
use crate::config::{is_connection_readonly, AppConfig};
use crate::editor_requests::{self, EditorRequest, WaitOutcome};
use crate::paths;
use std::time::{Duration, Instant};

mod launch;

#[cfg(test)]
mod tests;

pub(super) const TOOL: &str = "open_in_editor";
/// How long a starting app may take before it reports itself alive.
const STARTUP_GRACE: Duration = Duration::from_secs(40);

pub(super) fn tool(default_output_format: &str) -> Tool {
    Tool {
        name: TOOL.to_string(),
        description: Some(
            "Open a SQL query in a new editor tab of the Tabularis desktop app, so the user can see it. Starts the app if it is closed. With 'run', the app is also asked to run a single read query and the user sees its rows; they are not returned here. The app may first ask the user for parameter values. Other statements are opened without running."
                .to_string(),
        ),
        input_schema: json!({
            "type": "object",
            "properties": {
                "connection_id": { "type": "string", "description": "The ID or name of the connection" },
                "query": { "type": "string", "description": "The SQL query to open" },
                "database": { "type": "string", "description": "Database to use on a connection with several databases selected (optional, defaults to the first one)" },
                "title": { "type": "string", "description": "Title of the editor tab (optional)" },
                "run": { "type": "boolean", "description": "Run the query after opening it, if it is a read (default: false)" },
                "output_format": output_format_schema(default_output_format)
            },
            "required": ["connection_id", "query"]
        }),
    }
}

#[derive(Serialize)]
struct OpenedInEditor {
    opened: bool,
    /// The app was asked to run the query. It may ask the user for parameter
    /// values first, and the result, or an error, stays in the app.
    run_requested: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    not_run_reason: Option<&'static str>,
}

/// Why a query the client wants to run must wait for the user to press Run.
/// Pressing it is the approval, so no separate prompt is needed.
fn not_run_reason(run: bool, kind: &str, approval: QueryApproval) -> Option<&'static str> {
    if !run {
        Some("not_requested")
    } else if kind != "select" {
        Some("not_a_read")
    } else if approval == QueryApproval::Required {
        Some("approval_required")
    } else {
        None
    }
}

/// Whether the app must run the query with the driver's read-only protection.
/// The opt-out is for MySQL servers that cannot start a read-only transaction.
/// As with `run_query`, it does not lift the read-only policy of a connection.
fn needs_read_only_run(policy_is_read_only: bool, skips_read_only_transaction: bool) -> bool {
    policy_is_read_only || !skips_read_only_transaction
}

fn required_text<'a>(
    args: &'a serde_json::Map<String, Value>,
    name: &str,
) -> Result<&'a str, JsonRpcError> {
    args.get(name)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| JsonRpcError {
            code: -32602,
            message: format!("Missing {name}"),
            data: None,
        })
}

fn failure(audit: &mut CallAudit, status: &str, message: String) -> JsonRpcError {
    audit.status = status.to_string();
    audit.error = Some(message.clone());
    JsonRpcError {
        code: -32000,
        message,
        data: None,
    }
}

pub(super) async fn tool_open_in_editor(
    args: &serde_json::Map<String, Value>,
    config: &AppConfig,
    audit: &mut CallAudit,
    format: ToolOutputFormat,
) -> Result<Value, JsonRpcError> {
    let conn_id = required_text(args, "connection_id")?;
    let query = required_text(args, "query")?;
    let run = args.get("run").and_then(Value::as_bool).unwrap_or(false);
    let database = database_arg(args);
    audit.connection_id = Some(conn_id.to_string());
    audit.query = Some(query.to_string());
    audit.database = database.map(str::to_string);

    // Checks that MCP may use the connection and the database.
    let conn = find_connection(conn_id)?;
    let (conn, db_params, driver, _relay_lease) =
        resolve_loaded_db_driver(conn, conn_id, database, config).await?;
    audit.connection_name = Some(conn.name.clone());
    let kind =
        crate::application::read_only::classify_query(driver.as_ref(), &db_params, query).await;
    audit.query_kind = Some(kind.to_string());

    let approval = query_approval(
        config.mcp_approval_mode.as_deref(),
        conn.params.mcp_approval_mode.flatten(),
        kind,
    );
    let not_run_reason = not_run_reason(run, kind, approval);

    let base = paths::get_app_config_dir();
    let mut grace_ends = Instant::now();
    if !editor_requests::app_is_alive_in(&base) {
        launch::start_app().map_err(|error| {
            failure(
                audit,
                "host_unavailable",
                format!("Tabularis app is not running and could not be started: {error}"),
            )
        })?;
        grace_ends += STARTUP_GRACE;
    }

    let request = EditorRequest {
        id: uuid::Uuid::new_v4().to_string(),
        connection_id: conn.id.clone(),
        database: database.map(str::to_string),
        query: query.to_string(),
        title: args
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|title| !title.is_empty())
            .map(str::to_string),
        run: not_run_reason.is_none(),
        read_only: needs_read_only_run(
            connection_is_read_only(&db_params, &driver.manifest().capabilities)
                || is_connection_readonly(config, &conn.id),
            conn.params.driver == "mysql"
                && conn.params.mcp_skip_read_only_transaction.unwrap_or(false),
        ),
    };
    editor_requests::write_request_in(&base, &request)
        .map_err(|error| failure(audit, "error", format!("Failed to reach the app: {error}")))?;

    match editor_requests::wait_for_outcome_in(
        &base,
        &request.id,
        editor_requests::REQUEST_TTL,
        || Instant::now() < grace_ends || editor_requests::app_is_alive_in(&base),
    )
    .await
    {
        WaitOutcome::Opened => tool_result(
            &OpenedInEditor {
                opened: true,
                run_requested: request.run,
                not_run_reason,
            },
            format,
        ),
        WaitOutcome::Failed(error) => Err(failure(
            audit,
            "error",
            format!("Tabularis could not open the query: {error}"),
        )),
        WaitOutcome::TimedOut => Err(failure(
            audit,
            "timeout",
            "Tabularis did not confirm that it opened the query. Check the app before trying again"
                .to_string(),
        )),
        WaitOutcome::HostUnavailable => Err(failure(
            audit,
            "host_unavailable",
            "Tabularis app closed, or did not start, before opening the query".to_string(),
        )),
    }
}
