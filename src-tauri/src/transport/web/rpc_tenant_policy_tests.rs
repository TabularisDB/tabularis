use super::*;
use crate::models::{ConnectionParams, DatabaseSelection};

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
        TenantAccess::ConnectionScoped(ScopeKind::DatabaseScoped)
    );
    assert_eq!(
        access(RpcCommand::Query(QueryRpcCommand::PluginReadOnly)),
        TenantAccess::ConnectionScoped(ScopeKind::DatabaseScoped)
    );
    assert_eq!(
        access(RpcCommand::Query(QueryRpcCommand::GetServerNow)),
        TenantAccess::ConnectionScoped(ScopeKind::ConnectionOnly)
    );
    assert_eq!(
        access(RpcCommand::Connection(
            ConnectionRpcCommand::RespondIamMfaPrompt
        )),
        TenantAccess::ConnectionScoped(ScopeKind::SessionJobOnly)
    );
    assert_eq!(
        access(RpcCommand::DatabaseTransfer(
            DatabaseTransferRpcCommand::PlanTableTransfer
        )),
        TenantAccess::ConnectionScoped(ScopeKind::DatabaseScoped)
    );
    for command in [
        DatabaseTransferRpcCommand::PlanDataCompare,
        DatabaseTransferRpcCommand::RunDataCompare,
        DatabaseTransferRpcCommand::GetDataCompareRows,
        DatabaseTransferRpcCommand::GetDataCompareRow,
        DatabaseTransferRpcCommand::BuildDataCompareScript,
    ] {
        assert_eq!(
            access(RpcCommand::DatabaseTransfer(command)),
            TenantAccess::ConnectionScoped(ScopeKind::DatabaseScoped),
            "{command:?}"
        );
    }
    for command in [
        DatabaseTransferRpcCommand::CancelDataCompare,
        DatabaseTransferRpcCommand::ReleaseDataCompare,
    ] {
        assert_eq!(
            access(RpcCommand::DatabaseTransfer(command)),
            TenantAccess::ConnectionScoped(ScopeKind::SessionJobOnly),
            "{command:?}"
        );
    }
    assert_eq!(
        access(RpcCommand::DatabaseTransfer(
            DatabaseTransferRpcCommand::Capabilities
        )),
        TenantAccess::ConnectionScoped(ScopeKind::ConnectionOnly)
    );
    assert_eq!(
        access(RpcCommand::DatabaseTransfer(
            DatabaseTransferRpcCommand::PreviewTableImport
        )),
        TenantAccess::ConnectionScoped(ScopeKind::ConnectionOnly)
    );
    assert_eq!(
        access(RpcCommand::DatabaseObject(
            DatabaseObjectRpcCommand::GetDbPrivilegeCatalog
        )),
        TenantAccess::ConnectionScoped(ScopeKind::ConnectionOnly)
    );
    assert_eq!(
        access(RpcCommand::DatabaseObject(
            DatabaseObjectRpcCommand::GetDbUsers
        )),
        TenantAccess::ConnectionScoped(ScopeKind::ConnectionOnly)
    );
    assert_eq!(
        access(RpcCommand::DatabaseObject(
            DatabaseObjectRpcCommand::ListServerSessions
        )),
        TenantAccess::ConnectionScoped(ScopeKind::ConnectionOnly)
    );
    assert_eq!(
        access(RpcCommand::DatabaseObject(
            DatabaseObjectRpcCommand::ListServerSessionWaits
        )),
        TenantAccess::ConnectionScoped(ScopeKind::ConnectionOnly)
    );
    assert_eq!(
        access(RpcCommand::Productivity(
            ProductivityRpcCommand::GetSavedQueries
        )),
        TenantAccess::ConnectionScoped(ScopeKind::ConnectionOnly)
    );
    assert_eq!(
        access(RpcCommand::Productivity(ProductivityRpcCommand::SaveQuery)),
        TenantAccess::ConnectionScoped(ScopeKind::DatabaseScoped)
    );
    assert_eq!(
        access(RpcCommand::Notebook(NotebookRpcCommand::List)),
        TenantAccess::ConnectionScoped(ScopeKind::ConnectionOnly)
    );
    assert_eq!(
        access(RpcCommand::UiState(UiStateRpcCommand::Set)),
        TenantAccess::AllowSession
    );
    assert_eq!(
        access(RpcCommand::Ai(AiRpcCommand::GetProviders)),
        TenantAccess::DenyFailClosed
    );
    assert_eq!(
        access(RpcCommand::Operational(OperationalRpcCommand::GetLogs)),
        TenantAccess::DenyFailClosed
    );
    for name in [
        "get_team_share_status",
        "setup_team_share",
        "unlock_team_share",
        "lock_team_share",
        "sync_team_share",
        "disable_team_share",
        "set_connections_shared",
    ] {
        let command = RpcCommand::parse(name).unwrap_or_else(|| panic!("{name} is not a command"));
        assert_eq!(access(command), TenantAccess::DenyFailClosed, "{name}");
    }
}

#[tokio::test]
async fn resolves_effective_database_with_override_or_default() {
    let params = ConnectionParams {
        driver: "postgres".into(),
        database: DatabaseSelection::Single("app_prod".into()),
        ..Default::default()
    };

    assert_eq!(
        resolve_effective_databases(&params, None, None).await,
        vec![Some("app_prod".into())]
    );
    assert_eq!(
        resolve_effective_databases(&params, Some("postgres"), None).await,
        vec![Some("postgres".into())]
    );
    // A non-empty override (including whitespace-only strings) is authorized verbatim
    // rather than falling back to the saved default database.
    assert_eq!(
        resolve_effective_databases(&params, Some("  "), None).await,
        vec![Some("  ".into())]
    );
    assert_eq!(
        resolve_effective_databases(&params, Some(""), None).await,
        vec![Some("app_prod".into())]
    );
}
