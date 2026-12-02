//! Operations on a tab session: runs, commits, rollbacks and idle rollbacks.
//!
//! Each operation takes a ticket when it starts. Its outcome becomes the
//! session's state only if no later operation already reported one, because
//! outcomes can arrive out of order: a parent task may report after the
//! driver released its lock, and a commit can finish after the next run
//! started. A late report from an earlier operation never overwrites what a
//! later one observed, but the statements it ran still count as pending when
//! they belong to the transaction that is still open: each transaction has a
//! generation, which changes when it ends.

use super::{sessions, PendingChange, Session};
use uuid::Uuid;

/// Why a session refuses new operations while an idle rollback holds it.
pub const IDLE_ROLLBACK_IN_PROGRESS: &str =
    "This tab's transaction is being rolled back after a period of inactivity. Run the statement again.";

/// An operation in flight on a tab session. Dropping it without
/// [`finish`] (an aborted request) still ends it, so the session can be
/// swept again, but records no state.
pub struct SessionOperation {
    pub(super) key: String,
    pub(super) owner: Option<Uuid>,
    pub(super) connection_id: String,
    pub(super) tab_id: String,
    ticket: u64,
    /// The transaction generation the operation started in.
    generation: u64,
    /// The operation is an idle rollback, which holds the session.
    idle_rollback: bool,
    finished: bool,
}

impl SessionOperation {
    pub fn key(&self) -> &str {
        &self.key
    }
}

/// What an operation observed.
pub(super) struct Outcome {
    /// Whether the session holds a transaction afterwards; `None` when the
    /// driver could not tell (a failed run and a failed state probe).
    pub in_transaction: Option<bool>,
    /// What the operation did to the pending count.
    pub change: PendingChange,
}

/// The state of a session after an operation ended: what the editor shows.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct SessionState {
    pub in_transaction: bool,
    pub pending_statements: usize,
    pub manual_commit: bool,
}

/// Start an operation on `session`, unless an idle rollback holds it.
pub(super) fn start(key: &str, session: &mut Session) -> Result<SessionOperation, String> {
    if session.idle_rollback {
        return Err(IDLE_ROLLBACK_IN_PROGRESS.to_string());
    }
    Ok(begin(key, session, false))
}

/// Start an idle rollback, which holds the session until it ends.
pub(super) fn start_idle_rollback(key: &str, session: &mut Session) -> SessionOperation {
    session.idle_rollback = true;
    begin(key, session, true)
}

fn begin(key: &str, session: &mut Session, idle_rollback: bool) -> SessionOperation {
    session.active_runs += 1;
    session.issued += 1;
    SessionOperation {
        key: key.to_string(),
        owner: session.owner,
        connection_id: session.connection_id.clone(),
        tab_id: session.tab_id.clone(),
        ticket: session.issued,
        generation: session.generation,
        idle_rollback,
        finished: false,
    }
}

/// End `operation` and record its `outcome`, then `publish` the session's
/// state (the closed state when the session is gone). Publishing happens
/// under the session lock, so the editor receives the states in the order
/// they were recorded.
pub(super) fn finish(
    mut operation: SessionOperation,
    outcome: Outcome,
    publish: impl FnOnce(SessionState),
) {
    operation.finished = true;
    let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
    let Some(session) = sessions.get_mut(&operation.key) else {
        publish(SessionState::default());
        return;
    };
    end(session, &operation);
    if operation.ticket > session.applied {
        record_latest(session, &operation, outcome);
    } else if operation.generation == session.generation && session.in_transaction {
        session.pending_statements = outcome.change.late(session.pending_statements);
    }
    publish(SessionState {
        in_transaction: session.in_transaction,
        pending_statements: session.pending_statements,
        manual_commit: session.manual_commit,
    });
    // Retain tabs that used a transaction until explicit tab/session cleanup.
    if session.active_runs == 0 && !session.saw_transaction {
        sessions.remove(&operation.key);
    }
}

/// Record the outcome of the latest operation as the session's state. A
/// Manual commit session whose state is unknown is taken as still open, so
/// its changes are asked about rather than silently rolled back.
fn record_latest(session: &mut Session, operation: &SessionOperation, outcome: Outcome) {
    let in_transaction = outcome.in_transaction.unwrap_or(session.manual_commit);
    if session.in_transaction && !in_transaction {
        session.generation += 1;
    }
    session.applied = operation.ticket;
    session.pending_statements = outcome
        .change
        .apply(session.pending_statements, in_transaction);
    session.in_transaction = in_transaction;
    session.saw_transaction |= in_transaction;
    session.last_activity = std::time::Instant::now();
}

fn end(session: &mut Session, operation: &SessionOperation) {
    session.active_runs = session.active_runs.saturating_sub(1);
    if operation.idle_rollback {
        session.idle_rollback = false;
    }
}

impl Drop for SessionOperation {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(session) = sessions.get_mut(&self.key) {
            end(session, self);
        }
    }
}
