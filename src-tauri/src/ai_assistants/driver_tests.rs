use super::http_tests::fixture;
use super::*;
use crate::plugins::driver::{test_driver, with_test_driver_id};
use crate::plugins::extension_policy::secret_key;
use crate::runtime::{
    events::NoopRuntimeEvents, paths::FixedRuntimePaths, secrets::RuntimeSecrets, RuntimeContext,
};
use axum::http::StatusCode;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct MemorySecrets(Mutex<HashMap<String, String>>);
impl RuntimeSecrets for MemorySecrets {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        Ok(self.0.lock().unwrap().get(account).cloned())
    }
    fn set(&self, account: &str, value: &str) -> Result<(), String> {
        self.0.lock().unwrap().insert(account.into(), value.into());
        Ok(())
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        self.0.lock().unwrap().remove(account);
        Ok(())
    }
}

fn driver_manifest(id: &str) -> Value {
    let mut contract = tests::package("custom-openai")["ai_assistant"].clone();
    contract["optional_api_key"] = json!(false);
    contract["generate"]["requests"][0]["url"] = json!("{{settings.base_url}}");
    contract["models"]["sources"][0]["request"]["url"] = json!("{{settings.base_url}}");
    contract["connection"] =
        json!({"api_key": "GATEWAY_TOKEN", "settings": {"base_url": "GATEWAY_URL"}});
    json!({
        "id": id, "name": "Cloud Database", "version": "1.2.3", "kind": "cloud",
        "description": "A driver with an AI gateway", "executable": "driver.js",
        "interpreter": "node", "ui_extensions": [], "default_port": 5432,
        "ai_assistant": contract
    })
}

/// A runtime with the driver on disk and two of its connections.
fn installed(id: &str, manifest: &Value) -> (tempfile::TempDir, RuntimeContext) {
    let temp = tempfile::tempdir().unwrap();
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            temp.path().into(),
            temp.path().into(),
        )),
        Arc::new(NoopRuntimeEvents),
        Arc::new(MemorySecrets::default()),
    );
    let directory = runtime.paths.plugins_dir().join("drivers").join(id);
    std::fs::create_dir_all(&directory).unwrap();
    std::fs::write(directory.join(".tabularium"), manifest.to_string()).unwrap();
    let saved: Vec<crate::models::SavedConnection> = serde_json::from_value(json!([
        {"id":"ready","name":"Ready","params":{"driver":id,"database":"db"}},
        {"id":"bare","name":"Bare","params":{"driver":id,"database":"db"}},
        {"id":"foreign","name":"Foreign","params":{"driver":"other","database":"db"}}
    ]))
    .unwrap();
    crate::persistence::save_connections(&runtime.paths.connections_file(), &saved).unwrap();
    (temp, runtime)
}

fn choose(runtime: &RuntimeContext, id: &str, connection: &str, active: Option<Vec<String>>) {
    let plugins =
        serde_json::from_value(json!({ id: {"settings": {"ai_connection_id": connection}} }))
            .unwrap();
    crate::application::persistence::save_config(
        runtime,
        crate::config::AppConfig {
            plugins: Some(plugins),
            active_external_drivers: active,
            ..Default::default()
        },
    )
    .unwrap();
}

#[test]
fn driver_contracts_need_connection_credentials_and_keep_the_package_rules() {
    let manifest = driver_manifest("cloud-db");
    let assistant = driver::parse(&manifest).unwrap().unwrap();
    assert_eq!(assistant.id, "cloud-db");
    assert_eq!(assistant.name, "Cloud Database");
    assert!(assistant.settings.is_empty());
    assert_eq!(
        assistant.ai_assistant.connection.unwrap().api_key,
        "GATEWAY_TOKEN"
    );

    let mut plain = manifest.clone();
    plain.as_object_mut().unwrap().remove("ai_assistant");
    assert!(driver::parse(&plain).unwrap().is_none());

    for (pointer, value) in [
        ("/ai_assistant/connection", Value::Null),
        ("/ai_assistant/connection", json!({"token": "X"})),
        ("/ai_assistant/authentication", json!("none")),
        ("/ai_assistant/api_version", json!(2)),
        ("/id", json!("chatgpt")),
        ("/ai_assistant", json!("anything")),
    ] {
        let mut invalid = manifest.clone();
        *invalid.pointer_mut(pointer).unwrap() = value;
        assert!(driver::parse(&invalid).is_err(), "{pointer}");
    }
    for method in [json!("execute_query"), json!("nonamespace"), json!(1)] {
        let mut invalid = manifest.clone();
        invalid["ai_assistant"]["response_method"] = method;
        assert!(driver::parse(&invalid).is_err());
    }
}

#[test]
fn standalone_packages_cannot_use_driver_only_fields() {
    for (name, value) in [
        ("connection", json!({"api_key": "TOKEN"})),
        ("response_method", json!("cloud_ai_response")),
    ] {
        let mut package = tests::package("gemini");
        package["ai_assistant"][name] = value;
        assert!(
            parse_manifest(package.to_string().as_bytes()).is_err(),
            "{name}"
        );
    }
}

#[tokio::test]
async fn driver_assistants_follow_the_plugin_and_never_shadow_a_provider() {
    let id = "cloud-listing";
    let (_temp, runtime) = installed(id, &driver_manifest(id));
    let listed = |runtime: &RuntimeContext| {
        list_available(runtime)
            .into_iter()
            .filter(|provider| !provider.builtin)
            .map(|provider| provider.id)
            .collect::<Vec<_>>()
    };
    assert_eq!(listed(&runtime), [id]);
    // It is not a package, so removing AI packages can never delete the driver.
    assert!(read_manifest(&runtime.paths.plugins_dir(), id).is_err());
    assert!(uninstall(&runtime, id).is_err());

    choose(&runtime, id, "ready", Some(vec!["another".into()]));
    assert!(listed(&runtime).is_empty());
    assert!(find_available(&runtime, id).is_err());
    choose(&runtime, id, "ready", Some(vec![id.into()]));
    assert_eq!(listed(&runtime), [id]);

    // Removing the driver removes its assistant with it.
    crate::application::plugins::uninstall_plugin(&runtime, id.into())
        .await
        .unwrap();
    assert!(listed(&runtime).is_empty());
    assert!(find_available(&runtime, id).is_err());

    let (_temp, runtime) = installed("openai", &driver_manifest("openai"));
    assert!(listed(&runtime).is_empty());
    assert!(find_available(&runtime, "openai").unwrap().builtin);
}

#[tokio::test]
async fn driver_assistants_use_the_chosen_connection_and_let_the_plugin_read_the_reply() {
    let id = "cloud-replies";
    let mut manifest = driver_manifest(id);
    manifest["ai_assistant"]["response_method"] = json!("cloud_ai_response");
    let (_temp, runtime) = installed(id, &manifest);
    let cache = crate::credential_cache::CredentialCache::default();
    let reply = json!({"choices":[{"message":{"content":[{"type":"text","text":"SELECT 1;"}]}}]});
    let (addr, state, task) = fixture(vec![
        (StatusCode::OK, json!({"data":[{"id":"fast"}]})),
        (StatusCode::OK, reply.clone()),
        (StatusCode::OK, reply.clone()),
    ])
    .await;
    let request = json!({"model":"fast","prompt":"p","system_prompt":"s"});
    let generate = || call(&runtime, &cache, id, "generate", request.clone());

    assert!(generate().await.unwrap_err().contains("Choose a"));
    assert_eq!(connection_ready(&runtime, id), Some(false));
    for (connection, expected) in [
        ("missing", "no longer exists"),
        ("foreign", "does not own"),
        ("bare", "has no GATEWAY_TOKEN"),
    ] {
        choose(&runtime, id, connection, None);
        let error = generate().await.unwrap_err();
        assert!(error.contains(expected), "{error}");
        assert_eq!(connection_ready(&runtime, id), Some(false));
    }

    runtime
        .secrets
        .set(
            &secret_key(id, "ready"),
            &json!({"GATEWAY_TOKEN":"private","GATEWAY_URL":format!("http://{addr}/v1")})
                .to_string(),
        )
        .unwrap();
    choose(&runtime, id, "ready", None);
    assert_eq!(connection_ready(&runtime, id), Some(true));
    assert_eq!(connection_ready(&runtime, "openai"), None);
    let models = call(&runtime, &cache, id, "list_models", Value::Null)
        .await
        .unwrap();
    assert!(models.as_array().unwrap().contains(&json!("fast")));

    // The reply needs the plugin: without it there is no silent fallback.
    assert!(generate().await.unwrap_err().contains("disabled"));
    crate::drivers::registry::register_driver(with_test_driver_id(
        test_driver(move |request| {
            assert_eq!(request.method, "extension");
            assert_eq!(
                request.params,
                json!({
                    "method": "cloud_ai_response",
                    "args": {"model": "fast", "response": reply},
                    "secrets": {},
                    "context": {"plugin_id": "cloud-replies", "scope": "ai-response"}
                })
            );
            json!("```sql\nSELECT 'from the plugin';\n```")
        }),
        id,
    ))
    .await;
    assert_eq!(generate().await.unwrap(), "SELECT 'from the plugin';");
    crate::drivers::registry::unregister_driver(id).await;

    let captured = state.captured.lock().unwrap();
    assert!(captured
        .iter()
        .all(|(_, headers, _)| headers["authorization"] == "Bearer private"));
    assert_eq!(captured[1].0, "/v1/chat/completions");
    task.abort();
}
