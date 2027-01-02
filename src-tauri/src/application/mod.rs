pub mod access_control;
// The web transport never writes skills, so only the desktop build needs this.
#[cfg(any(feature = "desktop", test))]
pub mod agent_skill;
pub mod ai;
pub mod api;
pub mod cli_access;
#[cfg(test)]
mod cli_access_tests;
pub mod connection_files;
pub mod connection_lifecycle;
pub mod connection_resolution;
pub mod connections;
pub mod data_files;
pub mod database_objects;
pub mod database_transfers;
pub mod delete_impact;
pub mod dml_preview;
pub mod file_transfers;
mod frontend_json;
pub mod generic_exports;
pub mod host_settings;
pub mod import_row_modes;
pub mod linked_folder_git;
pub mod linked_folder_search;
pub mod linked_folders;
pub mod managed_policy;
pub mod mcp_host;
pub mod metadata;
pub mod missing_database;
pub mod notebooks;
pub mod object_catalog;
pub mod operations;
mod oracle_statements;
pub mod output;
pub mod persistence;
pub mod plugin_accounts;
pub mod plugin_assets;
pub mod plugin_extensions;
pub mod plugins;
pub mod productivity;
#[cfg(test)]
mod productivity_tests;
pub mod queries;
pub mod query_jobs;
pub mod query_sessions;
pub mod read_only;
pub mod records;
pub mod result_snapshots;
pub mod routine_debug;
mod schema_changes;
pub mod schema_notes;
pub mod secret_redaction;
pub mod table_row_transfers;
pub mod table_transfers;
pub mod themes;
pub mod tunnels;
pub mod ui_state;
pub mod write_undo;
pub mod xlsx_import;

pub use access_control::{
    AccessGrant, AccessGrantKey, AccessGrantStore, AccessGrantSubject, AccessScope,
    AuthenticatedPrincipal, ConnectionAccessTarget, DatabaseCheck, GrantCommitOutcome, GrantFilter,
    GrantMutationKind, GrantSubjectType, TENANT_ACCESS_DENIED,
};
pub use api::{
    ApplicationApi, ApplicationError, ApplicationRequestContext, AuthorizationLevel, RequestLease,
    RuntimeApplicationApi,
};
pub use managed_policy::{
    ConnectionAction, ConnectionCapabilities, ConnectionPolicyMode, ManagedConnectionPolicy,
    PolicyDenial, MANAGED_CONNECTION_DENIED,
};

pub mod provisioning;
