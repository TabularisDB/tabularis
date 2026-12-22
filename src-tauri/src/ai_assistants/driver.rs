//! Assistants declared by driver plugins. They follow the same declarative
//! contract as `ai-assistant` packages, but belong to the driver: they come and
//! go with it, and read their credentials from one of its saved connections.
use super::{manifest, recipe, AssistantManifest, Authentication, KIND};
use crate::config::AppConfig;
use crate::plugins::extension_policy::{validate_request, validate_target};
use crate::runtime::RuntimeContext;
use serde_json::{json, Map, Value};

/// Plugin setting holding the connection chosen in Settings > AI.
pub const CONNECTION_SETTING: &str = "ai_connection_id";

/// Extension scope of a reply: it carries no connection and no credentials.
const RESPONSE_SCOPE: &str = "ai-response";

/// Contract fields that only make sense next to a driver.
const DRIVER_FIELDS: &[&str] = &["connection", "response_method"];

pub struct ConnectionValues {
    pub api_key: String,
    pub settings: Map<String, Value>,
}

/// The assistant of a driver manifest, or `None` when it declares none.
pub fn parse(driver: &Value) -> Result<Option<AssistantManifest>, String> {
    let Some(mut contract) = driver.get("ai_assistant").cloned() else {
        return Ok(None);
    };
    let fields = contract
        .as_object_mut()
        .ok_or("Invalid driver AI assistant")?;
    let owned: Map<String, Value> = DRIVER_FIELDS
        .iter()
        .filter_map(|name| fields.remove(*name).map(|value| (name.to_string(), value)))
        .collect();
    let mut package = json!({ "kind": KIND, "ai_assistant": contract });
    // Older driver manifests have no `id` and are identified by their name.
    package["id"] = driver
        .get("id")
        .filter(|id| !id.is_null())
        .or_else(|| driver.get("name"))
        .cloned()
        .unwrap_or_default();
    for name in [
        "name",
        "version",
        "description",
        "icon",
        "min_runtime_version",
    ] {
        if let Some(value) = driver.get(name).filter(|value| !value.is_null()) {
            package[name] = value.clone();
        }
    }
    // Everything else obeys the package rules unchanged.
    let mut manifest = manifest::parse_manifest(package.to_string().as_bytes())?;
    let assistant = &mut manifest.ai_assistant;
    assistant.connection = Some(
        serde_json::from_value(owned.get("connection").cloned().unwrap_or(Value::Null))
            .map_err(|_| "A driver AI assistant must name its connection credentials")?,
    );
    assistant.response_method = match owned.get("response_method") {
        None => None,
        Some(Value::String(method)) => {
            validate_request(method, &json!({}))?;
            Some(method.clone())
        }
        Some(_) => return Err("Invalid AI response method".into()),
    };
    if assistant.authentication != Authentication::ApiKey {
        return Err("A driver AI assistant must authenticate with its connection".into());
    }
    Ok(Some(manifest))
}

fn is_enabled(config: &AppConfig, id: &str) -> bool {
    config
        .active_external_drivers
        .as_ref()
        .is_none_or(|active| active.iter().any(|driver| driver == id))
}

/// Assistants of the driver plugins that are installed and enabled.
pub fn list(runtime: &RuntimeContext) -> Vec<AssistantManifest> {
    let config = crate::application::persistence::load_config(runtime);
    crate::plugins::layout::driver_directories(&runtime.paths.plugins_dir())
        .unwrap_or_default()
        .iter()
        .filter_map(|path| {
            let driver = crate::plugins::installer::read_manifest::<Value>(path).ok()?;
            match parse(&driver) {
                Ok(assistant) => assistant,
                Err(error) => {
                    log::warn!("Ignoring the AI assistant declared in {path:?}: {error}");
                    None
                }
            }
        })
        .filter(|assistant| is_enabled(&config, &assistant.id))
        .collect()
}

/// Connection chosen in Settings > AI, whether or not it still exists.
pub fn chosen_connection(runtime: &RuntimeContext, id: &str) -> Option<String> {
    crate::application::persistence::load_config(runtime)
        .plugins?
        .get(id)?
        .settings
        .get(CONNECTION_SETTING)?
        .as_str()
        .filter(|connection| !connection.is_empty())
        .map(str::to_owned)
}

/// Credentials of the chosen connection. Error messages name fields, never values.
pub fn connection_values(
    runtime: &RuntimeContext,
    manifest: &AssistantManifest,
) -> Result<ConnectionValues, String> {
    let name = &manifest.name;
    let credentials = manifest
        .ai_assistant
        .connection
        .as_ref()
        .ok_or_else(|| format!("{name} does not use a saved connection"))?;
    let connection_id = &chosen_connection(runtime, &manifest.id)
        .ok_or_else(|| format!("Choose a {name} connection in Settings > AI."))?;
    let driver = crate::application::connections::saved_connection_driver(runtime, connection_id)
        .map_err(|_| {
        format!("The {name} connection used for AI no longer exists. Choose another one in Settings > AI.")
    })?;
    validate_target(&manifest.id, &driver)?;
    let secrets =
        crate::application::plugin_extensions::read_secrets(runtime, &manifest.id, connection_id)?;
    let read = |field: &str| {
        secrets
            .get(field)
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| format!("The {name} connection used for AI has no {field}."))
    };
    Ok(ConnectionValues {
        api_key: read(&credentials.api_key)?,
        settings: credentials
            .settings
            .iter()
            .map(|(setting, field)| Ok((setting.clone(), json!(read(field)?))))
            .collect::<Result<_, String>>()?,
    })
}

/// Lets the plugin turn a raw model reply into text. It gets the reply only:
/// no connection parameters and no credentials.
pub async fn response_text(
    manifest: &AssistantManifest,
    method: &str,
    model: &Value,
    response: Value,
) -> Result<String, String> {
    let args = json!({ "model": model, "response": response });
    validate_request(method, &args)?;
    let driver = crate::drivers::registry::get_driver(&manifest.id)
        .await
        .ok_or("Plugin is disabled or unavailable")?;
    let reply = driver
        .call_extension(json!({
            "method": method, "args": args, "secrets": {},
            "context": { "plugin_id": manifest.id, "scope": RESPONSE_SCOPE }
        }))
        .await?;
    reply
        .as_str()
        .map(recipe::plain_text)
        .filter(|text| !text.is_empty())
        .ok_or_else(|| format!("{} returned no text", manifest.name))
}
