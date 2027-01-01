import type {Dialect} from '@/utils/sqlSplitter';

/**
 * Where one result column comes from, as reported by the driver in
 * `QueryResult.column_sources`. Mirrors `src-tauri/src/models.rs::ColumnSource`.
 * The driver only reports origins; the host decides what is editable.
 */
export interface ColumnSource {
    /** Omitted for engines without schemas. */
    schema?: string;
    /** Original table name (a collection name for non-SQL plugins). */
    table: string;
    /** Original column name, not the output label (a field name for non-SQL plugins). */
    column: string;
    /** Alias of the table in the query; only set when the driver knows it. */
    table_alias?: string;
}

/** Plugin-declared native whole-file backup. The host echoes `format`. */
export interface NativeBackupCapability {
    format: string;
    extension: string;
    label: string;
    description?: string;
}

export interface DatabaseSqlCapabilities {
    format: string;
    native_backup?: NativeBackupCapability | null;
    create_database: boolean;
    requires_empty_target: boolean;
    target_label: string;
}

export interface ConnectionStringExample {
    label: string;
    value: string;
    description?: string;
}

export interface SslModeUrlParam {
    names: string[];
    /** Omitted: the parameter takes the declared modes themselves. */
    values?: Record<string, string>;
}

export interface SslModeUrlExport {
    name: string;
    values?: Record<string, string>;
}

/** Mirrors `src-tauri/src/drivers/ssl_modes.rs`. */
export interface SslModesDeclaration {
    /** From the weakest to the strongest. */
    modes: string[];
    default: string;
    verifying_modes?: string[];
    url_params?: SslModeUrlParam[];
    url_export?: SslModeUrlExport;
}

export interface DriverCapabilities {
    schemas: boolean;
    views: boolean;
    routines: boolean;
    file_based: boolean;
    folder_based: boolean;
    /** File-based driver that also opens `:memory:` as a temporary database living in
     * the driver process (e.g. DuckDB). Adds an in-memory shortcut to the connection
     * form and skips the file existence check for that path. Defaults to false. */
    in_memory?: boolean;
    /** CamelCase alias accepted for plugin compatibility. */
    inMemory?: boolean;
    /** Data file formats (`csv`, `tsv`, `json`, `ndjson`, `parquet`, ...) the driver
     * exposes as a queryable relation through the optional `open_data_file` RPC.
     * Requires `file_based`. Omitted or empty: the driver does not open data files. */
    data_files?: string[];
    /** The driver exposes a single implicit database (e.g. a flat search/document
     * store like Meilisearch). Skips the database tab + database-name field. */
    single_database?: boolean;
    /** Optional flag to enable/disable connection string import UI for network drivers. Defaults to true when omitted. */
    connection_string?: boolean;
    /** CamelCase alias accepted for plugin compatibility. */
    connectionString?: boolean;
    /** Optional placeholder example shown in the connection string input. */
    connection_string_example?: string;
    /** Optional presets shown beside the connection string field. */
    connection_string_examples?: ConnectionStringExample[];
    /** CamelCase alias accepted for plugin compatibility. */
    connectionStringExample?: string;
    /** CamelCase alias accepted for plugin compatibility. */
    connectionStringExamples?: ConnectionStringExample[];
    /** The driver consumes the raw connection URI verbatim instead of the decomposed
     * host/port/database fields. Set by drivers whose scheme carries semantics the
     * decomposition would destroy (e.g. the DNS seedlist lookup implied by
     * `mongodb+srv://`). Defaults to false. */
    connection_uri?: boolean;
    /** CamelCase alias accepted for plugin compatibility. */
    connectionUri?: boolean;
    /** Additional URI schemes handled by this driver, beyond its own id and the scheme
     * of `connection_string_example` (e.g. ["mongodb+srv"]). */
    connection_uri_schemes?: string[];
    /** CamelCase alias accepted for plugin compatibility. */
    connectionUriSchemes?: string[];
    /** The driver sends its connections through the SOCKS5 proxy given in
     * `socks5_proxy_host`/`socks5_proxy_port` (plus `socks5_proxy_username`/
     * `socks5_proxy_password` when set). With SSH enabled, the host then opens
     * a dynamic forward instead of rewriting host/port. Defaults to false. */
    socks5_proxy?: boolean;
    /** CamelCase alias accepted for plugin compatibility. */
    socks5Proxy?: boolean;
    identifier_quote: string;
    alter_primary_key: boolean;
    // SQL generation capabilities (optional, default to '' / false when not present)
    auto_increment_keyword?: string;
    serial_type?: string;
    inline_pk?: boolean;
    /** Opts Generate SQL into the optional get_table_query_template RPC. Defaults to false. */
    table_query_templates?: boolean;
    /** The table filter and sort are query documents (`{ field: 'value' }`), not SQL. Defaults to false. */
    query_documents?: boolean;
    /** DDL builders honour ColumnDefinition.comment; shows the column description field. Defaults to false. */
    column_comments?: boolean;
    /** Opts the explorer's Drop table action into the optional get_drop_table_sql RPC. Defaults to false. */
    drop_table_sql?: boolean;
    /** Opts the column statistics popover into the optional get_column_stats RPC.
     * Defaults to false: SQL-compatible drivers (see `speaksGenericSql`) keep the
     * host's generic SQL, the others don't show the menu entry. */
    column_stats?: boolean;
    /** The driver classifies queries in its own query language through the
     * optional classify_query RPC, for the read-only policies: the MCP read-only
     * mode, the MCP approval gate and saved read-only connections. Defaults to
     * false: the host reads every query as SQL. A `select` verdict only counts
     * when the driver also declares `read_only_queries` (or `readonly`). */
    query_classification?: boolean;
    /** Honours query_timeout_secs: the driver stops a statement on the server
     * once the limit passes. Shows the query-timeout field in the connection
     * modal. Built-in PostgreSQL sets this; plugins opt in. Defaults to false. */
    query_timeout?: boolean;
    /** Honours expected_values on update_record and returns 0 affected rows when
     * loaded values changed or the row was deleted on the server. Built-in
     * PostgreSQL, MySQL and SQLite set this; plugins opt in. Defaults to false. */
    optimistic_concurrency?: boolean;
    // DDL capabilities (optional, default to false when not present)
    alter_column?: boolean;
    create_foreign_keys?: boolean;
    /** true for API-based plugins that need no host/port/credentials (e.g. public REST APIs). Hides the entire connection form. */
    no_connection_required?: boolean;
    /** Supports connecting through a Unix socket on this machine instead of host:port
     * (shows the local Socket Path field in the connection modal).
     * Built-in network drivers (postgres, mysql) set this; plugins opt in via their manifest. Defaults to false. */
    unix_socket?: boolean;
    /** Whether the driver supports table and column management (CREATE TABLE, ADD/MODIFY/DROP COLUMN, DROP TABLE). Does not control index or FK operations. Defaults to true. */
    manage_tables?: boolean;
    /** When true, the driver is read-only: all data modification operations (INSERT, UPDATE, DELETE) are disabled in the UI. Table/column management is also hidden regardless of manage_tables. Defaults to false. */
    readonly?: boolean;
    /** Implements the protected execute_read_only_query RPC. Defaults to false. */
    read_only_queries?: boolean;
    /** A readonly driver supports literal SET/RESET SESSION scoped to an editor session. Defaults to false. */
    readonly_session_properties?: boolean;
    /** Supports the editor's Manual commit mode: a tab's statements share one
     * transaction until Commit or Rollback, and the driver reports when it
     * ends. Without it the editor stays in auto-commit. Defaults to false. */
    manual_commit?: boolean;
    /** Lets the user undo an approved MCP `UPDATE` or `DELETE`. Requires
     * `manual_commit` and `sql_dialect: "postgres"`. Defaults to false. */
    write_undo?: boolean;
    /** Implements the lossless `read_rows`, `insert_records` and `release_session` RPCs, so tables can be copied row by row to or from this driver. Requires `sql_dialect: "postgres"`. Defaults to false. */
    table_copy?: boolean;
    /** Guarantees single-connection atomic transactional batch execution (`execute_transactional_batch`). Defaults to false. */
    transactional_batch?: boolean;
    /** Offers "Export table to SQL" on table nodes. Defaults to true; non-SQL plugins set false. */
    table_export?: boolean;
    /** Offers "Import table from SQL" on database and schema nodes. Defaults to true; ignored (off) when readonly. */
    table_import?: boolean;
    /** Supports EXPLAIN / query plan visualization. When false, the Visual Explain UI is hidden for connections using this driver. Defaults to false. */
    explain?: boolean;
    /** Supports listing and managing database triggers. Defaults to false. */
    triggers?: boolean;
    /** Supports listing and managing server accounts (users, grants). Defaults to false. */
    user_management?: boolean;
    server_sessions?: boolean;
    /** Supports cancelling a running query on another session without terminating it. Defaults to true when server_sessions is enabled. */
    server_session_cancel?: boolean;
    /** Supports reporting lock-wait blocking relationships between server sessions. */
    server_session_blocking_chains?: boolean;
    /** Supports managing stored routines (run with parameters, create from template, edit, drop). Defaults to false. */
    routine_management?: boolean;
    /** Native routine debugger protocol version, omitted when unsupported or disabled for the connection. */
    routine_debug?: number;
    /** Supports materialized views (e.g. PostgreSQL). When false, the frontend skips fetching materialized views entirely. Defaults to false. */
    materialized_views?: boolean;
    /** Shows the SSL/TLS configuration tab (mode + CA/client cert/key) in the connection modal.
     * Built-in network drivers (postgres, mysql) set this; plugins opt in via their manifest. Defaults to false. */
    supports_ssl?: boolean;
    /** Only used with `supports_ssl`. Omitted: the host's built-in mode lists. */
    ssl_modes?: SslModesDeclaration;
    /**
     * SQL dialect for the statement splitter / classifier. Plugins that
     * omit the field fall back to "postgres" (the dialect everyone got
     * implicitly via the previous splitter).
     */
    sql_dialect?: Dialect;
    /**
     * Declarative SQL syntax extending a preset, for engines no preset
     * describes (see `SqlSyntaxDescriptor`). Resolve it with
     * `resolveSqlSyntax` (`src/utils/sqlSyntax.ts`); never read it directly.
     */
    sql_syntax?: SqlSyntaxDescriptor;
}

/** One quote rule of a declared SQL syntax. */
export interface SqlSyntaxQuote {
    /** `'`, `"`, `` ` `` or `[`. */
    open: string;
    /** Defaults to `open` (`]` for `[`); any other value is invalid. */
    close?: string;
    kind: 'string' | 'identifier';
    /**
     * How a closing quote is escaped inside the run: `double` (`''`, the
     * default), `backslash` (`\'`, no doubling), `both` or `none`.
     */
    escape?: 'double' | 'backslash' | 'both' | 'none';
}

/** How generated boolean literals are written (`sql_syntax.boolean_literals`). */
export type BooleanLiteralStyle = 'keywords' | 'numeric';

/**
 * `capabilities.sql_syntax`: how a plugin's SQL is lexed and how the host
 * writes SQL for it, as data. Every field is optional and overrides the
 * `extends` preset (default: `sql_dialect`). Invalid fields are ignored.
 */
export interface SqlSyntaxDescriptor {
    extends?: Dialect;
    /** Replaces the preset's quote rules (1 to 8, unique `open`). */
    quotes?: SqlSyntaxQuote[];
    triple_quoted_strings?: boolean;
    /** 1–2 ASCII letters each (e.g. `r`, `b`, `rb`, `br`), at most 8. */
    string_prefixes?: string[];
    hash_comments?: boolean;
    nested_block_comments?: boolean;
    line_comment_requires_space?: boolean;
    script_blocks?: boolean;
    /** Firebird PSQL bodies, alternative q-quotes and isql SET TERM directives. */
    psql_blocks?: boolean;
    dollar_quoting?: boolean;
    /** Generated string literals: `standard` (`''`) or `backslash` (`\'`). */
    string_escape?: 'standard' | 'backslash';
    /** Whether `LIKE … ESCAPE '\'` is supported. Defaults to true. */
    like_escape?: boolean;
    /**
     * Generated boolean literals: `keywords` (`TRUE`/`FALSE`) or `numeric`
     * (`1`/`0`). Omitted, each generator keeps its historical form.
     */
    boolean_literals?: BooleanLiteralStyle;
    /** `sql-formatter` language for Format SQL (allowlisted). */
    formatter?: string;
    /** Extra autocomplete keywords (at most 1000, each up to 64 chars). */
    keywords?: string[];
    /** Extra autocomplete function names (same limits as `keywords`). */
    functions?: string[];
}

/** Non-fatal plugin warning queued by the host, e.g. a runtime version mismatch. */
export interface PluginRuntimeWarning {
    plugin_id: string;
    message: string;
}

/** Effective metadata for one connection. The registered manifest stays static. */
export interface ConnectionMetadata {
    capabilities: DriverCapabilities;
    data_types: import('./dataTypes').DataTypeInfo[];
    type_mappings: Record<string, string>;
}

export type PluginSettingType = 'string' | 'boolean' | 'number' | 'select';

export interface PluginSettingDefinition {
    key: string;
    label: string;
    type: PluginSettingType;
    default?: string | boolean | number;
    description?: string;
    required?: boolean;
    options?: string[]; // only when type === "select"
}

/** Deprecation notice for a built-in driver being retired in favour of a
 * standalone plugin. Absent on manifests for drivers that are not deprecated.
 * Stamped onto built-in manifests by the backend at registration time. */
export interface DeprecationInfo {
    /** Driver id of the replacement plugin (e.g. "postgresql"). */
    replacement_id?: string;
    /** Human-readable target removal date (tentative, e.g. "2026-10-05"). */
    removal_date?: string;
    /** App version targeted for removal, if decided. */
    removal_version?: string;
}

export interface ConnectionFieldOverride {
    hidden?: boolean;
    label?: string;
    placeholder?: string;
}

export interface ConnectionFieldOverrides {
    host?: ConnectionFieldOverride;
    port?: ConnectionFieldOverride;
    username?: ConnectionFieldOverride;
    password?: ConnectionFieldOverride;
    database?: ConnectionFieldOverride;
}

export interface PluginManifest {
    id: string;
    name: string;
    version: string;
    description: string;
    default_port: number | null;
    capabilities: DriverCapabilities;
    /** Present on get_driver_manifest when the plugin opts in to discovery. */
    connection_metadata?: boolean;
    /** true for built-in drivers (postgres, mysql, sqlite); false/absent for external plugins */
    is_builtin?: boolean;
    /** Concrete database engine (registry manifest `engine`). Lets the connection
     * catalogue place locally-installed, not-yet-published plugins. */
    engine?: string | null;
    /** Data-model families, primary first (registry manifest `paradigms`). */
    paradigms?: string[];
    /** Default username pre-filled in the connection modal (e.g. "postgres", "root") */
    default_username?: string;
    /** CSS hex color for UI accents (e.g. "#f97316"). Undefined falls back to a neutral color. */
    color?: string;
    /** Icon: a hosted URL (`https://...`) or `data:` URI, resolved to an
     * `<img>` (see the Tabularium manifest docs); or one of the built-in
     * lookup keys "mysql" | "postgres" | "sqlite" | "network" | "database" |
     * "folder-open", resolved to an inline brand/lucide icon. */
    icon?: string;
    /** Plugin-declared setting definitions. Empty/absent for built-in drivers. */
    settings?: PluginSettingDefinition[];
    /** Optional map of generic inferred type names to driver-specific types.
     * Used during paste/import to resolve map_inferred_type() locally. */
    type_mappings?: Record<string, string>;
    /** UI slot declarations. External drivers declaring `connection-modal.setup`
     * own onboarding and hide generic SQL fields even when their UI fails to load.
     * `connection-modal.actions` adds optional setup actions to the standard creation form. */
    ui_extensions?: UIExtensionManifestEntry[];
    /** Deprecation notice for a built-in driver being retired in favour of a
     * plugin. Absent/undefined for non-deprecated drivers. */
    deprecated?: DeprecationInfo;
    /** Raw EXPLAIN parser bundles loaded when this plugin is enabled. */
    explain_parsers?: ExplainParserManifestEntry[];
    /** Optional presentation overrides for host-owned connection fields. */
    connection_fields?: ConnectionFieldOverrides;
}

/** Manifest-level declaration for a plugin-owned EXPLAIN parser bundle. */
export interface ExplainParserManifestEntry {
    engine: string;
    format: string;
    module: string;
    label?: string;
}

/** Manifest-level entry for a UI extension slot. */
export interface UIExtensionManifestEntry {
    /** Use explorer.view.context-menu.items or explorer.table.context-menu.items
     * to target the corresponding Explorer object menu. */
    slot: string;
    module: string;
    order?: number;
    /** If set, the contribution is only active when context.driver matches this value. */
    driver?: string;
    /** @tabularis/plugin-api version used to build this bundle. */
    api_version?: string;
}

/**
 * Locale-aware README payload from the `fetch_plugin_readme` command.
 * `html` is the registry's server-rendered README; `locale` is the locale
 * actually served, which can differ from the requested one when the plugin
 * has no translation for it.
 */
export interface PluginReadme {
    html: string | null;
    locale: string | null;
    available_locales?: string[];
    documentation_url?: string | null;
    /** Repository URL, used to resolve relative image/link paths in the README. */
    repo_url?: string | null;
}

export interface RegistryReleaseWithStatus {
    version: string;
    min_tabularis_version: string | null;
    platform_supported: boolean;
}

export interface RegistryPluginWithStatus {
    id: string;
    name: string;
    description: string;
    author: string;
    homepage: string;
    latest_version: string;
    releases: RegistryReleaseWithStatus[];
    installed_version: string | null;
    update_available: boolean;
    platform_supported: boolean;
    // Richer Tabularium-only fields. All optional so legacy data still works.
    icon?: string | null;
    repo_url?: string | null;
    kind?: string | null;
    tags?: string[];
    category?: string | null;
    downloads?: number | null;
    /** Base URL of the registry that served this plugin (e.g. https://registry.tabularis.dev). */
    registry_base_url?: string | null;
    /** Concrete database the driver connects to (registry manifest extensions.engine). */
    engine?: string | null;
    /** Data-model families, primary first (registry manifest extensions.paradigms). */
    paradigms?: string[];
    /** Registry-assigned verification flag. */
    verified?: boolean;
    /** Deeplink-only: resolved action for the confirmation modal. */
    install_action?: 'install' | 'update' | 'up_to_date' | null;
    /**
     * Release-integrity signature state for the target version (preview path).
     * Distinct from `verified` (admin moderation) — this is the cryptographic
     * signature over the release's asset hashes.
     */
    signature?: 'verified' | 'unsigned' | 'invalid' | 'unknown' | null;
}

export interface InstalledPluginInfo {
    id: string;
    name: string;
    version: string;
    description: string;
}

export interface PluginLoadError {
    plugin_id: string;
    error: string;
}
