use super::node_runtime::PluginNodeRuntime;
use crate::config::AppConfig;
use crate::drivers::driver_trait::PluginManifest;
use crate::plugins::installer::{self, InstalledPluginInfo};
use crate::plugins::manager::{ConfigManifest, PluginLoadError};
use crate::plugins::node_runtime::InterpreterChoice;
use crate::plugins::registry::{
    self, PluginReadme, RegistryPlugin, RegistryPluginWithStatus, RegistryReleaseWithStatus,
};
use crate::runtime::RuntimeContext;
use serde_json::Value;
use tokio::time::{sleep, Duration};

const MAX_PLUGIN_ID_LENGTH: usize = 128;

#[derive(Clone, Debug)]
pub enum PluginCommand {
    Account(super::plugin_accounts::AccountRequest),
    Extension(super::plugin_extensions::ExtensionCommand),
    GetRuntimeWarnings,
    FetchRegistry,
    FetchPreview {
        slug: String,
        registry_url: Option<String>,
        version: Option<String>,
    },
    FetchReadme {
        slug: String,
        locale: Option<String>,
        registry_url: Option<String>,
    },
    Install {
        plugin_id: String,
        version: Option<String>,
        registry_url: Option<String>,
    },
    CancelInstall {
        plugin_id: String,
    },
    Uninstall {
        plugin_id: String,
    },
    GetInstalled,
    Disable {
        plugin_id: String,
    },
    Enable {
        plugin_id: String,
    },
    GetManifest {
        plugin_id: String,
    },
    GetNodeRuntime {
        plugin_id: String,
    },
    GetStartupErrors,
    KillProcess {
        plugin_id: String,
    },
    RestartProcess {
        plugin_id: String,
    },
    SyncSettings {
        plugin_id: String,
    },
}

pub async fn execute(runtime: &RuntimeContext, command: PluginCommand) -> Result<Value, String> {
    match command {
        PluginCommand::Account(_) => Err("Provider accounts require application state".into()),
        PluginCommand::Extension(command) => {
            super::plugin_extensions::execute(
                runtime,
                None,
                super::AuthorizationLevel::LocalAdmin,
                command,
            )
            .await
        }

        PluginCommand::FetchRegistry => json(fetch_plugin_registry(runtime).await?),
        PluginCommand::FetchPreview {
            slug,
            registry_url,
            version,
        } => json(fetch_plugin_preview(runtime, slug, registry_url, version).await?),
        PluginCommand::FetchReadme {
            slug,
            locale,
            registry_url,
        } => json(fetch_plugin_readme(runtime, slug, locale, registry_url).await?),
        PluginCommand::Install {
            plugin_id,
            version,
            registry_url,
        } => {
            install_plugin(runtime, plugin_id.clone(), version, registry_url).await?;
            // Browser clients cannot publish events themselves, so the host
            // tells every session that the installed set changed.
            let _ = runtime.events.emit(
                PLUGIN_INSTALLED_EVENT,
                serde_json::json!({ "slug": plugin_id }),
            );
            Ok(Value::Null)
        }
        PluginCommand::CancelInstall { plugin_id } => json(cancel_plugin_install(plugin_id)?),
        PluginCommand::Uninstall { plugin_id } => {
            uninstall_plugin(runtime, plugin_id).await?;
            Ok(Value::Null)
        }
        PluginCommand::GetInstalled => json(get_installed_plugins(runtime)),
        PluginCommand::Disable { plugin_id } => {
            disable_plugin(plugin_id).await?;
            Ok(Value::Null)
        }
        PluginCommand::Enable { plugin_id } => {
            enable_plugin(runtime, plugin_id).await?;
            Ok(Value::Null)
        }
        PluginCommand::GetManifest { plugin_id } => json(get_plugin_manifest(runtime, plugin_id)?),
        PluginCommand::GetNodeRuntime { plugin_id } => {
            json(get_plugin_node_runtime(runtime, plugin_id).await?)
        }
        PluginCommand::GetStartupErrors => json(get_plugin_startup_errors()),
        PluginCommand::GetRuntimeWarnings => {
            json(crate::plugins::runtime_version::get_plugin_runtime_warnings())
        }
        PluginCommand::KillProcess { plugin_id } => {
            kill_plugin_process(plugin_id).await?;
            Ok(Value::Null)
        }
        PluginCommand::RestartProcess { plugin_id } => {
            restart_plugin_process(runtime, plugin_id).await?;
            Ok(Value::Null)
        }
        PluginCommand::SyncSettings { plugin_id } => {
            sync_plugin_settings(runtime, plugin_id).await?;
            Ok(Value::Null)
        }
    }
}

/// Emitted after a plugin install completes.
pub const PLUGIN_INSTALLED_EVENT: &str = "tabularis://plugin-installed";

pub async fn fetch_plugin_registry(
    runtime: &RuntimeContext,
) -> Result<Vec<RegistryPluginWithStatus>, String> {
    let config = super::persistence::load_config(runtime);
    let base_url = registry_base_url(&config).trim_end_matches('/').to_string();
    let legacy_url = crate::plugins::compat::legacy_registry_url(&config);
    let installed = get_installed_plugins(runtime);
    let installed_ids: Vec<String> = installed.iter().map(|plugin| plugin.id.clone()).collect();
    let remote =
        crate::plugins::compat::resolve_registry(&base_url, &legacy_url, &installed_ids).await?;
    let platform = registry::get_current_platform();
    // Themes are declarative packages tracked by the theme catalog, never by
    // the executable plugin installer. Read the catalog once for the whole list.
    let themes = InstalledThemes::load(runtime);

    Ok(remote
        .plugins
        .into_iter()
        // Unknown or ambiguous kinds have no install path; keep them out of the
        // Plugin Center; cloud integrations use the executable driver path.
        .filter(|plugin| {
            !(plugin.kind.as_deref() == Some(crate::ai_assistants::KIND)
                && crate::ai_assistants::is_builtin(&plugin.id))
                && matches!(
                    plugin.kind.as_deref(),
                    None | Some("driver") | Some("cloud") | Some("theme") | Some("ai-assistant")
                )
        })
        .map(|plugin| {
            let (installed_version, platform) = if plugin.kind.as_deref() == Some("theme") {
                (themes.version_of(&plugin.id), "universal")
            } else if plugin.kind.as_deref() == Some(crate::ai_assistants::KIND) {
                (
                    crate::ai_assistants::read_manifest(&runtime.paths.plugins_dir(), &plugin.id)
                        .ok()
                        .map(|manifest| manifest.version),
                    "universal",
                )
            } else {
                (
                    installed
                        .iter()
                        .find(|installed| installed.id == plugin.id)
                        .map(|installed| installed.version.clone()),
                    platform.as_str(),
                )
            };
            to_plugin_with_status(plugin, installed_version, platform)
        })
        .collect())
}

/// Installed declarative theme packages, resolved from the
/// host-owned theme catalog so theme status never touches driver discovery.
struct InstalledThemes {
    catalog: crate::theme_packages::ThemeCatalog,
}

impl InstalledThemes {
    fn load(runtime: &RuntimeContext) -> Self {
        Self {
            catalog: crate::theme_packages::read_theme_catalog(
                runtime.paths.config_dir(),
                &crate::paths::get_default_app_data_dir(),
                env!("CARGO_PKG_VERSION"),
            ),
        }
    }

    fn version_of(&self, package_name: &str) -> Option<String> {
        self.catalog
            .themes
            .iter()
            .find(|entry| {
                entry.origin["kind"] == "installed"
                    && entry.origin["identity"]["packageName"] == package_name
            })
            .and_then(|entry| entry.origin["packageVersion"].as_str())
            .map(str::to_string)
    }
}

pub async fn install_plugin(
    runtime: &RuntimeContext,
    plugin_id: String,
    version: Option<String>,
    registry_url: Option<String>,
) -> Result<(), String> {
    validate_plugin_id(&plugin_id)?;
    let install_guard = crate::plugins::install_cancellation::begin(&plugin_id)?;
    let cancellation = install_guard.cancellation();
    cancellation.check()?;

    let config = super::persistence::load_config(runtime);
    let platform = registry::get_current_platform();
    let (base, has_selected_registry) =
        install_registry_base_url(&config, registry_url.as_deref())?;
    if crate::plugins::tabularium::fetch_plugin_detail(&base, &plugin_id)
        .await
        .is_ok_and(|detail| detail.kind.as_deref() == Some(crate::ai_assistants::KIND))
    {
        crate::ai_assistants::install(runtime, &plugin_id, version.as_deref(), &base, cancellation)
            .await?;
        crate::ai::invalidate_provider_models_cache(runtime, &plugin_id)?;
        return Ok(());
    }
    let (download_url, expected_sha256, target_version) = if let Some(result) =
        crate::plugins::compat::resolve_static_asset(
            &base,
            &plugin_id,
            version.as_deref(),
            &platform,
        )
        .await
    {
        let asset = result?;
        (asset.download_url, asset.expected_sha256, asset.version)
    } else {
        match resolve_api_install_asset(&base, &plugin_id, version.as_deref(), &platform).await {
            Ok(resolved) => resolved,
            Err(api_error)
                if has_selected_registry
                    || api_error == crate::plugins::package_kind::KIND_ERROR =>
            {
                return Err(api_error)
            }
            Err(api_error) => {
                let legacy_url = crate::plugins::compat::legacy_registry_url(&config);
                match crate::plugins::compat::fetch_static_asset(
                    &legacy_url,
                    &plugin_id,
                    version.as_deref(),
                    &platform,
                )
                .await
                {
                    Ok(asset) => (asset.download_url, asset.expected_sha256, asset.version),
                    Err(_) => return Err(api_error),
                }
            }
        }
    };

    cancellation.check()?;
    let plugins_dir = runtime.paths.plugins_dir();
    let staged = installer::download_and_stage(
        &plugins_dir,
        &plugin_id,
        &download_url,
        expected_sha256.as_deref(),
        Some(&target_version),
        cancellation,
    )
    .await?;
    // Before the installed copy is replaced: when Node.js cannot be downloaded,
    // or the user cancels, the version that worked is still there.
    let (choice, settings) = plugin_configuration(&config, &plugin_id);
    let interpreter = super::node_runtime::plugin_interpreter(
        runtime,
        &plugin_id,
        staged.dir(),
        choice,
        cancellation,
    )
    .await?;
    staged.commit(cancellation).await?;

    // Another version may read the models of its gateway differently.
    clear_assistant_models(runtime, &plugin_id);
    let plugin_dir = crate::plugins::layout::resolve_driver(&plugins_dir, &plugin_id)?;
    crate::plugins::manager::load_plugin_from_dir(&plugin_dir, interpreter, settings)
        .await
        .map_err(|error| format!("Plugin installed but failed to load: {error}"))?;
    notify_plugin_reload(runtime, &plugin_id);
    Ok(())
}

pub fn cancel_plugin_install(plugin_id: String) -> Result<bool, String> {
    validate_plugin_id(&plugin_id)?;
    Ok(crate::plugins::install_cancellation::cancel(&plugin_id))
}

/// Forgets the models of a driver's assistant. The files on disk have already
/// changed, so a stale cache must not report the whole operation as failed.
fn clear_assistant_models(runtime: &RuntimeContext, plugin_id: &str) {
    if let Err(error) = crate::ai::invalidate_provider_models_cache(runtime, plugin_id) {
        log::warn!("Could not clear the cached AI models of {plugin_id}: {error}");
    }
}

pub async fn uninstall_plugin(runtime: &RuntimeContext, plugin_id: String) -> Result<(), String> {
    validate_plugin_id(&plugin_id)?;
    if crate::ai_assistants::read_manifest(&runtime.paths.plugins_dir(), &plugin_id).is_ok() {
        crate::ai_assistants::uninstall(runtime, &plugin_id)?;
        crate::ai::invalidate_provider_models_cache(runtime, &plugin_id)?;
        return Ok(());
    }
    // It may still be waiting for its Node.js in the background.
    crate::plugins::install_cancellation::cancel(&plugin_id);
    crate::drivers::registry::unregister_driver(&plugin_id).await;
    crate::drivers::registry::unregister_manifest(&plugin_id).await;
    installer::uninstall_from(&runtime.paths.plugins_dir(), &plugin_id)?;
    super::node_runtime::remove_unused(&runtime.paths.plugins_dir());
    // The driver may have declared an AI assistant, which leaves with it.
    clear_assistant_models(runtime, &plugin_id);
    crate::ai_assistants::notify_changed(runtime);
    Ok(())
}

pub fn get_installed_plugins(runtime: &RuntimeContext) -> Vec<InstalledPluginInfo> {
    installer::list_installed_from(&runtime.paths.plugins_dir())
}

pub async fn disable_plugin(plugin_id: String) -> Result<(), String> {
    validate_plugin_id(&plugin_id)?;
    // It may still be waiting for its Node.js in the background.
    crate::plugins::install_cancellation::cancel(&plugin_id);
    crate::drivers::registry::unregister_driver(&plugin_id).await;
    crate::drivers::registry::unregister_manifest(&plugin_id).await;
    Ok(())
}

pub async fn enable_plugin(runtime: &RuntimeContext, plugin_id: String) -> Result<(), String> {
    validate_plugin_id(&plugin_id)?;
    let config = super::persistence::load_config(runtime);
    load_plugin(runtime, &config, &plugin_id).await?;
    notify_plugin_reload(runtime, &plugin_id);
    Ok(())
}

pub fn get_plugin_manifest(
    runtime: &RuntimeContext,
    plugin_id: String,
) -> Result<PluginManifest, String> {
    validate_plugin_id(&plugin_id)?;
    let plugin_dir =
        crate::plugins::layout::resolve_driver(&runtime.paths.plugins_dir(), &plugin_id)?;
    let config: ConfigManifest = installer::read_manifest(&plugin_dir)
        .map_err(|error| format!("Failed to read manifest for '{plugin_id}': {error}"))?;
    Ok(plugin_manifest(config))
}

/// The Node.js copies a plugin can run on; `None` when it does not need one.
pub async fn get_plugin_node_runtime(
    runtime: &RuntimeContext,
    plugin_id: String,
) -> Result<Option<PluginNodeRuntime>, String> {
    validate_plugin_id(&plugin_id)?;
    super::node_runtime::plugin_node_runtime(runtime, &plugin_id).await
}

pub fn get_plugin_startup_errors() -> Vec<PluginLoadError> {
    crate::plugins::manager::take_plugin_startup_errors()
}

pub async fn fetch_plugin_preview(
    runtime: &RuntimeContext,
    slug: String,
    registry_url: Option<String>,
    version: Option<String>,
) -> Result<RegistryPluginWithStatus, String> {
    validate_plugin_id(&slug)?;
    let config = super::persistence::load_config(runtime);
    let base = registry_url
        .as_deref()
        .map(str::to_string)
        .unwrap_or_else(|| registry_base_url(&config).to_string());
    let mut plugin = crate::plugins::tabularium::fetch_plugin_detail(&base, &slug).await?;
    plugin.registry_base_url = Some(base.trim_end_matches('/').to_string());

    // Declarative previews must not traverse driver discovery/startup paths.
    let (installed_version, platform) = if plugin.kind.as_deref() == Some("theme") {
        crate::theme_packages::registry_key(&base)?;
        (
            InstalledThemes::load(runtime).version_of(&slug),
            "universal".to_string(),
        )
    } else if plugin.kind.as_deref() == Some(crate::ai_assistants::KIND) {
        (
            crate::ai_assistants::read_manifest(&runtime.paths.plugins_dir(), &slug)
                .ok()
                .map(|manifest| manifest.version),
            "universal".to_string(),
        )
    } else {
        (
            get_installed_plugins(runtime)
                .into_iter()
                .find(|installed| installed.id == slug)
                .map(|installed| installed.version),
            registry::get_current_platform(),
        )
    };
    let target = version
        .as_deref()
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| plugin.latest_version.clone());
    let action = registry::classify_install(installed_version.as_deref(), &target);
    let mut result = to_plugin_with_status(plugin, installed_version, &platform);
    result.install_action = Some(action);
    result.signature =
        Some(crate::plugins::tabularium::check_release_signature(&base, &slug, &target).await);
    Ok(result)
}

pub async fn fetch_plugin_readme(
    runtime: &RuntimeContext,
    slug: String,
    locale: Option<String>,
    registry_url: Option<String>,
) -> Result<PluginReadme, String> {
    validate_plugin_id(&slug)?;
    let config = super::persistence::load_config(runtime);
    let base = registry_url
        .as_deref()
        .map(str::to_string)
        .unwrap_or_else(|| registry_base_url(&config).to_string());
    crate::plugins::tabularium::fetch_plugin_readme(&base, &slug, locale.as_deref()).await
}

pub async fn kill_plugin_process(plugin_id: String) -> Result<(), String> {
    validate_plugin_id(&plugin_id)?;
    crate::drivers::registry::unregister_driver(&plugin_id).await;
    Ok(())
}

pub async fn restart_plugin_process(
    runtime: &RuntimeContext,
    plugin_id: String,
) -> Result<(), String> {
    validate_plugin_id(&plugin_id)?;
    crate::drivers::registry::unregister_driver(&plugin_id).await;
    sleep(Duration::from_millis(500)).await;
    let config = super::persistence::load_config(runtime);
    load_plugin(runtime, &config, &plugin_id)
        .await
        .map_err(|error| format!("Failed to restart plugin '{plugin_id}': {error}"))?;
    notify_plugin_reload(runtime, &plugin_id);
    Ok(())
}

pub async fn sync_plugin_settings(
    runtime: &RuntimeContext,
    plugin_id: String,
) -> Result<(), String> {
    validate_plugin_id(&plugin_id)?;
    let driver = crate::drivers::registry::get_driver(&plugin_id)
        .await
        .ok_or_else(|| format!("Plugin driver '{plugin_id}' is not running"))?;
    let config = super::persistence::load_config(runtime);
    let (_, settings) = plugin_configuration(&config, &plugin_id);
    driver.sync_plugin_settings(settings).await
}

/// Tells the frontend that connection metadata derived from this driver may
/// have changed (see `crate::transport::desktop::plugins::connection_metadata::notify_plugin_reload`).
fn notify_plugin_reload(runtime: &RuntimeContext, plugin_id: &str) {
    let _ = runtime.events.emit(
        "connection-metadata-invalidated",
        serde_json::json!({ "driverId": plugin_id }),
    );
}

fn registry_base_url(config: &AppConfig) -> &str {
    config
        .tabularium_registry_url
        .as_deref()
        .unwrap_or(registry::DEFAULT_TABULARIUM_URL)
}

fn install_registry_base_url(
    config: &AppConfig,
    selected_registry: Option<&str>,
) -> Result<(String, bool), String> {
    let Some(selected_registry) = selected_registry else {
        return Ok((registry_base_url(config).to_string(), false));
    };
    let parsed = url::Url::parse(selected_registry)
        .map_err(|_| "The selected plugin registry URL is invalid".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("The selected plugin registry URL is invalid".to_string());
    }
    Ok((selected_registry.trim_end_matches('/').to_string(), true))
}

pub(crate) fn validate_plugin_id(plugin_id: &str) -> Result<(), String> {
    let mut characters = plugin_id.chars();
    let valid_first = characters
        .next()
        .is_some_and(|character| character.is_ascii_alphanumeric());
    let valid_rest = characters
        .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.'));
    if plugin_id.len() > MAX_PLUGIN_ID_LENGTH || !valid_first || !valid_rest {
        return Err(format!("Invalid plugin identifier: '{plugin_id}'"));
    }
    Ok(())
}

fn plugin_configuration(
    config: &AppConfig,
    plugin_id: &str,
) -> (
    InterpreterChoice,
    std::collections::HashMap<String, serde_json::Value>,
) {
    let plugin = config
        .plugins
        .as_ref()
        .and_then(|plugins| plugins.get(plugin_id));
    (
        InterpreterChoice::of(plugin),
        plugin
            .map(|plugin| plugin.settings.clone())
            .unwrap_or_default(),
    )
}

async fn load_plugin(
    runtime: &RuntimeContext,
    config: &AppConfig,
    plugin_id: &str,
) -> Result<(), String> {
    let plugin_dir =
        crate::plugins::layout::resolve_driver(&runtime.paths.plugins_dir(), plugin_id)?;
    let (choice, settings) = plugin_configuration(config, plugin_id);
    let install_guard = crate::plugins::install_cancellation::begin(plugin_id)?;
    let interpreter = super::node_runtime::plugin_interpreter(
        runtime,
        plugin_id,
        &plugin_dir,
        choice,
        install_guard.cancellation(),
    )
    .await?;
    crate::plugins::manager::load_plugin_from_dir(&plugin_dir, interpreter, settings).await
}

fn plugin_manifest(config: ConfigManifest) -> PluginManifest {
    PluginManifest {
        id: config.id.unwrap_or_else(|| config.name.clone()),
        name: config.name,
        version: config.version,
        description: config.description,
        default_port: config.default_port,
        capabilities: config.capabilities,
        is_builtin: false,
        engine: config.engine,
        paradigms: config.paradigms,
        default_username: config.default_username.unwrap_or_default(),
        color: config.color,
        icon: config.icon,
        settings: config.settings,
        ui_extensions: config.ui_extensions,
        explain_parsers: config.explain_parsers,
        connection_fields: config.connection_fields,
        type_mappings: config.type_mappings,
        // `deprecated` is a built-in-only concept stamped at registration;
        // external plugins read from disk are never deprecated by the app.
        deprecated: None,
    }
}

fn to_plugin_with_status(
    plugin: RegistryPlugin,
    installed_version: Option<String>,
    platform: &str,
) -> RegistryPluginWithStatus {
    let releases: Vec<RegistryReleaseWithStatus> = plugin
        .releases
        .iter()
        .map(|release| RegistryReleaseWithStatus {
            version: release.version.clone(),
            min_tabularis_version: release.min_tabularis_version.clone(),
            platform_supported: release.assets.contains_key(platform)
                || release.assets.contains_key("universal"),
        })
        .collect();
    let platform_supported = releases
        .iter()
        .any(|release| release.version == plugin.latest_version && release.platform_supported);
    let update_available = matches!(
        registry::classify_install(installed_version.as_deref(), &plugin.latest_version),
        registry::InstallAction::Update
    );

    RegistryPluginWithStatus {
        id: plugin.id,
        name: plugin.name,
        description: plugin.description,
        author: plugin.author,
        homepage: plugin.homepage,
        latest_version: plugin.latest_version,
        releases,
        installed_version,
        update_available,
        platform_supported,
        icon: plugin.icon,
        repo_url: plugin.repo_url,
        kind: plugin.kind,
        tags: plugin.tags,
        category: plugin.category,
        downloads: plugin.downloads,
        registry_base_url: plugin.registry_base_url,
        engine: plugin.engine,
        paradigms: plugin.paradigms,
        verified: plugin.verified,
        install_action: None,
        signature: None,
    }
}

async fn resolve_api_install_asset(
    base: &str,
    plugin_id: &str,
    version: Option<&str>,
    platform: &str,
) -> Result<(String, Option<String>, String), String> {
    let detail = crate::plugins::tabularium::fetch_plugin_detail(base, plugin_id).await?;
    if !matches!(
        detail.kind.as_deref(),
        None | Some("driver") | Some("cloud")
    ) {
        return Err(crate::plugins::package_kind::KIND_ERROR.into());
    }
    let target_version = match version {
        Some(version) => version.to_string(),
        None => {
            if !detail.latest_version.is_empty() {
                detail.latest_version
            } else {
                detail
                    .releases
                    .first()
                    .map(|release| release.version.clone())
                    .ok_or_else(|| {
                        format!("Plugin '{plugin_id}' has no releases on the registry")
                    })?
            }
        }
    };
    let asset =
        registry::resolve_tabularium_asset(base, plugin_id, &target_version, platform).await?;
    let download_url = match version {
        Some(_) => crate::plugins::tabularium::tracked_download_url(
            base,
            plugin_id,
            &target_version,
            platform,
        ),
        None => crate::plugins::tabularium::tracked_latest_download_url(base, plugin_id, platform),
    };
    Ok((download_url, asset.expected_sha256, target_version))
}

fn json<T: serde::Serialize>(value: T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests;
