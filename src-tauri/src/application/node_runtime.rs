//! Gets JavaScript plugins the Node.js they run on and tells the UI how far
//! that is. Which Node.js to use is decided by [`crate::plugins::node_runtime`].

use std::path::Path;

use serde::Serialize;

use crate::plugins::install_cancellation::{self, InstallCancellation, INSTALL_CANCELLED_ERROR};
use crate::plugins::installer;
use crate::plugins::manager::{self, ConfigManifest, PendingNodeWork, WaitingPlugin};
use crate::plugins::node_runtime::{
    InterpreterChoice, NodeExecutable, NodeProgress, NodeRequirement, NodeRuntimes,
    NODE_RUNTIME_ERROR,
};
use crate::runtime::RuntimeContext;

/// Sent while a plugin waits for its Node.js.
pub const PLUGIN_INSTALL_PROGRESS_EVENT: &str = "plugin-install-progress";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Phase {
    Downloading,
    Unpacking,
    /// Node.js is here: the plugin starts next.
    Ready,
    /// It could not be fetched, or the user cancelled.
    Failed,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProgressPayload<'a> {
    plugin_id: &'a str,
    phase: Phase,
    version: &'a str,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
}

fn emit_progress(runtime: &RuntimeContext, payload: &ProgressPayload<'_>) {
    let payload = serde_json::to_value(payload).unwrap_or_default();
    if let Err(error) = runtime.events.emit(PLUGIN_INSTALL_PROGRESS_EVENT, payload) {
        log::debug!("Could not emit {PLUGIN_INSTALL_PROGRESS_EVENT}: {error}");
    }
}

/// The interpreter to start the plugin in `plugin_dir` with: the one the user
/// chose, a Node.js for plugins that ask for `node`, or `None` to follow the
/// manifest. Downloads Node.js when this computer has none that fits.
pub(crate) async fn plugin_interpreter(
    runtime: &RuntimeContext,
    plugin_id: &str,
    plugin_dir: &Path,
    choice: InterpreterChoice,
    cancellation: &InstallCancellation,
) -> Result<Option<String>, String> {
    let manifest: ConfigManifest = installer::read_manifest(plugin_dir)?;
    let Some(requirement) = NodeRequirement::of(&manifest, &choice) else {
        return Ok(choice.executable);
    };
    let runtimes = NodeRuntimes::beside(&runtime.paths.plugins_dir());
    if let Some(node) = runtimes.find(&requirement).await {
        return Ok(Some(node.interpreter()));
    }

    let version = runtimes
        .release_version()
        .map(ToString::to_string)
        .unwrap_or_default();
    let emit = |phase: Phase, downloaded_bytes: u64, total_bytes: Option<u64>| {
        emit_progress(
            runtime,
            &ProgressPayload {
                plugin_id,
                phase,
                version: &version,
                downloaded_bytes,
                total_bytes,
            },
        );
    };
    let result = runtimes
        .ensure(&requirement, cancellation, &|progress| match progress {
            NodeProgress::Downloading { downloaded, total } => {
                emit(Phase::Downloading, downloaded, total)
            }
            NodeProgress::Unpacking => emit(Phase::Unpacking, 0, None),
        })
        .await;
    emit(
        if result.is_ok() {
            Phase::Ready
        } else {
            Phase::Failed
        },
        0,
        None,
    );
    result.map(|node| Some(node.interpreter()))
}

/// Downloads what a plugin scan found missing and starts the plugins that were
/// waiting for it, in the background: startup never waits for the network.
pub fn finish_loading(runtime: &RuntimeContext, pending: PendingNodeWork) {
    if pending.waiting.is_empty() && !pending.outdated {
        return;
    }
    if crate::plugins::force_install::auto_install_disabled() {
        for plugin in pending.waiting {
            manager::record_startup_error(
                plugin.plugin_id,
                format!(
                    "{NODE_RUNTIME_ERROR}: This plugin needs Node.js, and {} stops Tabularis from downloading it on its own. Enable the plugin again to download it now, or install Node.js yourself.",
                    crate::plugins::force_install::DISABLE_AUTO_INSTALL_ENV
                ),
            );
        }
        return;
    }
    let runtime = runtime.clone();
    tokio::spawn(async move {
        for plugin in pending.waiting {
            start_waiting_plugin(&runtime, plugin).await;
        }
        if pending.outdated {
            let runtimes = NodeRuntimes::beside(&runtime.paths.plugins_dir());
            if let Err(error) = runtimes.refresh().await {
                log::warn!("Could not update the Node.js runtime, using the older one: {error}");
            }
        }
    });
}

async fn start_waiting_plugin(runtime: &RuntimeContext, plugin: WaitingPlugin) {
    let plugin_id = plugin.plugin_id.as_str();
    // Already being installed, or started by an earlier scan.
    let Ok(guard) = install_cancellation::begin(plugin_id) else {
        return;
    };
    let result = async {
        let interpreter = plugin_interpreter(
            runtime,
            plugin_id,
            &plugin.dir,
            plugin.interpreter,
            guard.cancellation(),
        )
        .await?;
        if crate::drivers::registry::is_registered(plugin_id).await {
            return Ok(());
        }
        manager::load_plugin_from_dir(&plugin.dir, interpreter, plugin.settings).await
    }
    .await;
    match result {
        Ok(()) => {
            let _ = runtime.events.emit(
                crate::plugins::force_install::PLUGIN_ACTIVATED_EVENT,
                serde_json::json!({ "pluginId": plugin_id }),
            );
        }
        // The user disabled or removed the plugin in the meantime.
        Err(error) if error == INSTALL_CANCELLED_ERROR => {}
        Err(error) => {
            log::error!("Failed to load plugin '{plugin_id}': {error}");
            manager::record_startup_error(plugin_id.to_string(), error);
            // Nobody waits for this start: tells an open window that the error
            // recorded above is there to read.
            emit_progress(
                runtime,
                &ProgressPayload {
                    plugin_id,
                    phase: Phase::Failed,
                    version: "",
                    downloaded_bytes: 0,
                    total_bytes: None,
                },
            );
        }
    }
}

/// A Node.js a plugin can run on now.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeCopy {
    version: String,
    path: String,
}

impl From<NodeExecutable> for NodeCopy {
    fn from(node: NodeExecutable) -> Self {
        Self {
            version: node.version.to_string(),
            path: node.path.to_string_lossy().into_owned(),
        }
    }
}

/// What the settings of a plugin that needs Node.js can offer.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginNodeRuntime {
    min_version: String,
    /// Installed on this computer by somebody else.
    system: Option<NodeCopy>,
    /// Downloaded by Tabularis earlier.
    managed: Option<NodeCopy>,
    /// What Tabularis would download. `None` when it has no build for this
    /// platform, or none as recent as the plugin asks for.
    download_version: Option<String>,
}

/// The Node.js copies an installed plugin can run on, or `None` when it does not
/// need Node.js. Downloads nothing.
pub async fn plugin_node_runtime(
    runtime: &RuntimeContext,
    plugin_id: &str,
) -> Result<Option<PluginNodeRuntime>, String> {
    let plugins_dir = runtime.paths.plugins_dir();
    let plugin_dir = crate::plugins::layout::resolve_driver(&plugins_dir, plugin_id)?;
    let manifest: ConfigManifest = installer::read_manifest(&plugin_dir)?;
    let Some(requirement) = NodeRequirement::of(&manifest, &InterpreterChoice::default()) else {
        return Ok(None);
    };
    let runtimes = NodeRuntimes::beside(&plugins_dir);
    Ok(Some(PluginNodeRuntime {
        min_version: requirement.min_version().to_string(),
        system: runtimes.find_system(&requirement).await.map(Into::into),
        managed: runtimes.find_managed(&requirement).map(Into::into),
        download_version: runtimes
            .release_version()
            .filter(|version| *version >= requirement.min_version())
            .map(ToString::to_string),
    }))
}

/// Removes the managed Node.js when no installed plugin runs on Node.js.
pub(crate) fn remove_unused(plugins_dir: &Path) {
    let needed = crate::plugins::layout::driver_directories(plugins_dir)
        .unwrap_or_default()
        .iter()
        .filter_map(|dir| installer::read_manifest::<ConfigManifest>(dir).ok())
        .any(|manifest| NodeRequirement::of(&manifest, &InterpreterChoice::default()).is_some());
    if !needed {
        NodeRuntimes::beside(plugins_dir).remove_all();
    }
}

#[cfg(test)]
mod tests;
