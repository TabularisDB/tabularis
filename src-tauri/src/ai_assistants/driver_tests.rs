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

    let mut unnamed = manifest.clone();
    unnamed.as_object_mut().unwrap().remove("id");
    unnamed["name"] = json!("older-driver");
    assert_eq!(driver::parse(&unnamed).unwrap().unwrap().id, "older-driver");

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
async fn each_connection_has_its_own_model_list_and_uninstalling_clears_them_all() {
    let id = "cloud-catalogs";
    let mut manifest = driver_manifest(id);
    manifest["ai_assistant"]["models"]["cache_seconds"] = json!(86400);
    let (_temp, runtime) = installed(id, &manifest);
    let assistant = driver::parse(&manifest).unwrap().unwrap();
    let credentials = crate::credential_cache::CredentialCache::default();
    let (addr, state, task) = fixture(vec![
        (StatusCode::OK, json!({"data":[{"id":"first"}]})),
        (StatusCode::OK, json!({"data":[{"id":"second"}]})),
    ])
    .await;
    for connection in ["ready", "bare"] {
        let secrets = json!({"GATEWAY_TOKEN":"private","GATEWAY_URL":format!("http://{addr}/v1")});
        runtime
            .secrets
            .set(&secret_key(id, connection), &secrets.to_string())
            .unwrap();
    }
    // Going back to a connection reuses its list, without a third request.
    for (connection, model) in [("ready", "first"), ("bare", "second"), ("ready", "first")] {
        choose(&runtime, id, connection, None);
        let models =
            crate::ai::get_provider_models(&runtime, &credentials, &assistant, false).await;
        assert!(
            models.contains(&model.to_string()),
            "{connection}: {models:?}"
        );
        assert!(!models.contains(&if model == "first" { "second" } else { "first" }.to_string()));
    }
    assert_eq!(state.captured.lock().unwrap().len(), 2);
    task.abort();
    // A connection without a working gateway never shows the list of another.
    choose(&runtime, id, "missing", None);
    let models = crate::ai::get_provider_models(&runtime, &credentials, &assistant, false).await;
    assert!(!models.contains(&"first".to_string()));

    crate::application::plugins::uninstall_plugin(&runtime, id.into())
        .await
        .unwrap();
    let path = runtime.paths.config_dir().join("ai_models_cache.json");
    assert!(!std::fs::read_to_string(path).unwrap().contains(id));
}

#[tokio::test]
async fn a_list_that_arrives_after_a_change_is_not_cached() {
    for removed in [false, true] {
        let id = "cloud-late-list";
        let mut manifest = driver_manifest(id);
        manifest["ai_assistant"]["models"]["cache_seconds"] = json!(86400);
        let (_temp, runtime) = installed(id, &manifest);
        let assistant = driver::parse(&manifest).unwrap().unwrap();
        let credentials = crate::credential_cache::CredentialCache::default();
        // The gateway answers only after the connection or the driver is gone.
        let changing = runtime.clone();
        let router = axum::Router::new().fallback(axum::routing::any(move || async move {
            if removed {
                let directory = changing.paths.plugins_dir().join("drivers").join(id);
                std::fs::remove_dir_all(directory).unwrap();
            } else {
                choose(&changing, id, "bare", None);
            }
            axum::Json(json!({"data":[{"id":"late"}]}))
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let secrets = json!({"GATEWAY_TOKEN":"private","GATEWAY_URL":format!("http://{addr}/v1")});
        runtime
            .secrets
            .set(&secret_key(id, "ready"), &secrets.to_string())
            .unwrap();
        choose(&runtime, id, "ready", None);
        let models =
            crate::ai::get_provider_models(&runtime, &credentials, &assistant, false).await;
        assert!(models.contains(&"late".to_string()));
        assert!(!runtime
            .paths
            .config_dir()
            .join("ai_models_cache.json")
            .exists());
        server.abort();
    }
}

#[tokio::test]
async fn connection_credentials_only_travel_over_https_or_to_this_computer() {
    for (url, allowed) in [
        ("http://127.0.0.1:8080/v1", true),
        ("http://[::1]:8080/v1", true),
        ("http://localhost/v1", true),
        ("http://gateway.example/v1", false),
        ("http://localhost.example/v1", false),
        ("http://10.0.0.5/v1", false),
    ] {
        let url = url::Url::parse(url).unwrap();
        assert_eq!(recipe::is_local(&url), allowed, "{url}");
    }

    let id = "cloud-plain-http";
    let (_temp, runtime) = installed(id, &driver_manifest(id));
    let secrets = json!({"GATEWAY_TOKEN":"private","GATEWAY_URL":"http://gateway.example/v1"});
    runtime
        .secrets
        .set(&secret_key(id, "ready"), &secrets.to_string())
        .unwrap();
    choose(&runtime, id, "ready", None);
    let cache = crate::credential_cache::CredentialCache::default();
    for method in ["generate", "list_models"] {
        let request = json!({"model":"fast","prompt":"p","system_prompt":"s"});
        let error = call(&runtime, &cache, id, method, request)
            .await
            .unwrap_err();
        assert!(error.contains("must use HTTPS"), "{method}: {error}");
        assert!(!error.contains("private"));
    }
}

#[tokio::test]
async fn stalled_gateways_do_not_hold_back_the_other_model_lists() {
    let id = "cloud-stalled";
    let (_temp, runtime) = installed(id, &driver_manifest(id));
    // Accepts connections and never answers.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let secrets = json!({"GATEWAY_TOKEN":"private","GATEWAY_URL":format!("http://{addr}/v1")});
    runtime
        .secrets
        .set(&secret_key(id, "ready"), &secrets.to_string())
        .unwrap();
    choose(&runtime, id, "ready", None);
    let healthy = super::http_tests::cache_provider(&runtime, "healthy", addr);
    let stalled = super::http_tests::cache_provider(&runtime, "also-stalled", addr);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    std::fs::write(
        runtime.paths.config_dir().join("ai_models_cache.json"),
        json!({"last_updated":now,"models":{"healthy":["cached"]},"fetched_at":{"healthy":now}})
            .to_string(),
    )
    .unwrap();
    let providers = vec![find_available(&runtime, id).unwrap(), stalled, healthy];
    let credentials = crate::credential_cache::CredentialCache::default();
    let start = std::time::Instant::now();
    let lists = crate::ai::list_models(&runtime, &credentials, providers, false).await;
    // The limit is 3 seconds in tests: waiting in turn would take 6.
    assert!(start.elapsed() < std::time::Duration::from_millis(5500));
    assert_eq!(lists.len(), 3);
    assert_eq!(lists["healthy"], ["cached"]);
}

#[tokio::test]
async fn choosing_a_default_model_does_not_contact_other_gateways() {
    let id = "cloud-bystander";
    let (_temp, runtime) = installed(id, &driver_manifest(id));
    let (gateway, bystander, gateway_task) = fixture(vec![]).await;
    let secrets = json!({"GATEWAY_TOKEN":"private","GATEWAY_URL":format!("http://{gateway}/v1")});
    runtime
        .secrets
        .set(&secret_key(id, "ready"), &secrets.to_string())
        .unwrap();
    choose(&runtime, id, "ready", None);
    let listing = json!({"data":[{"id":"own-model"}]});
    let (addr, _, task) = fixture(vec![(StatusCode::OK, listing)]).await;
    let chosen = super::http_tests::cache_provider(&runtime, "chosen-provider", addr);
    let path = destination(&runtime.paths.plugins_dir(), &chosen.id)
        .unwrap()
        .join(".tabularium");
    let mut package: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    package["ai_assistant"]["require_explicit_model"] = json!(false);
    std::fs::write(&path, package.to_string()).unwrap();
    let credentials = crate::credential_cache::CredentialCache::default();
    let model = crate::ai::resolve_model(&runtime, &credentials, &chosen.id, "").await;
    assert_eq!(model.unwrap(), "own-model");
    assert!(bystander.captured.lock().unwrap().is_empty());
    gateway_task.abort();
    task.abort();
}

#[tokio::test]
async fn unencrypted_connection_credentials_never_reach_a_proxy() {
    let listing = || (StatusCode::OK, json!({"data":[{"id":"fast"}]}));
    let (gateway, direct, gateway_task) = fixture(vec![listing()]).await;
    let (proxy, proxied, proxy_task) = fixture(vec![listing()]).await;
    let client = reqwest::Client::builder()
        .proxy(reqwest::Proxy::all(format!("http://{proxy}")).unwrap())
        .build()
        .unwrap();
    let variables = json!({"settings":{"base_url":format!("http://{gateway}/v1")}});
    let mut assistant = driver::parse(&driver_manifest("cloud-proxied"))
        .unwrap()
        .unwrap();
    let list = |assistant: AssistantManifest| {
        let (client, variables) = (client.clone(), variables.clone());
        async move {
            http::execute(
                &client,
                &assistant,
                &variables,
                Some("private"),
                "list_models",
            )
            .await
            .unwrap()
        }
    };

    list(assistant.clone()).await;
    assert_eq!(direct.captured.lock().unwrap().len(), 1);
    assert_eq!(proxied.captured.lock().unwrap().len(), 0);

    // Other assistants keep following the proxy settings.
    assistant.ai_assistant.connection = None;
    list(assistant).await;
    assert_eq!(direct.captured.lock().unwrap().len(), 1);
    assert_eq!(proxied.captured.lock().unwrap().len(), 1);
    gateway_task.abort();
    proxy_task.abort();
}

#[tokio::test]
async fn a_reply_the_plugin_turns_down_is_not_requested_again() {
    let id = "cloud-one-request";
    let mut manifest = driver_manifest(id);
    manifest["ai_assistant"]["response_method"] = json!("cloud_ai_response");
    let request = manifest["ai_assistant"]["generate"]["requests"][0].clone();
    manifest["ai_assistant"]["generate"]["requests"] = json!([request.clone(), request]);
    let (_temp, runtime) = installed(id, &manifest);
    let reply = json!({"choices":[{"message":{"content":"SELECT 1;"}}]});
    let (addr, state, task) = fixture(vec![
        (StatusCode::BAD_GATEWAY, json!({})),
        (StatusCode::OK, reply.clone()),
        (StatusCode::OK, reply.clone()),
        (StatusCode::OK, reply),
    ])
    .await;
    let secrets = json!({"GATEWAY_TOKEN":"private","GATEWAY_URL":format!("http://{addr}/v1")});
    runtime
        .secrets
        .set(&secret_key(id, "ready"), &secrets.to_string())
        .unwrap();
    choose(&runtime, id, "ready", None);
    let cache = crate::credential_cache::CredentialCache::default();
    // A failed request still moves on to the next recipe; the plugin is not
    // running, so it cannot accept any reply.
    for requests in [2, 3] {
        let request = json!({"model":"fast","prompt":"p","system_prompt":"s"});
        let error = call(&runtime, &cache, id, "generate", request)
            .await
            .unwrap_err();
        assert!(error.contains("disabled"), "{error}");
        assert_eq!(state.captured.lock().unwrap().len(), requests);
    }
    task.abort();
}

#[tokio::test]
async fn an_unwritable_model_cache_does_not_fail_an_uninstall() {
    let id = "cloud-stuck-cache";
    let (_temp, runtime) = installed(id, &driver_manifest(id));
    // A cached entry to remove, but a directory that refuses the rewrite.
    let path = runtime.paths.config_dir().join("ai_models_cache.json");
    std::fs::create_dir_all(runtime.paths.config_dir()).unwrap();
    let entry = format!("{id}/ready");
    std::fs::write(
        &path,
        json!({"last_updated":1,"models":{&entry:["m"]},"fetched_at":{&entry:1}}).to_string(),
    )
    .unwrap();
    let mut permissions = std::fs::metadata(runtime.paths.config_dir())
        .unwrap()
        .permissions();
    let original = permissions.clone();
    permissions.set_readonly(true);
    std::fs::set_permissions(runtime.paths.config_dir(), permissions).unwrap();
    let removed = crate::application::plugins::uninstall_plugin(&runtime, id.into()).await;
    std::fs::set_permissions(runtime.paths.config_dir(), original).unwrap();
    removed.unwrap();
    assert!(find_available(&runtime, id).is_err());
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
