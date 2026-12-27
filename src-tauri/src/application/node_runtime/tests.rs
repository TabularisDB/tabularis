use super::*;
use crate::config::{AppConfig, PluginConfig};
use crate::runtime::{
    events::RuntimeEvents, paths::FixedRuntimePaths, secrets::KeyringRuntimeSecrets,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// A Node.js version no computer has and Tabularis cannot download, so a test
/// neither depends on the Node.js installed here nor reaches the network.
const UNAVAILABLE: &str = "999";

#[derive(Default)]
struct RecordedEvents(Mutex<Vec<(String, Value)>>);

impl RecordedEvents {
    fn of(&self, event: &str) -> Vec<Value> {
        let events = self.0.lock().unwrap();
        events
            .iter()
            .filter(|(name, _)| name == event)
            .map(|(_, payload)| payload.clone())
            .collect()
    }
}

impl RuntimeEvents for RecordedEvents {
    fn emit(&self, event: &str, payload: Value) -> Result<(), String> {
        self.0.lock().unwrap().push((event.to_string(), payload));
        Ok(())
    }
}

struct Fixture {
    root: tempfile::TempDir,
    runtime: RuntimeContext,
    events: Arc<RecordedEvents>,
}

impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let events = Arc::new(RecordedEvents::default());
        let runtime = RuntimeContext::new(
            Arc::new(FixedRuntimePaths::new(
                root.path().join("config"),
                root.path().join("data"),
            )),
            events.clone(),
            Arc::new(KeyringRuntimeSecrets),
        );
        Self {
            root,
            runtime,
            events,
        }
    }

    fn plugins_dir(&self) -> PathBuf {
        self.runtime.paths.plugins_dir()
    }

    /// Puts an installed plugin on disk.
    fn plugin(&self, id: &str, extra: Value) -> PathBuf {
        let dir = self.plugins_dir().join("drivers").join(id);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("driver.js"), "").unwrap();
        std::fs::write(dir.join(".tabularium"), manifest(id, "1.0.0", extra)).unwrap();
        dir
    }

    fn runtime_folder(&self, version: &str) -> PathBuf {
        let platform = crate::plugins::registry::get_current_platform();
        self.root
            .path()
            .join("data/runtimes/node")
            .join(format!("{version}-{platform}"))
    }

    /// Puts a managed Node.js on disk that waits for its input to close.
    #[cfg(unix)]
    fn managed_node(&self, version: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let folder = self.runtime_folder(version);
        std::fs::create_dir_all(&folder).unwrap();
        let path = folder.join("node");
        std::fs::write(&path, "#!/bin/sh\nexec cat >/dev/null\n").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    async fn interpreter(
        &self,
        id: &str,
        interpreter_override: Option<&str>,
    ) -> Result<Option<String>, String> {
        plugin_interpreter(
            &self.runtime,
            id,
            &self.plugins_dir().join("drivers").join(id),
            InterpreterChoice {
                executable: interpreter_override.map(str::to_string),
                managed_node: false,
            },
            &InstallCancellation::new(),
        )
        .await
    }
}

fn manifest(id: &str, version: &str, extra: Value) -> String {
    let mut manifest = json!({
        "name": id, "version": version, "description": "Test driver",
        "executable": "driver.js", "interpreter": "node"
    });
    manifest
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    manifest.to_string()
}

async fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
    for _ in 0..500 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}

#[tokio::test]
async fn the_interpreter_of_the_user_and_of_other_plugins_is_left_alone() {
    let fixture = Fixture::new();
    fixture.plugin("chosen", json!({"min_interpreter_version": UNAVAILABLE}));
    fixture.plugin("script", json!({"interpreter": "python3"}));
    fixture.plugin("native", json!({"interpreter": null}));

    let chosen = fixture.interpreter("chosen", Some("/opt/node")).await;
    assert_eq!(chosen, Ok(Some("/opt/node".to_string())));
    // The loader follows the manifest.
    assert_eq!(fixture.interpreter("script", None).await, Ok(None));
    assert_eq!(fixture.interpreter("native", None).await, Ok(None));
    assert!(fixture.events.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_missing_node_is_reported_to_the_ui() {
    let fixture = Fixture::new();
    fixture.plugin("neon", json!({"min_interpreter_version": UNAVAILABLE}));
    let error = fixture.interpreter("neon", None).await.unwrap_err();
    assert!(error.starts_with(NODE_RUNTIME_ERROR), "{error}");

    let progress = fixture.events.of(PLUGIN_INSTALL_PROGRESS_EVENT);
    assert_eq!(progress.len(), 1);
    assert_eq!(progress[0]["pluginId"], "neon");
    assert_eq!(progress[0]["phase"], "failed");
}

#[tokio::test]
async fn the_settings_of_a_plugin_learn_what_it_can_run_on() {
    let fixture = Fixture::new();
    fixture.plugin("neon", json!({"min_interpreter_version": UNAVAILABLE}));
    fixture.plugin("script", json!({"interpreter": "python3"}));

    let status = |id: &'static str| plugin_node_runtime(&fixture.runtime, id);
    assert_eq!(status("script").await, Ok(None));
    assert!(status("missing").await.is_err());
    // As sent to the UI.
    assert_eq!(
        serde_json::to_value(status("neon").await.unwrap()).unwrap(),
        json!({
            "minVersion": "999.0.0", "system": null, "managed": null, "downloadVersion": null
        })
    );

    let folder = fixture.runtime_folder("999.1.0");
    std::fs::create_dir_all(&folder).unwrap();
    let node = folder.join(if cfg!(windows) { "node.exe" } else { "node" });
    std::fs::write(&node, "").unwrap();
    let status = serde_json::to_value(status("neon").await.unwrap()).unwrap();
    assert_eq!(
        status["managed"],
        json!({"version": "999.1.0", "path": node.to_str().unwrap()})
    );
}

#[tokio::test]
async fn the_managed_node_goes_with_the_last_plugin_that_needs_it() {
    let fixture = Fixture::new();
    fixture.plugin("native", json!({"interpreter": null}));
    let neon = fixture.plugin("neon", json!({}));
    let folder = fixture.runtime_folder("22.0.0");
    std::fs::create_dir_all(&folder).unwrap();

    remove_unused(&fixture.plugins_dir());
    assert!(folder.exists());

    std::fs::remove_dir_all(neon).unwrap();
    // Does nothing while another test downloads.
    wait_until("the runtime to be removed", || {
        remove_unused(&fixture.plugins_dir());
        !folder.exists()
    })
    .await;
}

/// Startup returns the plugin instead of waiting for a download, and reports it
/// when Node.js cannot be fetched.
#[tokio::test]
async fn startup_does_not_wait_for_node() {
    let fixture = Fixture::new();
    let id = "node-runtime-startup-failure";
    fixture.plugin(id, json!({"min_interpreter_version": UNAVAILABLE}));
    let pending =
        manager::load_plugins_from_dir(&fixture.plugins_dir(), HashMap::new(), None).await;
    assert_eq!(pending.waiting.len(), 1);
    assert_eq!(pending.waiting[0].plugin_id, id);

    finish_loading(&fixture.runtime, pending);
    let mut errors = Vec::new();
    wait_until("the startup error", || {
        errors.extend(manager::take_plugin_startup_errors());
        errors.iter().any(|error| error.plugin_id == id)
    })
    .await;
    let error = errors.iter().find(|error| error.plugin_id == id).unwrap();
    assert!(
        error.error.starts_with(NODE_RUNTIME_ERROR),
        "{}",
        error.error
    );
    assert!(!crate::drivers::registry::is_registered(id).await);
    // An open window learns about it once the error can be read.
    let failed = |event: &Value| event["pluginId"] == id && event["phase"] == "failed";
    wait_until("the failure to be announced", || {
        let progress = fixture.events.of(PLUGIN_INSTALL_PROGRESS_EVENT);
        progress.iter().filter(|event| failed(event)).count() == 2
    })
    .await;
}

#[cfg(unix)]
#[tokio::test]
async fn startup_runs_plugins_on_the_managed_node() {
    let fixture = Fixture::new();
    let id = "node-runtime-startup-managed";
    fixture.plugin(id, json!({"min_interpreter_version": "998"}));
    let node = fixture.managed_node("998.1.0");

    assert_eq!(
        fixture.interpreter(id, None).await,
        Ok(Some(node.to_str().unwrap().to_string()))
    );
    let pending =
        manager::load_plugins_from_dir(&fixture.plugins_dir(), HashMap::new(), None).await;
    assert!(pending.waiting.is_empty());
    assert!(!pending.outdated);
    assert!(crate::drivers::registry::is_registered(id).await);
    crate::drivers::registry::unregister_driver(id).await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_waiting_plugin_starts_once_node_is_here() {
    let fixture = Fixture::new();
    let id = "node-runtime-startup-waiting";
    fixture.plugin(id, json!({"min_interpreter_version": "998"}));
    let pending =
        manager::load_plugins_from_dir(&fixture.plugins_dir(), HashMap::new(), None).await;
    assert_eq!(pending.waiting.len(), 1);

    fixture.managed_node("998.1.0");
    finish_loading(&fixture.runtime, pending);
    let activated = crate::plugins::force_install::PLUGIN_ACTIVATED_EVENT;
    wait_until("the plugin to start", || {
        fixture.events.of(activated) == [json!({"pluginId": id})]
    })
    .await;
    assert!(crate::drivers::registry::is_registered(id).await);
    crate::drivers::registry::unregister_driver(id).await;
}

/// Serves a registry with one release of `id`, whose archive holds `manifest`.
async fn registry(id: &str, manifest: String) -> String {
    use axum::{routing::get, Json, Router};
    use std::io::Write;

    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    for (name, content) in [(".tabularium", manifest.as_str()), ("driver.js", "")] {
        writer
            .start_file(name, zip::write::SimpleFileOptions::default())
            .unwrap();
        writer.write_all(content.as_bytes()).unwrap();
    }
    let archive = writer.finish().unwrap().into_inner();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let index = json!({"schema_version": 1, "plugins": [{
        "id": id, "name": id, "description": "", "author": "", "homepage": "",
        "latest_version": "2.0.0",
        "releases": [{
            "version": "2.0.0",
            "assets": {"universal": format!("{base}/archive.zip")}
        }]
    }]});
    let router = Router::new()
        .route("/registry.json", get(|| async { Json(index) }))
        .route("/archive.zip", get(|| async { archive }));
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    format!("{base}/registry.json")
}

fn installed_version(fixture: &Fixture) -> Option<String> {
    installer::list_installed_from(&fixture.plugins_dir())
        .pop()
        .map(|plugin| plugin.version)
}

#[tokio::test]
async fn an_update_that_cannot_get_node_keeps_the_installed_version() {
    let fixture = Fixture::new();
    let id = "node-runtime-failed-update";
    fixture.plugin(id, json!({}));
    let manifest = manifest(id, "2.0.0", json!({"min_interpreter_version": UNAVAILABLE}));
    let registry = registry(id, manifest).await;

    let error = crate::application::plugins::install_plugin(
        &fixture.runtime,
        id.to_string(),
        None,
        Some(registry),
    )
    .await
    .unwrap_err();
    assert!(error.starts_with(NODE_RUNTIME_ERROR), "{error}");
    assert_eq!(installed_version(&fixture).as_deref(), Some("1.0.0"));
    let folders: Vec<_> = std::fs::read_dir(fixture.plugins_dir().join("drivers"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    assert_eq!(folders, [id]);
}

/// The way out when Node.js cannot be downloaded: choose an executable, retry.
#[cfg(unix)]
#[tokio::test]
async fn an_install_uses_the_interpreter_the_user_chose() {
    let fixture = Fixture::new();
    let id = "node-runtime-chosen-interpreter";
    let node = fixture.managed_node("1.0.0");
    let config = PluginConfig {
        interpreter: Some(node.to_str().unwrap().to_string()),
        ..Default::default()
    };
    crate::application::persistence::save_config(
        &fixture.runtime,
        AppConfig {
            plugins: Some(HashMap::from([(id.to_string(), config)])),
            ..Default::default()
        },
    )
    .unwrap();
    let manifest = manifest(id, "2.0.0", json!({"min_interpreter_version": UNAVAILABLE}));
    let registry = registry(id, manifest).await;

    crate::application::plugins::install_plugin(
        &fixture.runtime,
        id.to_string(),
        None,
        Some(registry),
    )
    .await
    .unwrap();
    assert_eq!(installed_version(&fixture).as_deref(), Some("2.0.0"));
    assert!(crate::drivers::registry::is_registered(id).await);
    crate::drivers::registry::unregister_driver(id).await;
}
