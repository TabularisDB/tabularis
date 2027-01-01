use std::collections::HashMap;

use async_trait::async_trait;
use serde::{Deserialize, Deserializer, Serialize};
use sqlx::any::AnyConnectOptions;
use sqlx::{AnyConnection, Connection};
use std::str::FromStr;

use super::cancellable::{drop_on_cancel, Cancellable, CancellableQuery};
use crate::models::{
    AiSchemaContext, BatchStatementResult, ColumnDefinition, ConnectionParams, DataTypeInfo,
    DbUserInfo, ExplainQueryOutput, ForeignKey, Index, QueryResult, RoutineCallArg, RoutineInfo,
    RoutineParameter, ServerSession, ServerSessionWaitsResult, TableColumn, TableInfo, TableSchema,
    TriggerInfo, ViewInfo,
};

/// One column of a [`CopyRows`] page: its name and the driver's own type name
/// (`int8`, `timestamptz`), which the host maps to a conversion.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct CopyColumn {
    pub name: String,
    #[serde(rename = "type")]
    pub type_name: String,
}

/// A page of a lossless `read_rows` response.
#[derive(Clone, Debug, Deserialize)]
pub struct CopyRows {
    #[serde(default)]
    pub columns: Vec<CopyColumn>,
    #[serde(default)]
    pub rows: Vec<Vec<serde_json::Value>>,
    #[serde(default)]
    pub has_more: bool,
}

/// Result of one `insert_records` batch.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
pub struct CopyInsertOutcome {
    #[serde(default)]
    pub affected_rows: u64,
    #[serde(default)]
    pub skipped: u64,
}

/// Plugin-declared native whole-file backup. The host echoes `format` and
/// takes the file extension and UI labels from the plugin.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct NativeBackupCapability {
    pub format: String,
    pub extension: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Published plugins used `native_backup: true`. Treat that as omitted rather
/// than failing the whole capabilities call; native dump needs the object.
fn deserialize_native_backup<'de, D>(
    deserializer: D,
) -> Result<Option<NativeBackupCapability>, D::Error>
where
    D: Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum NativeBackupField {
        Flag(bool),
        Spec(NativeBackupCapability),
    }
    Ok(
        match Option::<NativeBackupField>::deserialize(deserializer)? {
            None | Some(NativeBackupField::Flag(_)) => None,
            Some(NativeBackupField::Spec(spec)) => Some(spec),
        },
    )
}

/// Optional whole-database SQL protocol. Other drivers keep the host transfer path.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DatabaseSqlCapabilities {
    pub format: String,
    #[serde(
        default,
        deserialize_with = "deserialize_native_backup",
        skip_serializing_if = "Option::is_none"
    )]
    pub native_backup: Option<NativeBackupCapability>,
    pub create_database: bool,
    pub requires_empty_target: bool,
    pub target_label: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DatabaseSqlExportOptions {
    #[serde(default)]
    pub format: Option<String>,
    pub structure: bool,
    pub data: bool,
    pub tables: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
pub struct DatabaseSqlExportResult {
    pub rows: u64,
    pub tables: usize,
}

#[derive(Debug, Deserialize)]
pub struct DatabaseSqlImportResult {
    pub statements: usize,
}

/// Callback invoked the moment each statement in a batch finishes, with the
/// statement's zero-based index and its outcome. Drivers call this — when one
/// is supplied — after every statement so the UI can mark that result tab done
/// immediately, instead of waiting for the whole batch to return. Pass `None`
/// to run without progress reporting (the full `Vec` is still returned either
/// way). Kept Tauri-agnostic so drivers stay decoupled from the event layer;
/// the command layer supplies a closure that emits a Tauri event.
pub type BatchProgressFn = dyn Fn(usize, &BatchStatementResult) + Send + Sync;

/// Progress callback invoked after each batch completes inside `execute_transactional_batch`
/// with `(completed_batches, total_batches)`.
pub type TransactionalProgressFn = dyn Fn(usize, usize) + Send + Sync;

/// SQL dialect declaration used by the frontend statement splitter
/// (`packages/web-ui/src/utils/sqlSplitter/`) to pick per-dialect tokenizer rules:
/// string-literal quoting, identifier quoting (backticks vs brackets),
/// dollar-quoted strings, `DELIMITER` / `GO` directives, etc.
///
/// Typed at the trait boundary so plugin manifests are validated at
/// install time rather than crashing the splitter on an unknown value.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SqlDialect {
    Postgres,
    Mysql,
    Mssql,
    Sqlite,
    Oracle,
    Generic,
}

/// The long-lived caller a run belongs to (an editor tab), and how its
/// statements commit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QuerySession<'a> {
    pub id: &'a str,
    /// Run in the session's transaction instead of committing each
    /// statement, starting one if none is open. Only sent to a driver that
    /// declares [`DriverCapabilities::manual_commit`].
    pub manual_commit: bool,
}

impl<'a> QuerySession<'a> {
    /// A session whose statements commit as today: a transaction stays open
    /// only when the statements open one themselves.
    pub fn auto_commit(id: &'a str) -> Self {
        Self {
            id,
            manual_commit: false,
        }
    }
}

pub const MANUAL_COMMIT_UNSUPPORTED: &str = "This driver does not support manual commit";

/// A labeled connection URI preset displayed in the connection modal.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ConnectionStringExample {
    pub label: String,
    pub value: String,
    #[serde(default)]
    pub description: Option<String>,
}

/// Capabilities advertised by a driver.
/// The frontend uses these flags to decide which UI sections to show.
#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct DriverCapabilities {
    /// Supports multiple named schemas (e.g. PostgreSQL).
    pub schemas: bool,
    /// Supports views.
    pub views: bool,
    /// Supports materialized views (e.g. PostgreSQL). When `false`, the
    /// frontend skips the materialized-view metadata fetch entirely (so
    /// other drivers don't pay for an empty round-trip). Defaults to `false`.
    #[serde(default)]
    pub materialized_views: bool,
    /// Supports stored procedures and functions.
    pub routines: bool,
    /// File-based database (e.g. SQLite); no host/port required.
    pub file_based: bool,
    /// Folder-based database (e.g. CSV directory); connection points to a directory instead of a file.
    #[serde(default)]
    pub folder_based: bool,
    /// File-based driver that also accepts the `:memory:` path, opening a
    /// temporary database that lives in the driver process (e.g. DuckDB).
    /// The connection test then skips the file existence check for that
    /// path. Defaults to `false`.
    #[serde(default, alias = "inMemory")]
    pub in_memory: bool,
    /// Data file formats (`csv`, `tsv`, `json`, `ndjson`, `parquet`, ...) the
    /// driver can expose as a queryable relation through the optional
    /// `open_data_file` RPC. Requires `file_based`. Empty means the driver
    /// does not open data files.
    #[serde(default, alias = "dataFiles", skip_serializing_if = "Vec::is_empty")]
    pub data_files: Vec<String>,
    /// The driver exposes a single implicit database, so there is nothing to
    /// select or name (e.g. a flat search/document store like Meilisearch).
    /// Skips the database tab and the database-name field in the connection
    /// modal. Network drivers only.
    #[serde(default)]
    pub single_database: bool,
    /// Enables connection string import input in the connection modal.
    /// Defaults to `true` for backward compatibility.
    #[serde(default = "default_true", alias = "connectionString")]
    pub connection_string: bool,
    /// Optional placeholder example shown for connection string input.
    #[serde(default, alias = "connectionStringExample")]
    pub connection_string_example: String,
    /// Optional connection URI presets shown in the connection modal.
    #[serde(default, alias = "connectionStringExamples")]
    pub connection_string_examples: Vec<ConnectionStringExample>,
    /// The driver consumes the raw connection URI verbatim instead of the
    /// decomposed host/port/database fields. Set by drivers whose scheme
    /// carries semantics the decomposition would destroy (e.g. the DNS
    /// seedlist lookup implied by `mongodb+srv://`). Defaults to `false`.
    #[serde(default, alias = "connectionUri")]
    pub connection_uri: bool,
    /// Additional URI schemes handled by this driver, beyond its own id and
    /// the scheme of `connection_string_example` (e.g. `["mongodb+srv"]`).
    #[serde(default, alias = "connectionUriSchemes")]
    pub connection_uri_schemes: Vec<String>,
    /// The driver reads `ConnectionParams::socks5_proxy_*` and sends every
    /// database connection through that SOCKS5 proxy. With SSH enabled, the
    /// host then opens a dynamic forward (`ssh -D`) instead of a fixed one
    /// and leaves `host`/`port`/`connection_uri` as the user entered them, so
    /// a connection that names several endpoints (e.g. `mongodb+srv://`)
    /// reaches all of them. Defaults to `false`: the host keeps rewriting
    /// `host`/`port` to a fixed forward.
    #[serde(
        default,
        alias = "socks5Proxy",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub socks5_proxy: bool,
    /// Opening character used to quote identifiers (e.g. `"` for PostgreSQL, `` ` `` for MySQL).
    /// `[` closes with `]`, as in SQL Server.
    #[serde(default = "default_double_quote")]
    pub identifier_quote: String,
    /// Supports adding or modifying primary keys on existing tables via ALTER TABLE.
    #[serde(default = "default_true")]
    pub alter_primary_key: bool,
    // SQL generation capabilities
    /// Keyword appended after column type for auto-increment (e.g. "AUTO_INCREMENT" for MySQL).
    /// Empty string means the driver does not use a keyword-based auto-increment.
    #[serde(default)]
    pub auto_increment_keyword: String,
    /// Replacement type for auto-increment columns (e.g. "SERIAL" for PostgreSQL).
    /// Empty string means the driver does not use a type replacement.
    #[serde(default)]
    pub serial_type: String,
    /// Whether primary key is defined inline in the column definition (e.g. SQLite AUTOINCREMENT).
    #[serde(default)]
    pub inline_pk: bool,
    /// Opts Generate SQL into the optional get_table_query_template RPC.
    /// Omitted/false preserves the host's existing template generation.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub table_query_templates: bool,
    /// The filter and sort of a table are query documents
    /// (`{ field: 'value' }`), not SQL conditions. Omitted/false keeps SQL.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub query_documents: bool,
    /// The DDL builders honour `ColumnDefinition::comment`, so the column
    /// editor shows a description field. Omitted/false hides it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub column_comments: bool,
    /// Opts the explorer's "Drop table" action into the optional
    /// `get_drop_table_sql` RPC. Omitted/false keeps the generic `DROP TABLE`
    /// and the RPC is never called.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub drop_table_sql: bool,
    /// Opts the column statistics popover into the optional
    /// get_column_stats RPC. Omitted/false keeps the host's generic SQL for
    /// SQL-compatible drivers and hides the entry for the others.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub column_stats: bool,
    /// The driver classifies queries in its own query language through the
    /// optional `classify_query` RPC, so the read-only policies (MCP read-only
    /// mode, the approval gate and saved read-only connections) stop reading
    /// them as SQL. Omitted/false keeps the host's SQL classification. A
    /// `select` verdict only counts when the driver also has an execution
    /// guarantee: `read_only_queries`, or `readonly`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub query_classification: bool,
    /// Honours `ConnectionParams::query_timeout_secs`: the driver stops a
    /// statement on the server once the limit passes. Omitted/false hides the
    /// query-timeout field in the connection modal. Built-in PostgreSQL sets
    /// this; plugins opt in via their manifest. Defaults to `false`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub query_timeout: bool,
    /// Returns `0` from `update_record` when `expected_values` do not match on
    /// the server (optimistic concurrency control). Built-in SQLite, PostgreSQL
    /// and MySQL set this; plugins that honour `expected_values` in
    /// `update_record` can opt in. Defaults to `false`.
    #[serde(
        default,
        alias = "optimisticConcurrency",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub optimistic_concurrency: bool,
    // DDL capabilities
    /// Supports ALTER TABLE MODIFY/ALTER COLUMN on existing tables.
    #[serde(default)]
    pub alter_column: bool,
    /// Supports creating foreign key constraints (properly enforced).
    #[serde(default)]
    pub create_foreign_keys: bool,
    /// API-based plugin that requires no host, port, or credentials.
    /// When `true`, the connection form is hidden and database validation is skipped.
    #[serde(default)]
    pub no_connection_required: bool,
    /// Whether the driver supports table and column management
    /// (CREATE TABLE, ALTER TABLE ADD/MODIFY/DROP COLUMN, DROP TABLE).
    /// Does NOT control index or foreign key operations (see `create_foreign_keys`).
    /// Defaults to `true`.
    #[serde(default = "default_true")]
    pub manage_tables: bool,
    /// Supports listing and managing database triggers.
    #[serde(default)]
    pub triggers: bool,
    /// Supports listing and managing server accounts (users, grants).
    /// Plugins opt in via their manifest. Defaults to `false`.
    #[serde(default, alias = "userManagement")]
    pub user_management: bool,
    #[serde(default, alias = "serverSessions")]
    pub server_sessions: bool,
    /// Supports cancelling a running query on another session without
    /// terminating the session itself (`cancel_server_session`). Defaults to
    /// `true` via serde when `server_sessions` is enabled so existing plugins
    /// stay backward-compatible; drivers that only support full session
    /// termination (for example, SQL Server `KILL`) can set this to `false` so
    /// the UI hides query-only cancellation while keeping termination
    /// available. Note: `#[derive(Default)]` sets this field to `false` in
    /// Rust struct literals, so built-in drivers enabling `server_sessions`
    /// should set `server_session_cancel` explicitly.
    #[serde(default = "default_true", alias = "serverSessionCancel")]
    pub server_session_cancel: bool,
    /// Supports reporting lock-wait blocking relationships between server sessions.
    #[serde(default, alias = "serverSessionBlockingChains")]
    pub server_session_blocking_chains: bool,
    /// Supports managing stored routines (run with parameters, create from
    /// template, edit definition, drop). Requires `routines` to be useful;
    /// plugins opt in via their manifest. Defaults to `false`.
    #[serde(default, alias = "routineManagement")]
    pub routine_management: bool,
    /// Optional routine debugger protocol. Only version 1 is currently supported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routine_debug: Option<u32>,
    /// Supports the SSL/TLS configuration tab (mode + CA/client cert/key) in the
    /// connection modal. Built-in network drivers set this; plugins opt in via
    /// their manifest. Defaults to `false`.
    #[serde(default, alias = "supportsSsl")]
    pub supports_ssl: bool,
    /// Only used with `supports_ssl`. `None` keeps the host's built-in mode lists.
    #[serde(
        default,
        alias = "sslModes",
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::drivers::ssl_modes::deserialize_lenient"
    )]
    pub ssl_modes: Option<crate::drivers::ssl_modes::SslModes>,
    /// Supports connecting through a Unix socket on this machine instead of
    /// host:port (the connection modal shows the local Socket Path field).
    /// Built-in network drivers (mysql, postgres) set this; plugins opt in
    /// via their manifest. Defaults to `false`.
    #[serde(default, alias = "unixSocket")]
    pub unix_socket: bool,
    /// Supports EXPLAIN / query plan visualization (`explain_query`).
    /// When `false`, the Visual Explain UI is hidden for connections using
    /// this driver. Built-in drivers set this; plugins opt in via their
    /// manifest. Defaults to `false`.
    #[serde(default)]
    pub explain: bool,
    /// When `true`, the driver is read-only: all data modification operations
    /// (INSERT, UPDATE, DELETE) are disabled in the UI.
    /// Table/column management is also hidden regardless of `manage_tables`.
    /// Defaults to `false`.
    #[serde(default)]
    pub readonly: bool,
    /// Implements database-enforced `execute_read_only_query`. Unlike `readonly`,
    /// this allows users to switch a writable connection into read-only mode.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub read_only_queries: bool,
    /// A read-only driver accepts literal SET SESSION and RESET SESSION in a
    /// scoped editor run and keeps those properties local to the RPC session ID.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub readonly_session_properties: bool,
    /// Supports the editor's Manual commit mode. A driver that declares it
    /// promises that, in a session run with [`QuerySession::manual_commit`]:
    ///
    /// - every statement runs in one transaction on the session's own
    ///   connection, from its first statement until the transaction ends,
    ///   so an `UPDATE` and a later `SELECT` see the same uncommitted data;
    /// - [`DatabaseDriver::rollback_session`] undoes everything since the
    ///   transaction started and [`DatabaseDriver::commit_session`] makes it
    ///   permanent;
    /// - the reported `in_transaction` is the real state after every run, and
    ///   [`DatabaseDriver::session_in_transaction`] answers. A transaction
    ///   that ended any other way (a typed `COMMIT`, an implicit commit, an
    ///   error after which the driver rolled it back, a lost connection)
    ///   reads `false`. A failed transaction block the session still holds
    ///   (PostgreSQL after an error, until `ROLLBACK`) reads `true`: it still
    ///   has to be ended.
    ///
    /// Without it the editor stays in auto-commit and the host refuses
    /// Manual commit runs. Defaults to `false`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub manual_commit: bool,
    /// Lets the host undo an approved MCP `UPDATE` or `DELETE`: it runs the
    /// write in a Manual commit session together with reads of the affected
    /// rows, using PostgreSQL's catalog and row versions (`xmin`). Only
    /// meaningful with `manual_commit` and `sql_dialect: "postgres"`.
    /// Defaults to `false`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub write_undo: bool,
    /// Implements the lossless `read_rows`, `insert_records` and
    /// `release_session` RPCs, so the host can copy a table row by row to or
    /// from this driver. Only meaningful with `sql_dialect: "postgres"`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub table_copy: bool,
    /// Guarantees single-connection atomic transactional batch execution via
    /// `execute_transactional_batch`. Built-in SQLite and MySQL support this
    /// natively; plugins must opt in only when single-connection transaction
    /// and rollback semantics are guaranteed. Defaults to `false`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub transactional_batch: bool,
    /// Offers "Export table to SQL" on table nodes (#709). `None` (the
    /// manifest omits it) means enabled; non-SQL plugins set `false`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table_export: Option<bool>,
    /// Offers "Import table from SQL" on database and schema nodes (#709).
    /// `None` means enabled; a `readonly` driver never imports, whatever
    /// this says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table_import: Option<bool>,
    /// SQL dialect for the statement splitter / classifier, and for any
    /// other check that needs to distinguish "postgres-compatible" from
    /// "not." `None` when the manifest omits the field — deliberately NOT
    /// defaulted to `Some(Postgres)` at this layer (issue #614): a type-level
    /// default here would be indistinguishable, once serialized to the
    /// frontend, from a manifest that explicitly declared `"postgres"` —
    /// which broke a security-relevant check (SSL mode dropdown/migration)
    /// that needs to tell "explicitly postgres" apart from "unspecified."
    /// The frontend's own splitter still applies the historical
    /// postgres-default at its point of use (`?? "postgres"` in
    /// `packages/web-ui/src/utils/identifiers.ts`/`sqlSplitter`); this Rust-side field
    /// stays a strict `Option` so security-relevant Rust consumers (the SSL
    /// mode migration, the MCP schema default) can't inherit that default
    /// by accident.
    /// A dialect this host doesn't know falls back to `Generic` with a
    /// warning instead of refusing the whole manifest.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::drivers::sql_dialect::deserialize_lenient"
    )]
    pub sql_dialect: Option<SqlDialect>,
    /// Declarative SQL syntax extending a preset (`extends`, default
    /// `sql_dialect`) for engines no preset describes: quotes, comments,
    /// triple-quoted strings, procedural blocks, literal escaping, formatter
    /// and autocomplete words. Separate from `sql_dialect` so older hosts
    /// ignore it and keep using `sql_dialect`. Invalid fields are dropped
    /// with a warning, never failing the manifest; resolve it with
    /// [`crate::drivers::sql_syntax::SqlSyntax::resolve`].
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::drivers::sql_syntax::deserialize_lenient"
    )]
    pub sql_syntax: Option<crate::drivers::sql_syntax::SqlSyntaxDescriptor>,
}

fn default_double_quote() -> String {
    "\"".to_string()
}

fn default_true() -> bool {
    true
}

/// A UI extension slot entry declared in a plugin's manifest.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct UIExtensionEntry {
    /// Target slot name (e.g. `"row-edit-modal.field.after"`).
    pub slot: String,
    /// Module path relative to the plugin directory (e.g. `"dist/index.js"`).
    pub module: String,
    /// Ordering weight (lower = earlier).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order: Option<u32>,
    /// If set, the contribution is only rendered when the active driver
    /// matches this identifier (e.g. `"wordpress"`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub driver: Option<String>,
    /// `@tabularis/plugin-api` version used to build the UI bundle.
    /// Absent for legacy bundles, which remain supported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_version: Option<String>,
}

/// An EXPLAIN parser bundle declared in a plugin's manifest.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct ExplainParserManifestEntry {
    /// Canonical database engine identifier handled by this parser.
    pub engine: String,
    /// Globally unique raw EXPLAIN wire-format tag.
    pub format: String,
    /// Parser IIFE path relative to the installed plugin directory.
    pub module: String,
    /// Optional human-readable label for format pickers.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// A single user-configurable setting declared in a plugin's manifest.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct PluginSettingDefinition {
    pub key: String,
    pub label: String,
    #[serde(rename = "type")]
    pub setting_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub options: Vec<String>,
}

/// Deprecation notice for a built-in driver that's being retired in favour
/// of a standalone plugin. Stamped onto the built-in's `PluginManifest` at
/// registration time (an app-level decision, not a registry round-trip).
/// `None` on a manifest means the driver is not deprecated.
#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct DeprecationInfo {
    /// Driver id of the replacement plugin (e.g. `"postgresql"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replacement_id: Option<String>,
    /// Human-readable target removal date (tentative, e.g. `"2026-10-05"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removal_date: Option<String>,
    /// App version targeted for removal, if decided (e.g. `"2.0.0"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removal_version: Option<String>,
}

/// The single source of truth for which built-in drivers are deprecated and
/// what their replacement is. Each built-in driver stamps the result of
/// [`deprecation_for_builtin`] onto its manifest at construction time, so the
/// decision lives in one table rather than spread across driver modules. The
/// next deprecation (mysql, sqlite) is one entry here plus a call site.
///
/// The tentative removal date is revisited once real migration data exists
/// (see the design doc's "Measuring adoption" section).
pub fn deprecation_for_builtin(builtin_id: &str) -> Option<DeprecationInfo> {
    match builtin_id {
        // mysql and sqlite are expected to follow the same deprecation path
        // later; not deprecated yet, so they return `None` and get no badge.
        _ => None,
    }
}

/// Optional presentation overrides for one of the host-owned connection
/// fields. Omitted values preserve the host defaults so manifests written
/// before this contract continue to render exactly as they do today.
#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct ConnectionFieldOverride {
    #[serde(default)]
    pub hidden: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
}

/// Driver-specific overrides for the common network connection fields.
#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct ConnectionFieldOverrides {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<ConnectionFieldOverride>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<ConnectionFieldOverride>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<ConnectionFieldOverride>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<ConnectionFieldOverride>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database: Option<ConnectionFieldOverride>,
}

/// Metadata describing a registered driver plugin.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct PluginManifest {
    /// Unique identifier used in `ConnectionParams.driver` (e.g. `"mysql"`).
    pub id: String,
    /// Human-readable name shown in the UI (e.g. `"MySQL"`).
    pub name: String,
    /// Semver string of this driver implementation (e.g. `"1.0.0"`).
    pub version: String,
    /// Short description shown in the UI.
    pub description: String,
    /// Default TCP port, `None` for file-based drivers.
    pub default_port: Option<u16>,
    pub capabilities: DriverCapabilities,
    /// `true` for built-in drivers (postgres, mysql, sqlite); always `false`
    /// for external plugin drivers. The frontend uses this to distinguish
    /// built-in entries without relying on a hardcoded ID list.
    #[serde(default)]
    pub is_builtin: bool,
    /// Concrete database engine this driver targets (registry manifest
    /// `engine`, e.g. `"meilisearch"`). `None` for built-ins (the frontend
    /// supplies their engine/paradigms). Lets the connection catalogue place
    /// locally-installed, not-yet-published plugins.
    #[serde(default)]
    pub engine: Option<String>,
    /// Data-model families, primary first (registry manifest `paradigms`,
    /// e.g. `["search", "document"]`). Empty for built-ins.
    #[serde(default)]
    pub paradigms: Vec<String>,
    /// Default username pre-filled in the connection modal (e.g. `"postgres"`,
    /// `"root"`). Empty string for drivers that have no default.
    #[serde(default)]
    pub default_username: String,
    /// CSS hex color for UI accents (e.g. `"#f97316"`). Empty string falls back to a neutral color.
    #[serde(default)]
    pub color: String,
    /// Lucide-compatible icon name (e.g. `"network"`, `"database"`). Empty string falls back to a generic icon.
    #[serde(default)]
    pub icon: String,
    /// Plugin-declared settings definitions. Empty for built-in drivers.
    #[serde(default)]
    pub settings: Vec<PluginSettingDefinition>,
    /// UI extension slot declarations. Absent for built-in drivers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui_extensions: Option<Vec<UIExtensionEntry>>,
    /// Plugin-owned EXPLAIN parser bundles. Absent for built-in drivers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub explain_parsers: Option<Vec<ExplainParserManifestEntry>>,
    /// Optional hide/relabel/placeholder overrides for the common connection
    /// fields. Absent for built-ins and legacy plugins.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_fields: Option<ConnectionFieldOverrides>,
    /// Static type mappings applied by `map_inferred_type`. Keys are generic
    /// inferred types (uppercase, e.g. `"DATETIME"`), values are driver-specific
    /// types (e.g. `"TIMESTAMP"`). Empty for built-in drivers which override the
    /// trait method directly.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub type_mappings: HashMap<String, String>,
    /// Deprecation notice for a built-in driver being retired in favour of a
    /// plugin. `None` (and absent from serialized manifests) for drivers that
    /// are not deprecated. Stamped onto built-ins at registration time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deprecated: Option<DeprecationInfo>,
}

/// The complete interface every database driver plugin must implement.
///
/// The `schema` parameter is `Option<&str>` throughout. Drivers that do not
/// use schemas (MySQL, SQLite) simply ignore it. Drivers that do (PostgreSQL)
/// fall back to `"public"` when it is `None`.
#[async_trait]
pub trait DatabaseDriver: Send + Sync {
    /// No SQL fallback: debugging requires a native, isolated driver session.
    async fn routine_debug(
        &self,
        _params: &ConnectionParams,
        _version: u32,
        _command: &crate::routine_debug::DebugCommand,
    ) -> Result<crate::routine_debug::DebugResponse, String> {
        Err("Routine debugging is not supported by this driver".into())
    }

    // --- Metadata -----------------------------------------------------------

    fn manifest(&self) -> &PluginManifest;

    /// Optional connection-scoped extension envelope for external plugins.
    async fn call_extension(
        &self,
        _request: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        Err("This driver does not support plugin extensions".into())
    }

    fn has_connection_metadata(&self) -> bool {
        false
    }

    /// Optionally bind connection-dependent metadata to an isolated driver
    /// snapshot. Static drivers retain the registered instance and make no RPC.
    async fn for_connection(
        &self,
        _params: &ConnectionParams,
    ) -> Result<Option<std::sync::Arc<dyn DatabaseDriver>>, String> {
        Ok(None)
    }

    /// Drop cached discovery results on reconnect. Static drivers do nothing.
    async fn invalidate_connection_metadata(&self, _connection_id: Option<&str>) {}

    /// Drop cached discovery results for one tenant (and optional connection).
    /// Static drivers do nothing.
    async fn invalidate_tenant_connection_metadata(
        &self,
        _tenant_id: &str,
        _connection_id: Option<&str>,
    ) {
    }

    /// Bind resolved connection params (with the browsed database already
    /// applied) to a driver snapshot, so SQL builders whose signature carries
    /// no params (create table/column/index, routine template) can still
    /// forward the connection context. Static drivers return `None` and keep
    /// using the registered instance. No RPC is made.
    fn bind_connection_params(
        &self,
        _params: &ConnectionParams,
    ) -> Option<std::sync::Arc<dyn DatabaseDriver>> {
        None
    }

    /// Returns the list of data types supported by this driver.
    fn get_data_types(&self) -> Vec<DataTypeInfo>;

    /// Maps a generic inferred type (emitted by the clipboard parser) to the
    /// concrete type name that this driver prefers. The input `kind` is one of
    /// `INTEGER`, `REAL`, `BOOLEAN`, `DATE`, `DATETIME`, `TEXT`, `JSON`.
    ///
    /// The default implementation returns the input unchanged so that drivers
    /// whose type names already match the generic kinds (e.g. SQLite) need no
    /// override.
    fn map_inferred_type(&self, kind: &str) -> String {
        kind.to_string()
    }

    /// Builds the connection URL string for this driver.
    fn build_connection_url(&self, params: &ConnectionParams) -> Result<String, String>;

    /// Shuts down any background resources held by this driver (e.g. a plugin subprocess).
    /// Built-in sqlx-based drivers hold no background process; the default is a no-op.
    async fn shutdown(&self) {}

    /// Refresh a running plugin's settings without stopping its process.
    async fn sync_plugin_settings(
        &self,
        _settings: HashMap<String, serde_json::Value>,
    ) -> Result<(), String> {
        Err("This driver does not support plugin settings synchronization".into())
    }

    /// Like [`shutdown`](Self::shutdown), but stops the background process at
    /// once instead of letting in-flight calls finish. For a host that is
    /// exiting, when no caller is left to read their results.
    async fn terminate(&self) {
        self.shutdown().await
    }

    /// Returns the OS process ID of the subprocess backing this driver, if any.
    /// Built-in drivers always return `None`.
    fn pid(&self) -> Option<u32> {
        None
    }

    /// Lightweight health check on an existing connection/pool.
    /// Built-in drivers override this with a pool-based check; plugin drivers
    /// delegate via JSON-RPC. The default falls back to `test_connection`.
    async fn ping(&self, params: &ConnectionParams) -> Result<(), String> {
        self.test_connection(params).await
    }

    /// Tests connectivity. Default implementation uses `build_connection_url` + sqlx.
    /// Plugin drivers that manage their own connections should override this.
    async fn test_connection(&self, params: &ConnectionParams) -> Result<(), String> {
        let url = self.build_connection_url(params)?;
        let options = AnyConnectOptions::from_str(&url).map_err(|e| e.to_string())?;
        let mut conn: AnyConnection = AnyConnection::connect_with(&options)
            .await
            .map_err(|e: sqlx::Error| e.to_string())?;
        conn.ping().await.map_err(|e: sqlx::Error| e.to_string())?;
        Ok(())
    }

    // --- Database / schema discovery ----------------------------------------

    async fn get_databases(&self, params: &ConnectionParams) -> Result<Vec<String>, String>;
    async fn get_schemas(&self, params: &ConnectionParams) -> Result<Vec<String>, String>;

    // --- Schema inspection ---------------------------------------------------

    async fn get_tables(
        &self,
        params: &ConnectionParams,
        schema: Option<&str>,
    ) -> Result<Vec<TableInfo>, String>;

    async fn get_columns(
        &self,
        params: &ConnectionParams,
        table: &str,
        schema: Option<&str>,
    ) -> Result<Vec<TableColumn>, String>;

    /// Returns a bounded, structured schema context for AI features.
    ///
    /// Drivers may override this to use a database-specific batch query. The
    /// default implementation composes the context from the standard metadata
    /// methods, so existing external plugins work without a protocol update.
    async fn get_ai_schema_context(
        &self,
        params: &ConnectionParams,
        schema: Option<&str>,
        max_tables: usize,
    ) -> Result<AiSchemaContext, String> {
        crate::ai_schema_context::load_from_driver(self, params, schema, max_tables).await
    }

    async fn get_foreign_keys(
        &self,
        params: &ConnectionParams,
        table: &str,
        schema: Option<&str>,
    ) -> Result<Vec<ForeignKey>, String>;

    async fn get_indexes(
        &self,
        params: &ConnectionParams,
        table: &str,
        schema: Option<&str>,
    ) -> Result<Vec<Index>, String>;

    // --- Views --------------------------------------------------------------

    async fn get_views(
        &self,
        params: &ConnectionParams,
        schema: Option<&str>,
    ) -> Result<Vec<ViewInfo>, String>;

    async fn get_view_definition(
        &self,
        params: &ConnectionParams,
        view_name: &str,
        schema: Option<&str>,
    ) -> Result<String, String>;

    async fn get_view_columns(
        &self,
        params: &ConnectionParams,
        view_name: &str,
        schema: Option<&str>,
    ) -> Result<Vec<TableColumn>, String>;

    async fn create_view(
        &self,
        params: &ConnectionParams,
        view_name: &str,
        definition: &str,
        schema: Option<&str>,
    ) -> Result<(), String>;

    async fn alter_view(
        &self,
        params: &ConnectionParams,
        view_name: &str,
        definition: &str,
        schema: Option<&str>,
    ) -> Result<(), String>;

    async fn drop_view(
        &self,
        params: &ConnectionParams,
        view_name: &str,
        schema: Option<&str>,
    ) -> Result<(), String>;

    // --- Materialized views -------------------------------------------------
    // Default impls return empty / unsupported so drivers without materialized
    // views (MySQL, SQLite, plugins) need no changes; the UI hides the group
    // unless `DriverCapabilities::materialized_views` is set.

    async fn get_materialized_views(
        &self,
        _params: &ConnectionParams,
        _schema: Option<&str>,
    ) -> Result<Vec<ViewInfo>, String> {
        Ok(Vec::new())
    }

    async fn get_materialized_view_columns(
        &self,
        _params: &ConnectionParams,
        _view_name: &str,
        _schema: Option<&str>,
    ) -> Result<Vec<TableColumn>, String> {
        Ok(Vec::new())
    }

    async fn get_materialized_view_definition(
        &self,
        _params: &ConnectionParams,
        _view_name: &str,
        _schema: Option<&str>,
    ) -> Result<String, String> {
        Err("Materialized views are not supported by this driver".to_string())
    }

    async fn refresh_materialized_view(
        &self,
        _params: &ConnectionParams,
        _view_name: &str,
        _schema: Option<&str>,
    ) -> Result<(), String> {
        Err("Materialized views are not supported by this driver".to_string())
    }

    // --- Routines -----------------------------------------------------------

    async fn get_routines(
        &self,
        params: &ConnectionParams,
        schema: Option<&str>,
    ) -> Result<Vec<RoutineInfo>, String>;

    /// `identity_args` narrows the lookup to ONE routine where a name is not
    /// enough to name one. PostgreSQL overloads, so a schema and a name there
    /// identify a set, and every read below used to take `LIMIT 1` out of it
    /// and answer about whichever row came back (#893). Carries the signature
    /// `get_routines` reported for the row the user clicked; `None` asks for
    /// the old behaviour, still right on the dialects that cannot overload.
    async fn get_routine_parameters(
        &self,
        params: &ConnectionParams,
        routine_name: &str,
        schema: Option<&str>,
        identity_args: Option<&str>,
    ) -> Result<Vec<RoutineParameter>, String>;

    async fn get_routine_definition(
        &self,
        params: &ConnectionParams,
        routine_name: &str,
        routine_type: &str,
        schema: Option<&str>,
        identity_args: Option<&str>,
    ) -> Result<String, String>;

    // --- Routine management (gated by `DriverCapabilities::routine_management`)

    /// Builds an executable invocation script for a routine from the
    /// argument values collected in the run-routine UI. The script is opened
    /// in an editor tab so the user can review it before running.
    ///
    /// The default covers the common shape (`CALL proc(...)` /
    /// `SELECT fn(...)`); dialects with richer conventions (MySQL `OUT`
    /// session variables, PostgreSQL set-returning functions) override it.
    /// `identity_args` identifies the selected overload when the driver provided one.
    async fn build_routine_call_sql(
        &self,
        _params: &ConnectionParams,
        routine_name: &str,
        routine_type: &str,
        args: &[RoutineCallArg],
        schema: Option<&str>,
        _identity_args: Option<&str>,
    ) -> Result<String, String> {
        Ok(crate::drivers::common::generic_routine_call_sql(
            routine_name,
            routine_type,
            args,
            schema,
            &self.manifest().capabilities.identifier_quote,
        ))
    }

    /// Returns a starter script for creating a new routine of the given
    /// type, opened in an editor tab. Dialect-specific (delimiters, body
    /// quoting), so the default is a bare ISO-ish skeleton.
    async fn routine_create_template(
        &self,
        routine_type: &str,
        _schema: Option<&str>,
    ) -> Result<String, String> {
        let keyword = if routine_type.eq_ignore_ascii_case("FUNCTION") {
            "FUNCTION"
        } else {
            "PROCEDURE"
        };
        Ok(format!(
            "CREATE {keyword} my_routine()\nBEGIN\n    -- routine body\nEND"
        ))
    }

    /// Returns an executable script for editing an existing routine. The
    /// default assumes `get_routine_definition` already yields a re-runnable
    /// statement (true for PostgreSQL's `CREATE OR REPLACE`); dialects whose
    /// definition is not directly re-executable (MySQL needs `DROP` +
    /// `DELIMITER` wrapping) override it.
    async fn get_routine_edit_script(
        &self,
        params: &ConnectionParams,
        routine_name: &str,
        routine_type: &str,
        schema: Option<&str>,
        identity_args: Option<&str>,
    ) -> Result<String, String> {
        self.get_routine_definition(params, routine_name, routine_type, schema, identity_args)
            .await
    }

    /// Drops a routine. The default issues a generic
    /// `DROP PROCEDURE|FUNCTION`; dialects that identify routines by
    /// signature (PostgreSQL overloads) override it.
    async fn drop_routine(
        &self,
        params: &ConnectionParams,
        routine_name: &str,
        routine_type: &str,
        schema: Option<&str>,
        /* Unused by the generic statement: a dialect that needs a signature to
        name one routine overrides this, as the PostgreSQL driver does */
        _identity_args: Option<&str>,
    ) -> Result<(), String> {
        let sql = crate::drivers::common::generic_drop_routine_sql(
            routine_name,
            routine_type,
            schema,
            &self.manifest().capabilities.identifier_quote,
        );
        self.execute_query(params, &sql, None, 1, schema)
            .await
            .map(|_| ())
    }

    // --- Query execution ----------------------------------------------------

    async fn execute_query(
        &self,
        params: &ConnectionParams,
        query: &str,
        limit: Option<u32>,
        page: u32,
        schema: Option<&str>,
    ) -> Result<QueryResult, String>;

    /// Runs a sequence of statements that may depend on connection-local
    /// session state (`SET @var`, `LAST_INSERT_ID()`, `BEGIN`/`COMMIT`,
    /// `TEMPORARY TABLE`, `PREPARE`/`EXECUTE`). Built-in drivers override
    /// this to acquire a single physical connection from the pool and run
    /// every statement on it, in order, so session-local state survives.
    ///
    /// The default implementation falls back to calling `execute_query`
    /// sequentially: statements run in order but each acquires its own
    /// pooled connection, so session state is NOT preserved. Plugin drivers
    /// that need that continuity must override this method.
    ///
    /// The outer `Result` represents a batch-level setup failure (e.g.
    /// acquiring a connection). Per-statement failures are reported inside
    /// `BatchStatementResult` so earlier successful statements still reach
    /// the UI.
    async fn execute_batch(
        &self,
        params: &ConnectionParams,
        queries: &[String],
        limit: Option<u32>,
        page: u32,
        schema: Option<&str>,
        on_progress: Option<&BatchProgressFn>,
    ) -> Result<Vec<BatchStatementResult>, String> {
        let mut results = Vec::with_capacity(queries.len());
        for (idx, q) in queries.iter().enumerate() {
            let start = std::time::Instant::now();
            let outcome = self.execute_query(params, q, limit, page, schema).await;
            let res = BatchStatementResult::from_outcome(start, outcome);
            if let Some(cb) = on_progress {
                cb(idx, &res);
            }
            results.push(res);
        }
        Ok(results)
    }

    /// `execute_query` with the caller's connection carried across calls.
    ///
    /// One statement at a time is how a transaction is actually driven, so
    /// the single-statement path needs the same pinning as a batch: without
    /// it `BEGIN`, the changes and `COMMIT` each land on a different pooled
    /// connection. See [`Self::execute_batch_in_session`].
    ///
    /// The default implementation delegates to [`Self::execute_query`] and
    /// always reports `false`, so a driver that does not pin is unchanged.
    async fn execute_query_in_session(
        &self,
        params: &ConnectionParams,
        query: &str,
        limit: Option<u32>,
        page: u32,
        schema: Option<&str>,
        _session: Option<QuerySession<'_>>,
    ) -> Result<(QueryResult, bool), String> {
        let result = self
            .execute_query(params, query, limit, page, schema)
            .await?;
        Ok((result, false))
    }

    /// `execute_query` with the database itself refusing writes.
    ///
    /// Used for MCP queries that run without the user's approval because
    /// they were classified as reads. Keyword classification cannot see what
    /// a function call does, so built-in drivers run the statement in a
    /// read-only transaction that is always rolled back, and the database
    /// rejects any write the classifier missed.
    ///
    /// The default implementation delegates to [`Self::execute_query`], so a
    /// driver that keeps it has classification as its only safeguard. A
    /// plugin driver closes that gap by declaring
    /// `capabilities.read_only_queries` and implementing the
    /// `execute_read_only_query` RPC, which `RpcDriver` then calls instead.
    async fn execute_read_only_query(
        &self,
        params: &ConnectionParams,
        query: &str,
        limit: Option<u32>,
        page: u32,
        schema: Option<&str>,
    ) -> Result<QueryResult, String> {
        self.execute_query(params, query, limit, page, schema).await
    }

    /// Runs a read that `cancel` can stop, and reports whether it stopped.
    ///
    /// [`Cancellable::Stopped`] is a promise that the statement is no longer
    /// running (or never started), so return it only when the database said
    /// so. A driver stops its own statement here, on the connection it runs
    /// on: [`Self::cancel_server_session`] acts on any session of the server
    /// and is not a way to do this.
    ///
    /// The default drops the query, which every driver answers by asking its
    /// database to stop, and reports [`Cancellable::Unconfirmed`].
    async fn execute_cancellable(
        &self,
        query: CancellableQuery<'_>,
        cancel: &crate::commands::TransactionalCancelSignal,
    ) -> Result<Cancellable<QueryResult>, String> {
        let CancellableQuery {
            params,
            query,
            limit,
            schema,
            read_only,
        } = query;
        let run = if read_only {
            self.execute_read_only_query(params, query, limit, 1, schema)
        } else {
            self.execute_query(params, query, limit, 1, schema)
        };
        drop_on_cancel(cancel, run).await
    }

    /// Counts the rows `query` returns by reading them, when the database
    /// refuses `SELECT COUNT(*) FROM (<query>)` for repeated column names
    /// (MySQL error 1060). `Ok(None)` when it cannot count them that way;
    /// `Err` when the query timeout stops the read.
    async fn count_rows_by_reading(
        &self,
        _params: &ConnectionParams,
        _query: &str,
        _schema: Option<&str>,
    ) -> Result<Option<u64>, String> {
        Ok(None)
    }

    /// Optional: classify `query` in the driver's own query language, for the
    /// read-only policies: the MCP read-only mode, the MCP approval gate and
    /// saved read-only connections.
    ///
    /// `Ok(None)` means the driver does not classify, and the host reads the
    /// query as SQL. `Ok(Some(kind))` is one of `"select"`, `"write"`,
    /// `"ddl"` or `"unknown"`, and has to come from the parser that executes
    /// the query. An `Err` is a failed classification: callers treat it as
    /// `"unknown"`, never as a reason to read the query as SQL, because the
    /// host's SQL classifier knows nothing about this driver's language.
    async fn classify_query(
        &self,
        _params: &ConnectionParams,
        _query: &str,
    ) -> Result<Option<&'static str>, String> {
        Ok(None)
    }

    /// `execute_batch` with the caller's connection carried across calls.
    ///
    /// `session` identifies a long-lived caller — an editor tab. When a
    /// batch leaves an explicit transaction open, a driver that implements
    /// this keeps the physical connection reserved for that session instead
    /// of returning it to the pool, so the next batch from the same tab
    /// continues the same transaction: `BEGIN`, changes, verify, `COMMIT`,
    /// each as its own run.
    ///
    /// The returned flag reports whether the session is still inside a
    /// transaction after the batch, so the UI can show it and release the
    /// connection on close.
    ///
    /// The default implementation delegates to [`Self::execute_batch`] and
    /// always reports `false`: statements within one batch still share a
    /// connection, but nothing is held afterwards.
    async fn execute_batch_in_session(
        &self,
        params: &ConnectionParams,
        queries: &[String],
        limit: Option<u32>,
        page: u32,
        schema: Option<&str>,
        _session: Option<QuerySession<'_>>,
        on_progress: Option<&BatchProgressFn>,
    ) -> Result<(Vec<BatchStatementResult>, bool), String> {
        let results = self
            .execute_batch(params, queries, limit, page, schema, on_progress)
            .await?;
        Ok((results, false))
    }

    /// Executes `queries` inside a single atomic transaction on one physical
    /// connection (`BEGIN`/`COMMIT`/`ROLLBACK`), stopping on statement error or
    /// cooperative `cancel` signal and returning any rollback error explicitly.
    async fn execute_transactional_batch(
        &self,
        _params: &ConnectionParams,
        _queries: &[String],
        _schema: Option<&str>,
        _cancel: &crate::commands::TransactionalCancelSignal,
        _on_progress: Option<&TransactionalProgressFn>,
    ) -> Result<crate::models::TransactionalBatchResult, String> {
        Err(
            "This driver does not guarantee single-connection transactional batch execution"
                .to_string(),
        )
    }

    /// Roll back and release any connection pinned to `session_id`.
    ///
    /// Called when the owning tab closes. Drivers that do not pin
    /// connections have nothing to do.
    async fn release_session(&self, _session_id: &str) {}

    /// Commit the transaction `session_id` holds and release its connection,
    /// for the editor's Commit button. A session with no open transaction has
    /// nothing to commit and succeeds. Required with
    /// [`DriverCapabilities::manual_commit`].
    ///
    /// After an error the caller asks [`Self::session_in_transaction`]: a
    /// failed commit may have ended the transaction (PostgreSQL rolls it back)
    /// or left it open.
    async fn commit_session(&self, _session_id: &str) -> Result<(), String> {
        Err(MANUAL_COMMIT_UNSUPPORTED.to_string())
    }

    /// Roll back the transaction `session_id` holds and release its
    /// connection, for the editor's Rollback button. Unlike
    /// [`Self::release_session`] a failure is reported. Required with
    /// [`DriverCapabilities::manual_commit`].
    async fn rollback_session(&self, _session_id: &str) -> Result<(), String> {
        Err(MANUAL_COMMIT_UNSUPPORTED.to_string())
    }

    /// Rolls back and releases `session_id` without borrowing the driver.
    ///
    /// [`Self::execute_in_transaction`] spawns it when its future is dropped
    /// (a cancelled import) before the session was released. Drivers that do
    /// not pin connections have nothing to do.
    fn abandoned_transaction_cleanup(
        &self,
        _params: &ConnectionParams,
        _schema: Option<&str>,
        _session_id: &str,
    ) -> Option<futures::future::BoxFuture<'static, ()>> {
        None
    }

    /// Runs `queries` in one transaction: either all of them apply, or none
    /// does and the first failure is returned. Returns one result per query.
    ///
    /// The default opens the transaction under a session of its own, runs
    /// each query there with [`Self::execute_query_in_session`] and ends it
    /// with `COMMIT` or `ROLLBACK`, so it needs a driver that keeps a
    /// session's connection while its transaction is open. A driver that does
    /// not is refused after the `BEGIN`, before any of `queries` runs. A query
    /// after which the session reports no open transaction stops the run with
    /// an error. Queries go one by one, not through
    /// [`Self::execute_batch_in_session`], whose fallback for plugins without
    /// `execute_query_batch` runs them outside the session. Drivers that run a
    /// whole batch on one connection override this to stop at the first failure.
    async fn execute_in_transaction(
        &self,
        params: &ConnectionParams,
        queries: &[String],
        schema: Option<&str>,
    ) -> Result<Vec<QueryResult>, String> {
        let session = format!("transaction-{}", uuid::Uuid::new_v4());
        let begin = match self.manifest().capabilities.sql_dialect {
            Some(SqlDialect::Mssql) => "BEGIN TRANSACTION",
            _ => "BEGIN",
        };
        let mut cleanup = SpawnOnDrop(self.abandoned_transaction_cleanup(params, schema, &session));
        // `BEGIN` opens the transaction: the session runs in auto-commit.
        let import_session = QuerySession {
            id: &session,
            manual_commit: false,
        };
        let outcome = async {
            let (_, in_transaction) = self
                .execute_query_in_session(params, begin, None, 1, schema, Some(import_session))
                .await?;
            if !in_transaction {
                return Err(format!(
                    "{} keeps no transaction open across statements",
                    self.manifest().name
                ));
            }
            let mut applied = Vec::with_capacity(queries.len());
            for query in queries {
                let error = match self
                    .execute_query_in_session(params, query, None, 1, schema, Some(import_session))
                    .await
                {
                    Ok((result, true)) => {
                        applied.push(result);
                        continue;
                    }
                    Ok((_, false)) => format!(
                        "{} ended the transaction during an import statement; \
                         statements before it may have been committed",
                        self.manifest().name
                    ),
                    Err(error) => error,
                };
                let _ = self
                    .execute_query_in_session(
                        params,
                        "ROLLBACK",
                        None,
                        1,
                        schema,
                        Some(import_session),
                    )
                    .await;
                return Err(error);
            }
            self.execute_query_in_session(params, "COMMIT", None, 1, schema, Some(import_session))
                .await?;
            Ok(applied)
        }
        .await;
        self.release_session(&session).await;
        cleanup.0 = None;
        outcome
    }

    /// Lossless page of a `SELECT`, for table-to-table copy. Only called when
    /// `capabilities.table_copy` is set. `session_id` pins one snapshot (and
    /// one cursor) across pages; the caller releases it with
    /// [`Self::release_session`] on every exit path.
    async fn read_rows(
        &self,
        _params: &ConnectionParams,
        _query: &str,
        _limit: u32,
        _page: u32,
        _schema: Option<&str>,
        _session_id: &str,
    ) -> Result<CopyRows, String> {
        Err("This driver does not support table copy".to_string())
    }

    /// Writes one batch of typed rows into `table` in a single transaction.
    /// Only called when `capabilities.table_copy` is set.
    async fn insert_records(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _schema: Option<&str>,
        _rows: Vec<serde_json::Map<String, serde_json::Value>>,
        _skip_conflicts: bool,
    ) -> Result<CopyInsertOutcome, String> {
        Err("This driver does not support table copy".to_string())
    }

    /// Whether `session_id` is still inside a transaction, asked after a
    /// failed or cancelled run, which returns no flag. A driver that pins only
    /// while a transaction is open can answer with whether it holds a pinned
    /// connection. `None` means it cannot tell, and the caller leaves the
    /// reported state as it was.
    async fn session_in_transaction(&self, _session_id: &str) -> Option<bool> {
        None
    }

    /// Runs EXPLAIN (or EXPLAIN ANALYZE) on the given query and returns a
    /// parsed execution plan tree. Drivers that do not support EXPLAIN can
    /// rely on the default implementation which returns an error.
    async fn explain_query(
        &self,
        _params: &ConnectionParams,
        _query: &str,
        _analyze: bool,
        _schema: Option<&str>,
    ) -> Result<ExplainQueryOutput, String> {
        Err("EXPLAIN not supported by this driver".into())
    }

    // --- CRUD ---------------------------------------------------------------

    async fn insert_record(
        &self,
        params: &ConnectionParams,
        table: &str,
        data: HashMap<String, serde_json::Value>,
        schema: Option<&str>,
        max_blob_size: u64,
    ) -> Result<u64, String>;

    async fn update_record(
        &self,
        params: &ConnectionParams,
        table: &str,
        pk_map: &std::collections::HashMap<String, serde_json::Value>,
        col_name: &str,
        new_val: serde_json::Value,
        schema: Option<&str>,
        max_blob_size: u64,
    ) -> Result<u64, String>;

    /// Updates `col_name` to `new_val` only when every column in `expected_values`
    /// still matches its loaded value on the server (optimistic concurrency control).
    ///
    /// Built-in SQL drivers (`sqlite`, `postgres`, `mysql`) fold `expected_values`
    /// atomically into the SQL `WHERE` clause and return `Ok(0)` if the row was
    /// modified concurrently or deleted.
    ///
    /// **Non-comparable column fallback:** Types that cannot be reliably compared
    /// with `=` (binary/BLOB, JSON/JSONB, hstore, geometric, composite structured,
    /// and floating-point REAL/FLOAT/DOUBLE columns) must be omitted from
    /// `expected_values` so updates fall back safely to PK-only matching without
    /// spurious equality failures or SQL type errors.
    ///
    /// **Plugin drivers:** Third-party plugin drivers only implement the base
    /// `update_record` RPC unless they opt into `capabilities.optimistic_concurrency`.
    /// When unsupported, this default implementation delegates directly to
    /// [`DatabaseDriver::update_record`].
    #[allow(clippy::too_many_arguments)]
    async fn update_record_with_expected(
        &self,
        params: &ConnectionParams,
        table: &str,
        pk_map: &std::collections::HashMap<String, serde_json::Value>,
        col_name: &str,
        new_val: serde_json::Value,
        expected_values: Option<&std::collections::HashMap<String, serde_json::Value>>,
        schema: Option<&str>,
        max_blob_size: u64,
    ) -> Result<u64, String> {
        let _ = expected_values;
        self.update_record(
            params,
            table,
            pk_map,
            col_name,
            new_val,
            schema,
            max_blob_size,
        )
        .await
    }

    async fn delete_record(
        &self,
        params: &ConnectionParams,
        table: &str,
        pk_map: &std::collections::HashMap<String, serde_json::Value>,
        schema: Option<&str>,
    ) -> Result<u64, String>;

    // --- BLOB helpers (optional, built-in drivers only) ---------------------

    async fn save_blob_to_file(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _col_name: &str,
        _pk_map: &std::collections::HashMap<String, serde_json::Value>,
        _schema: Option<&str>,
        _file_path: &str,
    ) -> Result<(), String> {
        Err("BLOB file export not supported by this driver".into())
    }

    async fn fetch_blob_as_data_url(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _col_name: &str,
        _pk_map: &std::collections::HashMap<String, serde_json::Value>,
        _schema: Option<&str>,
    ) -> Result<String, String> {
        Err("BLOB preview not supported by this driver".into())
    }

    /// Optional: expose the data file at `path` as a read-only relation named
    /// `table` in the database selected by `params`, replacing a relation of
    /// the same name. `format` is one of the driver's
    /// `capabilities.data_files`. Drivers without that capability keep this
    /// default.
    async fn open_data_file(
        &self,
        _params: &ConnectionParams,
        _path: &str,
        _format: &str,
        _table: &str,
    ) -> Result<(), String> {
        Err("Data files are not supported by this driver".into())
    }

    /// Optional SQL preview generation. None asks the host to use its legacy
    /// templates. Built-in and older drivers need no implementation changes.
    async fn get_table_query_template(
        &self,
        _params: &ConnectionParams,
        _request: &crate::models::TableQueryTemplateRequest,
    ) -> Result<Option<String>, String> {
        Ok(None)
    }

    /// Optional column statistics (issue #1137). None asks the host to use
    /// its generic SQL, or to report that the driver has no statistics.
    async fn get_column_stats(
        &self,
        _params: &ConnectionParams,
        _request: &crate::models::ColumnStatsRequest,
    ) -> Result<Option<crate::models::ColumnStatsResult>, String> {
        Ok(None)
    }

    // --- DDL generation (SQL preview) ----------------------------------------

    async fn get_create_table_sql(
        &self,
        _table_name: &str,
        _columns: Vec<ColumnDefinition>,
        _schema: Option<&str>,
    ) -> Result<Vec<String>, String> {
        Err("DDL generation not supported".into())
    }

    async fn get_add_column_sql(
        &self,
        _table: &str,
        _column: ColumnDefinition,
        _schema: Option<&str>,
    ) -> Result<Vec<String>, String> {
        Err("DDL generation not supported".into())
    }

    async fn get_alter_column_sql(
        &self,
        _table: &str,
        _old_column: ColumnDefinition,
        _new_column: ColumnDefinition,
        _schema: Option<&str>,
    ) -> Result<Vec<String>, String> {
        Err("DDL generation not supported".into())
    }

    /// Connection-aware DDL defaults to the existing builder for drivers that
    /// do not need server settings to render literals.
    async fn get_add_column_sql_for_connection(
        &self,
        _params: &ConnectionParams,
        table: &str,
        column: ColumnDefinition,
        schema: Option<&str>,
    ) -> Result<Vec<String>, String> {
        self.get_add_column_sql(table, column, schema).await
    }

    async fn get_alter_column_sql_for_connection(
        &self,
        _params: &ConnectionParams,
        table: &str,
        old_column: ColumnDefinition,
        new_column: ColumnDefinition,
        schema: Option<&str>,
    ) -> Result<Vec<String>, String> {
        self.get_alter_column_sql(table, old_column, new_column, schema)
            .await
    }

    async fn get_create_index_sql(
        &self,
        _table: &str,
        _index_name: &str,
        _columns: Vec<String>,
        _is_unique: bool,
        _schema: Option<&str>,
    ) -> Result<Vec<String>, String> {
        Err("DDL generation not supported".into())
    }

    async fn get_create_foreign_key_sql(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _fk_name: &str,
        _column: &str,
        _ref_table: &str,
        _ref_column: &str,
        _on_delete: Option<&str>,
        _on_update: Option<&str>,
        _schema: Option<&str>,
    ) -> Result<Vec<String>, String> {
        Err("DDL generation not supported".into())
    }

    /// Statement that drops `table`, for engines where a plain `DROP TABLE`
    /// is wrong for some table kinds (snapshots, external tables, ...).
    /// `None` means the host builds its generic `DROP TABLE`. Only plugins
    /// declaring `capabilities.drop_table_sql` are asked.
    async fn get_drop_table_sql(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _schema: Option<&str>,
    ) -> Result<Option<String>, String> {
        Ok(None)
    }

    /// Returns the DDL (e.g. `CREATE TABLE ...`) for an *existing* table, as
    /// used by `dump_database` to write a schema-preserving dump. Distinct
    /// from `get_create_table_sql`, which generates a brand-new statement
    /// from a column list the caller is proposing (used by the Create Table
    /// UI) rather than reflecting a table that already exists.
    async fn get_table_ddl(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _schema: Option<&str>,
    ) -> Result<String, String> {
        Err("Fetching existing table DDL is not supported by this driver".into())
    }

    /// The table's approximate row count from the engine's own statistics,
    /// shown when exporting a table (#709). Cheap: no table scan. `Ok(None)`
    /// when the driver has no such estimate.
    async fn get_approximate_row_count(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _schema: Option<&str>,
    ) -> Result<Option<u64>, String> {
        Ok(None)
    }

    /// Optional whole-file transfers; missing methods retain the host implementation.
    async fn get_database_sql_capabilities(
        &self,
        _params: &ConnectionParams,
    ) -> Result<Option<DatabaseSqlCapabilities>, String> {
        Ok(None)
    }

    async fn export_database_sql(
        &self,
        _params: &ConnectionParams,
        _file_path: &str,
        _options: &DatabaseSqlExportOptions,
    ) -> Result<Option<DatabaseSqlExportResult>, String> {
        Ok(None)
    }

    async fn import_database_sql(
        &self,
        _params: &ConnectionParams,
        _file_path: &str,
        _create_database: bool,
    ) -> Result<Option<DatabaseSqlImportResult>, String> {
        Ok(None)
    }

    /// Renders complete `INSERT` statements for one batch of rows in the
    /// driver's own dialect, for "Export table to SQL" (#709). `rows` are
    /// positional and match `columns`, with values as the driver's own
    /// `execute_query` returns them. `Ok(None)` asks the host to render the
    /// batch itself from the driver's capabilities, which is what built-in
    /// drivers and plugins without the RPC method get.
    async fn render_insert_statements(
        &self,
        _table: &str,
        _schema: Option<&str>,
        _columns: &[String],
        _rows: &[Vec<serde_json::Value>],
    ) -> Result<Option<Vec<String>>, String> {
        Ok(None)
    }

    async fn drop_index(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _index_name: &str,
        _schema: Option<&str>,
    ) -> Result<(), String> {
        Err("Not supported".into())
    }

    async fn drop_foreign_key(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _fk_name: &str,
        _schema: Option<&str>,
    ) -> Result<(), String> {
        Err("Not supported".into())
    }

    // --- Triggers -----------------------------------------------------------

    async fn get_triggers(
        &self,
        _params: &ConnectionParams,
        _schema: Option<&str>,
    ) -> Result<Vec<TriggerInfo>, String> {
        Err("Triggers not supported by this driver".into())
    }

    async fn get_trigger_definition(
        &self,
        _params: &ConnectionParams,
        _trigger_name: &str,
        _table_name: &str,
        _schema: Option<&str>,
    ) -> Result<String, String> {
        Err("Triggers not supported by this driver".into())
    }

    async fn create_trigger(
        &self,
        _params: &ConnectionParams,
        _trigger_sql: &str,
        _schema: Option<&str>,
    ) -> Result<(), String> {
        Err("Triggers not supported by this driver".into())
    }

    async fn drop_trigger(
        &self,
        _params: &ConnectionParams,
        _trigger_name: &str,
        _table_name: &str,
        _schema: Option<&str>,
    ) -> Result<(), String> {
        Err("Triggers not supported by this driver".into())
    }

    // --- User management (gated by `DriverCapabilities::user_management`) ----
    // Defaults return errors so drivers without account management (SQLite,
    // plugins) need no changes; the UI hides the feature unless the
    // capability is set.

    /// Returns the privilege keywords accepted by `apply_db_user_privileges`,
    /// split by scope, so the frontend renders the dialect's own catalog.
    async fn get_db_privilege_catalog(&self) -> Result<crate::models::DbPrivilegeCatalog, String> {
        Err("User management is not supported by this driver".into())
    }

    /// Lists the server accounts visible to the connected user.
    async fn get_db_users(&self, _params: &ConnectionParams) -> Result<Vec<DbUserInfo>, String> {
        Err("User management is not supported by this driver".into())
    }

    async fn list_server_sessions(
        &self,
        _params: &ConnectionParams,
    ) -> Result<Vec<ServerSession>, String> {
        Err("Server sessions are not supported by this driver".into())
    }

    async fn list_server_session_waits(
        &self,
        _params: &ConnectionParams,
    ) -> Result<ServerSessionWaitsResult, String> {
        Ok(ServerSessionWaitsResult::unsupported())
    }

    async fn cancel_server_session(
        &self,
        _params: &ConnectionParams,
        _session_id: &str,
    ) -> Result<(), String> {
        Err("Server sessions are not supported by this driver".into())
    }

    async fn terminate_server_session(
        &self,
        _params: &ConnectionParams,
        _session_id: &str,
    ) -> Result<(), String> {
        Err("Server sessions are not supported by this driver".into())
    }

    /// Returns the grants of one account as raw SQL statements
    /// (e.g. the output of MySQL's `SHOW GRANTS FOR`).
    async fn get_db_user_grants(
        &self,
        _params: &ConnectionParams,
        _user: &str,
        _host: &str,
    ) -> Result<Vec<String>, String> {
        Err("User management is not supported by this driver".into())
    }

    /// Returns one account's privileges parsed per scope (global, database,
    /// table), feeding the checkbox editor. Grants the dialect cannot
    /// represent that way (roles, column-level, proxy) are omitted here and
    /// only appear in `get_db_user_grants`.
    async fn get_db_user_privileges(
        &self,
        _params: &ConnectionParams,
        _user: &str,
        _host: &str,
    ) -> Result<Vec<crate::models::DbUserGrantSet>, String> {
        Err("User management is not supported by this driver".into())
    }

    /// Creates an account with the given password and optional login capability.
    async fn create_db_user(
        &self,
        _params: &ConnectionParams,
        _user: &str,
        _host: &str,
        _password: &str,
        _login: Option<bool>,
    ) -> Result<(), String> {
        Err("User management is not supported by this driver".into())
    }

    /// Drops an account.
    async fn drop_db_user(
        &self,
        _params: &ConnectionParams,
        _user: &str,
        _host: &str,
    ) -> Result<(), String> {
        Err("User management is not supported by this driver".into())
    }

    /// Changes an account's password.
    async fn set_db_user_password(
        &self,
        _params: &ConnectionParams,
        _user: &str,
        _host: &str,
        _password: &str,
    ) -> Result<(), String> {
        Err("User management is not supported by this driver".into())
    }

    /// Grants (`grant == true`) or revokes a set of privileges for an
    /// account. Scope: global (`database == None && schema == None`), one
    /// database (`db.*`), one schema (`SCHEMA "s"`), or one table
    /// (`db.table` / `schema.table` when `table` is `Some`).
    /// Drivers must validate `privileges` against their own allowlist.
    #[allow(clippy::too_many_arguments)]
    async fn apply_db_user_privileges(
        &self,
        _params: &ConnectionParams,
        _user: &str,
        _host: &str,
        _database: Option<&str>,
        _schema: Option<&str>,
        _table: Option<&str>,
        _privileges: &[String],
        _grant: bool,
    ) -> Result<(), String> {
        Err("User management is not supported by this driver".into())
    }

    // --- ER diagram (batch) -------------------------------------------------

    async fn get_schema_snapshot(
        &self,
        params: &ConnectionParams,
        schema: Option<&str>,
    ) -> Result<Vec<TableSchema>, String>;

    async fn get_all_columns_batch(
        &self,
        params: &ConnectionParams,
        schema: Option<&str>,
    ) -> Result<HashMap<String, Vec<TableColumn>>, String>;

    async fn get_all_foreign_keys_batch(
        &self,
        params: &ConnectionParams,
        schema: Option<&str>,
    ) -> Result<HashMap<String, Vec<ForeignKey>>, String>;
}

/// Spawns the held future when dropped, so it outlives a cancelled caller.
pub(crate) struct SpawnOnDrop(pub(crate) Option<futures::future::BoxFuture<'static, ()>>);

impl Drop for SpawnOnDrop {
    fn drop(&mut self) {
        if let (Some(task), Ok(runtime)) = (self.0.take(), tokio::runtime::Handle::try_current()) {
            runtime.spawn(task);
        }
    }
}
