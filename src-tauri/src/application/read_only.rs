//! Connection-wide write policy shared by desktop, web and MCP.

mod classification;
mod unlock;

pub use unlock::{
    apply_active_unlock, current_caller, execute as temporary_write, is_allowed,
    revoke_desktop_window, scope, Caller, WriteUnlockCommand, WriteUnlockStatus,
};

use crate::drivers::driver_trait::{DatabaseDriver, DriverCapabilities};
use crate::models::{ConnectionParams, QueryResult};
use crate::runtime::RuntimeContext;

pub use classification::classify_query;

pub const WRITE_BLOCKED: &str = "This connection is read-only. Disable read-only mode in its connection settings to allow writes.";

/// Startup SQL is user code and runs before query protection is installed.
/// Keep it saved, but never send it to a driver while this policy is active.
pub fn prepare_params(params: &mut ConnectionParams) {
    if params.read_only {
        params.startup_script = None;
    }
}

pub fn validate_support(
    params: &ConnectionParams,
    capabilities: &DriverCapabilities,
) -> Result<(), String> {
    if params.read_only && !capabilities.readonly && !capabilities.read_only_queries {
        return Err("This driver does not support protected read-only queries. Update the plugin or disable read-only mode in the connection settings.".into());
    }
    Ok(())
}

/// Resolve the saved policy rather than trusting flags supplied by a caller.
///
/// A temporary write grant for the current window is the only exception, and
/// it never rewrites the saved connection. Callers outside that window,
/// including MCP, still see the saved policy.
pub fn ensure_writable(runtime: &RuntimeContext, connection_id: &str) -> Result<(), String> {
    let saved = super::connections::load_connections(&runtime.paths.connections_file())?
        .into_iter()
        .find(|connection| connection.id == connection_id)
        .ok_or_else(|| "Connection not found".to_string())?;
    if saved.params.read_only && !unlock::is_allowed(runtime, connection_id) {
        return Err(WRITE_BLOCKED.into());
    }
    Ok(())
}

pub fn connection_is_read_only(
    params: &ConnectionParams,
    capabilities: &DriverCapabilities,
) -> bool {
    params.read_only || capabilities.readonly
}

/// The policy decision for a query whose kind is already known (see
/// [`classify_query`]). A caller that classified the query for another gate
/// passes that verdict in, so one text is classified once.
pub fn validate_kind(
    params: &ConnectionParams,
    capabilities: &DriverCapabilities,
    kind: &str,
) -> Result<(), String> {
    validate_support(params, capabilities)?;
    if connection_is_read_only(params, capabilities) && kind != "select" {
        return Err(if params.read_only {
            WRITE_BLOCKED.into()
        } else {
            "This driver is read-only and cannot run this query.".into()
        });
    }
    Ok(())
}

/// Classifies `query` the way the driver's language requires and applies the
/// connection policy. Every path that runs a query on a connection checks it
/// here, so a driver that classifies its own language is heard by all of them.
pub async fn validate_query(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    query: &str,
) -> Result<(), String> {
    let capabilities = &driver.manifest().capabilities;
    validate_support(params, capabilities)?;
    // A writable connection needs no verdict, and a plugin is not asked for one.
    if !connection_is_read_only(params, capabilities) {
        return Ok(());
    }
    validate_kind(
        params,
        capabilities,
        classify_query(driver, params, query).await,
    )
}

/// An opted-in read-only driver may change properties scoped to an editor
/// session. Do not classify these as reads: the read-only execution,
/// export, and MCP policies must not inherit this exception.
pub(super) async fn validate_session_query(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    query: &str,
    has_session: bool,
) -> Result<(), String> {
    let capabilities = &driver.manifest().capabilities;
    if has_session
        && !params.read_only
        && capabilities.readonly
        && capabilities.readonly_session_properties
        && is_trino_session_statement(query)
    {
        return Ok(());
    }
    validate_query(driver, params, query).await
}

/// Accept only one SET/RESET SESSION, with a simple property name and a
/// literal value. In particular, do not admit expressions/subqueries or a
/// second statement, and use Trino's doubled-quote escaping (no backslashes).
fn is_trino_session_statement(query: &str) -> bool {
    let query = query.trim();
    let query = query.strip_suffix(';').unwrap_or(query).trim_end();
    let Some((verb, rest)) = query.split_once(|c: char| c.is_ascii_whitespace()) else {
        return false;
    };
    let Some((session, args)) = rest
        .trim_start()
        .split_once(|c: char| c.is_ascii_whitespace())
    else {
        return false;
    };
    if !session.eq_ignore_ascii_case("SESSION") {
        return false;
    }
    let valid_name = |name: &str| {
        let mut parts = name.trim().split('.');
        let valid_part = |part: &str| {
            let mut bytes = part.bytes();
            bytes
                .next()
                .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
                && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
        };
        parts.next().is_some_and(valid_part)
            && parts.next().map_or(true, valid_part)
            && parts.next().is_none()
    };
    if verb.eq_ignore_ascii_case("RESET") {
        return valid_name(args);
    }
    if !verb.eq_ignore_ascii_case("SET") {
        return false;
    }
    let Some((name, value)) = args.split_once('=') else {
        return false;
    };
    let value = value.trim();
    if !valid_name(name) {
        return false;
    }
    if let Some(inner) = value.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')) {
        // The string must end at the last quote; any earlier quote must be doubled.
        let mut rest = inner;
        while let Some((_, after_quote)) = rest.split_once('\'') {
            let Some(after_pair) = after_quote.strip_prefix('\'') else {
                return false;
            };
            rest = after_pair;
        }
        return true;
    }
    value.eq_ignore_ascii_case("true")
        || value.eq_ignore_ascii_case("false")
        || value.parse::<f64>().is_ok_and(f64::is_finite)
}

/// Classification is only a preflight: the driver must also reject side
/// effects hidden in reads (for example a SELECT calling a write function).
pub async fn execute_query(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    query: &str,
    limit: Option<u32>,
    page: u32,
    schema: Option<&str>,
) -> Result<QueryResult, String> {
    validate_query(driver, params, query).await?;
    driver
        .execute_read_only_query(params, query, limit, page, schema)
        .await
}

#[cfg(test)]
mod plugin_tests;
#[cfg(test)]
mod tests;
