use crate::credential_cache::CredentialCache;
use crate::runtime::RuntimeContext;

pub mod inline;
pub(crate) mod requests;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "lowercase")]
pub enum AiQueryPurpose {
    Assistant,
    Question,
    Chart,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct AiGenerateRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purpose: Option<AiQueryPurpose>,
    #[serde(
        rename = "reasoningEffort",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub reasoning_effort: Option<String>,
    pub provider: String,
    pub model: String,
    pub prompt: String,
    pub schema: String,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct AiExplainRequest {
    pub provider: String,
    pub model: String,
    pub query: String,
    pub language: String,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct AiCellNameRequest {
    pub provider: String,
    pub model: String,
    pub query: String,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct AiTabRenameRequest {
    pub provider: String,
    pub model: String,
    pub query: String,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct AiSuggestTableNameRequest {
    pub provider: String,
    pub model: String,
    pub headers: Vec<String>,
    pub sample_rows: Vec<Vec<String>>,
}

#[derive(Default, Serialize, Deserialize, Debug)]
struct AiModelsCache {
    last_updated: u64,
    models: HashMap<String, Vec<String>>,
    #[serde(default)]
    fetched_at: HashMap<String, u64>,
}

static MODEL_CACHE_LOCK: Mutex<()> = Mutex::new(());

/// Shorter than the default web deadline, so the other lists still arrive.
const MODEL_LIST_TIMEOUT: Duration = Duration::from_secs(if cfg!(test) { 3 } else { 20 });

fn get_cache_path(runtime: &RuntimeContext) -> std::path::PathBuf {
    runtime.paths.config_dir().join("ai_models_cache.json")
}

fn load_cache(runtime: &RuntimeContext) -> Option<AiModelsCache> {
    let _guard = MODEL_CACHE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    load_cache_unlocked(runtime)
}

fn load_cache_unlocked(runtime: &RuntimeContext) -> Option<AiModelsCache> {
    let path = get_cache_path(runtime);
    if path.exists() {
        let content = fs::read_to_string(path).ok()?;
        serde_json::from_str(&content).ok()
    } else {
        None
    }
}

fn save_cache(
    runtime: &RuntimeContext,
    manifest: &crate::ai_assistants::AssistantManifest,
    provider: &str,
    models: &[String],
) {
    // Network work has finished: merge only this provider into the latest cache.
    let _guard = MODEL_CACHE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    // Checked under the lock, so an uninstall clears whatever is stored first.
    if !is_current(runtime, manifest, provider) {
        return;
    }
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();

    let mut cache = load_cache_unlocked(runtime).unwrap_or_default();
    cache.last_updated = timestamp;
    cache.models.insert(provider.to_string(), models.to_vec());
    cache.fetched_at.insert(provider.to_string(), timestamp);
    if let Err(error) = persist_cache(runtime, &cache) {
        log::warn!("Failed to persist AI model cache: {error}");
    }
}

fn persist_cache(runtime: &RuntimeContext, cache: &AiModelsCache) -> Result<(), String> {
    fs::create_dir_all(runtime.paths.config_dir()).map_err(|error| error.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(runtime.paths.config_dir())
        .map_err(|error| error.to_string())?;
    file.write_all(&serde_json::to_vec(cache).map_err(|error| error.to_string())?)
        .map_err(|error| error.to_string())?;
    file.persist(get_cache_path(runtime))
        .map_err(|error| error.to_string())?;
    Ok(())
}

pub(crate) fn invalidate_provider_models_cache(
    runtime: &RuntimeContext,
    provider: &str,
) -> Result<(), String> {
    let _guard = MODEL_CACHE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let Some(mut cache) = load_cache_unlocked(runtime) else {
        return Ok(());
    };
    let entries = cache.models.len() + cache.fetched_at.len();
    let other = |key: &str| key.split('/').next() != Some(provider);
    cache.models.retain(|key, _| other(key));
    cache.fetched_at.retain(|key, _| other(key));
    if cache.models.len() + cache.fetched_at.len() != entries {
        persist_cache(runtime, &cache)?;
    }
    Ok(())
}

// --- Fetchers ---

pub fn clear_models_cache(runtime: &RuntimeContext) -> Result<(), String> {
    let _guard = MODEL_CACHE_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let path = get_cache_path(runtime);
    if path.exists() {
        fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub async fn get_models(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    force_refresh: bool,
) -> Result<HashMap<String, Vec<String>>, String> {
    let providers = crate::ai_assistants::list_available(runtime);
    Ok(list_models(runtime, cache, providers, force_refresh).await)
}

/// Asks all providers at once, so a stalled gateway only affects its own list.
pub(crate) async fn list_models(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    providers: Vec<crate::ai_assistants::AssistantManifest>,
    force_refresh: bool,
) -> HashMap<String, Vec<String>> {
    let lists = providers.into_iter().map(|manifest| async move {
        let models = get_provider_models(runtime, cache, &manifest, force_refresh).await;
        (manifest.id, models)
    });
    futures::future::join_all(lists).await.into_iter().collect()
}

/// Cache entry of a provider. A driver assistant has one per connection, because
/// each connection can reach a different gateway.
fn models_cache_key(
    runtime: &RuntimeContext,
    manifest: &crate::ai_assistants::AssistantManifest,
) -> String {
    let id = &manifest.id;
    if manifest.ai_assistant.connection.is_none() {
        return id.clone();
    }
    let connection = crate::ai_assistants::chosen_connection(runtime, id).unwrap_or_default();
    format!("{id}/{connection}")
}

/// Whether a finished discovery may be stored. A driver can change connection,
/// or be removed, while its gateway answers.
fn is_current(
    runtime: &RuntimeContext,
    manifest: &crate::ai_assistants::AssistantManifest,
    key: &str,
) -> bool {
    manifest.ai_assistant.connection.is_none()
        || (crate::ai_assistants::find_available(runtime, &manifest.id).is_ok()
            && models_cache_key(runtime, manifest) == key)
}

pub(crate) async fn get_provider_models(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    manifest: &crate::ai_assistants::AssistantManifest,
    force_refresh: bool,
) -> Vec<String> {
    // A forced refresh bypasses freshness, not the last successful fallback.
    let key = models_cache_key(runtime, manifest);
    let previous = load_cache(runtime);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let fetched = previous
        .as_ref()
        .and_then(|entry| entry.fetched_at.get(&key).copied())
        .unwrap_or(0);
    if !force_refresh
        && manifest.ai_assistant.models.cache_seconds > 0
        && now.saturating_sub(fetched) < manifest.ai_assistant.models.cache_seconds
    {
        if let Some(cached) = previous.as_ref().and_then(|entry| entry.models.get(&key)) {
            return cached.clone();
        }
    }
    let refreshed = tokio::time::timeout(
        MODEL_LIST_TIMEOUT,
        crate::ai_assistants::call(
            runtime,
            cache,
            &manifest.id,
            "list_models",
            serde_json::Value::Null,
        ),
    )
    .await
    .unwrap_or_else(|_| Err("AI model discovery timed out".into()))
    .and_then(|value| {
        serde_json::from_value::<Vec<String>>(value).map_err(|error| error.to_string())
    });
    match refreshed {
        Ok(available) => {
            save_cache(runtime, manifest, &key, &available);
            available
        }
        Err(error) => {
            log::warn!("AI model discovery failed for {}: {error}", manifest.id);
            load_cache(runtime)
                .and_then(|mut latest| latest.models.remove(&key))
                .unwrap_or_else(|| manifest.ai_assistant.default_models.clone())
        }
    }
}

pub(crate) async fn resolve_model(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    provider: &str,
    model: &str,
) -> Result<String, String> {
    if !model.is_empty() {
        return Ok(model.to_string());
    }
    if provider == "chatgpt" {
        return crate::chatgpt::list_models()
            .await?
            .into_iter()
            .next()
            .map(|model| model.slug)
            .ok_or_else(|| {
                "No ChatGPT models available. Continue with ChatGPT in AI settings.".into()
            });
    }
    let config = crate::application::persistence::load_config(runtime);
    if let Some(model) = config
        .plugins
        .as_ref()
        .and_then(|plugins| plugins.get(provider))
        .and_then(|plugin| plugin.settings.get("model"))
        .and_then(serde_json::Value::as_str)
        .filter(|model| !model.is_empty())
    {
        return Ok(model.to_string());
    }
    if let Some(model) = config
        .ai_custom_models
        .as_ref()
        .and_then(|models| models.get(provider))
        .and_then(|models| models.first())
    {
        return Ok(model.clone());
    }
    let manifest = crate::ai_assistants::find_available(runtime, provider)?;
    if manifest.ai_assistant.require_explicit_model {
        return Err(format!(
            "Select a model for {} in Settings > AI.",
            manifest.name
        ));
    }
    // Only the chosen provider is asked: another one may be slow or offline.
    get_provider_models(runtime, cache, &manifest, false).await.into_iter().next()
        .ok_or_else(|| format!("No models available for AI provider '{provider}'. Check its installation and settings."))
}

async fn dispatch_provider(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    gen_req: &AiGenerateRequest,
    system_prompt: &str,
) -> Result<String, String> {
    if gen_req.provider == "chatgpt" {
        return crate::chatgpt::generate(
            &gen_req.model,
            &gen_req.prompt,
            system_prompt,
            gen_req.reasoning_effort.as_deref(),
        )
        .await;
    }
    let result = crate::ai_assistants::call(
        runtime,
        cache,
        &gen_req.provider,
        if matches!(gen_req.purpose, Some(AiQueryPurpose::Assistant)) {
            "generate_assistant"
        } else {
            "generate"
        },
        json!({"model":gen_req.model,"prompt":gen_req.prompt,"system_prompt":system_prompt}),
    )
    .await?;
    result
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| "AI provider returned an invalid generation result".into())
}

pub async fn generate_query(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    mut req: AiGenerateRequest,
) -> Result<String, String> {
    log::info!("Generating AI query using provider: {}", req.provider);

    req.model = resolve_model(runtime, cache, &req.provider, &req.model).await?;

    let system_prompt = match req.purpose {
        Some(AiQueryPurpose::Assistant) => format!(
            r#"You assist users working on a selected SQL fragment. Infer the intent of each request
from the request and conversation. Respond in the user's language. Choose one response format:
- Questions, explanations and clarifications: reply directly in Markdown. SQL examples belong
  in fenced SQL blocks. If the intent is ambiguous, ask a short clarifying question.
- Requests to change or optimize the SQL: return only a JSON object with action "edit", sql
  containing the complete replacement for the selection, and optional markdown explaining it.
  Refine the latest proposed SQL if present. Preserve the dialect, surrounding syntax and delimiters.
- Requests to visualize the loaded result: return only a JSON object with action "chart", type
  (bar, line, area, scatter, pie or histogram), labelIndex (-1 for row number), valueIndices
  (indices of numeric columns) and optional markdown. Use only the supplied result columns.
  If there are no suitable columns or the request requires other data, explain in Markdown
  what result is needed. Never invent row values or claim to have executed SQL.
Schema:
{}"#,
            req.schema
        ),
        Some(AiQueryPurpose::Question) => format!(
            "Answer the user's question about the selected SQL in their language. Use the conversation and schema as context. Distinguish what follows from the SQL from what would require inspecting rows.\nSchema:\n{}",
            req.schema
        ),
        Some(AiQueryPurpose::Chart) => "Choose a chart for the loaded result using only the supplied column indices. Return a JSON object with type (bar, line, area, scatter, pie or histogram), labelIndex (-1 for row number) and valueIndices (numeric columns). Do not invent columns or transform the data. If the request needs different data, return a JSON object with an error message in the user's language.".to_owned(),
        None => crate::application::persistence::get_prompt(
            runtime,
            crate::application::persistence::PromptKind::System,
        ).replace("{{SCHEMA}}", &req.schema),
    };

    let result = dispatch_provider(runtime, cache, &req, &system_prompt).await;

    match &result {
        Ok(_) => log::info!("AI query generated successfully using {}", req.model),
        Err(e) => log::error!("AI query generation failed: {}", e),
    }

    result
}

pub async fn explain_query(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    mut req: AiExplainRequest,
) -> Result<String, String> {
    log::info!("Explaining query using AI provider: {}", req.provider);

    req.model = resolve_model(runtime, cache, &req.provider, &req.model).await?;

    let raw_prompt = crate::application::persistence::get_prompt(
        runtime,
        crate::application::persistence::PromptKind::Explain,
    );
    let system_prompt = raw_prompt.replace("{{LANGUAGE}}", &req.language);

    let gen_req = AiGenerateRequest {
        purpose: None,
        reasoning_effort: None,
        provider: req.provider.clone(),
        model: req.model.clone(),
        prompt: format!("Query:\n{}\n", req.query),
        schema: String::new(),
    };

    let result = dispatch_provider(runtime, cache, &gen_req, &system_prompt).await;

    match &result {
        Ok(_) => log::info!(
            "Query explanation generated successfully using {}",
            req.model
        ),
        Err(e) => log::error!("Query explanation generation failed: {}", e),
    }

    result
}

pub async fn analyze_explain_plan(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    mut req: AiExplainRequest,
) -> Result<String, String> {
    log::info!("Analyzing explain plan using AI provider: {}", req.provider);

    req.model = resolve_model(runtime, cache, &req.provider, &req.model).await?;

    let raw_prompt = crate::application::persistence::get_prompt(
        runtime,
        crate::application::persistence::PromptKind::ExplainPlan,
    );
    let system_prompt = raw_prompt.replace("{{LANGUAGE}}", &req.language);

    let gen_req = AiGenerateRequest {
        purpose: None,
        reasoning_effort: None,
        provider: req.provider.clone(),
        model: req.model.clone(),
        prompt: req.query.clone(),
        schema: String::new(),
    };

    let result = dispatch_provider(runtime, cache, &gen_req, &system_prompt).await;

    match &result {
        Ok(_) => log::info!(
            "Explain plan analysis generated successfully using {}",
            req.model
        ),
        Err(e) => log::error!("Explain plan analysis failed: {}", e),
    }

    result
}

const CRASH_ANALYSIS_SYSTEM_PROMPT: &str = "You help users of Tabularis, a desktop and web database client, after its SQL editor crashed. \
The user message is a crash report with the error message, stack traces, app version, platform and mode (desktop or web). \
Secrets in it were replaced with [redacted]. Do not ask for them. \
Reply in {{LANGUAGE}}. Keep formatting minimal: short paragraphs, a numbered list for the steps, no headings. \
First explain in two or three sentences what most likely went wrong. \
Then list up to five concrete recovery steps the user can try, such as retrying, closing the tab, reloading or restarting the app, or updating Tabularis. \
If the report points to a bug in Tabularis, say so and suggest reporting it.";

fn crash_analysis_system_prompt(language: &str) -> String {
    CRASH_ANALYSIS_SYSTEM_PROMPT.replace("{{LANGUAGE}}", language)
}

pub async fn analyze_crash_report(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    mut req: AiExplainRequest,
) -> Result<String, String> {
    log::info!(
        "Analyzing editor crash report using AI provider: {}",
        req.provider
    );

    req.model = resolve_model(runtime, cache, &req.provider, &req.model).await?;

    let gen_req = AiGenerateRequest {
        purpose: None,
        reasoning_effort: None,
        provider: req.provider.clone(),
        model: req.model.clone(),
        prompt: req.query.clone(),
        schema: String::new(),
    };

    let result = dispatch_provider(
        runtime,
        cache,
        &gen_req,
        &crash_analysis_system_prompt(&req.language),
    )
    .await;

    match &result {
        Ok(_) => log::info!("Crash report analysis generated using {}", req.model),
        Err(e) => log::error!("Crash report analysis failed: {}", e),
    }

    result
}

async fn generate_with_simple_prompt(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    provider: String,
    model: String,
    query: String,
    prompt_kind: crate::application::persistence::PromptKind,
    label: &str,
) -> Result<String, String> {
    log::info!("Generating {} using AI provider: {}", label, provider);

    let resolved_model = resolve_model(runtime, cache, &provider, &model).await?;
    let system_prompt = crate::application::persistence::get_prompt(runtime, prompt_kind);

    let gen_req = AiGenerateRequest {
        purpose: None,
        reasoning_effort: None,
        provider: provider.clone(),
        model: resolved_model.clone(),
        prompt: query,
        schema: String::new(),
    };

    let result = dispatch_provider(runtime, cache, &gen_req, &system_prompt).await;

    match &result {
        Ok(v) => log::info!("{} generated: {}", label, v),
        Err(e) => log::error!("{} generation failed: {}", label, e),
    }

    result
}

pub async fn generate_cellname(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    req: AiCellNameRequest,
) -> Result<String, String> {
    generate_with_simple_prompt(
        runtime,
        cache,
        req.provider,
        req.model,
        req.query,
        crate::application::persistence::PromptKind::CellName,
        "Cell name",
    )
    .await
}

pub async fn suggest_table_name_with_runtime(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    req: AiSuggestTableNameRequest,
) -> Result<String, String> {
    log::info!("Suggesting table name using AI provider: {}", req.provider);

    let resolved_model = resolve_model(runtime, cache, &req.provider, &req.model).await?;

    let sample_preview = req
        .sample_rows
        .iter()
        .take(3)
        .map(|r| r.join(", "))
        .collect::<Vec<_>>()
        .join(" | ");

    let prompt = format!(
        "Given these column names: [{}] and sample data: [{}], suggest a concise snake_case table name that describes this data. Reply with only the table name, nothing else.",
        req.headers.join(", "),
        sample_preview
    );

    let gen_req = AiGenerateRequest {
        purpose: None,
        reasoning_effort: None,
        provider: req.provider.clone(),
        model: resolved_model,
        prompt,
        schema: String::new(),
    };

    let system_prompt = "You are a database naming expert. Reply with only a snake_case table name, no explanation.";
    let result = dispatch_provider(runtime, cache, &gen_req, system_prompt).await;

    match &result {
        Ok(name) => {
            let cleaned = name
                .trim()
                .trim_matches('"')
                .trim_matches('\'')
                .to_lowercase()
                .replace(|c: char| !c.is_alphanumeric() && c != '_', "_")
                .trim_matches('_')
                .to_string();
            log::info!("Table name suggested: {}", cleaned);
            Ok(cleaned)
        }
        Err(e) => {
            log::error!("Table name suggestion failed: {}", e);
            Err(e.clone())
        }
    }
}

pub async fn generate_tab_name(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    req: AiTabRenameRequest,
) -> Result<String, String> {
    generate_with_simple_prompt(
        runtime,
        cache,
        req.provider,
        req.model,
        req.query,
        crate::application::persistence::PromptKind::TabRename,
        "Tab name",
    )
    .await
}

fn clean_response(text: &str) -> String {
    let text = text.trim();
    if text.starts_with("```") {
        let mut lines = text.lines();
        lines.next(); // Skip first line
        let mut result = Vec::new();
        for line in lines {
            if line.trim() == "```" {
                break;
            }
            result.push(line);
        }
        return result.join("\n").trim().to_string();
    }
    text.to_string()
}

#[cfg(test)]
#[path = "ai/model_cache_tests.rs"]
mod model_cache_tests;
