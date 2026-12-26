//! Undo for a committed `UPDATE` or `DELETE` an AI agent ran on PostgreSQL
//! (issue #1845).
//!
//! `capture.rs` runs the approved text in a transaction that also reads the
//! rows before and after it. `restore.rs` puts those rows back, in the app,
//! when the user asks for it. `ai_undo` stores them in between.
//!
//! Both use a driver session in Manual commit mode, so every statement runs
//! on one connection in one transaction. An error in it ends the transaction
//! on the server.

pub mod capture;
pub mod restore;
mod sql;
mod target;

use std::time::Duration;

use crate::ai_undo::NoUndo;
use crate::drivers::driver_trait::{
    DatabaseDriver, PluginManifest, QuerySession, SpawnOnDrop, SqlDialect,
};
use crate::models::{ConnectionParams, QueryResult};

/// Rows and bytes kept per write, for each of the before and after states.
const MAX_ROWS: usize = 10_000;
const MAX_BYTES: usize = 5_000_000;

/// How long each step around the approved write may take.
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(15);

/// PostgreSQL itself. Drivers for databases that speak its dialect can differ
/// in the catalog and in the row versions the capture relies on.
fn is_supported(manifest: &PluginManifest) -> bool {
    manifest.id == "postgresql"
        && manifest.capabilities.sql_dialect == Some(SqlDialect::Postgres)
        && manifest.capabilities.manual_commit
}

/// An `ERROR` from the database means nothing was committed. Anything else,
/// such as a lost reply, doesn't say.
fn refused_by_database(error: &str) -> bool {
    error.starts_with("ERROR:")
}

/// Why a step stopped.
#[derive(Debug)]
enum Stop {
    /// This write or this table cannot be undone.
    Reason(NoUndo),
    /// A statement failed. Nothing of the transaction was committed.
    Failed(String),
    /// The driver said the transaction is over without an error, so nobody
    /// knows whether it was committed.
    Ended,
}

impl From<String> for Stop {
    fn from(error: String) -> Self {
        Self::Failed(error)
    }
}

impl From<NoUndo> for Stop {
    fn from(reason: NoUndo) -> Self {
        Self::Reason(reason)
    }
}

/// One transaction on one connection. Dropping it early rolls it back.
struct Transaction<'a> {
    driver: &'a dyn DatabaseDriver,
    params: &'a ConnectionParams,
    id: String,
    cleanup: SpawnOnDrop,
}

impl<'a> Transaction<'a> {
    /// The driver opens it with the first statement.
    fn new(driver: &'a dyn DatabaseDriver, params: &'a ConnectionParams) -> Self {
        let id = format!("write-undo-{}", uuid::Uuid::new_v4());
        let cleanup = SpawnOnDrop(driver.abandoned_transaction_cleanup(params, None, &id));
        Self {
            driver,
            params,
            id,
            cleanup,
        }
    }

    async fn run(&mut self, sql: &str, limit: Option<u32>) -> Result<QueryResult, Stop> {
        let session = QuerySession {
            id: &self.id,
            manual_commit: true,
        };
        let (result, open) = self
            .driver
            .execute_query_in_session(self.params, sql, limit, 1, None, Some(session))
            .await?;
        if open {
            Ok(result)
        } else {
            Err(Stop::Ended)
        }
    }

    async fn commit(mut self) -> Result<(), String> {
        let outcome = self.driver.commit_session(&self.id).await;
        self.close().await;
        outcome
    }

    /// `Ok` once the driver confirmed that the transaction is over.
    async fn rollback(mut self) -> Result<(), String> {
        let outcome = self.driver.rollback_session(&self.id).await;
        self.close().await;
        outcome
    }

    async fn close(&mut self) {
        self.driver.release_session(&self.id).await;
        self.cleanup.0 = None;
    }
}

/// The database's own message. The PostgreSQL plugin adds that the
/// transaction was rolled back, which says nothing here: the caller sent one
/// statement and never saw a transaction.
fn plain_error(error: String) -> String {
    match error.find("\n\nThe transaction was rolled back") {
        Some(end) => error[..end].to_string(),
        None => error,
    }
}

#[cfg(test)]
pub(crate) mod tests;
