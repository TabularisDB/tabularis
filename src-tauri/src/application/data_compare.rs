//! "Compare data": the differences between the rows of two tables, on one
//! connection or on two, and a script that makes the target match the source.
//!
//! A comparison only reads. Both sides are read at the same time
//! ([`read`]) and matched in memory by key ([`crate::data_compare::engine`]).
//! The differences stay in this process ([`store`]): the page shows them a
//! part at a time, and the script is written from the values as they were
//! read, never from what was displayed.

mod read;
mod store;

pub use store::{CompareStore, NOT_FOUND};

use super::database_transfers::emit_progress;
use super::delete_impact::{Change, ForeignKeys};
use super::table_transfers::{column_reads, ColumnRead};
use crate::data_compare::engine::{Again, Engine, EngineColumn, Limits, Outcome, Row, Side};
use crate::data_compare::literal::ScriptDialect;
use crate::data_compare::lookup::{KeyColumn, KeyLookup};
use crate::data_compare::model::*;
use crate::data_compare::rules::{
    can_be_key, kind_of, max_length_of, rule_for, scale_of, sqlite_affinity, Rule,
};
use crate::data_compare::script::{build_script, Numbering, ScriptColumn, ScriptTarget};
use crate::data_compare::select::{check_filter, clean_filter, select_sql};
use crate::data_compare::value::Cell;
use crate::drivers::driver_trait::{DatabaseDriver, DriverCapabilities, SqlDialect};
use crate::drivers::sql_syntax::{LiteralStyle, SqlSyntax};
use crate::dump_utils::DumpDialect;
use crate::models::{ConnectionParams, DatabaseSelection, TableColumn};
use crate::runtime::RuntimeContext;
use crate::table_sql::SqlScanRules;
use crate::table_transfer::display_type;
use read::{ReadColumn, Reader};
use std::sync::Arc;
use std::time::{Duration, Instant};
use store::StoredCompare;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

pub const DATA_COMPARE_PROGRESS_EVENT: &str = "data_compare_progress";

const PROGRESS_EVERY: Duration = Duration::from_millis(200);
/// Chunks a side may read ahead of the comparison.
const CHUNKS_AHEAD: usize = 4;
/// How far one side may get ahead of the other before it waits for it, so
/// that matches stay close together and few rows wait in memory.
const MAX_LEAD_ROWS: u64 = 20_000;
/// How long the side ahead waits for each chunk of the other.
const MAX_WAIT: Duration = Duration::from_millis(500);
/// The same once its rows fill half of the memory. Short enough for a server
/// not to give up on the connection nobody reads from.
const MAX_WAIT_FULL: Duration = Duration::from_secs(5);
/// How long it waits in all for a side that has sent nothing yet: on a pool of
/// one connection that one can't start until the other side has finished.
const MAX_WAIT_START: Duration = Duration::from_secs(3);
const MAX_WAIT_START_FULL: Duration = Duration::from_secs(60);
/// Keys looked up with one statement, and their memory.
const LOOKUP_KEYS: usize = 200;
const LOOKUP_BYTES: usize = 32 * 1024;
const MAX_PAGE_ROWS: usize = 1000;
/// Characters of a value in a page, and in the detail of one row.
const PAGE_VALUE_CHARS: usize = 300;
const DETAIL_VALUE_CHARS: usize = 200_000;
/// Longest script returned whole.
const MAX_SCRIPT_BYTES: usize = 64 * 1024 * 1024;

/// One side, resolved.
#[derive(Clone)]
struct Endpoint {
    connection_id: String,
    params: ConnectionParams,
    drv: Arc<dyn DatabaseDriver>,
    dialect: Option<SqlDialect>,
    sql: DumpDialect,
    schema: Option<String>,
    /// Named in the script. See [`database_to_name`].
    script_database: Option<String>,
    table: String,
    filter: Option<String>,
    reader: Reader,
}

impl Endpoint {
    fn schema_arg(&self) -> Option<&str> {
        self.sql.scoped_schema(self.schema.as_deref())
    }

    fn table_ref(&self) -> String {
        self.sql.table_ref(self.schema.as_deref(), &self.table)
    }

    fn script_table_ref(&self) -> String {
        let table = self.table_ref();
        match &self.script_database {
            Some(database) => format!("{}.{table}", self.sql.quote_identifier(database)),
            None => table,
        }
    }

    /// The one that is read, also when the request left it out. `None` when a
    /// plugin has a default of its own that nobody else knows.
    fn database(&self) -> Option<String> {
        let name = self.params.database.primary();
        (!name.is_empty()).then(|| name.to_string())
    }

    fn is_sqlite(&self) -> bool {
        self.dialect == Some(SqlDialect::Sqlite)
    }

    /// The driver has no read it protects, so a function the user calls in the
    /// filter can write.
    fn filter_can_write(&self) -> bool {
        let capabilities = &self.drv.manifest().capabilities;
        self.filter.is_some()
            && self.reader == Reader::Paged
            && !(capabilities.read_only_queries || capabilities.readonly)
    }
}

struct Resolved {
    source: Endpoint,
    target: Endpoint,
    plan: DataComparePlan,
    /// One per pair of `plan.columns`.
    pairs: Vec<Pair>,
    /// Columns in the primary key of each.
    source_pk_size: usize,
    target_pk_size: usize,
}

struct Pair {
    source: ReadColumn,
    target: ReadColumn,
    source_is_pk: bool,
    target_is_pk: bool,
    /// The column of the target.
    column: TableColumn,
}

fn non_empty(value: Option<&String>) -> Option<&str> {
    value.map(String::as_str).filter(|v| !v.trim().is_empty())
}

/// The database a script has to name: on MySQL, the compared one when the saved
/// connection isn't set to it alone. A copied or saved script would otherwise
/// change the table of the same name in whatever database it is run on.
fn database_to_name(
    saved: &DatabaseSelection,
    compared: Option<&str>,
    capabilities: &DriverCapabilities,
) -> Option<String> {
    let compared = compared?;
    let by_name = capabilities.sql_dialect == Some(SqlDialect::Mysql) && !capabilities.schemas;
    let alone = matches!(saved, DatabaseSelection::Single(name) if name == compared);
    (by_name && !alone).then(|| compared.to_string())
}

struct SideRequest<'a> {
    connection_id: &'a str,
    database: Option<&'a String>,
    schema: Option<&'a String>,
    table: &'a str,
    filter: Option<&'a String>,
}

impl DataCompareRequest {
    fn side(&self, side: Side) -> SideRequest<'_> {
        match side {
            Side::Source => SideRequest {
                connection_id: &self.source_connection_id,
                database: self.source_database.as_ref(),
                schema: self.source_schema.as_ref(),
                table: &self.source_table,
                filter: self.source_filter.as_ref(),
            },
            Side::Target => SideRequest {
                connection_id: &self.target_connection_id,
                database: self.target_database.as_ref(),
                schema: self.target_schema.as_ref(),
                table: &self.target_table,
                filter: self.target_filter.as_ref(),
            },
        }
    }
}

async fn resolve_endpoint(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    request: SideRequest<'_>,
) -> Result<Endpoint, String> {
    let (driver, mut params) = super::connections::resolve_saved_connection_params(
        runtime,
        session_id,
        request.connection_id,
    )?;
    let saved_database = params.database.clone();
    if let Some(database) = non_empty(request.database) {
        params.database = DatabaseSelection::Single(database.to_string());
    }
    let drv = crate::drivers::registry::get_connection_driver(&params).await?;
    let capabilities = &drv.manifest().capabilities;
    // A plugin is sent this one while none is selected. The result has to name
    // it: the connection can have another when its rows are asked for.
    if params.database.primary().is_empty() && !drv.manifest().is_builtin {
        let engine = drv.manifest().engine.as_deref();
        let read = crate::plugins::driver::fallback_database(engine, &params);
        if !read.is_empty() {
            params.database = DatabaseSelection::Single(read);
        }
    }
    // The flag of drivers whose tables can't be read with a SELECT.
    if capabilities.table_export == Some(false) {
        return Err(format!(
            "{} tables can't be compared: the driver doesn't read them with SQL",
            drv.manifest().name
        ));
    }
    super::read_only::validate_support(&params, capabilities)?;
    // The web server's access check takes it for the name of a database.
    if !capabilities.schemas && non_empty(request.schema).is_some() {
        return Err(format!(
            "{} has no schemas. Name the database instead of a schema",
            drv.manifest().name
        ));
    }
    let sql = DumpDialect::from_capabilities(&driver, capabilities);
    let reader = match driver.as_str() {
        "mysql" => Reader::Mysql,
        "sqlite" => Reader::Sqlite,
        _ if capabilities.table_copy && sql.postgres => Reader::Copy,
        _ => Reader::Paged,
    };
    let filter = clean_filter(request.filter.map(String::as_str)).map(str::to_string);
    if let Some(filter) = &filter {
        let rules = SqlScanRules::new(&SqlSyntax::resolve(capabilities), &sql);
        check_filter(filter, &rules)?;
    }
    Ok(Endpoint {
        connection_id: request.connection_id.to_string(),
        dialect: capabilities.sql_dialect,
        schema: sql.resolve_schema(non_empty(request.schema)),
        script_database: database_to_name(
            &saved_database,
            Some(params.database.primary()).filter(|name| !name.is_empty()),
            capabilities,
        ),
        table: request.table.to_string(),
        filter,
        reader,
        sql,
        params,
        drv,
    })
}

async fn columns_of(endpoint: &Endpoint) -> Result<Vec<TableColumn>, String> {
    endpoint
        .drv
        .get_columns(&endpoint.params, &endpoint.table, endpoint.schema_arg())
        .await
}

/// Computed by the server from other columns. The PostgreSQL plugin also
/// reports a `GENERATED ALWAYS AS IDENTITY` column as generated, but its
/// numbers are stored, and a script can write them.
fn is_computed(column: &TableColumn) -> bool {
    column.is_generated && !column.is_auto_increment
}

fn same_table(source: &Endpoint, target: &Endpoint) -> bool {
    source.connection_id == target.connection_id
        && source.params.database.primary() == target.params.database.primary()
        && source.schema == target.schema
        && source.table == target.table
}

fn read_column(
    endpoint: &Endpoint,
    column: &TableColumn,
    exported: Option<ColumnRead>,
) -> ReadColumn {
    let kind = kind_of(column, endpoint.dialect);
    ReadColumn {
        name: column.name.clone(),
        kind,
        read: read::column_read(endpoint, kind, exported.unwrap_or(ColumnRead::Value)),
        data_type: column.data_type.clone(),
        scale: scale_of(column, endpoint.dialect),
        nullable: column.is_nullable,
    }
}

/// How a table export reads each column of a built-in driver, by name.
fn exported_reads(endpoint: &Endpoint, columns: &[TableColumn]) -> Vec<(String, ColumnRead)> {
    let driver = match endpoint.reader {
        Reader::Mysql => "mysql",
        Reader::Sqlite => "sqlite",
        Reader::Copy | Reader::Paged => return Vec::new(),
    };
    columns
        .iter()
        .filter(|column| !column.is_generated)
        .map(|column| column.name.clone())
        .zip(column_reads(driver, columns))
        .collect()
}

fn script_support(target: &Endpoint) -> ScriptSupport {
    if target.drv.manifest().capabilities.readonly {
        ScriptSupport::ReadOnlyDriver
    } else if ScriptDialect::new(target.dialect).is_none() {
        ScriptSupport::UnsupportedDialect
    } else if target.params.read_only {
        ScriptSupport::ReadOnlyConnection
    } else {
        ScriptSupport::Available
    }
}

async fn resolve(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    request: &DataCompareRequest,
) -> Result<Resolved, String> {
    let (source, target) = tokio::try_join!(
        resolve_endpoint(runtime, session_id, request.side(Side::Source)),
        resolve_endpoint(runtime, session_id, request.side(Side::Target)),
    )?;
    let (source_columns, target_columns) =
        tokio::try_join!(columns_of(&source), columns_of(&target))?;
    let mut issues = Vec::new();
    if source_columns.is_empty() {
        issues.push(CompareIssue::new("sourceTableNotFound", None));
    }
    if target_columns.is_empty() {
        issues.push(CompareIssue::new("targetTableNotFound", None));
    }
    if same_table(&source, &target) {
        issues.push(CompareIssue::new("sameTable", None));
    }

    let source_reads = exported_reads(&source, &source_columns);
    let target_reads = exported_reads(&target, &target_columns);
    let read_of = |reads: &[(String, ColumnRead)], name: &str| {
        reads.iter().find(|(n, _)| n == name).map(|(_, read)| *read)
    };
    let mut plan = DataComparePlan {
        columns: Vec::new(),
        source_only: Vec::new(),
        target_only: Vec::new(),
        generated: Vec::new(),
        issues,
        warnings: Vec::new(),
        script: script_support(&target),
    };
    let mut pairs: Vec<Pair> = Vec::new();
    let partners = partners(&source_columns, &target_columns);
    for (column, partner) in source_columns.iter().zip(&partners) {
        let Some(other) = partner.map(|index| &target_columns[index]) else {
            plan.source_only.push(column.name.clone());
            continue;
        };
        if is_computed(column) || is_computed(other) {
            plan.generated.push(column.name.clone());
            continue;
        }
        let pair = Pair {
            source: read_column(&source, column, read_of(&source_reads, &column.name)),
            target: read_column(&target, other, read_of(&target_reads, &other.name)),
            source_is_pk: column.is_pk,
            target_is_pk: other.is_pk,
            column: other.clone(),
        };
        plan.columns.push(ComparedColumn {
            source_name: column.name.clone(),
            target_name: other.name.clone(),
            source_type: display_type(column),
            target_type: display_type(other),
            is_key: false,
            ignored: false,
            can_be_key: can_be_key(pair.source.kind) && can_be_key(pair.target.kind),
        });
        pairs.push(pair);
    }
    for (index, column) in target_columns.iter().enumerate() {
        if partners.contains(&Some(index)) {
            continue;
        }
        plan.target_only.push(column.name.clone());
        let needs_value = !column.is_nullable
            && column.default_value.is_none()
            && !column.is_auto_increment
            && !column.is_generated;
        if needs_value && plan.script.can_write() {
            plan.warnings.push(CompareIssue::new(
                "requiredColumnMissing",
                Some(&column.name),
            ));
        }
    }
    for side in [&source, &target] {
        let driver = &side.drv.manifest().name;
        let issue = CompareIssue::new("filterCanWrite", Some(driver));
        if side.filter_can_write() && !plan.warnings.contains(&issue) {
            plan.warnings.push(issue);
        }
    }
    choose_key(request, &pairs, &source_columns, &target_columns, &mut plan);
    let has_tables = !source_columns.is_empty() && !target_columns.is_empty();
    if has_tables && plan.columns.is_empty() {
        plan.issues.push(CompareIssue::new("noCommonColumns", None));
    } else if has_tables && !plan.columns.iter().any(|column| column.is_key) {
        plan.issues.push(CompareIssue::new("noKey", None));
    }
    Ok(Resolved {
        source,
        target,
        plan,
        pairs,
        source_pk_size: source_columns.iter().filter(|c| c.is_pk).count(),
        target_pk_size: target_columns.iter().filter(|c| c.is_pk).count(),
    })
}

/// The target column each source column is compared with: the one of exactly
/// the same name. Of those left over, two names that differ in case alone
/// belong together when no other one does the same.
fn partners(source: &[TableColumn], target: &[TableColumn]) -> Vec<Option<usize>> {
    let exact = |column: &TableColumn| target.iter().position(|other| other.name == column.name);
    let mut found: Vec<Option<usize>> = source.iter().map(exact).collect();
    let taken = found.clone();
    let left = |columns: &[TableColumn], is_left: &dyn Fn(usize) -> bool, name: &str| {
        let same = |i: &usize| is_left(*i) && columns[*i].name.eq_ignore_ascii_case(name);
        let mut same = (0..columns.len()).filter(same);
        same.next().filter(|_| same.next().is_none())
    };
    for (index, column) in source.iter().enumerate() {
        if taken[index].is_some() || left(source, &|i| taken[i].is_none(), &column.name).is_none() {
            continue;
        }
        found[index] = left(target, &|i| !taken.contains(&Some(i)), &column.name);
    }
    found
}

/// The primary key of the target, else of the source, when every column of
/// it is on both sides. Never a guess: a wrong key reports false differences.
fn suggest_key(pairs: &[Pair], source: &[TableColumn], target: &[TableColumn]) -> Vec<usize> {
    let whole = |columns: &[TableColumn], in_key: &dyn Fn(&Pair) -> bool| {
        let found: Vec<usize> = (0..pairs.len()).filter(|&i| in_key(&pairs[i])).collect();
        let size = columns.iter().filter(|column| column.is_pk).count();
        (size > 0 && found.len() == size).then_some(found)
    };
    whole(target, &|pair| pair.target_is_pk)
        .or_else(|| whole(source, &|pair| pair.source_is_pk))
        .unwrap_or_default()
}

fn choose_key(
    request: &DataCompareRequest,
    pairs: &[Pair],
    source_columns: &[TableColumn],
    target_columns: &[TableColumn],
    plan: &mut DataComparePlan,
) {
    if request.key_columns.is_empty() {
        let suggested = suggest_key(pairs, source_columns, target_columns);
        // A part of a key isn't one.
        if suggested
            .iter()
            .all(|&index| plan.columns[index].can_be_key)
        {
            for index in suggested {
                plan.columns[index].is_key = true;
            }
        }
    }
    for name in &request.key_columns {
        match plan.columns.iter_mut().find(|c| c.source_name == *name) {
            Some(column) if column.can_be_key => column.is_key = true,
            Some(_) => plan
                .issues
                .push(CompareIssue::new("unsuitableKey", Some(name))),
            None => plan
                .issues
                .push(CompareIssue::new("keyColumnMissing", Some(name))),
        }
    }
    for column in &mut plan.columns {
        column.ignored = !column.is_key && request.ignored_columns.contains(&column.source_name);
    }
}

/// What a comparison of these two tables would do, without reading a row.
pub async fn plan(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    request: DataCompareRequest,
) -> Result<DataComparePlan, String> {
    Ok(resolve(runtime, session_id, &request).await?.plan)
}

fn issue_message(issue: &CompareIssue) -> String {
    let column = issue.column.as_deref().unwrap_or_default();
    match issue.code {
        "sourceTableNotFound" => "The source table doesn't exist or has no columns".to_string(),
        "targetTableNotFound" => "The target table doesn't exist or has no columns".to_string(),
        "sameTable" => "Source and target are the same table".to_string(),
        "noCommonColumns" => "The two tables have no column in common".to_string(),
        "noKey" => "Choose the columns that identify a row: there is no primary key both tables \
                    share"
            .to_string(),
        "unsuitableKey" => format!("Column \"{column}\" can't identify a row"),
        "keyColumnMissing" => format!("Key column \"{column}\" isn't on both sides"),
        code => code.to_string(),
    }
}

struct Job {
    runtime: RuntimeContext,
    session_id: Option<Uuid>,
    compare_id: String,
    cancel: CancellationToken,
}

pub async fn run(
    runtime: &RuntimeContext,
    store: &Arc<CompareStore>,
    session_id: Option<Uuid>,
    request: DataCompareRequest,
) -> Result<DataCompareResult, String> {
    run_within(runtime, store, session_id, request, Limits::default()).await
}

async fn run_within(
    runtime: &RuntimeContext,
    store: &Arc<CompareStore>,
    session_id: Option<Uuid>,
    request: DataCompareRequest,
    limits: Limits,
) -> Result<DataCompareResult, String> {
    let compare_id = non_empty(request.compare_id.as_ref())
        .ok_or_else(|| "A comparison id is required".to_string())?
        .to_string();
    let started = Instant::now();
    // Registered first: a cancel can arrive while the tables are looked up.
    let running = store.start(session_id, &compare_id)?;
    // Built again here: a plan sent by the caller is never trusted.
    let resolved = tokio::select! {
        _ = running.cancel.cancelled() => None,
        resolved = resolve(runtime, session_id, &request) => Some(resolved?),
    };
    let mut reference = request.reference(&compare_id);
    let Some(resolved) = resolved else {
        return Ok(cancelled(
            reference,
            started,
            Vec::new(),
            ScriptSupport::Available,
        ));
    };
    if let Some(issue) = resolved.plan.issues.first() {
        return Err(issue_message(issue));
    }
    reference.source_database = resolved.source.database();
    reference.target_database = resolved.target.database();
    let job = Job {
        runtime: runtime.clone(),
        session_id,
        compare_id,
        cancel: running.cancel.clone(),
    };
    let columns = resolved.plan.columns.clone();
    let options = request.options;
    let task = tokio::spawn(async move {
        let outcome = compare(&job, &resolved, options, limits).await?;
        let mut warnings = resolved.plan.warnings.clone();
        let mut script = resolved.plan.script;
        let mut target = None;
        if let Some(outcome) = outcome.as_ref().filter(|_| script.can_write()) {
            if outcome.uncertain {
                script = ScriptSupport::UncertainKey;
            } else {
                let found = tokio::select! {
                    _ = job.cancel.cancelled() => SideEffects::default(),
                    found = side_effects(&resolved, outcome) => found,
                };
                target = script_target(&resolved, &found).await;
                warnings.extend(found.warnings);
            }
        }
        Ok::<_, String>((outcome, target, script, warnings, resolved.pairs))
    });
    let (outcome, target, script, mut warnings, pairs) = task
        .await
        .map_err(|error| format!("The comparison failed: {error}"))??;
    let Some(outcome) = outcome else {
        return Ok(cancelled(reference, started, columns, script));
    };
    warnings.extend(partial_values(&outcome, &pairs));
    warnings.extend(inexact_values(&outcome, &pairs));
    let result = DataCompareResult {
        reference: reference.clone(),
        status: CompareStatus::Completed,
        columns,
        counts: outcome.counts,
        kept: outcome.rows.len() as u64,
        changed: changed_per_column(&outcome, pairs.len()),
        duplicate_sample: outcome.duplicate_sample.map(|key| {
            key.iter()
                .map(|cell| {
                    cell.display(PAGE_VALUE_CHARS)
                        .map_or_else(String::new, |v| v.text)
                })
                .collect()
        }),
        warnings,
        script,
        finished_at: chrono::Utc::now(),
        duration_ms: started.elapsed().as_millis() as u64,
    };
    let kept = store.keep(
        &running,
        StoredCompare {
            reference,
            rows: outcome.rows,
            script: target,
        },
    );
    if kept {
        Ok(result)
    } else {
        Ok(cancelled(result.reference, started, result.columns, script))
    }
}

fn cancelled(
    reference: CompareRef,
    started: Instant,
    columns: Vec<ComparedColumn>,
    script: ScriptSupport,
) -> DataCompareResult {
    DataCompareResult {
        reference,
        status: CompareStatus::Cancelled,
        columns,
        counts: CompareCounts::default(),
        kept: 0,
        changed: Vec::new(),
        duplicate_sample: None,
        warnings: Vec::new(),
        script,
        finished_at: chrono::Utc::now(),
        duration_ms: started.elapsed().as_millis() as u64,
    }
}

/// How many of the kept updates each column differs in.
fn changed_per_column(outcome: &Outcome, columns: usize) -> Vec<u64> {
    let mut changed = vec![0; columns];
    for index in outcome.rows.iter().flat_map(|row| row.changed.iter()) {
        changed[*index as usize] += 1;
    }
    changed
}

/// Columns with values the driver sent only in part.
fn partial_values(outcome: &Outcome, pairs: &[Pair]) -> Vec<CompareIssue> {
    let is_partial = |index: usize| {
        let mut cells = outcome
            .rows
            .iter()
            .flat_map(|row| [&row.source, &row.target])
            .flatten()
            .map(|row| &row[index]);
        cells.any(|cell| matches!(cell, Cell::Partial(_)))
    };
    (0..pairs.len())
        .filter(|&index| outcome.equal_in_part.contains(&index) || is_partial(index))
        .map(|index| CompareIssue::new("partialValues", Some(&pairs[index].source.name)))
        .collect()
}

/// One warning for all the columns with values the driver may have changed.
fn inexact_values(outcome: &Outcome, pairs: &[Pair]) -> Option<CompareIssue> {
    let names: Vec<&str> = outcome
        .inexact
        .iter()
        .map(|&index| pairs[index].source.name.as_str())
        .collect();
    (!names.is_empty()).then(|| CompareIssue::new("inexactValues", Some(&names.join(", "))))
}

fn side_sql(
    endpoint: &Endpoint,
    columns: &[&ReadColumn],
    key: &[&ReadColumn],
    in_order: bool,
    filter: Option<&str>,
) -> String {
    let table_ref = endpoint.table_ref();
    let checks = columns.iter().enumerate();
    let items: Vec<String> = columns
        .iter()
        .map(|column| column.expression(endpoint))
        .chain(checks.filter_map(|(index, column)| column.null_check(endpoint, index)))
        .collect();
    let order: Vec<String> = if in_order || endpoint.reader.needs_order() {
        // Qualified: a bare name would mean the item of the same name above,
        // which is the text form of the value.
        let qualify = endpoint.reader != Reader::Paged;
        key.iter()
            .map(|column| {
                let name = endpoint.sql.quote_identifier(&column.name);
                if qualify {
                    format!("{table_ref}.{name}")
                } else {
                    name
                }
            })
            .collect()
    } else {
        Vec::new()
    };
    select_sql(&items, &table_ref, filter, &order)
}

/// A filter is the user's own SQL: the whole statement must read as a query.
async fn check_statement(endpoint: &Endpoint, sql: &str) -> Result<(), String> {
    if endpoint.filter.is_none() {
        return Ok(());
    }
    let kind = super::read_only::classify_query(endpoint.drv.as_ref(), &endpoint.params, sql).await;
    if kind != "select" {
        return Err("The filter may change data, so the tables weren't compared".to_string());
    }
    Ok(())
}

/// One side being read: its rows, and how it ended.
struct Feed {
    side: Side,
    rows: mpsc::Receiver<Vec<Row>>,
    task: tokio::task::JoinHandle<Result<bool, String>>,
    open: bool,
    /// It has its connection, or has sent rows.
    started: bool,
}

impl Feed {
    fn start(
        side: Side,
        endpoint: Arc<Endpoint>,
        sql: String,
        columns: Vec<ReadColumn>,
        cancel: CancellationToken,
    ) -> Self {
        let (out, rows) = mpsc::channel(CHUNKS_AHEAD);
        let task = tokio::spawn(async move {
            read::stream(&endpoint, &sql, &columns, &cancel, out)
                .await
                .map_err(|error| format!("Reading the {} table failed: {error}", side.label()))
        });
        Self {
            side,
            rows,
            task,
            open: true,
            started: false,
        }
    }
}

/// `None` when it was cancelled.
async fn compare(
    job: &Job,
    resolved: &Resolved,
    options: CompareOptions,
    limits: Limits,
) -> Result<Option<Outcome>, String> {
    let columns: Vec<EngineColumn> = resolved
        .plan
        .columns
        .iter()
        .zip(&resolved.pairs)
        .map(|(column, pair)| EngineColumn {
            rule: resolved.rule(pair),
            is_key: column.is_key,
            ignored: column.ignored,
        })
        .collect();
    let mut engine = Engine::new(columns, options, limits);
    // Ends the reads whichever way this function returns.
    let reads = job.cancel.child_token();
    let _end = reads.clone().drop_guard();
    let progress = Progress::new(job);
    let in_pages = read_both(job, resolved, &mut engine, &reads, progress).await?;
    if job.cancel.is_cancelled() {
        return Ok(None);
    }
    check_missing(job, resolved, options, &in_pages, &mut engine, &reads).await?;
    if job.cancel.is_cancelled() {
        return Ok(None);
    }
    tokio::task::spawn_blocking(move || engine.finish())
        .await
        .map(Some)
        .map_err(|error| error.to_string())
}

struct Progress<'a> {
    job: &'a Job,
    last: Option<Instant>,
}

impl<'a> Progress<'a> {
    fn new(job: &'a Job) -> Self {
        Self { job, last: None }
    }

    fn report(&mut self, engine: &Engine, phase: ComparePhase, force: bool) {
        if !force
            && self
                .last
                .is_some_and(|last| last.elapsed() < PROGRESS_EVERY)
        {
            return;
        }
        self.last = Some(Instant::now());
        emit_progress(
            &self.job.runtime,
            self.job.session_id,
            DATA_COMPARE_PROGRESS_EVENT,
            &DataCompareProgress {
                compare_id: self.job.compare_id.clone(),
                phase,
                source_rows: engine.rows(Side::Source),
                target_rows: engine.rows(Side::Target),
                differences: engine.differences(),
            },
        );
    }
}

/// Returns the sides that took more than one page.
async fn read_both(
    job: &Job,
    resolved: &Resolved,
    engine: &mut Engine,
    reads: &CancellationToken,
    mut progress: Progress<'_>,
) -> Result<Vec<Side>, String> {
    progress.report(engine, ComparePhase::Reading, true);
    let mut feeds = Vec::with_capacity(2);
    for (side, endpoint) in [
        (Side::Source, &resolved.source),
        (Side::Target, &resolved.target),
    ] {
        let of = |pair: &Pair| match side {
            Side::Source => pair.source.clone(),
            Side::Target => pair.target.clone(),
        };
        let columns: Vec<ReadColumn> = resolved.pairs.iter().map(of).collect();
        let sql = {
            let all: Vec<&ReadColumn> = columns.iter().collect();
            side_sql(
                endpoint,
                &all,
                &resolved.key(side),
                resolved.key_is_pk(side),
                endpoint.filter.as_deref(),
            )
        };
        check_statement(endpoint, &sql).await?;
        feeds.push(Feed::start(
            side,
            Arc::new(endpoint.clone()),
            sql,
            columns,
            reads.clone(),
        ));
    }
    let mut target = feeds.pop().ok_or("The target can't be read")?;
    let mut source = feeds.pop().ok_or("The source can't be read")?;
    let mut in_pages = Vec::new();
    // Time spent on a side that had sent nothing.
    let mut waited = Duration::ZERO;
    while source.open || target.open {
        let source_first = engine.rows(Side::Source) <= engine.rows(Side::Target);
        let lead = engine
            .rows(Side::Source)
            .abs_diff(engine.rows(Side::Target));
        let (behind, ahead) = if source_first {
            (&mut source, &mut target)
        } else {
            (&mut target, &mut source)
        };
        let full = lead > 0 && engine.waiting_bytes(ahead.side) > engine.limits().bytes / 2;
        let patience = match (behind.started, full) {
            (true, false) => MAX_WAIT,
            (true, true) => MAX_WAIT_FULL,
            (false, false) => MAX_WAIT_START.saturating_sub(waited),
            (false, true) => MAX_WAIT_START_FULL.saturating_sub(waited),
        };
        let wait_for_behind =
            behind.open && ahead.open && (full || lead > MAX_LEAD_ROWS) && !patience.is_zero();
        let started = behind.started;
        let received = tokio::select! {
            biased;
            _ = job.cancel.cancelled() => return Ok(in_pages),
            chunk = behind.rows.recv(), if behind.open => Some((behind, chunk)),
            chunk = ahead.rows.recv(), if ahead.open && !wait_for_behind => Some((ahead, chunk)),
            _ = tokio::time::sleep(patience), if wait_for_behind => None,
        };
        let (feed, chunk) = match received {
            Some(received) => received,
            // The side behind can't keep up, or can't start: read on.
            None => {
                if !started {
                    waited += patience;
                }
                let ahead = if source_first {
                    &mut target
                } else {
                    &mut source
                };
                tokio::select! {
                    _ = job.cancel.cancelled() => return Ok(in_pages),
                    chunk = ahead.rows.recv() => (ahead, chunk),
                }
            }
        };
        feed.started = true;
        let Some(chunk) = chunk else {
            feed.open = false;
            let ended = (&mut feed.task).await;
            if ended.map_err(|error| error.to_string())?? {
                in_pages.push(feed.side);
            }
            continue;
        };
        for row in chunk {
            engine
                .push(feed.side, row)
                .map_err(|error| error.message(engine.limits()))?;
        }
        progress.report(engine, ComparePhase::Reading, false);
        // Matching a chunk takes a while; let other work of the app run.
        tokio::task::yield_now().await;
    }
    progress.report(engine, ComparePhase::Reading, true);
    Ok(in_pages)
}

/// With a filter, a row missing on one side may just be outside it, and so may
/// another row of the target with the same key. A table read in pages may also
/// have rows that were on none of them. Asks such a table for those keys again,
/// without the filter, and takes what it has out of the result.
async fn check_missing(
    job: &Job,
    resolved: &Resolved,
    options: CompareOptions,
    in_pages: &[Side],
    engine: &mut Engine,
    reads: &CancellationToken,
) -> Result<(), String> {
    let mut progress = Progress::new(job);
    for (side, endpoint) in [
        (Side::Source, &resolved.source),
        (Side::Target, &resolved.target),
    ] {
        let filtered = endpoint.filter.is_some();
        let in_pages = in_pages.contains(&side);
        let missing = (filtered || in_pages) && engine.has_unmatched(side.other());
        // Hidden rows of the source are the user's choice, and nothing changes
        // them.
        let repeated = (in_pages || (filtered && side == Side::Target))
            && (engine.has_unmatched(side) || engine.differences() > 0)
            && !resolved.key_finds_one_row(side).await;
        if !(missing || repeated) {
            continue;
        }
        progress.report(engine, ComparePhase::CheckingMissing, true);
        let again = Again { filtered, repeated };
        if endpoint.reader != Reader::Paged {
            read_keys_again(job, resolved, side, again, engine, reads).await?;
        } else if engine.is_certain() {
            let search = Search {
                job,
                resolved,
                side,
                options,
            };
            if !search.run(engine, missing, again, &mut progress).await {
                engine.doubt();
            }
        }
        if job.cancel.is_cancelled() {
            break;
        }
    }
    Ok(())
}

/// Reads every key of a side again, in one statement. The keys aren't kept, so
/// the table can have any size.
async fn read_keys_again(
    job: &Job,
    resolved: &Resolved,
    side: Side,
    again: Again,
    engine: &mut Engine,
    reads: &CancellationToken,
) -> Result<(), String> {
    let endpoint = resolved.endpoint(side);
    let key = resolved.key(side);
    let sql = side_sql(endpoint, &key, &key, false, None);
    let mut feed = Feed::start(
        side,
        Arc::new(endpoint.clone()),
        sql,
        key.into_iter().cloned().collect(),
        reads.clone(),
    );
    while let Some(chunk) = tokio::select! {
        _ = job.cancel.cancelled() => return Ok(()),
        chunk = feed.rows.recv() => chunk,
    } {
        for key in chunk {
            engine.read_again(side, &key, again);
        }
        tokio::task::yield_now().await;
    }
    feed.task.await.map_err(|error| error.to_string())??;
    Ok(())
}

/// Looks keys up in a table that is read in pages. Paging through it again
/// could miss the same rows again.
struct Search<'a> {
    job: &'a Job,
    resolved: &'a Resolved,
    side: Side,
    options: CompareOptions,
}

impl Search<'_> {
    /// `false` when it can't tell whether the table has them. A row that isn't
    /// found may be deleted from the other table, so any doubt counts.
    async fn run(
        &self,
        engine: &mut Engine,
        missing: bool,
        again: Again,
        progress: &mut Progress<'_>,
    ) -> bool {
        let Some(lookup) = self.lookup().await else {
            return false;
        };
        let keys = engine.keys_to_look_up(self.side, missing, again.repeated);
        let mut batch = Vec::new();
        let mut bytes = 0;
        for (index, at) in keys.iter().enumerate() {
            if let Some(key) = engine.key_at(*at, self.side) {
                bytes += key.iter().map(|cell| cell.size()).sum::<usize>();
                batch.push(key);
            }
            let full = batch.len() >= LOOKUP_KEYS || bytes >= LOOKUP_BYTES;
            if batch.is_empty() || !(full || index + 1 == keys.len()) {
                continue;
            }
            let found = tokio::select! {
                _ = self.job.cancel.cancelled() => return true,
                found = self.find(&lookup, engine, &batch) => found,
            };
            let Some(found) = found else {
                return false;
            };
            engine.looked_up(self.side, &batch, &found, again);
            batch.clear();
            bytes = 0;
            progress.report(engine, ComparePhase::CheckingMissing, false);
        }
        true
    }

    async fn lookup(&self) -> Option<KeyLookup> {
        let endpoint = self.resolved.endpoint(self.side);
        let session = match ScriptDialect::new(endpoint.dialect) {
            Some(ScriptDialect::Mysql) => MysqlSession::of(endpoint).await,
            _ => MysqlSession::default(),
        };
        let key = self.resolved.key(self.side);
        let other = self.resolved.key(self.side.other());
        let columns = key.into_iter().zip(other).map(|(column, other)| KeyColumn {
            name: column.name.clone(),
            kind: column.kind,
            other: other.kind,
        });
        KeyLookup::new(
            endpoint.dialect,
            self.resolved.both_sqlite(),
            session.literals(endpoint),
            columns.collect(),
            self.options,
        )
    }

    /// The rows of the table with one of these keys. It has to find a key the
    /// table is known to have as well: a driver could read a literal in a way of
    /// its own, and find nothing.
    async fn find(
        &self,
        lookup: &KeyLookup,
        engine: &mut Engine,
        keys: &[Vec<Cell>],
    ) -> Option<Vec<Row>> {
        let (first, later) = engine.known_keys(self.side)?.clone();
        let mut asked = keys.to_vec();
        asked.extend([first.clone(), later.clone()]);
        let endpoint = self.resolved.endpoint(self.side);
        let key = self.resolved.key(self.side);
        let condition = lookup.condition(&asked)?;
        let sql = side_sql(endpoint, &key, &key, false, Some(&condition));
        let columns: Vec<ReadColumn> = key.into_iter().cloned().collect();
        let found = match read::find(endpoint, &sql, &columns).await {
            Ok(found) => found?,
            Err(error) => {
                log::warn!("Data compare: keys can't be looked up: {error}");
                return None;
            }
        };
        let works = engine.is_among(&first, &found) || engine.is_among(&later, &found);
        works.then_some(found)
    }
}

impl Resolved {
    fn endpoint(&self, side: Side) -> &Endpoint {
        match side {
            Side::Source => &self.source,
            Side::Target => &self.target,
        }
    }

    fn both_sqlite(&self) -> bool {
        self.source.is_sqlite() && self.target.is_sqlite()
    }

    fn rule(&self, pair: &Pair) -> Rule {
        rule_for(pair.source.kind, pair.target.kind, self.both_sqlite())
    }

    fn key_is_whole_pk(&self, side: Side) -> bool {
        let size = match side {
            Side::Source => self.source_pk_size,
            Side::Target => self.target_pk_size,
        };
        self.key_is_pk(side) && self.key_pairs().count() == size
    }

    /// Whether `=` on the key finds one row of this side at most.
    async fn key_finds_one_row(&self, side: Side) -> bool {
        self.key_is_whole_pk(side) && !has_children(self.endpoint(side)).await
    }

    fn key(&self, side: Side) -> Vec<&ReadColumn> {
        self.key_pairs()
            .map(|pair| match side {
                Side::Source => &pair.source,
                Side::Target => &pair.target,
            })
            .collect()
    }

    fn key_pairs(&self) -> impl Iterator<Item = &Pair> {
        self.plan
            .columns
            .iter()
            .zip(&self.pairs)
            .filter(|(column, _)| column.is_key)
            .map(|(_, pair)| pair)
    }

    /// Reading in key order is free when an index has it.
    fn key_is_pk(&self, side: Side) -> bool {
        self.key_pairs().all(|pair| match side {
            Side::Source => pair.source_is_pk,
            Side::Target => pair.target_is_pk,
        })
    }
}

/// A declared type without the schema of its table: `a.pair` and `b.pair` are
/// the same type of two copies of a schema.
fn own_type<'a>(endpoint: &Endpoint, declared: &'a str) -> &'a str {
    let Some(schema) = endpoint.schema.as_deref() else {
        return declared;
    };
    [schema, &endpoint.sql.quote_identifier(schema)]
        .into_iter()
        .find_map(|name| declared.strip_prefix(name)?.strip_prefix('.'))
        .unwrap_or(declared)
}

/// Everything the script needs to know about the target, read while the
/// connection is at hand.
async fn script_target(resolved: &Resolved, effects: &SideEffects) -> Option<ScriptTarget> {
    let target = &resolved.target;
    let dialect = ScriptDialect::new(target.dialect)?;
    let numbered = resolved.pairs.iter().any(|p| p.column.is_auto_increment);
    let always = if dialect == ScriptDialect::Postgres && numbered {
        always_identity(target).await
    } else {
        Vec::new()
    };
    let columns: Vec<ScriptColumn> = resolved
        .plan
        .columns
        .iter()
        .zip(&resolved.pairs)
        .map(|(column, pair)| ScriptColumn {
            name: pair.target.name.clone(),
            kind: pair.target.kind,
            data_type: pair.column.data_type.clone(),
            declared: column.target_type.to_ascii_lowercase(),
            same_type: resolved.source.dialect == target.dialect
                && own_type(&resolved.source, &column.source_type)
                    .eq_ignore_ascii_case(own_type(target, &column.target_type)),
            nullable: pair.column.is_nullable && !is_rowid(target, &pair.column),
            affinity: sqlite_affinity(&pair.column),
            rule: resolved.rule(pair),
            is_key: column.is_key,
            insert: !(column.ignored && pair.column.is_auto_increment),
            numbering: match &pair.column {
                column if !column.is_auto_increment => Numbering::No,
                column if always.contains(&column.name) => Numbering::Always,
                _ => Numbering::ByDefault,
            },
            scale: scale_of(&pair.column, target.dialect),
            max_length: max_length_of(&pair.column, target.dialect),
            on_update: pair.column.on_update.is_some() && !column.ignored,
            keeps_updates: effects.keeps_updates.contains(&column.target_name),
        })
        .collect();
    let session = match dialect {
        ScriptDialect::Mysql => MysqlSession::of(target).await,
        _ => MysqlSession::default(),
    };
    Some(ScriptTarget {
        dialect,
        sql: session.literals(target),
        table_ref: target.script_table_ref(),
        columns,
        exact_keys: !resolved.key_is_whole_pk(Side::Target),
        keeps_deletes: effects.keeps_deletes,
        lenient: session.lenient,
    })
}

/// SQLite's `INTEGER PRIMARY KEY`: a `NULL` gets it the next number.
fn is_rowid(endpoint: &Endpoint, column: &TableColumn) -> bool {
    endpoint.is_sqlite() && column.is_pk && column.data_type.trim().eq_ignore_ascii_case("integer")
}

/// What the statements of the script would change through foreign keys,
/// besides the rows they name.
#[derive(Default)]
struct SideEffects {
    /// A delete may change rows of the target that the comparison would keep.
    keeps_deletes: bool,
    /// So may a new value in one of these columns of the target.
    keeps_updates: Vec<String>,
    warnings: Vec<CompareIssue>,
}

async fn side_effects(resolved: &Resolved, outcome: &Outcome) -> SideEffects {
    let mut effects = SideEffects::default();
    let changed = changed_per_column(outcome, resolved.pairs.len());
    let changed = resolved.pairs.iter().zip(changed).filter(|(_, n)| *n > 0);
    let changed: Vec<&Pair> = changed.map(|(pair, _)| pair).collect();
    let deletes = outcome.counts.delete > 0;
    if !deletes && changed.is_empty() {
        return effects;
    }
    let target = &resolved.target;
    let (drv, params) = (target.drv.as_ref(), &target.params);
    let keys = ForeignKeys::load(drv, params, &target.table, target.schema_arg()).await;
    if deletes {
        let reach = keys.reach(Change::Delete);
        let unknown = reach.unknown || !keys.complete;
        effects.keeps_deletes = reach.itself || unknown;
        let others = reach.others.join(", ");
        effects.warnings.extend(match reach {
            _ if reach.itself => Some(CompareIssue::new("deletesLeftOut", None)),
            _ if unknown => Some(CompareIssue::new("deletesUnknown", None)),
            _ if others.is_empty() => None,
            _ => Some(CompareIssue::new("deletesReach", Some(&others))),
        });
    }
    let mut others = Vec::new();
    let mut unchecked = false;
    for pair in changed {
        let name = &pair.target.name;
        let reach = keys.reach(Change::Update(vec![name.clone()]));
        // Where a foreign key is missing, only the primary key is taken to be
        // one that rows refer to: any other column is a rare choice.
        let unknown = reach.unknown || (!keys.complete && pair.target_is_pk);
        if reach.itself || unknown {
            effects.keeps_updates.push(name.clone());
            let issue = CompareIssue::new("updatesLeftOut", Some(name));
            effects.warnings.push(issue);
        } else {
            unchecked |= !keys.complete;
            others.extend(reach.others);
        }
    }
    if unchecked {
        let issue = CompareIssue::new("updatesUnknown", None);
        effects.warnings.push(issue);
    }
    others.sort();
    others.dedup();
    if !others.is_empty() {
        let issue = CompareIssue::new("updatesReach", Some(&others.join(", ")));
        effects.warnings.push(issue);
    }
    effects
}

/// How a connection to MySQL reads and stores what it is given.
#[derive(Default)]
struct MysqlSession {
    /// A backslash is itself.
    no_backslash_escapes: bool,
    /// A value that doesn't fit is changed, not refused.
    lenient: bool,
}

impl MysqlSession {
    async fn of(endpoint: &Endpoint) -> Self {
        let sql = &endpoint.sql;
        let in_database = match endpoint.params.database.primary() {
            "" => "DATABASE()".to_string(),
            database => sql.escape_string(database),
        };
        let query = format!(
            "SELECT @@session.sql_mode, (SELECT ENGINE FROM information_schema.TABLES \
             WHERE TABLE_SCHEMA = {in_database} AND TABLE_NAME = {})",
            sql.escape_string(&endpoint.table)
        );
        let found = endpoint
            .drv
            .execute_read_only_query(&endpoint.params, &query, None, 1, None)
            .await;
        let row = found.ok().and_then(|result| result.rows.into_iter().next());
        // An engine that only speaks the dialect may have no modes to set.
        let Some(row) = row else {
            return Self::default();
        };
        let text = |index: usize| row.get(index).and_then(|v| v.as_str()).unwrap_or_default();
        let has = |mode: &str| text(0).split(',').any(|m| m == mode);
        // Without transactions, the second row of an `INSERT` is changed even
        // in `STRICT_TRANS_TABLES`.
        let refuses = has("STRICT_ALL_TABLES")
            || (has("STRICT_TRANS_TABLES") && text(1).eq_ignore_ascii_case("InnoDB"));
        Self {
            no_backslash_escapes: has("NO_BACKSLASH_ESCAPES"),
            lenient: !refuses,
        }
    }

    /// How a text is written for it.
    fn literals(&self, endpoint: &Endpoint) -> DumpDialect {
        let mut sql = endpoint.sql.clone();
        if self.no_backslash_escapes {
            sql.string_escape = LiteralStyle::Standard;
        }
        sql
    }
}

/// Whether a PostgreSQL table has others that inherit from it. A primary key
/// doesn't cover their rows, and every statement on the table does. When it
/// can't be told, it might: the answer only decides whether to look.
async fn has_children(endpoint: &Endpoint) -> bool {
    if endpoint.dialect != Some(SqlDialect::Postgres) {
        return false;
    }
    let sql = format!(
        "SELECT count(*) FROM pg_inherits JOIN pg_class ON pg_class.oid = inhparent \
         JOIN pg_namespace ON pg_namespace.oid = relnamespace \
         WHERE relkind = 'r' AND nspname = {} AND relname = {}",
        endpoint
            .sql
            .escape_string(endpoint.schema.as_deref().unwrap_or("public")),
        endpoint.sql.escape_string(&endpoint.table)
    );
    let found = endpoint
        .drv
        .execute_read_only_query(&endpoint.params, &sql, None, 1, endpoint.schema_arg())
        .await;
    let count = found.ok().and_then(|result| {
        let value = result.rows.first()?.first()?.clone();
        value.as_i64().or_else(|| value.as_str()?.parse().ok())
    });
    count != Some(0)
}

/// The columns PostgreSQL refuses explicit values for unless the statement
/// says `OVERRIDING SYSTEM VALUE`. An engine that only speaks the dialect may
/// not know the catalog column, and then doesn't need it.
async fn always_identity(target: &Endpoint) -> Vec<String> {
    let sql = format!(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = {} \
         AND table_name = {} AND identity_generation = 'ALWAYS'",
        target
            .sql
            .escape_string(target.schema.as_deref().unwrap_or("public")),
        target.sql.escape_string(&target.table)
    );
    let found = target
        .drv
        .execute_read_only_query(&target.params, &sql, None, 1, target.schema_arg())
        .await;
    found.map_or_else(
        |_| Vec::new(),
        |result| {
            result
                .rows
                .iter()
                .filter_map(|row| Some(row.first()?.as_str()?.to_string()))
                .collect()
        },
    )
}

fn display_row(id: usize, row: &crate::data_compare::engine::DiffRow, limit: usize) -> CompareRow {
    let cells = |row: &Option<Row>| {
        row.as_deref()
            .map(|cells| cells.iter().map(|cell| cell.display(limit)).collect())
    };
    CompareRow {
        id: id as u32,
        kind: row.kind,
        source: cells(&row.source),
        target: cells(&row.target),
        changed: row.changed.to_vec(),
    }
}

/// A page of the differences of these kinds, in key order.
pub fn rows(
    store: &CompareStore,
    session_id: Option<Uuid>,
    request: &CompareRowsRequest,
) -> Result<CompareRowsPage, String> {
    let compare = store.get(session_id, &request.compare)?;
    let matching = || {
        compare
            .rows
            .iter()
            .enumerate()
            .filter(|(_, row)| request.kinds.contains(&row.kind))
    };
    Ok(CompareRowsPage {
        total: matching().count(),
        rows: matching()
            .skip(request.offset)
            .take(request.limit.min(MAX_PAGE_ROWS))
            .map(|(id, row)| display_row(id, row, PAGE_VALUE_CHARS))
            .collect(),
    })
}

/// One difference with its values in full.
pub fn row(
    store: &CompareStore,
    session_id: Option<Uuid>,
    request: &CompareRowRequest,
) -> Result<CompareRow, String> {
    let compare = store.get(session_id, &request.compare)?;
    compare
        .rows
        .get(request.id as usize)
        .map(|row| display_row(request.id as usize, row, DETAIL_VALUE_CHARS))
        .ok_or_else(|| NOT_FOUND.to_string())
}

/// The script for the selected differences. It is never run here.
pub async fn script(
    store: &CompareStore,
    session_id: Option<Uuid>,
    request: CompareScriptRequest,
) -> Result<CompareScript, String> {
    let compare = store.get(session_id, &request.compare)?;
    tokio::task::spawn_blocking(move || {
        let target = compare
            .script
            .as_ref()
            .ok_or_else(|| "No script can be written for this target".to_string())?;
        let max_bytes = request.max_bytes.unwrap_or(MAX_SCRIPT_BYTES);
        let script = build_script(
            target,
            &compare.rows,
            &request.selection,
            request.transaction,
            max_bytes.min(MAX_SCRIPT_BYTES),
        );
        if script.cut && request.max_bytes.is_none() {
            return Err(format!(
                "The script is larger than {} MB. Select fewer rows, or compare a part of the \
                 tables with a filter",
                MAX_SCRIPT_BYTES / (1024 * 1024)
            ));
        }
        Ok(script)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests;
