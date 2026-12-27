//! Node.js for JavaScript plugins.
//!
//! A plugin whose manifest says `"interpreter": "node"` runs on the Node.js
//! already on this computer when that one is recent enough and has the same
//! architecture as the installed plugin packages. Otherwise it runs on a copy
//! Tabularis downloads once from nodejs.org and shares between all plugins.
//!
//! The copy lives next to the plugins folder, never in a custom storage
//! location: like plugins, it is a binary for one platform and must not be
//! synced to other computers.

mod install;
mod release;
mod system;

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use semver::Version;
use tokio::sync::{Mutex, OnceCell};

use super::install_cancellation::{InstallCancellation, INSTALL_CANCELLED_ERROR};
use super::manager::ConfigManifest;
use crate::config::PluginConfig;
use release::NodeRelease;
use system::SystemNode;

/// Manifest `interpreter` that asks for Node.js.
const NODE_INTERPRETER: &str = "node";

/// Used when a manifest declares no `min_interpreter_version`: every JavaScript
/// plugin published before that field existed asks for Node.js 22 or newer.
const DEFAULT_MIN_VERSION: Version = Version::new(22, 0, 0);

/// Starts every error about a missing Node.js. The UI looks for it to offer a
/// retry and the manual alternatives.
pub const NODE_RUNTIME_ERROR: &str = "NODE_RUNTIME_UNAVAILABLE";

/// One download at a time: a plugin that needs the runtime while another one is
/// fetching it waits for that copy.
static DOWNLOAD: Mutex<()> = Mutex::const_new(());

/// How far getting the runtime is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NodeProgress {
    Downloading { downloaded: u64, total: Option<u64> },
    Unpacking,
}

/// What the user set about the program that runs a plugin.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct InterpreterChoice {
    /// Used as it is, whatever the manifest asks for.
    pub executable: Option<String>,
    /// Never use the Node.js of this computer.
    pub managed_node: bool,
}

impl InterpreterChoice {
    pub fn of(config: Option<&PluginConfig>) -> Self {
        config
            .map(|config| Self {
                executable: config.interpreter.clone(),
                managed_node: config.managed_node,
            })
            .unwrap_or_default()
    }
}

/// What a plugin needs from Node.js.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NodeRequirement {
    min_version: Version,
    managed_only: bool,
}

impl NodeRequirement {
    /// `None` when the plugin does not run on Node.js, or when the user chose
    /// its interpreter: that choice is used as it is.
    pub fn of(manifest: &ConfigManifest, choice: &InterpreterChoice) -> Option<Self> {
        if choice.executable.is_some()
            || manifest.executable.is_none()
            || manifest.interpreter.as_deref() != Some(NODE_INTERPRETER)
        {
            return None;
        }
        Some(Self {
            min_version: min_version(manifest),
            managed_only: choice.managed_node,
        })
    }

    pub fn min_version(&self) -> &Version {
        &self.min_version
    }
}

fn min_version(manifest: &ConfigManifest) -> Version {
    let Some(declared) = manifest.min_interpreter_version.as_deref() else {
        return DEFAULT_MIN_VERSION;
    };
    parse_version(declared).unwrap_or_else(|| {
        log::warn!(
            "Plugin '{}' declares an invalid min_interpreter_version {:?}; using {}",
            manifest.name,
            declared,
            DEFAULT_MIN_VERSION
        );
        DEFAULT_MIN_VERSION
    })
}

/// Reads `22`, `22.5` and `v22.5.1` alike.
fn parse_version(value: &str) -> Option<Version> {
    let value = value.trim().trim_start_matches('v');
    if let Ok(version) = Version::parse(value) {
        return Some(version);
    }
    let mut parts = value.split('.').map(|part| part.parse::<u64>().ok());
    let major = parts.next()??;
    let minor = parts.next().unwrap_or(Some(0))?;
    parts
        .next()
        .is_none()
        .then(|| Version::new(major, minor, 0))
}

/// A Node.js that can run a plugin now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NodeExecutable {
    pub path: PathBuf,
    pub version: Version,
    /// An older managed copy: it works, but this Tabularis ships a newer one.
    pub outdated: bool,
}

impl NodeExecutable {
    /// The form [`super::manager::load_plugin_from_dir`] takes.
    pub fn interpreter(&self) -> String {
        self.path.to_string_lossy().into_owned()
    }
}

/// The Node.js copies this installation can use.
pub struct NodeRuntimes {
    dir: PathBuf,
    release: Option<NodeRelease>,
    search_path: OsString,
    system: OnceCell<Vec<SystemNode>>,
}

impl NodeRuntimes {
    /// Runtimes that belong to the plugins in `plugins_dir`.
    pub fn beside(plugins_dir: &Path) -> Self {
        Self {
            dir: plugins_dir.with_file_name("runtimes").join("node"),
            release: NodeRelease::for_this_host(),
            search_path: system::search_path(),
            system: OnceCell::new(),
        }
    }

    /// Version this Tabularis downloads, when it has a build for this platform.
    pub fn release_version(&self) -> Option<&Version> {
        self.release.as_ref().map(|release| &release.version)
    }

    /// A usable Node.js that is already here, without downloading anything.
    ///
    /// The one installed on the system comes first: it costs no download, it is
    /// what these plugins ran on before Tabularis had its own copy, and whoever
    /// installed it keeps it up to date.
    pub async fn find(&self, requirement: &NodeRequirement) -> Option<NodeExecutable> {
        if !requirement.managed_only {
            if let Some(node) = self.find_system(requirement).await {
                return Some(node);
            }
        }
        self.find_managed(requirement)
    }

    /// A usable Node.js somebody installed on this computer.
    pub async fn find_system(&self, requirement: &NodeRequirement) -> Option<NodeExecutable> {
        self.system
            .get_or_init(|| system::installed(&self.search_path))
            .await
            .iter()
            .find(|node| {
                node.version >= requirement.min_version
                    && Some(node.arch.as_str()) == release::arch()
            })
            .map(|node| NodeExecutable {
                path: node.path.clone(),
                version: node.version.clone(),
                outdated: false,
            })
    }

    /// A usable copy Tabularis downloaded earlier.
    pub fn find_managed(&self, requirement: &NodeRequirement) -> Option<NodeExecutable> {
        let release = self.release.as_ref()?;
        install::installed(&self.dir, release)
            .into_iter()
            .filter(|(version, _)| *version >= requirement.min_version)
            .max_by(|(a, _), (b, _)| a.cmp(b))
            .map(|(version, path)| NodeExecutable {
                path,
                outdated: version < release.version,
                version,
            })
    }

    /// Finds a usable Node.js, downloading the managed copy when there is none.
    pub async fn ensure(
        &self,
        requirement: &NodeRequirement,
        cancellation: &InstallCancellation,
        progress: &(dyn Fn(NodeProgress) + Send + Sync),
    ) -> Result<NodeExecutable, String> {
        if let Some(node) = self.find(requirement).await {
            return Ok(node);
        }
        self.download(requirement, cancellation, progress).await
    }

    /// Fetches the release of this Tabularis next to an older managed copy.
    /// Plugins move to it the next time Tabularis starts.
    pub async fn refresh(&self) -> Result<(), String> {
        let requirement = NodeRequirement {
            min_version: DEFAULT_MIN_VERSION,
            managed_only: true,
        };
        self.download(&requirement, &InstallCancellation::new(), &|_progress| {})
            .await
            .map(|_node| ())
    }

    /// Downloads the managed copy unless it is already there.
    async fn download(
        &self,
        requirement: &NodeRequirement,
        cancellation: &InstallCancellation,
        progress: &(dyn Fn(NodeProgress) + Send + Sync),
    ) -> Result<NodeExecutable, String> {
        let min_version = &requirement.min_version;
        let Some(release) = &self.release else {
            return Err(unavailable(
                "Tabularis has no Node.js build for this platform",
                requirement,
            ));
        };
        if release.version < *min_version {
            return Err(unavailable(
                &format!(
                    "This plugin needs Node.js {min_version} or newer, but this Tabularis version provides {}",
                    release.version
                ),
                requirement,
            ));
        }
        let _guard = tokio::select! {
            biased;
            _ = cancellation.cancelled() => return Err(INSTALL_CANCELLED_ERROR.to_string()),
            guard = DOWNLOAD.lock() => guard,
        };
        install::ensure_installed(&self.dir, release, cancellation, progress)
            .await
            .map(|path| NodeExecutable {
                path,
                version: release.version.clone(),
                outdated: false,
            })
            .map_err(|error| {
                if error == INSTALL_CANCELLED_ERROR {
                    error
                } else {
                    log::error!("Node.js runtime: {error}");
                    unavailable(&error, requirement)
                }
            })
    }

    /// Removes managed copies older than the one this Tabularis uses, once that
    /// one is here. Call it before starting plugins: a running one may still
    /// need the copy it was started with.
    pub fn remove_outdated(&self) {
        if let Some(release) = &self.release {
            install::remove_outdated(&self.dir, release);
        }
    }

    /// Removes every managed copy, for when no installed plugin needs one.
    pub fn remove_all(&self) {
        // A download in progress belongs to a plugin that is being installed.
        if let Ok(_guard) = DOWNLOAD.try_lock() {
            install::remove_all(&self.dir);
        }
    }
}

/// `cause`, followed by what the user can do about it without this download.
fn unavailable(cause: &str, requirement: &NodeRequirement) -> String {
    let alternative = if requirement.managed_only {
        "choose another Node.js in the settings of this plugin".to_string()
    } else {
        format!(
            "install Node.js {} or newer yourself",
            requirement.min_version
        )
    };
    format!("{NODE_RUNTIME_ERROR}: {cause}. Try again, or {alternative}.")
}

#[cfg(test)]
mod tests;
