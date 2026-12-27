use super::*;
use serde_json::{json, Value};

fn manifest(extra: Value) -> ConfigManifest {
    let mut manifest = json!({
        "name": "neon", "version": "0.5.0", "description": "Neon",
        "executable": "dist/driver.js", "interpreter": "node"
    });
    manifest
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    serde_json::from_value(manifest).unwrap()
}

fn min_version_of(extra: Value) -> Option<String> {
    NodeRequirement::of(&manifest(extra), &InterpreterChoice::default())
        .map(|node| node.min_version.to_string())
}

fn needs(min_version: &str) -> NodeRequirement {
    NodeRequirement {
        min_version: Version::parse(min_version).unwrap(),
        managed_only: false,
    }
}

fn system_node(path: &str, version: &str, arch: &str) -> SystemNode {
    SystemNode {
        path: path.into(),
        version: Version::parse(version).unwrap(),
        arch: arch.into(),
    }
}

/// Runtimes in `dir`, on a computer that has exactly the `system` copies.
fn runtimes(dir: &Path, system: Vec<SystemNode>) -> NodeRuntimes {
    NodeRuntimes {
        dir: dir.to_path_buf(),
        release: NodeRelease::for_this_host(),
        search_path: OsString::new(),
        system: OnceCell::new_with(Some(system)),
    }
}

/// Puts a managed copy that is never started into `dir`.
fn managed(dir: &Path, version: &str) -> PathBuf {
    let platform = NodeRelease::for_this_host().unwrap().platform;
    let folder = dir.join(format!("{version}-{platform}"));
    std::fs::create_dir_all(&folder).unwrap();
    let executable = folder.join(release::EXECUTABLE);
    std::fs::write(&executable, "").unwrap();
    executable
}

/// The version this Tabularis downloads.
fn current_version() -> String {
    NodeRelease::for_this_host().unwrap().version.to_string()
}

fn host_arch() -> &'static str {
    release::arch().unwrap()
}

#[test]
fn published_manifests_need_node_22() {
    assert_eq!(min_version_of(json!({})).as_deref(), Some("22.0.0"));
}

#[test]
fn a_plugin_can_declare_its_oldest_node() {
    for (declared, expected) in [
        ("24", "24.0.0"),
        ("24.5", "24.5.0"),
        ("v24.5.1", "24.5.1"),
        ("20.9.0", "20.9.0"),
        // Not a version: the manifest is still usable.
        ("latest", "22.0.0"),
        ("24.x", "22.0.0"),
        ("", "22.0.0"),
    ] {
        assert_eq!(
            min_version_of(json!({"min_interpreter_version": declared})).as_deref(),
            Some(expected),
            "{declared:?}"
        );
    }
}

#[test]
fn only_plugins_that_ask_for_node_need_it() {
    for other in [
        json!({"interpreter": null}),
        json!({"interpreter": "python3"}),
        json!({"interpreter": "/opt/node/bin/node"}),
        json!({"executable": null}),
    ] {
        assert_eq!(min_version_of(other.clone()), None, "{other}");
    }
}

#[test]
fn an_interpreter_chosen_by_the_user_wins() {
    for chosen in ["node", "/opt/node/bin/node", "bun"] {
        let choice = InterpreterChoice {
            executable: Some(chosen.to_string()),
            managed_node: true,
        };
        assert_eq!(NodeRequirement::of(&manifest(json!({})), &choice), None);
    }
}

#[test]
fn the_choice_of_the_user_is_read_from_the_plugin_settings() {
    assert_eq!(InterpreterChoice::of(None), InterpreterChoice::default());
    let config: PluginConfig = serde_json::from_value(json!({"managedNode": true})).unwrap();
    let choice = InterpreterChoice::of(Some(&config));
    assert!(choice.managed_node);
    assert_eq!(choice.executable, None);

    // Settings saved before the option existed, which stay as they were.
    let config: PluginConfig = serde_json::from_value(json!({"interpreter": null})).unwrap();
    assert!(!config.managed_node);
    assert!(serde_json::to_value(&config)
        .unwrap()
        .get("managedNode")
        .is_none());
}

#[tokio::test]
async fn the_managed_node_can_be_preferred_to_the_system_one() {
    let temp = tempfile::tempdir().unwrap();
    let runtimes = runtimes(
        temp.path(),
        vec![system_node("/recent/node", "24.0.0", host_arch())],
    );
    let requirement = NodeRequirement {
        managed_only: true,
        ..needs("22.0.0")
    };
    assert_eq!(runtimes.find(&requirement).await, None);

    let executable = managed(temp.path(), &current_version());
    let node = runtimes.find(&requirement).await.unwrap();
    assert_eq!(node.path, executable);
    assert_eq!(node.version.to_string(), current_version());
}

#[tokio::test]
async fn installing_node_is_not_suggested_to_who_does_not_use_it() {
    let temp = tempfile::tempdir().unwrap();
    let requirement = NodeRequirement {
        managed_only: true,
        ..needs("99.0.0")
    };
    let error = runtimes(temp.path(), Vec::new())
        .ensure(&requirement, &InstallCancellation::new(), &|_| {})
        .await
        .unwrap_err();
    assert!(!error.contains("yourself"), "{error}");
    assert!(error.contains("choose another Node.js"), "{error}");
}

#[tokio::test]
async fn a_recent_system_node_comes_before_the_managed_one() {
    let temp = tempfile::tempdir().unwrap();
    managed(temp.path(), &current_version());
    let runtimes = runtimes(
        temp.path(),
        vec![
            system_node("/old/node", "20.0.0", host_arch()),
            system_node("/recent/node", "22.1.0", host_arch()),
        ],
    );
    let node = runtimes.find(&needs("22.0.0")).await.unwrap();
    assert_eq!(node.path, Path::new("/recent/node"));
    assert!(!node.outdated);
}

#[tokio::test]
async fn an_old_or_foreign_system_node_is_not_used() {
    let temp = tempfile::tempdir().unwrap();
    let executable = managed(temp.path(), &current_version());
    let runtimes = runtimes(
        temp.path(),
        vec![
            system_node("/old/node", "20.0.0", host_arch()),
            system_node("/foreign/node", "24.0.0", "mips"),
        ],
    );
    let node = runtimes.find(&needs("22.0.0")).await.unwrap();
    assert_eq!(node.path, executable);
}

#[tokio::test]
async fn nothing_is_found_when_no_copy_is_recent_enough() {
    let temp = tempfile::tempdir().unwrap();
    managed(temp.path(), &current_version());
    let runtimes = runtimes(temp.path(), Vec::new());
    assert_eq!(runtimes.find(&needs("99.0.0")).await, None);
}

#[tokio::test]
async fn an_older_managed_copy_keeps_working_until_it_is_replaced() {
    let temp = tempfile::tempdir().unwrap();
    let older = managed(temp.path(), "22.0.0");
    let runtimes = runtimes(temp.path(), Vec::new());
    let node = runtimes.find(&needs("22.0.0")).await.unwrap();
    assert_eq!((node.path, node.outdated), (older.clone(), true));

    // Nothing to replace it with yet.
    runtimes.remove_outdated();
    assert!(older.is_file());

    let current = managed(temp.path(), &current_version());
    let node = runtimes.find(&needs("22.0.0")).await.unwrap();
    assert_eq!((node.path, node.outdated), (current.clone(), false));
    runtimes.remove_outdated();
    assert!(!older.exists());
    assert!(current.is_file());
}

#[tokio::test]
async fn a_copy_of_a_newer_tabularis_is_used_and_kept() {
    let temp = tempfile::tempdir().unwrap();
    managed(temp.path(), &current_version());
    let newer = managed(temp.path(), "99.0.0");
    let runtimes = runtimes(temp.path(), Vec::new());
    let node = runtimes.find(&needs("22.0.0")).await.unwrap();
    assert_eq!((node.path, node.outdated), (newer.clone(), false));
    runtimes.remove_outdated();
    assert!(newer.is_file());
}

#[tokio::test]
async fn removing_all_copies_leaves_a_download_in_progress_alone() {
    let temp = tempfile::tempdir().unwrap();
    let executable = managed(temp.path(), &current_version());
    let download = temp.path().join(".download-abc");
    std::fs::create_dir(&download).unwrap();
    let runtimes = runtimes(temp.path(), Vec::new());

    // Other tests may be downloading: `remove_all` then does nothing.
    let guard = DOWNLOAD.lock().await;
    runtimes.remove_all();
    assert!(executable.is_file());
    drop(guard);

    while executable.is_file() {
        runtimes.remove_all();
        tokio::task::yield_now().await;
    }
    assert!(download.is_dir());
}

#[tokio::test]
async fn a_plugin_newer_than_the_managed_release_is_refused_with_the_alternatives() {
    let temp = tempfile::tempdir().unwrap();
    let runtimes = runtimes(temp.path(), Vec::new());
    let error = runtimes
        .ensure(&needs("99.0.0"), &InstallCancellation::new(), &|_| {
            panic!("nothing to download")
        })
        .await
        .unwrap_err();
    assert!(error.starts_with(NODE_RUNTIME_ERROR), "{error}");
    assert!(error.contains("needs Node.js 99.0.0 or newer"), "{error}");
    assert!(
        error.contains("install Node.js 99.0.0 or newer yourself"),
        "{error}"
    );
}

#[tokio::test]
async fn an_unsupported_platform_is_refused() {
    let temp = tempfile::tempdir().unwrap();
    let mut runtimes = runtimes(temp.path(), Vec::new());
    runtimes.release = None;
    let error = runtimes.refresh().await.unwrap_err();
    assert!(
        error.contains("no Node.js build for this platform"),
        "{error}"
    );
}

#[test]
fn runtimes_live_beside_the_plugins() {
    let runtimes = NodeRuntimes::beside(Path::new("/data/tabularis/plugins"));
    assert_eq!(runtimes.dir, Path::new("/data/tabularis/runtimes/node"));
}

#[test]
fn every_release_platform_has_its_own_archive() {
    let platforms = [
        "linux-x64",
        "linux-arm64",
        "darwin-x64",
        "darwin-arm64",
        "win-x64",
        "win-arm64",
    ];
    let releases = platforms.map(|platform| NodeRelease::for_platform(platform).unwrap());
    for release in &releases {
        let folder = format!("https://nodejs.org/dist/v{}/", release.version);
        assert!(release.url.starts_with(&folder), "{}", release.url);
        // Published plugins without `min_interpreter_version` must run on it.
        assert!(release.version >= DEFAULT_MIN_VERSION);
        assert_eq!(release.sha256.len(), 64);
        assert!(release
            .sha256
            .bytes()
            .all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f')));
        let extension = if release.platform.starts_with("win-") {
            ".zip"
        } else {
            ".tar.xz"
        };
        assert!(release
            .url
            .ends_with(&format!("{}{extension}", release.platform)));
    }
    let unique: std::collections::HashSet<_> =
        releases.iter().map(|release| &release.sha256).collect();
    assert_eq!(unique.len(), platforms.len());
    assert!(NodeRelease::for_platform("linux-ppc64le").is_none());
}

/// Downloads the real release. Run it after changing `release.rs`:
/// `cargo test --lib node_runtime -- --ignored`
#[tokio::test]
#[ignore = "downloads Node.js from nodejs.org"]
async fn the_pinned_release_downloads_and_runs() {
    let temp = tempfile::tempdir().unwrap();
    let runtimes = runtimes(temp.path(), Vec::new());
    let node = runtimes
        .ensure(&needs("22.0.0"), &InstallCancellation::new(), &|_| {})
        .await
        .unwrap();
    let probed = system::probe(&node.path).await.unwrap();
    assert_eq!(Some(&probed.version), runtimes.release_version());
    assert_eq!(probed.arch, host_arch());
}

/// Checks the pinned checksums of every platform against nodejs.org.
#[tokio::test]
#[ignore = "reads checksums from nodejs.org"]
async fn the_pinned_checksums_are_the_published_ones() {
    let release = NodeRelease::for_platform("linux-x64").unwrap();
    let url = format!(
        "https://nodejs.org/dist/v{}/SHASUMS256.txt",
        release.version
    );
    let published = reqwest::get(url).await.unwrap().text().await.unwrap();
    for platform in [
        "linux-x64",
        "linux-arm64",
        "darwin-x64",
        "darwin-arm64",
        "win-x64",
        "win-arm64",
    ] {
        let release = NodeRelease::for_platform(platform).unwrap();
        let file = release.url.rsplit('/').next().unwrap();
        assert!(
            published.contains(&format!("{}  {file}", release.sha256)),
            "{file}"
        );
    }
}
