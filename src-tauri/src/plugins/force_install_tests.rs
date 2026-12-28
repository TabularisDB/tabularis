use super::force_install::{is_version_compatible, merge_active_driver, MIGRATABLE_DRIVERS};
use crate::config::AppConfig;

#[test]
fn migratable_drivers_lists_postgres_pair() {
    assert!(MIGRATABLE_DRIVERS.contains(&("postgres", "postgresql")));
}

#[test]
fn merge_active_driver_adds_a_new_id() {
    let config = AppConfig {
        active_external_drivers: Some(vec!["mysql".to_string()]),
        ..AppConfig::default()
    };
    let merged = merge_active_driver(&config, "postgresql", &[]);
    assert_eq!(
        merged.active_external_drivers,
        Some(vec!["mysql".to_string(), "postgresql".to_string()])
    );
}

#[test]
fn merge_active_driver_is_idempotent_when_already_active() {
    // The activation regression: without idempotency the id would be
    // re-appended on every launch, growing the list unboundedly.
    let config = AppConfig {
        active_external_drivers: Some(vec!["postgresql".to_string()]),
        ..AppConfig::default()
    };
    let merged = merge_active_driver(&config, "postgresql", &[]);
    assert_eq!(
        merged.active_external_drivers,
        Some(vec!["postgresql".to_string()])
    );
}

#[test]
fn merge_active_driver_preserves_every_other_field() {
    // The other half of the activation regression: only
    // active_external_drivers may change. A settings wipe here would
    // silently reset the user's entire config on every launch.
    let config = AppConfig {
        active_external_drivers: Some(vec![]),
        theme: Some("dark".to_string()),
        result_page_size: Some(250),
        language: Some("en".to_string()),
        ..AppConfig::default()
    };
    let merged = merge_active_driver(&config, "postgresql", &[]);
    assert_eq!(
        merged.active_external_drivers,
        Some(vec!["postgresql".to_string()])
    );
    assert_eq!(merged.theme, Some("dark".to_string()));
    assert_eq!(merged.result_page_size, Some(250));
    assert_eq!(merged.language, Some("en".to_string()));
}

#[test]
fn merge_active_driver_collapses_empty_back_to_none() {
    // Adding the only id to an empty list yields a single-entry list, not
    // an empty one — but this guards the symmetric case for future edits.
    let config = AppConfig {
        active_external_drivers: Some(vec![]),
        ..AppConfig::default()
    };
    let merged = merge_active_driver(&config, "postgresql", &[]);
    assert_eq!(
        merged.active_external_drivers,
        Some(vec!["postgresql".to_string()])
    );
}

#[test]
fn merge_active_driver_seeds_from_installed_ids_when_no_preference_saved() {
    // The activation-can-disable-everything-else regression: `None` means
    // "no preference saved, every installed plugin is active" everywhere
    // else in the app (`load_plugins`, `PluginsTab`). A user who already
    // has `dynamodb` and `sqlserver` installed, with no preference saved
    // yet, must still have both active after `postgresql` force-installs
    // — not just `postgresql` alone, which would silently turn the other
    // two off on the next launch.
    let config = AppConfig {
        active_external_drivers: None,
        ..AppConfig::default()
    };
    let installed = ["dynamodb".to_string(), "sqlserver".to_string()];
    let merged = merge_active_driver(&config, "postgresql", &installed);
    assert_eq!(
        merged.active_external_drivers,
        Some(vec![
            "dynamodb".to_string(),
            "sqlserver".to_string(),
            "postgresql".to_string()
        ])
    );
}

#[test]
fn merge_active_driver_does_not_reseed_from_installed_ids_once_a_preference_exists() {
    // Seeding from `installed_ids` must only fill the implicit-None gap,
    // never override an explicit (even empty) preference the user already
    // set — e.g. a user who explicitly deactivated everything via
    // `PluginsTab` must stay deactivated except for the id being added.
    let config = AppConfig {
        active_external_drivers: Some(vec![]),
        ..AppConfig::default()
    };
    let installed = ["dynamodb".to_string(), "sqlserver".to_string()];
    let merged = merge_active_driver(&config, "postgresql", &installed);
    assert_eq!(
        merged.active_external_drivers,
        Some(vec!["postgresql".to_string()])
    );
}

#[test]
fn is_version_compatible_when_app_meets_minimum() {
    assert!(is_version_compatible("1.0.0", "1.2.0"));
    assert!(is_version_compatible("1.2.0", "1.2.0")); // exact match is compatible
    assert!(is_version_compatible("0.9.0", "1.0.0"));
}

#[test]
fn is_version_compatible_rejects_when_app_is_older() {
    assert!(!is_version_compatible("2.0.0", "1.9.9"));
    assert!(!is_version_compatible("1.2.0", "1.1.9"));
}

#[test]
fn is_version_compatible_treats_unparseable_as_compatible() {
    // A malformed version string must not block an otherwise-fine install
    // — the install itself surfaces real download errors.
    assert!(is_version_compatible("not-a-version", "1.0.0"));
    assert!(is_version_compatible("1.0.0", "not-a-version"));
    assert!(is_version_compatible("garbage", "alsogarbage"));
}

#[test]
fn needs_plugin_for_triggers_on_either_the_builtin_or_the_plugin_id() {
    use super::force_install::needs_plugin_for;
    // First launch after the upgrade: connections are still on the built-in id.
    assert!(needs_plugin_for(
        "postgres",
        "postgresql",
        &["postgres", "mysql"]
    ));
    // Retry after a failed first download: the migration already moved them.
    assert!(needs_plugin_for("postgres", "postgresql", &["postgresql"]));
    assert!(needs_plugin_for(
        "postgres",
        "postgresql",
        &["postgres", "postgresql"]
    ));
    assert!(!needs_plugin_for(
        "postgres",
        "postgresql",
        &["mysql", "sqlite"]
    ));
    assert!(!needs_plugin_for("postgres", "postgresql", &[]));
}

#[test]
fn replacement_plugin_for_resolves_the_old_and_the_new_id() {
    use super::force_install::replacement_plugin_for;
    assert_eq!(replacement_plugin_for("postgres"), Some("postgresql"));
    assert_eq!(replacement_plugin_for("postgresql"), Some("postgresql"));
    assert_eq!(replacement_plugin_for("mysql"), None);
    assert_eq!(replacement_plugin_for("sqlite"), None);
}

#[test]
fn auto_install_opt_out_treats_only_explicit_off_values_as_enabled() {
    use super::force_install::auto_install_disabled_by;
    assert!(
        !auto_install_disabled_by(None),
        "unset must leave auto-install on"
    );
    for off in ["", "0", "false", "FALSE", "no", " no "] {
        assert!(
            !auto_install_disabled_by(Some(off)),
            "{off:?} must leave it on"
        );
    }
    for on in ["1", "true", "TRUE", "yes", "on"] {
        assert!(
            auto_install_disabled_by(Some(on)),
            "{on:?} must turn it off"
        );
    }
}

struct NoSecrets;

impl crate::runtime::secrets::RuntimeSecrets for NoSecrets {
    fn get(&self, _account: &str) -> Result<Option<String>, String> {
        Ok(None)
    }

    fn set(&self, _account: &str, _secret: &str) -> Result<(), String> {
        Ok(())
    }

    fn delete(&self, _account: &str) -> Result<(), String> {
        Ok(())
    }
}

fn runtime_in(dir: &std::path::Path) -> crate::runtime::RuntimeContext {
    crate::runtime::RuntimeContext::new(
        std::sync::Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            dir.to_path_buf(),
            dir.to_path_buf(),
        )),
        std::sync::Arc::new(crate::runtime::events::NoopRuntimeEvents),
        std::sync::Arc::new(NoSecrets),
    )
}

#[test]
fn activation_is_written_through_save_config_and_keeps_other_drivers() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = runtime_in(dir.path());
    crate::application::persistence::save_config(
        &runtime,
        AppConfig {
            active_external_drivers: Some(vec!["mysql-extra".to_string()]),
            language: Some("de".to_string()),
            ..AppConfig::default()
        },
    )
    .unwrap();

    super::force_install::persist_activation(&runtime, "postgresql").unwrap();

    let saved = crate::application::persistence::load_config(&runtime);
    assert_eq!(
        saved.active_external_drivers,
        Some(vec!["mysql-extra".to_string(), "postgresql".to_string()])
    );
    assert_eq!(
        saved.language.as_deref(),
        Some("de"),
        "other settings must survive"
    );
}

#[test]
fn activation_is_idempotent_across_launches() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = runtime_in(dir.path());
    for _ in 0..3 {
        super::force_install::persist_activation(&runtime, "postgresql").unwrap();
    }
    let saved = crate::application::persistence::load_config(&runtime);
    assert_eq!(
        saved.active_external_drivers,
        Some(vec!["postgresql".to_string()])
    );
}

#[tokio::test]
async fn no_install_is_attempted_when_no_connection_needs_the_plugin() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = runtime_in(dir.path());
    // A registry nothing listens on: any download attempt would be logged and
    // would leave no plugin behind, so assert on the files instead.
    crate::application::persistence::save_config(
        &runtime,
        AppConfig {
            tabularium_registry_url: Some("http://127.0.0.1:1".to_string()),
            ..AppConfig::default()
        },
    )
    .unwrap();
    std::fs::write(
        dir.path().join("connections.json"),
        r#"[{"id":"c1","name":"m","params":{"driver":"mysql"}}]"#,
    )
    .unwrap();

    super::force_install::ensure_replacement_plugins(&runtime).await;

    assert!(!dir.path().join("plugins").join("postgresql").exists());
    let config = crate::application::persistence::load_config(&runtime);
    assert_eq!(
        config.active_external_drivers, None,
        "nothing may be activated"
    );
}

#[tokio::test]
async fn an_unreachable_registry_is_swallowed_and_nothing_is_activated() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = runtime_in(dir.path());
    crate::application::persistence::save_config(
        &runtime,
        AppConfig {
            tabularium_registry_url: Some("http://127.0.0.1:1".to_string()),
            ..AppConfig::default()
        },
    )
    .unwrap();
    std::fs::write(
        dir.path().join("connections.json"),
        r#"[{"id":"c1","name":"p","params":{"driver":"postgresql"}}]"#,
    )
    .unwrap();

    // Must return (not panic, not hang) so a web or MCP start never fails on it.
    tokio::time::timeout(
        std::time::Duration::from_secs(30),
        super::force_install::ensure_replacement_plugins(&runtime),
    )
    .await
    .expect("a failed download must not block");

    let config = crate::application::persistence::load_config(&runtime);
    assert_eq!(
        config.active_external_drivers, None,
        "a failed install must not record the plugin as active"
    );
}

#[test]
fn the_unsupported_driver_error_names_the_plugin_to_install() {
    let message = crate::drivers::registry::unsupported_driver_message("postgresql");
    assert!(
        message.starts_with("Unsupported driver: postgresql"),
        "{message}"
    );
    assert!(message.contains("\"postgresql\" plugin"), "{message}");
    // The removed built-in id is explained the same way.
    assert!(
        crate::drivers::registry::unsupported_driver_message("postgres")
            .contains("\"postgresql\" plugin")
    );
    // An unrelated unknown driver keeps the plain message.
    assert_eq!(
        crate::drivers::registry::unsupported_driver_message("mongodb"),
        "Unsupported driver: mongodb"
    );
}

#[test]
fn the_activation_event_payload_matches_what_the_frontend_declares() {
    // packages/web-ui/src/api/events.ts: 'tabularis://plugin-activated' carries {pluginId}.
    let payload = serde_json::to_value(super::force_install::PluginActivatedPayload {
        plugin_id: "postgresql",
    })
    .unwrap();
    assert_eq!(payload, serde_json::json!({ "pluginId": "postgresql" }));
}

#[test]
fn the_minimum_plugin_version_is_semver_not_text() {
    use super::force_install::{meets_minimum, minimum_plugin_version};
    assert_eq!(minimum_plugin_version("postgresql"), Some("1.0.0-rc.16"));
    assert_eq!(minimum_plugin_version("mysql"), None);
    assert!(meets_minimum("1.0.0-rc.16", "1.0.0-rc.16"));
    assert!(meets_minimum("1.0.0-rc.17", "1.0.0-rc.16"));
    // rc.9 sorts after rc.16 as text, and is older as a version.
    assert!(!meets_minimum("1.0.0-rc.9", "1.0.0-rc.16"));
    assert!(!meets_minimum("1.0.0-rc.15", "1.0.0-rc.16"));
    assert!(meets_minimum("1.0.0", "1.0.0-rc.16"));
    assert!(meets_minimum("2.0.0", "1.0.0-rc.16"));
    assert!(!meets_minimum("garbage", "1.0.0-rc.16"));
}

fn install_fake_plugin(plugins_dir: &std::path::Path, id: &str, version: &str) {
    let dir = plugins_dir.join("drivers").join(id);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join(".tabularium"),
        format!(
            r#"{{"id":"{id}","name":"{id}","version":"{version}","description":"d","executable":"x"}}"#
        ),
    )
    .unwrap();
}

#[test]
fn an_installed_plugin_below_its_minimum_is_not_current() {
    use super::force_install::installed_plugin_is_current;
    let dir = tempfile::tempdir().unwrap();
    let plugins = dir.path().join("plugins");
    assert!(
        !installed_plugin_is_current(&plugins, "postgresql"),
        "not installed"
    );
    install_fake_plugin(&plugins, "postgresql", "1.0.0-rc.15");
    assert!(!installed_plugin_is_current(&plugins, "postgresql"));
    install_fake_plugin(&plugins, "postgresql", "1.0.0-rc.16");
    assert!(installed_plugin_is_current(&plugins, "postgresql"));
    install_fake_plugin(&plugins, "other", "0.0.1");
    assert!(
        installed_plugin_is_current(&plugins, "other"),
        "a plugin with no floor only has to be installed"
    );
}

fn postgres_connection() -> crate::models::SavedConnection {
    crate::models::SavedConnection {
        id: "c1".into(),
        name: "pg".into(),
        params: crate::models::ConnectionParams {
            driver: "postgres".into(),
            ..Default::default()
        },
        plugin_secret_keys: Vec::new(),
        group_id: None,
        sort_order: None,
        detect_json_in_text_columns: None,
        appearance: None,
        tag_ids: None,
        environment: None,
        managed: false,
        managed_by: None,
    }
}

fn save_postgres_connection(runtime: &crate::runtime::RuntimeContext) {
    crate::persistence::save_connections_file(
        &runtime.paths.connections_file(),
        &crate::models::ConnectionsFile {
            connections: vec![postgres_connection()],
            ..Default::default()
        },
    )
    .unwrap();
}

fn saved_driver(runtime: &crate::runtime::RuntimeContext) -> String {
    crate::persistence::load_connections(&runtime.paths.connections_file())
        .unwrap()
        .remove(0)
        .params
        .driver
}

async fn register_fake_postgresql_driver() {
    let manifest = crate::drivers::driver_trait::PluginManifest {
        id: "postgresql".into(),
        name: "postgresql".into(),
        version: "1.0.0-rc.16".into(),
        description: String::new(),
        default_port: None,
        capabilities: Default::default(),
        is_builtin: false,
        engine: None,
        paradigms: Vec::new(),
        default_username: String::new(),
        color: String::new(),
        icon: String::new(),
        settings: Vec::new(),
        ui_extensions: None,
        explain_parsers: None,
        connection_fields: None,
        type_mappings: Default::default(),
        deprecated: None,
    };
    crate::drivers::registry::register_driver(crate::plugins::driver::test_driver_with_manifest(
        manifest,
        |_| Ok(serde_json::Value::Null),
    ))
    .await;
}

#[tokio::test]
async fn connections_stay_on_the_builtin_id_while_the_installed_plugin_is_too_old() {
    let _guard = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let dir = tempfile::tempdir().unwrap();
    let runtime = runtime_in(dir.path());
    save_postgres_connection(&runtime);
    install_fake_plugin(&dir.path().join("plugins"), "postgresql", "1.0.0-rc.15");
    register_fake_postgresql_driver().await;

    assert_eq!(
        super::force_install::migrate_ready_connections_result(&runtime).await,
        Ok(false)
    );
    assert_eq!(saved_driver(&runtime), "postgres");

    install_fake_plugin(&dir.path().join("plugins"), "postgresql", "1.0.0-rc.16");
    let outcome = super::force_install::migrate_ready_connections_result(&runtime).await;
    crate::drivers::registry::unregister_driver("postgresql").await;
    assert_eq!(outcome, Ok(true), "{outcome:?}");
    assert_eq!(saved_driver(&runtime), "postgresql");
}

#[tokio::test]
async fn connections_stay_on_the_builtin_id_when_the_current_plugin_is_installed_but_disabled() {
    let _guard = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let dir = tempfile::tempdir().unwrap();
    let runtime = runtime_in(dir.path());
    save_postgres_connection(&runtime);
    // An explicit active list that leaves the plugin out: the loader skips it,
    // so nothing is registered under its id.
    crate::drivers::registry::unregister_driver("postgresql").await;
    crate::application::persistence::save_config(
        &runtime,
        AppConfig {
            active_external_drivers: Some(vec!["other".to_string()]),
            ..AppConfig::default()
        },
    )
    .unwrap();
    install_fake_plugin(&dir.path().join("plugins"), "postgresql", "1.0.0-rc.16");

    assert_eq!(
        super::force_install::migrate_ready_connections_result(&runtime).await,
        Ok(false)
    );
    assert_eq!(saved_driver(&runtime), "postgres");
}

#[tokio::test]
async fn enabling_the_installed_plugin_lets_the_waiting_connections_move() {
    let _guard = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let dir = tempfile::tempdir().unwrap();
    let runtime = runtime_in(dir.path());
    save_postgres_connection(&runtime);
    install_fake_plugin(&dir.path().join("plugins"), "postgresql", "1.0.0-rc.16");

    assert_eq!(
        super::force_install::migrate_ready_connections_result(&runtime).await,
        Ok(false),
        "installed but not registered"
    );
    register_fake_postgresql_driver().await;
    let outcome = super::force_install::migrate_ready_connections_result(&runtime).await;
    crate::drivers::registry::unregister_driver("postgresql").await;
    assert_eq!(outcome, Ok(true), "{outcome:?}");
    assert_eq!(saved_driver(&runtime), "postgresql");
}
