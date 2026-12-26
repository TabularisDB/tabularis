//! "Preview changes" for a reviewed subset of PostgreSQL `UPDATE` and
//! `DELETE` statements (issue #1404), shared by the desktop and web
//! transports.
//!
//! The statement is parsed by a strict allowlist grammar (`statement.rs`)
//! and rewritten into a `SELECT` (`render.rs`). Only that `SELECT` is sent to
//! the server, inside the driver's read-only transaction, which is rolled
//! back. The read-only transaction is a second guard: anything the grammar
//! does not model is rejected before any SQL is sent.
//!
//! The approval dialog for AI agents (issue #1844) shows the same preview
//! before a write is approved, see `ai/approval_preview.rs`.

pub(super) mod render;
pub(super) mod statement;

use std::time::Duration;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::drivers::driver_trait::{DatabaseDriver, DriverCapabilities, SqlDialect};
use crate::models::{ConnectionParams, QueryResult};
use crate::runtime::RuntimeContext;

pub use statement::Rejection;

pub const DEFAULT_LIMIT: u32 = 100;
pub const MAX_LIMIT: u32 = 1_000;
/// The whole preview gives up after this long: an exact count reads every
/// matching row. Giving up cancels the call, and a driver that supports
/// cancellation stops the statement on the server.
pub const TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DmlPreviewRequest {
    pub connection_id: String,
    /// The statement as the editor would run it, with editor parameters
    /// already filled in.
    pub sql: String,
    #[serde(default)]
    pub schema: Option<String>,
    #[serde(default)]
    pub database: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum DmlKind {
    Update,
    Delete,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DmlPreview {
    pub kind: DmlKind,
    /// The target as written, quoted: `"public"."orders"`.
    pub target: String,
    /// Echoed so the UI can tell when the editor text, the connection or the
    /// schema no longer match this preview.
    pub source_sql: String,
    pub connection_id: String,
    pub schema: Option<String>,
    pub database: Option<String>,
    /// The `SELECT` that produced `result`, shown to the user.
    pub preview_sql: String,
    /// For an `UPDATE`, result columns `2i` and `2i + 1` hold the current and
    /// proposed value of `assigned_columns[i]`.
    pub assigned_columns: Vec<String>,
    /// False when the statement has no `WHERE` clause.
    pub has_filter: bool,
    pub limit: u32,
    /// Exact number of rows the statement targets, from the same snapshot as
    /// `result`.
    pub matched_rows: u64,
    /// More than `limit` rows matched; only `limit` of them are returned.
    pub truncated: bool,
    /// When the count and the rows were read, in UTC.
    pub computed_at: String,
    /// User triggers on the target, its children and partitions, and rules on
    /// the target. They run on execution, not in the preview, so the final
    /// effect can differ.
    pub triggers: u64,
    pub rules: u64,
    /// Row-level security applies to this session. Its policies can differ
    /// between reading and writing, so the statement can affect more or fewer
    /// rows than `matched_rows`.
    pub row_security: bool,
    pub result: QueryResult,
}

pub async fn preview(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    request: DmlPreviewRequest,
) -> Result<DmlPreview, String> {
    let (driver, params, _admitted) = super::queries::driver_and_params(
        runtime,
        session_id,
        &request.connection_id,
        request.database.clone(),
    )
    .await?;
    preview_with_driver(driver.as_ref(), &params, request).await
}

/// Previews the statement as the editor would run it, which replaces
/// typographic quotes and drops trailing semicolons.
pub async fn preview_with_driver(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    request: DmlPreviewRequest,
) -> Result<DmlPreview, String> {
    let sql = super::queries::sanitize_user_query(&request.sql);
    preview_within(driver, params, &sql, request, TIMEOUT).await
}

/// Previews a write nobody has approved yet, exactly as written: an approved
/// statement is not cleaned up like the editor's, so a typographic quote
/// inside a literal has to match the same rows here.
pub async fn preview_before_approval(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    request: DmlPreviewRequest,
) -> Result<DmlPreview, String> {
    let capabilities = &driver.manifest().capabilities;
    check_dialect(capabilities)?;
    // Without this, a plugin's read-only call falls back to its ordinary one.
    if !capabilities.readonly && !capabilities.read_only_queries {
        return Err("This driver does not support protected read-only queries, which a preview needs before a write is approved.".into());
    }
    let sql = request.sql.trim().to_string();
    preview_within(driver, params, &sql, request, TIMEOUT).await
}

fn check_dialect(capabilities: &DriverCapabilities) -> Result<(), String> {
    if capabilities.sql_dialect != Some(SqlDialect::Postgres) {
        return Err("Preview changes is available for PostgreSQL connections only.".into());
    }
    Ok(())
}

async fn preview_within(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    sql: &str,
    request: DmlPreviewRequest,
    timeout: Duration,
) -> Result<DmlPreview, String> {
    tokio::time::timeout(timeout, run(driver, params, sql, request))
        .await
        .unwrap_or_else(|_| {
            Err(format!(
                "The preview timed out after {} seconds.",
                timeout.as_secs()
            ))
        })
}

/// `sql` is the text to preview; `request.sql` is what the caller sent and
/// gets echoed back.
async fn run(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    sql: &str,
    request: DmlPreviewRequest,
) -> Result<DmlPreview, String> {
    let capabilities = &driver.manifest().capabilities;
    check_dialect(capabilities)?;
    super::read_only::validate_support(params, capabilities)?;

    let parsed = statement::parse(sql).map_err(|e| e.to_string())?;
    let limit = request.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
    let query = render::build(&parsed, limit).map_err(|e| e.to_string())?;
    let target = render::target_name(parsed.target());
    let schema = request.schema.as_deref();

    let facts = target_facts(driver, params, &target, &parsed.columns(), schema).await?;
    let computed_at = crate::ai_activity::now_iso8601();
    let mut result = driver
        .execute_read_only_query(params, &query.sql, None, 1, schema)
        .await?;
    let matched_rows = take_count(&mut result)?;
    let truncated = matched_rows > u64::from(limit);
    result.truncated = truncated;

    Ok(DmlPreview {
        kind: match parsed {
            statement::Statement::Update { .. } => DmlKind::Update,
            statement::Statement::Delete { .. } => DmlKind::Delete,
        },
        target,
        source_sql: request.sql,
        connection_id: request.connection_id,
        schema: request.schema,
        database: request.database,
        preview_sql: query.sql,
        assigned_columns: query.assigned_columns,
        has_filter: query.has_filter,
        limit,
        matched_rows,
        truncated,
        computed_at,
        triggers: facts.triggers,
        rules: facts.rules,
        row_security: facts.row_security,
        result,
    })
}

/// Takes the count column off the result, leaving the sample. An answer
/// without a readable count is an error, never "0 rows".
fn take_count(result: &mut QueryResult) -> Result<u64, String> {
    let matched_rows = result
        .rows
        .first()
        .and_then(|row| row.first())
        .and_then(number)
        .ok_or("The preview did not return a row count.")?;
    if matched_rows == 0 {
        // The one row is the `LEFT JOIN` filling in for an empty sample.
        result.rows.clear();
    }
    if !result.columns.is_empty() {
        result.columns.remove(0);
    }
    if let Some(sources) = result.column_sources.as_mut().filter(|s| !s.is_empty()) {
        sources.remove(0);
    }
    for row in &mut result.rows {
        if !row.is_empty() {
            row.remove(0);
        }
    }
    Ok(matched_rows)
}

struct TargetFacts {
    triggers: u64,
    rules: u64,
    row_security: bool,
}

/// Resolves the target the way the statement would and refuses anything but
/// a plain or partitioned table: selecting from a view or a foreign table
/// runs code the grammar never saw.
async fn target_facts(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    target: &str,
    columns: &[String],
    schema: Option<&str>,
) -> Result<TargetFacts, String> {
    let sql = render::target_facts_query(target, columns);
    let result = driver
        .execute_read_only_query(params, &sql, None, 1, schema)
        .await?;
    let row = result
        .rows
        .first()
        .ok_or_else(|| format!("Table {target} was not found."))?;
    let relkind = row.first().and_then(|v| v.as_str()).unwrap_or_default();
    if !matches!(relkind, "r" | "p") {
        let what = match relkind {
            "v" => "a view",
            "m" => "a materialized view",
            "f" => "a foreign table",
            _ => "not a table",
        };
        return Err(format!("Preview works on tables only; {target} is {what}."));
    }
    if let Some(columns) = row.get(3).and_then(|v| v.as_str()) {
        return Err(format!(
            "Preview can't model the comparison rules of {columns}. Types from extensions or user schemas, such as citext, can define their own operators, so the built-in ones the preview uses could match different rows."
        ));
    }
    Ok(TargetFacts {
        triggers: row.get(1).and_then(number).unwrap_or(0),
        rules: row.get(2).and_then(number).unwrap_or(0),
        row_security: row.get(4).and_then(number).unwrap_or(0) > 0,
    })
}

/// An `int8` as drivers send it: a JSON number, or a string.
pub(super) fn number(value: &serde_json::Value) -> Option<u64> {
    match value {
        serde_json::Value::Number(n) => n.as_u64(),
        serde_json::Value::String(s) => s.parse().ok(),
        _ => None,
    }
}

#[cfg(test)]
mod driver_tests;
#[cfg(test)]
mod tests;
