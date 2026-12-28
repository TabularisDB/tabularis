//! How many statements of a manual-commit transaction wait for a commit.
//!
//! A transaction that only ran reads has nothing to commit, so closing its
//! tab does not need to ask, as in DBeaver (`QMUtils.isTransactionActive`).
//! A statement counts once it may have changed something: anything but a
//! successful read, failures included. Transaction-control statements do
//! not count, and one that ended the transaction drops what came before it.
//! A `COMMIT` that failed or never ran drops nothing: whether the
//! transaction survived is the driver's to say, and `apply` follows it.

use crate::drivers::common::TransactionEffect;

/// One statement of a run, as the pending count sees it.
#[derive(Clone, Copy, Debug)]
pub struct StatementOutcome {
    pub effect: TransactionEffect,
    pub is_read: bool,
    pub succeeded: bool,
}

/// What a run did to the pending count of its session.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PendingChange {
    /// A statement of the run ended the transaction, so the statements that
    /// ran before it no longer wait for anything.
    restarted: bool,
    /// Statements after the last end of a transaction that wait for a commit.
    added: usize,
}

impl PendingChange {
    pub fn of(statements: impl IntoIterator<Item = StatementOutcome>) -> Self {
        statements.into_iter().fold(Self::default(), Self::then)
    }

    /// The change once `statement` ran after the ones already counted.
    fn then(self, statement: StatementOutcome) -> Self {
        let ended_transaction = statement.succeeded
            && matches!(
                statement.effect,
                TransactionEffect::Closes | TransactionEffect::Chains
            );
        let may_have_changed = statement.effect == TransactionEffect::None
            && !(statement.succeeded && statement.is_read);
        if ended_transaction {
            Self {
                restarted: true,
                added: 0,
            }
        } else if may_have_changed {
            Self {
                added: self.added + 1,
                ..self
            }
        } else {
            self
        }
    }

    /// The count after a run that reported late, once a later operation
    /// recorded the state of the same transaction: the statements it ran
    /// after its last end of a transaction (`COMMIT; UPDATE`) still wait.
    /// What came before that end cannot be told apart in `before` any more,
    /// so it stays counted: the close question may ask once too often, never
    /// too rarely.
    pub fn late(self, before: usize) -> usize {
        before + self.added
    }

    /// The count after the run, from the count before it and the state the
    /// driver reported. The driver has the last word: a transaction it reports
    /// closed (an implicit commit, an aborted transaction) has nothing pending.
    pub fn apply(self, before: usize, in_transaction: bool) -> usize {
        match (in_transaction, self.restarted) {
            (false, _) => 0,
            (true, true) => self.added,
            (true, false) => before + self.added,
        }
    }
}

#[cfg(test)]
#[path = "pending_tests.rs"]
mod tests;
