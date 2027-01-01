use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

mod column_stats;
mod table_query_template;
pub use column_stats::{
    restrict_column_stats, ColumnStatsParts, ColumnStatsRequest, ColumnStatsResult, ColumnTopValue,
};
pub use table_query_template::{TableQueryTemplateKind, TableQueryTemplateRequest};

/// Returns the set of group IDs that form the subtree rooted at `root_id`,
/// including the root itself. Walks `parent_id` pointers transitively so
/// any number of nesting levels is collected. The caller is expected to
/// have already verified that `root_id` exists; an unknown id yields a
/// singleton set containing just that id (which won't match any record).
pub fn collect_group_subtree(groups: &[ConnectionGroup], root_id: &str) -> HashSet<String> {
    let mut to_delete: HashSet<String> = HashSet::new();
    to_delete.insert(root_id.to_string());
    let mut changed = true;
    while changed {
        changed = false;
        for g in groups {
            if let Some(parent) = g.parent_id.as_ref() {
                if to_delete.contains(parent) && to_delete.insert(g.id.clone()) {
                    changed = true;
                }
            }
        }
    }
    to_delete
}

/// Returns the set of group IDs consisting of `leaf_ids` and all their
/// ancestors, walking `parent_id` pointers up to the roots. Unknown ids are
/// ignored. Used to prune the group list when exporting a subset of
/// connections without orphaning their group hierarchy.
pub fn collect_group_ancestors<'a>(
    groups: &[ConnectionGroup],
    leaf_ids: impl IntoIterator<Item = &'a str>,
) -> HashSet<String> {
    let parents: HashMap<&str, Option<&str>> = groups
        .iter()
        .map(|g| (g.id.as_str(), g.parent_id.as_deref()))
        .collect();
    let mut kept: HashSet<String> = HashSet::new();
    for leaf in leaf_ids {
        let mut current = Some(leaf);
        while let Some(id) = current {
            if !parents.contains_key(id) || !kept.insert(id.to_string()) {
                break;
            }
            current = parents.get(id).copied().flatten();
        }
    }
    kept
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum DatabaseSelection {
    Single(String),
    Multiple(Vec<String>),
}

impl DatabaseSelection {
    pub fn primary(&self) -> &str {
        match self {
            DatabaseSelection::Single(s) => s.as_str(),
            DatabaseSelection::Multiple(v) => v.first().map(|s| s.as_str()).unwrap_or(""),
        }
    }

    pub fn as_vec(&self) -> Vec<String> {
        match self {
            DatabaseSelection::Single(s) => {
                if s.is_empty() {
                    vec![]
                } else {
                    vec![s.clone()]
                }
            }
            DatabaseSelection::Multiple(v) => v.clone(),
        }
    }

    pub fn is_multi(&self) -> bool {
        matches!(self, DatabaseSelection::Multiple(v) if v.len() > 1)
    }
}

/// If `previous` was single-db (zero/one effective database) and `new` is multi-db
/// (two or more), return the previous single database name so callers can backfill
/// existing per-connection records (favorites, query history) that had no explicit
/// database set. Returns `None` when this is not a single→multi transition or when
/// the previous selection had no usable name.
pub fn single_db_before_multi_transition(
    previous: &DatabaseSelection,
    new: &DatabaseSelection,
) -> Option<String> {
    if previous.is_multi() || !new.is_multi() {
        return None;
    }
    previous.as_vec().into_iter().find(|s| !s.trim().is_empty())
}

impl std::fmt::Display for DatabaseSelection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.primary())
    }
}

impl Default for DatabaseSelection {
    fn default() -> Self {
        DatabaseSelection::Single(String::new())
    }
}

/// Reusable database login metadata. Passwords live in the OS keychain under
/// `{id}:profile:db`, never in this record or in `connections.json`.
#[derive(Debug, Deserialize, Serialize, Clone, PartialEq, Eq)]
pub struct CredentialProfile {
    pub id: String,
    pub name: String,
    pub username: String,
}

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq, Eq)]
pub struct SshConnection {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_type: Option<String>, // "password" or "ssh_key"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_passphrase: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_passphrase_prompt: Option<bool>,
    pub save_in_keychain: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jump_host_id: Option<String>,
    /// Id of the source that owns this profile (see [`crate::managed`]), e.g.
    /// `"team-share"` when a shared connection tunnels through it. Its secrets
    /// then come from that source instead of this machine's keychain, and
    /// never reach this file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed_by: Option<String>,
}

impl SshConnection {
    /// True when the credentials of this profile come from a managed source.
    pub fn is_managed(&self) -> bool {
        self.managed_by.is_some()
    }
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct SshConnectionInput {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth_type: String, // "password" or "ssh_key"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_passphrase: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_passphrase_prompt: Option<bool>,
    pub save_in_keychain: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jump_host_id: Option<String>,
}

/// Runtime-only hop in an expanded SSH jump-host chain (outermost first).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SshJumpHop {
    pub id: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: Option<String>,
    pub key_file: Option<String>,
    pub key_passphrase: Option<String>,
    pub allow_passphrase_prompt: Option<bool>,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct SshTestParams {
    pub host: String,
    pub port: u16,
    pub user: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_passphrase: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_passphrase_prompt: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jump_host_id: Option<String>,
    /// Id of the saved database connection whose inline SSH secrets should be
    /// used as a fallback: they live in the keychain under the DB connection
    /// id, not in the SSH connections file.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub db_connection_id: Option<String>,
    /// When set, the test emits "connection-test-progress" events tagged with
    /// this id so the caller can render a step log.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress_id: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum McpApprovalMode {
    All,
    WritesOnly,
    Off,
}

fn deserialize_mcp_approval_mode<'de, D>(
    deserializer: D,
) -> Result<Option<Option<McpApprovalMode>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::deserialize(deserializer).map(Some)
}

#[derive(Debug, Deserialize, Serialize, Clone, Default, PartialEq, Eq)]
pub struct ConnectionParams {
    pub driver: String,
    /// User-selected connection policy. Missing in older saved connections.
    #[serde(
        default,
        alias = "readOnly",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub read_only: bool,
    /// How the editor's tabs on this connection commit by default. `None`
    /// reads as auto-commit. Manual commit needs a driver that declares
    /// `capabilities.manual_commit`, and each tab can switch. Editor policy
    /// only: it is never sent to plugin drivers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transaction_mode: Option<TransactionMode>,
    /// Omit to preserve the current override on update; send null to inherit.
    /// Persisted connections omit the field when they inherit.
    #[serde(
        default,
        deserialize_with = "deserialize_mcp_approval_mode",
        skip_serializing_if = "Option::is_none"
    )]
    pub mcp_approval_mode: Option<Option<McpApprovalMode>>,
    /// MySQL compatibility opt-in. Omit on update to preserve, or send false to clear.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_skip_read_only_transaction: Option<bool>,
    pub host: Option<String>,
    pub port: Option<u16>,
    /// Absolute path of the Unix socket the database listens on, at the
    /// connection's destination — like host/port, its perspective follows the
    /// tunnel state. Without a tunnel, the drivers dial this socket on the
    /// local machine instead of host:port. With SSH, the SSH server connects
    /// to it (the tunnel forwards there instead of host:port). Ignored while
    /// a Kubernetes tunnel is enabled. Either way database TLS is disabled: a
    /// socket peer cannot negotiate it, and the path is local or SSH-encrypted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unix_socket_path: Option<String>,
    pub username: Option<String>,
    pub password: Option<String>,
    /// Response-only hint for the credential editor. Never accept it from
    /// saved files or clients as evidence of a stored password.
    #[serde(skip_deserializing, skip_serializing_if = "std::ops::Not::not")]
    pub has_inline_password: bool,
    /// Opaque driver-specific connection URI forwarded verbatim to the driver
    /// (e.g. a `mongodb+srv://` seedlist URI). Runtime only: command handlers
    /// strip it before persisting a connection, because it embeds credentials.
    #[serde(
        default,
        alias = "connectionUri",
        skip_serializing_if = "Option::is_none"
    )]
    pub connection_uri: Option<String>,
    /// True when the URI can be restored from a separate OS keychain entry.
    #[serde(
        default,
        alias = "connectionUriInKeychain",
        skip_serializing_if = "Option::is_none"
    )]
    pub connection_uri_in_keychain: Option<bool>,
    pub database: DatabaseSelection,
    /// Database a plugin driver gets as `database` while the connection selects
    /// none ("All databases"). Typed on the connection modal's Databases tab
    /// by flat multi-database plugins that declare `connection_fields.database`,
    /// such as the `namespace/database` a SurrealDB user signs in to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_database: Option<String>,
    pub ssl_mode: Option<String>,
    pub ssl_ca: Option<String>,
    pub ssl_cert: Option<String>,
    pub ssl_key: Option<String>,
    // MySQL/MariaDB: enable the mysql_clear_password (cleartext) auth plugin.
    // Required by bastions like Warpgate. Only honoured over a TLS connection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enable_cleartext_plugin: Option<bool>,
    // MySQL: whether sqlx should force the PIPES_AS_CONCAT / NO_ENGINE_SUBSTITUTION
    // sql_mode on connect. Defaults to `true` (sqlx's behavior) when unset.
    // Set to `false` for servers that reject altering sql_mode, e.g. Vitess/PlanetScale.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pipes_as_concat: Option<bool>,
    // When true, `password` is a pre-signed RDS auth token (from
    // `aws rds generate-db-auth-token`) instead of a real password.
    // Requires TLS; only meaningful for the `mysql` driver.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub use_iam_auth: Option<bool>,
    /// When true (alongside `use_iam_auth`), Tabularis runs
    /// `aws rds generate-db-auth-token` at connect time and holds the
    /// resulting token only in memory instead of expecting a manual paste.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub iam_auto_generate_token: Option<bool>,
    /// Optional AWS CLI `--profile` for RDS IAM token generation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub iam_aws_profile: Option<String>,
    /// Optional AWS CLI `--region` for RDS IAM token generation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub iam_aws_region: Option<String>,
    /// When true, prompt the user for an MFA/TOTP code before running
    /// `aws rds generate-db-auth-token` and pass it via stdin.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub iam_prompt_mfa: Option<bool>,
    // SSH Tunnel
    pub ssh_enabled: Option<bool>,
    pub ssh_connection_id: Option<String>,
    // Legacy SSH fields (for backward compatibility during migration)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_user: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_password: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_key_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_key_passphrase: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_allow_passphrase_prompt: Option<bool>,
    /// Runtime-only expanded jump-host chain (outermost first), populated from
    /// saved SSH profiles and never persisted to `connections.json`.
    #[serde(skip)]
    pub ssh_jump_chain: Vec<SshJumpHop>,
    /// Docker container on the SSH host to forward to instead of host:port.
    /// Its IP is looked up on the SSH host and followed while the tunnel
    /// runs; `port` is the port inside the container. Set either a container
    /// name or a Compose service (optionally narrowed by project).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docker_container: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docker_compose_project: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docker_compose_service: Option<String>,
    /// Network whose address to use when the container is on several.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docker_network: Option<String>,
    /// How a container on this machine is reached without SSH: `exec`
    /// (default) or `run`. See [`crate::docker_relay::RelayMode`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub docker_relay: Option<String>,
    pub save_in_keychain: Option<bool>,
    /// When set, `username` (and the DB password in the keychain) are taken
    /// from this shared [`CredentialProfile`] instead of the inline fields.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_profile_id: Option<String>,
    // Kubernetes Tunnel (mutually exclusive with SSH)
    #[serde(default)]
    pub k8s_enabled: Option<bool>,
    #[serde(default)]
    pub k8s_connection_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub k8s_context: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub k8s_namespace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub k8s_resource_type: Option<String>, // one of `k8s_tunnel::RESOURCE_TYPES`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub k8s_resource_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub k8s_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub k8s_kubectl_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub k8s_kubeconfig_path: Option<String>,
    /// Reach the cluster through the connection's SSH login: `remote` runs
    /// kubectl on the SSH host, `proxy` runs it here through a SOCKS5
    /// tunnel. See [`crate::application::tunnels::K8sSshMode`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub k8s_ssh_mode: Option<String>,
    // AWS SSM port forwarding (mutually exclusive with SSH and Kubernetes).
    // Forwards to `host`:`port` the same way the SSH tunnel does; a loopback
    // host means the managed node itself.
    #[serde(default)]
    pub ssm_enabled: Option<bool>,
    /// Managed node the session is opened against, e.g. `i-0abc...`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssm_target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssm_profile: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssm_region: Option<String>,
    /// SQL run on every new physical connection in the pool (e.g. `SET` /
    /// `set_config` for session-scoped settings such as bypassing RLS).
    /// Statements are separated by `;`. Runs per pooled connection so the
    /// setting applies to every query regardless of which connection the
    /// pool hands out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub startup_script: Option<String>,
    /// Connection pooler mode, set by the user when connecting through PgBouncer
    /// or another transaction-mode pooler. Forwarded verbatim to the driver
    /// plugin as part of `params` (the host does not interpret it). The
    /// postgresql-plugin is expected to use it to avoid its own named-statement
    /// `prepare()` calls and to surface actionable error messages for
    /// tokio-postgres's internal `typeinfo_statement` (which requires
    /// `max_prepared_statements > 0` on the pooler side for custom types);
    /// see companion issue tabularis-postgresql-plugin#157. None for direct
    /// connections.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pooler_mode: Option<String>, // "transaction" | "session" | None
    /// Seconds to wait for a new connection before failing. None or 0 keeps the
    /// driver default (the global MySQL `connectTimeout` setting, no limit on
    /// PostgreSQL). Forwarded to driver plugins as part of `params`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connect_timeout_secs: Option<u32>,
    /// Seconds a statement may run before it is cancelled on the server. None
    /// or 0 means no limit. The built-in PostgreSQL driver applies it to each
    /// statement run through `execute_query`. Driver plugins receive it in
    /// `params` and may honor it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query_timeout_secs: Option<u32>,
    /// Opaque, plugin-specific connection fields. The host does not interpret
    /// these — they are persisted verbatim and forwarded to the driver plugin
    /// as part of `params`, so plugins can carry custom connection settings
    /// (e.g. an AWS region for DynamoDB) without core schema changes.
    /// Rendered by plugins through the `connection-modal.extra_fields` slot.
    /// Absent from the JSON when empty.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub extra: HashMap<String, String>,
    /// Optional proxy override for this connection (database / SSH traffic).
    /// Absent or `inherit` falls back to the global proxy scopes.
    #[serde(
        default,
        skip_serializing_if = "crate::proxy::types::skip_optional_proxy_override"
    )]
    pub proxy: Option<crate::proxy::ProxyOverride>,
    /// Local SOCKS5 proxy the host opened through the SSH tunnel for a
    /// driver with the `socks5_proxy` capability. Set at runtime only, by
    /// tunnel resolution, which clears any value a caller sent; the driver
    /// routes every endpoint through it (e.g. all nodes of a
    /// `mongodb+srv://` cluster).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub socks5_proxy_host: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub socks5_proxy_port: Option<u16>,
    /// RFC 1929 credentials the local SOCKS5 proxy requires. Generated per
    /// tunnel; absent when the listener cannot authenticate (system `ssh -D`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub socks5_proxy_username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub socks5_proxy_password: Option<String>,
    // Connection ID for stable pooling (not persisted, set at runtime)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
}

impl ConnectionParams {
    pub(crate) fn strip_host_policy_for_plugin(&mut self) {
        self.mcp_approval_mode = None;
        self.transaction_mode = None;
        self.mcp_skip_read_only_transaction = None;
        self.iam_auto_generate_token = None;
        self.iam_aws_profile = None;
        self.iam_aws_region = None;
        self.iam_prompt_mfa = None;
    }

    pub(crate) fn normalize_saved_approval(&mut self) {
        self.mcp_approval_mode = self.mcp_approval_mode.flatten().map(Some);
    }

    pub(crate) fn normalize_saved_mcp_read_only_transaction(&mut self) {
        self.mcp_skip_read_only_transaction = (self.driver == "mysql"
            && self.mcp_skip_read_only_transaction == Some(true))
        .then_some(true);
    }

    /// The configured Unix socket path: trimmed and non-empty. Where it is
    /// dialed from depends on the tunnel state — see `unix_socket_path`.
    pub fn unix_socket_path(&self) -> Option<&str> {
        self.unix_socket_path
            .as_deref()
            .map(str::trim)
            .filter(|p| !p.is_empty())
    }

    /// The Unix socket path the drivers dial *locally*: `None` while an SSH
    /// or Kubernetes tunnel is enabled — the tunnel owns the route to the
    /// database, so the socket must not override it at the driver level.
    pub fn local_unix_socket_path(&self) -> Option<&str> {
        if self.ssh_enabled.unwrap_or(false) || self.k8s_enabled.unwrap_or(false) {
            return None;
        }
        self.unix_socket_path()
    }
}

/// How an editor tab commits its statements.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TransactionMode {
    /// Every statement commits as it runs, unless it opens a transaction.
    Auto,
    /// Statements accumulate in one transaction until Commit or Rollback.
    Manual,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum IconOverride {
    Pack { id: String },
    Emoji { value: String },
    Image { path: String },
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionAppearance {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<IconOverride>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accent_color: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct SavedConnection {
    pub id: String,
    pub name: String,
    pub params: ConnectionParams,
    /// Names of plugin-owned `extra` values stored in the OS keychain. Only
    /// the names are persisted; values are resolved into `params.extra` at
    /// runtime and are never written to the connections file.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub plugin_secret_keys: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sort_order: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detect_json_in_text_columns: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub appearance: Option<ConnectionAppearance>,
    /// Ids of [`ConnectionTag`]s attached to this connection. Unknown ids
    /// (e.g. after a partial import) are ignored by the UI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag_ids: Option<Vec<String>>,
    /// Deployment environment: `"development"`, `"staging"` or
    /// `"production"`. `None` means unclassified. Production drives the
    /// write-confirmation warning and the visual identity in the UI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<String>,
    /// Set on connections provisioned by an administrator. A missing value
    /// reads as `false`. The Web instance policy decides what the marker
    /// protects: managed-only mode protects every connection regardless of it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub managed: bool,
    /// Id of the source that owns this connection (see [`crate::managed`]),
    /// e.g. `"team-share"`. Its credentials are not in this file and not in
    /// the OS keychain: core asks that source for them, and they are only
    /// available while it can provide them. Unrelated to `managed`, which
    /// marks connections provisioned by a Web instance administrator.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed_by: Option<String>,
}

impl SavedConnection {
    /// True when the credentials of this connection come from a managed source.
    pub fn is_managed(&self) -> bool {
        self.managed_by.is_some()
    }
}

/// A user-defined colored label. Tags are purely organizational: a
/// connection can carry any number of them and they never drive behavior.
#[derive(Debug, Deserialize, Serialize, Clone, PartialEq, Eq)]
pub struct ConnectionTag {
    pub id: String,
    pub name: String,
    /// CSS hex color, e.g. `"#f97316"`.
    pub color: String,
}

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq, Eq)]
pub struct ConnectionGroup {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub collapsed: bool,
    #[serde(default)]
    pub sort_order: i32,
    /// `Some(group_id)` makes this group a child of that group; `None` is a
    /// top-level root. Cycles are rejected by the backend.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, Clone, Default)]
pub struct ConnectionsFile {
    #[serde(default)]
    pub groups: Vec<ConnectionGroup>,
    #[serde(default)]
    pub connections: Vec<SavedConnection>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<ConnectionTag>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub credential_profiles: Vec<CredentialProfile>,
}

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq, Eq)]
pub struct K8sConnection {
    pub id: String,
    pub name: String,
    pub context: String,
    pub namespace: String,
    pub resource_type: String, // one of `k8s_tunnel::RESOURCE_TYPES`
    pub resource_name: String,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kubectl_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kubeconfig_path: Option<String>,
    /// Id of the source that owns this tunnel (see [`crate::managed`]), e.g.
    /// `"team-share"` when a shared connection routes through it. Unlike an
    /// SSH profile it carries no secrets, only reachability settings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed_by: Option<String>,
}

impl K8sConnection {
    /// True when this tunnel comes from a managed source.
    pub fn is_managed(&self) -> bool {
        self.managed_by.is_some()
    }
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct K8sConnectionInput {
    pub name: String,
    pub context: String,
    pub namespace: String,
    pub resource_type: String,
    pub resource_name: String,
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kubectl_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kubeconfig_path: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct K8sTestParams {
    pub context: String,
    pub namespace: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct ExportPayload {
    pub version: i32,
    pub groups: Vec<ConnectionGroup>,
    pub connections: Vec<SavedConnection>,
    pub ssh_connections: Vec<SshConnection>,
    #[serde(default)]
    pub k8s_connections: Vec<K8sConnection>,
    #[serde(default)]
    pub tags: Vec<ConnectionTag>,
    #[serde(default)]
    pub credential_profiles: Vec<CredentialProfile>,
    /// Export-only DB passwords keyed by [`CredentialProfile::id`]. Never written
    /// to `connections.json` or duplicated on connection records.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub credential_profile_secrets: HashMap<String, String>,
    /// Export-only secret material keyed by connection id and plugin field.
    /// This remains empty for metadata-only exports and never appears in
    /// `connections.json`.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub plugin_secrets: HashMap<String, HashMap<String, String>>,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct TestConnectionRequest {
    pub params: ConnectionParams,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
    /// Per-field secret mutations. Missing keys preserve stored values,
    /// strings set values, and null explicitly clears values.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub plugin_secret_changes: HashMap<String, Option<String>>,
    /// When set, the test emits "connection-test-progress" events tagged with
    /// this id so the caller can render a live step log.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress_id: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TableInfo {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TableColumn {
    pub name: String,
    pub data_type: String,
    pub is_pk: bool,
    pub is_nullable: bool,
    pub is_auto_increment: bool,
    #[serde(default)]
    pub is_generated: bool,
    /// Left out of `SELECT *` (MySQL and MariaDB `INVISIBLE` columns), so
    /// the editor never expands `*` into it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_invisible: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub character_maximum_length: Option<u64>,
    /// Number of significant digits for numeric/decimal types (radix-10).
    /// Populated by drivers from information_schema.numeric_precision (#840).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub numeric_precision: Option<i32>,
    /// Number of digits after the decimal point for numeric/decimal types.
    /// Populated by drivers from information_schema.numeric_scale (#840).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub numeric_scale: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
    /// Full declared type with its modifiers (`varchar(255)`, `decimal(10,2)`,
    /// `int unsigned`), for display, and as the column type of Generate SQL's
    /// Create Table for the MySQL dialect. Set when it says more than
    /// `data_type`, which keeps the base name other code matches on (#1277).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub full_type: Option<String>,
    /// The column default as SQL that can go after `DEFAULT` in DDL as is
    /// (`'new'`, `CURRENT_TIMESTAMP`, `(uuid())`). `default_value` is what the
    /// server reports, which for MySQL is raw text (`new`), so the column
    /// editor uses this one to restate the default on ALTER (#271).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_sql: Option<String>,
    /// `ON UPDATE` expression of the column (MySQL `CURRENT_TIMESTAMP`), so
    /// an ALTER that restates the column keeps it (#271).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_update: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ForeignKey {
    pub name: String,
    pub column_name: String,
    pub ref_table: String,
    pub ref_column: String,
    /// Schema of the referenced table, for drivers with schemas (PostgreSQL).
    /// The referenced table can live in another schema than the source table,
    /// so callers must not qualify `ref_table` with the source schema when this
    /// is set. `None` means "same schema as the source table".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ref_schema: Option<String>,
    pub on_delete: Option<String>,
    pub on_update: Option<String>,
    /// 1-based position of this column within its (possibly composite) foreign
    /// key constraint. The backend reports one row per column of a composite FK
    /// that share the same `name`; `seq_in_fk` preserves key order so the SQL
    /// generator can group rows into one multi-column `FOREIGN KEY` clause (#840).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq_in_fk: Option<i32>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Index {
    pub name: String,
    pub column_name: String,
    pub is_unique: bool,
    pub is_primary: bool,
    pub seq_in_index: i32,
    #[serde(default)]
    pub is_expression: bool,
    /// The index covers only the rows its `WHERE` clause matches (a partial
    /// index in PostgreSQL and SQLite).
    #[serde(default)]
    pub is_partial: bool,
    /// The unique or primary-key constraint backing the index is deferrable
    /// (`pg_index.indimmediate = false` in PostgreSQL), so `ON CONFLICT`
    /// cannot infer it as an arbiter index.
    #[serde(default)]
    pub is_deferrable: bool,
    /// Prefix length in characters/bytes when the index covers only a
    /// leading prefix of the column (e.g. `UNIQUE (code(3))` in MySQL).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix_length: Option<i32>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Pagination {
    pub page: u32,
    pub page_size: u32,
    pub total_rows: Option<u64>,
    pub has_more: bool,
}

/// Where one result column comes from, as reported by the driver.
///
/// Drivers only report origins; whether a column is editable is decided by
/// the host. `schema` is `None` for engines without schemas. `table_alias` is
/// set only when the driver can report it (MySQL), so the host can tell the
/// two sides of a self-join apart. Non-SQL plugins can fill `table` with a
/// collection name and `column` with a field name.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct ColumnSource {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub table: String,
    pub column: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub table_alias: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct QueryResult {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<serde_json::Value>>,
    pub affected_rows: u64,
    #[serde(default)]
    pub truncated: bool,
    pub pagination: Option<Pagination>,
    /// Extra result sets produced by a single statement beyond the first one,
    /// e.g. a MySQL `CALL` to a stored procedure containing multiple `SELECT`s.
    /// The first result set stays in `columns` / `rows` so consumers unaware
    /// of multi-result statements keep working unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additional_results: Option<Vec<QueryResult>>,
    /// Origin of each column, aligned with `columns`. An entry is `null` for
    /// an expression or computed column. When the whole field is absent the
    /// driver does not report origins, so every column is treated as of
    /// unknown origin (read-only). Plugins that omit it keep working.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub column_sources: Option<Vec<Option<ColumnSource>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_time_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fetch_time_ms: Option<f64>,
}

/// One statement's outcome within an `execute_batch` call. Exactly one of
/// `result` / `error` is `Some` — kept as separate optionals (not a tagged
/// enum) so the TypeScript side can do `if (item.error) ... else ... item.result`
/// without a discriminated-union helper. Use [`BatchStatementResult::from_outcome`]
/// to construct so the invariant is enforced.
///
/// `execution_time_ms` is measured server-side because a batch is one
/// Tauri round-trip but the history UI wants per-statement timings.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct BatchStatementResult {
    pub result: Option<QueryResult>,
    pub error: Option<String>,
    pub execution_time_ms: Option<f64>,
}

impl BatchStatementResult {
    /// Builds a result from a started `Instant` and the outcome of executing
    /// one statement. Centralises the `Ok` / `Err` -> struct mapping that
    /// would otherwise be duplicated across every driver's `execute_batch`
    /// and the trait default.
    pub fn from_outcome(start: std::time::Instant, outcome: Result<QueryResult, String>) -> Self {
        let execution_time_ms = Some(start.elapsed().as_secs_f64() * 1000.0);
        match outcome {
            Ok(r) => Self {
                result: Some(r),
                error: None,
                execution_time_ms,
            },
            Err(e) => Self {
                result: None,
                error: Some(e),
                execution_time_ms,
            },
        }
    }
}

/// Outcome of an atomic single-connection transactional batch execution.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TransactionalBatchResult {
    pub completed_batches: usize,
    pub total_batches: usize,
    pub cancelled: bool,
    pub rollback_error: Option<String>,
    #[serde(default)]
    pub affected_rows: Option<u64>,
}

/// Raw EXPLAIN output produced by a built-in driver.
///
/// Parsing lives in the `@tabularis/explain` TypeScript package
/// (`parseRawExplain`): a driver's job ends at handing over the payload it
/// obtained — text, a JSON document, or decoded rows re-serialised as a JSON
/// array — plus the format tag naming what it is.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct RawExplainOutput {
    /// Driver id of the engine that produced the payload ("postgres", …).
    pub engine: String,
    /// Wire format tag understood by `@tabularis/explain`:
    /// `postgres-json`, `mysql-json`, `mysql-analyze-text`,
    /// `mysql-tabular-rows` or `sqlite-eqp-rows`.
    pub format: String,
    /// The untouched payload: text, a JSON document, or rows as a JSON array.
    pub payload: String,
    pub original_query: String,
}

/// What `explain_query` hands to the frontend: a raw payload for a registered
/// parser, or a plan a plugin driver already parsed. Both plugin result shapes
/// remain supported for backwards compatibility.
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ExplainQueryOutput {
    Raw { raw: RawExplainOutput },
    Plan { plan: serde_json::Value },
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TableSchema {
    pub name: String,
    pub columns: Vec<TableColumn>,
    pub foreign_keys: Vec<ForeignKey>,
}

/// Bounded schema metadata prepared by a database driver for AI features.
/// The host remains responsible for rendering this structured data into a
/// provider-agnostic prompt.
#[derive(Debug, Serialize, Deserialize)]
pub struct AiSchemaContext {
    pub tables: Vec<TableSchema>,
    pub total_table_count: usize,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct RoutineInfo {
    pub name: String,
    pub routine_type: String, // "PROCEDURE" | "FUNCTION"
    pub definition: Option<String>,
    /// The routine's argument signature, where the dialect needs one to tell
    /// two routines of the same name apart. PostgreSQL does: a name alone
    /// identifies a set of overloads rather than a routine, so every read that
    /// followed a click had to pick one of them arbitrarily (#893). Carries the
    /// output of `pg_get_function_identity_arguments`, which is what `DROP`,
    /// `ALTER` and a catalog lookup all accept. `None` where a name is enough.
    ///
    /// Skipped when it is `None`, so on the dialects that cannot overload the
    /// field is absent from the payload rather than JSON `null`. That makes the
    /// optional declaration on the TypeScript side true on the wire, instead of
    /// asking every reader to remember that it is not.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity_args: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct RoutineParameter {
    pub name: String,
    pub data_type: String,
    pub mode: String, // "IN", "OUT", "INOUT"
    pub ordinal_position: i32,
}

/// One argument for invoking a stored routine, as collected by the
/// run-routine UI. `value: None` means SQL `NULL`; `is_raw` skips string
/// quoting so numbers and expressions pass through verbatim.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct RoutineCallArg {
    pub name: String,
    pub mode: String, // "IN", "OUT", "INOUT"
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub is_raw: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ViewInfo {
    pub name: String,
    pub definition: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TriggerInfo {
    pub name: String,
    pub table_name: String,
    pub event: String,  // e.g. "INSERT", "UPDATE", "DELETE", "INSERT OR UPDATE"
    pub timing: String, // "BEFORE", "AFTER", "INSTEAD OF"
    pub definition: Option<String>,
}

fn default_true() -> bool {
    true
}

/// One database account as listed by the server (MySQL/MariaDB:
/// `mysql.user` rows, identified by the `user`@`host` pair).
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DbUserInfo {
    pub user: String,
    pub host: String,
    /// Account is locked (`ALTER USER ... ACCOUNT LOCK`); `false` when the
    /// server does not expose the flag.
    pub locked: bool,
    /// Optional login capability (PostgreSQL `rolcanlogin`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub can_login: Option<bool>,
    /// Optional superuser flag (PostgreSQL `rolsuper`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_superuser: Option<bool>,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct ServerSession {
    pub id: String,
    pub user: String,
    pub host: Option<String>,
    pub database: Option<String>,
    pub command: Option<String>,
    pub state: Option<String>,
    pub duration_ms: Option<u64>,
    pub query: Option<String>,
    #[serde(default)]
    pub is_current: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BlockingWaitsStatus {
    Available,
    Unsupported,
    InsufficientPrivileges,
    Unavailable,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct ServerSessionWait {
    pub waiting_session_id: String,
    pub blocking_session_id: String,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct ServerSessionWaitsResult {
    pub status: BlockingWaitsStatus,
    #[serde(default)]
    pub waits: Vec<ServerSessionWait>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl ServerSessionWaitsResult {
    pub fn available(waits: Vec<ServerSessionWait>) -> Self {
        Self {
            status: BlockingWaitsStatus::Available,
            waits,
            message: None,
        }
    }

    pub fn unsupported() -> Self {
        Self {
            status: BlockingWaitsStatus::Unsupported,
            waits: Vec::new(),
            message: None,
        }
    }

    pub fn insufficient_privileges(message: Option<String>) -> Self {
        Self {
            status: BlockingWaitsStatus::InsufficientPrivileges,
            waits: Vec::new(),
            message,
        }
    }

    pub fn unavailable(message: Option<String>) -> Self {
        Self {
            status: BlockingWaitsStatus::Unavailable,
            waits: Vec::new(),
            message,
        }
    }
}

/// The privilege keywords a driver accepts in `apply_db_user_privileges`,
/// split by scope. Sent to the frontend so the privilege editor renders the
/// dialect's own catalog instead of hardcoding one.
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DbPrivilegeCatalog {
    /// Privileges valid at the database scope (and also globally).
    pub database: Vec<String>,
    /// Privileges valid only at the global scope.
    pub global: Vec<String>,
    /// Privileges valid at the table scope.
    pub table: Vec<String>,
    /// Privileges valid at the schema scope (PostgreSQL).
    #[serde(default)]
    pub schema: Vec<String>,
    /// Whether accounts are scoped by `@host` (true for MySQL/MariaDB, false for PostgreSQL).
    #[serde(default = "default_true")]
    pub supports_host: bool,
}

impl Default for DbPrivilegeCatalog {
    fn default() -> Self {
        Self {
            database: Vec::new(),
            global: Vec::new(),
            table: Vec::new(),
            schema: Vec::new(),
            supports_host: true,
        }
    }
}

/// One account's privileges on one scope, parsed from the server's grant
/// metadata (MySQL: one `SHOW GRANTS` line). `database == None` is the
/// global scope (unless `schema` is `Some`); `table` requires `database`
/// (MySQL) or `schema` (PostgreSQL).
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct DbUserGrantSet {
    pub database: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub table: Option<String>,
    /// Canonical privilege keywords, `GRANT OPTION` included as an entry.
    pub privileges: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ColumnDefinition {
    pub name: String,
    pub data_type: String,
    pub is_nullable: bool,
    pub is_pk: bool,
    pub is_auto_increment: bool,
    pub default_value: Option<String>,
    /// Column description. Sent to plugins that declare `column_comments`;
    /// omitted from the payload when unset so legacy request shapes hold.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
    /// `ON UPDATE` expression to keep when a column is restated (MySQL
    /// `CHANGE` / `MODIFY`). Omitted from the payload when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_update: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DataTypeInfo {
    pub name: String,
    pub category: String,
    pub requires_length: bool,
    pub requires_precision: bool,
    pub default_length: Option<String>,
    #[serde(default)]
    pub supports_auto_increment: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requires_extension: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct DataTypeRegistry {
    pub driver: String,
    pub types: Vec<DataTypeInfo>,
}

#[cfg(test)]
mod appearance_tests {
    use super::*;

    #[test]
    fn icon_override_pack_roundtrip() {
        let v = IconOverride::Pack {
            id: "server".into(),
        };
        let s = serde_json::to_string(&v).unwrap();
        assert_eq!(s, r#"{"type":"pack","id":"server"}"#);
        let back: IconOverride = serde_json::from_str(&s).unwrap();
        assert!(matches!(back, IconOverride::Pack { id } if id == "server"));
    }

    #[test]
    fn icon_override_emoji_roundtrip() {
        let v = IconOverride::Emoji {
            value: "🐘".into()
        };
        let s = serde_json::to_string(&v).unwrap();
        assert_eq!(s, r#"{"type":"emoji","value":"🐘"}"#);
        let back: IconOverride = serde_json::from_str(&s).unwrap();
        assert!(matches!(back, IconOverride::Emoji { value } if value == "🐘"));
    }

    #[test]
    fn icon_override_image_roundtrip() {
        let v = IconOverride::Image {
            path: "connection-icons/abc.png".into(),
        };
        let s = serde_json::to_string(&v).unwrap();
        assert_eq!(s, r#"{"type":"image","path":"connection-icons/abc.png"}"#);
        let back: IconOverride = serde_json::from_str(&s).unwrap();
        assert!(matches!(back, IconOverride::Image { path } if path == "connection-icons/abc.png"));
    }

    #[test]
    fn saved_connection_without_appearance_deserializes() {
        let s = r#"{"id":"1","name":"x","params":{"driver":"mysql","database":""}}"#;
        let c: SavedConnection = serde_json::from_str(s).unwrap();
        assert!(c.appearance.is_none());
    }

    #[test]
    fn connection_appearance_with_only_color_serializes_compactly() {
        let a = ConnectionAppearance {
            icon: None,
            accent_color: Some("#ff0000".into()),
        };
        let s = serde_json::to_string(&a).unwrap();
        assert_eq!(s, r##"{"accentColor":"#ff0000"}"##);
    }

    #[test]
    fn query_result_roundtrip_with_timing() {
        let qr = QueryResult {
            columns: vec!["id".into()],
            rows: vec![vec![serde_json::json!(1)]],
            affected_rows: 0,
            truncated: false,
            pagination: None,
            additional_results: None,
            column_sources: None,
            server_time_ms: Some(12.5),
            fetch_time_ms: Some(3.2),
        };
        let s = serde_json::to_string(&qr).unwrap();
        assert!(s.contains("server_time_ms"));
        assert!(s.contains("fetch_time_ms"));
        let back: QueryResult = serde_json::from_str(&s).unwrap();
        assert_eq!(back.server_time_ms, Some(12.5));
        assert_eq!(back.fetch_time_ms, Some(3.2));
    }

    #[test]
    fn query_result_without_column_sources_omits_the_field() {
        let qr = QueryResult {
            columns: vec!["id".into()],
            rows: vec![],
            affected_rows: 0,
            truncated: false,
            pagination: None,
            additional_results: None,
            column_sources: None,
            server_time_ms: None,
            fetch_time_ms: None,
        };
        let v = serde_json::to_value(&qr).unwrap();
        assert!(v.get("column_sources").is_none());
    }

    #[test]
    fn query_result_from_a_plugin_without_column_sources_still_parses() {
        let json = r#"{"columns":["id"],"rows":[[1]],"affected_rows":0}"#;
        let qr: QueryResult = serde_json::from_str(json).unwrap();
        assert!(qr.column_sources.is_none());
    }

    #[test]
    fn query_result_column_sources_roundtrip_with_nulls_for_expressions() {
        let json = r#"{
            "columns": ["id", "name", "total"],
            "rows": [],
            "affected_rows": 0,
            "column_sources": [
                {"schema": "public", "table": "orders", "column": "id", "table_alias": "o"},
                {"table": "customers", "column": "name"},
                null
            ]
        }"#;
        let qr: QueryResult = serde_json::from_str(json).unwrap();
        let sources = qr.column_sources.as_ref().unwrap();
        assert_eq!(sources.len(), 3);
        assert_eq!(
            sources[0],
            Some(ColumnSource {
                schema: Some("public".into()),
                table: "orders".into(),
                column: "id".into(),
                table_alias: Some("o".into()),
            })
        );
        assert_eq!(sources[1].as_ref().unwrap().schema, None);
        assert_eq!(sources[2], None);

        let back = serde_json::to_value(&qr).unwrap();
        assert_eq!(
            back["column_sources"],
            serde_json::json!([
                {"schema": "public", "table": "orders", "column": "id", "table_alias": "o"},
                {"table": "customers", "column": "name"},
                null
            ])
        );
    }
}
