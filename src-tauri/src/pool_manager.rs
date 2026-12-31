use crate::models::ConnectionParams;
use crate::sqlite_database::expand_sqlite_filename;
use once_cell::sync::Lazy;
use sha2::{Digest, Sha256};
use sqlx::{
    sqlite::SqliteConnectOptions, ConnectOptions, Connection, Executor, MySql, Pool, Sqlite,
};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::RwLock;

/// Walks `Error::source()` to surface the real cause, which `tokio_postgres`
/// hides behind a generic "error performing TLS handshake".
pub(crate) fn format_error_chain<E: std::error::Error + ?Sized>(err: &E) -> String {
    let mut out = err.to_string();
    let mut source = err.source();
    while let Some(cause) = source {
        out.push_str(" -> ");
        out.push_str(&cause.to_string());
        source = cause.source();
    }
    out
}

pub(crate) struct PoolEntry<T: sqlx::Database> {
    pub(crate) pool: Pool<T>,
    last_access: AtomicU64,
    mysql_session_guard: Option<Arc<MysqlPoolSessionGuard>>,
}

impl<T: sqlx::Database> PoolEntry<T> {
    pub(crate) fn new(pool: Pool<T>) -> Self {
        Self {
            pool,
            last_access: AtomicU64::new(next_access_seq()),
            mysql_session_guard: None,
        }
    }

    fn touch(&self) {
        self.last_access.store(next_access_seq(), Ordering::Relaxed);
    }

    fn last_access(&self) -> u64 {
        self.last_access.load(Ordering::Relaxed)
    }
}

impl PoolEntry<MySql> {
    fn with_mysql_session_guard(pool: Pool<MySql>, guard: Arc<MysqlPoolSessionGuard>) -> Self {
        Self {
            pool,
            last_access: AtomicU64::new(next_access_seq()),
            mysql_session_guard: Some(guard),
        }
    }
}

const MAX_DETACH_EPOCH_ENTRIES: usize = 4096;

struct PoolRegistry<T: sqlx::Database> {
    pools: HashMap<String, PoolEntry<T>>,
    detach_seq: u64,
    detach_by_scope: HashMap<(String, String), u64>,
    detach_by_connection: HashMap<String, u64>,
    min_untracked_detach_seq: u64,
}

impl<T: sqlx::Database> PoolRegistry<T> {
    fn new() -> Self {
        Self {
            pools: HashMap::new(),
            detach_seq: 0,
            detach_by_scope: HashMap::new(),
            detach_by_connection: HashMap::new(),
            min_untracked_detach_seq: 0,
        }
    }

    fn detach_seq_for(&self, tenant_hash: Option<&str>, connection_id: Option<&str>) -> u64 {
        let mut seq = self.min_untracked_detach_seq;
        if let Some(connection_id) = connection_id {
            if let Some(&conn_seq) = self.detach_by_connection.get(connection_id) {
                seq = seq.max(conn_seq);
            }
            if let Some(tenant_hash) = tenant_hash {
                if let Some(&scope_seq) = self
                    .detach_by_scope
                    .get(&(tenant_hash.to_string(), connection_id.to_string()))
                {
                    seq = seq.max(scope_seq);
                }
            }
        }
        seq
    }

    fn record_detach(&mut self, tenant_hash: Option<&str>, connection_id: Option<&str>) {
        self.detach_seq = self.detach_seq.wrapping_add(1).max(1);
        match (tenant_hash, connection_id) {
            (Some(tenant_hash), Some(connection_id)) => {
                let scope_key = (tenant_hash.to_string(), connection_id.to_string());
                if self.detach_by_scope.len() >= MAX_DETACH_EPOCH_ENTRIES
                    && !self.detach_by_scope.contains_key(&scope_key)
                {
                    self.detach_by_scope.clear();
                    self.min_untracked_detach_seq = self.detach_seq;
                }
                self.detach_by_scope.insert(scope_key, self.detach_seq);
            }
            (None, Some(connection_id)) => {
                if self.detach_by_connection.len() >= MAX_DETACH_EPOCH_ENTRIES
                    && !self.detach_by_connection.contains_key(connection_id)
                {
                    self.detach_by_connection.clear();
                    self.min_untracked_detach_seq = self.detach_seq;
                }
                self.detach_by_connection
                    .insert(connection_id.to_string(), self.detach_seq);
            }
            _ => {
                self.detach_by_scope.clear();
                self.detach_by_connection.clear();
                self.min_untracked_detach_seq = self.detach_seq;
            }
        }
    }
}

type PoolMap<T> = Arc<RwLock<PoolRegistry<T>>>;

static ACCESS_SEQ: AtomicU64 = AtomicU64::new(1);

fn next_access_seq() -> u64 {
    ACCESS_SEQ.fetch_add(1, Ordering::Relaxed)
}

/// Maximum number of tenant-scoped connection pools retained simultaneously per
/// built-in driver (`--access-scope tenant`). Least-recently-used tenant pools
/// are evicted and closed outside the registry lock when this cap is reached.
/// Unscoped (`--access-scope instance` / desktop) pools are never evicted.
pub(crate) const MAX_TENANT_POOLS_PER_DRIVER: usize = 128;

struct MysqlPoolSessionEntry {
    pool_key: String,
    session_ids: HashSet<u64>,
}

static NEXT_MYSQL_POOL_INSTANCE_ID: AtomicU64 = AtomicU64::new(1);
static MYSQL_POOL_SESSION_IDS: Lazy<std::sync::RwLock<HashMap<u64, MysqlPoolSessionEntry>>> =
    Lazy::new(|| std::sync::RwLock::new(HashMap::new()));

/// Ties a MySQL pool instance's tracked server session IDs to the lifetime of
/// its underlying `sqlx::Pool` (via `PoolOptions` closures inside `PoolInner`).
/// Detached or LRU-evicted pools keep their session IDs tracked while any
/// `Pool` clone or checked-out connection stays alive, and drop them once the
/// last handle is released.
struct MysqlPoolSessionGuard {
    pool_instance_id: u64,
}

impl MysqlPoolSessionGuard {
    fn new(pool_key: String) -> Arc<Self> {
        let pool_instance_id = NEXT_MYSQL_POOL_INSTANCE_ID.fetch_add(1, Ordering::Relaxed);
        let mut sessions = MYSQL_POOL_SESSION_IDS
            .write()
            .unwrap_or_else(|e| e.into_inner());
        sessions.insert(
            pool_instance_id,
            MysqlPoolSessionEntry {
                pool_key,
                session_ids: HashSet::new(),
            },
        );
        Arc::new(Self { pool_instance_id })
    }

    fn record_session(&self, conn_id: u64) {
        let mut sessions = MYSQL_POOL_SESSION_IDS
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = sessions.get_mut(&self.pool_instance_id) {
            entry.session_ids.insert(conn_id);
        }
    }

    fn remove_session(&self, conn_id: u64) {
        let mut sessions = MYSQL_POOL_SESSION_IDS
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = sessions.get_mut(&self.pool_instance_id) {
            entry.session_ids.remove(&conn_id);
        }
    }

    fn clear_sessions(&self) {
        let mut sessions = MYSQL_POOL_SESSION_IDS
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = sessions.get_mut(&self.pool_instance_id) {
            entry.session_ids.clear();
        }
    }
}

impl Drop for MysqlPoolSessionGuard {
    fn drop(&mut self) {
        let mut sessions = MYSQL_POOL_SESSION_IDS
            .write()
            .unwrap_or_else(|e| e.into_inner());
        sessions.remove(&self.pool_instance_id);
    }
}

static MYSQL_POOLS: Lazy<PoolMap<MySql>> = Lazy::new(|| Arc::new(RwLock::new(PoolRegistry::new())));
static SQLITE_POOLS: Lazy<PoolMap<Sqlite>> =
    Lazy::new(|| Arc::new(RwLock::new(PoolRegistry::new())));

/// Split an optional leading `tenant:<64-hex-hash>:` partition prefix from a pool key.
pub(crate) fn strip_tenant_prefix(key: &str) -> (Option<&str>, &str) {
    let Some(rest) = key.strip_prefix("tenant:") else {
        return (None, key);
    };
    let Some((hash, remainder)) = rest.split_once(':') else {
        return (None, key);
    };
    if hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        (Some(hash), remainder)
    } else {
        (None, key)
    }
}

fn active_tenant_hash() -> Option<String> {
    crate::application::access_control::current_tenant_cache_scope()
        .map(|tenant_id| crate::application::access_control::tenant_scope_hash(&tenant_id))
}

fn matches_connection_pool_key(key: &str, prefix: &str, tenant_hash: Option<&str>) -> bool {
    let (key_tenant, rest) = strip_tenant_prefix(key);
    if let Some(expected_hash) = tenant_hash {
        if key_tenant != Some(expected_hash) {
            return false;
        }
    }
    rest.strip_prefix("read_only:")
        .unwrap_or(rest)
        .starts_with(prefix)
}

pub(crate) fn evict_lru_tenant_pool<T: sqlx::Database>(
    pools: &mut HashMap<String, PoolEntry<T>>,
    max_tenant_pools: usize,
) -> Option<(String, Pool<T>)> {
    let tenant_count = pools
        .keys()
        .filter(|key| strip_tenant_prefix(key).0.is_some())
        .count();
    if tenant_count < max_tenant_pools {
        return None;
    }
    let victim_key = pools
        .iter()
        .filter(|(key, _)| strip_tenant_prefix(key).0.is_some())
        .min_by_key(|(_, entry)| entry.last_access())
        .map(|(key, _)| key.clone())?;
    pools
        .remove(&victim_key)
        .map(|entry| (victim_key, entry.pool))
}

const DEFAULT_MYSQL_CONNECT_TIMEOUT_MS: u64 = 60_000;

/// SQLite is file-based so the preflight is effectively local, but a custom
/// VFS or a path on a stalled network mount could still hang it; bound it so a
/// broken script can never wedge pool creation indefinitely.
const SQLITE_STARTUP_SCRIPT_TIMEOUT_MS: u64 = 30_000;

fn mysql_setting_value(key: &str) -> Option<serde_json::Value> {
    crate::config::get_cached_config()
        .plugins
        .and_then(|plugins| plugins.get("mysql").cloned())
        .and_then(|plugin| plugin.settings.get(key).cloned())
}

/// The session time zone the user set for MySQL, or `None` to send none and
/// keep the server's default. Not every server that speaks the MySQL protocol
/// accepts every value (Apache Doris rejects `SYSTEM`), so nothing is sent
/// unless the user asked for it.
pub(crate) fn mysql_timezone_setting() -> Option<String> {
    mysql_setting_value("timezone")
        .and_then(|value| value.as_str().map(ToOwned::to_owned))
        .filter(|value| !value.trim().is_empty())
}

fn mysql_numeric_setting(key: &str, default: u64) -> u64 {
    mysql_setting_value(key)
        .and_then(|value| {
            value
                .as_u64()
                .or_else(|| value.as_i64().and_then(|item| u64::try_from(item).ok()))
                .or_else(|| value.as_str().and_then(|item| item.parse::<u64>().ok()))
        })
        .unwrap_or(default)
}

/// The per-connection connect timeout, or None when unset or 0.
pub(crate) fn connect_timeout(params: &ConnectionParams) -> Option<Duration> {
    params
        .connect_timeout_secs
        .filter(|secs| *secs > 0)
        .map(|secs| Duration::from_secs(secs.into()))
}

/// The per-connection query timeout, or None when unset or 0.
pub(crate) fn query_timeout(params: &ConnectionParams) -> Option<Duration> {
    params
        .query_timeout_secs
        .filter(|secs| *secs > 0)
        .map(|secs| Duration::from_secs(secs.into()))
}

/// Runs a connection attempt, failing once the connection's connect timeout
/// passes. Without one, the attempt runs unbounded as before.
pub(crate) async fn with_connect_timeout<T>(
    params: &ConnectionParams,
    attempt: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    match connect_timeout(params) {
        Some(timeout) => tokio::time::timeout(timeout, attempt)
            .await
            .map_err(|_| format!("Connection timed out after {} s", timeout.as_secs()))?,
        None => attempt.await,
    }
}

/// The MySQL connect timeout: the connection's own value, else the global
/// `connectTimeout` setting.
pub(crate) fn mysql_connect_timeout(params: &ConnectionParams) -> Duration {
    connect_timeout(params).unwrap_or_else(|| {
        Duration::from_millis(mysql_numeric_setting(
            "connectTimeout",
            DEFAULT_MYSQL_CONNECT_TIMEOUT_MS,
        ))
    })
}

/// MySQL `ssl_mode` values produced by the connection form, the JDBC URL
/// importer, and connection importers. Importers store libpq spellings
/// (`verify-ca`, `verify-full`, `require`, `prefer`) on MySQL connections
/// as well. The #614 migration leaves the MySQL spellings in place.
const MYSQL_ACCEPTED_SSL_MODES: &[&str] = &[
    "disabled",
    "disable",
    "preferred",
    "prefer",
    "required",
    "require",
    "verify_ca",
    "verify-ca",
    "verify_identity",
    "verify-full",
    "verify-identity",
];

fn unknown_ssl_mode_message(value: &str, accepted: &[&str]) -> String {
    format!(
        "Unknown SSL mode \"{value}\". Accepted values: {}.",
        accepted.join(", ")
    )
}

fn normalized_ssl_mode(value: &str) -> String {
    value.trim().to_ascii_lowercase()
}

/// Empty or whitespace-only `ssl_mode` from the connection form is treated as unset.
fn non_empty_ssl_mode(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty())
}

fn parse_mysql_ssl_mode(raw: &str) -> Result<sqlx::mysql::MySqlSslMode, String> {
    use sqlx::mysql::MySqlSslMode;
    match normalized_ssl_mode(raw).as_str() {
        "disabled" | "disable" => Ok(MySqlSslMode::Disabled),
        "preferred" | "prefer" => Ok(MySqlSslMode::Preferred),
        "required" | "require" => Ok(MySqlSslMode::Required),
        "verify_ca" | "verify-ca" => Ok(MySqlSslMode::VerifyCa),
        "verify_identity" | "verify-full" | "verify-identity" => Ok(MySqlSslMode::VerifyIdentity),
        _ => Err(unknown_ssl_mode_message(raw, MYSQL_ACCEPTED_SSL_MODES)),
    }
}

/// Stable pool key: uses `connection_id` when present (saved connections),
/// else `host:port:database` (ad-hoc). The TLS/iam tuple is appended so
/// different SSL settings of the same connection get separate pools.
pub(crate) fn build_connection_key(
    params: &ConnectionParams,
    connection_id: Option<&str>,
) -> String {
    let tls_key = match params.driver.as_str() {
        "mysql" => Some(format!(
            // `clear` keeps cleartext and non-cleartext connections to the same
            // host in separate pools — they authenticate differently. `pipes`
            // likewise separates pools that force sql_mode from those that don't.
            // `iam` likewise separates RDS-IAM-token connections (which use the
            // cleartext plugin) from regular password auth.
            // The raw ssl_mode is kept as written. `build_mysql_options` rejects
            // unknown values, so they must not collapse onto the unset default
            // and share a pool with a connection that skips verification.
            "ssl:{}:{}:{}:{}:clear:{}:pipes:{}:iam:{}",
            non_empty_ssl_mode(params.ssl_mode.as_deref()).unwrap_or("default"),
            params.ssl_ca.as_deref().unwrap_or(""),
            params.ssl_cert.as_deref().unwrap_or(""),
            params.ssl_key.as_deref().unwrap_or(""),
            params.enable_cleartext_plugin.unwrap_or(false),
            params.pipes_as_concat.unwrap_or(true),
            if params.use_iam_auth.unwrap_or(false) {
                "true"
            } else {
                "false"
            }
        )),
        _ => None,
    };

    let base_key = if let Some(conn_id) = connection_id {
        format!("{}:conn:{}:{}", params.driver, conn_id, params.database)
    } else {
        // Fall back to host:port:user:database for ad-hoc connections (no saved
        // id). The username is essential: bastions like Warpgate multiplex many
        // targets behind a single host:port and pick the backend from the
        // username, so without it two different targets would share one pool and
        // serve each other's databases.
        // A local socket replaces host:port as the endpoint, so it must key the
        // pool the same way host:port does.
        let endpoint = match params.local_unix_socket_path() {
            Some(socket) => format!("socket:{socket}"),
            None => format!(
                "{}:{}",
                params.host.as_deref().unwrap_or("localhost"),
                params.port.unwrap_or(0)
            ),
        };
        format!(
            "{}:{}:{}:{}",
            params.driver,
            endpoint,
            params.username.as_deref().unwrap_or(""),
            params.database
        )
    };

    let key = if let Some(tls_key) = tls_key {
        format!("{base_key}:{tls_key}")
    } else {
        base_key
    };

    // A protected connection must never borrow an ordinary physical session.
    // Writable connections retain their existing keys.
    let key = if params.read_only {
        format!("read_only:{key}")
    } else {
        key
    };

    // Fold the startup script into the key so editing it forces a fresh pool
    // (whose new connections run the new script) instead of silently reusing
    // the cached pool keyed only by connection_id. Hashed to keep the key
    // bounded; only present when a script is set, so script-free connections
    // keep their existing keys.
    let key = match startup_script(params) {
        Some(script) => {
            let digest = Sha256::digest(script.as_bytes());
            format!("{key}:startup:{digest:x}")
        }
        None => key,
    };

    // Same for the connect timeout: the pool applies it when it is built.
    let key = match connect_timeout(params) {
        Some(timeout) => format!("{key}:connect_timeout:{}", timeout.as_secs()),
        None => key,
    };

    // Auto-generated AWS RDS IAM tokens expire every 15 minutes and are scoped
    // per session. Fold a digest of the active token into the MySQL pool key so
    // each freshly minted token opens its own pool without retiring another
    // session's warm pool or reusing a pool built on an expired token.
    let key = if crate::rds_iam_auth::is_auto_generate_enabled(params) {
        if let Some(token) = params.password.as_deref().filter(|t| !t.is_empty()) {
            let digest = Sha256::digest(token.as_bytes());
            format!("{key}:iam_token:{digest:x}")
        } else {
            key
        }
    } else {
        key
    };

    // In `--access-scope tenant`, partition pool keys by the active tenant ID so
    // two tenants sharing a provisioned connection never share pooled server
    // connections or session state. In `--access-scope instance` and desktop
    // contexts, `active_tenant_hash()` is `None` and the key is unchanged.
    match active_tenant_hash() {
        Some(hash) => format!("tenant:{hash}:{key}"),
        None => key,
    }
}

pub(crate) fn build_mysql_options(
    params: &ConnectionParams,
    override_db: Option<&str>,
) -> Result<sqlx::mysql::MySqlConnectOptions, String> {
    use sqlx::mysql::{MySqlConnectOptions, MySqlSslMode};

    let username = params.username.as_deref().unwrap_or_default();
    let password = params.password.as_deref().unwrap_or_default();
    let host = params.host.as_deref().unwrap_or("localhost");
    let port = params.port.unwrap_or(3306);
    let database = override_db.unwrap_or_else(|| params.database.primary());
    let timezone = mysql_timezone_setting();
    // A local Unix socket replaces host:port (`None` while a tunnel is enabled:
    // the tunnel owns the route then, see `local_unix_socket_path`).
    let local_socket = params.local_unix_socket_path();

    if local_socket.is_some() {
        if cfg!(windows) {
            return Err("Unix socket connections are not supported on Windows. \
                 Connect with host and port instead."
                .to_string());
        }
        if params.use_iam_auth.unwrap_or(false) {
            return Err(
                "AWS IAM authentication requires a TLS connection to RDS and \
                 cannot be used over a Unix socket."
                    .to_string(),
            );
        }
    }

    // ssl_mode: user-selected, with auto-escalation to VerifyCa when an ssl_ca
    // is supplied under Required/Preferred. sqlx-mysql only forwards the CA
    // bundle to the TLS connector for VerifyCa/VerifyIdentity, so on macOS the
    // system keychain handles verification for the weaker modes and rejects
    // the regional RDS root CAs with an opaque handshake error.
    let has_user_ca = params
        .ssl_ca
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    // Unset keeps the historical default (`required`): encrypted, certificate
    // not verified. An unrecognised value is an error — it must not silently
    // fall back to that default.
    // TLS cannot be negotiated over a local Unix socket (and the traffic never
    // leaves the machine): the TCP default `required` would fail the handshake
    // there, so a socket connection forces it off and ignores the SSL files.
    let mut ssl_mode = if local_socket.is_some() {
        MySqlSslMode::Disabled
    } else {
        parse_mysql_ssl_mode(non_empty_ssl_mode(params.ssl_mode.as_deref()).unwrap_or("required"))?
    };
    // Auto-escalate Required/Preferred + ssl_ca to VerifyCa only for IAM
    // connections. For IAM the chain must be validated because the
    // pre-signed RDS auth token only travels safely over a verified
    // channel. For non-IAM connections Required/Preferred already give
    // an encrypted link; silently turning that into VerifyCa would
    // break users whose CA bundle is partial or whose server chain
    // the system trust store happens to know.
    if params.use_iam_auth.unwrap_or(false)
        && has_user_ca
        && matches!(ssl_mode, MySqlSslMode::Required | MySqlSslMode::Preferred)
    {
        ssl_mode = MySqlSslMode::VerifyCa;
    }

    // AWS RDS IAM auth: `password` carries the pre-signed RDS auth token
    // (from `aws rds generate-db-auth-token`), sent cleartext via
    // mysql_clear_password over TLS. Refuse to send it unencrypted.
    if params.use_iam_auth.unwrap_or(false) {
        if matches!(ssl_mode, MySqlSslMode::Disabled) {
            return Err(
                "AWS IAM authentication requires a TLS/SSL mode to be enabled \
                 (Required, Verify CA, or Verify Identity). Refusing to send \
                 the RDS auth token over an unencrypted connection."
                    .to_string(),
            );
        }
        // Preferred is opportunistic TLS: sqlx tries the upgrade and silently
        // falls back to plaintext if the handshake fails, while IAM forces
        // enable_cleartext_plugin(true) which would then send the pre-signed
        // token over the wire in the clear. Force-upgrade to Required so the
        // TLS link is guaranteed.
        if matches!(ssl_mode, MySqlSslMode::Preferred) {
            ssl_mode = MySqlSslMode::Required;
        }
        // Empty token is rejected unconditionally: manual IAM connections
        // never read from the keychain (tokens are 15-minute pre-signed RDS
        // auth tokens), while auto-generated IAM connections inject their
        // in-memory session token before reaching this builder.
        if password.is_empty() {
            return Err(
                "AWS IAM authentication is enabled but the password field is \
                 empty. Paste the output of `aws rds generate-db-auth-token` \
                 into the password field."
                    .to_string(),
            );
        }
    }

    log::info!(
        "build_mysql_options: driver=mysql host={host} port={port} socket={:?} \
         ssl_mode_param={:?} ssl_ca_present={} effective_ssl_mode={:?} \
         iam_auth={} password_len={}",
        local_socket,
        params.ssl_mode,
        has_user_ca,
        ssl_mode,
        params.use_iam_auth.unwrap_or(false),
        password.len(),
    );

    let options = match local_socket {
        Some(socket) => MySqlConnectOptions::new().socket(socket),
        None => MySqlConnectOptions::new().host(host).port(port),
    };
    let mut options = options
        .username(username)
        .timezone(timezone)
        .ssl_mode(ssl_mode);

    // Skip `.database(...)` when empty: an empty database means "connect with
    // no default schema" (all-databases connections), while passing "" in the
    // handshake makes the server reject with "Unknown database ''".
    if !database.is_empty() {
        options = options.database(database);
    }

    // Skip `.password(...)` when the password is empty: an empty string is
    // stamped by sqlx as "user pressed Enter", which the server rejects with
    // "Access denied (using password: YES)".
    if !password.is_empty() {
        options = options.password(password);
    }

    if local_socket.is_none() {
        if let Some(ca) = &params.ssl_ca {
            options = options.ssl_ca(ca);
        }
        if let Some(cert) = &params.ssl_cert {
            options = options.ssl_client_cert(cert);
        }
        if let Some(key) = &params.ssl_key {
            options = options.ssl_client_key(key);
        }
    }

    // Optionally enable the mysql_clear_password (cleartext) auth plugin, used by
    // bastions like Warpgate. Cleartext credentials must never be sent over an
    // unencrypted link, so require a TLS mode that actually guarantees
    // encryption. `Preferred` only attempts TLS and silently falls back to
    // plaintext, so it is rejected alongside `Disabled`. A local Unix socket is
    // exempt: its traffic never crosses a network link.
    if params.enable_cleartext_plugin.unwrap_or(false) {
        if local_socket.is_none()
            && !matches!(
                ssl_mode,
                MySqlSslMode::Required | MySqlSslMode::VerifyCa | MySqlSslMode::VerifyIdentity
            )
        {
            return Err(
                "Cleartext password plugin requires an enforced TLS/SSL mode \
                (Required, Verify CA, or Verify Identity). Preferred is not enough \
                because it can silently fall back to an unencrypted connection. \
                Refusing to send the password in cleartext."
                    .to_string(),
            );
        }
        options = options.enable_cleartext_plugin(true);
    }

    // By default sqlx forces `SET sql_mode=(... ',PIPES_AS_CONCAT,NO_ENGINE_SUBSTITUTION')`
    // on every connection. Vitess/PlanetScale reject altering these modes, so allow
    // opting out per connection. When disabled, no `SET sql_mode` is issued at all.
    let force_sql_mode = params.pipes_as_concat.unwrap_or(true);
    options = options
        .pipes_as_concat(force_sql_mode)
        .no_engine_substitution(force_sql_mode);

    // IAM auth: the server announces `mysql_clear_password` and rejects the
    // handshake with "mysql_cleartext_plugin disabled" unless the client
    // opts in. Safe because the token only travels over the TLS link above.
    if params.use_iam_auth.unwrap_or(false) {
        options = options.enable_cleartext_plugin(true);
    }

    Ok(options)
}

pub(crate) async fn mysql_pool_session_ids(params: &ConnectionParams) -> HashSet<u64> {
    let sessions = MYSQL_POOL_SESSION_IDS
        .read()
        .unwrap_or_else(|e| e.into_inner());
    let tenant_hash = active_tenant_hash();
    if let Some(conn_id) = params.connection_id.as_deref() {
        let prefix = connection_pool_prefix("mysql", conn_id);
        sessions
            .values()
            .filter(|entry| {
                matches_connection_pool_key(&entry.pool_key, &prefix, tenant_hash.as_deref())
            })
            .flat_map(|entry| entry.session_ids.iter().copied())
            .collect()
    } else {
        let base_key = build_connection_key(params, None);
        let override_prefix = format!("{base_key}:");
        sessions
            .values()
            .filter(|entry| {
                entry.pool_key == base_key || entry.pool_key.starts_with(&override_prefix)
            })
            .flat_map(|entry| entry.session_ids.iter().copied())
            .collect()
    }
}

pub(crate) async fn remove_mysql_pool_session_ids(
    params: &ConnectionParams,
    stale_ids: &HashSet<u64>,
) {
    if stale_ids.is_empty() {
        return;
    }
    let mut sessions = MYSQL_POOL_SESSION_IDS
        .write()
        .unwrap_or_else(|e| e.into_inner());
    let tenant_hash = active_tenant_hash();
    if let Some(conn_id) = params.connection_id.as_deref() {
        let prefix = connection_pool_prefix("mysql", conn_id);
        for entry in sessions.values_mut() {
            if matches_connection_pool_key(&entry.pool_key, &prefix, tenant_hash.as_deref()) {
                entry.session_ids.retain(|id| !stale_ids.contains(id));
            }
        }
    } else {
        let base_key = build_connection_key(params, None);
        let override_prefix = format!("{base_key}:");
        for entry in sessions.values_mut() {
            if entry.pool_key == base_key || entry.pool_key.starts_with(&override_prefix) {
                entry.session_ids.retain(|id| !stale_ids.contains(id));
            }
        }
    }
}

/// Build MySQL options, run the optional startup-script preflight, and open the
/// pool with the connect timeout applied. Factored out so the auto-fallback path
/// can retry with a different sql_mode by simply calling it again with adjusted
/// params. Returns the error message on failure so callers can inspect it for an
/// auto-fallback retry.
async fn build_and_connect_mysql_pool(
    pool_key: &str,
    params: &ConnectionParams,
    override_db: Option<&str>,
    connect_timeout: Duration,
    script: Option<&str>,
) -> Result<(Pool<MySql>, Arc<MysqlPoolSessionGuard>), String> {
    let options = build_mysql_options(params, override_db)?;
    let script = if params.read_only { None } else { script };

    // Validate the startup script up front so a broken script fails fast with a
    // clearly attributed error (see `run_mysql_startup_script`). This uses the
    // same `options`, so a server that rejects the forced sql_mode surfaces the
    // error here too and the caller's auto-fallback path can catch it.
    if let Some(script) = script {
        tokio::time::timeout(connect_timeout, run_mysql_startup_script(&options, script))
            .await
            .map_err(|_| {
                format!(
                    "Timed out running MySQL startup script after {} ms",
                    connect_timeout.as_millis()
                )
            })??;
    }

    let read_only = params.read_only;
    let script = script.map(str::to_owned);
    let session_guard = MysqlPoolSessionGuard::new(pool_key.to_owned());
    let acquire_guard = Arc::clone(&session_guard);
    let connect_guard = Arc::clone(&session_guard);
    let pool_options = sqlx::mysql::MySqlPoolOptions::new()
        .max_connections(10)
        // The pool's own test pings every connection it hands out: a round
        // trip in front of every statement. `mysql_connection_usable` asks
        // the socket instead, and pings only a connection that sat idle.
        .test_before_acquire(false)
        .before_acquire(move |conn, meta| {
            let guard = Arc::clone(&acquire_guard);
            Box::pin(async move {
                let conn_id = u64::from(conn.handshake_connection_id());
                let res = mysql_connection_usable(conn, meta.idle_for).await;
                if !matches!(res, Ok(true)) {
                    guard.remove_session(conn_id);
                }
                res
            })
        })
        .after_connect(move |conn, _meta| {
            let script = script.clone();
            let guard = Arc::clone(&connect_guard);
            Box::pin(async move {
                if read_only {
                    conn.execute("SET SESSION TRANSACTION READ ONLY").await?;
                }
                if let Some(script) = script {
                    conn.execute(script.as_str()).await?;
                }
                let conn_id = u64::from(conn.handshake_connection_id());
                guard.record_session(conn_id);
                Ok(())
            })
        });

    let pool = tokio::time::timeout(connect_timeout, pool_options.connect_with(options))
        .await
        .map_err(|_| {
            format!(
                "Timed out creating MySQL connection pool after {} ms",
                connect_timeout.as_millis()
            )
        })?
        .map_err(|e| e.to_string())?;
    Ok((pool, session_guard))
}

/// How long a pooled MySQL connection may sit idle and still be handed out
/// without a ping. A connection the server closed is found without one (see
/// [`mysql_connection_usable`]); the ping is for the connection that a
/// firewall or a network change dropped without a word, which takes idle time.
pub(crate) const MYSQL_PING_AFTER_IDLE: Duration = Duration::from_secs(30);

/// Whether an idle time calls for a ping before the connection is used.
pub(crate) fn mysql_idle_needs_ping(idle_for: Duration) -> bool {
    idle_for >= MYSQL_PING_AFTER_IDLE
}

/// Decides whether the pool may hand out an idle MySQL connection. `false`
/// has it closed and another one tried; so does a failed ping.
///
/// A server that hung up shows on the socket at once, with no round trip.
/// A connection used in the last [`MYSQL_PING_AFTER_IDLE`] goes out as it
/// is: the pool pinged it when it came back.
async fn mysql_connection_usable(
    conn: &mut sqlx::MySqlConnection,
    idle_for: Duration,
) -> Result<bool, sqlx::Error> {
    use sqlx::Connection as _;
    if conn.server_hung_up() {
        return Ok(false);
    }
    if mysql_idle_needs_ping(idle_for) {
        conn.ping().await?;
    }
    Ok(true)
}

/// Whether a connection error means the server refuses sqlx's forced sql_mode
/// (`PIPES_AS_CONCAT` / `NO_ENGINE_SUBSTITUTION`), as Vitess/PlanetScale do.
pub(crate) fn is_pipes_as_concat_unsupported(err: &str) -> bool {
    let err = err.to_ascii_lowercase();
    err.contains("pipes_as_concat") || err.contains("no_engine_substitution")
}

fn build_sqlite_connectoptions(params: &ConnectionParams) -> SqliteConnectOptions {
    let options =
        SqliteConnectOptions::new().filename(expand_sqlite_filename(params.database.primary()));
    if params.read_only {
        options.read_only(true).pragma("query_only", "ON")
    } else {
        options
    }
}

/// Return the connection's startup script if it is set and not blank.
/// Whitespace-only scripts are treated as absent so the per-connection
/// hook is skipped entirely rather than issuing an empty query.
fn startup_script(params: &ConnectionParams) -> Option<String> {
    if params.read_only {
        return None;
    }
    params
        .startup_script
        .as_ref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

#[cfg(test)]
#[path = "pool_manager/read_only_tests.rs"]
mod read_only_tests;

/// Format a startup-script execution failure so the surfaced error clearly
/// names the startup script as the cause, instead of reading like a bad host
/// or wrong credentials.
fn startup_script_error(err: impl std::fmt::Display) -> String {
    format!("Startup script failed: {err}")
}

fn startup_script_timeout_error(timeout: Duration) -> String {
    format!(
        "Timed out running startup script after {} ms",
        timeout.as_millis()
    )
}

/// Validate the startup script on a throwaway connection so a broken script
/// fails fast with a clearly attributed error, **without** applying its side
/// effects. The statements run inside a transaction that is rolled back, so a
/// side-effecting script (`INSERT`, counters, …) is not executed twice on the
/// first pooled connection — the per-connection hooks (`after_connect`/
/// `post_create`) remain the single place the script actually takes effect.
///
/// This preflight exists only for early, well-labelled failures: sqlx swallows
/// `after_connect` errors and retries until the acquire timeout, which would
/// otherwise report a misleading "pool timed out". A failure to open the
/// connection is returned verbatim so genuine connectivity problems are not
/// mislabelled as startup-script errors.
async fn run_mysql_startup_script(
    options: &sqlx::mysql::MySqlConnectOptions,
    script: &str,
) -> Result<(), String> {
    let mut conn = options.connect().await.map_err(|e| e.to_string())?;
    let outcome: Result<(), sqlx::Error> = async {
        let mut tx = conn.begin().await?;
        tx.execute(script).await?;
        tx.rollback().await
    }
    .await;
    let _ = conn.close().await;
    outcome.map_err(startup_script_error)
}

/// SQLite counterpart to [`run_mysql_startup_script`].
async fn run_sqlite_startup_script(
    options: &SqliteConnectOptions,
    script: &str,
) -> Result<(), String> {
    let mut conn = options.connect().await.map_err(|e| e.to_string())?;
    let outcome: Result<(), sqlx::Error> = async {
        let mut tx = conn.begin().await?;
        tx.execute(script).await?;
        tx.rollback().await
    }
    .await;
    let _ = conn.close().await;
    outcome.map_err(startup_script_error)
}

pub async fn get_mysql_pool(params: &ConnectionParams) -> Result<Pool<MySql>, String> {
    let connection_id = params.connection_id.as_deref();
    get_mysql_pool_with_id(params, connection_id).await
}

pub async fn get_mysql_pool_with_id(
    params: &ConnectionParams,
    connection_id: Option<&str>,
) -> Result<Pool<MySql>, String> {
    get_mysql_pool_for_database_with_id(params, None, connection_id).await
}

pub async fn get_mysql_pool_for_database(
    params: &ConnectionParams,
    override_db: Option<&str>,
) -> Result<Pool<MySql>, String> {
    let connection_id = params.connection_id.as_deref();
    get_mysql_pool_for_database_with_id(params, override_db, connection_id).await
}

pub(crate) async fn reopen_mysql_pool_if_allowed<F>(
    params: &ConnectionParams,
    connection_id: Option<&str>,
    allow_publish: F,
) -> Result<bool, String>
where
    F: Fn() -> bool,
{
    let (pool, published) =
        get_mysql_pool_for_database_with_id_inner(params, None, connection_id, &allow_publish)
            .await?;
    if !published {
        pool.close().await;
    }
    Ok(published)
}

async fn get_mysql_pool_for_database_with_id(
    params: &ConnectionParams,
    override_db: Option<&str>,
    connection_id: Option<&str>,
) -> Result<Pool<MySql>, String> {
    let (pool, _) =
        get_mysql_pool_for_database_with_id_inner(params, override_db, connection_id, &|| true)
            .await?;
    Ok(pool)
}

async fn get_mysql_pool_for_database_with_id_inner<F>(
    params: &ConnectionParams,
    override_db: Option<&str>,
    connection_id: Option<&str>,
    allow_publish: &F,
) -> Result<(Pool<MySql>, bool), String>
where
    F: Fn() -> bool,
{
    let key = if let Some(db) = override_db {
        format!("{}:{}", build_connection_key(params, connection_id), db)
    } else {
        build_connection_key(params, connection_id)
    };
    let tenant_hash = strip_tenant_prefix(&key).0.map(str::to_owned);

    // Try to get existing pool
    let started_detach_seq = {
        let reg = MYSQL_POOLS.read().await;
        if let Some(entry) = reg.pools.get(&key) {
            entry.touch();
            log::debug!(
                "Using existing MySQL connection pool for: {} (key: {})",
                override_db.unwrap_or_else(|| params.database.primary()),
                key
            );
            return Ok((entry.pool.clone(), true));
        }
        reg.detach_seq_for(tenant_hash.as_deref(), connection_id)
    };

    // Create new pool
    log::info!(
        "Creating new MySQL connection pool for: {}@{:?} (key: {})",
        params.username.as_deref().unwrap_or("unknown"),
        params.host,
        key
    );
    // sqlx-mysql is built with `tls-rustls-ring-native-roots`: rustls with the
    // ring provider and the OS trust store. It relies on the process-level
    // CryptoProvider that `install_process_prerequisites` installs at startup.
    let connect_timeout = mysql_connect_timeout(params);
    let script = startup_script(params);

    let (pool, session_guard) = match build_and_connect_mysql_pool(
        &key,
        params,
        override_db,
        connect_timeout,
        script.as_deref(),
    )
    .await
    {
        Ok(created) => created,
        // Auto mode (`pipes_as_concat` unset): the first attempt forces the
        // sql_mode like sqlx does by default. Vitess/PlanetScale reject that, so
        // transparently retry without it — matching how native MySQL clients
        // (TablePlus, DataGrip) "just work" against PlanetScale.
        Err(e) if params.pipes_as_concat.is_none() && is_pipes_as_concat_unsupported(&e) => {
            log::warn!(
                "Server rejected the PIPES_AS_CONCAT sql_mode; retrying without it (Vitess/PlanetScale): {e}"
            );
            let mut fallback = params.clone();
            fallback.pipes_as_concat = Some(false);
            build_and_connect_mysql_pool(
                &key,
                &fallback,
                override_db,
                connect_timeout,
                script.as_deref(),
            )
            .await
            .map_err(|e| {
                log::error!("Failed to create MySQL connection pool: {}", e);
                e
            })?
        }
        Err(e) => {
            log::error!("Failed to create MySQL connection pool: {}", e);
            return Err(e);
        }
    };

    log::info!(
        "MySQL connection pool created successfully for: {} (key: {})",
        override_db.unwrap_or_else(|| params.database.primary()),
        key
    );

    // Store pool (evicting LRU tenant pool when tenant pool cap is reached).
    // Detach the evicted cache handle without calling `.close().await` so any
    // active operation still holding a cloned `Pool` handle can finish cleanly;
    // `sqlx::Pool` closes idle connections automatically when its last clone drops.
    // Session IDs stay tied to the evicted pool's `MysqlPoolSessionGuard` until
    // its last handle drops.
    let (published, evicted) = {
        let mut reg = MYSQL_POOLS.write().await;
        let detached = tenant_hash.is_some()
            && reg.detach_seq_for(tenant_hash.as_deref(), connection_id) != started_detach_seq;
        if detached || !allow_publish() {
            (false, None)
        } else {
            let evicted = if strip_tenant_prefix(&key).0.is_some() && !reg.pools.contains_key(&key)
            {
                evict_lru_tenant_pool(&mut reg.pools, MAX_TENANT_POOLS_PER_DRIVER)
            } else {
                None
            };
            reg.pools.insert(
                key,
                PoolEntry::with_mysql_session_guard(pool.clone(), session_guard),
            );
            (true, evicted)
        }
    };
    if let Some((evicted_key, evicted_pool)) = evicted {
        log::info!("Detaching LRU-evicted tenant MySQL pool (key: {evicted_key})");
        drop(evicted_pool);
    }

    Ok((pool, published))
}

pub async fn get_sqlite_pool(params: &ConnectionParams) -> Result<Pool<Sqlite>, String> {
    let connection_id = params.connection_id.as_deref();
    get_sqlite_pool_with_id(params, connection_id).await
}

pub async fn get_sqlite_pool_with_id(
    params: &ConnectionParams,
    connection_id: Option<&str>,
) -> Result<Pool<Sqlite>, String> {
    let (pool, _) = get_sqlite_pool_with_id_inner(params, connection_id, &|| true).await?;
    Ok(pool)
}

pub(crate) async fn reopen_sqlite_pool_if_allowed<F>(
    params: &ConnectionParams,
    connection_id: Option<&str>,
    allow_publish: F,
) -> Result<bool, String>
where
    F: Fn() -> bool,
{
    let (pool, published) =
        get_sqlite_pool_with_id_inner(params, connection_id, &allow_publish).await?;
    if !published {
        pool.close().await;
    }
    Ok(published)
}

async fn get_sqlite_pool_with_id_inner<F>(
    params: &ConnectionParams,
    connection_id: Option<&str>,
    allow_publish: &F,
) -> Result<(Pool<Sqlite>, bool), String>
where
    F: Fn() -> bool,
{
    let key = build_connection_key(params, connection_id);
    let tenant_hash = strip_tenant_prefix(&key).0.map(str::to_owned);

    // Try to get existing pool
    let started_detach_seq = {
        let reg = SQLITE_POOLS.read().await;
        if let Some(entry) = reg.pools.get(&key) {
            entry.touch();
            log::debug!(
                "Using existing SQLite connection pool for: {} (key: {})",
                params.database,
                key
            );
            return Ok((entry.pool.clone(), true));
        }
        reg.detach_seq_for(tenant_hash.as_deref(), connection_id)
    };

    // Create new pool
    log::info!(
        "Creating new SQLite connection pool for database: {} (key: {})",
        params.database,
        key
    );
    let options = build_sqlite_connectoptions(params);
    let mut pool_options = sqlx::sqlite::SqlitePoolOptions::new().max_connections(5); // SQLite has lower concurrency needs
    if let Some(script) = startup_script(params) {
        let timeout = Duration::from_millis(SQLITE_STARTUP_SCRIPT_TIMEOUT_MS);
        tokio::time::timeout(timeout, run_sqlite_startup_script(&options, &script))
            .await
            .map_err(|_| {
                format!(
                    "Timed out running SQLite startup script after {} ms",
                    timeout.as_millis()
                )
            })??;
        pool_options = pool_options.after_connect(move |conn, _meta| {
            let script = script.clone();
            Box::pin(async move {
                conn.execute(script.as_str()).await?;
                Ok(())
            })
        });
    }
    let pool = pool_options.connect_with(options).await.map_err(|e| {
        log::error!("Failed to create SQLite connection pool: {}", e);
        e.to_string()
    })?;

    #[cfg(test)]
    if let Some(conn_id) = connection_id {
        wait_for_sqlite_publish_hook(conn_id).await;
    }

    log::info!(
        "SQLite connection pool created successfully for: {} (key: {})",
        params.database,
        key
    );

    // Store pool (evicting LRU tenant pool when tenant pool cap is reached).
    // Detach the evicted cache handle without calling `.close().await` so any
    // active operation still holding a cloned `Pool` handle can finish cleanly;
    // `sqlx::Pool` closes idle connections automatically when its last clone drops.
    let (published, evicted) = {
        let mut reg = SQLITE_POOLS.write().await;
        let detached = tenant_hash.is_some()
            && reg.detach_seq_for(tenant_hash.as_deref(), connection_id) != started_detach_seq;
        if detached || !allow_publish() {
            (false, None)
        } else {
            let evicted = if strip_tenant_prefix(&key).0.is_some() && !reg.pools.contains_key(&key)
            {
                evict_lru_tenant_pool(&mut reg.pools, MAX_TENANT_POOLS_PER_DRIVER)
            } else {
                None
            };
            reg.pools.insert(key, PoolEntry::new(pool.clone()));
            (true, evicted)
        }
    };
    if let Some((evicted_key, evicted_pool)) = evicted {
        log::info!("Detaching LRU-evicted tenant SQLite pool (key: {evicted_key})");
        drop(evicted_pool);
    }

    Ok((pool, published))
}

/// Check whether a connection pool exists for the given params without creating one.
pub async fn has_pool(params: &ConnectionParams, connection_id: Option<&str>) -> bool {
    has_pool_for_database(params, None, connection_id).await
}

/// Check whether a connection pool exists for the given params and database without creating one.
pub async fn has_pool_for_database(
    params: &ConnectionParams,
    override_db: Option<&str>,
    connection_id: Option<&str>,
) -> bool {
    let key = if let Some(db) = override_db {
        format!("{}:{}", build_connection_key(params, connection_id), db)
    } else {
        build_connection_key(params, connection_id)
    };
    match params.driver.as_str() {
        "mysql" => MYSQL_POOLS.read().await.pools.contains_key(&key),
        "sqlite" => SQLITE_POOLS.read().await.pools.contains_key(&key),
        _ => false,
    }
}

/// Close a specific connection pool
pub async fn close_pool(params: &ConnectionParams) {
    let connection_id = params.connection_id.as_deref();
    close_pool_with_id(params, connection_id).await;
}

/// Close a specific connection pool by connection_id
pub async fn close_pool_with_id(params: &ConnectionParams, connection_id: Option<&str>) {
    let key = build_connection_key(params, connection_id);

    match params.driver.as_str() {
        "mysql" => {
            let removed = MYSQL_POOLS.write().await.pools.remove(&key);
            if let Some(entry) = removed {
                log::info!(
                    "Closing MySQL connection pool for: {} (key: {})",
                    params.database,
                    key
                );
                entry.close_pool().await;
                log::info!(
                    "MySQL connection pool closed for: {} (key: {})",
                    params.database,
                    key
                );
            }
        }
        "sqlite" => {
            let removed = SQLITE_POOLS.write().await.pools.remove(&key);
            if let Some(entry) = removed {
                log::info!(
                    "Closing SQLite connection pool for: {} (key: {})",
                    params.database,
                    key
                );
                entry.close_pool().await;
                log::info!(
                    "SQLite connection pool closed for: {} (key: {})",
                    params.database,
                    key
                );
            }
        }
        _ => {}
    }
}

/// How long a pruned database's pool may spend in `Pool::close` before the
/// caller moves on. A connection still checked out keeps `close` waiting;
/// the pool has already left the map, and the close finishes in the
/// background once that connection returns. Matches the health check's
/// pool-close bound.
const PRUNED_POOL_CLOSE_LIMIT: Duration = Duration::from_secs(5);

/// Close the pool that was opened for `database` on this connection.
///
/// The primary pool is keyed by the selection's primary name. A per-database
/// override pool is that key plus `:{database}`. Other databases on a
/// multi-database connection keep their pools.
///
/// Pools are taken out of the map under the write lock and closed only after
/// that lock is released, so one checked-out connection cannot block every
/// other pool operation.
pub async fn close_database_pool(params: &ConnectionParams, database: &str) {
    let connection_id = params.connection_id.as_deref();
    let close_primary = params.database.primary() == database;
    let primary_key = build_connection_key(params, connection_id);
    let override_key = format!("{primary_key}:{database}");
    let read_only_key = {
        let mut ro = params.clone();
        ro.read_only = true;
        format!("{}:{database}", build_connection_key(&ro, connection_id))
    };

    match params.driver.as_str() {
        "mysql" => {
            let removed = {
                let mut reg = MYSQL_POOLS.write().await;
                take_database_pools(
                    &mut reg.pools,
                    close_primary,
                    &primary_key,
                    &override_key,
                    &read_only_key,
                )
            };
            finish_pool_close("MySQL", async move {
                for entry in removed {
                    entry.close_pool().await;
                }
            })
            .await;
        }
        "sqlite" => {
            let removed = {
                let mut reg = SQLITE_POOLS.write().await;
                take_database_pools(
                    &mut reg.pools,
                    close_primary,
                    &primary_key,
                    &override_key,
                    &read_only_key,
                )
            };
            finish_pool_close("SQLite", async move {
                for entry in removed {
                    entry.close_pool().await;
                }
            })
            .await;
        }
        _ => {}
    }
}

pub(crate) fn take_database_pools<P>(
    pools: &mut HashMap<String, P>,
    close_primary: bool,
    primary_key: &str,
    override_key: &str,
    read_only_key: &str,
) -> Vec<P> {
    let mut removed = Vec::new();
    if close_primary {
        if let Some(pool) = pools.remove(primary_key) {
            removed.push(pool);
        }
    }
    if let Some(pool) = pools.remove(override_key) {
        removed.push(pool);
    }
    if let Some(pool) = pools.remove(read_only_key) {
        removed.push(pool);
    }
    removed
}

async fn finish_pool_close(
    label: &str,
    close: impl std::future::Future<Output = ()> + Send + 'static,
) {
    let close = tokio::spawn(close);
    if tokio::time::timeout(PRUNED_POOL_CLOSE_LIMIT, close)
        .await
        .is_err()
    {
        log::warn!(
            "{label} database pool is still closing; a checked-out connection has not been returned"
        );
    }
}

/// Pool-key prefix matching every pool created for a saved connection, across
/// every database it has browsed. `build_connection_key` embeds the database
/// (and TLS/startup-script suffixes) after `{driver}:conn:{id}:`, so a plain
/// `starts_with` against this prefix selects all of a connection's pools — the
/// primary one and any per-database overrides. The trailing `:` separates the
/// id from the database segment, so a connection whose id is a prefix of
/// another (`conn-1` vs `conn-10`) never matches the other's pools.
pub(crate) fn connection_pool_prefix(driver: &str, connection_id: &str) -> String {
    format!("{driver}:conn:{connection_id}:")
}

/// Remove every matching entry, including both the isolated `read_only:`
/// namespace and any `tenant:<hash>:` partitions. The pools are collected under
/// a short-lived write lock and closed by the caller after the lock is released,
/// so closing N pools never blocks other pool access.
pub(crate) fn remove_pools_with_prefix<P>(
    pools: &mut HashMap<String, P>,
    prefix: &str,
) -> Vec<(String, P)> {
    remove_pools_matching(pools, prefix, None)
}

pub(crate) fn remove_pools_matching<P>(
    pools: &mut HashMap<String, P>,
    prefix: &str,
    tenant_hash: Option<&str>,
) -> Vec<(String, P)> {
    let keys: Vec<String> = pools
        .keys()
        .filter(|k| matches_connection_pool_key(k, prefix, tenant_hash))
        .cloned()
        .collect();
    keys.into_iter()
        .filter_map(|k| pools.remove(&k).map(|pool| (k, pool)))
        .collect()
}

/// Close a pool, abstracting over the async `sqlx::Pool::close` so the
/// remove/close/log loop can be shared across drivers.
trait PoolClose {
    async fn close_pool(&self);
}

impl PoolClose for PoolEntry<MySql> {
    async fn close_pool(&self) {
        self.pool.close().await;
        if let Some(guard) = &self.mysql_session_guard {
            guard.clear_sessions();
        }
    }
}

impl PoolClose for PoolEntry<Sqlite> {
    async fn close_pool(&self) {
        self.pool.close().await;
    }
}

/// Remove every pool keyed under `prefix` (optionally restricted to one
/// `tenant_hash`) from `pools`, then close each one after releasing the write
/// lock — so closing N pools never blocks other pool access. Each close is
/// wrapped in a matching log/close/log pair, like [`close_pool_with_id`].
async fn close_pools_matching<T: sqlx::Database>(
    pools: &PoolMap<T>,
    prefix: &str,
    tenant_hash: Option<&str>,
    connection_id: Option<&str>,
    label: &str,
) where
    PoolEntry<T>: PoolClose,
{
    let removed = {
        let mut reg = pools.write().await;
        reg.record_detach(tenant_hash, connection_id);
        remove_pools_matching(&mut reg.pools, prefix, tenant_hash)
    };
    for (key, pool) in removed {
        log::info!("Closing {label} connection pool (key: {key})");
        pool.close_pool().await;
        log::info!("{label} connection pool closed (key: {key})");
    }
}

/// Close the writable pools of a saved connection and leave its `read_only:`
/// pools in place. A temporary write grant uses the writable key and has to
/// drop that session when it ends.
pub async fn close_writable_pools_for_connection_id(driver: &str, connection_id: &str) {
    let prefix = connection_pool_prefix(driver, connection_id);
    match driver {
        "mysql" => close_writable_pools(&MYSQL_POOLS, &prefix, "MySQL").await,
        "sqlite" => close_writable_pools(&SQLITE_POOLS, &prefix, "SQLite").await,
        _ => {}
    }
}

async fn close_writable_pools<T: sqlx::Database>(pools: &PoolMap<T>, prefix: &str, label: &str)
where
    PoolEntry<T>: PoolClose,
{
    let removed = {
        let mut reg = pools.write().await;
        let keys: Vec<String> = reg
            .pools
            .keys()
            .filter(|key| strip_tenant_prefix(key).1.starts_with(prefix))
            .cloned()
            .collect();
        keys.into_iter()
            .filter_map(|key| reg.pools.remove(&key).map(|pool| (key, pool)))
            .collect::<Vec<_>>()
    };
    for (key, pool) in removed {
        log::info!("Closing writable {label} connection pool (key: {key})");
        pool.close_pool().await;
        log::info!("Writable {label} connection pool closed (key: {key})");
    }
}

/// Close every pool belonging to a saved connection across all scopes (instance
/// and every tenant partition), including per-database override pools.
pub async fn close_pools_for_connection_id(driver: &str, connection_id: &str) {
    let prefix = connection_pool_prefix(driver, connection_id);

    match driver {
        "mysql" => {
            close_pools_matching(&MYSQL_POOLS, &prefix, None, Some(connection_id), "MySQL").await
        }
        "sqlite" => {
            close_pools_matching(&SQLITE_POOLS, &prefix, None, Some(connection_id), "SQLite").await
        }
        _ => {}
    }
}

/// Close only the pools belonging to `(tenant_id, connection_id)` for `driver`,
/// leaving every other tenant's pools untouched.
pub async fn close_pools_for_tenant_connection(driver: &str, tenant_id: &str, connection_id: &str) {
    let prefix = connection_pool_prefix(driver, connection_id);
    let tenant_hash = crate::application::access_control::tenant_scope_hash(tenant_id);

    match driver {
        "mysql" => {
            close_pools_matching(
                &MYSQL_POOLS,
                &prefix,
                Some(&tenant_hash),
                Some(connection_id),
                "MySQL",
            )
            .await;
        }
        "sqlite" => {
            close_pools_matching(
                &SQLITE_POOLS,
                &prefix,
                Some(&tenant_hash),
                Some(connection_id),
                "SQLite",
            )
            .await
        }
        _ => {}
    }
}

/// Detach every built-in driver pool (MySQL and SQLite) belonging to
/// `(tenant_id, connection_id)` without calling `.close().await`.
///
/// Removing the registry entries ensures subsequent lookups open fresh pools
/// while any still-authorized request that already obtained a `Pool` handle
/// before concurrent grant narrowing can still acquire a connection without
/// hitting a transient `PoolClosed` error. Once all live clones drop, `sqlx`
/// closes the underlying connections automatically and drops the MySQL
/// session-ID guard.
pub async fn detach_all_pools_for_tenant_connection(tenant_id: &str, connection_id: &str) {
    let tenant_hash = crate::application::access_control::tenant_scope_hash(tenant_id);
    let mysql_prefix = connection_pool_prefix("mysql", connection_id);
    let sqlite_prefix = connection_pool_prefix("sqlite", connection_id);

    let detached_mysql = {
        let mut reg = MYSQL_POOLS.write().await;
        reg.record_detach(Some(&tenant_hash), Some(connection_id));
        remove_pools_matching(&mut reg.pools, &mysql_prefix, Some(&tenant_hash))
    };
    for (key, entry) in detached_mysql {
        log::info!("Detaching tenant MySQL connection pool (key: {key})");
        drop(entry);
    }

    let detached_sqlite = {
        let mut reg = SQLITE_POOLS.write().await;
        reg.record_detach(Some(&tenant_hash), Some(connection_id));
        remove_pools_matching(&mut reg.pools, &sqlite_prefix, Some(&tenant_hash))
    };
    for (key, entry) in detached_sqlite {
        log::info!("Detaching tenant SQLite connection pool (key: {key})");
        drop(entry);
    }
}

/// Like [`close_pools_for_connection_id`], but waits at most `limit` for the
/// pools to close. The pools leave the registry at once either way, so a new
/// pool can be opened for the connection. A pool with a connection still
/// checked out finishes closing in the background once it is returned.
/// Returns false when `limit` passed first.
pub async fn close_pools_for_connection_id_within(
    driver: &str,
    connection_id: &str,
    limit: std::time::Duration,
) -> bool {
    let driver = driver.to_string();
    let connection_id = connection_id.to_string();
    let close =
        tokio::spawn(async move { close_pools_for_connection_id(&driver, &connection_id).await });
    tokio::time::timeout(limit, close).await.is_ok()
}

/// Closes only the MySQL pools for `connection_id` in the exact `tenant_hash`
/// partition (`Some(hash)` for a tenant scope, `None` for desktop/instance
/// scope) whose key carries the SHA-256 digest of `token`. Used when an
/// auto-generated RDS IAM token is refreshed so expired-token pools do not
/// linger without disturbing other tenants or web sessions that hold their own
/// tokens for the same connection.
///
/// Returns the number of pools removed from the registry.
pub async fn close_mysql_pools_for_iam_token(
    connection_id: &str,
    token: &str,
    tenant_hash: Option<&str>,
) -> usize {
    if token.is_empty() {
        return 0;
    }
    let prefix = connection_pool_prefix("mysql", connection_id);
    let digest = Sha256::digest(token.as_bytes());
    let token_suffix = format!(":iam_token:{digest:x}");
    let matches_key = |key: &str| {
        let (key_tenant, _) = strip_tenant_prefix(key);
        key_tenant == tenant_hash
            && matches_connection_pool_key(key, &prefix, tenant_hash)
            && key.ends_with(&token_suffix)
    };

    let removed: Vec<(String, PoolEntry<MySql>)> = {
        let mut reg = MYSQL_POOLS.write().await;
        let keys: Vec<String> = reg
            .pools
            .keys()
            .filter(|k| matches_key(k))
            .cloned()
            .collect();
        let removed: Vec<(String, PoolEntry<MySql>)> = keys
            .into_iter()
            .filter_map(|k| reg.pools.remove(&k).map(|entry| (k, entry)))
            .collect();
        if !removed.is_empty() {
            crate::rds_iam_auth::global_cache().mark_retired_old_pool(connection_id, token);
        }
        removed
    };
    let count = removed.len();
    for (key, entry) in removed {
        log::info!("Closing expired-token MySQL pool (key: {key})");
        entry.close_pool().await;
    }
    count
}

/// Close all connection pools (useful on app shutdown)
pub async fn close_all_pools() {
    {
        let mut reg = MYSQL_POOLS.write().await;
        reg.record_detach(None, None);
        for (_, entry) in reg.pools.drain() {
            entry.close_pool().await;
        }
    }
    {
        let mut reg = SQLITE_POOLS.write().await;
        reg.record_detach(None, None);
        for (_, entry) in reg.pools.drain() {
            entry.close_pool().await;
        }
    }
}

#[cfg(test)]
pub(crate) async fn sqlite_pool_count_for_tenant_test(
    tenant_id: &str,
    connection_id: &str,
) -> usize {
    let prefix = connection_pool_prefix("sqlite", connection_id);
    let tenant_hash = crate::application::access_control::tenant_scope_hash(tenant_id);
    SQLITE_POOLS
        .read()
        .await
        .pools
        .keys()
        .filter(|key| matches_connection_pool_key(key, &prefix, Some(&tenant_hash)))
        .count()
}

#[cfg(test)]
struct SqlitePublishHook {
    reached: tokio::sync::oneshot::Sender<()>,
    release: tokio::sync::oneshot::Receiver<()>,
}

#[cfg(test)]
static SQLITE_PUBLISH_HOOKS: Lazy<std::sync::Mutex<HashMap<String, SqlitePublishHook>>> =
    Lazy::new(|| std::sync::Mutex::new(HashMap::new()));

#[cfg(test)]
pub(crate) struct SqlitePublishHookHandle {
    pub reached: tokio::sync::oneshot::Receiver<()>,
    pub release: tokio::sync::oneshot::Sender<()>,
}

#[cfg(test)]
pub(crate) fn install_sqlite_publish_hook(connection_id: &str) -> SqlitePublishHookHandle {
    let (reached_tx, reached_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = tokio::sync::oneshot::channel();
    SQLITE_PUBLISH_HOOKS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(
            connection_id.to_string(),
            SqlitePublishHook {
                reached: reached_tx,
                release: release_rx,
            },
        );
    SqlitePublishHookHandle {
        reached: reached_rx,
        release: release_tx,
    }
}

#[cfg(test)]
async fn wait_for_sqlite_publish_hook(connection_id: &str) {
    let hook = SQLITE_PUBLISH_HOOKS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(connection_id);
    if let Some(hook) = hook {
        let _ = hook.reached.send(());
        let _ = hook.release.await;
    }
}

#[cfg(test)]
pub(crate) async fn register_lazy_mysql_pool_for_session_test(
    params: &ConnectionParams,
    connection_id: Option<&str>,
    session_ids: &[u64],
) -> Pool<MySql> {
    let key = build_connection_key(params, connection_id);
    let options = build_mysql_options(params, None).expect("valid mysql test options");
    let guard = MysqlPoolSessionGuard::new(key.clone());
    for &id in session_ids {
        guard.record_session(id);
    }
    let hook_guard = Arc::clone(&guard);
    let pool = sqlx::mysql::MySqlPoolOptions::new()
        .max_connections(1)
        .idle_timeout(None)
        .max_lifetime(None)
        .after_connect(move |_conn, _meta| {
            let _keep = Arc::clone(&hook_guard);
            Box::pin(async move { Ok(()) })
        })
        .connect_lazy_with(options);
    let mut reg = MYSQL_POOLS.write().await;
    reg.pools.insert(
        key,
        PoolEntry::with_mysql_session_guard(pool.clone(), guard),
    );
    pool
}

#[cfg(test)]
pub(crate) async fn evict_mysql_pool_for_session_test(
    connection_id: &str,
    max_tenant_pools: usize,
) -> Option<(String, Pool<MySql>)> {
    let prefix = connection_pool_prefix("mysql", connection_id);
    let mut reg = MYSQL_POOLS.write().await;
    let matching_keys: Vec<String> = reg
        .pools
        .keys()
        .filter(|key| matches_connection_pool_key(key, &prefix, None))
        .cloned()
        .collect();
    let mut local: HashMap<String, PoolEntry<MySql>> = matching_keys
        .into_iter()
        .filter_map(|key| reg.pools.remove(&key).map(|entry| (key, entry)))
        .collect();
    let evicted = evict_lru_tenant_pool(&mut local, max_tenant_pools);
    reg.pools.extend(local);
    evicted
}
