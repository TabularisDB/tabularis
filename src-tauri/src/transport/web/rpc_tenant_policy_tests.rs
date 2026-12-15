use super::*;
use crate::models::{ConnectionParams, DatabaseSelection};
use serde_json::json;

#[test]
fn classifies_core_command_categories() {
    assert_eq!(access(RpcCommand::IsDebugMode), TenantAccess::AllowSession);
    assert_eq!(
        access(RpcCommand::GetConnections),
        TenantAccess::CatalogueFiltered
    );
    assert_eq!(
        access(RpcCommand::Connection(
            ConnectionRpcCommand::GetConnectionsWithGroups
        )),
        TenantAccess::CatalogueFiltered
    );
    assert_eq!(
        access(RpcCommand::Query(QueryRpcCommand::Execute)),
        TenantAccess::ConnectionScoped(TargetShape::Standard)
    );
    assert_eq!(
        access(RpcCommand::DatabaseTransfer(
            DatabaseTransferRpcCommand::PlanTableTransfer
        )),
        TenantAccess::ConnectionScoped(TargetShape::TableTransfer)
    );
    assert_eq!(
        access(RpcCommand::Productivity(
            ProductivityRpcCommand::GetSavedQueries
        )),
        TenantAccess::DenyFailClosed
    );
    assert_eq!(
        access(RpcCommand::Notebook(NotebookRpcCommand::List)),
        TenantAccess::DenyFailClosed
    );
    assert_eq!(
        access(RpcCommand::UiState(UiStateRpcCommand::Set)),
        TenantAccess::DenyFailClosed
    );
    assert_eq!(
        access(RpcCommand::Ai(AiRpcCommand::GetProviders)),
        TenantAccess::DenyFailClosed
    );
    assert_eq!(
        access(RpcCommand::Query(QueryRpcCommand::PluginReadOnly)),
        TenantAccess::ConnectionScoped(TargetShape::Standard)
    );
    assert_eq!(
        access(RpcCommand::DatabaseTransfer(
            DatabaseTransferRpcCommand::Capabilities
        )),
        TenantAccess::ConnectionScoped(TargetShape::ConnectionOnly)
    );
    assert_eq!(
        access(RpcCommand::DatabaseTransfer(
            DatabaseTransferRpcCommand::PreviewTableImport
        )),
        TenantAccess::ConnectionScoped(TargetShape::ConnectionOnly)
    );
    assert_eq!(
        access(RpcCommand::Operational(OperationalRpcCommand::GetLogs)),
        TenantAccess::DenyFailClosed
    );
}

#[test]
fn extracts_both_endpoints_for_table_transfer() {
    let payload = json!({
        "request": {
            "sourceConnectionId": "provisioned-a",
            "sourceDatabase": "app_prod",
            "targetConnectionId": "provisioned-b",
            "targetDatabase": "billing"
        }
    });
    let targets = extract_raw_targets(TargetShape::TableTransfer, &payload).unwrap();
    assert_eq!(targets.len(), 2);
    assert_eq!(targets[0].connection_id, "provisioned-a");
    assert_eq!(targets[0].explicit_database.as_deref(), Some("app_prod"));
    assert_eq!(targets[1].connection_id, "provisioned-b");
    assert_eq!(targets[1].explicit_database.as_deref(), Some("billing"));
}

#[tokio::test]
async fn resolves_effective_database_with_override_or_default() {
    let params = ConnectionParams {
        driver: "postgres".into(),
        database: DatabaseSelection::Single("app_prod".into()),
        ..Default::default()
    };

    assert_eq!(
        resolve_effective_database(&params, None, None).await,
        Some("app_prod".into())
    );
    assert_eq!(
        resolve_effective_database(&params, Some("postgres"), None).await,
        Some("postgres".into())
    );
    assert_eq!(
        resolve_effective_database(&params, Some("  "), None).await,
        Some("app_prod".into())
    );
}
