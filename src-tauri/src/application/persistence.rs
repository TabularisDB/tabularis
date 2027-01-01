use crate::config::AppConfig;
use crate::persistence::write_private_file;
use crate::preferences::EditorPreferences;
use crate::runtime::{state::ApplicationState, RuntimeContext};
use once_cell::sync::Lazy;
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use uuid::Uuid;

const CONFIG_FILE: &str = "config.json";
const KEYBINDINGS_FILE: &str = "keybindings.json";
const PREFERENCES_DIR: &str = "preferences";

const DEFAULT_SYSTEM_PROMPT: &str = "You are an expert SQL assistant. Your task is to generate a SQL query based on the user's request and the provided database schema.\nReturn ONLY the SQL query, without any markdown formatting, explanations, or code blocks.\n\nSchema:\n{{SCHEMA}}";
const DEFAULT_EXPLAIN_PROMPT: &str =
    "You are a helpful SQL assistant. Explain SQL queries in {{LANGUAGE}}.";
const DEFAULT_EXPLAINPLAN_PROMPT: &str =
    "You are a database performance expert. Analyze the following SQL query and its EXPLAIN plan output. Identify performance bottlenecks, suggest index improvements, and explain the execution strategy. Respond in {{LANGUAGE}}.";
const DEFAULT_CELLNAME_PROMPT: &str = "You are an assistant that generates concise, descriptive names for notebook cells.\nGiven a SQL query or Markdown content, return ONLY a short name (3-6 words max) that describes what the cell does or what it is about.\nDo not include quotes, punctuation, or explanations. Just the name.";
const DEFAULT_TABRENAME_PROMPT: &str = "You are an assistant that generates concise, descriptive names for SQL query result tabs.\nGiven a SQL query, return ONLY a short name (3-6 words max) that describes what the query does.\nDo not include quotes, punctuation, or explanations. Just the name.";

static PERSISTENCE_WRITE_LOCK: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(()));

/// Serialises the whole read-modify-write across processes (desktop app and
/// `tabularis web` share one config file). The process-local mutex above only
/// covers sessions in this process.
struct ConfigFileLock(std::fs::File);

impl ConfigFileLock {
    fn acquire(config_path: &Path) -> Result<Self, String> {
        let parent = config_path
            .parent()
            .ok_or_else(|| "Invalid config path".to_string())?;
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        let file = fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(parent.join(".config.lock"))
            .map_err(|error| error.to_string())?;
        fs2::FileExt::lock_exclusive(&file).map_err(|error| error.to_string())?;
        Ok(Self(file))
    }
}

impl Drop for ConfigFileLock {
    fn drop(&mut self) {
        let _ = fs2::FileExt::unlock(&self.0);
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PromptKind {
    System,
    Explain,
    ExplainPlan,
    CellName,
    TabRename,
}

impl PromptKind {
    fn filename(self) -> &'static str {
        match self {
            Self::System => "prompt_query.txt",
            Self::Explain => "prompt_explain.txt",
            Self::ExplainPlan => "prompt_explainplan.txt",
            Self::CellName => "prompt_cellname.txt",
            Self::TabRename => "prompt_tabrename.txt",
        }
    }

    fn default_prompt(self) -> &'static str {
        match self {
            Self::System => DEFAULT_SYSTEM_PROMPT,
            Self::Explain => DEFAULT_EXPLAIN_PROMPT,
            Self::ExplainPlan => DEFAULT_EXPLAINPLAN_PROMPT,
            Self::CellName => DEFAULT_CELLNAME_PROMPT,
            Self::TabRename => DEFAULT_TABRENAME_PROMPT,
        }
    }
}

#[derive(Debug)]
pub enum PersistenceCommand {
    GetConfig,
    SaveConfig(AppConfig),
    GetConfigJson,
    SaveConfigJson(String),
    GetKeybindings,
    SaveKeybindings(Value),
    GetAllThemes,
    SaveCustomTheme(Value),
    DeleteCustomTheme(String),
    GetPrompt(PromptKind),
    SavePrompt(PromptKind, String),
    ResetPrompt(PromptKind),
    LoadEditorPreferences(String),
    SaveEditorPreferences(String, EditorPreferences),
    DeleteEditorPreferences(String),
    GetLastActiveConnection,
    SetLastActiveConnection(Option<String>),
    GetLastOpenConnections,
    SetLastOpenConnections(Vec<String>),
    SetCliConnectionAccess {
        connection_id: String,
        allowed: bool,
    },
}

#[derive(Clone, Debug, Default)]
pub struct WebSessionPreferences {
    pub last_active_connection_id: Option<String>,
    pub last_open_connection_ids: Vec<String>,
    pub editor_preferences: HashMap<String, EditorPreferences>,
}

pub async fn execute(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    session_id: Option<Uuid>,
    command: PersistenceCommand,
) -> Result<Value, String> {
    match command {
        PersistenceCommand::GetConfig => json(config_for_session(runtime, state, session_id)),
        PersistenceCommand::SaveConfig(config) => {
            save_config_for_session(runtime, state, session_id, config)?;
            Ok(Value::Null)
        }
        PersistenceCommand::GetConfigJson => json(get_config_json(runtime, state, session_id)?),
        PersistenceCommand::SaveConfigJson(content) => {
            save_config_json(runtime, session_id, &content)?;
            Ok(Value::Null)
        }
        PersistenceCommand::GetKeybindings => get_keybindings(runtime),
        PersistenceCommand::SaveKeybindings(keybindings) => {
            save_keybindings(runtime, &keybindings)?;
            Ok(Value::Null)
        }
        PersistenceCommand::GetAllThemes => json(get_all_themes(runtime)?),
        PersistenceCommand::SaveCustomTheme(theme) => {
            save_custom_theme(runtime, theme)?;
            Ok(Value::Null)
        }
        PersistenceCommand::DeleteCustomTheme(theme_id) => {
            delete_custom_theme(runtime, &theme_id)?;
            Ok(Value::Null)
        }
        PersistenceCommand::GetPrompt(kind) => json(get_prompt(runtime, kind)),
        PersistenceCommand::SavePrompt(kind, prompt) => {
            save_prompt(runtime, kind, &prompt)?;
            Ok(Value::Null)
        }
        PersistenceCommand::ResetPrompt(kind) => json(reset_prompt(runtime, kind)?),
        PersistenceCommand::LoadEditorPreferences(connection_id) => json(load_editor_preferences(
            runtime,
            state,
            session_id,
            &connection_id,
        )?),
        PersistenceCommand::SaveEditorPreferences(connection_id, preferences) => {
            save_editor_preferences(runtime, state, session_id, &connection_id, preferences)?;
            Ok(Value::Null)
        }
        PersistenceCommand::DeleteEditorPreferences(connection_id) => {
            delete_editor_preferences(runtime, state, session_id, &connection_id)?;
            Ok(Value::Null)
        }
        PersistenceCommand::GetLastActiveConnection => {
            json(last_active_connection(runtime, state, session_id))
        }
        PersistenceCommand::SetLastActiveConnection(connection_id) => {
            set_last_active_connection(runtime, state, session_id, connection_id)?;
            Ok(Value::Null)
        }
        PersistenceCommand::GetLastOpenConnections => {
            json(last_open_connections(runtime, state, session_id))
        }
        PersistenceCommand::SetLastOpenConnections(connection_ids) => {
            set_last_open_connections(runtime, state, session_id, connection_ids)?;
            Ok(Value::Null)
        }
        PersistenceCommand::SetCliConnectionAccess {
            connection_id,
            allowed,
        } => json(set_cli_connection_access(runtime, &connection_id, allowed)?),
    }
}

pub fn load_config(runtime: &RuntimeContext) -> AppConfig {
    let _guard = PERSISTENCE_WRITE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let config = load_config_path(&runtime.paths.config_dir().join(CONFIG_FILE));
    crate::config::cache_config(&config);
    config
}

pub fn save_config(runtime: &RuntimeContext, update: AppConfig) -> Result<AppConfig, String> {
    let proxy_changed = update.proxy.is_some();
    let saved = update_config(runtime, |config| merge_config(config, update))?;
    if proxy_changed {
        // Drop cached TCP forwards / SSH tunnels that may have been built
        // with the previous proxy (password rotation, protocol switch, …).
        crate::proxy::stop_all_forwards();
        crate::ssh_tunnel::stop_all_tunnels();
    }
    Ok(saved)
}

/// Seed migrated plugin fields under the same lock as ordinary config writes.
/// Existing values and unrelated plugins always win over migration defaults.
pub fn merge_missing_plugin_settings(
    runtime: &RuntimeContext,
    plugin_id: &str,
    defaults: HashMap<String, Value>,
) -> Result<AppConfig, String> {
    update_config(runtime, |config| {
        let settings = &mut config
            .plugins
            .get_or_insert_with(HashMap::new)
            .entry(plugin_id.to_string())
            .or_default()
            .settings;
        for (key, value) in defaults {
            settings.entry(key).or_insert(value);
        }
    })
}

pub fn set_selected_schemas(
    runtime: &RuntimeContext,
    connection_id: String,
    schemas: Vec<String>,
) -> Result<(), String> {
    update_config(runtime, |config| {
        let selections = config
            .selected_schemas
            .get_or_insert_with(std::collections::HashMap::new);
        if schemas.is_empty() {
            selections.remove(&connection_id);
        } else {
            selections.insert(connection_id, schemas);
        }
    })
    .map(|_| ())
}

/// Atomically grant or revoke one connection's CLI access. The read-modify-write
/// happens under the persistence write lock against the current on-disk list,
/// so a stale settings window cannot restore a revoked connection (or drop a
/// concurrently added one).
pub fn set_cli_connection_access(
    runtime: &RuntimeContext,
    connection_id: &str,
    allowed: bool,
) -> Result<Vec<String>, String> {
    let saved = update_config(runtime, |config| {
        let mut list = config.cli_allowed_connections.take().unwrap_or_default();
        list.retain(|id| id != connection_id);
        if allowed {
            list.push(connection_id.to_string());
        }
        config.cli_allowed_connections = Some(list);
    })?;
    Ok(saved.cli_allowed_connections.unwrap_or_default())
}

pub fn set_schema_preference(
    runtime: &RuntimeContext,
    connection_id: String,
    schema: String,
) -> Result<(), String> {
    update_config(runtime, |config| {
        config
            .schema_preferences
            .get_or_insert_with(std::collections::HashMap::new)
            .insert(connection_id, schema);
    })
    .map(|_| ())
}

/// Record (or clear, with `None`) the team share vault path. Kept out of
/// [`save_config`] on purpose: the path is only set once the master password
/// was checked against the vault.
pub fn set_team_share_path(runtime: &RuntimeContext, path: Option<String>) -> Result<(), String> {
    update_config(runtime, |config| config.team_share_path = path).map(|_| ())
}

fn update_config(
    runtime: &RuntimeContext,
    update: impl FnOnce(&mut AppConfig),
) -> Result<AppConfig, String> {
    let _guard = PERSISTENCE_WRITE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let path = runtime.paths.config_dir().join(CONFIG_FILE);
    let _config_lock = ConfigFileLock::acquire(&path)?;
    let mut config = load_trusted_config_path(&path)?;
    update(&mut config);
    write_config(&path, &config)?;
    Ok(config)
}

fn config_for_session(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    session_id: Option<Uuid>,
) -> AppConfig {
    let mut config = load_config(runtime);
    if let Some(session_id) = session_id {
        let sessions = state
            .web_preferences
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let preferences = sessions.get(&session_id);
        config.last_active_connection_id =
            preferences.and_then(|value| value.last_active_connection_id.clone());
        config.last_open_connection_ids = Some(
            preferences
                .map(|value| value.last_open_connection_ids.clone())
                .unwrap_or_default(),
        );
    }
    config
}

fn save_config_for_session(
    runtime: &RuntimeContext,
    _state: &ApplicationState,
    session_id: Option<Uuid>,
    mut update: AppConfig,
) -> Result<(), String> {
    if session_id.is_some() {
        update.last_active_connection_id = None;
        update.last_open_connection_ids = None;
    }
    save_config(runtime, update).map(|_| ())
}

fn load_config_path(path: &Path) -> AppConfig {
    let mut config = fs::read_to_string(path)
        .ok()
        .and_then(|content| serde_json::from_str(&content).ok())
        .unwrap_or_default();
    crate::plugins::compat::migrate_legacy_config(&mut config);
    config
}

fn load_trusted_config_path(path: &Path) -> Result<AppConfig, String> {
    let mut config = crate::config::parse_trusted_config_file(fs::read_to_string(path))?;
    crate::plugins::compat::migrate_legacy_config(&mut config);
    Ok(config)
}

fn write_config(path: &Path, config: &AppConfig) -> Result<(), String> {
    use std::io::Write;
    let parent = path
        .parent()
        .ok_or_else(|| "Invalid config path".to_string())?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let content = serde_json::to_string_pretty(config).map_err(|error| error.to_string())?;
    // Write to a sibling temporary file with restrictive creation permissions and
    // atomically replace `config.json` so concurrent standalone MCP reads never
    // observe truncated/partial JSON or widened temporary permissions.
    let tmp_path = parent.join(format!("config.{}.tmp", Uuid::new_v4()));
    let write_result = (|| -> Result<(), std::io::Error> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp_path)?;
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(error) = write_result {
        let _ = fs::remove_file(&tmp_path);
        return Err(error.to_string());
    }
    if let Ok(metadata) = fs::metadata(path) {
        if let Err(error) = fs::set_permissions(&tmp_path, metadata.permissions()) {
            let _ = fs::remove_file(&tmp_path);
            return Err(error.to_string());
        }
    }
    if let Err(error) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(error.to_string());
    }
    crate::config::cache_config(config);
    Ok(())
}

fn merge_config(existing: &mut AppConfig, update: AppConfig) {
    macro_rules! merge_fields {
        ($($field:ident),+ $(,)?) => {
            $(if update.$field.is_some() { existing.$field = update.$field; })+
        };
    }

    merge_fields!(
        cell_double_click_action,
        column_masking_enabled,
        column_masking_overrides,
        column_masking_patterns,
        result_zebra_stripes,
        result_grid_density,
        result_toolbar_position,
        tab_layout,
        connection_color_bar,
        row_editor_follow_selection,
        group_sidebar_connections_by_folder,
        christmas_mode,
        sticky_column_headers,
        default_sort_direction,
        remember_table_layout,
        scroll_to_clicked_cell,
        plugin_shutdown_grace_seconds,
        editor_highlight_invisible_characters,
        editor_render_whitespace,
        autocomplete_keyword_case,
        sql_diagnostics_enabled,
        sql_smells_enabled,
        sql_smells_disabled_rules,
        theme,
        follow_system_theme,
        light_theme_id,
        dark_theme_id,
        language,
        result_page_size,
        font_family,
        font_size,
        interface_scale,
        result_color_by_type,
        result_type_colors,
        ai_enabled,
        ai_inline_completion_enabled,
        ai_provider,
        ai_model,
        ai_custom_models,
        ai_ollama_port,
        ai_custom_openai_url,
        ai_custom_openai_model,
        check_for_updates,
        auto_check_updates_on_startup,
        last_dismissed_version,
        notified_plugin_versions,
        er_diagram_default_layout,
        schema_preferences,
        selected_schemas,
        max_blob_size,
        null_display,
        copy_format,
        csv_delimiter,
        csv_include_headers,
        copy_null_label,
        active_external_drivers,
        tabularium_registry_url,
        release_channel,
        plugins,
        plugin_call_timeout_seconds,
        editor_theme,
        result_font_family,
        editor_font_family,
        editor_font_size,
        editor_line_height,
        editor_tab_size,
        editor_word_wrap,
        editor_minimap,
        editor_show_line_numbers,
        editor_accept_suggestion_on_enter,
        editor_vim_mode,
        run_statement_under_cursor,
        editor_statement_run_buttons,
        safety_confirmation_delay_enabled,
        notify_long_queries,
        notify_long_queries_threshold_sec,
        manual_commit_close_action,
        formatter_keyword_case,
        formatter_indent_style,
        formatter_tab_width,
        formatter_use_tabs,
        formatter_function_case,
        formatter_lines_between_queries,
        formatter_dense_operators,
        formatter_preset,
        formatter_insert_semicolons,
        formatter_qualify_identifiers,
        formatter_expand_star,
        ping_interval,
        auto_reconnect,
        query_history_max_entries,
        show_welcome,
        start_maximized,
        window_decorations,
        overlay_title_bar,
        title_bar_items,
        display_timezone,
        ai_audit_enabled,
        ai_audit_max_entries,
        ai_session_gap_minutes,
        mcp_output_format,
        mcp_readonly_default,
        mcp_readonly_connections,
        mcp_enabled,
        mcp_disabled_default,
        mcp_disabled_connections,
        mcp_allowed_connections,
        cli_allowed_connections,
        mcp_approval_mode,
        mcp_approval_timeout_seconds,
        mcp_preflight_explain,
        mcp_undo_capture,
        mcp_approval_always_on_top,
        mcp_approval_notify_sound,
        backup_mode,
        backup_directory,
        backup_interval_minutes,
        backup_retention,
        backup_target,
        backup_webdav_url,
        backup_webdav_username,
        database_backup_plan,
        auto_connect_last_connection,
        last_active_connection_id,
        last_open_connection_ids,
        postgres_plugin_migration_banner_dismissed,
        postgres_plugin_migration_banner_dismissed_for,
        driver_migration_history,
        known_capability_gaps,
        migration_mode_by_driver,
        proxy,
        ai_provider_proxies
    );
}

pub fn get_config_json(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    session_id: Option<Uuid>,
) -> Result<String, String> {
    if session_id.is_none() {
        return get_config_json_for_desktop(runtime);
    }
    serde_json::to_string_pretty(&config_for_session(runtime, state, session_id))
        .map_err(|error| error.to_string())
}

pub fn get_config_json_for_desktop(runtime: &RuntimeContext) -> Result<String, String> {
    let _guard = PERSISTENCE_WRITE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let path = runtime.paths.config_dir().join(CONFIG_FILE);
    if path.exists() {
        fs::read_to_string(path).map_err(|error| error.to_string())
    } else {
        Ok("{}".to_string())
    }
}

pub fn save_config_json(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    content: &str,
) -> Result<(), String> {
    let mut config: AppConfig = serde_json::from_str(content)
        .map_err(|error| format!("Invalid configuration JSON: {error}"))?;
    let _guard = PERSISTENCE_WRITE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let path = runtime.paths.config_dir().join(CONFIG_FILE);
    let _config_lock = ConfigFileLock::acquire(&path)?;
    if session_id.is_some() {
        let existing = load_config_path(&path);
        config.last_active_connection_id = existing.last_active_connection_id;
        config.last_open_connection_ids = existing.last_open_connection_ids;
    }
    write_config(&path, &config)
}

pub fn save_config_json_for_desktop(runtime: &RuntimeContext, content: &str) -> Result<(), String> {
    save_config_json(runtime, None, content)
}

pub fn get_keybindings(runtime: &RuntimeContext) -> Result<Value, String> {
    let _guard = PERSISTENCE_WRITE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let path = runtime.paths.config_dir().join(KEYBINDINGS_FILE);
    if !path.exists() {
        return Ok(Value::Object(serde_json::Map::new()));
    }
    let content = fs::read_to_string(path).map_err(|error| error.to_string())?;
    serde_json::from_str(&content).map_err(|error| error.to_string())
}

pub fn save_keybindings(runtime: &RuntimeContext, keybindings: &Value) -> Result<(), String> {
    let _guard = PERSISTENCE_WRITE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    fs::create_dir_all(runtime.paths.config_dir()).map_err(|error| error.to_string())?;
    let content = serde_json::to_string_pretty(keybindings).map_err(|error| error.to_string())?;
    fs::write(runtime.paths.config_dir().join(KEYBINDINGS_FILE), content)
        .map_err(|error| error.to_string())
}

/// Personal legacy themes, read from the host-owned theme catalog so browser
/// and desktop sessions see the same themes as `theme_commands::get_all_themes`.
pub fn get_all_themes(runtime: &RuntimeContext) -> Result<Vec<Value>, String> {
    crate::theme_packages::read_theme_catalog(
        runtime.paths.config_dir(),
        &crate::paths::get_default_app_data_dir(),
        env!("CARGO_PKG_VERSION"),
    )
    .themes
    .into_iter()
    .filter(|entry| !entry.read_only && entry.format == "legacy" && entry.editor.is_none())
    .map(|entry| {
        let mut value: Value = serde_json::from_str(&entry.source).map_err(|e| e.to_string())?;
        value["isPreset"] = Value::Bool(false);
        value["isReadOnly"] = Value::Bool(false);
        Ok(value)
    })
    .collect()
}

pub fn save_custom_theme(runtime: &RuntimeContext, theme: Value) -> Result<(), String> {
    crate::theme_packages::save_legacy_theme(runtime.paths.config_dir(), theme)?;
    notify_theme_catalog_changed(runtime);
    Ok(())
}

pub fn delete_custom_theme(runtime: &RuntimeContext, theme_id: &str) -> Result<(), String> {
    crate::theme_packages::remove_personal_theme(runtime.paths.config_dir(), theme_id)?;
    notify_theme_catalog_changed(runtime);
    Ok(())
}

fn notify_theme_catalog_changed(runtime: &RuntimeContext) {
    super::themes::notify_catalog_changed(runtime);
}

pub fn get_prompt(runtime: &RuntimeContext, kind: PromptKind) -> String {
    let _guard = PERSISTENCE_WRITE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    fs::read_to_string(runtime.paths.config_dir().join(kind.filename()))
        .unwrap_or_else(|_| kind.default_prompt().to_string())
}

pub fn save_prompt(runtime: &RuntimeContext, kind: PromptKind, prompt: &str) -> Result<(), String> {
    let _guard = PERSISTENCE_WRITE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    fs::create_dir_all(runtime.paths.config_dir()).map_err(|error| error.to_string())?;
    fs::write(runtime.paths.config_dir().join(kind.filename()), prompt)
        .map_err(|error| error.to_string())
}

pub fn reset_prompt(runtime: &RuntimeContext, kind: PromptKind) -> Result<String, String> {
    let path = runtime.paths.config_dir().join(kind.filename());
    let _guard = PERSISTENCE_WRITE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if path.exists() {
        fs::remove_file(path).map_err(|error| error.to_string())?;
    }
    Ok(kind.default_prompt().to_string())
}

pub fn load_editor_preferences_for_desktop(
    runtime: &RuntimeContext,
    connection_id: &str,
) -> Result<Option<EditorPreferences>, String> {
    validate_storage_key(connection_id, "connection id")?;
    let _guard = PERSISTENCE_WRITE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let path = editor_preferences_path(runtime, connection_id);
    if !path.exists() {
        return Ok(None);
    }
    let content = fs::read_to_string(path).map_err(|error| error.to_string())?;
    serde_json::from_str(&content)
        .map(Some)
        .map_err(|error| error.to_string())
}

pub fn load_editor_preferences(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    session_id: Option<Uuid>,
    connection_id: &str,
) -> Result<Option<EditorPreferences>, String> {
    validate_storage_key(connection_id, "connection id")?;
    if let Some(session_id) = session_id {
        return Ok(state
            .web_preferences
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(&session_id)
            .and_then(|session| session.editor_preferences.get(connection_id).cloned()));
    }
    load_editor_preferences_for_desktop(runtime, connection_id)
}

pub fn save_editor_preferences_for_desktop(
    runtime: &RuntimeContext,
    connection_id: &str,
    preferences: &EditorPreferences,
) -> Result<(), String> {
    validate_storage_key(connection_id, "connection id")?;
    let path = editor_preferences_path(runtime, connection_id);
    let _guard = PERSISTENCE_WRITE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let content = serde_json::to_string_pretty(preferences).map_err(|error| error.to_string())?;
    // The open tabs are saved with their query text.
    write_private_file(&path, content)
}

pub fn save_editor_preferences(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    session_id: Option<Uuid>,
    connection_id: &str,
    preferences: EditorPreferences,
) -> Result<(), String> {
    validate_storage_key(connection_id, "connection id")?;
    if let Some(session_id) = session_id {
        state
            .web_preferences
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .entry(session_id)
            .or_default()
            .editor_preferences
            .insert(connection_id.to_string(), preferences);
        return Ok(());
    }
    save_editor_preferences_for_desktop(runtime, connection_id, &preferences)
}

pub fn delete_editor_preferences_for_desktop(
    runtime: &RuntimeContext,
    connection_id: &str,
) -> Result<(), String> {
    validate_storage_key(connection_id, "connection id")?;
    let path = editor_preferences_path(runtime, connection_id);
    if path.exists() {
        let _guard = PERSISTENCE_WRITE_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        fs::remove_file(path).map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub fn delete_editor_preferences(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    session_id: Option<Uuid>,
    connection_id: &str,
) -> Result<(), String> {
    validate_storage_key(connection_id, "connection id")?;
    if let Some(session_id) = session_id {
        if let Some(session) = state
            .web_preferences
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get_mut(&session_id)
        {
            session.editor_preferences.remove(connection_id);
        }
        return Ok(());
    }
    delete_editor_preferences_for_desktop(runtime, connection_id)
}

fn editor_preferences_path(runtime: &RuntimeContext, connection_id: &str) -> PathBuf {
    runtime
        .paths
        .config_dir()
        .join(PREFERENCES_DIR)
        .join(connection_id)
        .join("preferences.json")
}

pub fn last_active_connection(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    session_id: Option<Uuid>,
) -> Option<String> {
    if let Some(session_id) = session_id {
        return state
            .web_preferences
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(&session_id)
            .and_then(|session| session.last_active_connection_id.clone());
    }
    load_config(runtime).last_active_connection_id
}

pub fn set_last_active_connection_for_desktop(
    runtime: &RuntimeContext,
    connection_id: Option<String>,
) -> Result<(), String> {
    let _guard = PERSISTENCE_WRITE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let path = runtime.paths.config_dir().join(CONFIG_FILE);
    let _config_lock = ConfigFileLock::acquire(&path)?;
    let mut config = load_trusted_config_path(&path)?;
    config.last_active_connection_id = connection_id;
    write_config(&path, &config)
}

pub fn set_last_active_connection(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    session_id: Option<Uuid>,
    connection_id: Option<String>,
) -> Result<(), String> {
    if let Some(session_id) = session_id {
        state
            .web_preferences
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .entry(session_id)
            .or_default()
            .last_active_connection_id = connection_id;
        return Ok(());
    }
    set_last_active_connection_for_desktop(runtime, connection_id)
}

pub fn last_open_connections(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    session_id: Option<Uuid>,
) -> Vec<String> {
    if let Some(session_id) = session_id {
        return state
            .web_preferences
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(&session_id)
            .map(|session| session.last_open_connection_ids.clone())
            .unwrap_or_default();
    }
    load_config(runtime)
        .last_open_connection_ids
        .unwrap_or_default()
}

pub fn set_last_open_connections_for_desktop(
    runtime: &RuntimeContext,
    connection_ids: Vec<String>,
) -> Result<(), String> {
    save_config(
        runtime,
        AppConfig {
            last_open_connection_ids: Some(connection_ids),
            ..Default::default()
        },
    )
    .map(|_| ())
}

pub fn set_last_open_connections(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    session_id: Option<Uuid>,
    connection_ids: Vec<String>,
) -> Result<(), String> {
    if let Some(session_id) = session_id {
        state
            .web_preferences
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .entry(session_id)
            .or_default()
            .last_open_connection_ids = connection_ids;
        return Ok(());
    }
    set_last_open_connections_for_desktop(runtime, connection_ids)
}

fn validate_storage_key(value: &str, label: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 255
        || value == "."
        || value == ".."
        || value
            .chars()
            .any(|character| character == '/' || character == '\\' || character == '\0')
    {
        return Err(format!("Invalid {label}"));
    }
    Ok(())
}

fn json(value: impl serde::Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|error| error.to_string())
}

#[cfg(test)]
#[path = "persistence_tests.rs"]
mod tests;
