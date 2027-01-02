use super::*;
use crate::runtime::events::NoopRuntimeEvents;
use crate::runtime::paths::FixedRuntimePaths;
use crate::runtime::secrets::RuntimeSecrets;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct MemorySecrets {
    values: Mutex<HashMap<String, String>>,
}

impl RuntimeSecrets for MemorySecrets {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        Ok(self
            .values
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(account)
            .cloned())
    }

    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        self.values
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(account.to_string(), secret.to_string());
        Ok(())
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        self.values
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(account);
        Ok(())
    }
}

fn fixture() -> (tempfile::TempDir, RuntimeContext, ApplicationState) {
    let temp = tempfile::tempdir().unwrap();
    let config_dir = temp.path().join("config");
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&config_dir).unwrap();
    std::fs::create_dir_all(&data_dir).unwrap();
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(config_dir, data_dir)),
        Arc::new(NoopRuntimeEvents),
        Arc::new(MemorySecrets::default()),
    );
    (temp, runtime, ApplicationState::default())
}

#[tokio::test]
async fn inline_completion_requires_persisted_opt_in_and_supports_early_cancellation() {
    let (_temp, runtime, state) = fixture();
    let request = || {
        serde_json::from_value(serde_json::json!({
            "requestId": "inline-application-test", "provider": "ollama", "model": "local",
            "prefix": "SELECT ", "suffix": "", "schema": "users", "dialect": "postgres"
        }))
        .unwrap()
    };
    assert!(
        execute(&runtime, &state, None, AiCommand::CompleteInline(request()))
            .await
            .unwrap_err()
            .contains("disabled")
    );
    crate::application::persistence::save_config(
        &runtime,
        crate::config::AppConfig {
            ai_enabled: Some(true),
            ai_inline_completion_enabled: Some(true),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        crate::application::persistence::load_config(&runtime).ai_inline_completion_enabled,
        Some(true)
    );
    execute(
        &runtime,
        &state,
        None,
        AiCommand::CancelInline {
            request_id: "inline-application-test".into(),
        },
    )
    .await
    .unwrap();
    assert!(
        execute(&runtime, &state, None, AiCommand::CompleteInline(request()))
            .await
            .unwrap_err()
            .contains("cancelled")
    );
}

#[tokio::test]
async fn cancelled_sql_edit_never_reaches_a_provider_or_another_session() {
    let (_temp, runtime, state) = fixture();
    let owner = Some(Uuid::new_v4());
    let request = || AiCommand::GenerateCancellable {
        request_id: "edit-1".into(),
        request: AiGenerateRequest {
            purpose: None,
            reasoning_effort: None,
            provider: "uninstalled-test-provider".into(),
            model: "test".into(),
            prompt: "Edit SQL".into(),
            schema: String::new(),
        },
    };
    execute(
        &runtime,
        &state,
        owner,
        AiCommand::CancelGeneration {
            request_id: "edit-1".into(),
        },
    )
    .await
    .unwrap();
    assert!(execute(&runtime, &state, owner, request())
        .await
        .unwrap_err()
        .contains("cancelled"));
    let other = execute(&runtime, &state, Some(Uuid::new_v4()), request())
        .await
        .unwrap_err();
    assert!(!other.contains("cancelled"));
    assert!(cancel_generation(&runtime, owner, "invalid id".into()).is_err());
}

#[tokio::test]
async fn provider_keys_are_write_only_across_the_application_contract() {
    let (_temp, runtime, state) = fixture();

    let set_result = execute(
        &runtime,
        &state,
        None,
        AiCommand::SetKey {
            provider: "fixture-provider".to_string(),
            key: "provider-secret".to_string(),
        },
    )
    .await
    .unwrap();
    assert_eq!(set_result, Value::Null);

    let status = execute(
        &runtime,
        &state,
        None,
        AiCommand::CheckKeyStatus {
            provider: "fixture-provider".to_string(),
        },
    )
    .await
    .unwrap();
    assert_eq!(
        status,
        serde_json::json!({"configured": true, "fromEnv": false})
    );
    assert!(!status.to_string().contains("provider-secret"));

    let delete_result = execute(
        &runtime,
        &state,
        None,
        AiCommand::DeleteKey {
            provider: "fixture-provider".to_string(),
        },
    )
    .await
    .unwrap();
    assert_eq!(delete_result, Value::Null);
}

#[tokio::test]
async fn pending_approvals_are_owned_by_an_authorized_web_session() {
    let (_temp, runtime, state) = fixture();
    let authorized_session = Uuid::new_v4();
    let other_session = Uuid::new_v4();
    state.web_active_connections.lock().unwrap().insert(
        authorized_session,
        HashSet::from(["connection-1".to_string()]),
    );
    state
        .web_active_connections
        .lock()
        .unwrap()
        .insert(other_session, HashSet::new());

    let pending = PendingApproval {
        id: "approval-1".to_string(),
        created_at: "2026-08-22T00:00:00Z".to_string(),
        session_id: "mcp-session".to_string(),
        connection_id: "connection-1".to_string(),
        connection_name: "Fixture".to_string(),
        query: "DELETE FROM values".to_string(),
        query_kind: "write".to_string(),
        database: None,
        schema: None,
        client_hint: None,
        explain_plan: None,
        explain_error: None,
    };
    crate::ai_approval::write_pending_in(runtime.paths.config_dir(), &pending).unwrap();

    let authorized = execute(
        &runtime,
        &state,
        Some(authorized_session),
        AiCommand::ListPendingApprovals,
    )
    .await
    .unwrap();
    assert_eq!(authorized.as_array().map(Vec::len), Some(1));

    let unauthorized = execute(
        &runtime,
        &state,
        Some(other_session),
        AiCommand::ListPendingApprovals,
    )
    .await
    .unwrap();
    assert_eq!(unauthorized, serde_json::json!([]));

    let denied = execute(
        &runtime,
        &state,
        Some(other_session),
        AiCommand::DecidePendingApproval {
            approval_id: pending.id.clone(),
            decision: "deny".to_string(),
            reason: None,
            edited_query: None,
        },
    )
    .await;
    assert!(denied.is_err());

    {
        let mut sessions = state.web_active_connections.lock().unwrap();
        sessions.get_mut(&authorized_session).unwrap().clear();
        sessions
            .get_mut(&other_session)
            .unwrap()
            .insert("connection-1".to_string());
    }
    let transferred = execute(
        &runtime,
        &state,
        Some(other_session),
        AiCommand::ListPendingApprovals,
    )
    .await
    .unwrap();
    assert_eq!(transferred.as_array().map(Vec::len), Some(1));

    execute(
        &runtime,
        &state,
        Some(other_session),
        AiCommand::DecidePendingApproval {
            approval_id: pending.id.clone(),
            decision: "approve".to_string(),
            reason: Some("approved by owner".to_string()),
            edited_query: None,
        },
    )
    .await
    .unwrap();
    let decision = crate::ai_approval::read_decision_in(runtime.paths.config_dir(), &pending.id)
        .unwrap()
        .unwrap();
    assert_eq!(decision.decision, "approve");
}
