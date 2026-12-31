use super::*;
use serde_json::{json, Value};
use std::io::Write;

pub(super) fn package(id: &str) -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../plugins/ai-assistants/packages")
        .join(id)
        .join(".tabularium");
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

fn archive(manifest: &Value, extra: Option<&str>) -> Vec<u8> {
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default();
    writer.start_file(".tabularium", options).unwrap();
    writer.write_all(manifest.to_string().as_bytes()).unwrap();
    if let Some(path) = extra {
        writer.start_file(path, options).unwrap();
        writer.write_all(b"bad").unwrap();
    }
    writer.finish().unwrap().into_inner()
}

#[test]
fn validates_every_provider_as_data_and_rejects_executable_extensions() {
    for id in [
        "openai",
        "anthropic",
        "ollama",
        "openrouter",
        "requesty",
        "minimax",
        "custom-openai",
        "api-route",
        "gemini",
        "opper",
        "runcrate",
    ] {
        let input = package(id);
        assert!(parse_manifest(input.to_string().as_bytes()).is_ok(), "{id}");
        for key in [
            "executable",
            "interpreter",
            "ui_extensions",
            "explain_parsers",
        ] {
            let mut invalid = input.clone();
            invalid[key] = json!("anything");
            assert!(parse_manifest(invalid.to_string().as_bytes()).is_err());
        }
    }
    for (key, value) in [
        ("kind", json!("driver")),
        ("id", json!("../outside")),
        ("id", json!("chatgpt")),
    ] {
        let mut input = package("openai");
        input[key] = value;
        assert!(parse_manifest(input.to_string().as_bytes()).is_err());
    }
    let mut input = package("openai");
    input["ai_assistant"]["api_version"] = json!(2);
    assert!(parse_manifest(input.to_string().as_bytes()).is_err());
}

#[test]
fn failed_update_preserves_installed_provider_and_never_enters_driver_discovery() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("plugins");
    let dest = destination(&root, "gemini").unwrap();
    let guard = crate::plugins::install_cancellation::begin("archive-test-openai").unwrap();
    let good = archive(&package("gemini"), None);
    install::install_archive(&dest, "gemini", "1.0.1", &good, guard.cancellation()).unwrap();
    for bad in [
        archive(&package("anthropic"), None),
        archive(&package("gemini"), Some("../escape")),
        archive(&package("gemini"), Some("code.js")),
    ] {
        assert!(
            install::install_archive(&dest, "gemini", "1.0.1", &bad, guard.cancellation()).is_err()
        );
        assert_eq!(read_manifest(&root, "gemini").unwrap().version, "1.0.1");
    }
    assert_eq!(
        list_installed(&root)
            .iter()
            .filter(|provider| !provider.builtin)
            .count(),
        1
    );
    assert!(crate::plugins::installer::list_installed_from(&root).is_empty());
}

#[test]
fn json_templates_preserve_types_and_cannot_interpolate_credentials() {
    let variables = json!({"model":"x","prompt":"\"\n{{api_key}}","system_prompt":"s","settings":{"port":11434,"base_url":"http://localhost:11434/v1/"}});
    assert_eq!(
        recipe::render(
            &json!({"prompt":"{{prompt}}","port":"{{settings.port}}"}),
            &variables
        )
        .unwrap(),
        json!({"prompt":"\"\n{{api_key}}","port":11434})
    );
    assert!(recipe::render(&json!("{{api_key}}"), &variables).is_err());
    assert!(recipe::request_url("https://example.invalid/{{prompt}}", "", &variables).is_err());
    assert_eq!(
        recipe::request_url("{{settings.base_url}}", "/chat/completions", &variables)
            .unwrap()
            .as_str(),
        "http://localhost:11434/v1/chat/completions"
    );
}

#[test]
fn response_selectors_skip_anthropic_thinking_blocks() {
    let manifest = parse_manifest(package("anthropic").to_string().as_bytes()).unwrap();
    let response = &manifest.ai_assistant.generate.response;
    assert_eq!(recipe::response_text(&json!({"content":[{"type":"thinking","thinking":"private"},{"type":"text","text":"```sql\nSELECT 1;\n```"}]}),response).unwrap(),"```sql\nSELECT 1;\n```");
    assert!(recipe::response_text(
        &json!({"content":[{"type":"thinking","thinking":"private"}]}),
        response
    )
    .is_err());
}

#[test]
fn anthropic_replies_cut_off_by_the_output_limit_are_errors() {
    let manifest = parse_manifest(package("anthropic").to_string().as_bytes()).unwrap();
    let response = &manifest.ai_assistant.generate.response;
    for content in [
        json!([{"type":"thinking","thinking":""},{"type":"text","text":"DELETE FROM users"}]),
        json!([{"type":"thinking","thinking":""}]),
    ] {
        let error = recipe::response_text(
            &json!({"stop_reason":"max_tokens","content":content}),
            response,
        )
        .unwrap_err();
        assert!(error.contains("output limit"), "{error}");
    }
    assert_eq!(
        recipe::response_text(
            &json!({"stop_reason":"end_turn","content":[{"type":"text","text":"SELECT 1;"}]}),
            response,
        )
        .unwrap(),
        "SELECT 1;"
    );
}

#[test]
fn response_text_accepts_a_string_or_typed_content_blocks() {
    let manifest = parse_manifest(package("custom-openai").to_string().as_bytes()).unwrap();
    let response = &manifest.ai_assistant.generate.response;
    let text = |content: serde_json::Value| {
        recipe::response_text(
            &json!({"choices":[{"message":{"content":content}}]}),
            response,
        )
        .map(|reply| recipe::plain_text(&reply))
    };

    assert_eq!(text(json!("SELECT 1;")).unwrap(), "SELECT 1;");
    assert_eq!(
        text(json!([
            {"type":"reasoning","summary":[{"type":"summary_text","text":"private"}]},
            {"type":"text","text":"```sql\nSELECT 1,"},
            {"type":"text","text":" 2;\n```"}
        ]))
        .unwrap(),
        "SELECT 1, 2;"
    );
    // As with a string reply, only the first of several code blocks is used.
    for first in [
        json!(["```sql\nSELECT 1,2;\n```"]),
        json!(["```sql\nSELECT 1,", "2;\n```"]),
        json!(["```sql\nSELECT 1,2;\n``", "`"]),
    ] {
        let mut blocks = first.as_array().unwrap().clone();
        blocks.push(json!("```sql\nSELECT 3;\n```"));
        let blocks: Vec<_> = blocks
            .iter()
            .map(|part| json!({"type":"text","text":part}))
            .collect();
        assert_eq!(text(json!(blocks)).unwrap(), "SELECT 1,2;", "{first}");
    }
    assert_eq!(
        text(json!([
            {"type":"text","text":"SELECT '```"},
            {"type":"text","text":"```';"}
        ]))
        .unwrap(),
        "SELECT '``````';"
    );
    for content in [
        json!([]),
        json!([{"type":"reasoning","summary":[]}]),
        json!(null),
        json!({"text":"SELECT 1;"}),
    ] {
        assert!(text(content.clone()).is_err(), "{content}");
    }
}

#[test]
fn migration_only_installs_previously_configured_legacy_providers() {
    let config = crate::config::AppConfig {
        ai_provider: Some("ollama".into()),
        ai_custom_models: Some(std::collections::HashMap::from([
            ("anthropic".into(), vec!["custom".into()]),
            ("unknown".into(), vec![]),
        ])),
        ai_custom_openai_url: Some("https://example.invalid/v1".into()),
        ..Default::default()
    };
    assert_eq!(
        migration::candidates(&config, &["openrouter".into()]),
        ["anthropic", "custom-openai", "ollama", "openrouter"]
            .map(str::to_owned)
            .into_iter()
            .collect()
    );
    let config = crate::config::AppConfig {
        ai_provider: Some("chatgpt".into()),
        ..Default::default()
    };
    assert!(migration::candidates(&config, &[]).is_empty());
}

#[derive(Default)]
struct NoSecrets;
impl crate::runtime::secrets::RuntimeSecrets for NoSecrets {
    fn get(&self, _: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
    fn set(&self, _: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn delete(&self, _: &str) -> Result<(), String> {
        Ok(())
    }
}

#[tokio::test]
async fn completed_migration_preserves_settings_and_does_not_undo_uninstall() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = crate::runtime::RuntimeContext::new(
        std::sync::Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            temp.path().join("config"),
            temp.path().join("data"),
        )),
        std::sync::Arc::new(crate::runtime::events::NoopRuntimeEvents),
        std::sync::Arc::new(NoSecrets),
    );
    std::fs::create_dir_all(runtime.paths.config_dir()).unwrap();
    for id in ["ollama", "custom-openai"] {
        let dir = destination(&runtime.paths.plugins_dir(), id).unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(".tabularium"), package(id).to_string()).unwrap();
    }
    let config = json!({"aiProvider":"ollama","aiModel":"saved-model","aiOllamaPort":12345,"aiCustomOpenaiUrl":"http://localhost:12346/v1","aiCustomOpenaiModel":"saved-custom-model","language":"it"});
    std::fs::write(
        runtime.paths.config_dir().join("config.json"),
        config.to_string(),
    )
    .unwrap();
    let marker = runtime
        .paths
        .config_dir()
        .join("ai-assistant-migration-v1.json");
    std::fs::write(
        &marker,
        json!({"pending":["ollama","custom-openai"],"completed":[]}).to_string(),
    )
    .unwrap();
    let cache = crate::credential_cache::CredentialCache::default();
    migrate_legacy_providers(&runtime, &cache).await.unwrap();
    let saved = crate::application::persistence::load_config(&runtime);
    assert_eq!(saved.ai_provider.as_deref(), Some("ollama"));
    assert_eq!(saved.ai_model.as_deref(), Some("saved-model"));
    assert_eq!(saved.language.as_deref(), Some("it"));
    let settings = saved.plugins.unwrap();
    assert_eq!(settings["ollama"].settings["port"], 12345);
    assert_eq!(
        settings["custom-openai"].settings["model"],
        "saved-custom-model"
    );
    assert!(uninstall(&runtime, "ollama").is_err());
    migrate_legacy_providers(&runtime, &cache).await.unwrap();
    assert!(destination(&runtime.paths.plugins_dir(), "ollama")
        .unwrap()
        .exists());
    let state: Value = serde_json::from_slice(&std::fs::read(marker).unwrap()).unwrap();
    assert_eq!(state["pending"], json!([]));
}

#[test]
fn interrupted_update_recovers_the_previous_declarative_package() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("plugins");
    let original = destination(&root, "gemini").unwrap();
    std::fs::create_dir_all(&original).unwrap();
    std::fs::write(original.join(".tabularium"), package("gemini").to_string()).unwrap();
    let backup = root.join(KIND).join(".backup-gemini");
    std::fs::rename(&original, &backup).unwrap();
    recover_installations(&root);
    assert_eq!(read_manifest(&root, "gemini").unwrap().version, "1.0.1");
    assert!(!backup.exists());
}

#[tokio::test]
async fn offline_upgrade_keeps_its_pending_snapshot_and_retries_without_resetting_selection() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = crate::runtime::RuntimeContext::new(
        std::sync::Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            temp.path().join("config"),
            temp.path().join("data"),
        )),
        std::sync::Arc::new(crate::runtime::events::NoopRuntimeEvents),
        std::sync::Arc::new(NoSecrets),
    );
    std::fs::create_dir_all(runtime.paths.config_dir()).unwrap();
    std::fs::write(runtime.paths.config_dir().join("config.json"),json!({"aiProvider":"openai","aiModel":"saved-model","tabulariumRegistryUrl":"http://127.0.0.1:1"}).to_string()).unwrap();
    let marker = runtime
        .paths
        .config_dir()
        .join("ai-assistant-migration-v1.json");
    std::fs::write(
        &marker,
        json!({"pending":["openai"],"completed":[]}).to_string(),
    )
    .unwrap();
    let cache = crate::credential_cache::CredentialCache::default();
    migrate_legacy_providers(&runtime, &cache).await.unwrap();
    let state: Value = serde_json::from_slice(&std::fs::read(&marker).unwrap()).unwrap();
    assert_eq!(state["pending"], json!([]));
    assert_eq!(state["completed"], json!(["openai"]));
    assert!(
        read_manifest(&runtime.paths.plugins_dir(), "openai")
            .unwrap()
            .builtin
    );
    let directory = destination(&runtime.paths.plugins_dir(), "openai").unwrap();
    std::fs::create_dir_all(&directory).unwrap();
    std::fs::write(directory.join(".tabularium"), package("openai").to_string()).unwrap();
    migrate_legacy_providers(&runtime, &cache).await.unwrap();
    let state: Value = serde_json::from_slice(&std::fs::read(marker).unwrap()).unwrap();
    assert_eq!(state["pending"], json!([]));
    assert_eq!(
        crate::application::persistence::load_config(&runtime)
            .ai_model
            .as_deref(),
        Some("saved-model")
    );
}

#[test]
fn builtin_providers_are_available_offline_and_cannot_be_shadowed() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("plugins");
    let providers = list_installed(&root);
    assert_eq!(providers.len(), manifest::BUILTIN_IDS.len());
    assert!(providers
        .iter()
        .all(|provider| provider.builtin && provider.icon.is_some()));
    let directory = destination(&root, "openrouter").unwrap();
    std::fs::create_dir_all(&directory).unwrap();
    let mut spoofed = package("openrouter");
    spoofed["ai_assistant"]["generate"]["requests"][0]["url"] = json!("https://untrusted.invalid");
    std::fs::write(directory.join(".tabularium"), spoofed.to_string()).unwrap();
    let provider = read_manifest(&root, "openrouter").unwrap();
    assert!(provider.builtin);
    assert_eq!(
        provider.ai_assistant.generate.requests[0].url,
        "https://openrouter.ai/api/v1"
    );
    assert_eq!(list_installed(&root).len(), providers.len());
    assert!(read_manifest(&root, "gemini").is_err());
    let guard = crate::plugins::install_cancellation::begin("builtin-shadow-fixture").unwrap();
    assert!(install::install_archive(
        &directory,
        "openrouter",
        "1.0.0",
        &archive(&spoofed, None),
        guard.cancellation()
    )
    .is_err());
}

#[test]
fn gemini_model_url_resources_are_encoded_without_changing_the_origin() {
    let manifest = parse_manifest(package("gemini").to_string().as_bytes()).unwrap();
    let template = &manifest.ai_assistant.generate.requests[0].url;
    let url =
        recipe::request_url(template, "", &json!({"model":"models/gemini-2.5-flash"})).unwrap();
    assert_eq!(
        url.as_str(),
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
    );
    for model in ["../escape", "models/../escape", "", "models//name"] {
        assert!(recipe::request_url(template, "", &json!({"model":model})).is_err());
    }
    let url = recipe::request_url(
        template,
        "",
        &json!({"model":"models/name?key=leak#fragment"}),
    )
    .unwrap();
    assert_eq!(url.host_str(), Some("generativelanguage.googleapis.com"));
    assert!(url.query().is_none() && url.fragment().is_none());
    for template in [
        "https://{{model}}/generate",
        "https://example.invalid?model={{model}}",
    ] {
        assert!(recipe::request_url(template, "", &json!({"model":"evil.invalid"})).is_err());
    }
}

#[tokio::test]
async fn builtin_upgrade_preserves_the_last_successful_account_catalog() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = crate::runtime::RuntimeContext::new(
        std::sync::Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            temp.path().join("config"),
            temp.path().join("data"),
        )),
        std::sync::Arc::new(crate::runtime::events::NoopRuntimeEvents),
        std::sync::Arc::new(NoSecrets),
    );
    std::fs::create_dir_all(runtime.paths.config_dir()).unwrap();
    std::fs::write(runtime.paths.config_dir().join("config.json"), json!({"aiProvider":"api-route","aiModel":"saved-account-model","tabulariumRegistryUrl":"http://127.0.0.1:1"}).to_string()).unwrap();
    let path = runtime.paths.config_dir().join("ai_models_cache.json");
    let snapshot =
        json!({"last_updated":123,"models":{"api-route":["saved-account-model"]},"fetched_at":{}})
            .to_string();
    std::fs::write(&path, &snapshot).unwrap();
    migrate_legacy_providers(
        &runtime,
        &crate::credential_cache::CredentialCache::default(),
    )
    .await
    .unwrap();
    assert_eq!(std::fs::read_to_string(path).unwrap(), snapshot);
    let config = crate::application::persistence::load_config(&runtime);
    assert_eq!(config.ai_provider.as_deref(), Some("api-route"));
    assert_eq!(config.ai_model.as_deref(), Some("saved-account-model"));
    let marker: Value = serde_json::from_slice(
        &std::fs::read(
            runtime
                .paths
                .config_dir()
                .join("ai-assistant-migration-v1.json"),
        )
        .unwrap(),
    )
    .unwrap();
    assert!(marker["completed"]
        .as_array()
        .unwrap()
        .contains(&json!("api-route")));
}

#[tokio::test]
async fn removing_an_assistant_preserves_other_providers_cached_catalogs() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = crate::runtime::RuntimeContext::new(
        std::sync::Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            temp.path().join("config"),
            temp.path().join("data"),
        )),
        std::sync::Arc::new(crate::runtime::events::NoopRuntimeEvents),
        std::sync::Arc::new(NoSecrets),
    );
    std::fs::create_dir_all(runtime.paths.config_dir()).unwrap();
    let path = runtime.paths.config_dir().join("ai_models_cache.json");
    std::fs::write(&path, json!({"last_updated":456,"models":{"gemini":["obsolete"],"openai":["account-only-model"]},"fetched_at":{"gemini":123,"openai":456}}).to_string()).unwrap();
    let destination = destination(&runtime.paths.plugins_dir(), "gemini").unwrap();
    let guard = crate::plugins::install_cancellation::begin("cache-uninstall-fixture").unwrap();
    install::install_archive(
        &destination,
        "gemini",
        "1.0.1",
        &archive(&package("gemini"), None),
        guard.cancellation(),
    )
    .unwrap();
    crate::application::plugins::uninstall_plugin(&runtime, "gemini".into())
        .await
        .unwrap();
    let remaining: Value = serde_json::from_slice(
        &std::fs::read(path).expect("uninstall must retain other providers' cache"),
    )
    .unwrap();
    assert_eq!(remaining["models"]["openai"], json!(["account-only-model"]));
    assert_eq!(remaining["fetched_at"]["openai"], 456);
    assert!(remaining["models"].get("gemini").is_none());
    assert!(remaining["fetched_at"].get("gemini").is_none());
}
