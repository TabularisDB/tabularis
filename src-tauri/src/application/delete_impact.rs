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

use crate::drivers::driver_trait::{DatabaseDriver, SqlDialect};
use crate::dump_utils::DumpDialect;
use crate::models::ConnectionParams;
use crate::runtime::RuntimeContext;

use plan::{count_sql, count_value, group_references, incoming, NameRule, Reference};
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
    /// The foreign keys of some schemas could not be read, so references
    /// from tables there are missing: `entries` can miss rows.
    pub incomplete: bool,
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
            incomplete: false,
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
    // `_admitted` keeps an unlocked read-only grant counted until the check ends.
    let (driver, params, _admitted) = super::queries::driver_and_params(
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

    let dialect = DumpDialect::from_capabilities(&params.driver, capabilities);
    let rule = NameRule::for_dialect(capabilities.sql_dialect);
    // SQLite and PostgreSQL let a statement delete a row that references
    // itself through a RESTRICT or NO ACTION key. MySQL's InnoDB refuses it,
    // and other dialects are not known to allow it.
    let self_row_never_blocks = matches!(
        capabilities.sql_dialect,
        Some(SqlDialect::Sqlite | SqlDialect::Postgres)
    );

    let work = async {
        let Some((references, incomplete)) =
            load_references(driver, params, &dialect, schema, rule).await
        else {
            return Ok(DeleteImpact::with_status(DeleteImpactStatus::Unsupported));
        };
        let direct = incoming(&references, &request.table, schema, rule);
        if direct.is_empty() {
            let mut impact = DeleteImpact::with_status(DeleteImpactStatus::Checked);
            impact.incomplete = incomplete;
            return Ok(impact);
        }
        if direct.iter().all(|reference| !reference.reported) {
            return Ok(DeleteImpact::with_status(DeleteImpactStatus::Unsupported));
        }
        let mut impact = count_paths(
            driver,
            params,
            &dialect,
            request,
            schema,
            rule,
            &references,
            direct,
            self_row_never_blocks,
        )
        .await?;
        impact.incomplete = incomplete;
        Ok(impact)
    };
    match tokio::time::timeout(timeout, work).await {
        Ok(result) => result,
        Err(_) => Ok(DeleteImpact::with_status(DeleteImpactStatus::TimedOut)),
    }
}

/// Reads the references of the target's schema and, on a driver with
/// schemas, of every other schema too, since a table elsewhere can reference
/// the target or a table a cascade reaches. Returns `None` when the target's
/// own schema can't be read (plugins without the method land here; the delete
/// goes on as it was), and whether another schema could not be read.
async fn load_references(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    dialect: &DumpDialect,
    schema: Option<&str>,
    rule: NameRule,
) -> Option<(Vec<Reference>, bool)> {
    let own = match driver.get_all_foreign_keys_batch(params, schema).await {
        Ok(foreign_keys) => foreign_keys,
        Err(err) => {
            log::warn!("Delete impact: cannot read foreign keys: {err}");
            return None;
        }
    };
    let mut references = group_references(&own, schema);
    let Some(schema) = schema.filter(|_| dialect.schema_qualified || dialect.postgres) else {
        return Some((references, false));
    };
    let others = match driver.get_schemas(params).await {
        Ok(schemas) => schemas,
        Err(err) => {
            log::warn!("Delete impact: cannot list schemas: {err}");
            return Some((references, true));
        }
    };
    let mut incomplete = false;
    for other in others.iter().filter(|other| !rule.same(other, schema)) {
        match driver.get_all_foreign_keys_batch(params, Some(other)).await {
            Ok(foreign_keys) => {
                references.extend(group_references(&foreign_keys, Some(other)));
            }
            Err(err) => {
                log::warn!("Delete impact: cannot read foreign keys of {other}: {err}");
                incomplete = true;
            }
        }
    }
    Some((references, incomplete))
}

/// What a statement does to a row that others refer to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Change {
    Delete,
    /// Of these columns.
    Update(Vec<String>),
}

/// The rows a statement on a table can change besides its own, by the rules
/// of the foreign keys that lead to it, however many tables away.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Reach {
    /// Others of the same table: they refer to the changed one, directly or
    /// through another table.
    pub itself: bool,
    /// The names of the other tables, sorted.
    pub others: Vec<String>,
    /// The driver doesn't say what one of the keys does. Any row may change.
    pub unknown: bool,
}

/// The foreign keys that can lead to a table.
pub(crate) struct ForeignKeys {
    references: Vec<Reference>,
    /// None is missing. Otherwise the reach is only what is known of it.
    pub complete: bool,
    table: String,
    schema: Option<String>,
    rule: NameRule,
}

impl ForeignKeys {
    /// No row is read, and nothing is counted.
    pub(crate) async fn load(
        driver: &dyn DatabaseDriver,
        params: &ConnectionParams,
        table: &str,
        schema: Option<&str>,
    ) -> Self {
        let capabilities = &driver.manifest().capabilities;
        let dialect = DumpDialect::from_capabilities(&params.driver, capabilities);
        let mysql = capabilities.sql_dialect == Some(SqlDialect::Mysql) && !capabilities.schemas;
        let (schema, rule) = if mysql {
            // Some servers report the name a key refers to in lower case.
            let database = Some(params.database.primary()).filter(|name| !name.is_empty());
            (database, NameRule::AsciiCaseInsensitive)
        } else {
            (schema, NameRule::for_dialect(capabilities.sql_dialect))
        };
        let load = async {
            match schema.filter(|_| mysql) {
                Some(database) => load_databases(driver, params, database, rule).await,
                None => load_references(driver, params, &dialect, schema, rule).await,
            }
        };
        let loaded = tokio::time::timeout(TIMEOUT, load).await.ok().flatten();
        let (references, incomplete) = loaded.unwrap_or((Vec::new(), true));
        Self {
            references,
            complete: !incomplete,
            table: table.to_string(),
            schema: schema.map(str::to_string),
            rule,
        }
    }

    pub(crate) fn reach(&self, change: Change) -> Reach {
        let (table, schema) = (self.table.as_str(), self.schema.as_deref());
        reach_of(&self.references, table, schema, self.rule, change)
    }
}

/// The references of a MySQL database, and of every other one that has a key
/// into it, directly or through a third. The names stand for schemas.
///
/// Servers differ in whether `app` and `APP` are one database, and some report
/// a key from one to the other as a key inside the first. So both are read, and
/// a key into either counts for both: that can only find too much.
async fn load_databases(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    database: &str,
    rule: NameRule,
) -> Option<(Vec<Reference>, bool)> {
    // No DISTINCT: to some servers `app` to `APP` is the same as `APP` to `app`.
    const BETWEEN_DATABASES: &str = "SELECT CONSTRAINT_SCHEMA, UNIQUE_CONSTRAINT_SCHEMA \
         FROM information_schema.REFERENTIAL_CONSTRAINTS \
         WHERE BINARY CONSTRAINT_SCHEMA <> BINARY UNIQUE_CONSTRAINT_SCHEMA";
    let own = driver.get_all_foreign_keys_batch(params, None).await.ok()?;
    let mut references = group_references(&own, Some(database));
    let found = driver
        .execute_read_only_query(params, BETWEEN_DATABASES, None, 1, None)
        .await;
    let Ok(found) = found else {
        return Some((references, true));
    };
    let name = |row: &[serde_json::Value], at: usize| Some(row.get(at)?.as_str()?.to_string());
    let links: Option<Vec<(String, String)>> = found
        .rows
        .iter()
        .map(|row| Some((name(row, 0)?, name(row, 1)?)))
        .collect();
    let Some(links) = links else {
        return Some((references, true));
    };
    let mut databases = vec![database.to_string()];
    let mut next = 0;
    while let Some(referenced) = databases.get(next).cloned() {
        next += 1;
        for (from, to) in &links {
            if databases.contains(from) || !rule.same(to, &referenced) {
                continue;
            }
            let keys = driver.get_all_foreign_keys_batch(params, Some(from)).await;
            let Ok(keys) = keys else {
                return Some((references, true));
            };
            references.extend(group_references(&keys, Some(from)));
            databases.push(from.clone());
        }
    }
    Some((references, false))
}

fn reach_of(
    references: &[Reference],
    table: &str,
    schema: Option<&str>,
    rule: NameRule,
    change: Change,
) -> Reach {
    let mut reach = Reach::default();
    let mut followed: Vec<(&str, Option<&str>, Change)> = vec![(table, schema, change)];
    let mut next = 0;
    while let Some((parent, parent_schema, change)) = followed.get(next).cloned() {
        next += 1;
        for reference in incoming(references, parent, parent_schema, rule) {
            let action = match &change {
                Change::Delete => reference.action,
                Change::Update(columns) if refers_to(reference, columns) => reference.on_update,
                Change::Update(_) => continue,
            };
            let change = match action {
                // Neither statement gets past a row it would have to change.
                DeleteAction::Block => continue,
                DeleteAction::Unknown => {
                    reach.unknown = true;
                    continue;
                }
                DeleteAction::Cascade if change == Change::Delete => Change::Delete,
                _ => Change::Update(reference.columns.clone()),
            };
            let (child, child_schema) = (reference.table.as_str(), reference.schema.as_deref());
            if rule.same(child, table) && rule.same_schema(child_schema, schema) {
                reach.itself = true;
                continue;
            }
            let name = match child_schema {
                Some(other) if !rule.same_schema(child_schema, schema) => {
                    format!("{other}.{child}")
                }
                _ => child.to_string(),
            };
            if !reach.others.contains(&name) {
                reach.others.push(name);
            }
            let known = followed.iter().any(|(name, s, c)| {
                rule.same(name, child) && rule.same_schema(*s, child_schema) && *c == change
            });
            if !known {
                followed.push((child, child_schema, change));
            }
        }
    }
    reach.others.sort();
    reach
}

/// Whether `reference` points at one of `columns`. SQLite reports no name when
/// it points at the primary key without saying so.
fn refers_to(reference: &Reference, columns: &[String]) -> bool {
    let mut own = reference.ref_columns.iter();
    own.any(|own| own.is_empty() || columns.iter().any(|name| name.eq_ignore_ascii_case(own)))
}

/// Counts every path of references breadth-first, following cascades only.
async fn count_paths(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    dialect: &DumpDialect,
    request: &DeleteImpactRequest,
    schema: Option<&str>,
    rule: NameRule,
    references: &[Reference],
    direct: Vec<&Reference>,
    self_row_never_blocks: bool,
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
            let last = path[path.len() - 1];
            // A selected row that references itself is deleted by its own
            // statement: it is not a cascade, SET NULL or SET DEFAULT target,
            // and blocks only where the database checks it row by row.
            let skip_self = path.len() == 1
                && rule.same(&last.table, &request.table)
                && rule.same_schema(last.schema.as_deref(), schema)
                && match last.action {
                    DeleteAction::Block => self_row_never_blocks,
                    DeleteAction::Unknown => false,
                    _ => true,
                };
            let sql = count_sql(
                dialect,
                schema,
                &request.table,
                &request.rows,
                &path,
                skip_self,
            );
            let result = driver
                .execute_read_only_query(params, &sql, None, 1, schema)
                .await?;
            let rows = count_value(result.rows.first().and_then(|row| row.first()));
            if rows == 0 {
                continue;
            }
            let via = match path.len() {
                1 => request.table.clone(),
                n => path[n - 2].table.clone(),
            };
            let cycle = last.action == DeleteAction::Cascade
                && on_path(rule, schema, &request.table, &path[..path.len() - 1], last);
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
            let children = incoming(references, &last.table, last.schema.as_deref(), rule);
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
    rule: NameRule,
    target_schema: Option<&str>,
    target: &str,
    path: &[&Reference],
    last: &Reference,
) -> bool {
    let same = |schema: Option<&str>, table: &str| {
        rule.same(table, &last.table) && rule.same_schema(schema, last.schema.as_deref())
    };
    same(target_schema, target)
        || path
            .iter()
            .any(|reference| same(reference.schema.as_deref(), &reference.table))
}

#[cfg(test)]
mod tests;
