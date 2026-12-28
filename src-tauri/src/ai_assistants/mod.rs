//! Declarative AI provider packages. ChatGPT account login remains host-owned.
mod driver;
mod http;
mod install;
mod manifest;
mod migration;
mod recipe;

pub use driver::chosen_connection;
pub use http::call;
pub use install::{install, recover_installations, uninstall};
pub use manifest::{
    destination, is_builtin, list_installed, parse_manifest, read_manifest, AssistantContract,
    AssistantManifest, Authentication, ConnectionCredentials, GenerationRecipe, HttpRequest,
    JsonFilter, ModelDiscovery, ModelSource, ResponseRecipe,
};
pub use migration::migrate_legacy_providers;

pub const KIND: &str = "ai-assistant";
pub const CHANGED_EVENT: &str = "tabularis://ai-providers-changed";

/// Every provider the app can use: built-ins, packages and enabled drivers.
/// A driver never shadows a provider that already owns its id.
pub fn list_available(runtime: &crate::runtime::RuntimeContext) -> Vec<AssistantManifest> {
    let mut providers = list_installed(&runtime.paths.plugins_dir());
    for assistant in driver::list(runtime) {
        if !providers.iter().any(|provider| provider.id == assistant.id) {
            providers.push(assistant);
        }
    }
    providers.sort_by(|a, b| a.name.cmp(&b.name));
    providers
}

pub fn find_available(
    runtime: &crate::runtime::RuntimeContext,
    id: &str,
) -> Result<AssistantManifest, String> {
    read_manifest(&runtime.paths.plugins_dir(), id).or_else(|error| {
        driver::list(runtime)
            .into_iter()
            .find(|assistant| assistant.id == id)
            .ok_or(error)
    })
}

/// Whether the connection chosen for a driver assistant has its credentials.
/// `None` for providers that keep their own API key.
pub fn connection_ready(runtime: &crate::runtime::RuntimeContext, id: &str) -> Option<bool> {
    let manifest = find_available(runtime, id).ok()?;
    manifest.ai_assistant.connection.as_ref()?;
    Some(driver::connection_values(runtime, &manifest).is_ok())
}

pub fn notify_changed(runtime: &crate::runtime::RuntimeContext) {
    let _ = runtime.events.emit(CHANGED_EVENT, serde_json::Value::Null);
}

#[cfg(test)]
mod driver_tests;
#[cfg(test)]
mod http_tests;
#[cfg(test)]
mod tests;
