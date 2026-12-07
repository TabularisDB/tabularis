//! Decides when a query run should tell open Explorers that the schema moved.
//!
//! Sidebar actions refresh the Explorer themselves, but the SQL console runs
//! arbitrary text. After a successful DDL statement the backend emits a
//! `schema-changed` event, and each client refreshes the connection's object
//! lists. Two questions are answered here, apart from the session registry
//! and the driver, so both can be tested on their own.

use crate::ai_activity::classify_query_kind_for_capabilities;
use crate::drivers::driver_trait::DriverCapabilities;

/// Whether `sql` is a DDL statement that can add, rename or remove an object.
///
/// Only SQL the host can read is classified. A driver that declares
/// `query_classification` has its own query language, and asking it would cost
/// an RPC on every run, so its runs never raise the event.
///
/// The classifier fails closed: a payload holding several statements reads as
/// `"unknown"` and does not count. The editor splits a script into single
/// statements before it runs them, so a script is still covered.
pub fn changes_schema(sql: &str, capabilities: &DriverCapabilities) -> bool {
    !capabilities.query_classification
        && classify_query_kind_for_capabilities(sql, Some(capabilities)) == "ddl"
}

/// What a run leaves behind for its tab, given what the session held before it.
#[derive(Debug, PartialEq, Eq)]
pub struct Settled {
    /// Raise `schema-changed` now.
    pub emit: bool,
    /// A schema change is waiting for the transaction to end.
    pub pending: bool,
}

/// Folds one finished run into the tab's pending state.
///
/// Inside a transaction the change is held back: another connection cannot
/// see it yet, so a refresh would show the old schema, and a `ROLLBACK` would
/// leave a table in the Explorer that never existed. When the transaction ends
/// the event goes out, whether it committed or rolled back. A refresh reads
/// the real catalogue, so it is right either way and the host does not have to
/// tell the two apart.
pub fn settle(pending: bool, ran_ddl: bool, in_transaction: bool) -> Settled {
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

#[cfg(test)]
mod tests;
