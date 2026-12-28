//! Pre-flight EXPLAIN dispatch for the MCP approval gate.
//!
//! Wraps the existing per-driver `explain_query` functions and returns the
//! plan as a `serde_json::Value` so it can be embedded in a `PendingApproval`
//! file and rendered by the frontend's Visual Explain component.
//!
//! The wrapper is intentionally non-blocking: if EXPLAIN fails (DDL, missing
//! permission, syntax error) we return the error string and let the caller
//! decide whether to still surface the approval modal.
//!
//! The pre-flight runs *before* the user approves, on the connection the
//! query would write through. It must therefore never run anything but a
//! plan: [`preflight_skip_reason`] keeps every query that is not exactly one
//! explainable read or DML statement away from the driver's EXPLAIN.

use serde_json::Value;

use crate::drivers::common::check_explainable_statement;
use crate::drivers::driver_trait::{DatabaseDriver, DriverCapabilities};
use crate::models::ConnectionParams;

/// Result of a pre-flight EXPLAIN attempt.
pub struct PreflightOutcome {
    pub plan: Option<Value>,
    pub error: Option<String>,
}

/// Why the pre-flight EXPLAIN must not run for `query`, or `None` when it may.
///
/// `kind` is the verdict of the read-only classifier for the same text. Only
/// a single `select` or `write` statement is explained: `unknown` covers
/// multi-statement payloads and statements such as `ANALYZE …` that a
/// prefixed `EXPLAIN` would turn into an executing `EXPLAIN ANALYZE`, and DDL
/// has no plan.
///
/// For a driver read as SQL the statement is also checked as the driver lexes
/// it ([`check_explainable_statement`]), so a `;` tail or an `ANALYZE` prefix
/// never reaches its EXPLAIN. A driver with `query_classification` speaks a
/// language the host cannot read; there the verdict of its own parser is the
/// authority, as it is for the read-only policies.
pub fn preflight_skip_reason(
    kind: &str,
    query: &str,
    capabilities: &DriverCapabilities,
) -> Option<String> {
    if !matches!(kind, "select" | "write") {
        return Some(
            "pre-flight EXPLAIN only runs on a single SELECT or DML statement".to_string(),
        );
    }
    if capabilities.query_classification {
        return None;
    }
    check_explainable_statement(query, capabilities)
        .err()
        .map(|error| format!("pre-flight EXPLAIN skipped: {error}"))
}

/// Run EXPLAIN against the given driver and return the plan as JSON.
///
/// Callers must check [`preflight_skip_reason`] first.
pub async fn preflight_explain(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    query: &str,
    schema: Option<&str>,
) -> PreflightOutcome {
    let plan_result = driver.explain_query(params, query, false, schema).await;

    match plan_result {
        Ok(plan) => match serde_json::to_value(&plan) {
            Ok(v) => PreflightOutcome {
                plan: Some(v),
                error: None,
            },
            Err(e) => PreflightOutcome {
                plan: None,
                error: Some(e.to_string()),
            },
        },
        Err(e) => PreflightOutcome {
            plan: None,
            error: Some(e),
        },
    }
}

#[cfg(test)]
mod tests;
