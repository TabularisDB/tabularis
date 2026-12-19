//! Decides when a query run should tell open Explorers that the schema moved.
//!
//! Sidebar actions refresh the Explorer themselves, but the SQL console runs
//! arbitrary text. After a successful DDL statement the backend emits a
//! `schema-changed` event, and each client refreshes the connection's object
//! lists. Two questions are answered here, apart from the session registry
//! and the driver, so both can be tested on their own.

use crate::ai_activity::{
    classify_query_kind_for_capabilities, has_trailing_statements, lex_profiles_for_capabilities,
    strip_with_profile,
};
use crate::drivers::driver_trait::DriverCapabilities;

/// Whether `sql` is a statement that can add, rename or remove an object.
///
/// Only SQL the host can read is classified. A driver that declares
/// `query_classification` has its own query language, and asking it would cost
/// an RPC on every run, so its runs never raise the event.
///
/// The classifier fails closed: a payload holding several statements reads as
/// `"unknown"` and does not count. The editor splits a script into single
/// statements before it runs them, so a script is still covered.
///
/// `DO` and `CALL` run code the host cannot read, and they are everyday
/// statements, so they are left out: refreshing after each would cost more
/// than the rare schema change they hide.
pub(super) fn changes_schema(sql: &str, capabilities: &DriverCapabilities) -> bool {
    if capabilities.query_classification {
        return false;
    }
    match classify_query_kind_for_capabilities(sql, Some(capabilities)) {
        "ddl" => true,
        "write" => is_select_into(sql, capabilities),
        _ => false,
    }
}

/// `SELECT … INTO name` creates a table in PostgreSQL and SQL Server, yet the
/// classifier reads it as a write. In MySQL the same words fill variables or a
/// file, which costs one refresh that finds nothing new.
fn is_select_into(sql: &str, capabilities: &DriverCapabilities) -> bool {
    lex_profiles_for_capabilities(Some(capabilities))
        .iter()
        .all(|profile| outer_select_has_into(&strip_with_profile(sql, profile, false)))
}

/// Whether the statement's own `SELECT` carries an `INTO`, looking past a
/// leading `WITH` list. Only words outside parentheses count: the bodies of
/// the common table expressions sit inside them, and the statement they feed
/// is the first word at the top level that starts one. Brackets around the
/// whole query are looked through.
fn outer_select_has_into(stripped: &str) -> bool {
    let mut depth = 0usize;
    let mut word = String::new();
    let mut seen_first = false;
    let mut after_with = false;
    let mut is_select = false;
    for c in stripped.chars().chain(std::iter::once(' ')) {
        if c.is_ascii_alphanumeric() || c == '_' {
            word.push(c.to_ascii_uppercase());
            continue;
        }
        if depth == 0 && !word.is_empty() {
            if !seen_first {
                seen_first = true;
                match word.as_str() {
                    "WITH" => after_with = true,
                    "SELECT" => is_select = true,
                    _ => return false,
                }
            } else if after_with && !is_select {
                match word.as_str() {
                    "SELECT" => is_select = true,
                    "INSERT" | "UPDATE" | "DELETE" | "MERGE" | "VALUES" | "TABLE" => return false,
                    _ => {}
                }
            } else if is_select && word == "INTO" {
                return true;
            }
        }
        word.clear();
        match c {
            // A bracket before the first word wraps the whole query, as in
            // `(SELECT 1 INTO t)`. It is not nesting, so it does not hide the
            // words inside it; its closing bracket finds the depth at zero.
            '(' if !seen_first => {}
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    false
}

/// The upper-cased alphabetic words of `stripped` SQL, in order. Literals,
/// comments and quoted names are already blanked out.
fn words(stripped: &str) -> impl Iterator<Item = String> + '_ {
    stripped
        .split(|c: char| !c.is_ascii_alphabetic())
        .filter(|word| !word.is_empty())
        .map(str::to_ascii_uppercase)
}

/// Whether `sql` is a single `COMMIT`, `END`, `ROLLBACK` (with or without
/// `TO` a savepoint) or `RELEASE`, the statements that decide what happens to
/// the changes made so far.
///
/// A driver that reports no transaction state cannot hold a change back, so
/// it announces DDL as soon as it runs. If the work is then rolled back, even
/// only to a savepoint with the transaction left open, the Explorer is left
/// showing an object that was never kept. Settling the work is the moment such
/// a driver must announce again. A driver that does report the state needs
/// none of this: [`settle`] already releases its held change.
pub(super) fn settles_transaction(sql: &str, capabilities: &DriverCapabilities) -> bool {
    if capabilities.query_classification {
        return false;
    }
    lex_profiles_for_capabilities(Some(capabilities))
        .iter()
        .all(|profile| {
            let stripped = strip_with_profile(sql, profile, false);
            if has_trailing_statements(&stripped) {
                return false;
            }
            let first = words(&stripped).next();
            matches!(
                first.as_deref(),
                Some("COMMIT" | "END" | "ROLLBACK" | "RELEASE")
            )
        })
}

/// Whether `sql` is a single `COMMIT`, `END`, `ABORT` or `ROLLBACK` that ends
/// the transaction: the boundary that lets other connections see, or never
/// see, what the transaction held.
///
/// The session may not be outside a transaction afterwards: `COMMIT AND CHAIN`
/// opens the next one at once. `ROLLBACK TO` a savepoint and the `PREPARED`
/// forms leave the session's own transaction running, so they are not one.
pub(super) fn ends_transaction(sql: &str, capabilities: &DriverCapabilities) -> bool {
    if capabilities.query_classification {
        return false;
    }
    lex_profiles_for_capabilities(Some(capabilities))
        .iter()
        .all(|profile| {
            let stripped = strip_with_profile(sql, profile, false);
            if has_trailing_statements(&stripped) {
                return false;
            }
            let all: Vec<String> = words(&stripped).collect();
            let mentions = |word: &str| all.iter().any(|w| w == word);
            match all.first().map(String::as_str) {
                Some("COMMIT" | "END" | "ABORT") => !mentions("PREPARED"),
                Some("ROLLBACK") => !mentions("TO") && !mentions("PREPARED"),
                _ => false,
            }
        })
}

/// What a run did to the schema and to the transaction around its tab.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(super) struct Run {
    /// A schema change ran in the transaction the run leaves the session in:
    /// after its last boundary, or anywhere in it when it crossed none.
    pub(super) changed: bool,
    /// The run ended a transaction, see [`ends_transaction`].
    pub(super) crossed_boundary: bool,
    /// A schema change ran before that boundary and went with it.
    pub(super) changed_before_boundary: bool,
}

impl Run {
    /// A run that changed the schema, or not, and crossed no boundary.
    pub(super) fn changed(changed: bool) -> Self {
        Self {
            changed,
            ..Self::default()
        }
    }
}

/// What a run leaves behind for its tab, given what the session held before it.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Settled {
    /// Raise `schema-changed` now.
    pub(super) emit: bool,
    /// A schema change is waiting for the transaction to end.
    pub(super) pending: bool,
}

/// Folds one finished run into the tab's pending state.
///
/// Inside a transaction the change is held back: another connection cannot
/// see it yet, so a refresh would show the old schema, and a `ROLLBACK` would
/// leave a table in the Explorer that never existed. When the transaction ends
/// the event goes out, whether it committed or rolled back. A refresh reads
/// the real catalogue, so it is right either way and the host does not have to
/// tell the two apart.
pub(super) fn settle(pending: bool, ran_ddl: bool, in_transaction: bool) -> Settled {
    let pending = pending || ran_ddl;
    if in_transaction {
        Settled {
            emit: false,
            pending,
        }
    } else {
        Settled {
            emit: pending,
            pending: false,
        }
    }
}

/// [`settle`] for a run that may have crossed a transaction boundary.
///
/// The session's state after the run is not enough: `COMMIT AND CHAIN` leaves
/// a transaction open, yet the change it committed is already visible to other
/// connections. The boundary releases whatever was held, and a change made
/// after it belongs to the new transaction and is held as usual.
pub(super) fn settle_run(pending: bool, run: Run, in_transaction: bool) -> Settled {
    if !run.crossed_boundary {
        return settle(pending, run.changed, in_transaction);
    }
    let released = pending || run.changed_before_boundary;
    let after = settle(false, run.changed, in_transaction);
    Settled {
        emit: released || after.emit,
        pending: after.pending,
    }
}

#[cfg(test)]
mod tests;
