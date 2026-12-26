use super::RuntimeContext;
use crate::config::AppConfig;
use crate::drivers::{mysql, registry, sqlite};
use crate::logger::{create_log_buffer, init_logger, SharedLogBuffer};
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

const LOG_BUFFER_CAPACITY: usize = 1000;

static DEBUG_MODE: AtomicBool = AtomicBool::new(false);
static LOG_BUFFER: OnceLock<SharedLogBuffer> = OnceLock::new();

#[derive(Clone, Copy, Debug)]
pub struct BootstrapOptions {
    pub load_external_plugins: bool,
    pub run_connection_migrations: bool,
}

impl Default for BootstrapOptions {
    fn default() -> Self {
        Self {
            load_external_plugins: true,
            run_connection_migrations: true,
        }
    }
}

pub struct BootstrappedApplication {
    pub context: RuntimeContext,
    pub config: AppConfig,
}

pub fn install_process_prerequisites() {
    // rustls can have multiple providers linked through transitive dependencies;
    // pin ring before sqlx or a plugin attempts its first TLS handshake.
    let _ = rustls::crypto::ring::default_provider().install_default();
    sqlx::any::install_default_drivers();
}

pub fn initialize_logging(debug: bool) -> SharedLogBuffer {
    DEBUG_MODE.store(debug, Ordering::Relaxed);
    let buffer = create_log_buffer(LOG_BUFFER_CAPACITY);
    let shared = LOG_BUFFER.get_or_init(|| buffer.clone()).clone();
    let level = if debug {
        log::LevelFilter::Debug
    } else {
        crate::logger::resolve_log_level_from_env()
    };
    init_logger(shared.clone(), level);
    shared
}

pub fn is_debug_mode() -> bool {
    DEBUG_MODE.load(Ordering::Relaxed)
}

pub fn get_log_buffer() -> SharedLogBuffer {
    LOG_BUFFER
        .get()
        .expect("Log buffer not initialized")
        .clone()
}

pub async fn bootstrap_application(
    context: RuntimeContext,
    options: BootstrapOptions,
) -> Result<BootstrappedApplication, String> {
    fs::create_dir_all(context.paths.config_dir()).map_err(|error| {
        format!(
            "Failed to create application config directory {}: {error}",
            context.paths.config_dir().display()
        )
    })?;
    fs::create_dir_all(context.paths.data_dir()).map_err(|error| {
        format!(
            "Failed to create application data directory {}: {error}",
            context.paths.data_dir().display()
        )
    })?;

    let config = load_config(context.paths.config_dir());
    register_builtin_drivers().await;

    if options.load_external_plugins {
        crate::plugins::installer::migrate_legacy_plugins_dir();
        let plugins_dir = context.paths.plugins_dir();
        fs::create_dir_all(&plugins_dir).map_err(|error| {
            format!(
                "Failed to create plugins directory {}: {error}",
                plugins_dir.display()
            )
        })?;
        // Before any plugin runs on the copy that is about to go.
        crate::plugins::node_runtime::NodeRuntimes::beside(&plugins_dir).remove_outdated();
        let pending = crate::plugins::manager::load_plugins_from_dir(
            &plugins_dir,
            config.plugins.clone().unwrap_or_default(),
            config.active_external_drivers.as_deref(),
        )
        .await;
        crate::application::node_runtime::finish_loading(&context, pending);
        crate::ai_assistants::recover_installations(&plugins_dir);
        let migration_runtime = context.clone();
        tokio::spawn(async move {
            let cache = crate::credential_cache::CredentialCache::default();
            if let Err(error) =
                crate::ai_assistants::migrate_legacy_providers(&migration_runtime, &cache).await
            {
                log::warn!("AI assistant migration could not complete: {error}");
            }
        });
    }

    if options.run_connection_migrations {
        // Driver-id migration runs first so connections are on the plugin id
        // ("postgresql") before the ssl-mode migration tries to resolve their
        // dialect — otherwise the removed "postgres" driver can't resolve and
        // stale ssl_mode spellings are skipped for one launch cycle.
        // A connection moves only once the installed plugin can serve it; the
        // auto-install spawned below fetches or updates the plugin and then
        // moves what was waiting.
        match crate::plugins::force_install::migrate_ready_connections_result(&context).await {
            Ok(true) => {}
            Ok(false) => {
                log::info!("Driver-id migration: nothing to migrate or skipped (file changed concurrently)");
            }
            Err(e) => {
                log::warn!("Driver-id migration failed: {e}. Connections on \"postgres\" will be retried next launch.");
            }
        }
        if let Err(e) = crate::connection_migrations::migrate_postgres_ssl_mode_spelling_at_path(
            &context.paths.connections_file(),
        )
        .await
        {
            log::warn!("SSL-mode spelling migration failed: {e}");
        }
        // Headless processes (web, `--mcp`) have no desktop setup step, so
        // install the replacement plugin here for the connections just
        // migrated onto it. Spawned so a slow or failed registry fetch never
        // delays startup, and retried on every launch. Skipped without
        // external plugins (nothing could register it), and for operators who
        // set `TABULARIS_DISABLE_PLUGIN_AUTO_INSTALL`.
        if should_auto_install_plugins(
            &options,
            crate::plugins::force_install::auto_install_disabled(),
        ) {
            let runtime = context.clone();
            tokio::spawn(async move {
                crate::plugins::force_install::ensure_replacement_plugins(&runtime).await;
            });
        }
    }

    Ok(BootstrappedApplication { context, config })
}

/// Whether bootstrap should spawn the replacement-plugin install. Only a
/// process that runs the connection migration itself (web, `--mcp`) installs
/// here; desktop migrates lazily and installs from its own setup. Needs external
/// plugins loaded (nothing could register the driver otherwise) and the
/// operator's opt-out not set.
pub(crate) fn should_auto_install_plugins(options: &BootstrapOptions, disabled: bool) -> bool {
    options.run_connection_migrations && options.load_external_plugins && !disabled
}

fn load_config(config_dir: &std::path::Path) -> AppConfig {
    let path = config_dir.join("config.json");
    let mut config = fs::read_to_string(path)
        .ok()
        .and_then(|content| serde_json::from_str::<AppConfig>(&content).ok())
        .unwrap_or_default();
    crate::plugins::compat::migrate_legacy_config(&mut config);
    crate::config::cache_config(&config);
    config
}

async fn register_builtin_drivers() {
    registry::register_driver(mysql::MysqlDriver::new()).await;
    registry::register_driver(sqlite::SqliteDriver::new()).await;
}
