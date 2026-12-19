//! What the host needs to know about one editor run in a tab session.

use super::pending::{PendingChange, StatementOutcome};
use crate::drivers::common::{transaction_effect, TransactionEffect};
use crate::drivers::driver_trait::{DatabaseDriver, DriverCapabilities, MANUAL_COMMIT_UNSUPPORTED};
use crate::models::ConnectionParams;

/// A run's commit mode, and the statements its pending count is made of.
pub struct SessionRun {
    manual_commit: bool,
    /// Per statement: its effect on the transaction, and whether it only
    /// reads. Empty in auto-commit, which keeps no pending count.
    statements: Vec<(TransactionEffect, bool)>,
}

impl SessionRun {
    /// Decide the run's mode and classify its statements when it runs in
    /// Manual commit. The classification may be an RPC for a plugin, so
    /// auto-commit runs skip it.
    pub async fn prepare(
        driver: &dyn DatabaseDriver,
        params: &ConnectionParams,
        queries: &[String],
        manual_commit_requested: bool,
        has_session: bool,
    ) -> Result<Self, String> {
        let manual_commit = manual_commit_run(
            manual_commit_requested,
            &driver.manifest().capabilities,
            params.read_only,
            has_session,
        )?;
        let mut statements = Vec::new();
        if manual_commit {
            for query in queries {
                let kind = crate::application::read_only::classify_query(driver, params, query);
                statements.push((transaction_effect(query), kind.await == "select"));
            }
        }
        Ok(Self {
            manual_commit,
            statements,
        })
    }

    pub fn manual_commit(&self) -> bool {
        self.manual_commit
    }

    /// What the run did to the pending count, given which statements
    /// succeeded, in order.
    pub fn pending_change(&self, succeeded: impl IntoIterator<Item = bool>) -> PendingChange {
        let outcomes =
            self.statements
                .iter()
                .zip(succeeded)
                .map(|(&(effect, is_read), succeeded)| StatementOutcome {
                    effect,
                    is_read,
                    succeeded,
                });
        PendingChange::of(outcomes)
    }

    /// The pending change of a run that returned no per-statement outcome (a
    /// failure, a cancellation): any statement may have changed something.
    pub fn pending_change_unknown(&self) -> PendingChange {
        self.pending_change(std::iter::repeat(false))
    }
}

/// Whether a run uses Manual commit. A request the driver cannot honour is
/// refused rather than run in auto-commit, so a tab never commits each
/// statement while it shows Manual commit. A read-only connection runs every
/// statement read-only and outside the session, so it has nothing to commit.
pub fn manual_commit_run(
    requested: bool,
    capabilities: &DriverCapabilities,
    read_only: bool,
    has_session: bool,
) -> Result<bool, String> {
    if !requested || read_only {
        return Ok(false);
    }
    if !capabilities.manual_commit {
        return Err(MANUAL_COMMIT_UNSUPPORTED.to_string());
    }
    if !has_session {
        return Err("Manual commit needs an editor tab session".to_string());
    }
    Ok(true)
}
