//! The `explain_query` tool: the estimated plan of one read, without running it.

use super::approval::{query_approval, QueryApproval};
use super::*;
use crate::ai_approval;
use crate::application::{explain_summary, read_only};
use crate::drivers::common::check_explainable_statement;

const ONE_READ_ONLY: &str = "explain_query accepts exactly one read statement, such as a SELECT, without EXPLAIN or ANALYZE in front of it. Nothing was sent to the database.";
const ESTIMATES_ONLY: &str = "explain_query only returns estimates and never runs the query. Remove 'analyze' and try again.";
const UNSUPPORTED: &str = "This connection's driver does not support EXPLAIN.";
/// Visual Explain refuses these connections too (`explain_query_plan`).
const READ_ONLY_CONNECTION: &str = "explain_query is not available on a read-only connection, like Visual Explain. Use run_query with the database's own EXPLAIN statement.";
const STARTUP_SCRIPT: &str = "explain_query would skip this connection's startup script, so the plan could differ from what its queries can read. Use run_query with the database's own EXPLAIN statement.";
const CONNECTION_CHANGED: &str = "The settings of this connection changed while the request was waiting for approval. Ask for the plan again.";

pub(super) async fn tool_explain_query(
    args: &serde_json::Map<String, Value>,
    config: &AppConfig,
    session_id: &str,
    audit: &mut CallAudit,
    format: ToolOutputFormat,
) -> Result<Value, JsonRpcError> {
    let required = |name: &str| {
        args.get(name)
            .and_then(|v| v.as_str())
            .ok_or_else(|| invalid(&format!("Missing {name}")))
    };
    let conn_id = required("connection_id")?;
    let mut query = trimmed(required("query")?);
    audit.connection_id = Some(conn_id.to_string());
    audit.query = Some(query.clone());
    audit.query_kind = Some(ai_activity::classify_query_kind(&query).to_string());
    // Unknown arguments are otherwise ignored, and an estimate must not be
    // taken for a measurement.
    if args
        .get("analyze")
        .is_some_and(|v| !matches!(v, Value::Null | Value::Bool(false)))
    {
        return Err(invalid(ESTIMATES_ONLY));
    }

    let database = database_arg(args);
    audit.database = database.map(str::to_string);
    let conn = find_connection(conn_id)?;
    // Copied before resolving, which adds secrets to the saved settings.
    let saved_params = conn.params.clone();
    let (conn, mut params, driver) =
        resolve_loaded_db_driver(conn, conn_id, database, config).await?;
    audit.connection_name = Some(conn.name.clone());

    let capabilities = driver.manifest().capabilities.clone();
    if !capabilities.explain {
        return Err(failed(UNSUPPORTED.to_string()));
    }
    if params.read_only {
        return Err(failed(READ_ONLY_CONNECTION.to_string()));
    }
    let schema = args.get("schema").and_then(|v| v.as_str());
    // MySQL reads this argument as a database, which would step around the
    // databases selected for the connection.
    if schema.is_some() && !capabilities.schemas {
        return Err(invalid(
            "The 'schema' parameter is not supported for this connection",
        ));
    }
    // Planning can call stored functions, and on MySQL those can write. A session
    // that refuses writes stops that. As in `run_query`, a connection can opt out,
    // but not of the MCP read-only mode.
    params.read_only = capabilities.read_only_queries
        && (conn.params.mcp_skip_read_only_transaction != Some(true)
            || config::is_connection_readonly(config, &conn.id));
    ensure_startup_script_runs(&params)?;
    ensure_one_read(driver.as_ref(), &params, &query, audit).await?;

    let approval = query_approval(
        config.mcp_approval_mode.as_deref(),
        conn.params.mcp_approval_mode.flatten(),
        "select",
    );
    if approval == QueryApproval::Required {
        approval::ensure_host_available(audit)?;
        // No plan in the request: fetching it is what the user decides about.
        let pending = ai_approval::PendingApproval {
            schema: schema.map(str::to_string),
            ..approval::pending_request(&conn, database, &query, "select", session_id, (None, None))
        };
        let decision = approval::wait_for_approval(&pending, config, audit).await?;
        if let Some(edited) = decision
            .edited_query
            .as_deref()
            .map(trimmed)
            .filter(|edited| !edited.is_empty())
        {
            query = edited;
            audit.query = Some(query.clone());
            ensure_one_read(driver.as_ref(), &params, &query, audit).await?;
        }
        // The rules, or MCP access itself, may have changed while the prompt was
        // waiting. Checked last, because classifying an edited query can wait for
        // a plugin.
        let reloaded_config = connection_access::load_enabled_config()?;
        connection_access::ensure_connection_enabled(&conn, &reloaded_config, conn_id)?;
        // By id only: another connection may have this id as its name.
        let saved = load_saved_connections()?
            .into_iter()
            .find(|saved| saved.id == conn.id)
            .ok_or_else(|| connection_not_found_error(conn_id))?;
        if saved.params.read_only {
            return Err(failed(READ_ONLY_CONNECTION.to_string()));
        }
        // The user approved a plan from the connection as it was. Another
        // database, server or login needs a new request.
        if saved.params != saved_params {
            return Err(failed(CONNECTION_CHANGED.to_string()));
        }
        params.read_only |= capabilities.read_only_queries
            && config::is_connection_readonly(&reloaded_config, &conn.id);
        ensure_startup_script_runs(&params)?;
    }

    let output = driver
        .explain_query(&params, &query, false, schema)
        .await
        .map_err(|error| failed(format!("EXPLAIN failed: {error}")))?;
    tool_result(&explain_summary::summarize(&output), format)
}

fn trimmed(query: &str) -> String {
    query.trim().trim_end_matches(';').to_string()
}

fn invalid(message: &str) -> JsonRpcError {
    JsonRpcError {
        code: -32602,
        message: message.to_string(),
        data: None,
    }
}

fn failed(message: String) -> JsonRpcError {
    JsonRpcError {
        code: -32000,
        message,
        data: None,
    }
}

/// A read-only session skips the startup script, which can take rights away
/// (`SET ROLE`) or add tables (`ATTACH`). `run_query` keeps it.
fn ensure_startup_script_runs(params: &ConnectionParams) -> Result<(), JsonRpcError> {
    let script = params.startup_script.as_deref().unwrap_or_default();
    if params.read_only && !script.trim().is_empty() {
        return Err(failed(STARTUP_SCRIPT.to_string()));
    }
    Ok(())
}

/// Narrower than the approval preview, which also plans writes. As there, the
/// verdict of a driver that classifies its own language is the authority.
async fn ensure_one_read(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    query: &str,
    audit: &mut CallAudit,
) -> Result<(), JsonRpcError> {
    let kind = read_only::classify_query(driver, params, query).await;
    audit.query_kind = Some(kind.to_string());
    let capabilities = &driver.manifest().capabilities;
    let explainable = capabilities.query_classification
        || check_explainable_statement(query, capabilities).is_ok();
    if kind == "select" && explainable {
        return Ok(());
    }
    Err(invalid(ONE_READ_ONLY))
}

#[cfg(test)]
mod tests;
