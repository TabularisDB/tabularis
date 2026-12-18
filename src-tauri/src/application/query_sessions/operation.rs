//! Operations on a tab session: runs, reads, commits, rollbacks and idle
//! rollbacks.
//!
//! Each operation takes a ticket when it starts. Its outcome becomes the
//! session's state only if no later operation already reported one, because
//! outcomes can arrive out of order: a parent task may report after the
//! driver released its lock, and a commit can finish after the next run
//! started. A late report from an earlier operation never overwrites what a
//! later one observed, but the statements it ran still count as pending when
//! they belong to the transaction that is still open: each transaction has a
//! generation, which changes when it ends.
//!
//! An operation belongs to one session instance. A session released and
//! created again under the same key is a new instance, which the operations
//! of the old one never touch.

use super::super::schema_changes::Run as SchemaRun;
use super::{sessions, PendingChange, Session};
use uuid::Uuid;

/// Why a session refuses new operations while an idle rollback holds it.
pub const IDLE_ROLLBACK_IN_PROGRESS: &str =
    "This tab's transaction is being rolled back after a period of inactivity. Run the statement again.";

/// Why a session refuses new operations while a Commit or a Rollback runs.
pub const TRANSACTION_ENDING: &str =
    "This tab's transaction is being committed or rolled back. Run the statement again.";

/// Why a session refuses new operations once its tab is gone.
pub const SESSION_CLOSING: &str =
    "This tab's previous session is still closing. Run the statement again in a moment.";

/// What an operation does to the session, which decides what ending it
/// without an outcome means.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum OperationKind {
    /// A run. One in Manual commit that is dropped without a report (an
    /// aborted request) may have opened a transaction the host never heard
    /// of, so the session is then taken as open, with something pending.
    Run { manual_commit: bool },
    /// A read inside the session (a count): it keeps the session busy and
    /// active, and never changes its state.
    Read,
    /// A Commit or a Rollback.
    End,
    /// An idle rollback, which holds the session until it ends.
    IdleRollback,
    /// A check of the transaction state for a write grant. It is not active
    /// work: it neither holds the session, delays its release, nor counts as
    /// activity, so Commit and Lock do not wait for it.
    Probe,
}

/// An operation in flight on a tab session. Dropping it without
/// [`finish`] (an aborted request) still ends it, so the session can be
/// swept again.
pub struct SessionOperation {
    pub(super) key: String,
    pub(super) owner: Option<Uuid>,
    pub(super) connection_id: String,
    pub(super) tab_id: String,
    instance: u64,
    ticket: u64,
    /// The transaction generation the operation started in.
    generation: u64,
    kind: OperationKind,
    finished: bool,
    /// Its statements may have reached the driver (see [`Self::mark_sent`]).
    sent: bool,
}

impl SessionOperation {
    pub fn key(&self) -> &str {
        &self.key
    }

    /// Call before the run's statements can reach the driver. A Manual
    /// commit run dropped before then sent nothing, so it leaves no pending
    /// statement behind.
    pub fn mark_sent(&mut self) {
        self.sent = true;
    }

    /// Whether the session runs this operation in Manual commit: a run that
    /// joins an open or starting Manual commit transaction does, flag or not.
    pub fn manual_commit(&self) -> bool {
        self.kind
            == OperationKind::Run {
                manual_commit: true,
            }
    }
}

/// What an operation observed.
pub(super) struct Outcome {
    /// Whether the session holds a transaction afterwards; `None` when the
    /// driver could not tell (a failed run and a failed state probe).
    pub in_transaction: Option<bool>,
    /// What the operation did to the pending count.
    pub change: PendingChange,
    /// The operation counts as activity for the idle timeout. An idle
    /// rollback that could not confirm the end does not, so the next sweep
    /// retries it.
    pub activity: bool,
    /// The schema changes the operation made, or the transaction boundary it
    /// crossed (see `schema_changes::settle_run`).
    pub schema: SchemaRun,
}

/// The state of a session after an operation ended: what the editor shows.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct SessionState {
    pub in_transaction: bool,
    pub pending_statements: usize,
    pub manual_commit: bool,
}

/// Start an operation on `session`, unless an idle rollback holds it. An
/// idle rollback starts through [`start_idle_rollback`].
pub(super) fn start(
    key: &str,
    session: &mut Session,
    kind: OperationKind,
) -> Result<SessionOperation, String> {
    if session.release_when_idle {
        return Err(SESSION_CLOSING.to_string());
    }
    if session.idle_rollback {
        return Err(IDLE_ROLLBACK_IN_PROGRESS.to_string());
    }
    if session.ending {
        // A statement that reached the driver before the COMMIT would be
        // committed although it started after the user pressed Commit.
        return Err(TRANSACTION_ENDING.to_string());
    }
    let manual_run = kind
        == OperationKind::Run {
            manual_commit: true,
        };
    if manual_run && session.runs > 0 {
        // Two runs of one tab could reach the driver in either order: the
        // state recorded would follow the wrong one, and an auto-commit
        // statement could land in the Manual commit transaction.
        return Err(super::STATEMENT_RUNNING.to_string());
    }
    Ok(begin(key, session, kind))
}

/// Start a run that overlaps another without the checks of [`start`]: the
/// order of reports is what the tests look at, not how runs got there.
#[cfg(test)]
pub(super) fn start_overlapping(
    key: &str,
    session: &mut Session,
    manual_commit: bool,
) -> SessionOperation {
    begin(key, session, OperationKind::Run { manual_commit })
}

/// Start an idle rollback, which holds the session until it ends.
pub(super) fn start_idle_rollback(key: &str, session: &mut Session) -> SessionOperation {
    session.idle_rollback = true;
    begin(key, session, OperationKind::IdleRollback)
}

fn begin(key: &str, session: &mut Session, kind: OperationKind) -> SessionOperation {
    if kind != OperationKind::Probe {
        session.active_runs += 1;
    }
    session.issued += 1;
    match kind {
        OperationKind::Run { manual_commit } => {
            session.runs += 1;
            if manual_commit {
                session.manual_runs += 1;
            }
        }
        OperationKind::End => session.ending = true,
        _ => {}
    }
    SessionOperation {
        key: key.to_string(),
        owner: session.owner,
        connection_id: session.connection_id.clone(),
        tab_id: session.tab_id.clone(),
        instance: session.instance,
        ticket: session.issued,
        generation: session.generation,
        kind,
        finished: false,
        sent: false,
    }
}

/// End `operation` and record its `outcome`, then `publish` the session's
/// state. Publishing happens under the session lock, so the editor receives
/// the states in the order they were recorded. A released session publishes
/// the closed state; a session replaced since publishes nothing.
///
/// Returns whether `schema-changed` is due: the operation changed the schema
/// outside a transaction, or ended the transaction that held a change back.
/// That holds even for a tab already closing, whose state is not published.
pub(super) fn finish(
    mut operation: SessionOperation,
    outcome: Outcome,
    publish: impl FnOnce(SessionState),
) -> bool {
    operation.finished = true;
    let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
    let session = sessions
        .get_mut(&operation.key)
        .filter(|session| session.instance == operation.instance);
    let Some(session) = session else {
        // Not a session we track any more, so nothing holds the change back.
        if !sessions.contains_key(&operation.key) {
            publish(SessionState::default());
        }
        return outcome.schema.changed || outcome.schema.changed_before_boundary;
    };
    end(session, &operation);
    let announce = settle_schema(session, &operation, &outcome);
    if session.release_when_idle {
        // The tab is gone and was told so: the session only waits to go.
        // A probe never held it back, so its release has started already.
        if operation.kind != OperationKind::Probe {
            release_if_idle(&mut sessions, &operation.key);
        }
        return announce;
    }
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
    forget_if_unused(&mut sessions, &operation.key);
    announce
}

/// Fold the operation's schema change into what the session holds back,
/// reading an unknown transaction state as [`record_latest`] does.
///
/// A late report settles against the state recorded since. When it ran
/// outside a transaction, or no transaction is open any more, its change is
/// visible and goes out at once; a boundary it crossed also releases what was
/// held, but the flag stays set: a newer transaction may hold a change of its
/// own, and announcing once more is harmless where missing one is not.
/// Otherwise its change may sit in the open transaction, even one that began
/// after it registered, so it is held until that transaction ends.
fn settle_schema(session: &mut Session, operation: &SessionOperation, outcome: &Outcome) -> bool {
    let late = operation.ticket <= session.applied;
    if late && (outcome.in_transaction == Some(false) || !session.in_transaction) {
        let released = outcome.schema.crossed_boundary && session.pending_schema_change;
        return released || outcome.schema.changed || outcome.schema.changed_before_boundary;
    }
    let in_transaction = if late {
        session.in_transaction
    } else {
        outcome.in_transaction.unwrap_or(session.manual_commit)
    };
    let settled = super::super::schema_changes::settle_run(
        session.pending_schema_change,
        outcome.schema,
        in_transaction,
    );
    session.pending_schema_change = settled.pending;
    settled.emit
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
    if outcome.activity {
        session.last_activity = std::time::Instant::now();
    }
}

fn end(session: &mut Session, operation: &SessionOperation) {
    if operation.kind != OperationKind::Probe {
        session.active_runs = session.active_runs.saturating_sub(1);
    }
    // A long run or read is activity until it ends, not only when it
    // starts, even when it ends without a report.
    let now = std::time::Instant::now();
    match operation.kind {
        OperationKind::IdleRollback => session.idle_rollback = false,
        OperationKind::Read => session.last_activity = now,
        OperationKind::Run { manual_commit } => {
            session.runs = session.runs.saturating_sub(1);
            if manual_commit {
                session.manual_runs = session.manual_runs.saturating_sub(1);
            }
            session.last_activity = now;
        }
        OperationKind::End => session.ending = false,
        OperationKind::Probe => {}
    }
}

/// Release a session whose tab went away while an operation used it, once
/// the last one ended: releasing it earlier could reach the driver before a
/// run pins its connection, leaving a transaction nobody tracks.
fn release_if_idle(sessions: &mut std::collections::HashMap<String, Session>, key: &str) {
    let Some(session) = sessions.get(key).filter(|session| session.active_runs == 0) else {
        return;
    };
    let release = super::Release::of(key, session);
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => {
            handle.spawn(release.run());
        }
        Err(_) => {
            sessions.remove(key);
        }
    }
}

/// A session that never held a transaction is not kept once no operation
/// uses it.
fn forget_if_unused(sessions: &mut std::collections::HashMap<String, Session>, key: &str) {
    if sessions
        .get(key)
        .is_some_and(|session| session.active_runs == 0 && !session.saw_transaction)
    {
        sessions.remove(key);
    }
}

impl Drop for SessionOperation {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        let mut sessions = sessions().lock().unwrap_or_else(|e| e.into_inner());
        let Some(session) = sessions.get_mut(&self.key) else {
            return;
        };
        if session.instance != self.instance {
            return;
        }
        end(session, self);
        if session.release_when_idle {
            if self.kind != OperationKind::Probe {
                release_if_idle(&mut sessions, &self.key);
            }
            return;
        }
        let manual_run = self.kind
            == OperationKind::Run {
                manual_commit: true,
            };
        if manual_run && self.sent {
            count_aborted_run(session, self);
        }
        forget_if_unused(&mut sessions, &self.key);
    }
}

/// A Manual commit run dropped without a report may have opened the
/// transaction, or written in it: it counts as one pending statement, so
/// closing the tab asks.
fn count_aborted_run(session: &mut Session, run: &SessionOperation) {
    if run.ticket > session.applied {
        session.applied = run.ticket;
        session.in_transaction = true;
        session.saw_transaction = true;
        session.pending_statements += 1;
    } else if run.generation == session.generation && session.in_transaction {
        session.pending_statements += 1;
    }
}
