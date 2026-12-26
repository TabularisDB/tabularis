use crate::application::access_control::AuthenticatedPrincipal;
use serde_json::Value;

pub trait RuntimeEvents: Send + Sync {
    fn emit(&self, event: &str, payload: Value) -> Result<(), String>;

    fn emit_to(&self, _session_id: uuid::Uuid, event: &str, payload: Value) -> Result<(), String> {
        self.emit(event, payload)
    }

    fn emit_to_principal(
        &self,
        _principal: &AuthenticatedPrincipal,
        event: &str,
        payload: Value,
    ) -> Result<(), String> {
        self.emit(event, payload)
    }
}

#[derive(Default)]
pub struct NoopRuntimeEvents;

impl RuntimeEvents for NoopRuntimeEvents {
    fn emit(&self, _event: &str, _payload: Value) -> Result<(), String> {
        Ok(())
    }
}
