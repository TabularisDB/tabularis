use super::{auth, protocol, storage::LockedStore, RESOURCE, SESSION_LOCK};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::future::Future;

#[derive(Deserialize)]
struct ModelList {
    models: Vec<ChatGptModel>,
}

#[derive(Deserialize, Serialize)]
struct ReasoningLevel {
    effort: String,
}

#[derive(Deserialize, Serialize)]
pub struct ChatGptModel {
    pub slug: String,
    #[serde(rename(deserialize = "display_name", serialize = "displayName"))]
    pub display_name: String,
    #[serde(
        default,
        rename(
            deserialize = "supported_reasoning_levels",
            serialize = "supportedReasoningLevels"
        )
    )]
    supported_reasoning_levels: Option<Vec<ReasoningLevel>>,
    #[serde(
        default,
        rename(
            deserialize = "default_reasoning_level",
            serialize = "defaultReasoningLevel"
        )
    )]
    default_reasoning_level: Option<String>,
    #[serde(skip_serializing)]
    visibility: String,
}

pub async fn list_models() -> Result<Vec<ChatGptModel>, String> {
    list_models_with_token(
        &super::http_client()?,
        &format!("{RESOURCE}/models"),
        async {
            let disk = LockedStore::open()?;
            let mut store = disk.load()?;
            // An unconnected installation has no ChatGPT catalog, and no static fallback.
            let active = store
                .active_profile_id
                .as_ref()
                .and_then(|id| store.profiles.iter().find(|p| &p.id == id));
            if !active.is_some_and(|p| p.tokens.as_ref().is_some_and(|t| t.sharing())) {
                return Ok(None);
            }
            auth::access_token(&disk, &mut store).await.map(Some)
        },
    )
    .await
}

pub(super) async fn list_models_with_token(
    client: &reqwest::Client,
    url: &str,
    authorize: impl Future<Output = Result<Option<String>, String>>,
) -> Result<Vec<ChatGptModel>, String> {
    let token = {
        let _guard = SESSION_LOCK.lock().await;
        authorize.await?
    };
    let Some(token) = token else {
        return Ok(vec![]);
    };
    let response = client
        .get(url)
        .bearer_auth(token)
        .timeout(std::time::Duration::from_secs(30))
        .send()
        .await
        .map_err(|_| "Could not load ChatGPT models. Check your connection.")?;
    if !response.status().is_success() {
        return Err(super::api_errors::from_response(response).await);
    }
    let models: ModelList = response
        .json()
        .await
        .map_err(|_| "ChatGPT returned an invalid model catalog.")?;
    Ok(models
        .models
        .into_iter()
        .filter(|m| m.visibility == "list")
        .collect())
}

pub(super) fn request_body(
    model: &str,
    prompt: &str,
    instructions: &str,
    reasoning_effort: Option<&str>,
) -> Value {
    // ChatGPT plan usage requires an input array even for a single text prompt.
    let mut body = json!({
        "model": model,
        "input": [{
            "type": "message",
            "role": "user",
            "content": [{ "type": "input_text", "text": prompt }],
        }],
        "instructions": instructions,
        "store": false,
        "stream": true,
    });
    if let Some(effort) = reasoning_effort.filter(|s| !s.is_empty()) {
        body["reasoning"] = json!({"effort": effort});
    }
    body
}

pub async fn generate(
    model: &str,
    prompt: &str,
    instructions: &str,
    reasoning_effort: Option<&str>,
) -> Result<String, String> {
    generate_with_token(
        &super::http_client()?,
        &format!("{RESOURCE}/responses"),
        model,
        prompt,
        instructions,
        reasoning_effort,
        async {
            let disk = LockedStore::open()?;
            let mut store = disk.load()?;
            auth::access_token(&disk, &mut store).await
        },
    )
    .await
}

pub(super) async fn generate_with_token(
    client: &reqwest::Client,
    url: &str,
    model: &str,
    prompt: &str,
    instructions: &str,
    reasoning_effort: Option<&str>,
    authorize: impl Future<Output = Result<String, String>>,
) -> Result<String, String> {
    let token = {
        let _guard = SESSION_LOCK.lock().await;
        authorize.await?
    };
    let mut response = client
        .post(url)
        .bearer_auth(token)
        .json(&request_body(model, prompt, instructions, reasoning_effort))
        .timeout(std::time::Duration::from_secs(180))
        .send()
        .await
        .map_err(|_| "Could not reach ChatGPT. Check your connection and proxy settings.")?;
    if !response.status().is_success() {
        return Err(super::api_errors::from_response(response).await);
    }
    let mut parser = protocol::ResponseStream::default();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "ChatGPT stream was interrupted. Please try again.")?
    {
        parser.push(&chunk)?;
        if parser.completed {
            break;
        }
    }
    parser.finish()
}
