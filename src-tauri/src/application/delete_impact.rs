//! Delete impact preview (issue #1714): before rows are deleted from the
//! grid, count the rows in other tables that the delete would remove by
//! cascade, set to `NULL` or `DEFAULT`, or that would block it, shared by the
//! desktop and web transports.
//!
//! Incoming references come from `get_all_foreign_keys_batch`. Every count is
//! a `SELECT COUNT(*)` run through the driver's `execute_read_only_query`, so
//! nothing is written. Cascades are followed breadth-first to [`MAX_DEPTH`],
//! the whole check is bounded by [`TIMEOUT`] and [`MAX_QUERIES`], and more
//! than [`ROW_CAP`] rows are only checked when the caller asks for it.

mod plan;

use std::time::Duration;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::drivers::driver_trait::DatabaseDriver;
use crate::dump_utils::DumpDialect;
use crate::models::ConnectionParams;
use crate::runtime::RuntimeContext;

use plan::{count_sql, count_value, group_references, incoming, Reference};
pub use plan::{parse_action, DeleteAction, RowIdentity};

/// How many references deep cascades are followed.
pub const MAX_DEPTH: u32 = 3;
/// More selected rows than this are checked only when the caller asks
/// (`force`), since the check then sends long queries.
pub const ROW_CAP: usize = 1_000;
/// At most this many count queries per check.
pub const MAX_QUERIES: usize = 100;
/// The whole check gives up after this long.
pub const TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteImpactRequest {
    pub connection_id: String,
    pub table: String,
    #[serde(default)]
    pub schema: Option<String>,
    #[serde(default)]
    pub database: Option<String>,
    /// The identity of each row to delete, as `delete_record` gets it.
    pub rows: Vec<RowIdentity>,
    /// Check even when there are more than [`ROW_CAP`] rows.
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DeleteImpactStatus {
    /// The references were counted; `entries` lists the ones with rows.
    Checked,
    /// The driver can't report incoming references or their `ON DELETE`
    /// action, or isn't SQL. The delete goes on as before.
    Unsupported,
    /// More than `row_cap` rows and no `force`: nothing was counted.
    TooManyRows,
    /// The check ran longer than `timeout_secs`.
    TimedOut,
}

/// The rows of one referencing table reached through one path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpactEntry {
    pub table: String,
    pub schema: Option<String>,
    pub constraint: String,
    pub columns: Vec<String>,
    /// The table whose deleted rows these rows reference.
    pub via: String,
    /// 1 for rows that reference the selected rows, 2 for rows that
    /// reference those, and so on.
    pub depth: u32,
    pub action: DeleteAction,
    pub rows: u64,
    /// The cascade reaches a table already on its path; it was not followed
    /// further, and `limit_reached` says rows further down were not counted.
    pub cycle: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteImpact {
    pub status: DeleteImpactStatus,
    pub entries: Vec<ImpactEntry>,
    /// A `RESTRICT` or `NO ACTION` reference has rows: the delete will fail.
    pub blocked: bool,
    /// Cascades went deeper than `max_depth`, reached a table already on
    /// their path (`cycle`) that is referenced further, or the query budget
    /// ran out: there can be more rows than `entries` show.
    pub limit_reached: bool,
    pub max_depth: u32,
    pub row_cap: usize,
    pub timeout_secs: u64,
}

impl DeleteImpact {
    fn with_status(status: DeleteImpactStatus) -> Self {
        Self {
            status,
            entries: Vec::new(),
            blocked: false,
            limit_reached: false,
            max_depth: MAX_DEPTH,
            row_cap: ROW_CAP,
            timeout_secs: TIMEOUT.as_secs(),
        }
    }
}

pub async fn check(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    request: DeleteImpactRequest,
) -> Result<DeleteImpact, String> {
    let (driver, params) = super::queries::driver_and_params(
        runtime,
        session_id,
        &request.connection_id,
        request.database.clone(),
    )
    .await?;
    check_with_driver(driver.as_ref(), &params, &request).await
}

pub async fn check_with_driver(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    request: &DeleteImpactRequest,
) -> Result<DeleteImpact, String> {
    check_within(driver, params, request, TIMEOUT).await
}

async fn check_within(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    request: &DeleteImpactRequest,
    timeout: Duration,
) -> Result<DeleteImpact, String> {
    let capabilities = &driver.manifest().capabilities;
    if capabilities.sql_dialect.is_none() {
        return Ok(DeleteImpact::with_status(DeleteImpactStatus::Unsupported));
    }
    super::read_only::validate_support(params, capabilities)?;
    if request.rows.len() > ROW_CAP && !request.force {
        return Ok(DeleteImpact::with_status(DeleteImpactStatus::TooManyRows));
    }
    if request.rows.is_empty() {
        return Ok(DeleteImpact::with_status(DeleteImpactStatus::Checked));
    }
    let schema = request.schema.as_deref().filter(|s| !s.is_empty());

    let work = async {
        let foreign_keys = match driver.get_all_foreign_keys_batch(params, schema).await {
            Ok(foreign_keys) => foreign_keys,
            Err(err) => {
                // Plugins without the method land here too; keep the delete as it was.
                log::warn!("Delete impact: cannot read foreign keys: {err}");
                return Ok(DeleteImpact::with_status(DeleteImpactStatus::Unsupported));
            }
        };
        let references = group_references(&foreign_keys, schema);
        let direct = incoming(&references, &request.table, schema);
        if direct.is_empty() {
            return Ok(DeleteImpact::with_status(DeleteImpactStatus::Checked));
        }
        if direct.iter().all(|reference| !reference.reported) {
            return Ok(DeleteImpact::with_status(DeleteImpactStatus::Unsupported));
        }
        let dialect = DumpDialect::from_capabilities(&params.driver, capabilities);
        count_paths(
            driver,
            params,
            &dialect,
            request,
            schema,
            &references,
            direct,
        )
        .await
    };
    match tokio::time::timeout(timeout, work).await {
        Ok(result) => result,
        Err(_) => Ok(DeleteImpact::with_status(DeleteImpactStatus::TimedOut)),
    }
}

/// Counts every path of references breadth-first, following cascades only.
async fn count_paths(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    dialect: &DumpDialect,
    request: &DeleteImpactRequest,
    schema: Option<&str>,
    references: &[Reference],
    direct: Vec<&Reference>,
) -> Result<DeleteImpact, String> {
    let mut impact = DeleteImpact::with_status(DeleteImpactStatus::Checked);
    let mut level: Vec<Vec<&Reference>> = direct.into_iter().map(|r| vec![r]).collect();
    let mut depth = 1;
    let mut queries = 0;
    'levels: while !level.is_empty() {
        let mut next = Vec::new();
        for path in level {
            if queries == MAX_QUERIES {
                impact.limit_reached = true;
                break 'levels;
            }
            queries += 1;
            let sql = count_sql(dialect, schema, &request.table, &request.rows, &path);
            let result = driver
                .execute_read_only_query(params, &sql, None, 1, schema)
                .await?;
            let rows = count_value(result.rows.first().and_then(|row| row.first()));
            if rows == 0 {
                continue;
            }
            let last = path[path.len() - 1];
            let via = match path.len() {
                1 => request.table.clone(),
                n => path[n - 2].table.clone(),
            };
            let cycle = last.action == DeleteAction::Cascade
                && on_path(schema, &request.table, &path[..path.len() - 1], last);
            impact.entries.push(ImpactEntry {
                table: last.table.clone(),
                schema: last.schema.clone(),
                constraint: last.constraint.clone(),
                columns: last.columns.clone(),
                via,
                depth,
                action: last.action,
                rows,
                cycle,
            });
            if last.action != DeleteAction::Cascade {
                continue;
            }
            let children = incoming(references, &last.table, last.schema.as_deref());
            if children.is_empty() {
                continue;
            }
            // A table already on the path is not followed again, so the rows
            // its cascade reaches further down are not counted: say so, as
            // for the depth limit.
            if cycle || depth >= MAX_DEPTH {
                impact.limit_reached = true;
                continue;
            }
            for child in children {
                let mut longer = path.clone();
                longer.push(child);
                next.push(longer);
            }
        }
        level = next;
        depth += 1;
    }
    impact.blocked = impact
        .entries
        .iter()
        .any(|entry| entry.action == DeleteAction::Block);
    Ok(impact)
}

/// Whether the table of `last` is the target or a table earlier on `path`.
fn on_path(
    target_schema: Option<&str>,
    target: &str,
    path: &[&Reference],
    last: &Reference,
) -> bool {
    let same = |schema: Option<&str>, table: &str| {
        table == last.table
            && match (schema, last.schema.as_deref()) {
                (Some(a), Some(b)) => a == b,
                _ => true,
            }
    };
    same(target_schema, target)
        || path
            .iter()
            .any(|reference| same(reference.schema.as_deref(), &reference.table))
}

#[cfg(test)]
mod tests;
