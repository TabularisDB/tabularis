use crate::application::import_row_modes::{self, Batch, RowMode};
use crate::drivers::common::quote_identifier;
use crate::drivers::driver_trait::SqlDialect;
use crate::drivers::sql_syntax::{quote_string_literal, BooleanLiterals, LiteralStyle, SqlSyntax};
use crate::models::TableColumn;
use crate::{drivers::driver_trait::DatabaseDriver, models::ColumnDefinition};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Deserialize, Debug)]
pub struct ClipboardImportRequest {
    pub connection_id: String,
    pub table_name: String,
    pub schema: Option<String>,
    pub columns: Vec<ColumnDefinition>,
    pub rows: Vec<Vec<Option<String>>>,
    pub create_table: bool,
    pub if_exists: IfExistsStrategy,
    /// Columns to add to an existing table via `ALTER TABLE ADD COLUMN` before
    /// inserting rows. Only applied when `create_table` is false.
    #[serde(default)]
    pub add_columns: Vec<ColumnDefinition>,
    /// What to do with rows whose key exists. Anything but `insert` needs an
    /// existing table (`create_table` false, or `if_exists` append).
    #[serde(default)]
    pub row_mode: RowMode,
    /// The primary or unique key that `row_mode` matches rows by.
    #[serde(default)]
    pub key_columns: Vec<String>,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "snake_case")]
pub enum IfExistsStrategy {
    Fail,
    Append,
    Replace,
}

#[derive(Serialize, Debug)]
pub struct ClipboardImportResult {
    pub rows_inserted: usize,
    pub rows_updated: usize,
    pub rows_skipped: usize,
    pub table_created: bool,
}

/// Quotes a string literal in the driver's declared literal style. A driver
/// whose `sql_syntax` declares `string_escape: "backslash"` (no doubled-quote
/// escape, no raw newlines in a literal) gets backslash escapes; every other
/// driver doubles the quote.
///
/// MySQL text with a backslash or NUL becomes `_utf8mb4 X'<hex>'`, which reads
/// the same with or without `NO_BACKSLASH_ESCAPES`, like
/// `quoteSqlStringAnyMode` in the frontend.
fn escape_sql_string(s: &str, style: LiteralStyle) -> String {
    match style {
        LiteralStyle::Mysql if s.contains(['\\', '\0']) => utf8_hex_literal(s),
        LiteralStyle::Backslash => quote_string_literal(s, style),
        LiteralStyle::Standard | LiteralStyle::Mysql => {
            quote_string_literal(s, LiteralStyle::Standard)
        }
    }
}

fn utf8_hex_literal(s: &str) -> String {
    let hex: String = s.bytes().map(|b| format!("{b:02x}")).collect();
    format!("_utf8mb4 X'{hex}'")
}

/// The SQL literal for a value the clipboard parser accepts as a boolean.
fn boolean_literal(value: &str, style: BooleanLiterals) -> Option<&'static str> {
    match value.to_ascii_lowercase().as_str() {
        "true" | "yes" | "1" => Some(style.literal(true)),
        "false" | "no" | "0" => Some(style.literal(false)),
        _ => None,
    }
}

/// Whether `col` is a BOOLEAN column this import creates, in a new table or
/// as an added column.
fn is_created_boolean(
    req: &ClipboardImportRequest,
    col: &ColumnDefinition,
    table_created: bool,
) -> bool {
    col.data_type.eq_ignore_ascii_case("BOOLEAN")
        && (table_created || req.add_columns.iter().any(|added| added.name == col.name))
}

/// MySQL creates BOOLEAN as TINYINT(1) and, in strict mode, rejects quoted words
/// like 'true', so the BOOLEAN columns this import created get TRUE/FALSE
/// literals, and so do existing TINYINT columns: a word like 'true' could never
/// be stored in one as-is. Other existing columns keep quoted values, so a text
/// column holding yes/no is left alone.
fn boolean_literal_columns(
    req: &ClipboardImportRequest,
    driver_id: &str,
    table_created: bool,
    existing_tinyint_columns: &HashSet<String>,
) -> Vec<bool> {
    req.columns
        .iter()
        .map(|col| {
            driver_id == "mysql"
                && (is_created_boolean(req, col, table_created)
                    || has_column(existing_tinyint_columns, &col.name))
        })
        .collect()
}

/// A driver that declares `sql_syntax.boolean_literals` (GoogleSQL, which
/// does not coerce a quoted 'true' to BOOL) gets boolean literals in the
/// BOOLEAN columns this import created. Existing columns keep quoted values.
fn declared_boolean_columns(req: &ClipboardImportRequest, table_created: bool) -> Vec<bool> {
    req.columns
        .iter()
        .map(|col| is_created_boolean(req, col, table_created))
        .collect()
}

/// Lowercased names of the columns of `data_type`: MySQL column names ignore
/// case, and the import's headers may not match the table's spelling.
fn column_names_of_type(columns: &[TableColumn], data_type: &str) -> HashSet<String> {
    columns
        .iter()
        .filter(|col| col.data_type.eq_ignore_ascii_case(data_type))
        .map(|col| col.name.to_lowercase())
        .collect()
}

fn has_column(lowercased_names: &HashSet<String>, name: &str) -> bool {
    lowercased_names.contains(&name.to_lowercase())
}

/// Names of the TINYINT columns among a table's columns (MySQL reports BOOLEAN
/// columns as plain `tinyint`).
fn tinyint_column_names(columns: &[TableColumn]) -> HashSet<String> {
    column_names_of_type(columns, "tinyint")
}

/// The MySQL column types an append writes differently from quoted text.
#[derive(Default)]
struct ExistingMysqlColumns {
    tinyint: HashSet<String>,
    bit: HashSet<String>,
}

/// MySQL stores a quoted value in a BIT column as its bytes (`'1'` is
/// `0x31`), so the import's BIT columns take numbers unquoted.
fn bit_number_columns(req: &ClipboardImportRequest, existing_bit: &HashSet<String>) -> Vec<bool> {
    req.columns
        .iter()
        .map(|col| has_column(existing_bit, &col.name))
        .collect()
}

/// Digits only: `parse` alone would also take a leading `+`.
fn is_bit_number(value: &str) -> bool {
    value.bytes().all(|b| b.is_ascii_digit()) && value.parse::<u64>().is_ok()
}

/// The target table's TINYINT and BIT columns when a MySQL import appends to a table it
/// didn't create; empty otherwise, or when the columns can't be read.
async fn existing_mysql_columns(
    drv: &dyn DatabaseDriver,
    params: &crate::models::ConnectionParams,
    req: &ClipboardImportRequest,
    schema_ref: Option<&str>,
    table_created: bool,
) -> ExistingMysqlColumns {
    if table_created || drv.manifest().id != "mysql" {
        return ExistingMysqlColumns::default();
    }
    match drv.get_columns(params, &req.table_name, schema_ref).await {
        Ok(columns) => ExistingMysqlColumns {
            tinyint: tinyint_column_names(&columns),
            bit: column_names_of_type(&columns, "bit"),
        },
        Err(e) => {
            log::warn!(
                "Clipboard import: could not read the columns of '{}': {e}",
                req.table_name
            );
            ExistingMysqlColumns::default()
        }
    }
}

/// Which columns of an import take a literal other than quoted text.
#[derive(Default)]
struct LiteralColumns {
    boolean: Vec<bool>,
    bit: Vec<bool>,
}

fn row_to_values_clause(
    row: &[Option<String>],
    columns: &LiteralColumns,
    boolean_style: BooleanLiterals,
    literal_style: LiteralStyle,
) -> String {
    format!(
        "({})",
        row_literals(row, columns, boolean_style, literal_style).join(", ")
    )
}

fn row_literals(
    row: &[Option<String>],
    columns: &LiteralColumns,
    boolean_style: BooleanLiterals,
    literal_style: LiteralStyle,
) -> Vec<String> {
    row.iter()
        .enumerate()
        .map(|(i, cell)| match cell {
            None => "NULL".to_string(),
            Some(v) if v.is_empty() => "NULL".to_string(),
            Some(v) => cell_literal(v, i, columns, boolean_style, literal_style),
        })
        .collect()
}

/// The SQL literal for the value of column `index`.
fn cell_literal(
    value: &str,
    index: usize,
    columns: &LiteralColumns,
    boolean_style: BooleanLiterals,
    literal_style: LiteralStyle,
) -> String {
    let is_bit = columns.bit.get(index) == Some(&true);
    let takes_boolean = is_bit || columns.boolean.get(index) == Some(&true);
    if is_bit && is_bit_number(value) {
        return value.to_string();
    }
    match boolean_literal(value, boolean_style) {
        Some(literal) if takes_boolean => literal.to_string(),
        _ => escape_sql_string(value, literal_style),
    }
}

/// The driver's declared identifier quote, for static and dynamic drivers alike
/// (MySQL rejects double-quoted identifiers without ANSI_QUOTES).
fn import_identifier_quote(drv: &dyn DatabaseDriver) -> &str {
    drv.manifest().capabilities.identifier_quote.as_str()
}

fn table_ref(table_name: &str, schema: Option<&str>, quote: &str) -> String {
    match schema {
        Some(s) => format!(
            "{}.{}",
            quote_identifier(s, quote),
            quote_identifier(table_name, quote)
        ),
        None => quote_identifier(table_name, quote),
    }
}

pub async fn import_with_runtime(
    runtime: &crate::runtime::RuntimeContext,
    session_id: Option<uuid::Uuid>,
    req: ClipboardImportRequest,
) -> Result<ClipboardImportResult, String> {
    crate::application::read_only::ensure_writable(runtime, &req.connection_id)?;
    if req.row_mode != RowMode::Insert
        && req.create_table
        && !matches!(req.if_exists, IfExistsStrategy::Append)
    {
        return Err("Updating, upserting or skipping rows needs an existing table".to_string());
    }
    log::info!(
        "Clipboard import: table='{}', rows={}, create_table={}",
        req.table_name,
        req.rows.len(),
        req.create_table
    );

    let resolved = runtime.clone();
    let connection_id = req.connection_id.clone();
    let (_, mut params) =
        crate::application::access_control::spawn_blocking_in_tenant_scope(move || {
            crate::application::connections::resolve_saved_connection_params(
                &resolved,
                session_id,
                &connection_id,
            )
        })
        .await
        .map_err(|e| e.to_string())??;
    // The blocking thread does not see the window scope.
    let saved_read_only = params.read_only;
    crate::application::read_only::apply_active_unlock(runtime, &req.connection_id, &mut params);
    // Hold the run for the whole import, starting before the driver lookup.
    // Grant expiry treats it as activity and waits instead of closing the pool.
    let admitted = saved_read_only && !params.read_only;
    let _connection_run =
        crate::application::query_sessions::begin_connection_run(session_id, &req.connection_id);
    let drv = crate::drivers::registry::get_connection_driver(&params).await?;
    if admitted && !crate::application::read_only::is_allowed(runtime, &req.connection_id) {
        return Err(crate::application::read_only::WRITE_BLOCKED.into());
    }
    let quote = import_identifier_quote(drv.as_ref());
    let schema_ref = req.schema.as_deref();
    let tbl_ref = table_ref(&req.table_name, schema_ref, quote);
    let mut table_created = false;

    if req.create_table {
        match req.if_exists {
            IfExistsStrategy::Replace => {
                match replace_strategy(drv.as_ref(), &params, schema_ref).await {
                    ReplaceStrategy::Transaction => {
                        return replace_in_transaction(
                            drv.as_ref(),
                            &params,
                            &req,
                            schema_ref,
                            &tbl_ref,
                            quote,
                        )
                        .await;
                    }
                    ReplaceStrategy::Rename => {
                        return replace_by_rename(
                            drv.as_ref(),
                            &params,
                            &req,
                            schema_ref,
                            &tbl_ref,
                            quote,
                        )
                        .await;
                    }
                    ReplaceStrategy::DropFirst => {}
                }
                let drop_sql = format!("DROP TABLE IF EXISTS {}", tbl_ref);
                drv.execute_query(&params, &drop_sql, None, 1, schema_ref)
                    .await
                    .map_err(|e| format!("Failed to drop existing table: {e}"))?;
            }
            IfExistsStrategy::Append => {
                add_new_columns(drv.as_ref(), &params, &req, schema_ref, &tbl_ref, quote).await?;
                return insert_rows(
                    drv.as_ref(),
                    &params,
                    &req,
                    schema_ref,
                    &tbl_ref,
                    quote,
                    false,
                )
                .await;
            }
            IfExistsStrategy::Fail => {}
        }

        let stmts =
            create_table_statements(drv.as_ref(), &req, &req.table_name, schema_ref).await?;

        for stmt in &stmts {
            drv.execute_query(&params, stmt, None, 1, schema_ref)
                .await
                .map_err(|e| format!("Failed to create table: {e}"))?;
        }
        table_created = true;
    } else {
        add_new_columns(drv.as_ref(), &params, &req, schema_ref, &tbl_ref, quote).await?;
    }

    if table_created && matches!(req.if_exists, IfExistsStrategy::Fail) {
        return fill_new_table(drv.as_ref(), &params, &req, schema_ref, &tbl_ref, quote).await;
    }
    insert_rows(
        drv.as_ref(),
        &params,
        &req,
        schema_ref,
        &tbl_ref,
        quote,
        table_created,
    )
    .await
}

/// How "Drop and recreate" swaps the existing table for the imported one.
enum ReplaceStrategy {
    /// `DROP`, `CREATE` and the rows in one transaction.
    Transaction,
    /// The rows go into a new table, which then takes the old one's name.
    Rename,
    /// The old table is dropped first, so a failed import loses it.
    DropFirst,
}

async fn replace_strategy(
    drv: &dyn DatabaseDriver,
    params: &crate::models::ConnectionParams,
    schema_ref: Option<&str>,
) -> ReplaceStrategy {
    let manifest = drv.manifest();
    // MySQL commits before and after every DDL statement.
    if manifest.id == "mysql" {
        return ReplaceStrategy::Rename;
    }
    let transactional_ddl = matches!(
        manifest.capabilities.sql_dialect,
        Some(SqlDialect::Sqlite | SqlDialect::Postgres)
    );
    // An empty transaction tells whether a plugin can keep one open.
    if transactional_ddl
        && drv
            .execute_in_transaction(params, &[], schema_ref)
            .await
            .is_ok()
    {
        return ReplaceStrategy::Transaction;
    }
    ReplaceStrategy::DropFirst
}

fn replaced(rows_inserted: usize) -> ClipboardImportResult {
    ClipboardImportResult {
        rows_inserted,
        rows_updated: 0,
        rows_skipped: 0,
        table_created: true,
    }
}

async fn replace_in_transaction(
    drv: &dyn DatabaseDriver,
    params: &crate::models::ConnectionParams,
    req: &ClipboardImportRequest,
    schema_ref: Option<&str>,
    tbl_ref: &str,
    quote: &str,
) -> Result<ClipboardImportResult, String> {
    let mut statements = vec![format!("DROP TABLE IF EXISTS {tbl_ref}")];
    statements.extend(create_table_statements(drv, req, &req.table_name, schema_ref).await?);
    let rows = RowWriter::resolve(drv, params, req, schema_ref, tbl_ref, quote, true).await;
    statements.extend(req.rows.chunks(BATCH_SIZE).map(|chunk| rows.insert(chunk)));
    drv.execute_in_transaction(params, &statements, schema_ref)
        .await
        .map_err(|e| format!("Failed to replace the table: {e}; the existing table was kept"))?;
    Ok(replaced(req.rows.len()))
}

async fn replace_by_rename(
    drv: &dyn DatabaseDriver,
    params: &crate::models::ConnectionParams,
    req: &ClipboardImportRequest,
    schema_ref: Option<&str>,
    tbl_ref: &str,
    quote: &str,
) -> Result<ClipboardImportResult, String> {
    let id = uuid::Uuid::new_v4().simple();
    let (new_name, old_name) = (format!("tabularis_new_{id}"), format!("tabularis_old_{id}"));
    let new_ref = table_ref(&new_name, schema_ref, quote);
    let old_ref = table_ref(&old_name, schema_ref, quote);

    for sql in create_table_statements(drv, req, &new_name, schema_ref).await? {
        drv.execute_query(params, &sql, None, 1, schema_ref)
            .await
            .map_err(|e| format!("Failed to create table: {e}"))?;
    }
    let result = async {
        let result = insert_rows(drv, params, req, schema_ref, &new_ref, quote, true).await?;
        swap_tables(drv, params, schema_ref, tbl_ref, &new_ref, &old_ref)
            .await
            .map_err(|e| format!("Failed to replace the table: {e}"))?;
        Ok(result)
    }
    .await;
    if let Err(error) = result {
        drop_new_table(drv, params, schema_ref, &new_ref).await;
        return Err(format!("{error}; the existing table was kept"));
    }
    result
}

/// Gives the new table the name of the old one, which is dropped last: a table
/// that can't be dropped, such as the parent of a foreign key, gets its name back.
async fn swap_tables(
    drv: &dyn DatabaseDriver,
    params: &crate::models::ConnectionParams,
    schema_ref: Option<&str>,
    tbl_ref: &str,
    new_ref: &str,
    old_ref: &str,
) -> Result<(), String> {
    let run = |sql: String| async move {
        drv.execute_query(params, &sql, None, 1, schema_ref)
            .await
            .map(|_| ())
    };
    // Only succeeds if there is no table to replace.
    if run(format!("RENAME TABLE {new_ref} TO {tbl_ref}"))
        .await
        .is_ok()
    {
        return Ok(());
    }
    run(format!(
        "RENAME TABLE {tbl_ref} TO {old_ref}, {new_ref} TO {tbl_ref}"
    ))
    .await?;
    let Err(error) = run(format!("DROP TABLE {old_ref}")).await else {
        return Ok(());
    };
    run(format!(
        "RENAME TABLE {tbl_ref} TO {new_ref}, {old_ref} TO {tbl_ref}"
    ))
    .await
    .map_err(|e| format!("{error}; the old table is now {old_ref}: {e}"))?;
    Err(error)
}

async fn create_table_statements(
    drv: &dyn DatabaseDriver,
    req: &ClipboardImportRequest,
    table_name: &str,
    schema_ref: Option<&str>,
) -> Result<Vec<String>, String> {
    drv.get_create_table_sql(table_name, req.columns.clone(), schema_ref)
        .await
        .map_err(|e| format!("Failed to generate CREATE TABLE SQL: {e}"))
}

/// Fills the table the import just created, dropping it again if the insert
/// fails so the import can be retried under the same name.
async fn fill_new_table(
    drv: &dyn DatabaseDriver,
    params: &crate::models::ConnectionParams,
    req: &ClipboardImportRequest,
    schema_ref: Option<&str>,
    tbl_ref: &str,
    quote: &str,
) -> Result<ClipboardImportResult, String> {
    let error = match insert_rows(drv, params, req, schema_ref, tbl_ref, quote, true).await {
        Ok(result) => return Ok(result),
        Err(error) => error,
    };
    if drop_new_table(drv, params, schema_ref, tbl_ref).await {
        // Earlier batches may have gone in before the failing one; none remain.
        return Err(format!("{error}; the new table was dropped"));
    }
    Err(error)
}

/// Drops a table the import created and returns whether that worked.
/// A failure is only logged: the insert error is the one to show.
async fn drop_new_table(
    drv: &dyn DatabaseDriver,
    params: &crate::models::ConnectionParams,
    schema_ref: Option<&str>,
    tbl_ref: &str,
) -> bool {
    let drop_sql = format!("DROP TABLE {}", tbl_ref);
    match drv
        .execute_query(params, &drop_sql, None, 1, schema_ref)
        .await
    {
        Ok(_) => true,
        Err(e) => {
            log::warn!("Clipboard import: could not drop {tbl_ref} after a failed insert: {e}");
            false
        }
    }
}

async fn add_new_columns(
    drv: &dyn DatabaseDriver,
    params: &crate::models::ConnectionParams,
    req: &ClipboardImportRequest,
    schema_ref: Option<&str>,
    tbl_ref: &str,
    quote: &str,
) -> Result<(), String> {
    for col in &req.add_columns {
        let null_clause = if col.is_nullable { "" } else { " NOT NULL" };
        let sql = format!(
            "ALTER TABLE {} ADD COLUMN {} {}{}",
            tbl_ref,
            quote_identifier(&col.name, quote),
            col.data_type,
            null_clause,
        );
        drv.execute_query(params, &sql, None, 1, schema_ref)
            .await
            .map_err(|e| format!("Failed to add column '{}': {e}", col.name))?;
    }
    Ok(())
}

const BATCH_SIZE: usize = 500;

/// Writes the rows of an import as `INSERT` statements.
struct RowWriter<'a> {
    table: &'a str,
    columns: String,
    literal_columns: LiteralColumns,
    boolean_style: BooleanLiterals,
    literal_style: LiteralStyle,
}

impl<'a> RowWriter<'a> {
    async fn resolve(
        drv: &dyn DatabaseDriver,
        params: &crate::models::ConnectionParams,
        req: &ClipboardImportRequest,
        schema_ref: Option<&str>,
        table: &'a str,
        quote: &str,
        table_created: bool,
    ) -> Self {
        let columns = req
            .columns
            .iter()
            .map(|c| quote_identifier(&c.name, quote))
            .collect::<Vec<_>>()
            .join(", ");
        let syntax = SqlSyntax::resolve(&drv.manifest().capabilities);
        let literal_columns = if syntax.boolean_literals.is_some() {
            LiteralColumns {
                boolean: declared_boolean_columns(req, table_created),
                bit: Vec::new(),
            }
        } else {
            let existing =
                existing_mysql_columns(drv, params, req, schema_ref, table_created).await;
            LiteralColumns {
                boolean: boolean_literal_columns(
                    req,
                    &drv.manifest().id,
                    table_created,
                    &existing.tinyint,
                ),
                bit: bit_number_columns(req, &existing.bit),
            }
        };
        let boolean_style = syntax.boolean_literals.unwrap_or(BooleanLiterals::Keywords);
        let literal_style = syntax.string_escape;
        RowWriter {
            table,
            columns,
            literal_columns,
            boolean_style,
            literal_style,
        }
    }

    fn insert(&self, rows: &[Vec<Option<String>>]) -> String {
        let values: Vec<String> = rows
            .iter()
            .map(|r| {
                row_to_values_clause(
                    r,
                    &self.literal_columns,
                    self.boolean_style,
                    self.literal_style,
                )
            })
            .collect();
        format!(
            "INSERT INTO {} ({}) VALUES {}",
            self.table,
            self.columns,
            values.join(", ")
        )
    }
}

async fn insert_rows(
    drv: &dyn DatabaseDriver,
    params: &crate::models::ConnectionParams,
    req: &ClipboardImportRequest,
    schema_ref: Option<&str>,
    tbl_ref: &str,
    quote: &str,
    table_created: bool,
) -> Result<ClipboardImportResult, String> {
    if req.rows.is_empty() {
        return Ok(ClipboardImportResult {
            rows_inserted: 0,
            rows_updated: 0,
            rows_skipped: 0,
            table_created,
        });
    }

    let writer =
        RowWriter::resolve(drv, params, req, schema_ref, tbl_ref, quote, table_created).await;
    if req.row_mode != RowMode::Insert {
        let literals: Vec<Vec<String>> = req
            .rows
            .iter()
            .map(|r| {
                row_literals(
                    r,
                    &writer.literal_columns,
                    writer.boolean_style,
                    writer.literal_style,
                )
            })
            .collect();
        return write_rows_by_key(
            drv, params, req, schema_ref, tbl_ref, quote, &literals, BATCH_SIZE,
        )
        .await;
    }
    let mut rows_inserted = 0;

    for chunk in req.rows.chunks(BATCH_SIZE) {
        drv.execute_query(params, &writer.insert(chunk), None, 1, schema_ref)
            .await
            .map_err(|e| {
                format!(
                    "Failed to insert rows (batch starting at {}): {e}",
                    rows_inserted
                )
            })?;

        rows_inserted += chunk.len();
    }

    log::info!(
        "Clipboard import complete: {} rows inserted into {}",
        rows_inserted,
        tbl_ref
    );
    Ok(ClipboardImportResult {
        rows_inserted,
        rows_updated: 0,
        rows_skipped: 0,
        table_created,
    })
}

/// Writes the rows of an import into an existing table in `req.row_mode`
/// (see [`import_row_modes`]), each batch in one transaction that first
/// counts the batch's rows whose key exists.
#[allow(clippy::too_many_arguments)]
async fn write_rows_by_key(
    drv: &dyn DatabaseDriver,
    params: &crate::models::ConnectionParams,
    req: &ClipboardImportRequest,
    schema_ref: Option<&str>,
    tbl_ref: &str,
    quote: &str,
    literals: &[Vec<String>],
    batch_size: usize,
) -> Result<ClipboardImportResult, String> {
    let table_columns = drv
        .get_columns(params, &req.table_name, schema_ref)
        .await
        .map_err(|e| format!("Failed to read the columns of the table: {e}"))?;
    let indexes = drv
        .get_indexes(params, &req.table_name, schema_ref)
        .await
        .map_err(|e| format!("Failed to read the keys of the table: {e}"))?;
    let keys = import_row_modes::unique_keys(&table_columns, &indexes);
    let names: Vec<String> = req.columns.iter().map(|c| c.name.clone()).collect();
    let key = import_row_modes::check(
        req.row_mode,
        &req.key_columns,
        &names,
        &keys,
        &table_columns,
        &req.rows,
    )?;
    let dialect = drv.manifest().capabilities.sql_dialect;
    let strategy = import_row_modes::strategy(
        dialect,
        keys.len() == 1 && import_row_modes::has_one_unique_index(&table_columns, &indexes),
        import_row_modes::leaves_required_column_out(&names, &table_columns),
    );
    let columns: Vec<String> = names.iter().map(|n| quote_identifier(n, quote)).collect();

    let (mut inserted, mut updated, mut skipped) = (0, 0, 0);
    for (n, rows) in literals.chunks(batch_size).enumerate() {
        let batch = Batch {
            table: tbl_ref,
            columns: &columns,
            key: &key,
            rows,
        };
        let mut statements = vec![import_row_modes::count_existing(&batch)];
        statements.extend(import_row_modes::write_statements(
            req.row_mode,
            strategy,
            dialect,
            &batch,
        ));
        let results = drv
            .execute_in_transaction(params, &statements, schema_ref)
            .await
            .map_err(|e| {
                format!(
                    "Failed to import rows (batch starting at row {}): {e}",
                    n * batch_size + 1
                )
            })?;
        let existing = results
            .first()
            .and_then(|r| r.rows.first())
            .and_then(|row| row.first())
            .and_then(count_value)
            .ok_or_else(|| "Could not read how many rows of the batch exist".to_string())?;
        let (i, u, s) = import_row_modes::counts(req.row_mode, rows.len(), existing);
        inserted += i;
        updated += u;
        skipped += s;
    }

    log::info!(
        "Clipboard import complete: {inserted} inserted, {updated} updated, {skipped} skipped in {tbl_ref}"
    );
    Ok(ClipboardImportResult {
        rows_inserted: inserted,
        rows_updated: updated,
        rows_skipped: skipped,
        table_created: false,
    })
}

/// A `COUNT(*)` as the driver returns it: a number, or its digits.
fn count_value(value: &serde_json::Value) -> Option<usize> {
    match value {
        serde_json::Value::Number(n) => n.as_u64().map(|n| n as usize),
        serde_json::Value::String(s) => s.parse().ok(),
        _ => None,
    }
}

#[cfg(test)]
#[path = "clipboard_import_tests.rs"]
mod tests;
