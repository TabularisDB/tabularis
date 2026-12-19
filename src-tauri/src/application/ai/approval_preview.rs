//! Row count and preview of a write that waits for approval (issue #1844).
//!
//! The connection, the database and the statement come from the pending
//! request; the caller sends only the approval ID and the reviewer's edit.
//! The last preview that completed is remembered until the request is
//! decided, so the decision can tell the audit log what the reviewer saw.

use uuid::Uuid;

use crate::ai_approval::PendingApproval;
use crate::application::dml_preview::{self, DmlPreview, DmlPreviewRequest};
use crate::runtime::{state::ApplicationState, RuntimeContext};

/// Rows shown in the approval dialog.
const SAMPLE_ROWS: u32 = 10;

/// What the reviewer last saw for a pending request.
pub struct CompletedPreview {
    session_id: Option<Uuid>,
    source_sql: String,
    preview_sql: String,
}

/// The preview fields of a decision.
pub(super) struct PreviewRecord {
    pub preview_sql: String,
    /// The preview was for a different text than the one decided.
    pub stale: bool,
}

pub(super) async fn preview(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    web_session_id: Option<Uuid>,
    approval_id: &str,
    edited_query: Option<String>,
) -> Result<DmlPreview, String> {
    let pending = super::owned_pending(runtime, state, web_session_id, approval_id).await?;
    let (driver, params, _admitted) = crate::application::queries::driver_and_params(
        runtime,
        web_session_id,
        &pending.connection_id,
        pending.database.clone(),
    )
    .await?;
    let preview = dml_preview::preview_before_approval(
        driver.as_ref(),
        &params,
        DmlPreviewRequest {
            connection_id: pending.connection_id,
            sql: edited_query.unwrap_or(pending.query),
            // `run_query` has no schema either: both resolve names through
            // the connection's default.
            schema: None,
            database: pending.database,
            limit: Some(SAMPLE_ROWS),
        },
    )
    .await?;
    remember(
        runtime,
        state,
        approval_id,
        CompletedPreview {
            session_id: web_session_id,
            source_sql: preview.source_sql.clone(),
            preview_sql: preview.preview_sql.clone(),
        },
    );
    Ok(preview)
}

/// Keeps `completed` while its request waits. A preview that finishes after
/// the decision has nothing to attach to, and requests that timed out leave
/// here too, so the map holds at most one entry per waiting request.
fn remember(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    approval_id: &str,
    completed: CompletedPreview,
) {
    let config_dir = runtime.paths.config_dir();
    let mut previews = state
        .approval_previews
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    previews.insert(approval_id.to_string(), completed);
    previews.retain(|id, _| crate::ai_approval::is_undecided_in(config_dir, id));
}

/// The last preview `web_session_id` completed for `pending`, compared with
/// the text that is being decided. A preview of another session is not one
/// this reviewer saw.
pub(super) fn record_for_decision(
    state: &ApplicationState,
    web_session_id: Option<Uuid>,
    pending: &PendingApproval,
    decided_query: &str,
) -> Option<PreviewRecord> {
    let previews = state
        .approval_previews
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let completed = previews
        .get(&pending.id)
        .filter(|completed| completed.session_id == web_session_id)?;
    Some(PreviewRecord {
        preview_sql: completed.preview_sql.clone(),
        stale: completed.source_sql.trim() != decided_query.trim(),
    })
}

pub(super) fn forget(state: &ApplicationState, approval_id: &str) {
    state
        .approval_previews
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .remove(approval_id);
}

#[cfg(test)]
mod tests;
