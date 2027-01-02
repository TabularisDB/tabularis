use super::{driver, find_available, recipe, AssistantManifest, Authentication, HttpRequest};
use crate::{credential_cache::CredentialCache, runtime::RuntimeContext};
use reqwest::Client;
use serde_json::{json, Value};
use std::time::Duration;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// The `settings` a recipe can reference: manifest defaults, overridden by saved values.
/// An empty (`null`) saved value means the default. A declared setting that is neither
/// required nor set resolves to `null`, which `recipe::render` leaves out of the body.
pub(crate) fn setting_variables(
    manifest: &AssistantManifest,
    saved: Option<&std::collections::HashMap<String, Value>>,
) -> serde_json::Map<String, Value> {
    let mut settings = serde_json::Map::new();
    for definition in &manifest.settings {
        match &definition.default {
            Some(value) => {
                settings.insert(definition.key.clone(), value.clone());
            }
            None if !definition.required => {
                settings.insert(definition.key.clone(), Value::Null);
            }
            None => {}
        }
    }
    if let Some(saved) = saved {
        for (key, value) in saved {
            if !value.is_null() {
                settings.insert(key.clone(), value.clone());
            }
        }
    }
    settings
}

pub async fn call(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    provider: &str,
    method: &str,
    request: Value,
) -> Result<Value, String> {
    let manifest = find_available(runtime, provider)?;
    crate::plugins::runtime_version::enforce_min_runtime_version(
        provider,
        manifest.min_runtime_version.as_deref(),
    )?;
    let (settings, key) = if manifest.ai_assistant.connection.is_some() {
        let runtime = runtime.clone();
        let manifest = manifest.clone();
        let values =
            tokio::task::spawn_blocking(move || driver::connection_values(&runtime, &manifest))
                .await
                .map_err(|error| error.to_string())??;
        (values.settings, Some(values.api_key))
    } else {
        provider_values(runtime, cache, &manifest)
    };
    let variables = json!({"settings":settings,"model":request["model"],"prompt":request["prompt"],"system_prompt":request["system_prompt"]});
    let mut builder = client_builder(matches!(method, "generate" | "generate_assistant"));
    let policy = if manifest.ai_assistant.direct {
        crate::proxy::HttpProxyPolicy::Disabled
    } else {
        crate::proxy::resolve_http_policy(crate::proxy::SCOPE_AI, Some(provider))?
    };
    match policy {
        crate::proxy::HttpProxyPolicy::System => {}
        crate::proxy::HttpProxyPolicy::Disabled => builder = builder.no_proxy(),
        crate::proxy::HttpProxyPolicy::Custom(endpoint) => {
            builder = builder.no_proxy().proxy(
                reqwest::Proxy::all(crate::proxy::endpoint_to_proxy_url(&endpoint)?)
                    .map_err(|_| "Invalid AI assistant proxy")?,
            )
        }
    }
    let client = builder
        .build()
        .map_err(|_| "Could not build AI assistant HTTP client")?;
    let operation = execute(&client, &manifest, &variables, key.as_deref(), method);
    match crate::plugins::call_timeout::for_plugin(provider) {
        Some(timeout) => tokio::time::timeout(timeout, operation)
            .await
            .map_err(|_| "AI assistant request timed out".to_string())?,
        None => operation.await,
    }
}

fn client_builder(generate: bool) -> reqwest::ClientBuilder {
    let builder = Client::builder()
        .connect_timeout(REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none());
    if generate {
        // Reasoning models can think for longer than this. The configurable
        // call timeout is the only limit on a generation.
        builder
    } else {
        builder.timeout(REQUEST_TIMEOUT)
    }
}

/// Settings and API key of a provider that keeps its own credentials.
fn provider_values(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    manifest: &AssistantManifest,
) -> (serde_json::Map<String, Value>, Option<String>) {
    let config = crate::application::persistence::load_config(runtime);
    let saved = config
        .plugins
        .as_ref()
        .and_then(|plugins| plugins.get(&manifest.id))
        .map(|plugin| &plugin.settings);
    let settings = setting_variables(manifest, saved);
    let key = if manifest.ai_assistant.authentication == Authentication::ApiKey {
        crate::application::ai::get_api_key(runtime, cache, &manifest.id).ok()
    } else {
        None
    };
    (settings, key)
}

pub(crate) async fn execute(
    client: &Client,
    manifest: &AssistantManifest,
    variables: &Value,
    key: Option<&str>,
    method: &str,
) -> Result<Value, String> {
    match method {
        "generate" | "generate_assistant" => {
            let mut last_error = "AI assistant has no generation request".to_string();
            for request in &manifest.ai_assistant.generate.requests {
                let value = match send(client, manifest, request, variables, key, true).await {
                    Ok(value) => value,
                    Err(error) => {
                        last_error = error;
                        continue;
                    }
                };
                match reply_text(manifest, &variables["model"], value).await {
                    // An assistant answer can start with an example and continue in Markdown.
                    Ok(text) if method == "generate_assistant" => return Ok(json!(text.trim())),
                    Ok(text) => {
                        let sql = recipe::plain_text(&text);
                        if sql.is_empty() && manifest.ai_assistant.response_method.is_some() {
                            return Err(format!("{} returned no text", manifest.name));
                        }
                        return Ok(json!(sql));
                    }
                    // The gateway answered and the plugin turned the reply down:
                    // asking again would only be paid twice.
                    Err(error) if manifest.ai_assistant.response_method.is_some() => {
                        return Err(error)
                    }
                    Err(error) => last_error = error,
                }
            }
            Err(last_error)
        }
        "list_models" => {
            let mut models = manifest.ai_assistant.default_models.clone();
            let missing_key = manifest.ai_assistant.authentication == Authentication::ApiKey
                && !manifest.ai_assistant.optional_api_key
                && key.is_none_or(str::is_empty);
            let mut attempted = false;
            let mut succeeded = false;
            let mut last_error = "AI assistant returned an invalid model catalog".to_string();
            for source in &manifest.ai_assistant.models.sources {
                if missing_key && source.request.authenticated {
                    continue;
                }
                attempted = true;
                let value =
                    match send(client, manifest, &source.request, variables, key, false).await {
                        Ok(value) => value,
                        Err(error) => {
                            last_error = error;
                            continue;
                        }
                    };
                let Some(items) = value.pointer(&source.items_path).and_then(Value::as_array)
                else {
                    last_error = "AI assistant returned an invalid model catalog".into();
                    continue;
                };
                succeeded = true;
                for item in items {
                    if source
                        .filters
                        .iter()
                        .all(|filter| recipe::matches(item, filter))
                    {
                        if let Some(id) = item
                            .pointer(&source.id_path)
                            .and_then(Value::as_str)
                            .filter(|id| !id.is_empty())
                        {
                            if !models.iter().any(|model| model == id) {
                                models.push(id.to_string());
                            }
                        }
                    }
                }
                if manifest.ai_assistant.models.fallback {
                    break;
                }
            }
            if attempted && !succeeded {
                Err(last_error)
            } else {
                Ok(json!(models))
            }
        }
        _ => Err("Unsupported AI assistant operation".into()),
    }
}

async fn reply_text(
    manifest: &AssistantManifest,
    model: &Value,
    value: Value,
) -> Result<String, String> {
    match &manifest.ai_assistant.response_method {
        Some(method) => driver::response_text(manifest, method, model, value).await,
        None => recipe::response_text(&value, &manifest.ai_assistant.generate.response),
    }
}

async fn send(
    client: &Client,
    manifest: &AssistantManifest,
    request: &HttpRequest,
    variables: &Value,
    key: Option<&str>,
    post: bool,
) -> Result<Value, String> {
    let url = recipe::request_url(&request.url, &request.append_path, variables)?;
    let mut client = client.clone();
    if manifest.ai_assistant.connection.is_some() && url.scheme() != "https" {
        if !recipe::is_local(&url) {
            return Err(format!(
                "{} must use HTTPS to receive the credentials of a connection",
                manifest.name
            ));
        }
        // A proxy would take the unencrypted credentials off this computer.
        client = client_builder(post)
            .no_proxy()
            .build()
            .map_err(|_| "Could not build AI assistant HTTP client")?;
    }
    let mut builder = if post {
        client.post(url)
    } else {
        client.get(url)
    };
    for (name, value) in &request.headers {
        builder = builder.header(name, value);
    }
    let contract = &manifest.ai_assistant;
    if request.authenticated && contract.authentication == Authentication::ApiKey {
        match key.filter(|key| !key.is_empty()) {
            Some(key) => {
                builder = builder.header(
                    &contract.api_key_header,
                    format!("{}{key}", contract.api_key_prefix),
                )
            }
            None if !contract.optional_api_key => {
                return Err(format!("API key for {} is not configured", manifest.name))
            }
            None => {}
        }
    }
    if let Some(body) = &request.body {
        builder = builder.json(&recipe::render(body, variables)?);
    }
    let mut response = builder
        .send()
        .await
        .map_err(|_| format!("{} request failed", manifest.name))?;
    if !response.status().is_success() {
        return Err(format!(
            "{} returned HTTP {}",
            manifest.name,
            response.status().as_u16()
        ));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Could not read AI assistant response")?
    {
        if bytes.len() + chunk.len() > 16 * 1024 * 1024 {
            return Err("AI assistant response exceeds byte limit".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| "AI assistant returned invalid JSON".into())
}
