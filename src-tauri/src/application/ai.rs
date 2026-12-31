mod approval_preview;
mod undo_write;

pub use approval_preview::CompletedPreview;

use crate::ai::{
    AiCellNameRequest, AiExplainRequest, AiGenerateRequest, AiSuggestTableNameRequest,
    AiTabRenameRequest,
};
use crate::ai_activity::EventFilter;
use crate::ai_approval::{ApprovalDecision, PendingApproval};
use crate::credential_cache::{CacheEntry, CredentialCache};
use crate::runtime::{state::ApplicationState, RuntimeContext};
use serde::Serialize;
use serde_json::Value;
use uuid::Uuid;

const AI_KEY_PREFIX: &str = "ai_key:";
static GENERATIONS: std::sync::LazyLock<crate::ai::requests::Requests> =
    std::sync::LazyLock::new(Default::default);

pub async fn generate_query(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    owner: Option<Uuid>,
    request: AiGenerateRequest,
    request_id: Option<String>,
) -> Result<String, String> {
    let work = crate::ai::generate_query(runtime, cache, request);
    match request_id {
        Some(id) => GENERATIONS.run(runtime, owner, id, work).await,
        None => work.await,
    }
}

pub fn cancel_generation(
    runtime: &RuntimeContext,
    owner: Option<Uuid>,
    request_id: String,
) -> Result<(), String> {
    GENERATIONS.stop(runtime, owner, request_id)
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiKeyStatus {
    pub configured: bool,
    pub from_env: bool,
}

#[derive(Debug)]
pub enum AiCommand {
    GetProviders,
    MigrateProviders,
    SetKey {
        provider: String,
        key: String,
    },
    DeleteKey {
        provider: String,
    },
    CheckKey {
        provider: String,
    },
    CheckKeyStatus {
        provider: String,
    },
    GetModels {
        force_refresh: bool,
    },
    CompleteInline(crate::ai::inline::InlineRequest),
    CancelInline {
        request_id: String,
    },
    GenerateQuery(AiGenerateRequest),
    GenerateCancellable {
        request: AiGenerateRequest,
        request_id: String,
    },
    CancelGeneration {
        request_id: String,
    },
    ExplainQuery(AiExplainRequest),
    AnalyzeExplainPlan(AiExplainRequest),
    AnalyzeCrashReport(AiExplainRequest),
    GenerateCellName(AiCellNameRequest),
    GenerateTabRename(AiTabRenameRequest),
    SuggestTableName(AiSuggestTableNameRequest),
    GetSchemaContext {
        connection_id: String,
        schema: Option<String>,
        database: Option<String>,
        references: Vec<crate::ai_schema_context::SchemaReference>,
    },
    GetActivity {
        filter: Option<EventFilter>,
    },
    GetSessions,
    GetSessionEvents {
        session_id: String,
    },
    ClearActivity,
    ListPendingApprovals,
    DecidePendingApproval {
        approval_id: String,
        decision: String,
        reason: Option<String>,
        edited_query: Option<String>,
    },
    PreviewPendingApproval {
        approval_id: String,
        edited_query: Option<String>,
    },
    UndoWrite {
        event_id: String,
    },
}

pub async fn execute(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    web_session_id: Option<Uuid>,
    command: AiCommand,
) -> Result<Value, String> {
    match command {
        AiCommand::GetProviders => {
            let pending = std::fs::read(
                runtime
                    .paths
                    .config_dir()
                    .join("ai-assistant-migration-v1.json"),
            )
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .and_then(|value| value.get("pending").cloned())
            .unwrap_or_else(|| serde_json::json!([]));
            Ok(
                serde_json::json!({"providers":crate::ai_assistants::list_available(runtime), "pendingMigration":pending}),
            )
        }
        AiCommand::MigrateProviders => {
            crate::ai_assistants::migrate_legacy_providers(runtime, &state.credential_cache)
                .await?;
            Ok(Value::Null)
        }
        AiCommand::SetKey { provider, key } => {
            set_key(runtime, &state.credential_cache, &provider, &key)?;
            Ok(Value::Null)
        }
        AiCommand::DeleteKey { provider } => {
            delete_key(runtime, &state.credential_cache, &provider)?;
            Ok(Value::Null)
        }
        AiCommand::CheckKey { provider } => {
            json(provider_status(runtime, &state.credential_cache, &provider).configured)
        }
        AiCommand::CheckKeyStatus { provider } => {
            json(provider_status(runtime, &state.credential_cache, &provider))
        }
        AiCommand::GetModels { force_refresh } => {
            json(crate::ai::get_models(runtime, &state.credential_cache, force_refresh).await?)
        }
        AiCommand::CompleteInline(request) => json(
            crate::ai::inline::complete(runtime, &state.credential_cache, web_session_id, request)
                .await?,
        ),
        AiCommand::CancelInline { request_id } => {
            crate::ai::inline::cancel(runtime, web_session_id, request_id)?;
            Ok(Value::Null)
        }
        AiCommand::GenerateQuery(request) => json(
            generate_query(
                runtime,
                &state.credential_cache,
                web_session_id,
                request,
                None,
            )
            .await?,
        ),
        AiCommand::GenerateCancellable {
            request,
            request_id,
        } => json(
            generate_query(
                runtime,
                &state.credential_cache,
                web_session_id,
                request,
                Some(request_id),
            )
            .await?,
        ),
        AiCommand::CancelGeneration { request_id } => {
            cancel_generation(runtime, web_session_id, request_id)?;
            Ok(Value::Null)
        }
        AiCommand::ExplainQuery(request) => {
            json(crate::ai::explain_query(runtime, &state.credential_cache, request).await?)
        }
        AiCommand::AnalyzeExplainPlan(request) => {
            json(crate::ai::analyze_explain_plan(runtime, &state.credential_cache, request).await?)
        }
        AiCommand::AnalyzeCrashReport(request) => {
            json(crate::ai::analyze_crash_report(runtime, &state.credential_cache, request).await?)
        }
        AiCommand::GenerateCellName(request) => {
            json(crate::ai::generate_cellname(runtime, &state.credential_cache, request).await?)
        }
        AiCommand::GenerateTabRename(request) => {
            json(crate::ai::generate_tab_name(runtime, &state.credential_cache, request).await?)
        }
        AiCommand::SuggestTableName(request) => json(
            crate::ai::suggest_table_name_with_runtime(runtime, &state.credential_cache, request)
                .await?,
        ),
        AiCommand::GetSchemaContext {
            connection_id,
            schema,
            database,
            references,
        } => json(
            crate::application::metadata::get_ai_schema_context(
                runtime,
                web_session_id,
                &connection_id,
                schema,
                database,
                &references,
            )
            .await?,
        ),
        AiCommand::GetActivity { filter } => {
            let config_dir = runtime.paths.config_dir().to_path_buf();
            let filter = filter.unwrap_or_default();
            json(
                tokio::task::spawn_blocking(move || {
                    let mut events = crate::ai_activity::read_events_in(&config_dir, &filter)?;
                    crate::ai_undo::refresh_in(&config_dir, &mut events);
                    Ok::<_, String>(events)
                })
                .await
                .map_err(|error| error.to_string())??,
            )
        }
        AiCommand::GetSessions => {
            let config_dir = runtime.paths.config_dir().to_path_buf();
            json(
                tokio::task::spawn_blocking(move || {
                    crate::ai_activity::read_sessions_in(&config_dir)
                })
                .await
                .map_err(|error| error.to_string())??,
            )
        }
        AiCommand::GetSessionEvents { session_id } => {
            let config_dir = runtime.paths.config_dir().to_path_buf();
            json(
                tokio::task::spawn_blocking(move || {
                    let mut events =
                        crate::ai_activity::read_session_events_in(&config_dir, &session_id)?;
                    crate::ai_undo::refresh_in(&config_dir, &mut events);
                    Ok::<_, String>(events)
                })
                .await
                .map_err(|error| error.to_string())??,
            )
        }
        AiCommand::ClearActivity => {
            let config_dir = runtime.paths.config_dir().to_path_buf();
            tokio::task::spawn_blocking(move || crate::ai_activity::clear_in(&config_dir))
                .await
                .map_err(|error| error.to_string())??;
            Ok(Value::Null)
        }
        AiCommand::ListPendingApprovals => {
            json(list_pending_approvals(runtime, state, web_session_id).await?)
        }
        AiCommand::DecidePendingApproval {
            approval_id,
            decision,
            reason,
            edited_query,
        } => {
            decide_pending_approval(
                runtime,
                state,
                web_session_id,
                approval_id,
                decision,
                reason,
                edited_query,
            )
            .await?;
            Ok(Value::Null)
        }
        AiCommand::PreviewPendingApproval {
            approval_id,
            edited_query,
        } => json(
            approval_preview::preview(runtime, state, web_session_id, &approval_id, edited_query)
                .await?,
        ),
        AiCommand::UndoWrite { event_id } => {
            json(undo_write::undo(runtime, state, web_session_id, event_id).await?)
        }
    }
}

pub fn set_key(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    provider: &str,
    key: &str,
) -> Result<(), String> {
    if key.trim().is_empty() {
        return Err("The AI provider key must not be empty".to_string());
    }
    runtime.secrets.set(&key_account(provider), key)?;
    crate::credential_cache::set_ai_key_cached(cache, provider, key);
    Ok(())
}

pub fn delete_key(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    provider: &str,
) -> Result<(), String> {
    runtime.secrets.delete(&key_account(provider))?;
    crate::credential_cache::invalidate_ai_key(cache, provider);
    Ok(())
}

pub fn get_api_key(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    provider: &str,
) -> Result<String, String> {
    match cached_key(cache, provider) {
        Some(Some(key)) => return Ok(key),
        Some(None) => {}
        None => match runtime.secrets.get(&key_account(provider)) {
            Ok(Some(key)) if !key.is_empty() => {
                crate::credential_cache::set_ai_key_cached(cache, provider, &key);
                return Ok(key);
            }
            Ok(_) => {
                cache
                    .ai_keys
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .insert(provider.to_string(), CacheEntry::Absent);
            }
            Err(error) => log::warn!("Failed to read the {provider} AI key: {error}"),
        },
    }

    environment_key(runtime, provider).ok_or_else(|| missing_key_error(provider))
}

/// Status of any provider: its own key, or the connection of a driver plugin.
pub fn provider_status(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    provider: &str,
) -> AiKeyStatus {
    match crate::ai_assistants::connection_ready(runtime, provider) {
        Some(configured) => AiKeyStatus {
            configured,
            from_env: false,
        },
        None => key_status(runtime, cache, provider),
    }
}

pub fn key_status(
    runtime: &RuntimeContext,
    cache: &CredentialCache,
    provider: &str,
) -> AiKeyStatus {
    let stored = match cached_key(cache, provider) {
        Some(value) => value.is_some(),
        None => match runtime.secrets.get(&key_account(provider)) {
            Ok(Some(key)) if !key.is_empty() => {
                crate::credential_cache::set_ai_key_cached(cache, provider, &key);
                true
            }
            Ok(_) => {
                cache
                    .ai_keys
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .insert(provider.to_string(), CacheEntry::Absent);
                false
            }
            Err(error) => {
                log::warn!("Failed to check the {provider} AI key: {error}");
                false
            }
        },
    };
    let from_env = !stored && environment_key(runtime, provider).is_some();
    AiKeyStatus {
        configured: stored || from_env,
        from_env,
    }
}

pub async fn list_pending_approvals(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    web_session_id: Option<Uuid>,
) -> Result<Vec<PendingApproval>, String> {
    let config_dir = runtime.paths.config_dir().to_path_buf();
    let pending =
        tokio::task::spawn_blocking(move || crate::ai_approval::list_pending_in(&config_dir))
            .await
            .map_err(|error| error.to_string())??;

    let Some(session_id) = web_session_id else {
        return Ok(pending);
    };
    Ok(pending
        .into_iter()
        .filter(|approval| claim_pending_for_session(state, session_id, approval))
        .collect())
}

pub fn authorized_sessions_for_pending(
    state: &ApplicationState,
    pending: &PendingApproval,
) -> Vec<Uuid> {
    let mut sessions = state
        .web_active_connections
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .iter()
        .filter_map(|(session_id, connections)| {
            connections
                .contains(&pending.connection_id)
                .then_some(*session_id)
        })
        .collect::<Vec<_>>();
    sessions.sort_unstable();
    sessions
}

pub fn release_pending_owner(state: &ApplicationState, approval_id: &str, session_id: Uuid) {
    let mut owners = state
        .web_approval_owners
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if owners.get(approval_id) == Some(&session_id) {
        owners.remove(approval_id);
    }
}

pub(crate) fn claim_pending_for_session(
    state: &ApplicationState,
    session_id: Uuid,
    pending: &PendingApproval,
) -> bool {
    let authorized_sessions = authorized_sessions_for_pending(state, pending);
    if !authorized_sessions.contains(&session_id) {
        return false;
    }

    let mut owners = state
        .web_approval_owners
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    match owners.get(&pending.id) {
        Some(owner) if *owner == session_id => true,
        Some(owner) if authorized_sessions.contains(owner) => false,
        Some(_) | None => {
            owners.insert(pending.id.clone(), session_id);
            true
        }
    }
}

/// Reads a request that waits for approval, if this caller may act on it.
async fn owned_pending(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    web_session_id: Option<Uuid>,
    approval_id: &str,
) -> Result<PendingApproval, String> {
    let config_dir = runtime.paths.config_dir().to_path_buf();
    let pending_id = approval_id.to_string();
    let pending = tokio::task::spawn_blocking(move || {
        crate::ai_approval::read_pending_in(&config_dir, &pending_id)
    })
    .await
    .map_err(|error| error.to_string())??
    .ok_or_else(|| "The pending AI approval no longer exists".to_string())?;

    if let Some(session_id) = web_session_id {
        if !claim_pending_for_session(state, session_id, &pending) {
            return Err("The AI approval belongs to another authorized session".to_string());
        }
    }
    Ok(pending)
}

async fn decide_pending_approval(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    web_session_id: Option<Uuid>,
    approval_id: String,
    decision: String,
    reason: Option<String>,
    edited_query: Option<String>,
) -> Result<(), String> {
    if decision != "approve" && decision != "deny" {
        return Err(format!(
            "Invalid decision '{decision}': expected 'approve' or 'deny'"
        ));
    }

    let pending = owned_pending(runtime, state, web_session_id, &approval_id).await?;
    // The text the audit entry will show: an edit runs only when approved,
    // and a blank one counts as none.
    let decided_query = edited_query
        .as_deref()
        .filter(|edited| decision == "approve" && !edited.trim().is_empty())
        .unwrap_or(&pending.query);
    let preview =
        approval_preview::record_for_decision(state, web_session_id, &pending, decided_query);
    let (preview_sql, preview_stale) = preview
        .map(|record| (record.preview_sql, record.stale))
        .unzip();

    let config_dir = runtime.paths.config_dir().to_path_buf();
    let payload = ApprovalDecision {
        approval_id: approval_id.clone(),
        decided_at: crate::ai_activity::now_iso8601(),
        decision,
        reason,
        edited_query,
        preview_sql,
        preview_stale,
    };
    tokio::task::spawn_blocking(move || {
        crate::ai_approval::write_decision_in(&config_dir, &payload)
    })
    .await
    .map_err(|error| error.to_string())??;
    state
        .web_approval_owners
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .remove(&approval_id);
    approval_preview::forget(state, &approval_id);
    Ok(())
}

fn cached_key(cache: &CredentialCache, provider: &str) -> Option<Option<String>> {
    cache
        .ai_keys
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .get(provider)
        .map(|entry| match entry {
            CacheEntry::Present(key) => Some(key.clone()),
            CacheEntry::Absent => None,
        })
}

fn key_account(provider: &str) -> String {
    format!("{AI_KEY_PREFIX}{provider}")
}

fn environment_key(runtime: &RuntimeContext, provider: &str) -> Option<String> {
    let manifest =
        crate::ai_assistants::read_manifest(&runtime.paths.plugins_dir(), provider).ok()?;
    std::env::var(manifest.ai_assistant.api_key_env?)
        .ok()
        .filter(|key| !key.is_empty())
}

fn missing_key_error(provider: &str) -> String {
    format!("API Key for {provider} not found in Keychain or Environment")
}

fn json(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests;
