use super::{
    auth::{
        LocalSessionSecurity, LocalSessionSecurityConfig, RemoteAuthentication,
        RemoteSessionSecurityConfig, CSRF_HEADER_NAME, PROXY_GROUPS_HEADER_NAME,
        PROXY_SECRET_HEADER_NAME, PROXY_TENANT_HEADER_NAME, PROXY_USER_HEADER_NAME,
        SESSION_COOKIE_NAME,
    },
    events::WebEventBus,
    provisioning::ProvisioningToken,
    server,
};
use crate::application::{
    access_control::TenantHookPoint, AccessScope, ApplicationApi, AuthorizationLevel,
    ManagedConnectionPolicy, RuntimeApplicationApi, TENANT_ACCESS_DENIED,
};
use crate::drivers::driver_trait::{DatabaseDriver, DriverCapabilities, PluginManifest};
use crate::models::{
    ConnectionParams, DataTypeInfo, ForeignKey, Index, QueryResult, RoutineInfo, RoutineParameter,
    TableColumn, TableInfo, TableSchema, ViewInfo,
};
use crate::runtime::events::NoopRuntimeEvents;
use crate::runtime::paths::FixedRuntimePaths;
use crate::runtime::secrets::RuntimeSecrets;
use crate::runtime::state::ApplicationState;
use crate::runtime::RuntimeContext;
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::oneshot;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

const PROVISIONING_TOKEN: &str = "tenant-test-provisioning-token-0123456789abcdef";
const PROXY_SECRET: &str = "tenant-test-proxy-shared-secret-0123456789abcdef";

#[derive(Default)]
struct MemorySecrets(Mutex<HashMap<String, String>>);

impl RuntimeSecrets for MemorySecrets {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        Ok(self.0.lock().unwrap().get(account).cloned())
    }
    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        self.0
            .lock()
            .unwrap()
            .insert(account.to_string(), secret.to_string());
        Ok(())
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        self.0.lock().unwrap().remove(account);
        Ok(())
    }
}

#[derive(Clone, Debug)]
struct RecordedCall {
    database: String,
    query: String,
    session_key: Option<String>,
}

#[derive(Clone)]
struct FakeTenantDriver {
    manifest: PluginManifest,
    calls: Arc<Mutex<Vec<RecordedCall>>>,
    released_sessions: Arc<Mutex<Vec<String>>>,
    active_sessions: Arc<Mutex<HashSet<String>>>,
}

impl FakeTenantDriver {
    fn new(id: &str, schemas: bool) -> Self {
        let mut manifest = crate::drivers::mysql::MysqlDriver::new().manifest().clone();
        manifest.id = id.to_string();
        manifest.name = id.to_string();
        manifest.is_builtin = false;
        manifest.capabilities.schemas = schemas;
        Self {
            manifest,
            calls: Arc::new(Mutex::new(Vec::new())),
            released_sessions: Arc::new(Mutex::new(Vec::new())),
            active_sessions: Arc::new(Mutex::new(HashSet::new())),
        }
    }

    fn calls(&self) -> Vec<RecordedCall> {
        self.calls.lock().unwrap().clone()
    }

    fn released_sessions(&self) -> Vec<String> {
        self.released_sessions.lock().unwrap().clone()
    }

    fn active_sessions(&self) -> HashSet<String> {
        self.active_sessions.lock().unwrap().clone()
    }
}

#[async_trait]
impl DatabaseDriver for FakeTenantDriver {
    fn manifest(&self) -> &PluginManifest {
        &self.manifest
    }

    fn get_data_types(&self) -> Vec<DataTypeInfo> {
        Vec::new()
    }

    fn build_connection_url(&self, params: &ConnectionParams) -> Result<String, String> {
        Ok(format!(
            "{}://{}",
            self.manifest.id,
            params.database.primary()
        ))
    }

    async fn ping(&self, _params: &ConnectionParams) -> Result<(), String> {
        Ok(())
    }

    async fn test_connection(&self, _params: &ConnectionParams) -> Result<(), String> {
        Ok(())
    }

    async fn get_databases(&self, _params: &ConnectionParams) -> Result<Vec<String>, String> {
        Ok(vec![
            "app_prod".into(),
            "reporting".into(),
            "postgres".into(),
        ])
    }

    async fn get_schemas(&self, _params: &ConnectionParams) -> Result<Vec<String>, String> {
        Ok(vec!["public".into()])
    }

    async fn get_tables(
        &self,
        params: &ConnectionParams,
        schema: Option<&str>,
    ) -> Result<Vec<TableInfo>, String> {
        self.calls.lock().unwrap().push(RecordedCall {
            database: params.database.primary().to_string(),
            query: format!("get_tables:{:?}", schema),
            session_key: None,
        });
        Ok(vec![TableInfo {
            name: "users".into(),
            comment: None,
        }])
    }

    async fn get_columns(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _schema: Option<&str>,
    ) -> Result<Vec<TableColumn>, String> {
        Ok(Vec::new())
    }

    async fn get_foreign_keys(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _schema: Option<&str>,
    ) -> Result<Vec<ForeignKey>, String> {
        Ok(Vec::new())
    }

    async fn get_indexes(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _schema: Option<&str>,
    ) -> Result<Vec<Index>, String> {
        Ok(Vec::new())
    }

    async fn get_views(
        &self,
        _params: &ConnectionParams,
        _schema: Option<&str>,
    ) -> Result<Vec<ViewInfo>, String> {
        Ok(Vec::new())
    }

    async fn get_view_definition(
        &self,
        _params: &ConnectionParams,
        _view_name: &str,
        _schema: Option<&str>,
    ) -> Result<String, String> {
        Ok(String::new())
    }

    async fn get_view_columns(
        &self,
        _params: &ConnectionParams,
        _view_name: &str,
        _schema: Option<&str>,
    ) -> Result<Vec<TableColumn>, String> {
        Ok(Vec::new())
    }

    async fn create_view(
        &self,
        _params: &ConnectionParams,
        _view_name: &str,
        _definition: &str,
        _schema: Option<&str>,
    ) -> Result<(), String> {
        Ok(())
    }

    async fn alter_view(
        &self,
        _params: &ConnectionParams,
        _view_name: &str,
        _definition: &str,
        _schema: Option<&str>,
    ) -> Result<(), String> {
        Ok(())
    }

    async fn drop_view(
        &self,
        _params: &ConnectionParams,
        _view_name: &str,
        _schema: Option<&str>,
    ) -> Result<(), String> {
        Ok(())
    }

    async fn get_routines(
        &self,
        _params: &ConnectionParams,
        _schema: Option<&str>,
    ) -> Result<Vec<RoutineInfo>, String> {
        Ok(Vec::new())
    }

    async fn get_routine_parameters(
        &self,
        _params: &ConnectionParams,
        _routine_name: &str,
        _schema: Option<&str>,
        _identity_args: Option<&str>,
    ) -> Result<Vec<RoutineParameter>, String> {
        Ok(Vec::new())
    }

    async fn get_routine_definition(
        &self,
        _params: &ConnectionParams,
        _routine_name: &str,
        _routine_type: &str,
        _schema: Option<&str>,
        _identity_args: Option<&str>,
    ) -> Result<String, String> {
        Ok(String::new())
    }

    async fn execute_query(
        &self,
        params: &ConnectionParams,
        query: &str,
        _limit: Option<u32>,
        _page: u32,
        _schema: Option<&str>,
    ) -> Result<QueryResult, String> {
        self.calls.lock().unwrap().push(RecordedCall {
            database: params.database.primary().to_string(),
            query: query.to_string(),
            session_key: None,
        });
        Ok(QueryResult {
            columns: vec!["ok".into()],
            rows: vec![vec![json!(1)]],
            affected_rows: 0,
            truncated: false,
            pagination: None,
            additional_results: None,
            column_sources: None,
            fetch_time_ms: None,
            server_time_ms: None,
        })
    }

    async fn execute_query_in_session(
        &self,
        params: &ConnectionParams,
        query: &str,
        _limit: Option<u32>,
        _page: u32,
        _schema: Option<&str>,
        session: Option<crate::drivers::driver_trait::QuerySession<'_>>,
    ) -> Result<(QueryResult, bool), String> {
        let session_id = session.map(|session| session.id);
        let in_tx = if let Some(sid) = session_id {
            self.active_sessions.lock().unwrap().insert(sid.to_string());
            true
        } else {
            false
        };
        self.calls.lock().unwrap().push(RecordedCall {
            database: params.database.primary().to_string(),
            query: query.to_string(),
            session_key: session_id.map(str::to_string),
        });
        Ok((
            QueryResult {
                columns: vec!["ok".into()],
                rows: vec![vec![json!(1)]],
                affected_rows: 0,
                truncated: false,
                pagination: None,
                additional_results: None,
                column_sources: None,
                fetch_time_ms: None,
                server_time_ms: None,
            },
            in_tx,
        ))
    }

    async fn session_in_transaction(&self, session_id: &str) -> Option<bool> {
        Some(self.active_sessions.lock().unwrap().contains(session_id))
    }

    async fn release_session(&self, session_id: &str) {
        self.active_sessions.lock().unwrap().remove(session_id);
        self.released_sessions
            .lock()
            .unwrap()
            .push(session_id.to_string());
    }

    async fn insert_record(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _data: HashMap<String, Value>,
        _schema: Option<&str>,
        _max_blob_size: u64,
    ) -> Result<u64, String> {
        Ok(1)
    }

    async fn update_record(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _pk_map: &HashMap<String, Value>,
        _col_name: &str,
        _new_val: Value,
        _schema: Option<&str>,
        _max_blob_size: u64,
    ) -> Result<u64, String> {
        Ok(1)
    }

    async fn delete_record(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _pk_map: &HashMap<String, Value>,
        _schema: Option<&str>,
    ) -> Result<u64, String> {
        Ok(1)
    }

    async fn get_schema_snapshot(
        &self,
        _params: &ConnectionParams,
        _schema: Option<&str>,
    ) -> Result<Vec<TableSchema>, String> {
        Ok(Vec::new())
    }

    async fn get_all_columns_batch(
        &self,
        _params: &ConnectionParams,
        _schema: Option<&str>,
    ) -> Result<HashMap<String, Vec<TableColumn>>, String> {
        Ok(HashMap::new())
    }

    async fn get_all_foreign_keys_batch(
        &self,
        _params: &ConnectionParams,
        _schema: Option<&str>,
    ) -> Result<HashMap<String, Vec<ForeignKey>>, String> {
        Ok(HashMap::new())
    }
}

struct TenantTestHarness {
    _temp: tempfile::TempDir,
    base_url: String,
    ws_url: String,
    client: reqwest::Client,
    state: Arc<ApplicationState>,
    application: Arc<dyn ApplicationApi>,
    events: WebEventBus,
    shutdown: Option<oneshot::Sender<()>>,
    server_task: tokio::task::JoinHandle<std::io::Result<()>>,
}

impl TenantTestHarness {
    async fn start(access_scope: AccessScope) -> Self {
        Self::start_with_options(access_scope, false).await
    }

    async fn start_with_proxy_groups(access_scope: AccessScope) -> Self {
        Self::start_with_options(access_scope, true).await
    }

    async fn start_with_options(access_scope: AccessScope, trust_proxy_groups: bool) -> Self {
        let temp = tempfile::tempdir().unwrap();
        std::fs::write(temp.path().join("index.html"), "<html>Tabularis</html>").unwrap();
        let events = WebEventBus::default();
        let runtime = RuntimeContext::new(
            Arc::new(FixedRuntimePaths::new(
                temp.path().into(),
                temp.path().into(),
            )),
            Arc::new(events.clone()),
            Arc::new(MemorySecrets::default()),
        );
        let state = Arc::new(ApplicationState::default());
        let application: Arc<dyn ApplicationApi> =
            Arc::new(RuntimeApplicationApi::new(runtime, state.clone()));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base_url = format!("http://{addr}");
        let ws_url = format!("ws://{addr}/api/v1/events");

        let security = LocalSessionSecurity::new_remote(
            RemoteSessionSecurityConfig {
                trusted_proxies: Vec::new(),
                public_origin: base_url.clone(),
                allowed_origins: vec![base_url.clone()],
                session_ttl: LocalSessionSecurityConfig::default().session_ttl,
                max_body_bytes: LocalSessionSecurityConfig::default().max_body_bytes,
                authorization: AuthorizationLevel::Database,
                rate_limit: Default::default(),
                trust_proxy_groups,
            },
            RemoteAuthentication::proxy(PROXY_SECRET),
        )
        .unwrap();

        let (tx, rx) = oneshot::channel();
        let server_task = tokio::spawn(server::serve_with_configuration_and_scope(
            listener,
            temp.path().into(),
            temp.path().into(),
            temp.path().join("plugins"),
            security,
            application.clone(),
            events.clone(),
            Arc::default(),
            ManagedConnectionPolicy::managed_only(),
            access_scope,
            Some(ProvisioningToken::new(PROVISIONING_TOKEN).unwrap()),
            super::base_path::PublicBasePath::default(),
            async {
                let _ = rx.await;
            },
        ));

        Self {
            _temp: temp,
            base_url,
            ws_url,
            client: reqwest::Client::new(),
            state,
            application,
            events,
            shutdown: Some(tx),
            server_task,
        }
    }

    async fn provision_connection(
        &self,
        external_ref: &str,
        driver: &str,
        database: Value,
    ) -> String {
        let resp = self
            .client
            .put(format!(
                "{}/api/v1/provisioning/connections/{external_ref}",
                self.base_url
            ))
            .bearer_auth(PROVISIONING_TOKEN)
            .json(&json!({
                "name": format!("Conn {external_ref}"),
                "params": {
                    "driver": driver,
                    "host": "127.0.0.1",
                    "port": 5432,
                    "username": "dbuser",
                    "password": "long-enough-secret-password",
                    "database": database
                }
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200, "provision failed for {external_ref}");
        let body: Value = resp.json().await.unwrap();
        body["id"].as_str().unwrap().to_string()
    }

    async fn put_grant(
        &self,
        tenant: &str,
        user: &str,
        connection_id: &str,
        allowed_databases: Option<Vec<&str>>,
    ) -> reqwest::Response {
        self.client
            .put(format!("{}/api/v1/provisioning/grants", self.base_url))
            .bearer_auth(PROVISIONING_TOKEN)
            .json(&json!({
                "tenant_id": tenant,
                "user_id": user,
                "connection_id": connection_id,
                "allowed_databases": allowed_databases
            }))
            .send()
            .await
            .unwrap()
    }

    async fn delete_grant(
        &self,
        tenant: &str,
        user: &str,
        connection_id: &str,
    ) -> reqwest::Response {
        self.client
            .delete(format!("{}/api/v1/provisioning/grants", self.base_url))
            .bearer_auth(PROVISIONING_TOKEN)
            .json(&json!({
                "tenant_id": tenant,
                "user_id": user,
                "connection_id": connection_id
            }))
            .send()
            .await
            .unwrap()
    }

    async fn put_group_grant(
        &self,
        tenant: &str,
        group: &str,
        connection_id: &str,
        allowed_databases: Option<Vec<&str>>,
    ) -> reqwest::Response {
        self.client
            .put(format!("{}/api/v1/provisioning/grants", self.base_url))
            .bearer_auth(PROVISIONING_TOKEN)
            .json(&json!({
                "tenant_id": tenant,
                "subject_type": "group",
                "subject_id": group,
                "connection_id": connection_id,
                "allowed_databases": allowed_databases
            }))
            .send()
            .await
            .unwrap()
    }

    async fn delete_group_grant(
        &self,
        tenant: &str,
        group: &str,
        connection_id: &str,
    ) -> reqwest::Response {
        self.client
            .delete(format!("{}/api/v1/provisioning/grants", self.base_url))
            .bearer_auth(PROVISIONING_TOKEN)
            .json(&json!({
                "tenant_id": tenant,
                "subject_type": "group",
                "subject_id": group,
                "connection_id": connection_id
            }))
            .send()
            .await
            .unwrap()
    }

    async fn sign_in(&self, tenant: Option<&str>, user: &str) -> (String, String, Value) {
        self.sign_in_with_groups(tenant, user, None).await
    }

    async fn sign_in_with_groups(
        &self,
        tenant: Option<&str>,
        user: &str,
        groups: Option<&str>,
    ) -> (String, String, Value) {
        let mut req = self
            .client
            .get(format!("{}/api/v1/session", self.base_url))
            .header(PROXY_SECRET_HEADER_NAME, PROXY_SECRET)
            .header(PROXY_USER_HEADER_NAME, user);
        if let Some(tenant) = tenant {
            req = req.header(PROXY_TENANT_HEADER_NAME, tenant);
        }
        if let Some(groups) = groups {
            req = req.header(PROXY_GROUPS_HEADER_NAME, groups);
        }
        let resp = req.send().await.unwrap();
        assert_eq!(resp.status(), 200);
        let cookie = resp
            .headers()
            .get("set-cookie")
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();
        let body: Value = resp.json().await.unwrap();
        let csrf = body["csrfToken"].as_str().unwrap().to_string();
        (cookie, csrf, body)
    }

    #[allow(clippy::too_many_arguments)]
    async fn rpc_with_groups(
        &self,
        cookie: &str,
        csrf: &str,
        tenant: Option<&str>,
        user: &str,
        groups: Option<&str>,
        command: &str,
        payload: Value,
    ) -> (u16, Value) {
        let mut req = self
            .client
            .post(format!("{}/api/v1/rpc/{command}", self.base_url))
            .header("Cookie", cookie)
            .header("Origin", &self.base_url)
            .header(CSRF_HEADER_NAME, csrf)
            .header(PROXY_SECRET_HEADER_NAME, PROXY_SECRET)
            .header(PROXY_USER_HEADER_NAME, user);
        if let Some(tenant) = tenant {
            req = req.header(PROXY_TENANT_HEADER_NAME, tenant);
        }
        if let Some(groups) = groups {
            req = req.header(PROXY_GROUPS_HEADER_NAME, groups);
        }
        let resp = req.json(&payload).send().await.unwrap();
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap_or(Value::Null);
        (status, body)
    }

    async fn rpc(
        &self,
        cookie: &str,
        csrf: &str,
        tenant: Option<&str>,
        user: &str,
        command: &str,
        payload: Value,
    ) -> (u16, Value) {
        self.rpc_with_request_id(cookie, csrf, tenant, user, command, payload, None)
            .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn rpc_with_request_id(
        &self,
        cookie: &str,
        csrf: &str,
        tenant: Option<&str>,
        user: &str,
        command: &str,
        payload: Value,
        request_id: Option<&str>,
    ) -> (u16, Value) {
        let mut req = self
            .client
            .post(format!("{}/api/v1/rpc/{command}", self.base_url))
            .header("Cookie", cookie)
            .header("Origin", &self.base_url)
            .header(CSRF_HEADER_NAME, csrf)
            .header(PROXY_SECRET_HEADER_NAME, PROXY_SECRET)
            .header(PROXY_USER_HEADER_NAME, user);
        if let Some(tenant) = tenant {
            req = req.header(PROXY_TENANT_HEADER_NAME, tenant);
        }
        if let Some(req_id) = request_id {
            req = req.header("x-request-id", req_id);
        }
        let resp = req.json(&payload).send().await.unwrap();
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap_or(Value::Null);
        (status, body)
    }

    async fn connect_ws(
        &self,
        cookie: &str,
        tenant: &str,
        user: &str,
    ) -> tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>
    {
        self.connect_ws_with_groups(cookie, tenant, user, None)
            .await
    }

    async fn connect_ws_with_groups(
        &self,
        cookie: &str,
        tenant: &str,
        user: &str,
        groups: Option<&str>,
    ) -> tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>
    {
        let mut req = self.ws_url.as_str().into_client_request().unwrap();
        req.headers_mut().insert("Cookie", cookie.parse().unwrap());
        req.headers_mut()
            .insert("Origin", self.base_url.parse().unwrap());
        req.headers_mut()
            .insert(PROXY_SECRET_HEADER_NAME, PROXY_SECRET.parse().unwrap());
        req.headers_mut()
            .insert(PROXY_USER_HEADER_NAME, user.parse().unwrap());
        req.headers_mut()
            .insert(PROXY_TENANT_HEADER_NAME, tenant.parse().unwrap());
        if let Some(groups) = groups {
            req.headers_mut()
                .insert(PROXY_GROUPS_HEADER_NAME, groups.parse().unwrap());
        }
        let (ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
        ws
    }
}

impl Drop for TenantTestHarness {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
        self.server_task.abort();
    }
}

fn make_startup_options(
    temp: &std::path::Path,
    auth: Option<crate::cli::WebAuthMode>,
    policy: ManagedConnectionPolicy,
    allow_high_risk: bool,
    access_scope: AccessScope,
) -> server::WebServerOptions {
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(temp.into(), temp.into())),
        Arc::new(NoopRuntimeEvents),
        Arc::new(MemorySecrets::default()),
    );
    server::WebServerOptions {
        base_path: None,
        trusted_proxies: Vec::new(),
        host: "127.0.0.1".into(),
        port: 0,
        web_root: temp.into(),
        data_dir: temp.into(),
        plugins_dir: temp.join("plugins"),
        open_browser: false,
        auth,
        public_url: Some("https://db.example.com".into()),
        allowed_origins: vec!["https://db.example.com".into()],
        allow_high_risk,
        connection_policy: policy,
        access_scope,
        trust_proxy_groups: false,
        server_file_browser_roots: Vec::new(),
        application: Arc::new(RuntimeApplicationApi::new(runtime, Arc::default())),
        events: WebEventBus::default(),
    }
}

#[tokio::test]
async fn startup_invariants_reject_unsafe_tenant_scope_combinations() {
    let temp = tempfile::tempdir().unwrap();
    std::fs::write(temp.path().join("index.html"), "ok").unwrap();

    // Ensure no provisioning token env var interferes with the missing-token check.
    let prev_tok = std::env::var_os("TABULARIS_PROVISIONING_TOKEN");
    let prev_file = std::env::var_os("TABULARIS_PROVISIONING_TOKEN_FILE");
    std::env::remove_var("TABULARIS_PROVISIONING_TOKEN");
    std::env::remove_var("TABULARIS_PROVISIONING_TOKEN_FILE");

    // 1. Missing --auth proxy (password auth)
    let err = server::run(make_startup_options(
        temp.path(),
        Some(crate::cli::WebAuthMode::Password),
        ManagedConnectionPolicy::managed_only(),
        false,
        AccessScope::Tenant,
    ))
    .await
    .unwrap_err();
    assert!(err.contains("--auth proxy"), "{err}");

    // 2. Standalone connection mode
    let err = server::run(make_startup_options(
        temp.path(),
        Some(crate::cli::WebAuthMode::Proxy),
        ManagedConnectionPolicy::standalone(),
        false,
        AccessScope::Tenant,
    ))
    .await
    .unwrap_err();
    assert!(err.contains("managed-only"), "{err}");

    // 3. Managed-only with branding allowed
    let err = server::run(make_startup_options(
        temp.path(),
        Some(crate::cli::WebAuthMode::Proxy),
        ManagedConnectionPolicy::managed_only().with_branding_allowed(true),
        false,
        AccessScope::Tenant,
    ))
    .await
    .unwrap_err();
    assert!(err.contains("managed-only"), "{err}");

    // 4. Managed-only with organization allowed
    let err = server::run(make_startup_options(
        temp.path(),
        Some(crate::cli::WebAuthMode::Proxy),
        ManagedConnectionPolicy::managed_only().with_organization_allowed(true),
        false,
        AccessScope::Tenant,
    ))
    .await
    .unwrap_err();
    assert!(err.contains("managed-only"), "{err}");

    // 5. --allow-high-risk
    let err = server::run(make_startup_options(
        temp.path(),
        Some(crate::cli::WebAuthMode::Proxy),
        ManagedConnectionPolicy::managed_only(),
        true,
        AccessScope::Tenant,
    ))
    .await
    .unwrap_err();
    assert!(err.contains("--allow-high-risk"), "{err}");

    // 6. Missing provisioning token
    let err = server::run(make_startup_options(
        temp.path(),
        Some(crate::cli::WebAuthMode::Proxy),
        ManagedConnectionPolicy::managed_only(),
        false,
        AccessScope::Tenant,
    ))
    .await
    .unwrap_err();
    assert!(err.contains("TABULARIS_PROVISIONING_TOKEN"), "{err}");

    // 7. --trust-proxy-groups without --access-scope tenant
    let mut trust_groups_in_instance = make_startup_options(
        temp.path(),
        Some(crate::cli::WebAuthMode::Proxy),
        ManagedConnectionPolicy::managed_only(),
        false,
        AccessScope::Instance,
    );
    trust_groups_in_instance.trust_proxy_groups = true;
    let err = server::run(trust_groups_in_instance).await.unwrap_err();
    assert!(err.contains("--trust-proxy-groups"), "{err}");

    if let Some(v) = prev_tok {
        std::env::set_var("TABULARIS_PROVISIONING_TOKEN", v);
    }
    if let Some(v) = prev_file {
        std::env::set_var("TABULARIS_PROVISIONING_TOKEN_FILE", v);
    }
}

#[tokio::test]
async fn two_tenants_isolation_direct_rpc_bypass_and_shared_stores() {
    let driver = FakeTenantDriver::new("fake_tenant_pg", true);
    crate::drivers::registry::register_driver(driver.clone()).await;

    let harness = TenantTestHarness::start(AccessScope::Tenant).await;
    let conn_a = harness
        .provision_connection("cust-a-pg", "fake_tenant_pg", json!("app_prod"))
        .await;
    let conn_b = harness
        .provision_connection("cust-b-pg", "fake_tenant_pg", json!("billing"))
        .await;

    assert_eq!(
        harness
            .put_grant("tenant-a", "alice", &conn_a, Some(vec!["app_prod"]))
            .await
            .status(),
        200
    );
    assert_eq!(
        harness
            .put_grant("tenant-b", "bob", &conn_b, None)
            .await
            .status(),
        200
    );

    // Missing x-tabularis-tenant header is rejected with 401 before cookie auth.
    let missing_tenant = harness
        .client
        .get(format!("{}/api/v1/session", harness.base_url))
        .header(PROXY_SECRET_HEADER_NAME, PROXY_SECRET)
        .header(PROXY_USER_HEADER_NAME, "alice")
        .send()
        .await
        .unwrap();
    assert_eq!(missing_tenant.status(), 401);

    let (alice_cookie, alice_csrf, alice_session) =
        harness.sign_in(Some("tenant-a"), "alice").await;
    assert_eq!(
        alice_session["principal"],
        json!({"tenantId": "tenant-a", "userId": "alice"})
    );

    let (bob_cookie, bob_csrf, bob_session) = harness.sign_in(Some("tenant-b"), "bob").await;
    assert_eq!(
        bob_session["principal"],
        json!({"tenantId": "tenant-b", "userId": "bob"})
    );

    // Catalogue filtering: Alice sees only conn_a; Bob sees only conn_b.
    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "get_connections",
            json!({}),
        )
        .await;
    assert_eq!(status, 200);
    let ids: Vec<&str> = body["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec![conn_a.as_str()]);

    let (status, body) = harness
        .rpc(
            &bob_cookie,
            &bob_csrf,
            Some("tenant-b"),
            "bob",
            "get_connections",
            json!({}),
        )
        .await;
    assert_eq!(status, 200);
    let ids: Vec<&str> = body["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec![conn_b.as_str()]);

    // Alice can query her granted connection.
    let (status, _) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "execute_query",
            json!({"connectionId": conn_a, "query": "SELECT 1"}),
        )
        .await;
    assert_eq!(status, 200);

    // Direct RPC bypass to Bob's connection OR nonexistent ID both return 403 tenant_access_denied.
    for target_id in [conn_b.as_str(), "provisioned-nonexistent"] {
        for (cmd, payload) in [
            ("get_connection_by_id", json!({"id": target_id})),
            ("open_saved_connection", json!({"connectionId": target_id})),
            ("get_tables", json!({"connectionId": target_id})),
            (
                "execute_query",
                json!({"connectionId": target_id, "query": "SELECT 1"}),
            ),
        ] {
            let (status, body) = harness
                .rpc(
                    &alice_cookie,
                    &alice_csrf,
                    Some("tenant-a"),
                    "alice",
                    cmd,
                    payload,
                )
                .await;
            assert_eq!(status, 403, "{cmd} on {target_id}: {body}");
            assert_eq!(
                body["error"]["code"], TENANT_ACCESS_DENIED,
                "{cmd} on {target_id}: {body}"
            );
        }
    }

    // Unpartitioned database-level AI context continues to fail closed
    // with 403 tenant_access_denied.
    for (cmd, payload) in [("get_ai_schema_context", json!({"connectionId": conn_a}))] {
        let (status, body) = harness
            .rpc(
                &alice_cookie,
                &alice_csrf,
                Some("tenant-a"),
                "alice",
                cmd,
                payload,
            )
            .await;
        assert_eq!(status, 403, "shared command {cmd}: {body}");
        assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);
    }
    // Higher-privilege operational/AI commands are also denied with 403.
    for (cmd, payload) in [("get_ai_providers", json!({})), ("get_logs", json!({}))] {
        let (status, body) = harness
            .rpc(
                &alice_cookie,
                &alice_csrf,
                Some("tenant-a"),
                "alice",
                cmd,
                payload,
            )
            .await;
        assert_eq!(status, 403, "privileged command {cmd}: {body}");
    }

    // Direct URL navigation loads SPA HTML but never grants RPC access.
    let nav = harness
        .client
        .get(format!("{}/connections/{conn_b}/editor", harness.base_url))
        .header("Cookie", &alice_cookie)
        .header(PROXY_SECRET_HEADER_NAME, PROXY_SECRET)
        .header(PROXY_USER_HEADER_NAME, "alice")
        .header(PROXY_TENANT_HEADER_NAME, "tenant-a")
        .send()
        .await
        .unwrap();
    assert_eq!(nav.status(), 200);
}

#[tokio::test]
async fn database_override_schema_routing_and_table_transfer_escape() {
    let pg_driver = FakeTenantDriver::new("fake_tenant_pg_escape", true);
    let schemaless_driver = FakeTenantDriver::new("fake_tenant_schemaless", false);
    crate::drivers::registry::register_driver(pg_driver.clone()).await;
    crate::drivers::registry::register_driver(schemaless_driver.clone()).await;

    let harness = TenantTestHarness::start(AccessScope::Tenant).await;
    let conn_a = harness
        .provision_connection("escape-a", "fake_tenant_pg_escape", json!("app_prod"))
        .await;
    let conn_b = harness
        .provision_connection("escape-b", "fake_tenant_pg_escape", json!("billing"))
        .await;
    let conn_multi = harness
        .provision_connection(
            "escape-multi",
            "fake_tenant_schemaless",
            json!(["app_prod", "reporting"]),
        )
        .await;

    harness
        .put_grant("tenant-a", "alice", &conn_a, Some(vec!["app_prod"]))
        .await;
    harness
        .put_grant("tenant-a", "alice", &conn_multi, Some(vec!["app_prod"]))
        .await;
    harness.put_grant("tenant-b", "bob", &conn_b, None).await;

    let (alice_cookie, alice_csrf, _) = harness.sign_in(Some("tenant-a"), "alice").await;

    // 1. Explicit database override outside allowed_databases -> 403 tenant_access_denied
    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "execute_query",
            json!({"connectionId": conn_a, "database": "postgres", "query": "SELECT 1"}),
        )
        .await;
    assert_eq!(status, 403);
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);

    // 2. Schema-less multi-DB plugin: omitting `database` and passing `schema: "reporting"` -> 403
    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "get_tables",
            json!({"connectionId": conn_multi, "schema": "reporting"}),
        )
        .await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);

    // Schema-less multi-DB plugin targeting allowed member database succeeds.
    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "get_tables",
            json!({"connectionId": conn_multi, "schema": "app_prod"}),
        )
        .await;
    assert_eq!(status, 200, "{body}");

    // 3. Two-endpoint table transfer escape: test directly at Sensitive authorization
    // level so rpc_tenant_policy itself enforces both endpoints independently.
    let dispatcher = super::rpc::RpcDispatcher::with_access_policy(
        harness.application.clone(),
        super::rpc::RpcAccessPolicy {
            mcp_host_configuration: false,
            server_file_browser_roots: Arc::default(),
            connection_policy: ManagedConnectionPolicy::managed_only(),
            access_scope: AccessScope::Tenant,
            secret_redactor: Default::default(),
        },
    );
    let mut json_headers = axum::http::HeaderMap::new();
    json_headers.insert(
        axum::http::header::CONTENT_TYPE,
        "application/json".parse().unwrap(),
    );
    let alice = crate::application::AuthenticatedPrincipal::new("tenant-a", "alice").unwrap();
    let sid = uuid::Uuid::new_v4();

    // Alice source -> Bob target -> 403 tenant_access_denied
    let resp = dispatcher
        .dispatch_with_principal(
            "plan_table_transfer",
            super::rpc::RequestId("transfer-cross-tenant".into()),
            &json_headers,
            axum::body::Bytes::from(
                serde_json::to_vec(&json!({
                    "request": {
                        "sourceConnectionId": conn_a,
                        "sourceDatabase": "app_prod",
                        "targetConnectionId": conn_b,
                        "targetDatabase": "billing",
                        "tables": []
                    }
                }))
                .unwrap(),
            ),
            Some(sid),
            AuthorizationLevel::Sensitive,
            Some(alice.clone()),
        )
        .await;
    assert_eq!(resp.status(), axum::http::StatusCode::FORBIDDEN);
    let body_bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let body: Value = serde_json::from_slice(&body_bytes).unwrap();
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED, "{body}");

    // Disallowed sourceDatabase -> 403 tenant_access_denied
    let resp = dispatcher
        .dispatch_with_principal(
            "plan_table_transfer",
            super::rpc::RequestId("transfer-bad-db".into()),
            &json_headers,
            axum::body::Bytes::from(
                serde_json::to_vec(&json!({
                    "request": {
                        "sourceConnectionId": conn_a,
                        "sourceDatabase": "postgres",
                        "targetConnectionId": conn_a,
                        "targetDatabase": "app_prod",
                        "tables": []
                    }
                }))
                .unwrap(),
            ),
            Some(sid),
            AuthorizationLevel::Sensitive,
            Some(alice),
        )
        .await;
    assert_eq!(resp.status(), axum::http::StatusCode::FORBIDDEN);
    let body_bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let body: Value = serde_json::from_slice(&body_bytes).unwrap();
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED, "{body}");
}

#[tokio::test]
async fn cookie_identity_switch_invalidates_old_session_and_closes_ws() {
    let harness = TenantTestHarness::start(AccessScope::Tenant).await;
    let (alice_cookie, _, _) = harness.sign_in(Some("tenant-a"), "alice").await;
    let mut alice_ws = harness.connect_ws(&alice_cookie, "tenant-a", "alice").await;

    // Send Alice's cookie while gateway now asserts Bob (tenant-b).
    let resp = harness
        .client
        .get(format!("{}/api/v1/session", harness.base_url))
        .header("Cookie", &alice_cookie)
        .header(PROXY_SECRET_HEADER_NAME, PROXY_SECRET)
        .header(PROXY_USER_HEADER_NAME, "bob")
        .header(PROXY_TENANT_HEADER_NAME, "tenant-b")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let new_cookie = resp
        .headers()
        .get("set-cookie")
        .expect("mismatch must issue a fresh session cookie")
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();
    assert_ne!(new_cookie, alice_cookie);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(
        body["principal"],
        json!({"tenantId": "tenant-b", "userId": "bob"})
    );

    // Alice's old WebSocket must close immediately.
    let ws_frame = tokio::time::timeout(Duration::from_secs(2), alice_ws.next())
        .await
        .expect("Alice's WS should close on identity mismatch");
    assert!(
        matches!(ws_frame, None | Some(Ok(Message::Close(_))) | Some(Err(_))),
        "expected WS close, got {ws_frame:?}"
    );
}

#[tokio::test]
async fn live_revocation_and_narrowing_teardown_and_non_disruptive_widening() {
    let driver = FakeTenantDriver::new("fake_tenant_live", true);
    crate::drivers::registry::register_driver(driver.clone()).await;

    let harness = TenantTestHarness::start(AccessScope::Tenant).await;
    let conn_a = harness
        .provision_connection(
            "live-a",
            "fake_tenant_live",
            json!(["app_prod", "reporting"]),
        )
        .await;
    let conn_b = harness
        .provision_connection("live-b", "fake_tenant_live", json!("billing"))
        .await;

    harness
        .put_grant(
            "tenant-a",
            "alice",
            &conn_a,
            Some(vec!["app_prod", "reporting"]),
        )
        .await;
    harness.put_grant("tenant-b", "bob", &conn_b, None).await;

    let (alice_cookie, alice_csrf, _) = harness.sign_in(Some("tenant-a"), "alice").await;
    let (bob_cookie, bob_csrf, _) = harness.sign_in(Some("tenant-b"), "bob").await;

    let mut alice_ws = harness.connect_ws(&alice_cookie, "tenant-a", "alice").await;
    let mut bob_ws = harness.connect_ws(&bob_cookie, "tenant-b", "bob").await;

    // Open a pinned tab session for Alice on conn_a.
    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "execute_query",
            json!({
                "connectionId": conn_a,
                "database": "reporting",
                "sessionId": "tab-1",
                "query": "BEGIN"
            }),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(driver.active_sessions().len(), 1);

    // 1. No-op PUT and widening PUT must be non-disruptive (no release_session, WS stays open).
    assert_eq!(
        harness
            .put_grant(
                "tenant-a",
                "alice",
                &conn_a,
                Some(vec!["app_prod", "reporting"]),
            )
            .await
            .status(),
        200
    );
    assert_eq!(
        harness
            .put_grant(
                "tenant-a",
                "alice",
                &conn_a,
                Some(vec!["app_prod", "reporting", "analytics"]),
            )
            .await
            .status(),
        200
    );
    assert!(driver.released_sessions().is_empty());
    assert!(
        tokio::time::timeout(Duration::from_millis(100), alice_ws.next())
            .await
            .is_err(),
        "non-disruptive PUT must not close Alice's WS"
    );

    // 2. Narrowing PUT: drop `reporting` & `analytics`, keep `app_prod`.
    assert_eq!(
        harness
            .put_grant("tenant-a", "alice", &conn_a, Some(vec!["app_prod"]))
            .await
            .status(),
        200
    );
    // Pinned session from older epoch is released & awaited.
    assert_eq!(driver.released_sessions().len(), 1);
    assert!(driver.active_sessions().is_empty());

    // Alice's WS closes, Bob's stays open.
    let alice_frame = tokio::time::timeout(Duration::from_secs(2), alice_ws.next())
        .await
        .expect("narrowing must close Alice's WS");
    assert!(matches!(
        alice_frame,
        None | Some(Ok(Message::Close(_))) | Some(Err(_))
    ));
    assert!(
        tokio::time::timeout(Duration::from_millis(100), bob_ws.next())
            .await
            .is_err(),
        "Bob's WS must stay open"
    );

    // Dropped database is denied; retained database works immediately on the SAME cookie.
    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "execute_query",
            json!({
                "connectionId": conn_a,
                "database": "reporting",
                "query": "SELECT 1"
            }),
        )
        .await;
    assert_eq!(status, 403);
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);

    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "execute_query",
            json!({
                "connectionId": conn_a,
                "database": "app_prod",
                "sessionId": "tab-1",
                "query": "BEGIN"
            }),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    // Retained-DB session opened under the new epoch survives older-epoch teardown.
    let epoch_after_narrow =
        harness
            .state
            .access_grants
            .current_epoch_for(&crate::application::AccessGrantKey::user(
                "tenant-a",
                "alice",
                conn_a.clone(),
            ));
    let new_session_keys = driver.active_sessions();
    assert_eq!(new_session_keys.len(), 1);
    crate::application::query_sessions::release_tenant_connection_older_than(
        &RuntimeContext::new(
            Arc::new(FixedRuntimePaths::new(
                harness._temp.path().into(),
                harness._temp.path().into(),
            )),
            Arc::new(NoopRuntimeEvents),
            Arc::new(MemorySecrets::default()),
        ),
        &[],
        &conn_a,
        epoch_after_narrow,
    )
    .await;
    assert_eq!(driver.active_sessions(), new_session_keys);

    // Reconnect Alice's WS, then test full revocation via DELETE.
    let mut alice_ws_2 = harness.connect_ws(&alice_cookie, "tenant-a", "alice").await;
    assert_eq!(
        harness
            .delete_grant("tenant-a", "alice", &conn_a)
            .await
            .status(),
        204
    );
    // Second DELETE is idempotent.
    assert_eq!(
        harness
            .delete_grant("tenant-a", "alice", &conn_a)
            .await
            .status(),
        204
    );

    assert_eq!(driver.released_sessions().len(), 2);
    let alice_frame_2 = tokio::time::timeout(Duration::from_secs(2), alice_ws_2.next())
        .await
        .expect("DELETE must close Alice's WS");
    assert!(matches!(
        alice_frame_2,
        None | Some(Ok(Message::Close(_))) | Some(Err(_))
    ));

    // Alice's next RPC fails with 403 tenant_access_denied and get_connections returns [].
    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "execute_query",
            json!({"connectionId": conn_a, "database": "app_prod", "query": "SELECT 1"}),
        )
        .await;
    assert_eq!(status, 403);
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);

    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "get_connections",
            json!({}),
        )
        .await;
    assert_eq!(status, 200);
    assert_eq!(body["data"], json!([]));

    // Bob is completely unaffected.
    let (status, _) = harness
        .rpc(
            &bob_cookie,
            &bob_csrf,
            Some("tenant-b"),
            "bob",
            "execute_query",
            json!({"connectionId": conn_b, "query": "SELECT 1"}),
        )
        .await;
    assert_eq!(status, 200);
}

#[tokio::test]
async fn revocation_races_between_admission_driver_and_result_check() {
    let driver = FakeTenantDriver::new("fake_tenant_race", true);
    crate::drivers::registry::register_driver(driver.clone()).await;

    let harness = TenantTestHarness::start(AccessScope::Tenant).await;
    let conn_a = harness
        .provision_connection("race-a", "fake_tenant_race", json!("app_prod"))
        .await;
    harness
        .put_grant("tenant-a", "alice", &conn_a, Some(vec!["app_prod"]))
        .await;
    let (alice_cookie, alice_csrf, _) = harness.sign_in(Some("tenant-a"), "alice").await;

    // Install deterministic hooks:
    // - req-before-admit pauses right before admission
    // - req-after-admit pauses right after admission (before driver call)
    let h_before = harness
        .state
        .access_grants
        .install_test_hook("req-before-admit", TenantHookPoint::BeforeAdmission);
    let h_after = harness
        .state
        .access_grants
        .install_test_hook("req-after-admit", TenantHookPoint::AfterAdmission);

    let c1 = harness.client.clone();
    let base1 = harness.base_url.clone();
    let cookie1 = alice_cookie.clone();
    let csrf1 = alice_csrf.clone();
    let conn1 = conn_a.clone();
    let t_before = tokio::spawn(async move {
        let resp = c1
            .post(format!("{base1}/api/v1/rpc/execute_query"))
            .header("Cookie", cookie1)
            .header("Origin", &base1)
            .header(CSRF_HEADER_NAME, csrf1)
            .header(PROXY_SECRET_HEADER_NAME, PROXY_SECRET)
            .header(PROXY_USER_HEADER_NAME, "alice")
            .header(PROXY_TENANT_HEADER_NAME, "tenant-a")
            .header("x-request-id", "req-before-admit")
            .json(&json!({"connectionId": conn1, "query": "SELECT 'before'"}))
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap();
        (status, body)
    });

    let c2 = harness.client.clone();
    let base2 = harness.base_url.clone();
    let cookie2 = alice_cookie.clone();
    let csrf2 = alice_csrf.clone();
    let conn2 = conn_a.clone();
    let t_after = tokio::spawn(async move {
        let resp = c2
            .post(format!("{base2}/api/v1/rpc/execute_query"))
            .header("Cookie", cookie2)
            .header("Origin", &base2)
            .header(CSRF_HEADER_NAME, csrf2)
            .header(PROXY_SECRET_HEADER_NAME, PROXY_SECRET)
            .header(PROXY_USER_HEADER_NAME, "alice")
            .header(PROXY_TENANT_HEADER_NAME, "tenant-a")
            .header("x-request-id", "req-after-admit")
            .json(&json!({"connectionId": conn2, "query": "SELECT 'after'"}))
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap();
        (status, body)
    });

    // Wait until both requests reach their barriers.
    h_before.reached.await.unwrap();
    h_after.reached.await.unwrap();

    // Commit DELETE revocation while both are paused.
    assert_eq!(
        harness
            .delete_grant("tenant-a", "alice", &conn_a)
            .await
            .status(),
        204
    );

    // Release both barriers.
    let _ = h_before.release.send(());
    let _ = h_after.release.send(());

    let (s1, b1) = t_before.await.unwrap();
    let (s2, b2) = t_after.await.unwrap();
    assert_eq!(s1, 403, "{b1}");
    assert_eq!(b1["error"]["code"], TENANT_ACCESS_DENIED);
    assert_eq!(s2, 403, "{b2}");
    assert_eq!(b2["error"]["code"], TENANT_ACCESS_DENIED);
    // Neither request reached the fake driver!
    assert!(
        driver.calls().is_empty(),
        "no driver calls expected: {:?}",
        driver.calls()
    );

    // Now test result arriving after revocation: re-grant, pause at BeforeResultCheck,
    // commit DELETE, resume -> RPC returns 403 tenant_access_denied even though driver ran!
    harness
        .put_grant("tenant-a", "alice", &conn_a, Some(vec!["app_prod"]))
        .await;
    let h_result = harness
        .state
        .access_grants
        .install_test_hook("req-before-result", TenantHookPoint::BeforeResultCheck);

    let c3 = harness.client.clone();
    let base3 = harness.base_url.clone();
    let cookie3 = alice_cookie.clone();
    let csrf3 = alice_csrf.clone();
    let conn3 = conn_a.clone();
    let t_result = tokio::spawn(async move {
        let resp = c3
            .post(format!("{base3}/api/v1/rpc/execute_query"))
            .header("Cookie", cookie3)
            .header("Origin", &base3)
            .header(CSRF_HEADER_NAME, csrf3)
            .header(PROXY_SECRET_HEADER_NAME, PROXY_SECRET)
            .header(PROXY_USER_HEADER_NAME, "alice")
            .header(PROXY_TENANT_HEADER_NAME, "tenant-a")
            .header("x-request-id", "req-before-result")
            .json(&json!({"connectionId": conn3, "query": "SELECT 'result'"}))
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap();
        (status, body)
    });

    h_result.reached.await.unwrap();
    // Driver already ran!
    assert_eq!(driver.calls().len(), 1);
    assert_eq!(driver.calls()[0].query, "SELECT 'result'");

    assert_eq!(
        harness
            .delete_grant("tenant-a", "alice", &conn_a)
            .await
            .status(),
        204
    );
    let _ = h_result.release.send(());

    let (s3, b3) = t_result.await.unwrap();
    assert_eq!(s3, 403, "{b3}");
    assert_eq!(b3["error"]["code"], TENANT_ACCESS_DENIED);
}

#[tokio::test]
async fn connection_delete_cascade_event_isolation_and_instance_scope_regression() {
    let driver = FakeTenantDriver::new("fake_tenant_cascade", true);
    crate::drivers::registry::register_driver(driver.clone()).await;

    let harness = TenantTestHarness::start(AccessScope::Tenant).await;
    let conn_a = harness
        .provision_connection("cascade-a", "fake_tenant_cascade", json!("app_prod"))
        .await;
    harness
        .put_grant("tenant-a", "alice", &conn_a, Some(vec!["app_prod"]))
        .await;

    // Delete the provisioned connection -> grants cascade-deleted.
    let resp = harness
        .client
        .delete(format!(
            "{}/api/v1/provisioning/connections/cascade-a",
            harness.base_url
        ))
        .bearer_auth(PROVISIONING_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 204);

    // Recreate with the same external_ref -> Alice must NOT regain access!
    let recreated = harness
        .provision_connection("cascade-a", "fake_tenant_cascade", json!("app_prod"))
        .await;
    assert_eq!(recreated, conn_a);
    let (alice_cookie, alice_csrf, _) = harness.sign_in(Some("tenant-a"), "alice").await;
    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "execute_query",
            json!({"connectionId": conn_a, "query": "SELECT 1"}),
        )
        .await;
    assert_eq!(status, 403);
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);

    // WebEventBus suppresses unscoped AuthorizationLevel::Database broadcasts in tenant mode.
    let s_id = uuid::Uuid::new_v4();
    let mut sub = harness
        .events
        .connect(s_id, AuthorizationLevel::Database)
        .unwrap();
    sub.subscribe(&["query-status".into()], None).unwrap();
    use crate::runtime::events::RuntimeEvents;
    harness
        .events
        .emit("query-status", json!({"secret": "other-tenant"}))
        .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(80), sub.recv())
            .await
            .is_err(),
        "unscoped Database event must be suppressed in tenant mode"
    );
    // Session-targeted event still delivers.
    harness
        .events
        .emit_to(s_id, "query-status", json!({"ok": true}))
        .unwrap();
    let delivered = tokio::time::timeout(Duration::from_secs(1), sub.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(delivered.payload, json!({"ok": true}));

    // Instance-scope regression: default AccessScope::Instance works without x-tabularis-tenant
    // and omits `principal` from GET /api/v1/session.
    let instance_harness = TenantTestHarness::start(AccessScope::Instance).await;
    let (_, _, session_body) = instance_harness.sign_in(None, "alice").await;
    assert!(session_body.get("principal").is_none());
}

#[tokio::test]
async fn adversarial_bypass_regressions_alias_single_db_schema_plugin_ro_transfer_and_grant_typos()
{
    let schemaless_driver = FakeTenantDriver::new("fake_tenant_mysql_like", false);
    crate::drivers::registry::register_driver(schemaless_driver.clone()).await;

    let harness = TenantTestHarness::start(AccessScope::Tenant).await;
    // Single-database connection whose saved default is `reporting`, while Alice is granted only `app_prod`.
    let conn_reporting_default = harness
        .provision_connection(
            "single-reporting",
            "fake_tenant_mysql_like",
            json!("reporting"),
        )
        .await;
    let conn_single_app = harness
        .provision_connection("single-app", "fake_tenant_mysql_like", json!("app_prod"))
        .await;
    let conn_bob = harness
        .provision_connection("bob-only", "fake_tenant_mysql_like", json!("billing"))
        .await;

    assert_eq!(
        harness
            .put_grant(
                "tenant-a",
                "alice",
                &conn_reporting_default,
                Some(vec!["app_prod"]),
            )
            .await
            .status(),
        200
    );
    assert_eq!(
        harness
            .put_grant(
                "tenant-a",
                "alice",
                &conn_single_app,
                Some(vec!["app_prod"])
            )
            .await
            .status(),
        200
    );
    assert_eq!(
        harness
            .put_grant("tenant-b", "bob", &conn_bob, None)
            .await
            .status(),
        200
    );

    // 7. Typo in grant API (`allowedDatabases` / unknown field) must fail with 400 invalid_grant,
    // never silently granting all databases.
    let typo_put = harness
        .client
        .put(format!("{}/api/v1/provisioning/grants", harness.base_url))
        .bearer_auth(PROVISIONING_TOKEN)
        .json(&json!({
            "tenant_id": "tenant-a",
            "user_id": "alice",
            "connection_id": conn_single_app,
            "allowedDatabases": ["app_prod"]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(typo_put.status(), 400);
    let typo_body: Value = typo_put.json().await.unwrap();
    assert_eq!(typo_body["error"]["code"], "invalid_grant");

    let typo_del = harness
        .client
        .delete(format!("{}/api/v1/provisioning/grants", harness.base_url))
        .bearer_auth(PROVISIONING_TOKEN)
        .json(&json!({
            "tenant_id": "tenant-a",
            "user_id": "alice",
            "connection_id": conn_single_app,
            "unexpected": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(typo_del.status(), 400);

    let (alice_cookie, alice_csrf, _) = harness.sign_in(Some("tenant-a"), "alice").await;

    // 2. Single-database schema-less driver: `schema: "reporting"` switches DB on MySQL/MariaDB
    // even for DatabaseSelection::Single — both alone AND when combined with `database: "app_prod"`.
    for payload in [
        json!({
            "connectionId": conn_single_app,
            "schema": "reporting",
            "query": "SELECT 1"
        }),
        json!({
            "connectionId": conn_single_app,
            "database": "app_prod",
            "schema": "reporting",
            "query": "SELECT 1"
        }),
    ] {
        let (status, body) = harness
            .rpc(
                &alice_cookie,
                &alice_csrf,
                Some("tenant-a"),
                "alice",
                "execute_query",
                payload,
            )
            .await;
        assert_eq!(status, 403, "{body}");
        assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);
    }

    // 3. `execute_plugin_read_only_query` ignores `request.database` and runs on the saved default
    // (or `schema` on schema-less drivers). Passing `database: "app_prod"` on a connection whose
    // saved default is `reporting` MUST be denied with 403 tenant_access_denied, and passing
    // `{database: "app_prod", schema: "reporting"}` on `conn_single_app` MUST also be denied.
    for payload in [
        json!({"connectionId": conn_reporting_default, "database": "app_prod", "query": "SELECT 1"}),
        json!({"connectionId": conn_single_app, "schema": "reporting", "query": "SELECT 1"}),
        json!({"connectionId": conn_single_app, "database": "app_prod", "schema": "reporting", "query": "SELECT 1"}),
    ] {
        let (status, body) = harness
            .rpc(
                &alice_cookie,
                &alice_csrf,
                Some("tenant-a"),
                "alice",
                "execute_plugin_read_only_query",
                payload,
            )
            .await;
        assert_eq!(status, 403, "{body}");
        assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);
    }

    // 1. Nested database field in `routine_debug` (`command.Preview.target.database`) must be
    // authorized from the decoded request struct.
    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "routine_debug",
            json!({
                "connectionId": conn_single_app,
                "version": 1,
                "command": {
                    "action": "preview",
                    "target": {
                        "database": "reporting",
                        "schema": "app_prod",
                        "name": "sp_test",
                        "routine_type": "PROCEDURE",
                        "identity_args": ""
                    },
                    "arguments": []
                }
            }),
        )
        .await;
    assert_eq!(status, 403, "routine_debug target.database: {body}");
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);

    // Whitespace-only database overrides must be authorized verbatim (never treated as omitted).
    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "get_tables",
            json!({
                "connectionId": conn_single_app,
                "database": "   "
            }),
        )
        .await;
    assert_eq!(status, 403, "get_tables whitespace database: {body}");
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);

    // 1. Alias field injection: clipboard import with ignored `req.database: "app_prod"` on a
    // connection whose saved default is `reporting` must NOT bypass allowed_databases.
    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "execute_clipboard_import",
            json!({
                "req": {
                    "connection_id": conn_reporting_default,
                    "database": "app_prod",
                    "table_name": "t",
                    "schema": null,
                    "columns": [],
                    "rows": [],
                    "create_table": false,
                    "if_exists": "append"
                }
            }),
        )
        .await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);

    // Alias injection on table transfer (`source_database` ignored by camelCase serde) +
    // 6. `get_database_transfer_capabilities` & `preview_table_import` must return uniform 403
    // for unauthorized and nonexistent connection IDs.
    let dispatcher = super::rpc::RpcDispatcher::with_access_policy(
        harness.application.clone(),
        super::rpc::RpcAccessPolicy {
            mcp_host_configuration: false,
            server_file_browser_roots: Arc::default(),
            connection_policy: ManagedConnectionPolicy::managed_only(),
            access_scope: AccessScope::Tenant,
            secret_redactor: Default::default(),
        },
    );
    let mut json_headers = axum::http::HeaderMap::new();
    json_headers.insert(
        axum::http::header::CONTENT_TYPE,
        "application/json".parse().unwrap(),
    );
    let alice = crate::application::AuthenticatedPrincipal::new("tenant-a", "alice").unwrap();
    let sid = uuid::Uuid::new_v4();

    let resp = dispatcher
        .dispatch_with_principal(
            "plan_table_transfer",
            super::rpc::RequestId("alias-transfer".into()),
            &json_headers,
            axum::body::Bytes::from(
                serde_json::to_vec(&json!({
                    "request": {
                        "sourceConnectionId": conn_reporting_default,
                        "source_database": "app_prod",
                        "targetConnectionId": conn_single_app,
                        "targetDatabase": "app_prod",
                        "tables": []
                    }
                }))
                .unwrap(),
            ),
            Some(sid),
            AuthorizationLevel::Sensitive,
            Some(alice.clone()),
        )
        .await;
    assert_eq!(resp.status(), axum::http::StatusCode::FORBIDDEN);
    let body_bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let body: Value = serde_json::from_slice(&body_bytes).unwrap();
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED, "{body}");

    let resp = dispatcher
        .dispatch_with_principal(
            "export_table_to_sql",
            super::rpc::RequestId("export-nested-db".into()),
            &json_headers,
            axum::body::Bytes::from(
                serde_json::to_vec(&json!({
                    "connectionId": conn_single_app,
                    "options": {
                        "table": "users",
                        "content": "structure_and_data",
                        "schema": null,
                        "database": "reporting"
                    }
                }))
                .unwrap(),
            ),
            Some(sid),
            AuthorizationLevel::Sensitive,
            Some(alice.clone()),
        )
        .await;
    assert_eq!(resp.status(), axum::http::StatusCode::FORBIDDEN);
    let body_bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let body: Value = serde_json::from_slice(&body_bytes).unwrap();
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED, "{body}");

    let resp = dispatcher
        .dispatch_with_principal(
            "import_table_from_sql",
            super::rpc::RequestId("import-nested-db".into()),
            &json_headers,
            axum::body::Bytes::from(
                serde_json::to_vec(&json!({
                    "connectionId": conn_single_app,
                    "uploadToken": "tok",
                    "options": {
                        "ifExists": "fail",
                        "schema": null,
                        "database": "reporting"
                    }
                }))
                .unwrap(),
            ),
            Some(sid),
            AuthorizationLevel::Sensitive,
            Some(alice.clone()),
        )
        .await;
    assert_eq!(resp.status(), axum::http::StatusCode::FORBIDDEN);
    let body_bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
        .await
        .unwrap();
    let body: Value = serde_json::from_slice(&body_bytes).unwrap();
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED, "{body}");

    for (cmd, target_id) in [
        ("get_database_sql_capabilities", conn_bob.as_str()),
        ("get_database_sql_capabilities", "provisioned-missing"),
        ("read_table_sql_header", conn_bob.as_str()),
        ("read_table_sql_header", "provisioned-missing"),
    ] {
        let payload = if cmd == "read_table_sql_header" {
            json!({"connectionId": target_id, "uploadToken": "tok"})
        } else {
            json!({"connectionId": target_id})
        };
        let resp = dispatcher
            .dispatch_with_principal(
                cmd,
                super::rpc::RequestId(format!("probe-{cmd}-{target_id}")),
                &json_headers,
                axum::body::Bytes::from(serde_json::to_vec(&payload).unwrap()),
                Some(sid),
                AuthorizationLevel::Sensitive,
                Some(alice.clone()),
            )
            .await;
        assert_eq!(
            resp.status(),
            axum::http::StatusCode::FORBIDDEN,
            "{cmd} on {target_id}"
        );
        let body_bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&body_bytes).unwrap();
        assert_eq!(
            body["error"]["code"], TENANT_ACCESS_DENIED,
            "{cmd} on {target_id}: {body}"
        );
    }

    // Zero driver calls should have been made by any of the denied attempts above.
    assert!(
        schemaless_driver.calls().is_empty(),
        "denied attempts must never reach driver: {:?}",
        schemaless_driver.calls()
    );
}

#[tokio::test]
async fn another_tenants_grant_change_does_not_perturb_open_transaction_session_key() {
    let driver = FakeTenantDriver::new("fake_tenant_tx_isolation", true);
    crate::drivers::registry::register_driver(driver.clone()).await;

    let harness = TenantTestHarness::start(AccessScope::Tenant).await;
    let conn_a = harness
        .provision_connection("tx-a", "fake_tenant_tx_isolation", json!("app_prod"))
        .await;
    let conn_b = harness
        .provision_connection(
            "tx-b",
            "fake_tenant_tx_isolation",
            json!(["billing", "archive"]),
        )
        .await;

    harness
        .put_grant("tenant-a", "alice", &conn_a, Some(vec!["app_prod"]))
        .await;
    harness
        .put_grant("tenant-b", "bob", &conn_b, Some(vec!["billing", "archive"]))
        .await;

    let (alice_cookie, alice_csrf, _) = harness.sign_in(Some("tenant-a"), "alice").await;

    // Alice opens a transaction on tab-alice.
    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "execute_query",
            json!({
                "connectionId": conn_a,
                "database": "app_prod",
                "sessionId": "tab-alice",
                "query": "BEGIN"
            }),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let begin_key = driver.calls()[0]
        .session_key
        .clone()
        .expect("BEGIN must pin a session key");

    // Operator narrows and then revokes Bob's grant in tenant-b.
    assert_eq!(
        harness
            .put_grant("tenant-b", "bob", &conn_b, Some(vec!["billing"]))
            .await
            .status(),
        200
    );
    assert_eq!(
        harness
            .delete_grant("tenant-b", "bob", &conn_b)
            .await
            .status(),
        204
    );

    // Alice runs COMMIT on tab-alice: it must hit the EXACT same pinned session key!
    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "execute_query",
            json!({
                "connectionId": conn_a,
                "database": "app_prod",
                "sessionId": "tab-alice",
                "query": "COMMIT"
            }),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    let commit_key = driver.calls()[1]
        .session_key
        .clone()
        .expect("COMMIT must use the pinned session key");
    assert_eq!(
        commit_key, begin_key,
        "another tenant's grant change must not change Alice's query_sessions key"
    );
}

#[tokio::test]
async fn tenant_workspace_storage_is_isolated_per_principal_and_enforces_grants() {
    let driver = FakeTenantDriver::new("fake_tenant_workspace", true);
    crate::drivers::registry::register_driver(driver.clone()).await;

    let harness = TenantTestHarness::start(AccessScope::Tenant).await;
    let conn_a = harness
        .provision_connection("cust-a", "fake_tenant_workspace", json!("app_prod"))
        .await;
    let conn_b = harness
        .provision_connection("cust-b", "fake_tenant_workspace", json!("billing"))
        .await;

    // Grant both Alice and Carol (same tenant!) access to conn_a (scoped to app_prod),
    // and Bob (different tenant) access to conn_b.
    assert_eq!(
        harness
            .put_grant("tenant-a", "alice", &conn_a, Some(vec!["app_prod"]))
            .await
            .status(),
        200
    );
    assert_eq!(
        harness
            .put_grant("tenant-a", "carol", &conn_a, Some(vec!["app_prod"]))
            .await
            .status(),
        200
    );
    assert_eq!(
        harness
            .put_grant("tenant-b", "bob", &conn_b, Some(vec!["billing"]))
            .await
            .status(),
        200
    );

    let (alice_cookie, alice_csrf, _) = harness.sign_in(Some("tenant-a"), "alice").await;
    let (carol_cookie, carol_csrf, _) = harness.sign_in(Some("tenant-a"), "carol").await;
    let (bob_cookie, bob_csrf, _) = harness.sign_in(Some("tenant-b"), "bob").await;

    // 1. Saved queries: Alice saves on conn_a; Carol (same tenant, same connection) sees [];
    // Bob (different tenant) gets 403 tenant_access_denied on conn_a.
    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "save_query",
            json!({
                "connectionId": conn_a,
                "name": "Alice Report",
                "sql": "SELECT 1",
                "database": "app_prod"
            }),
        )
        .await;
    assert_eq!(status, 200, "alice save_query: {body}");
    let saved_id = body["data"]["id"]
        .as_str()
        .expect("saved query id")
        .to_string();

    // Disallowed database on save_query is rejected.
    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "save_query",
            json!({
                "connectionId": conn_a,
                "name": "Forbidden DB",
                "sql": "SELECT 2",
                "database": "reporting"
            }),
        )
        .await;
    assert_eq!(status, 403, "save_query disallowed db: {body}");
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);

    // Cross-tenant connectionId on update_saved_query fails closed in tenant mode.
    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "update_saved_query",
            json!({
                "connectionId": conn_b,
                "id": saved_id,
                "name": "Hijack",
                "sql": "SELECT 99"
            }),
        )
        .await;
    assert_eq!(status, 403, "update_saved_query cross-tenant: {body}");
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);

    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "get_saved_queries",
            json!({"connectionId": conn_a}),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["data"].as_array().unwrap().len(), 1);

    let (status, body) = harness
        .rpc(
            &carol_cookie,
            &carol_csrf,
            Some("tenant-a"),
            "carol",
            "get_saved_queries",
            json!({"connectionId": conn_a}),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        body["data"].as_array().unwrap().len(),
        0,
        "Carol must not see Alice's saved queries even on a shared connection"
    );

    let (status, body) = harness
        .rpc(
            &bob_cookie,
            &bob_csrf,
            Some("tenant-b"),
            "bob",
            "get_saved_queries",
            json!({"connectionId": conn_a}),
        )
        .await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);

    // 2. Query history: isolated per principal and grant-checked.
    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "add_query_history_entry",
            json!({
                "connectionId": conn_a,
                "sql": "SELECT * FROM users",
                "executedAt": "2026-12-18T00:00:00Z",
                "status": "success",
                "database": "app_prod"
            }),
        )
        .await;
    assert_eq!(status, 200, "alice add_query_history_entry: {body}");

    let (status, body) = harness
        .rpc(
            &carol_cookie,
            &carol_csrf,
            Some("tenant-a"),
            "carol",
            "get_query_history",
            json!({"connectionId": conn_a}),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["data"]["entries"].as_array().unwrap().len(), 0);

    // 3. Notebooks: isolated per principal and grant-checked.
    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "create_notebook",
            json!({
                "connectionId": conn_a,
                "notebookId": "nb-1",
                "content": "{\"title\":\"Alice NB\",\"cells\":[]}"
            }),
        )
        .await;
    assert_eq!(status, 200, "alice create_notebook: {body}");

    let (status, body) = harness
        .rpc(
            &carol_cookie,
            &carol_csrf,
            Some("tenant-a"),
            "carol",
            "list_notebooks",
            json!({"connectionId": conn_a}),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["data"].as_array().unwrap().len(), 0);

    let (status, body) = harness
        .rpc(
            &bob_cookie,
            &bob_csrf,
            Some("tenant-b"),
            "bob",
            "list_notebooks",
            json!({"connectionId": conn_a}),
        )
        .await;
    assert_eq!(status, 403, "{body}");
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);

    // 4. UI state: isolated per principal + ui-state://changed delivered to all sessions of the same principal.
    let (alice_cookie_2, _alice_csrf_2, _) = harness.sign_in(Some("tenant-a"), "alice").await;
    let mut alice_ws = harness.connect_ws(&alice_cookie, "tenant-a", "alice").await;
    let mut alice_ws_2 = harness
        .connect_ws(&alice_cookie_2, "tenant-a", "alice")
        .await;
    let mut bob_ws = harness.connect_ws(&bob_cookie, "tenant-b", "bob").await;
    let sub = tokio_tungstenite::tungstenite::Message::Text(
        json!({"type": "subscribe", "events": ["ui-state://changed"]}).to_string(),
    );
    futures::SinkExt::send(&mut alice_ws, sub.clone())
        .await
        .unwrap();
    futures::SinkExt::send(&mut alice_ws_2, sub.clone())
        .await
        .unwrap();
    futures::SinkExt::send(&mut bob_ws, sub).await.unwrap();
    // Consume the initial subscribed acknowledgements before triggering set_ui_state.
    let _ = tokio::time::timeout(Duration::from_secs(2), alice_ws.next())
        .await
        .expect("alice subscribe ack");
    let _ = tokio::time::timeout(Duration::from_secs(2), alice_ws_2.next())
        .await
        .expect("alice second-browser subscribe ack");
    let _ = tokio::time::timeout(Duration::from_secs(2), bob_ws.next())
        .await
        .expect("bob subscribe ack");

    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "set_ui_state",
            json!({"key": "tabularis_sidebar_width", "value": 320}),
        )
        .await;
    assert_eq!(status, 200, "alice set_ui_state: {body}");

    // Both of Alice's browser sessions receive ui-state://changed; Bob must not.
    for (label, ws) in [
        ("alice session 1", &mut alice_ws),
        ("alice session 2", &mut alice_ws_2),
    ] {
        let event = tokio::time::timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap_or_else(|_| panic!("{label} should receive ui-state://changed"))
            .expect("ws frame")
            .expect("ws ok");
        assert!(
            event.to_string().contains("ui-state://changed"),
            "{label} unexpected event: {event}"
        );
    }
    let bob_recv = tokio::time::timeout(Duration::from_millis(200), bob_ws.next()).await;
    assert!(
        bob_recv.is_err(),
        "Bob must NOT receive Alice's ui-state://changed event: {bob_recv:?}"
    );

    let (status, body) = harness
        .rpc(
            &carol_cookie,
            &carol_csrf,
            Some("tenant-a"),
            "carol",
            "get_ui_state",
            json!({"keys": ["tabularis_sidebar_width"]}),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert!(
        body["data"].get("tabularis_sidebar_width").is_none(),
        "Carol must not see Alice's UI state: {body}"
    );

    // 5. Revoking Alice's grant for conn_a immediately blocks workspace commands on conn_a,
    // while Carol's grant on conn_a continues working.
    assert_eq!(
        harness
            .delete_grant("tenant-a", "alice", &conn_a)
            .await
            .status(),
        204
    );
    for cmd in ["get_saved_queries", "get_query_history", "list_notebooks"] {
        let (status, body) = harness
            .rpc(
                &alice_cookie,
                &alice_csrf,
                Some("tenant-a"),
                "alice",
                cmd,
                json!({"connectionId": conn_a}),
            )
            .await;
        assert_eq!(status, 403, "revoked {cmd}: {body}");
        assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);
    }
    let (status, body) = harness
        .rpc(
            &carol_cookie,
            &carol_csrf,
            Some("tenant-a"),
            "carol",
            "list_notebooks",
            json!({"connectionId": conn_a}),
        )
        .await;
    assert_eq!(status, 200, "Carol unaffected after Alice revoked: {body}");
}

#[tokio::test]
async fn tenant_workspace_honors_root_history_limit_and_rejects_disallowed_database_mutations() {
    let harness = TenantTestHarness::start(AccessScope::Tenant).await;
    // Configure an instance-wide query_history_max_entries in the root config.json;
    // tenant partitions do not have their own config.json and must honor this limit.
    std::fs::write(
        harness._temp.path().join("config.json"),
        serde_json::to_string(&json!({ "queryHistoryMaxEntries": 2 })).unwrap(),
    )
    .unwrap();

    let driver_id = "fake_tenant_workspace_limit";
    crate::drivers::registry::register_driver(FakeTenantDriver::new(driver_id, true)).await;
    let conn_id = harness
        .provision_connection(
            "limit-conn",
            driver_id,
            json!(["db_allowed", "db_forbidden"]),
        )
        .await;
    assert_eq!(
        harness
            .put_grant("tenant-a", "alice", &conn_id, Some(vec!["db_allowed"]))
            .await
            .status(),
        200
    );
    let (cookie, csrf, _) = harness.sign_in(Some("tenant-a"), "alice").await;

    // 1. Root config.json query_history_max_entries = 2 caps Alice's tenant history.
    for i in 1..=3 {
        let (status, body) = harness
            .rpc(
                &cookie,
                &csrf,
                Some("tenant-a"),
                "alice",
                "add_query_history_entry",
                json!({
                    "connectionId": conn_id,
                    "sql": format!("SELECT {i}"),
                    "executedAt": format!("2026-12-20T00:00:0{i}Z"),
                    "status": "success",
                    "database": "db_allowed"
                }),
            )
            .await;
        assert_eq!(status, 200, "add history {i}: {body}");
    }
    let (status, body) = harness
        .rpc(
            &cookie,
            &csrf,
            Some("tenant-a"),
            "alice",
            "get_query_history",
            json!({"connectionId": conn_id}),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        body["data"]["entries"].as_array().unwrap().len(),
        2,
        "tenant history must honor root config.json query_history_max_entries=2: {body}"
    );

    // 2. Disallowed database is rejected for update_saved_query, add_query_history_entry,
    // and get_query_history_insights.
    let (status, saved) = harness
        .rpc(
            &cookie,
            &csrf,
            Some("tenant-a"),
            "alice",
            "save_query",
            json!({
                "connectionId": conn_id,
                "name": "Allowed query",
                "sql": "SELECT 1",
                "database": "db_allowed"
            }),
        )
        .await;
    assert_eq!(status, 200, "{saved}");
    let query_id = saved["data"]["id"].as_str().unwrap().to_string();

    let (status, body) = harness
        .rpc(
            &cookie,
            &csrf,
            Some("tenant-a"),
            "alice",
            "update_saved_query",
            json!({
                "connectionId": conn_id,
                "id": query_id,
                "name": "Escaped query",
                "sql": "SELECT 2",
                "database": "db_forbidden"
            }),
        )
        .await;
    assert_eq!(status, 403, "update_saved_query disallowed db: {body}");
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);

    let (status, body) = harness
        .rpc(
            &cookie,
            &csrf,
            Some("tenant-a"),
            "alice",
            "add_query_history_entry",
            json!({
                "connectionId": conn_id,
                "sql": "SELECT 99",
                "executedAt": "2026-12-20T00:00:09Z",
                "status": "success",
                "database": "db_forbidden"
            }),
        )
        .await;
    assert_eq!(status, 403, "add_query_history_entry disallowed db: {body}");
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);

    let (status, body) = harness
        .rpc(
            &cookie,
            &csrf,
            Some("tenant-a"),
            "alice",
            "get_query_history_insights",
            json!({
                "connectionId": conn_id,
                "database": "db_forbidden"
            }),
        )
        .await;
    assert_eq!(
        status, 403,
        "get_query_history_insights disallowed db: {body}"
    );
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);
}

#[tokio::test]
async fn instance_scope_writes_workspace_data_to_root_config_dir() {
    let harness = TenantTestHarness::start(AccessScope::Instance).await;
    let driver_id = "fake_tenant_instance_workspace";
    crate::drivers::registry::register_driver(FakeTenantDriver::new(driver_id, true)).await;
    let conn_id = harness
        .provision_connection("inst-conn", driver_id, json!("main_db"))
        .await;
    let (cookie, csrf, _) = harness.sign_in(None, "alice").await;

    let (status, body) = harness
        .rpc(
            &cookie,
            &csrf,
            None,
            "alice",
            "save_query",
            json!({
                "connectionId": conn_id,
                "name": "Instance Query",
                "sql": "SELECT 1",
                "database": "main_db"
            }),
        )
        .await;
    assert_eq!(status, 200, "instance save_query: {body}");
    assert!(
        harness._temp.path().join("saved_queries").exists(),
        "instance scope must write saved_queries under root config dir"
    );
    assert!(
        !harness._temp.path().join("tenants").exists(),
        "instance scope must not create a tenants/ directory"
    );
}

#[derive(Clone)]
struct FakeMetadataTenantDriver {
    manifest: PluginManifest,
    metadata_cache: Arc<crate::plugins::connection_metadata::ConnectionMetadataCache>,
    discovery_calls: Arc<Mutex<Vec<Option<String>>>>,
}

impl FakeMetadataTenantDriver {
    fn new(id: &str) -> Self {
        let mut manifest = crate::drivers::mysql::MysqlDriver::new().manifest().clone();
        manifest.id = id.to_string();
        manifest.name = id.to_string();
        manifest.is_builtin = false;
        manifest.capabilities.schemas = true;
        Self {
            manifest,
            metadata_cache: Arc::new(
                crate::plugins::connection_metadata::ConnectionMetadataCache::default(),
            ),
            discovery_calls: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn discovery_calls(&self) -> Vec<Option<String>> {
        self.discovery_calls.lock().unwrap().clone()
    }
}

#[async_trait]
impl DatabaseDriver for FakeMetadataTenantDriver {
    fn manifest(&self) -> &PluginManifest {
        &self.manifest
    }

    fn has_connection_metadata(&self) -> bool {
        true
    }

    async fn for_connection(
        &self,
        params: &ConnectionParams,
    ) -> Result<Option<Arc<dyn DatabaseDriver>>, String> {
        let cell = self.metadata_cache.entry(params).await?;
        let discovery_calls = self.discovery_calls.clone();
        let manifest = self.manifest.clone();
        let metadata = cell
            .get_or_try_init(|| async move {
                let scope = crate::application::access_control::current_tenant_cache_scope();
                discovery_calls.lock().unwrap().push(scope.clone());
                let mut type_mappings = HashMap::new();
                type_mappings.insert(
                    "TENANT_TAG".to_string(),
                    scope.unwrap_or_else(|| "instance".to_string()),
                );
                Ok::<_, String>(crate::plugins::connection_metadata::ConnectionMetadata {
                    capabilities: manifest.capabilities.clone(),
                    data_types: Vec::new(),
                    type_mappings,
                })
            })
            .await?;
        let mut resolved_manifest = self.manifest.clone();
        resolved_manifest.capabilities = metadata.capabilities.clone();
        resolved_manifest.type_mappings = metadata.type_mappings.clone();
        Ok(Some(Arc::new(Self {
            manifest: resolved_manifest,
            metadata_cache: self.metadata_cache.clone(),
            discovery_calls: self.discovery_calls.clone(),
        })))
    }

    async fn invalidate_connection_metadata(&self, connection_id: Option<&str>) {
        self.metadata_cache.invalidate(connection_id).await;
    }

    async fn invalidate_tenant_connection_metadata(
        &self,
        tenant_id: &str,
        connection_id: Option<&str>,
    ) {
        self.metadata_cache
            .invalidate_for_tenant(tenant_id, connection_id)
            .await;
    }

    fn get_data_types(&self) -> Vec<DataTypeInfo> {
        Vec::new()
    }

    fn build_connection_url(&self, params: &ConnectionParams) -> Result<String, String> {
        Ok(format!(
            "{}://{}",
            self.manifest.id,
            params.database.primary()
        ))
    }

    async fn ping(&self, _params: &ConnectionParams) -> Result<(), String> {
        Ok(())
    }
    async fn test_connection(&self, _params: &ConnectionParams) -> Result<(), String> {
        Ok(())
    }
    async fn get_databases(&self, _params: &ConnectionParams) -> Result<Vec<String>, String> {
        Ok(vec!["app_prod".into()])
    }
    async fn get_schemas(&self, _params: &ConnectionParams) -> Result<Vec<String>, String> {
        Ok(vec!["public".into()])
    }
    async fn get_tables(
        &self,
        _params: &ConnectionParams,
        _schema: Option<&str>,
    ) -> Result<Vec<TableInfo>, String> {
        Ok(Vec::new())
    }
    async fn get_columns(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _schema: Option<&str>,
    ) -> Result<Vec<TableColumn>, String> {
        Ok(Vec::new())
    }
    async fn get_foreign_keys(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _schema: Option<&str>,
    ) -> Result<Vec<ForeignKey>, String> {
        Ok(Vec::new())
    }
    async fn get_indexes(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _schema: Option<&str>,
    ) -> Result<Vec<Index>, String> {
        Ok(Vec::new())
    }
    async fn get_views(
        &self,
        _params: &ConnectionParams,
        _schema: Option<&str>,
    ) -> Result<Vec<ViewInfo>, String> {
        Ok(Vec::new())
    }
    async fn get_view_definition(
        &self,
        _params: &ConnectionParams,
        _view: &str,
        _schema: Option<&str>,
    ) -> Result<String, String> {
        Ok(String::new())
    }
    async fn get_view_columns(
        &self,
        _params: &ConnectionParams,
        _view: &str,
        _schema: Option<&str>,
    ) -> Result<Vec<TableColumn>, String> {
        Ok(Vec::new())
    }
    async fn create_view(
        &self,
        _params: &ConnectionParams,
        _name: &str,
        _def: &str,
        _schema: Option<&str>,
    ) -> Result<(), String> {
        Ok(())
    }
    async fn alter_view(
        &self,
        _params: &ConnectionParams,
        _name: &str,
        _def: &str,
        _schema: Option<&str>,
    ) -> Result<(), String> {
        Ok(())
    }
    async fn drop_view(
        &self,
        _params: &ConnectionParams,
        _name: &str,
        _schema: Option<&str>,
    ) -> Result<(), String> {
        Ok(())
    }
    async fn get_routines(
        &self,
        _params: &ConnectionParams,
        _schema: Option<&str>,
    ) -> Result<Vec<RoutineInfo>, String> {
        Ok(Vec::new())
    }
    async fn get_routine_parameters(
        &self,
        _params: &ConnectionParams,
        _routine: &str,
        _schema: Option<&str>,
        _identity_args: Option<&str>,
    ) -> Result<Vec<RoutineParameter>, String> {
        Ok(Vec::new())
    }
    async fn get_routine_definition(
        &self,
        _params: &ConnectionParams,
        _routine: &str,
        _routine_type: &str,
        _schema: Option<&str>,
        _identity_args: Option<&str>,
    ) -> Result<String, String> {
        Ok(String::new())
    }
    async fn execute_query(
        &self,
        params: &ConnectionParams,
        query: &str,
        _limit: Option<u32>,
        _page: u32,
        _schema: Option<&str>,
    ) -> Result<QueryResult, String> {
        // When the query encodes `POOL:<sqlite_path>`, open a real SQLite pool
        // through `pool_manager` inside the active tenant task scope so tests
        // can verify end-to-end pool partitioning and revocation teardown.
        if let Some(path) = query.strip_prefix("POOL:") {
            let sqlite_params = ConnectionParams {
                driver: "sqlite".to_string(),
                database: crate::models::DatabaseSelection::Single(path.to_string()),
                connection_id: params.connection_id.clone(),
                ..Default::default()
            };
            let _pool = crate::pool_manager::get_sqlite_pool_with_id(
                &sqlite_params,
                params.connection_id.as_deref(),
            )
            .await?;
        }
        Ok(QueryResult {
            columns: vec!["ok".into()],
            rows: vec![vec![json!(1)]],
            affected_rows: 0,
            truncated: false,
            pagination: None,
            additional_results: None,
            column_sources: None,
            server_time_ms: None,
            fetch_time_ms: None,
        })
    }
    async fn insert_record(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _data: HashMap<String, Value>,
        _schema: Option<&str>,
        _max_blob_size: u64,
    ) -> Result<u64, String> {
        Ok(0)
    }
    async fn update_record(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _pk_map: &HashMap<String, Value>,
        _col: &str,
        _val: Value,
        _schema: Option<&str>,
        _max_blob_size: u64,
    ) -> Result<u64, String> {
        Ok(0)
    }
    async fn delete_record(
        &self,
        _params: &ConnectionParams,
        _table: &str,
        _pk_map: &HashMap<String, Value>,
        _schema: Option<&str>,
    ) -> Result<u64, String> {
        Ok(0)
    }
    async fn get_schema_snapshot(
        &self,
        _params: &ConnectionParams,
        _schema: Option<&str>,
    ) -> Result<Vec<TableSchema>, String> {
        Ok(Vec::new())
    }
    async fn get_all_columns_batch(
        &self,
        _params: &ConnectionParams,
        _schema: Option<&str>,
    ) -> Result<HashMap<String, Vec<TableColumn>>, String> {
        Ok(HashMap::new())
    }
    async fn get_all_foreign_keys_batch(
        &self,
        _params: &ConnectionParams,
        _schema: Option<&str>,
    ) -> Result<HashMap<String, Vec<ForeignKey>>, String> {
        Ok(HashMap::new())
    }
}

#[tokio::test]
async fn cross_tenant_metadata_and_sqlite_pool_caches_are_isolated_and_cleaned_on_revocation() {
    let harness = TenantTestHarness::start(AccessScope::Tenant).await;
    let meta_driver_id = "fake_tenant_metadata_cache_iso";
    let meta_driver = FakeMetadataTenantDriver::new(meta_driver_id);
    crate::drivers::registry::register_driver(meta_driver.clone()).await;

    // 1. Plugin connection metadata cache isolation across two tenants sharing a connection ID
    let shared_meta_conn = harness
        .provision_connection("shared-meta", meta_driver_id, json!("app_prod"))
        .await;
    assert_eq!(
        harness
            .put_grant("tenant-a", "alice", &shared_meta_conn, None)
            .await
            .status(),
        200
    );
    assert_eq!(
        harness
            .put_grant("tenant-b", "bob", &shared_meta_conn, None)
            .await
            .status(),
        200
    );

    let (alice_cookie, alice_csrf, _) = harness.sign_in(Some("tenant-a"), "alice").await;
    let (bob_cookie, bob_csrf, _) = harness.sign_in(Some("tenant-b"), "bob").await;

    // Alice discovers metadata tagged with tenant-a; second call hits tenant-a's cache.
    let (status, body_a1) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "get_connection_metadata",
            json!({ "connectionId": shared_meta_conn }),
        )
        .await;
    assert_eq!(status, 200, "alice metadata 1: {body_a1}");
    assert_eq!(body_a1["data"]["type_mappings"]["TENANT_TAG"], "tenant-a");
    let (status, body_a2) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "get_connection_metadata",
            json!({ "connectionId": shared_meta_conn }),
        )
        .await;
    assert_eq!(status, 200, "alice metadata 2: {body_a2}");
    assert_eq!(meta_driver.discovery_calls(), vec![Some("tenant-a".into())]);

    // Bob MUST NOT receive tenant-a's cached metadata; Bob gets his own tenant-b discovery!
    let (status, body_b1) = harness
        .rpc(
            &bob_cookie,
            &bob_csrf,
            Some("tenant-b"),
            "bob",
            "get_connection_metadata",
            json!({ "connectionId": shared_meta_conn }),
        )
        .await;
    assert_eq!(status, 200, "bob metadata 1: {body_b1}");
    assert_eq!(body_b1["data"]["type_mappings"]["TENANT_TAG"], "tenant-b");
    assert_eq!(
        meta_driver.discovery_calls(),
        vec![Some("tenant-a".into()), Some("tenant-b".into())]
    );

    // Revoking Alice's grant invalidates tenant-a's metadata cache without evicting tenant-b's!
    assert_eq!(
        harness
            .delete_grant("tenant-a", "alice", &shared_meta_conn)
            .await
            .status(),
        204
    );
    let (status, body_b2) = harness
        .rpc(
            &bob_cookie,
            &bob_csrf,
            Some("tenant-b"),
            "bob",
            "get_connection_metadata",
            json!({ "connectionId": shared_meta_conn }),
        )
        .await;
    assert_eq!(status, 200, "bob metadata still cached: {body_b2}");
    assert_eq!(
        meta_driver.discovery_calls().len(),
        2,
        "revoking tenant-a must not evict tenant-b's cached metadata"
    );

    // Re-granting Alice forces a fresh discovery for tenant-a (old entry was invalidated).
    assert_eq!(
        harness
            .put_grant("tenant-a", "alice", &shared_meta_conn, None)
            .await
            .status(),
        200
    );
    let (status, body_a3) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "get_connection_metadata",
            json!({ "connectionId": shared_meta_conn }),
        )
        .await;
    assert_eq!(status, 200, "alice metadata after re-grant: {body_a3}");
    assert_eq!(
        meta_driver.discovery_calls(),
        vec![
            Some("tenant-a".into()),
            Some("tenant-b".into()),
            Some("tenant-a".into()),
        ]
    );

    // 2. Built-in connection pool isolation end-to-end through tenant RPCs + revocation teardown.
    let sqlite_file = harness._temp.path().join("shared_tenant.sqlite");
    std::fs::File::create(&sqlite_file).unwrap();
    let sqlite_path = sqlite_file.to_string_lossy().into_owned();
    let pool_query = format!("POOL:{sqlite_path}");
    let shared_pool_conn = harness
        .provision_connection("shared-pool", meta_driver_id, json!("app_prod"))
        .await;
    assert_eq!(
        harness
            .put_grant("tenant-a", "alice", &shared_pool_conn, None)
            .await
            .status(),
        200
    );
    assert_eq!(
        harness
            .put_grant("tenant-b", "bob", &shared_pool_conn, None)
            .await
            .status(),
        200
    );

    let (status, body) = harness
        .rpc(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            "execute_query",
            json!({ "connectionId": shared_pool_conn, "query": pool_query }),
        )
        .await;
    assert_eq!(status, 200, "alice pooled query: {body}");
    assert_eq!(
        crate::pool_manager::sqlite_pool_count_for_tenant_test("tenant-a", &shared_pool_conn).await,
        1
    );
    assert_eq!(
        crate::pool_manager::sqlite_pool_count_for_tenant_test("tenant-b", &shared_pool_conn).await,
        0
    );

    let (status, body) = harness
        .rpc(
            &bob_cookie,
            &bob_csrf,
            Some("tenant-b"),
            "bob",
            "execute_query",
            json!({ "connectionId": shared_pool_conn, "query": pool_query }),
        )
        .await;
    assert_eq!(status, 200, "bob pooled query: {body}");
    assert_eq!(
        crate::pool_manager::sqlite_pool_count_for_tenant_test("tenant-b", &shared_pool_conn).await,
        1
    );

    // Revoking Alice's grant closes tenant-a's pool while keeping tenant-b's pool open.
    assert_eq!(
        harness
            .delete_grant("tenant-a", "alice", &shared_pool_conn)
            .await
            .status(),
        204
    );
    assert_eq!(
        crate::pool_manager::sqlite_pool_count_for_tenant_test("tenant-a", &shared_pool_conn).await,
        0
    );
    assert_eq!(
        crate::pool_manager::sqlite_pool_count_for_tenant_test("tenant-b", &shared_pool_conn).await,
        1
    );
    let (status, body) = harness
        .rpc(
            &bob_cookie,
            &bob_csrf,
            Some("tenant-b"),
            "bob",
            "execute_query",
            json!({ "connectionId": shared_pool_conn, "query": pool_query }),
        )
        .await;
    assert_eq!(status, 200, "bob pooled query after alice revoke: {body}");
    crate::pool_manager::close_pools_for_connection_id("sqlite", &shared_pool_conn).await;
}

#[tokio::test]
async fn group_grants_union_live_narrowing_revocation_and_forged_groups_headers() {
    let harness = TenantTestHarness::start_with_proxy_groups(AccessScope::Tenant).await;
    let driver_id = "fake_tenant_group_grants";
    let driver = FakeTenantDriver::new(driver_id, true);
    crate::drivers::registry::register_driver(driver.clone()).await;

    let conn_eng = harness
        .provision_connection(
            "eng-pg",
            driver_id,
            json!(["app_prod", "staging", "reporting", "admin_db"]),
        )
        .await;
    let conn_b = harness
        .provision_connection("tenant-b-pg", driver_id, json!("billing"))
        .await;

    // Group grant for tenant-a/eng: ["app_prod", "staging"]
    assert_eq!(
        harness
            .put_group_grant(
                "tenant-a",
                "eng",
                &conn_eng,
                Some(vec!["app_prod", "staging"])
            )
            .await
            .status(),
        200
    );
    // User grant for tenant-a/alice: ["reporting"] (unions with eng group!)
    assert_eq!(
        harness
            .put_grant("tenant-a", "alice", &conn_eng, Some(vec!["reporting"]))
            .await
            .status(),
        200
    );
    // Unrestricted group grant for tenant-a/superusers -> None
    assert_eq!(
        harness
            .put_group_grant("tenant-a", "superusers", &conn_eng, None)
            .await
            .status(),
        200
    );
    // Tenant B group grant for tenant-b/eng on conn_b
    assert_eq!(
        harness
            .put_group_grant("tenant-b", "eng", &conn_b, None)
            .await
            .status(),
        200
    );

    // Sign in Alice (tenant-a, groups: eng), Eve (tenant-a, groups: eng, no user grant),
    // Dave (tenant-a, groups: eng,superusers + restricted user grant),
    // Charlie (tenant-b, groups: eng), and user literally named "eng" (tenant-a, no groups).
    let (alice_cookie, alice_csrf, alice_session) = harness
        .sign_in_with_groups(Some("tenant-a"), "alice", Some("eng"))
        .await;
    assert_eq!(
        alice_session["principal"],
        json!({ "tenantId": "tenant-a", "userId": "alice", "groups": ["eng"] })
    );
    let (eve_cookie, eve_csrf, _) = harness
        .sign_in_with_groups(Some("tenant-a"), "eve", Some(" eng "))
        .await;
    assert_eq!(
        harness
            .put_grant("tenant-a", "dave", &conn_eng, Some(vec!["app_prod"]))
            .await
            .status(),
        200
    );
    let (dave_cookie, dave_csrf, dave_session) = harness
        .sign_in_with_groups(Some("tenant-a"), "dave", Some("superusers, eng"))
        .await;
    assert_eq!(
        dave_session["principal"]["groups"],
        json!(["eng", "superusers"])
    );
    let (charlie_cookie, charlie_csrf, _) = harness
        .sign_in_with_groups(Some("tenant-b"), "charlie", Some("eng"))
        .await;
    let (user_eng_cookie, user_eng_csrf, _) = harness.sign_in(Some("tenant-a"), "eng").await;

    // 1. User + Group union: Alice sees ["reporting", "app_prod", "staging"], denied admin_db.
    let (status, body) = harness
        .rpc_with_groups(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            Some("eng"),
            "execute_query",
            json!({ "connectionId": conn_eng, "database": "app_prod", "query": "SELECT 1" }),
        )
        .await;
    assert_eq!(status, 200, "alice via group eng: {body}");
    let (status, body) = harness
        .rpc_with_groups(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            Some("eng"),
            "execute_query",
            json!({ "connectionId": conn_eng, "database": "reporting", "query": "SELECT 1" }),
        )
        .await;
    assert_eq!(status, 200, "alice via user grant: {body}");
    let (status, body) = harness
        .rpc_with_groups(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            Some("eng"),
            "execute_query",
            json!({ "connectionId": conn_eng, "database": "admin_db", "query": "SELECT 1" }),
        )
        .await;
    assert_eq!(status, 403, "alice denied admin_db: {body}");
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);

    // 2. Restricted user grant + unrestricted group grant => unrestricted for Dave.
    let (status, body) = harness
        .rpc_with_groups(
            &dave_cookie,
            &dave_csrf,
            Some("tenant-a"),
            "dave",
            Some("eng,superusers"),
            "execute_query",
            json!({ "connectionId": conn_eng, "database": "admin_db", "query": "SELECT 1" }),
        )
        .await;
    assert_eq!(status, 200, "dave unrestricted union: {body}");
    // Reordering groups in x-tabularis-groups ("eng,superusers" vs "superusers, eng")
    // keeps Dave's existing session cookie valid (no spurious invalidation).
    let (status, _) = harness
        .rpc_with_groups(
            &dave_cookie,
            &dave_csrf,
            Some("tenant-a"),
            "dave",
            Some("superusers,eng"),
            "get_connections",
            json!({}),
        )
        .await;
    assert_eq!(status, 200);

    // 3. Cross-tenant group isolation & user-vs-group subject-type isolation.
    let (status, body) = harness
        .rpc_with_groups(
            &charlie_cookie,
            &charlie_csrf,
            Some("tenant-b"),
            "charlie",
            Some("eng"),
            "execute_query",
            json!({ "connectionId": conn_eng, "database": "app_prod", "query": "SELECT 1" }),
        )
        .await;
    assert_eq!(status, 403, "tenant-b eng denied tenant-a conn: {body}");
    let (status, body) = harness
        .rpc(
            &user_eng_cookie,
            &user_eng_csrf,
            Some("tenant-a"),
            "eng",
            "execute_query",
            json!({ "connectionId": conn_eng, "database": "app_prod", "query": "SELECT 1" }),
        )
        .await;
    assert_eq!(status, 403, "user named eng denied group eng grant: {body}");

    // 4. Live group grant narrowing tears down ALL members of group "eng" in tenant-a
    // while leaving tenant-b/charlie untouched.
    let mut alice_ws = harness
        .connect_ws_with_groups(&alice_cookie, "tenant-a", "alice", Some("eng"))
        .await;
    let mut eve_ws = harness
        .connect_ws_with_groups(&eve_cookie, "tenant-a", "eve", Some("eng"))
        .await;
    let mut charlie_ws = harness
        .connect_ws_with_groups(&charlie_cookie, "tenant-b", "charlie", Some("eng"))
        .await;

    // Open pinned transactions for Alice, Eve, and Charlie.
    for (cookie, csrf, tenant, user, conn, db) in [
        (
            &alice_cookie,
            &alice_csrf,
            "tenant-a",
            "alice",
            &conn_eng,
            "staging",
        ),
        (
            &eve_cookie,
            &eve_csrf,
            "tenant-a",
            "eve",
            &conn_eng,
            "staging",
        ),
        (
            &charlie_cookie,
            &charlie_csrf,
            "tenant-b",
            "charlie",
            &conn_b,
            "billing",
        ),
    ] {
        let (status, body) = harness
            .rpc_with_groups(
                cookie,
                csrf,
                Some(tenant),
                user,
                Some("eng"),
                "execute_query",
                json!({
                    "connectionId": conn,
                    "database": db,
                    "sessionId": format!("tab-{user}"),
                    "manualCommit": true,
                    "query": "BEGIN"
                }),
            )
            .await;
        assert_eq!(status, 200, "BEGIN for {user}: {body}");
    }
    assert_eq!(driver.active_sessions().len(), 3);

    // Narrow group "eng" from ["app_prod", "staging"] -> ["app_prod"].
    assert_eq!(
        harness
            .put_group_grant("tenant-a", "eng", &conn_eng, Some(vec!["app_prod"]))
            .await
            .status(),
        200
    );

    // Both Alice's and Eve's WebSockets close immediately.
    for (label, ws) in [("alice", &mut alice_ws), ("eve", &mut eve_ws)] {
        let next = tokio::time::timeout(Duration::from_secs(2), ws.next())
            .await
            .unwrap_or_else(|_| panic!("{label} ws should close on group narrowing"));
        assert!(
            matches!(next, None | Some(Ok(Message::Close(_))) | Some(Err(_))),
            "{label} expected closed WS, got {next:?}"
        );
    }
    // Charlie's WS stays open and only Charlie's pinned session remains active!
    assert_eq!(driver.active_sessions().len(), 1);
    assert!(
        driver
            .active_sessions()
            .iter()
            .all(|key| key.contains("tab-charlie")),
        "only charlie's session should survive: {:?}",
        driver.active_sessions()
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), charlie_ws.next())
            .await
            .is_err(),
        "charlie WS must remain open"
    );

    // Eve can no longer query "staging", but can immediately query retained "app_prod".
    let (status, _) = harness
        .rpc_with_groups(
            &eve_cookie,
            &eve_csrf,
            Some("tenant-a"),
            "eve",
            Some("eng"),
            "execute_query",
            json!({ "connectionId": conn_eng, "database": "staging", "query": "SELECT 1" }),
        )
        .await;
    assert_eq!(status, 403);
    let (status, body) = harness
        .rpc_with_groups(
            &eve_cookie,
            &eve_csrf,
            Some("tenant-a"),
            "eve",
            Some("eng"),
            "execute_query",
            json!({ "connectionId": conn_eng, "database": "app_prod", "query": "SELECT 1" }),
        )
        .await;
    assert_eq!(status, 200, "eve retained app_prod: {body}");

    // 5. Live group grant revocation (DELETE): Eve loses all access; Alice keeps her user grant ("reporting")!
    let mut eve_ws_2 = harness
        .connect_ws_with_groups(&eve_cookie, "tenant-a", "eve", Some("eng"))
        .await;
    assert_eq!(
        harness
            .delete_group_grant("tenant-a", "eng", &conn_eng)
            .await
            .status(),
        204
    );
    let next = tokio::time::timeout(Duration::from_secs(2), eve_ws_2.next())
        .await
        .expect("eve ws closes on group revoke");
    assert!(matches!(
        next,
        None | Some(Ok(Message::Close(_))) | Some(Err(_))
    ));

    // Eve is completely denied now.
    let (status, body) = harness
        .rpc_with_groups(
            &eve_cookie,
            &eve_csrf,
            Some("tenant-a"),
            "eve",
            Some("eng"),
            "execute_query",
            json!({ "connectionId": conn_eng, "database": "app_prod", "query": "SELECT 1" }),
        )
        .await;
    assert_eq!(status, 403, "eve denied after group revoke: {body}");
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);

    // Alice loses app_prod (came from group eng), but retains reporting (from her user grant).
    let (status, _) = harness
        .rpc_with_groups(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            Some("eng"),
            "execute_query",
            json!({ "connectionId": conn_eng, "database": "app_prod", "query": "SELECT 1" }),
        )
        .await;
    assert_eq!(status, 403);
    let (status, body) = harness
        .rpc_with_groups(
            &alice_cookie,
            &alice_csrf,
            Some("tenant-a"),
            "alice",
            Some("eng"),
            "execute_query",
            json!({ "connectionId": conn_eng, "database": "reporting", "query": "SELECT 1" }),
        )
        .await;
    assert_eq!(status, 200, "alice retains user grant reporting: {body}");

    // 6. Changed x-tabularis-groups header on an existing cookie invalidates old session & closes WS.
    let mut dave_ws = harness
        .connect_ws_with_groups(&dave_cookie, "tenant-a", "dave", Some("eng,superusers"))
        .await;
    // Gateway drops "superusers" from Dave's groups while browser sends Dave's old cookie.
    let resp = harness
        .client
        .get(format!("{}/api/v1/session", harness.base_url))
        .header("Cookie", &dave_cookie)
        .header(PROXY_SECRET_HEADER_NAME, PROXY_SECRET)
        .header(PROXY_USER_HEADER_NAME, "dave")
        .header(PROXY_TENANT_HEADER_NAME, "tenant-a")
        .header(PROXY_GROUPS_HEADER_NAME, "eng")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let new_dave_cookie = resp
        .headers()
        .get("set-cookie")
        .expect("changed groups must rotate session cookie")
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();
    assert_ne!(new_dave_cookie, dave_cookie);
    let new_dave_body: Value = resp.json().await.unwrap();
    let new_dave_csrf = new_dave_body["csrfToken"].as_str().unwrap().to_string();
    assert_eq!(new_dave_body["principal"]["groups"], json!(["eng"]));
    // Dave's old WS closed on group change!
    let next = tokio::time::timeout(Duration::from_secs(2), dave_ws.next())
        .await
        .expect("dave old WS closes on group header change");
    assert!(matches!(
        next,
        None | Some(Ok(Message::Close(_))) | Some(Err(_))
    ));
    // Dave no longer has superusers group -> admin_db is immediately denied!
    let (status, _) = harness
        .rpc_with_groups(
            &new_dave_cookie,
            &new_dave_csrf,
            Some("tenant-a"),
            "dave",
            Some("eng"),
            "execute_query",
            json!({ "connectionId": conn_eng, "database": "admin_db", "query": "SELECT 1" }),
        )
        .await;
    assert_eq!(status, 403);

    // 7. Forged / malformed / duplicate x-tabularis-groups headers are rejected with 401.
    for bad_groups in [
        ",",
        "eng,,ops",
        "eng,",
        &"g".repeat(257),
        &(0..65)
            .map(|i| format!("g{i}"))
            .collect::<Vec<_>>()
            .join(","),
    ] {
        let resp = harness
            .client
            .get(format!("{}/api/v1/session", harness.base_url))
            .header(PROXY_SECRET_HEADER_NAME, PROXY_SECRET)
            .header(PROXY_USER_HEADER_NAME, "alice")
            .header(PROXY_TENANT_HEADER_NAME, "tenant-a")
            .header(PROXY_GROUPS_HEADER_NAME, bad_groups)
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            401,
            "malformed x-tabularis-groups={bad_groups:?} must return 401"
        );
    }
    // Duplicate x-tabularis-groups headers must fail closed with 401.
    let dup_resp = harness
        .client
        .get(format!("{}/api/v1/session", harness.base_url))
        .header(PROXY_SECRET_HEADER_NAME, PROXY_SECRET)
        .header(PROXY_USER_HEADER_NAME, "alice")
        .header(PROXY_TENANT_HEADER_NAME, "tenant-a")
        .header(PROXY_GROUPS_HEADER_NAME, "eng")
        .header(PROXY_GROUPS_HEADER_NAME, "superusers")
        .send()
        .await
        .unwrap();
    assert_eq!(dup_resp.status(), 401);
}

#[tokio::test]
async fn legacy_access_grants_json_and_instance_scope_groups_header_compatibility() {
    // 1. Legacy access_grants.json (without subject_type, using user_id) loads and authorizes.
    let harness = TenantTestHarness::start(AccessScope::Tenant).await;
    let driver_id = "fake_tenant_legacy_grants";
    crate::drivers::registry::register_driver(FakeTenantDriver::new(driver_id, true)).await;
    let conn_id = harness
        .provision_connection("legacy-pg", driver_id, json!("app_prod"))
        .await;

    let legacy_json = json!({
        "version": 1,
        "grants": [
            {
                "tenant_id": "tenant-legacy",
                "user_id": "alice",
                "connection_id": conn_id,
                "allowed_databases": ["app_prod"]
            }
        ]
    });
    std::fs::write(
        harness._temp.path().join("access_grants.json"),
        serde_json::to_string_pretty(&legacy_json).unwrap(),
    )
    .unwrap();
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            harness._temp.path().into(),
            harness._temp.path().into(),
        )),
        Arc::new(NoopRuntimeEvents),
        Arc::new(MemorySecrets::default()),
    );
    let api = RuntimeApplicationApi::new(runtime, harness.state.clone());
    api.load_and_prune_access_grants().await.unwrap();

    // GET /api/v1/provisioning/grants?user_id=alice returns the loaded legacy grant.
    let list_resp = harness
        .client
        .get(format!(
            "{}/api/v1/provisioning/grants?user_id=alice",
            harness.base_url
        ))
        .bearer_auth(PROVISIONING_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(list_resp.status(), 200);
    let grants: Value = list_resp.json().await.unwrap();
    assert_eq!(grants.as_array().unwrap().len(), 1);
    assert_eq!(grants[0]["subject_type"], "user");
    assert_eq!(grants[0]["subject_id"], "alice");

    let (cookie, csrf, _) = harness.sign_in(Some("tenant-legacy"), "alice").await;
    let (status, body) = harness
        .rpc(
            &cookie,
            &csrf,
            Some("tenant-legacy"),
            "alice",
            "execute_query",
            json!({ "connectionId": conn_id, "query": "SELECT 1" }),
        )
        .await;
    assert_eq!(status, 200, "legacy grant should authorize: {body}");

    // 2. Instance scope ignores x-tabularis-groups and keeps unprefixed pools working.
    let inst_harness = TenantTestHarness::start(AccessScope::Instance).await;
    let inst_conn = inst_harness
        .provision_connection("inst-pg", driver_id, json!("main_db"))
        .await;
    let (inst_cookie, inst_csrf, inst_session) = inst_harness
        .sign_in_with_groups(None, "alice", Some("eng,ops"))
        .await;
    assert!(inst_session.get("principal").is_none());
    let (status, body) = inst_harness
        .rpc_with_groups(
            &inst_cookie,
            &inst_csrf,
            None,
            "alice",
            Some("eng,ops"),
            "execute_query",
            json!({ "connectionId": inst_conn, "query": "SELECT 1" }),
        )
        .await;
    assert_eq!(status, 200, "instance scope with groups header: {body}");
}

#[tokio::test]
async fn tenant_live_selection_prune_cannot_escape_allowed_databases() {
    let harness = TenantTestHarness::start(AccessScope::Tenant).await;
    let driver_id = "fake_tenant_live_prune_escape_guard";
    let driver = FakeTenantDriver::new(driver_id, true);
    crate::drivers::registry::register_driver(driver.clone()).await;

    let conn_id = harness
        .provision_connection("multi-db-conn", driver_id, json!(["app_prod", "secret_db"]))
        .await;
    assert_eq!(
        harness
            .put_grant("tenant-a", "alice", &conn_id, Some(vec!["app_prod".into()]),)
            .await
            .status(),
        200
    );

    let (cookie, csrf, _) = harness.sign_in(Some("tenant-a"), "alice").await;

    // Direct request to secret_db is denied.
    let (status, body) = harness
        .rpc(
            &cookie,
            &csrf,
            Some("tenant-a"),
            "alice",
            "execute_query",
            json!({ "connectionId": conn_id, "database": "secret_db", "query": "SELECT 1" }),
        )
        .await;
    assert_eq!(status, 403, "direct secret_db must be denied: {body}");

    // Simulate a tenant-scoped live-selection prune removing app_prod so the
    // tenant's in-memory live selection shifts to secret_db.
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            harness._temp.path().into(),
            harness._temp.path().into(),
        )),
        Arc::new(NoopRuntimeEvents),
        Arc::new(MemorySecrets::default()),
    );
    crate::application::access_control::scope_tenant_cache(Some("tenant-a".to_string()), async {
        crate::application::missing_database::note_missing_database(
            &runtime,
            &harness.state,
            None,
            &conn_id,
            "app_prod",
        )
        .await;
    })
    .await;

    // Subsequent execute_query omitting `database` MUST see the pruned live
    // selection during admission and deny with 403 (never executing on secret_db).
    let (status, body) = harness
        .rpc(
            &cookie,
            &csrf,
            Some("tenant-a"),
            "alice",
            "execute_query",
            json!({ "connectionId": conn_id, "query": "SELECT 1" }),
        )
        .await;
    assert_eq!(
        status, 403,
        "pruned live selection pointing to secret_db must be denied at admission: {body}"
    );
    assert_eq!(body["error"]["code"], "tenant_access_denied");
    assert!(
        !driver
            .calls()
            .iter()
            .any(|call| call.database == "secret_db"),
        "driver must never execute on unauthorized secret_db: {:?}",
        driver.calls()
    );

    // Even if a prune happens after admission (TOCTOU window), execution-time
    // apply_live_selection inside scope_tenant_request refuses to substitute an
    // unauthorized primary database.
    let principal = crate::application::AuthenticatedPrincipal::new("tenant-a", "alice").unwrap();
    let mut selection = crate::models::DatabaseSelection::Multiple(vec![
        "app_prod".to_string(),
        "secret_db".to_string(),
    ]);
    crate::application::access_control::scope_tenant_request(
        principal,
        Some(harness.state.access_grants.clone()),
        async {
            crate::application::missing_database::apply_live_selection(
                &runtime,
                &conn_id,
                &mut selection,
            );
        },
    )
    .await;
    assert_eq!(
        selection.primary(),
        "app_prod",
        "execution-time live selection must never redirect to unauthorized secret_db"
    );
}

#[tokio::test]
async fn post_admission_live_prune_never_falls_back_to_unauthorized_saved_primary() {
    let harness = TenantTestHarness::start(AccessScope::Tenant).await;
    let driver_id = "fake_tenant_post_admit_live_prune_abc";
    let driver = FakeTenantDriver::new(driver_id, true);
    crate::drivers::registry::register_driver(driver.clone()).await;

    // Saved selection is [db_a, db_b, db_c]; Alice is only granted db_b.
    let conn_id = harness
        .provision_connection(
            "abc-live-prune-conn",
            driver_id,
            json!(["db_a", "db_b", "db_c"]),
        )
        .await;
    assert_eq!(
        harness
            .put_grant("tenant-a", "alice", &conn_id, Some(vec!["db_b".into()]))
            .await
            .status(),
        200
    );

    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            harness._temp.path().into(),
            harness._temp.path().into(),
        )),
        Arc::new(NoopRuntimeEvents),
        Arc::new(MemorySecrets::default()),
    );

    // Tenant's live selection starts as [db_b, db_c] (db_a was pruned earlier).
    crate::application::access_control::scope_tenant_cache(Some("tenant-a".to_string()), async {
        crate::application::missing_database::remember_live_selection(
            &runtime,
            &conn_id,
            crate::models::DatabaseSelection::Multiple(vec!["db_b".into(), "db_c".into()]),
        );
    })
    .await;

    let (cookie, csrf, _) = harness.sign_in(Some("tenant-a"), "alice").await;

    // Pause execute_query (omitting `database`) right after admission of db_b.
    let hook = harness
        .state
        .access_grants
        .install_test_hook("req-abc-after-admit", TenantHookPoint::AfterAdmission);

    let client = harness.client.clone();
    let base = harness.base_url.clone();
    let cookie_req = cookie.clone();
    let csrf_req = csrf.clone();
    let conn_req = conn_id.clone();
    let rpc_task = tokio::spawn(async move {
        let resp = client
            .post(format!("{base}/api/v1/rpc/execute_query"))
            .header("Cookie", cookie_req)
            .header("Origin", &base)
            .header(CSRF_HEADER_NAME, csrf_req)
            .header(PROXY_SECRET_HEADER_NAME, PROXY_SECRET)
            .header(PROXY_USER_HEADER_NAME, "alice")
            .header(PROXY_TENANT_HEADER_NAME, "tenant-a")
            .header("x-request-id", "req-abc-after-admit")
            .json(&json!({ "connectionId": conn_req, "query": "SELECT 1" }))
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap();
        (status, body)
    });

    hook.reached.await.expect("request reached AfterAdmission");

    // While paused, prune db_b so live selection becomes [db_c] (unauthorized),
    // while saved primary db_a is ALSO unauthorized.
    crate::application::access_control::scope_tenant_cache(Some("tenant-a".to_string()), async {
        crate::application::missing_database::note_missing_database(
            &runtime,
            &harness.state,
            None,
            &conn_id,
            "db_b",
        )
        .await;
    })
    .await;

    let _ = hook.release.send(());
    let (status, body) = rpc_task.await.unwrap();
    assert_eq!(
        status, 403,
        "pruning admitted db_b to [db_c] must fail closed instead of running saved db_a: {body}"
    );
    assert_eq!(body["error"]["code"], "tenant_access_denied");
    assert!(
        driver.calls().is_empty(),
        "driver must not execute on unauthorized db_a or db_c: {:?}",
        driver.calls()
    );

    // Explicit authorized override ("db_b") must still work even when saved
    // primary db_a and live primary db_c are both unauthorized.
    let (status, body) = harness
        .rpc(
            &cookie,
            &csrf,
            Some("tenant-a"),
            "alice",
            "execute_query",
            json!({ "connectionId": conn_id, "database": "db_b", "query": "SELECT 1" }),
        )
        .await;
    assert_eq!(
        status, 200,
        "explicit authorized database override must still succeed: {body}"
    );
    assert_eq!(
        driver
            .calls()
            .iter()
            .map(|call| call.database.as_str())
            .collect::<Vec<_>>(),
        vec!["db_b"]
    );
}

#[tokio::test]
async fn group_change_session_rotation_cancels_inflight_rpc_for_old_principal() {
    let harness = TenantTestHarness::start_with_proxy_groups(AccessScope::Tenant).await;
    let driver_id = "fake_tenant_group_rotation_cancel";
    let driver = FakeTenantDriver::new(driver_id, true);
    crate::drivers::registry::register_driver(driver.clone()).await;

    let conn_id = harness
        .provision_connection("eng-only-conn", driver_id, json!(["eng_db"]))
        .await;
    // Grant only to group "eng" (no direct user grant for Alice).
    let grant_resp = harness
        .put_group_grant("tenant-a", "eng", &conn_id, Some(vec!["eng_db"]))
        .await;
    assert_eq!(grant_resp.status(), 200);

    let (alice_cookie, alice_csrf, _) = harness
        .sign_in_with_groups(Some("tenant-a"), "alice", Some("eng"))
        .await;

    // Pause Alice's group-authorized execute_query right after admission (the
    // task already captured principal with groups=["eng"] and the group grant
    // itself remains unchanged).
    let hook = harness
        .state
        .access_grants
        .install_test_hook("req-group-rotate", TenantHookPoint::AfterAdmission);

    let client = harness.client.clone();
    let base = harness.base_url.clone();
    let cookie_req = alice_cookie.clone();
    let csrf_req = alice_csrf.clone();
    let conn_req = conn_id.clone();
    let rpc_task = tokio::spawn(async move {
        let resp = client
            .post(format!("{base}/api/v1/rpc/execute_query"))
            .header("Cookie", cookie_req)
            .header("Origin", &base)
            .header(CSRF_HEADER_NAME, csrf_req)
            .header(PROXY_SECRET_HEADER_NAME, PROXY_SECRET)
            .header(PROXY_USER_HEADER_NAME, "alice")
            .header(PROXY_TENANT_HEADER_NAME, "tenant-a")
            .header(PROXY_GROUPS_HEADER_NAME, "eng")
            .header("x-request-id", "req-group-rotate")
            .json(&json!({ "connectionId": conn_req, "database": "eng_db", "query": "SELECT 1" }))
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap();
        (status, body)
    });

    hook.reached.await.expect("request reached AfterAdmission");

    // Gateway removes "eng" from Alice's groups on a request carrying the same cookie.
    let rotate_resp = harness
        .client
        .get(format!("{}/api/v1/session", harness.base_url))
        .header("Cookie", &alice_cookie)
        .header(PROXY_SECRET_HEADER_NAME, PROXY_SECRET)
        .header(PROXY_USER_HEADER_NAME, "alice")
        .header(PROXY_TENANT_HEADER_NAME, "tenant-a")
        .header(PROXY_GROUPS_HEADER_NAME, "ops")
        .send()
        .await
        .unwrap();
    assert_eq!(rotate_resp.status(), 200);

    // Release the hook in case the task hadn't been aborted yet, then confirm
    // the in-flight RPC was cancelled and never reached the driver.
    let _ = hook.release.send(());
    let (status, body) = rpc_task.await.unwrap();
    assert_eq!(
        status, 403,
        "in-flight RPC for rotated session must be cancelled with 403: {body}"
    );
    assert_eq!(body["error"]["code"], "tenant_access_denied");
    assert!(
        driver.calls().is_empty(),
        "cancelled in-flight RPC must never reach the driver: {:?}",
        driver.calls()
    );
}

#[tokio::test]
async fn session_rotation_between_target_resolution_and_registration_denies_old_principal() {
    let harness = TenantTestHarness::start_with_proxy_groups(AccessScope::Tenant).await;
    let driver_id = "fake_tenant_rotation_before_registration";
    let driver = FakeTenantDriver::new(driver_id, true);
    crate::drivers::registry::register_driver(driver.clone()).await;

    let conn_id = harness
        .provision_connection("eng-before-reg-conn", driver_id, json!(["eng_db"]))
        .await;
    let grant_resp = harness
        .put_group_grant("tenant-a", "eng", &conn_id, Some(vec!["eng_db"]))
        .await;
    assert_eq!(grant_resp.status(), 200);

    let (alice_cookie, alice_csrf, _) = harness
        .sign_in_with_groups(Some("tenant-a"), "alice", Some("eng"))
        .await;

    // Pause AFTER target resolution and BEFORE `grant_store.register_task`.
    let hook = harness
        .state
        .access_grants
        .install_test_hook("req-rotate-before-reg", TenantHookPoint::BeforeRegistration);

    let client = harness.client.clone();
    let base = harness.base_url.clone();
    let cookie_req = alice_cookie.clone();
    let csrf_req = alice_csrf.clone();
    let conn_req = conn_id.clone();
    let rpc_task = tokio::spawn(async move {
        let resp = client
            .post(format!("{base}/api/v1/rpc/execute_query"))
            .header("Cookie", cookie_req)
            .header("Origin", &base)
            .header(CSRF_HEADER_NAME, csrf_req)
            .header(PROXY_SECRET_HEADER_NAME, PROXY_SECRET)
            .header(PROXY_USER_HEADER_NAME, "alice")
            .header(PROXY_TENANT_HEADER_NAME, "tenant-a")
            .header(PROXY_GROUPS_HEADER_NAME, "eng")
            .header("x-request-id", "req-rotate-before-reg")
            .json(&json!({ "connectionId": conn_req, "database": "eng_db", "query": "SELECT 1" }))
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap();
        (status, body)
    });

    hook.reached
        .await
        .expect("request reached BeforeRegistration");

    // Rotate the session from groups=["eng"] to groups=["ops"] while the first
    // request has not registered yet.
    let rotate_resp = harness
        .client
        .get(format!("{}/api/v1/session", harness.base_url))
        .header("Cookie", &alice_cookie)
        .header(PROXY_SECRET_HEADER_NAME, PROXY_SECRET)
        .header(PROXY_USER_HEADER_NAME, "alice")
        .header(PROXY_TENANT_HEADER_NAME, "tenant-a")
        .header(PROXY_GROUPS_HEADER_NAME, "ops")
        .send()
        .await
        .unwrap();
    assert_eq!(rotate_resp.status(), 200);

    // Resume the first request: registration must reject the invalidated session
    // before the driver ever executes.
    let _ = hook.release.send(());
    let (status, body) = rpc_task.await.unwrap();
    assert_eq!(
        status, 403,
        "RPC registering after session rotation must be denied with 403: {body}"
    );
    assert_eq!(body["error"]["code"], "tenant_access_denied");
    assert!(
        driver.calls().is_empty(),
        "denied RPC must never reach the driver: {:?}",
        driver.calls()
    );
}

#[tokio::test]
async fn schemaless_schema_override_succeeds_when_saved_primary_is_outside_grant() {
    let harness = TenantTestHarness::start(AccessScope::Tenant).await;
    let schemaless_id = "fake_tenant_schemaless_mysql_schema_route";
    let schemaless_driver = FakeTenantDriver::new(schemaless_id, false);
    crate::drivers::registry::register_driver(schemaless_driver.clone()).await;

    let schemaful_id = "fake_tenant_schemaful_pg_schema_route";
    let schemaful_driver = FakeTenantDriver::new(schemaful_id, true);
    crate::drivers::registry::register_driver(schemaful_driver.clone()).await;

    // Saved primary is `app_prod`; Alice is ONLY granted `reporting`.
    let mysql_conn = harness
        .provision_connection(
            "mysql-schema-route",
            schemaless_id,
            json!(["app_prod", "reporting"]),
        )
        .await;
    let pg_conn = harness
        .provision_connection(
            "pg-schema-route",
            schemaful_id,
            json!(["app_prod", "reporting"]),
        )
        .await;

    assert_eq!(
        harness
            .put_grant("tenant-a", "alice", &mysql_conn, Some(vec!["reporting"]))
            .await
            .status(),
        200
    );
    assert_eq!(
        harness
            .put_grant("tenant-a", "alice", &pg_conn, Some(vec!["reporting"]))
            .await
            .status(),
        200
    );

    let (cookie, csrf, _) = harness.sign_in(Some("tenant-a"), "alice").await;

    // 1. On a schema-less driver, `get_tables` picking the granted database via
    // `schema: "reporting"` (without `database`) must succeed even though saved
    // primary `app_prod` is outside Alice's grant.
    let (status, body) = harness
        .rpc(
            &cookie,
            &csrf,
            Some("tenant-a"),
            "alice",
            "get_tables",
            json!({ "connectionId": mysql_conn, "schema": "reporting" }),
        )
        .await;
    assert_eq!(
        status, 200,
        "schema-routed get_tables on granted DB must succeed: {body}"
    );

    // 2. `execute_query` with `schema: "reporting"` (no `database`) also succeeds.
    let (status, body) = harness
        .rpc(
            &cookie,
            &csrf,
            Some("tenant-a"),
            "alice",
            "execute_query",
            json!({ "connectionId": mysql_conn, "schema": "reporting", "query": "SELECT 1" }),
        )
        .await;
    assert_eq!(
        status, 200,
        "schema-routed execute_query on granted DB must succeed: {body}"
    );

    // Verify every driver call targeted `reporting`, never unauthorized `app_prod`.
    let calls = schemaless_driver.calls();
    assert_eq!(calls.len(), 2, "expected 2 driver calls: {calls:?}");
    assert!(
        calls.iter().all(|c| c.database == "reporting"),
        "driver must only see authorized database `reporting`: {calls:?}"
    );

    // 3. Omitting both `database` and `schema` falls back to unauthorized primary `app_prod` -> 403.
    let (status, body) = harness
        .rpc(
            &cookie,
            &csrf,
            Some("tenant-a"),
            "alice",
            "get_tables",
            json!({ "connectionId": mysql_conn }),
        )
        .await;
    assert_eq!(
        status, 403,
        "unqualified primary app_prod must fail: {body}"
    );
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);

    // 4. Unauthorized `schema: "app_prod"` -> 403.
    let (status, body) = harness
        .rpc(
            &cookie,
            &csrf,
            Some("tenant-a"),
            "alice",
            "get_tables",
            json!({ "connectionId": mysql_conn, "schema": "app_prod" }),
        )
        .await;
    assert_eq!(
        status, 403,
        "unauthorized schema override must fail: {body}"
    );
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);

    // 5. On a schema-ful driver (Postgres), `schema: "reporting"` does NOT switch
    // the database, so saved primary `app_prod` remains unauthorized -> 403.
    let (status, body) = harness
        .rpc(
            &cookie,
            &csrf,
            Some("tenant-a"),
            "alice",
            "get_tables",
            json!({ "connectionId": pg_conn, "schema": "reporting" }),
        )
        .await;
    assert_eq!(
        status, 403,
        "schema-ful driver must not treat schema as database override: {body}"
    );
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);
    assert!(schemaful_driver.calls().is_empty());
}

#[tokio::test]
async fn proxy_groups_header_is_ignored_by_default_and_honored_when_opted_in() {
    let driver_id = "fake_tenant_proxy_groups_opt_in";
    let driver = FakeTenantDriver::new(driver_id, true);
    crate::drivers::registry::register_driver(driver.clone()).await;

    // 1. Default `--access-scope tenant` (trust_proxy_groups = false) ignores
    // `x-tabularis-groups` completely so proxies that don't strip/overwrite it
    // cannot be spoofed by clients.
    let default_harness = TenantTestHarness::start(AccessScope::Tenant).await;
    let conn_default = default_harness
        .provision_connection("eng-default-off", driver_id, json!(["app_prod"]))
        .await;
    assert_eq!(
        default_harness
            .put_group_grant("tenant-a", "eng", &conn_default, Some(vec!["app_prod"]))
            .await
            .status(),
        200
    );

    let (cookie, csrf, session_body) = default_harness
        .sign_in_with_groups(Some("tenant-a"), "alice", Some("eng"))
        .await;
    assert!(
        session_body["principal"].get("groups").is_none(),
        "groups must be empty when --trust-proxy-groups is disabled: {session_body}"
    );

    // Spoofed `x-tabularis-groups: eng` does not grant access to group-granted connection.
    let (status, body) = default_harness
        .rpc_with_groups(
            &cookie,
            &csrf,
            Some("tenant-a"),
            "alice",
            Some("eng"),
            "execute_query",
            json!({ "connectionId": conn_default, "database": "app_prod", "query": "SELECT 1" }),
        )
        .await;
    assert_eq!(
        status, 403,
        "group grant must not apply when --trust-proxy-groups is off: {body}"
    );
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);
    assert!(driver.calls().is_empty());

    // Malformed or duplicate client-sent `x-tabularis-groups` headers are also
    // ignored (neither failing auth nor rotating the session) when disabled.
    let malformed_resp = default_harness
        .client
        .get(format!("{}/api/v1/session", default_harness.base_url))
        .header("Cookie", &cookie)
        .header(PROXY_SECRET_HEADER_NAME, PROXY_SECRET)
        .header(PROXY_USER_HEADER_NAME, "alice")
        .header(PROXY_TENANT_HEADER_NAME, "tenant-a")
        .header(PROXY_GROUPS_HEADER_NAME, "eng, ,ops")
        .header(PROXY_GROUPS_HEADER_NAME, "duplicate")
        .send()
        .await
        .unwrap();
    assert_eq!(malformed_resp.status(), 200);
    assert!(
        malformed_resp.headers().get("set-cookie").is_none(),
        "ignored groups header must not churn the session cookie"
    );

    // 2. Opting in (`trust_proxy_groups = true`) honors `x-tabularis-groups` and
    // authorizes the group grant.
    let opted_in_harness = TenantTestHarness::start_with_proxy_groups(AccessScope::Tenant).await;
    let conn_opted = opted_in_harness
        .provision_connection("eng-opt-in", driver_id, json!(["app_prod"]))
        .await;
    assert_eq!(
        opted_in_harness
            .put_group_grant("tenant-a", "eng", &conn_opted, Some(vec!["app_prod"]))
            .await
            .status(),
        200
    );

    let (opt_cookie, opt_csrf, opt_session) = opted_in_harness
        .sign_in_with_groups(Some("tenant-a"), "alice", Some("eng"))
        .await;
    assert_eq!(opt_session["principal"]["groups"], json!(["eng"]));

    let (status, body) = opted_in_harness
        .rpc_with_groups(
            &opt_cookie,
            &opt_csrf,
            Some("tenant-a"),
            "alice",
            Some("eng"),
            "execute_query",
            json!({ "connectionId": conn_opted, "database": "app_prod", "query": "SELECT 1" }),
        )
        .await;
    assert_eq!(
        status, 200,
        "opted-in --trust-proxy-groups must authorize group grant: {body}"
    );
    assert_eq!(driver.calls().len(), 1);
}

#[tokio::test]
async fn no_target_rpc_denies_when_session_invalidated_during_invocation() {
    let harness = TenantTestHarness::start_with_proxy_groups(AccessScope::Tenant).await;

    let (alice_cookie, alice_csrf, _) = harness
        .sign_in_with_groups(Some("tenant-a"), "alice", Some("eng"))
        .await;

    let hook = harness.state.access_grants.install_test_hook(
        "req-no-target-invalidated",
        TenantHookPoint::BeforeResultCheck,
    );

    let client = harness.client.clone();
    let base = harness.base_url.clone();
    let cookie_req = alice_cookie.clone();
    let csrf_req = alice_csrf.clone();
    let rpc_task = tokio::spawn(async move {
        let resp = client
            .post(format!("{base}/api/v1/rpc/get_connections"))
            .header("Cookie", cookie_req)
            .header("Origin", &base)
            .header(CSRF_HEADER_NAME, csrf_req)
            .header(PROXY_SECRET_HEADER_NAME, PROXY_SECRET)
            .header(PROXY_USER_HEADER_NAME, "alice")
            .header(PROXY_TENANT_HEADER_NAME, "tenant-a")
            .header(PROXY_GROUPS_HEADER_NAME, "eng")
            .header("x-request-id", "req-no-target-invalidated")
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap();
        (status, body)
    });

    tokio::time::timeout(std::time::Duration::from_secs(5), hook.reached)
        .await
        .expect("timed out waiting for no-target RPC BeforeResultCheck hook")
        .expect("no-target RPC reached BeforeResultCheck");

    // Rotate Alice's session while the no-target RPC is completing.
    let rotate_resp = harness
        .client
        .get(format!("{}/api/v1/session", harness.base_url))
        .header("Cookie", &alice_cookie)
        .header(PROXY_SECRET_HEADER_NAME, PROXY_SECRET)
        .header(PROXY_USER_HEADER_NAME, "alice")
        .header(PROXY_TENANT_HEADER_NAME, "tenant-a")
        .header(PROXY_GROUPS_HEADER_NAME, "ops")
        .send()
        .await
        .unwrap();
    assert_eq!(rotate_resp.status(), 200);

    let _ = hook.release.send(());
    let (status, body) = rpc_task.await.unwrap();
    assert_eq!(
        status, 403,
        "no-target RPC invalidated during invocation must return 403: {body}"
    );
    assert_eq!(body["error"]["code"], TENANT_ACCESS_DENIED);
}
