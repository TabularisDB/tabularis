//! The way from a tool call to a query that may run: its arguments, the
//! checks made on the connection, the user's approval, and the activity entry
//! that records the call. `run_query` and the background queries share it.

use super::approval::{query_approval, QueryApproval};
use super::{
    connection_access, database_arg, find_connection, preflight, resolve_loaded_db_driver,
    result_pages, CallAudit, JsonRpcError,
};
use crate::ai_activity::{self, AiActivityEvent};
use crate::ai_approval::{self, PendingApproval, PollOutcome};
use crate::ai_undo::{self, NoUndo, Recovery, Server, UndoInfo};
use crate::application::write_undo::{self, capture::WriteCall};
use crate::config::{
    self, AppConfig, DEFAULT_AI_AUDIT_ENABLED, DEFAULT_AI_AUDIT_MAX_ENTRIES,
    DEFAULT_MCP_APPROVAL_TIMEOUT_SECONDS, DEFAULT_MCP_PREFLIGHT_EXPLAIN, DEFAULT_MCP_UNDO_CAPTURE,
};
use crate::drivers::driver_trait::{DatabaseDriver, DriverCapabilities};
use crate::heartbeat;
use crate::models::{ConnectionParams, QueryResult};
use crate::paths::get_app_config_dir;
use serde_json::Value;
use std::sync::Arc;

const APPROVAL_POLL_INTERVAL_MS: u64 = 500;

/// What a query tool was asked to run.
pub(super) struct QueryCall<'a> {
    conn_id: &'a str,
    query: &'a str,
    database: Option<&'a str>,
}

impl<'a> QueryCall<'a> {
    pub(super) fn from_arguments(
        args: &'a serde_json::Map<String, Value>,
    ) -> Result<Self, JsonRpcError> {
        let required = |name: &str| {
            args.get(name)
                .and_then(|v| v.as_str())
                .ok_or_else(|| JsonRpcError {
                    code: -32602,
                    message: format!("Missing {name}"),
                    data: None,
                })
        };
        Ok(Self {
            conn_id: required("connection_id")?,
            query: required("query")?,
            database: database_arg(args),
        })
    }
}

/// A query that passed the checks made before anyone is asked to approve it.
pub(super) struct PreparedQuery {
    /// The connection id or name the caller used.
    requested_id: String,
    database: Option<String>,
    pub(super) conn: crate::models::SavedConnection,
    pub(super) db_params: ConnectionParams,
    pub(super) driver: Arc<dyn DatabaseDriver>,
    capabilities: DriverCapabilities,
    /// The settings the query runs on, to check access again later.
    pub(super) source: result_pages::Source,
    /// What will run, and what it was classified as. An edit made during
    /// approval replaces both, so the two never describe different texts.
    pub(super) text: String,
    kind: &'static str,
    pub(super) approval: QueryApproval,
    /// Set when the tool runs reads only: the message that refuses a write.
    reads_only: Option<&'static str>,
    /// Tracks whether a freshly loaded on-disk config adds read-only restrictions
    /// after a blocking approval wait. Never weakens the starting config.
    pub(super) reloaded_readonly: bool,
    /// The user switched saving rows off while the approval was waiting.
    undo_turned_off: bool,
}

impl PreparedQuery {
    fn ensure_read(&self) -> Result<(), JsonRpcError> {
        match self.reads_only {
            Some(message) if self.kind != "select" => Err(JsonRpcError {
                code: -32602,
                message: message.to_string(),
                data: None,
            }),
            _ => Ok(()),
        }
    }

    /// Enforce the connection policy against the final text, including approval edits.
    pub(super) fn ensure_allowed(&self, audit: &mut CallAudit) -> Result<(), JsonRpcError> {
        crate::application::read_only::validate_kind(
            &self.db_params,
            &self.capabilities,
            self.kind,
        )
        .map_err(|message| {
            audit.status = "blocked_readonly".to_string();
            JsonRpcError {
                code: -32000,
                message,
                data: None,
            }
        })?;
        self.ensure_read()
    }

    /// Whether this is a write the activity log records, where it can be undone.
    pub(super) fn is_logged_write(&self, config: &AppConfig) -> bool {
        self.kind != "select" && config.ai_audit_enabled.unwrap_or(DEFAULT_AI_AUDIT_ENABLED)
    }

    /// Runs an approved write, and keeps what undoes it with the call's audit
    /// data.
    pub(super) async fn run_write(
        &self,
        max_rows: u32,
        config: &AppConfig,
        audit: &mut CallAudit,
    ) -> Result<QueryResult, String> {
        let written = write_undo::capture::execute(WriteCall {
            driver: self.driver.as_ref(),
            params: &self.db_params,
            sql: &self.text,
            kind: self.kind,
            limit: Some(max_rows),
            capture: config.mcp_undo_capture.unwrap_or(DEFAULT_MCP_UNDO_CAPTURE)
                && !self.undo_turned_off,
        })
        .await?;
        audit.undo = Some(written.undo.map(|captured| {
            Box::new(Recovery::new(
                self.conn.id.clone(),
                Server::of(&self.conn.params, &self.db_params),
                *captured,
            ))
        }));
        Ok(written.result)
    }

    /// Whether the database itself has to refuse writes for this query.
    pub(super) fn runs_read_only(&self, config: &AppConfig) -> bool {
        let skip_read_only_transaction = self.conn.params.driver == "mysql"
            && self
                .conn
                .params
                .mcp_skip_read_only_transaction
                .unwrap_or(false)
            && self.kind == "select";
        crate::application::read_only::connection_is_read_only(&self.db_params, &self.capabilities)
            || config::is_connection_readonly(config, &self.conn.id)
            || self.reloaded_readonly
            || (self.approval == QueryApproval::ProtectedRead && !skip_read_only_transaction)
    }
}

/// Resolves the connection, classifies the query and enforces the read-only
/// policies. Nothing has run and nobody was asked yet when this returns.
pub(super) async fn prepare_query(
    call: QueryCall<'_>,
    reads_only: Option<&'static str>,
    config: &AppConfig,
    audit: &mut CallAudit,
) -> Result<PreparedQuery, JsonRpcError> {
    let QueryCall {
        conn_id,
        query,
        database,
    } = call;
    audit.connection_id = Some(conn_id.to_string());
    audit.query = Some(query.to_string());
    // Dialect-agnostic first, so the audit entry has a kind even when the
    // connection cannot be resolved; refined below once the driver is known.
    audit.query_kind = Some(ai_activity::classify_query_kind(query).to_string());

    audit.database = database.map(str::to_string);
    let conn = find_connection(conn_id)?;
    // Copied before resolving, which adds secrets to the saved settings, and
    // from the same load, so the pages are tied to the connection the query
    // runs on. An edit made from here on is noticed on the next fetch.
    let source = result_pages::Source::new(&conn, database, config);
    let (conn, db_params, driver) =
        resolve_loaded_db_driver(conn, conn_id, database, config).await?;
    audit.connection_name = Some(conn.name.clone());
    let capabilities = driver.manifest().capabilities.clone();

    // Classified after the database override so a driver that classifies its
    // own language sees the same connection the query will run against. SQL
    // drivers are read here as before; see `application::read_only` for the
    // rest. The same verdict feeds the saved connection's read-only policy
    // below, the MCP read-only mode and the approval gate.
    let kind =
        crate::application::read_only::classify_query(driver.as_ref(), &db_params, query).await;
    audit.query_kind = Some(kind.to_string());

    // Read-only enforcement (fail-closed: unknown counts as write).
    // A temporary write grant belongs to one UI window. This tool never enters
    // that scope, so MCP and in-app AI tool calls stay on the saved policy.
    crate::application::read_only::validate_kind(&db_params, &capabilities, kind).map_err(
        |message| {
            audit.status = "blocked_readonly".to_string();
            audit.error = Some(message.clone());
            JsonRpcError {
                code: -32000,
                message,
                data: None,
            }
        },
    )?;
    if config::is_connection_readonly(config, &conn.id) && kind != "select" {
        audit.status = "blocked_readonly".to_string();
        let msg = "Query blocked by Tabularis read-only mode. Enable writes for this connection in Settings → MCP → Read-only mode.".to_string();
        audit.error = Some(msg.clone());
        return Err(JsonRpcError {
            code: -32000,
            message: msg,
            data: None,
        });
    }

    let approval = query_approval(
        config.mcp_approval_mode.as_deref(),
        conn.params.mcp_approval_mode.flatten(),
        kind,
    );
    let query = PreparedQuery {
        requested_id: conn_id.to_string(),
        database: database.map(str::to_string),
        conn,
        db_params,
        driver,
        capabilities,
        source,
        text: query.to_string(),
        kind,
        approval,
        reads_only,
        reloaded_readonly: false,
        undo_turned_off: false,
    };
    query.ensure_read()?;
    Ok(query)
}

/// Waits for the user's decision when the approval mode asks for one, and
/// applies an edit they made to the query.
pub(super) async fn approve_query(
    prepared: &mut PreparedQuery,
    config: &AppConfig,
    session_id: &str,
    audit: &mut CallAudit,
) -> Result<(), JsonRpcError> {
    if prepared.approval == QueryApproval::Required {
        // Fail fast if the GUI is not running — otherwise we'd queue a
        // pending approval that nobody can approve and wait the full
        // `mcp_approval_timeout_seconds` (default 120s) for nothing.
        if !heartbeat::is_alive() {
            audit.status = "host_unavailable".to_string();
            let msg = "Tabularis app is not running — open it to approve writes".to_string();
            audit.error = Some(msg.clone());
            return Err(JsonRpcError {
                code: -32000,
                message: msg,
                data: None,
            });
        }

        let timeout_secs = config
            .mcp_approval_timeout_seconds
            .unwrap_or(DEFAULT_MCP_APPROVAL_TIMEOUT_SECONDS) as u64;
        let want_explain = config
            .mcp_preflight_explain
            .unwrap_or(DEFAULT_MCP_PREFLIGHT_EXPLAIN);

        // Pre-flight EXPLAIN — best effort, never blocks. It runs before the
        // user decides, so only a single explainable statement may reach the
        // driver: anything else could execute through the EXPLAIN prefix.
        let (explain_plan, explain_error) = if want_explain {
            match preflight::preflight_skip_reason(
                prepared.kind,
                &prepared.text,
                &prepared.capabilities,
            ) {
                Some(reason) => (None, Some(reason)),
                None => {
                    let outcome = preflight::preflight_explain(
                        prepared.driver.as_ref(),
                        &prepared.db_params,
                        &prepared.text,
                        None,
                    )
                    .await;
                    (outcome.plan, outcome.error)
                }
            }
        } else {
            (None, None)
        };

        let approval_id = ai_approval::new_approval_id();
        audit.approval_id = Some(approval_id.clone());
        // A background query can be cancelled while it waits here.
        let _withdraw = ai_approval::WithdrawOnDrop::new(&approval_id);

        let pending = PendingApproval {
            id: approval_id.clone(),
            created_at: ai_activity::now_iso8601(),
            session_id: session_id.to_string(),
            connection_id: prepared.conn.id.clone(),
            connection_name: prepared.conn.name.clone(),
            database: prepared.database.clone(),
            query: prepared.text.clone(),
            query_kind: prepared.kind.to_string(),
            client_hint: ai_activity::get_client_hint(),
            explain_plan,
            explain_error,
        };

        if let Err(e) = ai_approval::write_pending(&pending) {
            audit.status = "error".to_string();
            let msg = format!("Failed to enqueue approval request: {}", e);
            audit.error = Some(msg.clone());
            return Err(JsonRpcError {
                code: -32000,
                message: msg,
                data: None,
            });
        }

        match ai_approval::poll_decision_with_liveness(
            &approval_id,
            timeout_secs,
            APPROVAL_POLL_INTERVAL_MS,
            heartbeat::is_alive,
        )
        .await
        {
            Ok(PollOutcome::Decided(decision)) => {
                audit.preview_sql = decision.preview_sql;
                audit.preview_stale = decision.preview_stale;
                if decision.decision == "approve" {
                    // Re-verify policy from disk in case the connection was disabled
                    // or flipped read-only while the approval prompt was waiting.
                    // Keep the original `config` as well so re-checking can only
                    // add restrictions and cannot drop in-memory settings.
                    let reloaded_config =
                        config::load_trusted_config_from_disk().map_err(|message| {
                            audit.status = "error".to_string();
                            audit.error = Some(message.clone());
                            JsonRpcError {
                                code: -32000,
                                message,
                                data: None,
                            }
                        })?;
                    connection_access::ensure_connection_enabled(
                        &prepared.conn,
                        &reloaded_config,
                        &prepared.requested_id,
                    )
                    .map_err(|err| {
                        audit.status = "error".to_string();
                        audit.error = Some(err.message.clone());
                        err
                    })?;
                    prepared.undo_turned_off = !reloaded_config
                        .mcp_undo_capture
                        .unwrap_or(DEFAULT_MCP_UNDO_CAPTURE);
                    prepared.reloaded_readonly =
                        config::is_connection_readonly(&reloaded_config, &prepared.conn.id);
                    let is_readonly_after_approval =
                        config::is_connection_readonly(config, &prepared.conn.id)
                            || prepared.reloaded_readonly;

                    if let Some(edited) = decision
                        .edited_query
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        // Re-classify and re-enforce read-only on the edited
                        // query. Without this, an approver can flip a benign
                        // SELECT into a DELETE/DROP (or a multi-statement
                        // payload) and slip past the gate that runs against
                        // the *original* query above.
                        prepared.text = edited.to_string();
                        let new_kind = crate::application::read_only::classify_query(
                            prepared.driver.as_ref(),
                            &prepared.db_params,
                            &prepared.text,
                        )
                        .await;
                        prepared.kind = new_kind;
                        audit.query = Some(prepared.text.clone());
                        audit.query_kind = Some(new_kind.to_string());

                        if is_readonly_after_approval && new_kind != "select" {
                            audit.status = "blocked_readonly".to_string();
                            let msg = "Edited query blocked by Tabularis read-only mode. Enable writes for this connection in Settings → MCP → Read-only mode.".to_string();
                            audit.error = Some(msg.clone());
                            return Err(JsonRpcError {
                                code: -32000,
                                message: msg,
                                data: None,
                            });
                        }
                    } else if is_readonly_after_approval && prepared.kind != "select" {
                        audit.status = "blocked_readonly".to_string();
                        let msg = "Query blocked by Tabularis read-only mode. Enable writes for this connection in Settings → MCP → Read-only mode.".to_string();
                        audit.error = Some(msg.clone());
                        return Err(JsonRpcError {
                            code: -32000,
                            message: msg,
                            data: None,
                        });
                    }
                } else {
                    let reason = decision
                        .reason
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|r| format!(": {}", r))
                        .unwrap_or_default();
                    audit.status = "denied".to_string();
                    let msg = format!("Query denied by user{}", reason);
                    audit.error = Some(msg.clone());
                    return Err(JsonRpcError {
                        code: -32000,
                        message: msg,
                        data: None,
                    });
                }
            }
            Ok(PollOutcome::TimedOut) => {
                audit.status = "timeout".to_string();
                let msg = format!(
                    "Approval timed out after {}s — open Tabularis to approve writes",
                    timeout_secs
                );
                audit.error = Some(msg.clone());
                return Err(JsonRpcError {
                    code: -32000,
                    message: msg,
                    data: None,
                });
            }
            Ok(PollOutcome::HostUnavailable) => {
                audit.status = "host_unavailable".to_string();
                let msg =
                    "Tabularis app closed during approval — open it to approve writes".to_string();
                audit.error = Some(msg.clone());
                return Err(JsonRpcError {
                    code: -32000,
                    message: msg,
                    data: None,
                });
            }
            Err(e) => {
                audit.status = "error".to_string();
                audit.error = Some(e.clone());
                return Err(JsonRpcError {
                    code: -32000,
                    message: e,
                    data: None,
                });
            }
        }
    }
    Ok(())
}

/// Where a tool call is recorded: the settings and the session it started in.
pub(super) struct ActivityLog {
    enabled: bool,
    max_entries: usize,
    pub(super) session_id: String,
    client_hint: Option<String>,
    start: std::time::Instant,
}

impl ActivityLog {
    /// The call is timed from here.
    pub(super) fn new(config: &AppConfig, session_id: &str) -> Self {
        Self {
            enabled: config.ai_audit_enabled.unwrap_or(DEFAULT_AI_AUDIT_ENABLED),
            max_entries: config
                .ai_audit_max_entries
                .unwrap_or(DEFAULT_AI_AUDIT_MAX_ENTRIES) as usize,
            session_id: session_id.to_string(),
            client_hint: ai_activity::get_client_hint(),
            start: std::time::Instant::now(),
        }
    }

    pub(super) fn write(&self, audit: &CallAudit) {
        if !self.enabled || audit.unlogged {
            return;
        }
        let id = ai_activity::new_uuid();
        // The rows are saved before the entry that offers to undo the write.
        let undo = audit.undo.as_ref().map(|undo| {
            let saved = undo.as_ref().map_err(|reason| *reason).and_then(|rows| {
                ai_undo::save_in(&get_app_config_dir(), &id, rows).map_err(|e| {
                    eprintln!("[MCP] Failed to save undo data: {}", e);
                    NoUndo::CaptureFailed
                })
            });
            match saved {
                Ok(()) => UndoInfo::available(),
                Err(reason) => UndoInfo::unavailable(reason),
            }
        });
        let event = AiActivityEvent {
            id,
            session_id: self.session_id.clone(),
            timestamp: ai_activity::now_iso8601(),
            tool: audit.tool.clone(),
            connection_id: audit.connection_id.clone(),
            connection_name: audit.connection_name.clone(),
            database: audit.database.clone(),
            query: audit.query.clone(),
            query_kind: audit.query_kind.clone(),
            duration_ms: self.start.elapsed().as_millis() as u64,
            status: audit.status.clone(),
            rows: audit.rows,
            error: audit.error.clone(),
            client_hint: self.client_hint.clone(),
            approval_id: audit.approval_id.clone(),
            preview_sql: audit.preview_sql.clone(),
            preview_stale: audit.preview_stale,
            undo,
            undo_of: None,
        };
        if let Err(e) = ai_activity::append_and_rotate(&event, self.max_entries) {
            eprintln!("[MCP] Failed to write audit log: {}", e);
            ai_undo::remove_in(&get_app_config_dir(), &event.id);
        }
    }
}
