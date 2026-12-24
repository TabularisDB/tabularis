//! A read that can be asked to stop while it runs, and says whether it did.
//!
//! Dropping an `execute_query` future also asks the database to stop, but
//! nobody learns if it worked. [`DatabaseDriver::execute_cancellable`] keeps
//! waiting for the statement after the request, so that "cancelled" is only
//! reported once the statement has ended.
//!
//! [`DatabaseDriver::execute_cancellable`]: super::driver_trait::DatabaseDriver::execute_cancellable

use std::future::Future;

use crate::commands::TransactionalCancelSignal;
use crate::models::ConnectionParams;

#[cfg(test)]
mod tests;

#[derive(Clone, Copy)]
pub struct CancellableQuery<'a> {
    pub params: &'a ConnectionParams,
    pub query: &'a str,
    pub limit: Option<u32>,
    pub schema: Option<&'a str>,
    /// Run it as `execute_read_only_query` does, not as `execute_query`.
    pub read_only: bool,
}

/// How a query ended that did not fail.
#[derive(Clone, Debug, PartialEq)]
pub enum Cancellable<T> {
    /// It ran to its end, perhaps because the request to stop came too late.
    Finished(T),
    /// It was asked to stop, and is known not to run any more.
    Stopped,
    /// It was asked to stop and may still be running, for this reason.
    Unconfirmed(String),
}

/// Runs `run` until `cancel` is signalled, and then drops it. That is all a
/// driver can do that has no way to learn whether its statement ended.
pub async fn drop_on_cancel<T>(
    cancel: &TransactionalCancelSignal,
    run: impl Future<Output = Result<T, String>>,
) -> Result<Cancellable<T>, String> {
    if cancel.is_cancelled() {
        return Ok(Cancellable::Stopped);
    }
    tokio::select! {
        biased;
        outcome = run => outcome.map(Cancellable::Finished),
        _ = cancel.notified() => Ok(Cancellable::Unconfirmed(
            "this driver does not report whether a statement stopped".to_string(),
        )),
    }
}
