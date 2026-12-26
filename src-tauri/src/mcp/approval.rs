//! MCP approval policy for a classified query. Read-only connection checks
//! are independent of this decision.

use super::protocol::JsonRpcError;
use super::CallAudit;
use crate::ai_activity;
use crate::ai_approval::{self, ApprovalDecision, PendingApproval, PollOutcome};
use crate::config::{AppConfig, DEFAULT_MCP_APPROVAL_MODE, DEFAULT_MCP_APPROVAL_TIMEOUT_SECONDS};
use crate::heartbeat;
use crate::models::{McpApprovalMode, SavedConnection};
use serde_json::Value;

const APPROVAL_POLL_INTERVAL_MS: u64 = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum QueryApproval {
    Required,
    ProtectedRead,
    Disabled,
}

pub(crate) fn query_approval(
    global: Option<&str>,
    connection: Option<McpApprovalMode>,
    kind: &str,
) -> QueryApproval {
    let mode = connection.unwrap_or_else(|| match global.unwrap_or(DEFAULT_MCP_APPROVAL_MODE) {
        "all" => McpApprovalMode::All,
        "off" => McpApprovalMode::Off,
        _ => McpApprovalMode::WritesOnly,
    });
    match mode {
        McpApprovalMode::Off => QueryApproval::Disabled,
        McpApprovalMode::WritesOnly if kind == "select" => QueryApproval::ProtectedRead,
        McpApprovalMode::All | McpApprovalMode::WritesOnly => QueryApproval::Required,
    }
}

/// Ends the call with `message`, recording `status` for the activity log.
fn stopped(audit: &mut CallAudit, status: &str, message: String) -> JsonRpcError {
    audit.status = status.to_string();
    audit.error = Some(message.clone());
    JsonRpcError {
        code: -32000,
        message,
        data: None,
    }
}

/// Fail fast if the GUI is not running — otherwise we'd queue a pending
/// approval that nobody can approve and wait the full
/// `mcp_approval_timeout_seconds` (default 120s) for nothing.
pub(super) fn ensure_host_available(audit: &mut CallAudit) -> Result<(), JsonRpcError> {
    if heartbeat::is_alive() {
        return Ok(());
    }
    let message = "Tabularis app is not running — open it to approve writes".to_string();
    Err(stopped(audit, "host_unavailable", message))
}

/// `explain` is the pre-flight plan, or why there is none.
pub(super) fn pending_request(
    conn: &SavedConnection,
    database: Option<&str>,
    query: &str,
    kind: &str,
    session_id: &str,
    (explain_plan, explain_error): (Option<Value>, Option<String>),
) -> PendingApproval {
    PendingApproval {
        id: ai_approval::new_approval_id(),
        created_at: ai_activity::now_iso8601(),
        session_id: session_id.to_string(),
        connection_id: conn.id.clone(),
        connection_name: conn.name.clone(),
        database: database.map(str::to_string),
        schema: None,
        query: query.to_string(),
        query_kind: kind.to_string(),
        client_hint: ai_activity::get_client_hint(),
        explain_plan,
        explain_error,
    }
}

/// Asks the user and returns their approval. Anything else ends the call.
/// Callers must check the access rules again afterwards, and any edited query:
/// both may have changed while the prompt was waiting.
pub(super) async fn wait_for_approval(
    pending: &PendingApproval,
    config: &AppConfig,
    audit: &mut CallAudit,
) -> Result<ApprovalDecision, JsonRpcError> {
    let timeout_secs = config
        .mcp_approval_timeout_seconds
        .unwrap_or(DEFAULT_MCP_APPROVAL_TIMEOUT_SECONDS) as u64;
    audit.approval_id = Some(pending.id.clone());
    // A background query can be cancelled while it waits here.
    let _withdraw = ai_approval::WithdrawOnDrop::new(&pending.id);
    if let Err(e) = ai_approval::write_pending(pending) {
        let message = format!("Failed to enqueue approval request: {}", e);
        return Err(stopped(audit, "error", message));
    }

    match ai_approval::poll_decision_with_liveness(
        &pending.id,
        timeout_secs,
        APPROVAL_POLL_INTERVAL_MS,
        heartbeat::is_alive,
    )
    .await
    {
        Ok(PollOutcome::Decided(decision)) => {
            audit.preview_sql = decision.preview_sql.clone();
            audit.preview_stale = decision.preview_stale;
            if decision.decision == "approve" {
                return Ok(decision);
            }
            let reason = decision
                .reason
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|r| format!(": {}", r))
                .unwrap_or_default();
            let message = format!("Query denied by user{}", reason);
            Err(stopped(audit, "denied", message))
        }
        Ok(PollOutcome::TimedOut) => {
            let message = format!(
                "Approval timed out after {}s — open Tabularis to approve writes",
                timeout_secs
            );
            Err(stopped(audit, "timeout", message))
        }
        Ok(PollOutcome::HostUnavailable) => {
            let message =
                "Tabularis app closed during approval — open it to approve writes".to_string();
            Err(stopped(audit, "host_unavailable", message))
        }
        Err(e) => Err(stopped(audit, "error", e)),
    }
}

#[cfg(test)]
mod tests;
