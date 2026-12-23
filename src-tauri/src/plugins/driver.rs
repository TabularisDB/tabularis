use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use futures::future::BoxFuture;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot, OnceCell};

use crate::drivers::cancellable::{drop_on_cancel, Cancellable, CancellableQuery};
use crate::drivers::driver_trait::{
    BatchProgressFn, DatabaseDriver, DatabaseSqlCapabilities, DatabaseSqlExportOptions,
    DatabaseSqlExportResult, DatabaseSqlImportResult, PluginManifest, QuerySession,
    MANUAL_COMMIT_UNSUPPORTED,
};
use crate::drivers::driver_trait::{CopyInsertOutcome, CopyRows};
use crate::models::{
    AiSchemaContext, BatchStatementResult, ColumnDefinition, ConnectionParams, DataTypeInfo,
    DatabaseSelection, DbPrivilegeCatalog, DbUserInfo, ExplainQueryOutput, ForeignKey, Index,
    QueryResult, RawExplainOutput, RoutineInfo, RoutineParameter, ServerSession,
    ServerSessionWaitsResult, TableColumn, TableInfo, TableSchema, TriggerInfo, ViewInfo,
};
use crate::plugins::connection_metadata::{ConnectionMetadataCache, ConnectionMetadataOverrides};
use crate::plugins::rpc::{
    cancel_notification_line, JsonRpcRequest, JsonRpcResponse, PluginCallError,
};

#[path = "call_cancellation.rs"]
mod call_cancellation;
use call_cancellation::PendingCallGuard;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// The first operation waits for initialization of its own plugin only.
const PLUGIN_INIT_TIMEOUT: Duration = Duration::from_secs(15);
/// Flag to create the process without a console window on Windows.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// A plugin's -32601 (method not found) is only reliably detectable on the
/// structured `PluginCallError` — `Display` only ever writes `error.message`
/// (see `rpc.rs`), never the JSON-RPC `code`, so a plugin whose message text
/// doesn't happen to say "method not found" (a non-English message, or any
/// other wording) would silently bypass every fallback below if this ran on
/// an already-stringified error instead. `Transport` has no code at all
/// (it's a local/IO failure, not a JSON-RPC response), so it keeps the
/// string heuristic as a last resort.
fn is_method_not_found(err: &PluginCallError) -> bool {
    match err {
        PluginCallError::Remote(remote) => remote.code == -32601,
        PluginCallError::Transport(message) => {
            message.to_lowercase().contains("method not found") || message.contains("-32601")
        }
    }
}

/// JSON type name of `value`, for log messages about unexpected RPC results.
fn json_kind(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

/// Read an `execute_query` response in either supported shape.
///
/// A plugin written before session pinning answers with the `QueryResult`
/// itself. One that supports it answers with an object carrying that result
/// plus whether the session is still inside an explicit transaction. Both
/// stay valid permanently, so core and plugin can be updated in either
/// order.
///
/// The wrapper is recognised by its `in_transaction` key: a bare
/// `QueryResult` has no such field, while its own `rows`/`columns` live one
/// level down under `result`. A non-bool flag reads as `false`, as in
/// [`parse_batch_response`].
fn parse_query_response(value: Value) -> Result<(QueryResult, bool), String> {
    if let Some(object) = value.as_object() {
        if let (Some(result), Some(flag)) = (object.get("result"), object.get("in_transaction")) {
            let parsed: QueryResult =
                serde_json::from_value(result.clone()).map_err(|e| e.to_string())?;
            return Ok((parsed, flag.as_bool().unwrap_or(false)));
        }
    }
    let parsed: QueryResult = serde_json::from_value(value).map_err(|e| e.to_string())?;
    Ok((parsed, false))
}

/// Read a `classify_query` response: `{ "kind": "select" | "write" | "ddl" |
/// "unknown" }`.
///
/// Anything else reads as `"unknown"`: another shape, a different spelling
/// (`"SELECT"`) or a kind this host doesn't know. The verdict decides whether
/// a query may skip the read-only and approval gates, so a response the host
/// cannot understand is never read as "this is a read".
pub(crate) fn parse_query_kind(value: &Value) -> &'static str {
    match value.get("kind").and_then(Value::as_str) {
        Some("select") => "select",
        Some("write") => "write",
        Some("ddl") => "ddl",
        _ => "unknown",
    }
}

/// A session-aware plugin answers a failed statement with its error and the
/// transaction state it left (a failed `COMMIT` has ended the transaction).
fn parse_session_error(value: &Value) -> Option<(String, bool)> {
    let object = value.as_object()?;
    let error = object.get("error")?.as_str()?;
    let in_transaction = object.get("in_transaction")?.as_bool().unwrap_or(false);
    Some((error.to_string(), in_transaction))
}

/// Last reported transaction state, used as a fallback by legacy plugins
/// without the optional get_session_state RPC.
fn plugin_session_states() -> &'static Mutex<HashMap<String, bool>> {
    static STATES: std::sync::OnceLock<Mutex<HashMap<String, bool>>> = std::sync::OnceLock::new();
    STATES.get_or_init(Default::default)
}

/// Forget a session's cached state before a call that will report a new
/// one, so a call that gets no reply never falls back on an older state.
fn forget_session_state(session_id: Option<&str>) {
    if let Some(id) = session_id {
        plugin_session_states()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
    }
}

fn remember_session_state(session_id: Option<&str>, in_transaction: bool) {
    if let Some(id) = session_id {
        let mut states = plugin_session_states()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        states.insert(id.to_string(), in_transaction);
    }
}

/// Ask a session-aware run to keep its statements in the session's
/// transaction. Only Manual commit runs carry the field, so an auto-commit
/// request is byte-for-byte what plugins received before the capability.
fn add_manual_commit(request: &mut Value, session: Option<QuerySession<'_>>) {
    if session.is_some_and(|s| s.manual_commit) {
        request["manual_commit"] = Value::Bool(true);
    }
}

const MANUAL_COMMIT_NEEDS_BATCH: &str =
    "This plugin declares manual_commit but does not implement execute_query_batch";

const MANUAL_COMMIT_UNREPORTED: &str = "The plugin did not report the transaction state of a \
     Manual commit run, so its statements may have been committed. Update the plugin.";

/// A Manual commit run is only safe when the plugin reports the transaction
/// it holds, as a boolean, in the session-aware reply: `envelope` around the
/// result (`result`, `results`), or an `error`. Any other reply comes from a
/// plugin that ignored `manual_commit`, so each statement may have
/// committed: fail rather than show the tab as having no transaction.
fn check_manual_commit_reply(
    reply: &Value,
    session: Option<QuerySession<'_>>,
    envelope: &str,
) -> Result<(), String> {
    let manual_commit = session.is_some_and(|s| s.manual_commit);
    let reported = reply.get("in_transaction").is_some_and(Value::is_boolean)
        && (reply.get(envelope).is_some() || reply.get("error").is_some_and(Value::is_string));
    if manual_commit && !reported {
        return Err(MANUAL_COMMIT_UNREPORTED.to_string());
    }
    Ok(())
}

/// Read an `execute_query_batch` response in either supported shape.
///
/// A plugin written before session pinning answers with a bare array of
/// per-statement results. One that supports it answers with an object
/// carrying the same array plus whether the session is still inside an
/// explicit transaction. Both stay valid permanently so the two repos can
/// be updated in either order.
fn parse_batch_response(value: Value) -> Result<(Vec<BatchStatementResult>, bool), String> {
    if let Some(object) = value.as_object() {
        if let Some(results) = object.get("results") {
            let statements: Vec<BatchStatementResult> =
                serde_json::from_value(results.clone()).map_err(|e| e.to_string())?;
            let in_transaction = object
                .get("in_transaction")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            return Ok((statements, in_transaction));
        }
    }
    let statements: Vec<BatchStatementResult> =
        serde_json::from_value(value).map_err(|e| e.to_string())?;
    Ok((statements, false))
}

/// A manager task may be aborted after its outer shutdown bound. If that
/// drops a pending response sender, tell the caller shutdown caused it rather
/// than reporting a generic unresponsive plugin.
fn dropped_plugin_response_error(shutting_down: bool) -> PluginCallError {
    if shutting_down {
        "Plugin shutdown grace period elapsed before RPC completed"
            .to_string()
            .into()
    } else {
        "Plugin process did not respond".to_string().into()
    }
}

/// Preserve the sidebar selection at the plugin RPC boundary. A multi-DB
/// connection serializes `database` as an array; plugins such as redis-rust
/// select the actual connection from `params.database` instead of `schema`.
/// Only substitute an explicitly selected member of that array. Unselected,
/// single-DB and schema-only (e.g. PostgreSQL) requests stay unchanged.
fn route_selected_plugin_database(request: &mut Value) {
    let Some(selected) = request
        .get("schema")
        .and_then(Value::as_str)
        .map(str::to_owned)
    else {
        return;
    };
    let Some(connection) = request.get_mut("params").and_then(Value::as_object_mut) else {
        return;
    };
    let Some(databases) = connection.get("database").and_then(Value::as_array) else {
        return;
    };
    if databases.len() < 2
        || !databases
            .iter()
            .any(|db| db.as_str() == Some(selected.as_str()))
    {
        return;
    }
    connection.insert("database".to_string(), Value::String(selected));
}

/// Message sent to the management task that owns the plugin child process.
enum PluginCommand {
    /// Dispatch a JSON-RPC request and route the response back via the sender.
    Call(
        JsonRpcRequest,
        oneshot::Sender<Result<Value, PluginCallError>>,
    ),
    /// Drop the pending entry for `id` because the caller stopped waiting
    /// (timed out or aborted), and send the plugin a `cancel` notification for it.
    /// Prevents an unbounded leak of orphaned response senders.
    Cancel(u64),
}

pub struct PluginProcess {
    /// Plugin id used to resolve the configured call timeout.
    plugin_id: String,
    /// Only schema-less plugins map sidebar database selections to params.database.
    route_selected_database: bool,
    sender: mpsc::Sender<PluginCommand>,
    next_id: AtomicU64,
    accepting_calls: std::sync::atomic::AtomicBool,
    shutdown_tx: tokio::sync::Mutex<Option<oneshot::Sender<Option<Duration>>>>,
    manager_task: tokio::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
    pub pid: Option<u32>,
    initialization_settings: Option<HashMap<String, Value>>,
    initialized: OnceCell<()>,
}

impl PluginProcess {
    async fn new(
        plugin_id: String,
        executable_path: PathBuf,
        interpreter: Option<String>,
    ) -> Result<Self, String> {
        let (tx, rx) = mpsc::channel::<PluginCommand>(100);
        let (shutdown_tx, shutdown_rx) = oneshot::channel::<Option<Duration>>();

        // Spawn the child process directly in the async context so that any
        // spawn failure is immediately propagated as an error (no silent panic).
        let mut cmd = if let Some(ref interp) = interpreter {
            let mut c = Command::new(interp);
            c.arg(&executable_path);
            c
        } else {
            Command::new(&executable_path)
        };

        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let child = cmd
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::inherit())
            // Kill the child if its owning task is dropped without a clean
            // shutdown — e.g. when the `--mcp` subprocess exits on stdin EOF
            // and the Tokio runtime is torn down. Without this, the management
            // task is cancelled before its `select!` can call `child.kill()`,
            // leaving orphaned plugin processes running.
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| {
                format!(
                    "Failed to start plugin process {:?}: {}",
                    executable_path, e
                )
            })?;

        // `kill_on_drop` and the shutdown path only run while this process is
        // alive. Also stop the plugin when it is killed outright (#1280).
        crate::plugins::process_lifetime::bind_to_host(&child);

        let pid = child.id();
        let shutdown_plugin_id = plugin_id.clone();

        // Hand the running child off to the management task.
        let manager_task = tokio::spawn(async move {
            let mut child = child;
            let mut rx = rx;
            let mut shutdown_rx = shutdown_rx;

            let mut stdin = child.stdin.take().expect("Failed to open stdin");
            let stdout = child.stdout.take().expect("Failed to open stdout");
            let mut reader = BufReader::new(stdout);

            let mut pending_requests: HashMap<
                u64,
                oneshot::Sender<Result<Value, PluginCallError>>,
            > = HashMap::new();
            let mut line_buf = String::new();
            let mut shutting_down = false;
            let mut shutdown_deadline: Option<tokio::time::Instant> = None;
            let mut channel_drained = false;

            loop {
                if shutting_down && channel_drained && pending_requests.is_empty() {
                    break;
                }
                tokio::select! {
                    resolved = &mut shutdown_rx, if !shutting_down => {
                        // Existing callers with a reserved queue slot may still
                        // enqueue; receive those requests before deciding we are
                        // fully drained. No fresh reservations are allowed.
                        rx.close();
                        shutting_down = true;
                        // A dropped sender is not a configured "wait forever",
                        // so use the global grace, which is always bounded.
                        let grace = resolved.unwrap_or_else(|_| {
                            Some(crate::plugins::shutdown_grace::dropped_signal_grace())
                        });
                        if let Some(grace) = grace {
                            shutdown_deadline = Some(tokio::time::Instant::now() + grace);
                            log::info!(
                                "Plugin {shutdown_plugin_id} draining RPCs for {}s",
                                grace.as_secs()
                            );
                        } else {
                            log::info!(
                                "Plugin {shutdown_plugin_id} draining RPCs until they finish"
                            );
                        }
                    }
                    _ = tokio::time::sleep_until(
                        shutdown_deadline.unwrap_or_else(tokio::time::Instant::now)
                    ), if shutdown_deadline.is_some() => {
                        log::warn!("Plugin shutdown grace period elapsed; terminating child");
                        break;
                    }
                    msg = rx.recv(), if !channel_drained => {
                        match msg {
                            Some(PluginCommand::Call(req, resp_tx)) => {
                                // A caller aborted before dispatch must not start database work.
                                if resp_tx.is_closed() {
                                    continue;
                                }
                                let id = req.id;
                                pending_requests.insert(id, resp_tx);

                                let mut req_str = serde_json::to_string(&req).unwrap();
                                req_str.push('\n');

                                if let Err(e) = stdin.write_all(req_str.as_bytes()).await {
                                    log::error!("Failed to write to plugin stdin: {}", e);
                                    if let Some(tx) = pending_requests.remove(&id) {
                                        let _ = tx.send(Err(format!("Plugin communication error: {}", e).into()));
                                    }
                                }
                            }
                            Some(PluginCommand::Cancel(id)) => {
                                // Caller timed out; drop the orphaned sender so
                                // pending_requests does not grow without bound.
                                // If it was still pending, ask the plugin to stop
                                // the work too, so e.g. a SQL statement does not
                                // keep running on the server after the error.
                                if pending_requests.remove(&id).is_some() {
                                    let line = cancel_notification_line(id);
                                    if let Err(e) = stdin.write_all(line.as_bytes()).await {
                                        log::warn!(
                                            "Failed to send cancel for plugin request {}: {}",
                                            id,
                                            e
                                        );
                                    }
                                }
                            }
                            None => {
                                if shutting_down {
                                    channel_drained = true;
                                } else {
                                    log::warn!("Plugin process channel closed without shutdown signal");
                                    break;
                                }
                            }
                        }
                    }
                    line_result = reader.read_line(&mut line_buf) => {
                        match line_result {
                            Ok(0) => {
                                log::error!("Plugin process exited unexpectedly");
                                break;
                            }
                            Ok(_) => {
                                match serde_json::from_str::<JsonRpcResponse>(&line_buf) {
                                    Ok(JsonRpcResponse::Success { result, id, .. }) => {
                                        if let Some(tx) = id.and_then(|id| pending_requests.remove(&id)) {
                                            let _ = tx.send(Ok(result));
                                        }
                                    }
                                    Ok(JsonRpcResponse::Error { error, id: Some(id), .. }) => {
                                        if let Some(tx) = pending_requests.remove(&id) {
                                            let _ = tx.send(Err(PluginCallError::Remote(error)));
                                        }
                                    }
                                    Ok(JsonRpcResponse::Error { error, id: None, .. }) => {
                                        log::error!(
                                            "Plugin returned an error without a request id ({}): {}",
                                            error.code,
                                            error.message
                                        );
                                    }
                                    Err(e) => {
                                        log::error!("Failed to parse plugin response: {}", e);
                                    }
                                }
                                line_buf.clear();
                            }
                            Err(e) => {
                                log::error!("Failed to read from plugin stdout: {}", e);
                                break;
                            }
                        }
                    }
                }
            }
            // Give remaining callers a specific shutdown failure instead of
            // an ambiguous dropped-channel/no-response error.
            for (_, sender) in pending_requests.drain() {
                let _ = sender.send(Err(
                    "Plugin shutdown grace period elapsed before RPC completed"
                        .to_string()
                        .into(),
                ));
            }
            let _ = child.kill().await;
        });

        Ok(Self {
            plugin_id,
            route_selected_database: false,
            sender: tx,
            next_id: AtomicU64::new(1),
            accepting_calls: std::sync::atomic::AtomicBool::new(true),
            shutdown_tx: tokio::sync::Mutex::new(Some(shutdown_tx)),
            manager_task: tokio::sync::Mutex::new(Some(manager_task)),
            pid,
            initialization_settings: None,
            initialized: OnceCell::new(),
        })
    }

    async fn shutdown(&self) {
        // Resolved once and handed to the manager so the drain deadline and
        // the join bound in `stop` cannot disagree.
        self.stop(crate::plugins::shutdown_grace::for_plugin(&self.plugin_id))
            .await;
    }

    /// Stops the child without draining in-flight calls.
    async fn terminate(&self) {
        self.stop(Some(Duration::ZERO)).await;
    }

    /// Lets in-flight calls run for `grace` (`None`: until they finish), then
    /// kills the child.
    async fn stop(&self, grace: Option<Duration>) {
        // Unregistered drivers may still be held by existing Arc references;
        // reject their new calls immediately rather than silently enqueueing.
        self.accepting_calls.store(false, Ordering::Release);
        {
            let mut guard = self.shutdown_tx.lock().await;
            if let Some(tx) = guard.take() {
                let _ = tx.send(grace);
            }
        }
        if let Some(mut task) = self.manager_task.lock().await.take() {
            let timed_out = match grace.map(|grace| grace + Duration::from_secs(1)) {
                Some(bound) => tokio::time::timeout(bound, &mut task).await.is_err(),
                None => {
                    let _ = (&mut task).await;
                    false
                }
            };
            if timed_out {
                // kill_on_drop on the child guarantees no orphan if stdin
                // becomes stuck and the normal grace timer cannot run.
                task.abort();
                let _ = task.await;
            }
        }
    }

    /// Sends a JSON-RPC request to the plugin and waits at most the configured
    /// call timeout (see [`crate::plugins::call_timeout`]) for a response. A
    /// hung or unresponsive plugin therefore fails this single call instead of
    /// blocking the caller — and, in the single-threaded MCP request loop,
    /// every subsequent request — forever, unless the user disabled the limit.
    async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        self.call_detailed(method, params)
            .await
            .map_err(|e| e.to_string())
    }

    async fn call_detailed(&self, method: &str, params: Value) -> Result<Value, PluginCallError> {
        let timeout = match method {
            "export_database_sql" | "import_database_sql" => {
                crate::plugins::call_timeout::without_default(&self.plugin_id)
            }
            _ => crate::plugins::call_timeout::for_plugin(&self.plugin_id),
        };
        self.call_within(method, params, timeout).await
    }

    /// `timeout: None` waits for the response indefinitely.
    async fn call_within(
        &self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
    ) -> Result<Value, PluginCallError> {
        if let Some(settings) = &self.initialization_settings {
            self.initialized
                .get_or_init(|| async {
                    // Older plugins may not implement initialize. Preserve that
                    // compatibility, but serialize concurrent first calls behind it.
                    if let Err(error) = self
                        .send_request(
                            "initialize",
                            json!({ "settings": settings }),
                            Some(PLUGIN_INIT_TIMEOUT),
                        )
                        .await
                    {
                        log::warn!(
                            "Plugin initialization failed (pid {:?}): {}",
                            self.pid,
                            error
                        );
                    }
                })
                .await;
        }
        self.send_request(method, params, timeout).await
    }

    /// `timeout: None` waits for the response indefinitely.
    async fn send_request(
        &self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
    ) -> Result<Value, PluginCallError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let mut params = params;
        if self.route_selected_database {
            route_selected_plugin_database(&mut params);
        }
        let req = JsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            method: method.to_string(),
            params,
            id,
        };

        let (tx, rx) = oneshot::channel();
        if !self.accepting_calls.load(Ordering::Acquire) {
            return Err("Plugin is shutting down; new RPC calls are rejected"
                .to_string()
                .into());
        }
        let permit = self.sender.reserve().await.map_err(|_| {
            if self.accepting_calls.load(Ordering::Acquire) {
                "Plugin process channel closed".to_string()
            } else {
                "Plugin is shutting down; new RPC calls are rejected".to_string()
            }
        })?;
        if !self.accepting_calls.load(Ordering::Acquire) {
            return Err("Plugin is shutting down; new RPC calls are rejected"
                .to_string()
                .into());
        }
        permit.send(PluginCommand::Call(req, tx));
        let mut pending = PendingCallGuard::new(self.sender.clone(), id);
        let result = if let Some(timeout) = timeout {
            match tokio::time::timeout(timeout, rx).await {
                Ok(Ok(result)) => result,
                Ok(Err(_)) => Err(dropped_plugin_response_error(
                    !self.accepting_calls.load(Ordering::Acquire),
                )),
                Err(_) => {
                    let _ = self.sender.send(PluginCommand::Cancel(id)).await;
                    Err(format!(
                        "Plugin call '{}' timed out after {}s",
                        method,
                        timeout.as_secs()
                    )
                    .into())
                }
            }
        } else {
            rx.await.unwrap_or_else(|_| {
                Err(dropped_plugin_response_error(
                    !self.accepting_calls.load(Ordering::Acquire),
                ))
            })
        };
        pending.disarm();
        result
    }
}

pub struct RpcDriver {
    manifest: PluginManifest,
    process: Arc<PluginProcess>,
    data_types: Vec<DataTypeInfo>,
    connection_metadata: bool,
    metadata_cache: Arc<ConnectionMetadataCache>,
    connection_params: Option<ConnectionParams>,
}

impl RpcDriver {
    pub async fn new(
        manifest: PluginManifest,
        executable_path: PathBuf,
        interpreter: Option<String>,
        data_types: Vec<DataTypeInfo>,
        settings: HashMap<String, serde_json::Value>,
    ) -> Result<Self, String> {
        let mut process =
            PluginProcess::new(manifest.id.clone(), executable_path, interpreter).await?;
        // Real SQL schemas must never be mistaken for a selected logical database.
        process.route_selected_database = !manifest.capabilities.schemas;
        // Register manifests immediately. Initialize only when this plugin is
        // actually used, so idle plugins cannot delay the GUI or MCP startup.
        process.initialization_settings = Some(settings);
        let process = Arc::new(process);
        Ok(Self {
            manifest,
            process,
            data_types,
            connection_metadata: false,
            metadata_cache: Arc::new(ConnectionMetadataCache::default()),
            connection_params: None,
        })
    }

    /// The RPC that runs a read under the protection `params` asks for.
    fn read_only_method(&self, params: &ConnectionParams) -> Result<&'static str, String> {
        if self.manifest.capabilities.readonly {
            return Ok("execute_query");
        }
        if self.manifest.capabilities.read_only_queries {
            return Ok("execute_read_only_query");
        }
        // Preserve legacy MCP behaviour when no connection policy was set.
        if !params.read_only {
            return Ok("execute_query");
        }
        Err("This plugin does not support protected read-only queries".into())
    }

    /// SQL-building methods carry no connection parameters in their trait
    /// signature. Inject the bound snapshot params (from `for_connection` or
    /// `bind_connection_params`) as an additive `params` field; a driver with
    /// nothing bound keeps the legacy request shape.
    async fn call_with_connection(&self, method: &str, arguments: Value) -> Result<Value, String> {
        self.call_with_connection_detailed(method, arguments)
            .await
            .map_err(|e| e.to_string())
    }

    /// Same as `call_with_connection`, but preserves the structured
    /// `PluginCallError` for callers that need to distinguish a -32601
    /// (method not found) from any other failure — see `is_method_not_found`.
    async fn call_with_connection_detailed(
        &self,
        method: &str,
        mut arguments: Value,
    ) -> Result<Value, PluginCallError> {
        if let Some(params) = &self.connection_params {
            if let Some(object) = arguments.as_object_mut() {
                object.entry("params").or_insert_with(|| json!(params));
            }
        }
        self.process.call_detailed(method, arguments).await
    }

    pub fn with_connection_metadata(mut self, enabled: bool) -> Self {
        self.connection_metadata = enabled;
        self
    }

    /// Coerce `database` to a single, non-empty primary database name before
    /// it's sent to the plugin subprocess.
    ///
    /// Multi-database opt-in connections persist `database` as
    /// `DatabaseSelection::Multiple(...)`, or as an empty `Single("")` for
    /// "all databases" mode — both serialize to a JSON array/empty string.
    /// Plugins only understand a single `database: Option<String>` field for
    /// the pool they use to answer RPCs: an un-coerced array silently
    /// deserializes to `None`, and an empty string is rejected outright by
    /// e.g. deadpool-postgres (`ConfigError::DbnameMissing`/`DbnameEmpty`),
    /// so either shape fails pool creation before ever reaching the server.
    ///
    /// Applied at every `"params"` JSON-RPC payload site in this impl, not
    /// just `ping`/`test_connection` — a per-table/schema command that
    /// *should* resolve a concrete database override before reaching the
    /// driver (see `commands.rs`) can still omit it (a frontend refresh
    /// helper calling the wrong/generic function, a command with no
    /// per-call override at all, a future RPC nobody remembers to wire up).
    /// Coercing here means such a gap degrades to targeting the primary/
    /// first-selected database instead of crashing the whole connection —
    /// it is a safety net, not a substitute for passing the right override.
    /// For an already-resolved `Single(db)` (the normal case for both
    /// single-database connections and per-command multi-db overrides),
    /// `primary()` returns `db` unchanged, so this is a no-op.
    ///
    /// When there's no selection at all (empty "all databases" / an empty
    /// `Multiple`), fall back to [`Self::fallback_database`].
    fn with_primary_database(&self, params: &ConnectionParams) -> ConnectionParams {
        let mut params = params.clone();
        // Approval is a host policy, not a driver connection setting.
        params.strip_host_policy_for_plugin();

        // Schema-less plugins (route_selected_database = true) select the
        // actual connection from `params.database` based on the sidebar's
        // schema selection (route_selected_plugin_database in call()). The
        // array must survive to that point — flattening it here to a single
        // primary would destroy the selection before it can be applied.
        if self.process.route_selected_database
            && matches!(params.database, DatabaseSelection::Multiple(_))
        {
            // Only resolve an empty primary to the fallback database so
            // the pool can connect; leave a non-empty Multiple intact.
            if params.database.primary().is_empty() {
                params.database = DatabaseSelection::Single(self.fallback_database(&params));
            }
            return params;
        }

        let dbname = match params.database.primary() {
            "" => self.fallback_database(&params),
            primary => primary.to_string(),
        };
        params.database = DatabaseSelection::Single(dbname);
        params
    }

    /// The database sent while a connection selects none ("all databases").
    ///
    /// The connection's own `default_database` comes first: a flat
    /// multi-database plugin that declares `connection_fields.database`
    /// asks for it on the Databases tab (SurrealDB signs in to that
    /// `namespace/database`). Otherwise the engine's maintenance database —
    /// the same convention the built-in Postgres driver already uses for
    /// `get_databases` (`drivers/postgres/mod.rs`) — but only for engines
    /// known to have one; other engines get an empty database so their own
    /// plugin can apply whatever default makes sense for them.
    fn fallback_database(&self, params: &ConnectionParams) -> String {
        if let Some(database) = params
            .default_database
            .as_deref()
            .map(str::trim)
            .filter(|database| !database.is_empty())
        {
            return database.to_string();
        }
        match self.manifest.engine.as_deref() {
            Some("postgres" | "postgresql") => "postgres".to_string(),
            _ => String::new(),
        }
    }

    /// Run `commit_session` or `rollback_session`. Only a driver that
    /// declares `manual_commit` implements them, so the others fail without
    /// a round trip. Only a reply of `{ "in_transaction": false }` means the
    /// session has no transaction left; otherwise the caller reads the state
    /// with `get_session_state`.
    async fn end_session_transaction(&self, method: &str, session_id: &str) -> Result<(), String> {
        if !self.manifest.capabilities.manual_commit {
            return Err(MANUAL_COMMIT_UNSUPPORTED.to_string());
        }
        let reply = self
            .process
            .call(method, json!({ "session_id": session_id }))
            .await?;
        if reply.get("in_transaction").and_then(Value::as_bool) != Some(false) {
            return Err(format!(
                "The driver did not confirm that {method} ended the transaction"
            ));
        }
        remember_session_state(Some(session_id), false);
        Ok(())
    }
}

#[async_trait]
impl DatabaseDriver for RpcDriver {
    async fn call_extension(&self, request: Value) -> Result<Value, String> {
        self.process.call("extension", request).await
    }

    async fn routine_debug(
        &self,
        params: &ConnectionParams,
        version: u32,
        command: &crate::routine_debug::DebugCommand,
    ) -> Result<crate::routine_debug::DebugResponse, String> {
        if self.manifest.capabilities.routine_debug != Some(crate::routine_debug::PROTOCOL_VERSION)
        {
            return Err("Routine debugging is not supported by this driver".into());
        }
        command.validate(version, self.manifest.capabilities.readonly)?;
        // Never retry or fall back to execute_query: a lost reply may follow execution.
        let value = self.process.call("routine_debug", json!({
            "params": self.with_primary_database(params), "version": version, "command": command,
        })).await?;
        let response: crate::routine_debug::DebugResponse = serde_json::from_value(value)
            .map_err(|error| format!("Invalid routine debugger response: {error}"))?;
        response.validate_for(command)?;
        Ok(response)
    }

    fn has_connection_metadata(&self) -> bool {
        self.connection_metadata
    }

    fn manifest(&self) -> &PluginManifest {
        &self.manifest
    }

    async fn for_connection(
        &self,
        params: &ConnectionParams,
    ) -> Result<Option<Arc<dyn DatabaseDriver>>, String> {
        if !self.connection_metadata {
            return Ok(None);
        }
        let cell = self.metadata_cache.entry(params).await?;
        let metadata = cell.get_or_try_init(|| async {
            let overrides = match self.process.call_detailed(
                "get_connection_metadata", json!({ "params": self.with_primary_database(params) }),
            ).await {
                Ok(value) => serde_json::from_value::<ConnectionMetadataOverrides>(value)
                    .map_err(|e| format!("Invalid connection metadata: {}", e))?,
                Err(PluginCallError::Remote(error)) if error.code == -32601 => {
                    log::warn!("Plugin '{}' declares connection metadata but does not implement the RPC; using its manifest", self.manifest.id);
                    ConnectionMetadataOverrides::default()
                }
                Err(error) => return Err(format!("Connection metadata discovery failed: {}", error)),
            };
            overrides.resolve(&self.manifest, &self.data_types)
        }).await?;
        let mut manifest = self.manifest.clone();
        manifest.capabilities = metadata.capabilities.clone();
        manifest.type_mappings = metadata.type_mappings.clone();
        Ok(Some(Arc::new(Self {
            manifest,
            process: self.process.clone(),
            data_types: metadata.data_types.clone(),
            // The returned snapshot is already resolved for this operation.
            connection_metadata: false,
            metadata_cache: self.metadata_cache.clone(),
            connection_params: Some(self.with_primary_database(params)),
        })))
    }

    async fn invalidate_connection_metadata(&self, connection_id: Option<&str>) {
        self.metadata_cache.invalidate(connection_id).await;
    }

    fn bind_connection_params(&self, params: &ConnectionParams) -> Option<Arc<dyn DatabaseDriver>> {
        Some(Arc::new(Self {
            manifest: self.manifest.clone(),
            process: self.process.clone(),
            data_types: self.data_types.clone(),
            connection_metadata: self.connection_metadata,
            metadata_cache: self.metadata_cache.clone(),
            connection_params: Some(self.with_primary_database(params)),
        }))
    }

    async fn shutdown(&self) {
        self.process.shutdown().await;
    }

    async fn sync_plugin_settings(&self, settings: HashMap<String, Value>) -> Result<(), String> {
        self.process
            .call("initialize", json!({ "settings": settings }))
            .await?;
        Ok(())
    }

    async fn terminate(&self) {
        self.process.terminate().await;
    }

    fn pid(&self) -> Option<u32> {
        self.process.pid
    }

    fn get_data_types(&self) -> Vec<DataTypeInfo> {
        self.data_types.clone()
    }

    fn map_inferred_type(&self, kind: &str) -> String {
        // Manifest keys are documented as uppercase; the lookup is case-insensitive.
        self.manifest
            .type_mappings
            .get(&kind.to_uppercase())
            .cloned()
            .unwrap_or_else(|| kind.to_string())
    }

    fn build_connection_url(&self, _params: &ConnectionParams) -> Result<String, String> {
        // Plugin drivers manage their own connections — no URL needed.
        Ok(format!("{}://...", self.manifest.id))
    }

    async fn ping(&self, params: &ConnectionParams) -> Result<(), String> {
        let params = self.with_primary_database(params);
        match self
            .process
            .call("ping", json!({ "params": &params }))
            .await
        {
            Ok(_) => Ok(()),
            Err(e) if e.contains("Method not found") || e.contains("not implemented") => {
                // Fallback for plugins that haven't implemented ping yet
                self.test_connection(&params).await
            }
            Err(e) => Err(e),
        }
    }

    async fn test_connection(&self, params: &ConnectionParams) -> Result<(), String> {
        // Delegate to the plugin process via RPC instead of using sqlx
        let params = self.with_primary_database(params);
        let res = self
            .process
            .call("test_connection", json!({ "params": &params }))
            .await?;
        // If the plugin returns a success response (even null/true), connection is ok
        let _ = res;
        Ok(())
    }

    async fn get_databases(&self, params: &ConnectionParams) -> Result<Vec<String>, String> {
        let res = self
            .process
            .call(
                "get_databases",
                json!({ "params": self.with_primary_database(params) }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn get_schemas(&self, params: &ConnectionParams) -> Result<Vec<String>, String> {
        let res = self
            .process
            .call(
                "get_schemas",
                json!({ "params": self.with_primary_database(params) }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn get_tables(
        &self,
        params: &ConnectionParams,
        schema: Option<&str>,
    ) -> Result<Vec<TableInfo>, String> {
        let res = self
            .process
            .call(
                "get_tables",
                json!({ "params": self.with_primary_database(params), "schema": schema }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn get_columns(
        &self,
        params: &ConnectionParams,
        table: &str,
        schema: Option<&str>,
    ) -> Result<Vec<TableColumn>, String> {
        let res = self
            .process
            .call(
                "get_columns",
                json!({ "params": self.with_primary_database(params), "table": table, "schema": schema }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn get_foreign_keys(
        &self,
        params: &ConnectionParams,
        table: &str,
        schema: Option<&str>,
    ) -> Result<Vec<ForeignKey>, String> {
        let res = self
            .process
            .call(
                "get_foreign_keys",
                json!({ "params": self.with_primary_database(params), "table": table, "schema": schema }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn get_indexes(
        &self,
        params: &ConnectionParams,
        table: &str,
        schema: Option<&str>,
    ) -> Result<Vec<Index>, String> {
        let res = self
            .process
            .call(
                "get_indexes",
                json!({ "params": self.with_primary_database(params), "table": table, "schema": schema }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn get_views(
        &self,
        params: &ConnectionParams,
        schema: Option<&str>,
    ) -> Result<Vec<ViewInfo>, String> {
        let res = self
            .process
            .call(
                "get_views",
                json!({ "params": self.with_primary_database(params), "schema": schema }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn get_view_definition(
        &self,
        params: &ConnectionParams,
        view_name: &str,
        schema: Option<&str>,
    ) -> Result<String, String> {
        let res = self
            .process
            .call(
                "get_view_definition",
                json!({ "params": self.with_primary_database(params), "view_name": view_name, "schema": schema }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn get_view_columns(
        &self,
        params: &ConnectionParams,
        view_name: &str,
        schema: Option<&str>,
    ) -> Result<Vec<TableColumn>, String> {
        let res = self
            .process
            .call(
                "get_view_columns",
                json!({ "params": self.with_primary_database(params), "view_name": view_name, "schema": schema }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn create_view(
        &self,
        params: &ConnectionParams,
        view_name: &str,
        definition: &str,
        schema: Option<&str>,
    ) -> Result<(), String> {
        let res = self.process.call("create_view", json!({ "params": self.with_primary_database(params), "view_name": view_name, "definition": definition, "schema": schema })).await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn alter_view(
        &self,
        params: &ConnectionParams,
        view_name: &str,
        definition: &str,
        schema: Option<&str>,
    ) -> Result<(), String> {
        let res = self.process.call("alter_view", json!({ "params": self.with_primary_database(params), "view_name": view_name, "definition": definition, "schema": schema })).await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn drop_view(
        &self,
        params: &ConnectionParams,
        view_name: &str,
        schema: Option<&str>,
    ) -> Result<(), String> {
        let res = self
            .process
            .call(
                "drop_view",
                json!({ "params": self.with_primary_database(params), "view_name": view_name, "schema": schema }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    // --- Materialized views -------------------------------------------------

    async fn get_materialized_views(
        &self,
        params: &ConnectionParams,
        schema: Option<&str>,
    ) -> Result<Vec<ViewInfo>, String> {
        let res = self
            .process
            .call_detailed(
                "get_materialized_views",
                json!({ "params": self.with_primary_database(params), "schema": schema }),
            )
            .await;
        match res {
            Ok(v) => serde_json::from_value(v).map_err(|e| e.to_string()),
            Err(e) if is_method_not_found(&e) => Ok(Vec::new()),
            Err(e) => Err(e.to_string()),
        }
    }

    async fn get_materialized_view_columns(
        &self,
        params: &ConnectionParams,
        view_name: &str,
        schema: Option<&str>,
    ) -> Result<Vec<TableColumn>, String> {
        let res = self
            .process
            .call_detailed(
                "get_materialized_view_columns",
                json!({ "params": self.with_primary_database(params), "view_name": view_name, "schema": schema }),
            )
            .await;
        match res {
            Ok(v) => serde_json::from_value(v).map_err(|e| e.to_string()),
            Err(e) if is_method_not_found(&e) => Ok(Vec::new()),
            Err(e) => Err(e.to_string()),
        }
    }

    async fn get_materialized_view_definition(
        &self,
        params: &ConnectionParams,
        view_name: &str,
        schema: Option<&str>,
    ) -> Result<String, String> {
        let res = self
            .process
            .call_detailed(
                "get_materialized_view_definition",
                json!({ "params": self.with_primary_database(params), "view_name": view_name, "schema": schema }),
            )
            .await;
        match res {
            Ok(v) => serde_json::from_value(v).map_err(|e| e.to_string()),
            Err(e) if is_method_not_found(&e) => {
                Err("Materialized views are not supported by this driver".to_string())
            }
            Err(e) => Err(e.to_string()),
        }
    }

    async fn refresh_materialized_view(
        &self,
        params: &ConnectionParams,
        view_name: &str,
        schema: Option<&str>,
    ) -> Result<(), String> {
        let res = self
            .process
            .call_detailed(
                "refresh_materialized_view",
                json!({ "params": self.with_primary_database(params), "view_name": view_name, "schema": schema }),
            )
            .await;
        match res {
            Ok(_) => Ok(()),
            Err(e) if is_method_not_found(&e) => {
                Err("Materialized views are not supported by this driver".to_string())
            }
            Err(e) => Err(e.to_string()),
        }
    }

    async fn get_routines(
        &self,
        params: &ConnectionParams,
        schema: Option<&str>,
    ) -> Result<Vec<RoutineInfo>, String> {
        let res = self
            .process
            .call(
                "get_routines",
                json!({ "params": self.with_primary_database(params), "schema": schema }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn get_routine_parameters(
        &self,
        params: &ConnectionParams,
        routine_name: &str,
        schema: Option<&str>,
        identity_args: Option<&str>,
    ) -> Result<Vec<RoutineParameter>, String> {
        let res = self
            .process
            .call(
                "get_routine_parameters",
                json!({ "params": self.with_primary_database(params), "routine_name": routine_name, "schema": schema, "identity_args": identity_args }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn get_routine_definition(
        &self,
        params: &ConnectionParams,
        routine_name: &str,
        routine_type: &str,
        schema: Option<&str>,
        identity_args: Option<&str>,
    ) -> Result<String, String> {
        let res = self.process.call("get_routine_definition", json!({ "params": self.with_primary_database(params), "routine_name": routine_name, "routine_type": routine_type, "schema": schema, "identity_args": identity_args })).await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    // --- Routine management ---------------------------------------------
    //
    // These RPC methods are OPTIONAL for plugins that declare the
    // `routine_management` capability: when the plugin does not implement
    // one, the host falls back to the same dialect-neutral SQL the trait
    // defaults produce, so a plugin only overrides what its dialect needs.

    async fn build_routine_call_sql(
        &self,
        params: &ConnectionParams,
        routine_name: &str,
        routine_type: &str,
        args: &[crate::models::RoutineCallArg],
        schema: Option<&str>,
        identity_args: Option<&str>,
    ) -> Result<String, String> {
        let mut request = json!({ "params": self.with_primary_database(params), "routine_name": routine_name, "routine_type": routine_type, "args": args, "schema": schema });
        if let Some(identity) = identity_args {
            request["identity_args"] = json!(identity);
        }
        let res = self
            .process
            .call_detailed("build_routine_call_sql", request)
            .await;
        match res {
            Ok(v) => serde_json::from_value(v).map_err(|e| e.to_string()),
            Err(e) if is_method_not_found(&e) => {
                Ok(crate::drivers::common::generic_routine_call_sql(
                    routine_name,
                    routine_type,
                    args,
                    schema,
                    &self.manifest.capabilities.identifier_quote,
                ))
            }
            Err(e) => Err(e.to_string()),
        }
    }

    async fn routine_create_template(
        &self,
        routine_type: &str,
        schema: Option<&str>,
    ) -> Result<String, String> {
        let res = self
            .call_with_connection_detailed(
                "routine_create_template",
                json!({ "routine_type": routine_type, "schema": schema }),
            )
            .await;
        match res {
            Ok(v) => serde_json::from_value(v).map_err(|e| e.to_string()),
            Err(e) if is_method_not_found(&e) => {
                let keyword = if routine_type.eq_ignore_ascii_case("FUNCTION") {
                    "FUNCTION"
                } else {
                    "PROCEDURE"
                };
                Ok(format!(
                    "CREATE {keyword} my_routine()\nBEGIN\n    -- routine body\nEND"
                ))
            }
            Err(e) => Err(e.to_string()),
        }
    }

    async fn get_routine_edit_script(
        &self,
        params: &ConnectionParams,
        routine_name: &str,
        routine_type: &str,
        schema: Option<&str>,
        identity_args: Option<&str>,
    ) -> Result<String, String> {
        let res = self
            .process
            .call_detailed(
                "get_routine_edit_script",
                json!({ "params": self.with_primary_database(params), "routine_name": routine_name, "routine_type": routine_type, "schema": schema, "identity_args": identity_args }),
            )
            .await;
        match res {
            Ok(v) => serde_json::from_value(v).map_err(|e| e.to_string()),
            Err(e) if is_method_not_found(&e) => {
                self.get_routine_definition(
                    params,
                    routine_name,
                    routine_type,
                    schema,
                    identity_args,
                )
                .await
            }
            Err(e) => Err(e.to_string()),
        }
    }

    async fn drop_routine(
        &self,
        params: &ConnectionParams,
        routine_name: &str,
        routine_type: &str,
        schema: Option<&str>,
        identity_args: Option<&str>,
    ) -> Result<(), String> {
        let res = self
            .process
            .call_detailed(
                "drop_routine",
                json!({ "params": self.with_primary_database(params), "routine_name": routine_name, "routine_type": routine_type, "schema": schema, "identity_args": identity_args }),
            )
            .await;
        match res {
            Ok(v) => serde_json::from_value(v).map_err(|e| e.to_string()),
            Err(e) if is_method_not_found(&e) => {
                let sql = crate::drivers::common::generic_drop_routine_sql(
                    routine_name,
                    routine_type,
                    schema,
                    &self.manifest.capabilities.identifier_quote,
                );
                self.execute_query(params, &sql, None, 1, schema)
                    .await
                    .map(|_| ())
            }
            Err(e) => Err(e.to_string()),
        }
    }

    async fn execute_query(
        &self,
        params: &ConnectionParams,
        query: &str,
        limit: Option<u32>,
        page: u32,
        schema: Option<&str>,
    ) -> Result<QueryResult, String> {
        let res = self.process.call("execute_query", json!({ "params": self.with_primary_database(params), "query": query, "limit": limit, "page": page, "schema": schema })).await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn execute_read_only_query(
        &self,
        params: &ConnectionParams,
        query: &str,
        limit: Option<u32>,
        page: u32,
        schema: Option<&str>,
    ) -> Result<QueryResult, String> {
        let result = self
            .process
            .call(
                self.read_only_method(params)?,
                json!({
                    "params": self.with_primary_database(params), "query": query, "limit": limit,
                    "page": page, "schema": schema,
                }),
            )
            .await
            .map_err(|error| error.to_string())?;
        // No execute_query fallback: a missing RPC or protection error fails closed.
        serde_json::from_value(result).map_err(|error| error.to_string())
    }

    /// A plugin gets a `cancel` notification for the dropped call and must not
    /// answer it, so a cancellation is never confirmed here. The caller has a
    /// time limit of its own, so the default call timeout doesn't apply.
    async fn execute_cancellable(
        &self,
        query: CancellableQuery<'_>,
        cancel: &crate::commands::TransactionalCancelSignal,
    ) -> Result<Cancellable<QueryResult>, String> {
        let method = if query.read_only {
            self.read_only_method(query.params)?
        } else {
            "execute_query"
        };
        let arguments = json!({
            "params": self.with_primary_database(query.params), "query": query.query,
            "limit": query.limit, "page": 1, "schema": query.schema,
        });
        let timeout = crate::plugins::call_timeout::without_default(&self.process.plugin_id);
        let run = async {
            let result = self
                .process
                .call_within(method, arguments, timeout)
                .await
                .map_err(|error| error.to_string())?;
            serde_json::from_value(result).map_err(|error| error.to_string())
        };
        drop_on_cancel(cancel, run).await
    }

    async fn classify_query(
        &self,
        params: &ConnectionParams,
        query: &str,
    ) -> Result<Option<&'static str>, String> {
        if !self.manifest.capabilities.query_classification {
            return Ok(None);
        }
        let res = self
            .process
            .call(
                "classify_query",
                json!({ "params": self.with_primary_database(params), "query": query }),
            )
            .await?;
        Ok(Some(parse_query_kind(&res)))
    }

    async fn execute_batch(
        &self,
        params: &ConnectionParams,
        queries: &[String],
        limit: Option<u32>,
        page: u32,
        schema: Option<&str>,
        on_progress: Option<&BatchProgressFn>,
    ) -> Result<Vec<BatchStatementResult>, String> {
        let res = self
            .process
            .call_detailed(
                "execute_query_batch",
                json!({
                    "params": self.with_primary_database(params),
                    "queries": queries,
                    "limit": limit,
                    "page": page,
                    "schema": schema
                }),
            )
            .await;

        match res {
            Ok(value) => {
                let results: Vec<BatchStatementResult> =
                    serde_json::from_value(value).map_err(|e| e.to_string())?;
                if let Some(cb) = on_progress {
                    for (idx, result) in results.iter().enumerate() {
                        cb(idx, result);
                    }
                }
                Ok(results)
            }
            Err(e) if is_method_not_found(&e) => {
                let mut results = Vec::with_capacity(queries.len());
                for (idx, q) in queries.iter().enumerate() {
                    let start = std::time::Instant::now();
                    let outcome = self.execute_query(params, q, limit, page, schema).await;
                    let result = BatchStatementResult::from_outcome(start, outcome);
                    if let Some(cb) = on_progress {
                        cb(idx, &result);
                    }
                    results.push(result);
                }
                Ok(results)
            }
            Err(e) => Err(e.to_string()),
        }
    }

    async fn execute_query_in_session(
        &self,
        params: &ConnectionParams,
        query: &str,
        limit: Option<u32>,
        page: u32,
        schema: Option<&str>,
        session: Option<QuerySession<'_>>,
    ) -> Result<(QueryResult, bool), String> {
        let session_id = session.map(|s| s.id);
        let mut request = json!({
            "params": self.with_primary_database(params),
            "query": query,
            "limit": limit,
            "page": page,
            "schema": schema,
            "session_id": session_id
        });
        add_manual_commit(&mut request, session);
        forget_session_state(session_id);
        let res = self.process.call("execute_query", request).await?;
        check_manual_commit_reply(&res, session, "result")?;
        if let Some((error, in_transaction)) = parse_session_error(&res) {
            remember_session_state(session_id, in_transaction);
            return Err(error);
        }
        let (result, in_transaction) = parse_query_response(res)?;
        remember_session_state(session_id, in_transaction);
        Ok((result, in_transaction))
    }

    async fn execute_batch_in_session(
        &self,
        params: &ConnectionParams,
        queries: &[String],
        limit: Option<u32>,
        page: u32,
        schema: Option<&str>,
        session: Option<QuerySession<'_>>,
        on_progress: Option<&BatchProgressFn>,
    ) -> Result<(Vec<BatchStatementResult>, bool), String> {
        let session_id = session.map(|s| s.id);
        let mut request = json!({
            "params": self.with_primary_database(params),
            "queries": queries,
            "limit": limit,
            "page": page,
            "schema": schema,
            "session_id": session_id
        });
        add_manual_commit(&mut request, session);
        forget_session_state(session_id);
        let res = self
            .process
            .call_detailed("execute_query_batch", request)
            .await;

        match res {
            Ok(value) => {
                check_manual_commit_reply(&value, session, "results")?;
                let (results, in_transaction) = parse_batch_response(value)?;
                remember_session_state(session_id, in_transaction);
                if let Some(cb) = on_progress {
                    for (idx, result) in results.iter().enumerate() {
                        cb(idx, result);
                    }
                }
                Ok((results, in_transaction))
            }
            // A plugin built before session pinning existed ignores
            // `session_id` and answers with a bare array, which
            // `parse_batch_response` already accepts. Only a missing
            // `execute_query_batch` reaches the per-statement fallback, which
            // runs outside the session: never for Manual commit.
            Err(e) if is_method_not_found(&e) => {
                if session.is_some_and(|s| s.manual_commit) {
                    return Err(MANUAL_COMMIT_NEEDS_BATCH.to_string());
                }
                let results = self
                    .execute_batch(params, queries, limit, page, schema, on_progress)
                    .await?;
                Ok((results, false))
            }
            Err(e) => Err(e.to_string()),
        }
    }

    async fn execute_transactional_batch(
        &self,
        params: &ConnectionParams,
        queries: &[String],
        schema: Option<&str>,
        cancel: &crate::commands::TransactionalCancelSignal,
        on_progress: Option<&crate::drivers::driver_trait::TransactionalProgressFn>,
    ) -> Result<crate::models::TransactionalBatchResult, String> {
        if !self.manifest.capabilities.transactional_batch {
            return Err(format!(
                "Driver '{}' does not guarantee single-connection transactional batch execution",
                self.manifest.id
            ));
        }
        if cancel.is_cancelled() {
            return Ok(crate::models::TransactionalBatchResult {
                completed_batches: 0,
                total_batches: queries.len(),
                cancelled: true,
                rollback_error: None,
                affected_rows: None,
            });
        }
        let call_fut = self.process.call(
            "execute_transactional_batch",
            json!({
                "params": self.with_primary_database(params),
                "queries": queries,
                "schema": schema,
            }),
        );
        let value = tokio::select! {
            res = call_fut => res?,
            _ = cancel.notified() => {
                return Err("Transactional batch execution cancelled before plugin RPC completed".to_string());
            }
        };
        let parsed: crate::models::TransactionalBatchResult =
            serde_json::from_value(value).map_err(|e| e.to_string())?;
        if let Some(cb) = on_progress {
            if parsed.completed_batches > 0 {
                cb(parsed.completed_batches, parsed.total_batches);
            }
        }
        Ok(parsed)
    }

    async fn session_in_transaction(&self, session_id: &str) -> Option<bool> {
        // A cancelled caller can miss the response that carries the new state.
        // Older plugins retain the cached-state fallback through -32601.
        match tokio::time::timeout(
            Duration::from_secs(5),
            self.process
                .call_detailed("get_session_state", json!({"session_id": session_id})),
        )
        .await
        {
            Ok(Ok(value)) => {
                if let Some(state) = value.get("in_transaction").and_then(Value::as_bool) {
                    remember_session_state(Some(session_id), state);
                    return Some(state);
                }
                log::warn!("Plugin returned invalid get_session_state response");
            }
            Ok(Err(error)) if is_method_not_found(&error) => {}
            Ok(Err(error)) => {
                log::warn!("Plugin session state refresh failed: {error}");
            }
            Err(_) => {
                log::warn!("Plugin session state refresh timed out");
            }
        }
        // The state the last call reported, if it got a reply: the cache is
        // cleared before each session call.
        let states = plugin_session_states()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        states.get(session_id).copied()
    }

    async fn commit_session(&self, session_id: &str) -> Result<(), String> {
        self.end_session_transaction("commit_session", session_id)
            .await
    }

    async fn rollback_session(&self, session_id: &str) -> Result<(), String> {
        self.end_session_transaction("rollback_session", session_id)
            .await
    }

    async fn read_rows(
        &self,
        params: &ConnectionParams,
        query: &str,
        limit: u32,
        page: u32,
        schema: Option<&str>,
        session_id: &str,
    ) -> Result<CopyRows, String> {
        if !self.manifest.capabilities.table_copy {
            return Err("This plugin does not support table copy".to_string());
        }
        let res = self
            .process
            .call(
                "read_rows",
                json!({
                    "params": self.with_primary_database(params), "query": query,
                    "limit": limit, "page": page, "schema": schema, "session_id": session_id,
                }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn insert_records(
        &self,
        params: &ConnectionParams,
        table: &str,
        schema: Option<&str>,
        rows: Vec<serde_json::Map<String, Value>>,
        skip_conflicts: bool,
    ) -> Result<CopyInsertOutcome, String> {
        if !self.manifest.capabilities.table_copy {
            return Err("This plugin does not support table copy".to_string());
        }
        let res = self
            .process
            .call(
                "insert_records",
                json!({
                    "params": self.with_primary_database(params), "table": table, "schema": schema,
                    "rows": rows, "on_conflict": if skip_conflicts { "skip" } else { "fail" },
                }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    fn abandoned_transaction_cleanup(
        &self,
        params: &ConnectionParams,
        schema: Option<&str>,
        session_id: &str,
    ) -> Option<BoxFuture<'static, ()>> {
        let process = Arc::clone(&self.process);
        let session_id = session_id.to_string();
        let rollback = json!({
            "params": self.with_primary_database(params),
            "query": "ROLLBACK",
            "limit": null,
            "page": 1,
            "schema": schema,
            "session_id": session_id
        });
        Some(Box::pin(async move {
            if let Err(e) = process.call("execute_query", rollback).await {
                log::warn!("Plugin driver: ROLLBACK of abandoned session {session_id} failed: {e}");
            }
            plugin_session_states()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&session_id);
            if let Err(e) = process
                .call_detailed("release_session", json!({ "session_id": session_id }))
                .await
            {
                if !is_method_not_found(&e) {
                    log::warn!("Plugin driver: release_session({session_id}) failed: {e}");
                }
            }
        }))
    }

    async fn release_session(&self, session_id: &str) {
        plugin_session_states()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id);
        // Plugins that do not pin connections have no such method, and a
        // failure here must not surface: the caller is closing a tab.
        if let Err(e) = self
            .process
            .call_detailed("release_session", json!({ "session_id": session_id }))
            .await
        {
            if !is_method_not_found(&e) {
                log::warn!("Plugin driver: release_session({session_id}) failed: {e}");
            }
        }
    }

    async fn explain_query(
        &self,
        params: &ConnectionParams,
        query: &str,
        analyze: bool,
        schema: Option<&str>,
    ) -> Result<ExplainQueryOutput, String> {
        let res = self
            .process
            .call(
                "explain_query",
                json!({ "params": self.with_primary_database(params), "query": query, "analyze": analyze, "schema": schema }),
            )
            .await?;
        // Permanently support both historical parsed plans and raw payloads
        // for runtime-registered parsers. Only the complete raw wire shape is
        // recognized; every other plugin result passes through unchanged.
        if let Some((engine, format, payload, original_query)) =
            res.as_object().and_then(|object| {
                Some((
                    object.get("engine")?.as_str()?,
                    object.get("format")?.as_str()?,
                    object.get("payload")?.as_str()?,
                    object.get("original_query"),
                ))
            })
        {
            let original_query = match original_query {
                None | Some(Value::Null) => query.to_string(),
                Some(Value::String(original_query)) => original_query.clone(),
                Some(_) => {
                    return Err(
                        "Plugin raw EXPLAIN field 'original_query' must be a string or null"
                            .to_string(),
                    );
                }
            };

            return Ok(ExplainQueryOutput::Raw {
                raw: RawExplainOutput {
                    engine: engine.to_string(),
                    format: format.to_string(),
                    payload: payload.to_string(),
                    original_query,
                },
            });
        }

        Ok(ExplainQueryOutput::Plan { plan: res })
    }

    async fn insert_record(
        &self,
        params: &ConnectionParams,
        table: &str,
        data: HashMap<String, serde_json::Value>,
        schema: Option<&str>,
        max_blob_size: u64,
    ) -> Result<u64, String> {
        let res = self.process.call("insert_record", json!({ "params": self.with_primary_database(params), "table": table, "data": data, "schema": schema, "max_blob_size": max_blob_size })).await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn update_record(
        &self,
        params: &ConnectionParams,
        table: &str,
        pk_map: &std::collections::HashMap<String, serde_json::Value>,
        col_name: &str,
        new_val: serde_json::Value,
        schema: Option<&str>,
        max_blob_size: u64,
    ) -> Result<u64, String> {
        let res = self.process.call("update_record", json!({ "params": self.with_primary_database(params), "table": table, "pk_map": pk_map, "col_name": col_name, "new_val": new_val, "schema": schema, "max_blob_size": max_blob_size })).await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn update_record_with_expected(
        &self,
        params: &ConnectionParams,
        table: &str,
        pk_map: &std::collections::HashMap<String, serde_json::Value>,
        col_name: &str,
        new_val: serde_json::Value,
        expected_values: Option<&std::collections::HashMap<String, serde_json::Value>>,
        schema: Option<&str>,
        max_blob_size: u64,
    ) -> Result<u64, String> {
        if self.manifest.capabilities.optimistic_concurrency {
            if let Some(expected) = expected_values {
                let res = self
                    .process
                    .call(
                        "update_record",
                        json!({
                            "params": self.with_primary_database(params),
                            "table": table,
                            "pk_map": pk_map,
                            "col_name": col_name,
                            "new_val": new_val,
                            "expected_values": expected,
                            "schema": schema,
                            "max_blob_size": max_blob_size
                        }),
                    )
                    .await?;
                return serde_json::from_value(res).map_err(|e| e.to_string());
            }
        }
        self.update_record(params, table, pk_map, col_name, new_val, schema, max_blob_size)
            .await
    }

    async fn delete_record(
        &self,
        params: &ConnectionParams,
        table: &str,
        pk_map: &std::collections::HashMap<String, serde_json::Value>,
        schema: Option<&str>,
    ) -> Result<u64, String> {
        let res = self
            .process
            .call(
                "delete_record",
                json!({ "params": self.with_primary_database(params), "table": table, "pk_map": pk_map, "schema": schema }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    // --- BLOB helpers ---------------------------------------------------------

    async fn save_blob_to_file(
        &self,
        params: &ConnectionParams,
        table: &str,
        col_name: &str,
        pk_map: &std::collections::HashMap<String, serde_json::Value>,
        schema: Option<&str>,
        file_path: &str,
    ) -> Result<(), String> {
        let res = self
            .process
            .call_detailed(
                "save_blob_to_file",
                json!({
                    "params": self.with_primary_database(params),
                    "table": table,
                    "col_name": col_name,
                    "pk_map": pk_map,
                    "schema": schema,
                    "file_path": file_path
                }),
            )
            .await;
        match res {
            Ok(_) => Ok(()),
            Err(e) if is_method_not_found(&e) => {
                Err("BLOB file export not supported by this driver".into())
            }
            Err(e) => Err(e.to_string()),
        }
    }

    async fn fetch_blob_as_data_url(
        &self,
        params: &ConnectionParams,
        table: &str,
        col_name: &str,
        pk_map: &std::collections::HashMap<String, serde_json::Value>,
        schema: Option<&str>,
    ) -> Result<String, String> {
        let res = self
            .process
            .call_detailed(
                "fetch_blob_as_data_url",
                json!({
                    "params": self.with_primary_database(params),
                    "table": table,
                    "col_name": col_name,
                    "pk_map": pk_map,
                    "schema": schema
                }),
            )
            .await;
        match res {
            Ok(v) => serde_json::from_value(v).map_err(|e| e.to_string()),
            Err(e) if is_method_not_found(&e) => {
                Err("BLOB preview not supported by this driver".into())
            }
            Err(e) => Err(e.to_string()),
        }
    }

    async fn open_data_file(
        &self,
        params: &ConnectionParams,
        path: &str,
        format: &str,
        table: &str,
    ) -> Result<(), String> {
        let supported = &self.manifest.capabilities.data_files;
        if !supported.iter().any(|candidate| candidate == format) {
            return Err(format!(
                "The {} driver cannot open {format} data files",
                self.manifest.name
            ));
        }
        self.process
            .call(
                "open_data_file",
                json!({
                    "params": self.with_primary_database(params),
                    "path": path,
                    "format": format,
                    "table": table,
                }),
            )
            .await?;
        Ok(())
    }

    async fn get_table_query_template(
        &self,
        params: &ConnectionParams,
        request: &crate::models::TableQueryTemplateRequest,
    ) -> Result<Option<String>, String> {
        if !self.manifest.capabilities.table_query_templates {
            return Ok(None);
        }
        let params = self.with_primary_database(params);
        match self
            .process
            .call_detailed(
                "get_table_query_template",
                json!({ "params": params, "request": request }),
            )
            .await
        {
            Ok(value) => serde_json::from_value::<String>(value)
                .map(Some)
                .map_err(|error| format!("Invalid table query template: {error}")),
            Err(PluginCallError::Remote(error)) if error.code == -32601 => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    async fn get_column_stats(
        &self,
        params: &ConnectionParams,
        request: &crate::models::ColumnStatsRequest,
    ) -> Result<Option<crate::models::ColumnStatsResult>, String> {
        if !self.manifest.capabilities.column_stats {
            return Ok(None);
        }
        let params = self.with_primary_database(params);
        match self
            .process
            .call_detailed(
                "get_column_stats",
                json!({ "params": params, "request": request }),
            )
            .await
        {
            Ok(value) => serde_json::from_value::<crate::models::ColumnStatsResult>(value)
                .map_err(|error| format!("Invalid column statistics: {error}"))
                .and_then(|result| crate::models::restrict_column_stats(result, request))
                .map(Some),
            Err(PluginCallError::Remote(error)) if error.code == -32601 => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    async fn get_create_table_sql(
        &self,
        table_name: &str,
        columns: Vec<ColumnDefinition>,
        schema: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let res = self
            .call_with_connection(
                "get_create_table_sql",
                json!({ "table_name": table_name, "columns": columns, "schema": schema }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn get_add_column_sql(
        &self,
        table: &str,
        column: ColumnDefinition,
        schema: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let res = self
            .call_with_connection(
                "get_add_column_sql",
                json!({ "table": table, "column": column, "schema": schema }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn get_alter_column_sql(
        &self,
        table: &str,
        old_column: ColumnDefinition,
        new_column: ColumnDefinition,
        schema: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let res = self.call_with_connection("get_alter_column_sql", json!({ "table": table, "old_column": old_column, "new_column": new_column, "schema": schema })).await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn get_create_index_sql(
        &self,
        table: &str,
        index_name: &str,
        columns: Vec<String>,
        is_unique: bool,
        schema: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let res = self.call_with_connection("get_create_index_sql", json!({ "table": table, "index_name": index_name, "columns": columns, "is_unique": is_unique, "schema": schema })).await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn get_create_foreign_key_sql(
        &self,
        params: &ConnectionParams,
        table: &str,
        fk_name: &str,
        column: &str,
        ref_table: &str,
        ref_column: &str,
        on_delete: Option<&str>,
        on_update: Option<&str>,
        schema: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let params = self.connection_params.as_ref().unwrap_or(params);
        let res = self.process.call("get_create_foreign_key_sql", json!({ "params": self.with_primary_database(params), "table": table, "fk_name": fk_name, "column": column, "ref_table": ref_table, "ref_column": ref_column, "on_delete": on_delete, "on_update": on_update, "schema": schema })).await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    /// Optional RPC, only called when the manifest declares
    /// `capabilities.drop_table_sql`. A -32601, a `null`/blank result or any
    /// non-string result keeps the host's generic `DROP TABLE`. `database` is
    /// the browsed database, also present in `params.database`, sent on its
    /// own for convenience.
    async fn get_drop_table_sql(
        &self,
        params: &ConnectionParams,
        table: &str,
        schema: Option<&str>,
    ) -> Result<Option<String>, String> {
        if !self.manifest.capabilities.drop_table_sql {
            return Ok(None);
        }
        let params = self.with_primary_database(params);
        let database = params.database.primary().to_string();
        let res = self
            .process
            .call_detailed(
                "get_drop_table_sql",
                json!({
                    "params": params,
                    "table": table,
                    "schema": schema,
                    "database": (!database.is_empty()).then_some(database),
                }),
            )
            .await;
        match res {
            Ok(Value::String(sql)) => Ok(Some(sql).filter(|s| !s.trim().is_empty())),
            Ok(Value::Null) => Ok(None),
            Ok(other) => {
                log::warn!(
                    "Plugin '{}' returned a non-string get_drop_table_sql result ({}); using the generic DROP TABLE",
                    self.manifest.id,
                    json_kind(&other)
                );
                Ok(None)
            }
            Err(e) if is_method_not_found(&e) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    /// Not yet part of the plugin RPC protocol — a plugin that hasn't added a
    /// `get_table_ddl` handler surfaces this as a clear "method not
    /// implemented" error from `self.process.call`, rather than the
    /// "Unsupported driver" blanket rejection `dump_database` used to give
    /// every plugin-based driver regardless of whether it could actually
    /// help. See tabularis-postgresql-plugin for the tracked follow-up.
    async fn get_table_ddl(
        &self,
        params: &ConnectionParams,
        table: &str,
        schema: Option<&str>,
    ) -> Result<String, String> {
        let params = self.connection_params.as_ref().unwrap_or(params);
        let res = self
            .process
            .call(
                "get_table_ddl",
                json!({ "params": self.with_primary_database(params), "table": table, "schema": schema }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    /// Optional whole-file transfers; missing methods retain the host implementation.
    async fn get_database_sql_capabilities(
        &self,
        params: &ConnectionParams,
    ) -> Result<Option<DatabaseSqlCapabilities>, String> {
        match self
            .process
            .call_detailed(
                "get_database_sql_capabilities",
                json!({"params": self.with_primary_database(params)}),
            )
            .await
        {
            Ok(value) => serde_json::from_value(value).map_err(|error| error.to_string()),
            Err(error) if is_method_not_found(&error) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    async fn export_database_sql(
        &self,
        params: &ConnectionParams,
        file_path: &str,
        options: &DatabaseSqlExportOptions,
    ) -> Result<Option<DatabaseSqlExportResult>, String> {
        match self.process.call_detailed("export_database_sql", json!({"params": self.with_primary_database(params), "file_path": file_path, "options": options})).await {
            Ok(value) => serde_json::from_value(value).map_err(|error| error.to_string()),
            Err(error) if is_method_not_found(&error) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    async fn import_database_sql(
        &self,
        params: &ConnectionParams,
        file_path: &str,
        create_database: bool,
    ) -> Result<Option<DatabaseSqlImportResult>, String> {
        match self.process.call_detailed("import_database_sql", json!({"params": self.with_primary_database(params), "file_path": file_path, "create_database": create_database})).await {
            Ok(value) => serde_json::from_value(value).map_err(|error| error.to_string()),
            Err(error) if is_method_not_found(&error) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    /// Optional RPC method (#709): the table's approximate row count, for
    /// the export dialog. A plugin without it (-32601) shows none.
    async fn get_approximate_row_count(
        &self,
        params: &ConnectionParams,
        table: &str,
        schema: Option<&str>,
    ) -> Result<Option<u64>, String> {
        let params = self.connection_params.as_ref().unwrap_or(params);
        let res = self
            .process
            .call_detailed(
                "get_approximate_row_count",
                json!({ "params": self.with_primary_database(params), "table": table, "schema": schema }),
            )
            .await;
        match res {
            Ok(v) => serde_json::from_value(v).map_err(|e| e.to_string()),
            Err(e) if is_method_not_found(&e) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    /// Optional RPC method (#709): a plugin with non-standard literals
    /// renders its own `INSERT` statements. A plugin without it (-32601)
    /// gets the host renderer, driven by its manifest capabilities.
    async fn render_insert_statements(
        &self,
        table: &str,
        schema: Option<&str>,
        columns: &[String],
        rows: &[Vec<serde_json::Value>],
    ) -> Result<Option<Vec<String>>, String> {
        let res = self
            .call_with_connection_detailed(
                "render_insert_statements",
                json!({ "table": table, "schema": schema, "columns": columns, "rows": rows }),
            )
            .await;
        match res {
            Ok(v) => serde_json::from_value(v)
                .map(Some)
                .map_err(|e| e.to_string()),
            Err(e) if is_method_not_found(&e) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    async fn drop_index(
        &self,
        params: &ConnectionParams,
        table: &str,
        index_name: &str,
        schema: Option<&str>,
    ) -> Result<(), String> {
        self.process.call("drop_index", json!({ "params": self.with_primary_database(params), "table": table, "index_name": index_name, "schema": schema })).await?;
        Ok(())
    }

    async fn drop_foreign_key(
        &self,
        params: &ConnectionParams,
        table: &str,
        fk_name: &str,
        schema: Option<&str>,
    ) -> Result<(), String> {
        self.process
            .call(
                "drop_foreign_key",
                json!({ "params": self.with_primary_database(params), "table": table, "fk_name": fk_name, "schema": schema }),
            )
            .await?;
        Ok(())
    }

    async fn get_triggers(
        &self,
        params: &ConnectionParams,
        schema: Option<&str>,
    ) -> Result<Vec<TriggerInfo>, String> {
        let res = self
            .process
            .call(
                "get_triggers",
                json!({ "params": self.with_primary_database(params), "schema": schema }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    // --- User management (plugins opt in via `capabilities.userManagement`) --

    async fn get_db_privilege_catalog(&self) -> Result<DbPrivilegeCatalog, String> {
        let res = self
            .call_with_connection("get_db_privilege_catalog", json!({}))
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn get_db_users(&self, params: &ConnectionParams) -> Result<Vec<DbUserInfo>, String> {
        let res = self
            .process
            .call(
                "get_db_users",
                json!({ "params": self.with_primary_database(params) }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn list_server_sessions(
        &self,
        params: &ConnectionParams,
    ) -> Result<Vec<ServerSession>, String> {
        let res = self
            .process
            .call(
                "list_server_sessions",
                json!({ "params": self.with_primary_database(params) }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn list_server_session_waits(
        &self,
        params: &ConnectionParams,
    ) -> Result<ServerSessionWaitsResult, String> {
        if !self.manifest.capabilities.server_session_blocking_chains {
            return Ok(ServerSessionWaitsResult::unsupported());
        }
        let res = self
            .process
            .call(
                "list_server_session_waits",
                json!({ "params": self.with_primary_database(params) }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn cancel_server_session(
        &self,
        params: &ConnectionParams,
        session_id: &str,
    ) -> Result<(), String> {
        if !self.manifest.capabilities.server_session_cancel {
            return Err(
                "Query-only cancellation is not supported by this database driver; terminate the session instead."
                    .to_string(),
            );
        }
        self.process
            .call(
                "cancel_server_session",
                json!({
                    "params": self.with_primary_database(params),
                    "session_id": session_id
                }),
            )
            .await?;
        Ok(())
    }

    async fn terminate_server_session(
        &self,
        params: &ConnectionParams,
        session_id: &str,
    ) -> Result<(), String> {
        self.process
            .call(
                "terminate_server_session",
                json!({
                    "params": self.with_primary_database(params),
                    "session_id": session_id
                }),
            )
            .await?;
        Ok(())
    }

    async fn get_db_user_grants(
        &self,
        params: &ConnectionParams,
        user: &str,
        host: &str,
    ) -> Result<Vec<String>, String> {
        let res = self
            .process
            .call(
                "get_db_user_grants",
                json!({ "params": self.with_primary_database(params), "user": user, "host": host }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn create_db_user(
        &self,
        params: &ConnectionParams,
        user: &str,
        host: &str,
        password: &str,
        login: Option<bool>,
    ) -> Result<(), String> {
        let mut payload = json!({
            "params": self.with_primary_database(params),
            "user": user,
            "host": host,
            "password": password,
        });
        if let Some(can_login) = login {
            payload["login"] = json!(can_login);
        }
        self.process.call("create_db_user", payload).await?;
        Ok(())
    }

    async fn drop_db_user(
        &self,
        params: &ConnectionParams,
        user: &str,
        host: &str,
    ) -> Result<(), String> {
        self.process
            .call(
                "drop_db_user",
                json!({ "params": self.with_primary_database(params), "user": user, "host": host }),
            )
            .await?;
        Ok(())
    }

    async fn set_db_user_password(
        &self,
        params: &ConnectionParams,
        user: &str,
        host: &str,
        password: &str,
    ) -> Result<(), String> {
        self.process
            .call(
                "set_db_user_password",
                json!({ "params": self.with_primary_database(params), "user": user, "host": host, "password": password }),
            )
            .await?;
        Ok(())
    }

    async fn get_db_user_privileges(
        &self,
        params: &ConnectionParams,
        user: &str,
        host: &str,
    ) -> Result<Vec<crate::models::DbUserGrantSet>, String> {
        let res = self
            .process
            .call(
                "get_db_user_privileges",
                json!({ "params": self.with_primary_database(params), "user": user, "host": host }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn apply_db_user_privileges(
        &self,
        params: &ConnectionParams,
        user: &str,
        host: &str,
        database: Option<&str>,
        schema: Option<&str>,
        table: Option<&str>,
        privileges: &[String],
        grant: bool,
    ) -> Result<(), String> {
        let mut payload = json!({
            "params": self.with_primary_database(params),
            "user": user,
            "host": host,
            "database": database,
            "table": table,
            "privileges": privileges,
            "grant": grant
        });
        if let Some(schema_name) = schema {
            payload["schema"] = json!(schema_name);
        }
        self.process
            .call("apply_db_user_privileges", payload)
            .await?;
        Ok(())
    }

    async fn get_trigger_definition(
        &self,
        params: &ConnectionParams,
        trigger_name: &str,
        table_name: &str,
        schema: Option<&str>,
    ) -> Result<String, String> {
        let res = self
            .process
            .call(
                "get_trigger_definition",
                json!({
                    "params": self.with_primary_database(params),
                    "trigger_name": trigger_name,
                    "table_name": table_name,
                    "schema": schema
                }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn create_trigger(
        &self,
        params: &ConnectionParams,
        trigger_sql: &str,
        schema: Option<&str>,
    ) -> Result<(), String> {
        self.process
            .call(
                "create_trigger",
                json!({ "params": self.with_primary_database(params), "trigger_sql": trigger_sql, "schema": schema }),
            )
            .await?;
        Ok(())
    }

    async fn drop_trigger(
        &self,
        params: &ConnectionParams,
        trigger_name: &str,
        table_name: &str,
        schema: Option<&str>,
    ) -> Result<(), String> {
        self.process
            .call(
                "drop_trigger",
                json!({
                    "params": self.with_primary_database(params),
                    "trigger_name": trigger_name,
                    "table_name": table_name,
                    "schema": schema
                }),
            )
            .await?;
        Ok(())
    }

    async fn get_schema_snapshot(
        &self,
        params: &ConnectionParams,
        schema: Option<&str>,
    ) -> Result<Vec<TableSchema>, String> {
        let res = self
            .process
            .call_detailed(
                "get_schema_snapshot",
                json!({ "params": self.with_primary_database(params), "schema": schema }),
            )
            .await;
        match res {
            Ok(v) => serde_json::from_value(v).map_err(|e| e.to_string()),
            Err(e) if is_method_not_found(&e) => {
                // The plugin doesn't implement this batch RPC (the
                // PostgreSQL plugin doesn't as of this writing — followed
                // up separately). Unlike get_materialized_views' empty-Vec
                // fallback above, an empty schema here would be actively
                // misleading (it reads as "this schema has no tables", not
                // "this driver has no fast batch endpoint"), so compose the
                // same shape from get_tables/get_columns/get_foreign_keys
                // instead, which the plugin does implement.
                let tables = self.get_tables(params, schema).await?;
                let mut snapshot = Vec::with_capacity(tables.len());
                for table in tables {
                    let columns = self.get_columns(params, &table.name, schema).await?;
                    let foreign_keys = self.get_foreign_keys(params, &table.name, schema).await?;
                    snapshot.push(TableSchema {
                        name: table.name,
                        columns,
                        foreign_keys,
                    });
                }
                Ok(snapshot)
            }
            Err(e) => Err(e.to_string()),
        }
    }

    async fn get_ai_schema_context(
        &self,
        params: &ConnectionParams,
        schema: Option<&str>,
        max_tables: usize,
    ) -> Result<AiSchemaContext, String> {
        match self
            .process
            .call_detailed(
                "get_ai_schema_context",
                json!({
                    "params": self.with_primary_database(params),
                    "schema": schema,
                    "max_tables": max_tables,
                }),
            )
            .await
        {
            Ok(value) => serde_json::from_value(value).map_err(|e| e.to_string()),
            Err(error) if is_method_not_found(&error) => {
                crate::ai_schema_context::load_from_driver(self, params, schema, max_tables).await
            }
            Err(error) => Err(error.to_string()),
        }
    }

    async fn get_all_columns_batch(
        &self,
        params: &ConnectionParams,
        schema: Option<&str>,
    ) -> Result<HashMap<String, Vec<TableColumn>>, String> {
        let res = self
            .process
            .call(
                "get_all_columns_batch",
                json!({ "params": self.with_primary_database(params), "schema": schema }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }

    async fn get_all_foreign_keys_batch(
        &self,
        params: &ConnectionParams,
        schema: Option<&str>,
    ) -> Result<HashMap<String, Vec<ForeignKey>>, String> {
        let res = self
            .process
            .call(
                "get_all_foreign_keys_batch",
                json!({ "params": self.with_primary_database(params), "schema": schema }),
            )
            .await?;
        serde_json::from_value(res).map_err(|e| e.to_string())
    }
}

/// Builds a fake, in-memory `RpcDriver` backed by `handle_request` instead of
/// a real subprocess. `pub(crate)` (rather than private to this module's own
/// `tests`) so other modules' tests — e.g. `mcp::tests` — can register a
/// driver whose behavior they control without spawning a real plugin
/// process.
#[cfg(test)]
pub(crate) fn test_manifest() -> PluginManifest {
    PluginManifest {
        id: "test-plugin".to_string(),
        name: "Test Plugin".to_string(),
        version: "1.0.0".to_string(),
        description: "Test plugin".to_string(),
        default_port: None,
        capabilities: crate::drivers::driver_trait::DriverCapabilities {
            triggers: true,
            ..Default::default()
        },
        is_builtin: false,
        engine: None,
        paradigms: Vec::new(),
        default_username: String::new(),
        color: String::new(),
        icon: String::new(),
        settings: Vec::new(),
        ui_extensions: None,
        explain_parsers: None,
        connection_fields: None,
        type_mappings: HashMap::new(),
        deprecated: None,
    }
}

#[cfg(test)]
#[path = "driver_resilience_tests.rs"]
mod resilience_tests;

/// Builds a fake, in-memory `RpcDriver` backed by `handle_request` instead of
/// a real subprocess, with `connection_metadata` disabled. `pub(crate)` so
/// other modules' tests (e.g. `mcp::tests`) can build one too; enable
/// connection metadata with `.with_connection_metadata(true)`.
#[cfg(test)]
pub(crate) fn test_driver<F>(mut handle_request: F) -> RpcDriver
where
    F: FnMut(JsonRpcRequest) -> Value + Send + 'static,
{
    test_driver_result(move |request| Ok(handle_request(request)))
}

/// A fake driver, as [`test_driver_result`], declaring `manual_commit`.
#[cfg(test)]
pub(crate) fn test_manual_commit_driver<F>(handle_request: F) -> RpcDriver
where
    F: FnMut(JsonRpcRequest) -> Result<Value, String> + Send + 'static,
{
    let mut driver = test_driver_result(handle_request);
    driver.manifest.capabilities.manual_commit = true;
    driver
}

#[cfg(test)]
pub(crate) fn test_driver_result<F>(mut handle_request: F) -> RpcDriver
where
    F: FnMut(JsonRpcRequest) -> Result<Value, String> + Send + 'static,
{
    let (tx, mut rx) = mpsc::channel::<PluginCommand>(8);
    tokio::spawn(async move {
        while let Some(command) = rx.recv().await {
            if let PluginCommand::Call(request, response_tx) = command {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    handle_request(request)
                }))
                .map_err(|_| "request assertion failed".to_string())
                .and_then(|outcome| outcome);
                let _ = response_tx.send(result.map_err(PluginCallError::Transport));
            }
        }
    });

    let (shutdown_tx, _shutdown_rx) = oneshot::channel();
    RpcDriver {
        manifest: test_manifest(),
        process: Arc::new(PluginProcess {
            plugin_id: "test-plugin".to_string(),
            route_selected_database: true,
            sender: tx,
            next_id: AtomicU64::new(1),
            accepting_calls: std::sync::atomic::AtomicBool::new(true),
            shutdown_tx: tokio::sync::Mutex::new(Some(shutdown_tx)),
            manager_task: tokio::sync::Mutex::new(None),
            pid: None,
            initialization_settings: None,
            initialized: OnceCell::new(),
        }),
        data_types: Vec::new(),
        connection_metadata: false,
        metadata_cache: Arc::new(ConnectionMetadataCache::default()),
        connection_params: None,
    }
}

/// Like [`test_driver_result`], with the plugin's own manifest: its id is
/// the driver id connections use, and its capabilities drive the host.
#[cfg(test)]
pub(crate) fn test_driver_with_manifest<F>(manifest: PluginManifest, handle_request: F) -> RpcDriver
where
    F: FnMut(JsonRpcRequest) -> Result<Value, String> + Send + 'static,
{
    RpcDriver {
        manifest,
        ..test_driver_result(handle_request)
    }
}

/// Like [`test_driver_result`], but lets the handler return a raw
/// [`PluginCallError`] instead of always getting wrapped into `Transport` —
/// needed to simulate a real JSON-RPC `Remote` error (with a `code`) for
/// tests that must distinguish it from a transport-level failure, e.g.
/// `is_method_not_found` matching on the code rather than the message text.
#[cfg(test)]
pub(crate) fn test_driver_detailed<F>(mut handle_request: F) -> RpcDriver
where
    F: FnMut(JsonRpcRequest) -> Result<Value, PluginCallError> + Send + 'static,
{
    let (tx, mut rx) = mpsc::channel::<PluginCommand>(8);
    tokio::spawn(async move {
        while let Some(command) = rx.recv().await {
            if let PluginCommand::Call(request, response_tx) = command {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    handle_request(request)
                }))
                .unwrap_or_else(|_| {
                    Err(PluginCallError::Transport(
                        "request assertion failed".to_string(),
                    ))
                });
                let _ = response_tx.send(result);
            }
        }
    });

    let (shutdown_tx, _shutdown_rx) = oneshot::channel();
    RpcDriver {
        manifest: test_manifest(),
        process: Arc::new(PluginProcess {
            plugin_id: "test-plugin".to_string(),
            sender: tx,
            next_id: AtomicU64::new(1),
            route_selected_database: false,
            accepting_calls: std::sync::atomic::AtomicBool::new(true),
            shutdown_tx: tokio::sync::Mutex::new(Some(shutdown_tx)),
            manager_task: tokio::sync::Mutex::new(None),
            pid: None,
            initialization_settings: None,
            initialized: OnceCell::new(),
        }),
        data_types: Vec::new(),
        connection_metadata: false,
        metadata_cache: Arc::new(ConnectionMetadataCache::default()),
        connection_params: None,
    }
}

/// Overrides the manifest id of a driver built by [`test_driver`] /
/// [`test_driver_result`] (both default to `"test-plugin"`), so a test that
/// registers into the shared, process-global [`crate::drivers::registry`]
/// can use an id no other test claims.
#[cfg(test)]
pub(crate) fn with_test_driver_id(mut driver: RpcDriver, id: &str) -> RpcDriver {
    driver.manifest.id = id.to_string();
    driver
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn database_sql_methods_fall_back_only_for_missing_methods_or_null() {
        use super::*;
        for code in [-32601, -32000] {
            let driver = test_driver_detailed(move |_| {
                Err(PluginCallError::Remote(crate::plugins::rpc::JsonRpcError {
                    code,
                    message: "localized failure".into(),
                }))
            });
            let params = test_connection_params();
            assert_eq!(
                driver.get_database_sql_capabilities(&params).await.is_ok(),
                code == -32601
            );
            assert_eq!(
                driver
                    .export_database_sql(
                        &params,
                        "owned.tmp",
                        &DatabaseSqlExportOptions {
                            format: None,
                            structure: true,
                            data: true,
                            tables: None
                        }
                    )
                    .await
                    .is_ok(),
                code == -32601
            );
            assert_eq!(
                driver
                    .import_database_sql(&params, "owned.sql", true)
                    .await
                    .is_ok(),
                code == -32601
            );
        }
        let driver = test_driver_result(|_| Ok(Value::Null));
        assert!(driver
            .get_database_sql_capabilities(&test_connection_params())
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn database_sql_capabilities_ignore_legacy_native_backup_boolean() {
        use super::*;
        let driver = test_driver_result(|_| {
            Ok(json!({
                "format": "sql",
                "native_backup": true,
                "create_database": true,
                "requires_empty_target": true,
                "target_label": "Path"
            }))
        });
        let capabilities = driver
            .get_database_sql_capabilities(&test_connection_params())
            .await
            .unwrap()
            .unwrap();
        assert!(capabilities.native_backup.is_none());
        assert_eq!(capabilities.format, "sql");
    }

    #[tokio::test]
    async fn syncing_settings_keeps_the_process_available() {
        use super::*;
        use crate::drivers::driver_trait::DatabaseDriver;
        let driver = test_driver(|request| {
            if request.method == "initialize" {
                assert_eq!(request.params["settings"]["access_token"], "new-token");
            }
            serde_json::Value::Null
        });
        driver
            .sync_plugin_settings(HashMap::from([(
                "access_token".to_string(),
                serde_json::json!("new-token"),
            )]))
            .await
            .unwrap();
        driver
            .process
            .call("ping", serde_json::json!({}))
            .await
            .unwrap();
    }
    use super::*;
    use crate::models::DatabaseSelection;
    use crate::plugins::rpc::JsonRpcError;
    #[test]
    fn dropped_response_reports_shutdown_on_abort_path() {
        let shutdown_error = dropped_plugin_response_error(true).to_string();
        assert!(shutdown_error.contains("Plugin shutdown grace period elapsed"));
        assert_eq!(
            dropped_plugin_response_error(false).to_string(),
            "Plugin process did not respond"
        );
    }

    #[test]
    fn selected_plugin_database_routing_only_changes_multi_database_requests() {
        let mut multi = json!({
            "params": { "driver": "redis-rust", "database": ["0", "3"] },
            "schema": "3",
            "query": "GET example"
        });
        route_selected_plugin_database(&mut multi);
        assert_eq!(multi["params"]["database"], "3");
        assert_eq!(multi["schema"], "3");

        for input in [
            json!({ "params": { "database": ["0", "3"] }, "schema": null }),
            json!({ "params": { "database": ["0", "3"] }, "schema": "other" }),
            json!({ "params": { "database": "0" }, "schema": "3" }),
            json!({ "params": { "database": ["3"] }, "schema": "3" }),
            json!({ "params": { "database": ["0", "3"] }, "schema": "public" }),
        ] {
            let mut routed = input.clone();
            route_selected_plugin_database(&mut routed);
            assert_eq!(routed, input);
        }
    }

    #[tokio::test]
    async fn rpc_schema_aware_plugin_preserves_multi_database_parameters() {
        let mut driver = test_driver(|req| {
            assert_eq!(req.params["schema"], "sales");
            // with_primary_database flattens Multiple to the primary (first)
            // for schema-based plugins; route_selected_database is false so
            // route_selected_plugin_database does not run.
            assert_eq!(req.params["params"]["database"], "sales");
            json!([])
        });
        // SQL Server-style drivers declare schemas; a schema can share a
        // database name without changing the connection's database selection.
        Arc::get_mut(&mut driver.process)
            .unwrap()
            .route_selected_database = false;
        let mut params = test_connection_params();
        params.database =
            DatabaseSelection::Multiple(vec!["sales".to_string(), "analytics".to_string()]);
        assert!(driver
            .get_tables(&params, Some("sales"))
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn rpc_schema_aware_query_keeps_database_list_on_name_collision() {
        let mut driver = test_driver(|req| {
            assert_eq!(req.method, "execute_query");
            assert_eq!(req.params["schema"], "sales");
            // with_primary_database flattens Multiple to the primary (first)
            // for schema-based plugins; route_selected_database is false so
            // route_selected_plugin_database does not run.
            assert_eq!(
                req.params["params"]["database"], "sales",
                "a SQL schema with the same name as a database must not select it"
            );
            json!({
                "columns": ["id"],
                "rows": [[1]],
                "affected_rows": 0,
                "pagination": null
            })
        });
        Arc::get_mut(&mut driver.process)
            .unwrap()
            .route_selected_database = false;
        let mut params = test_connection_params();
        params.database = DatabaseSelection::Multiple(vec!["sales".into(), "analytics".into()]);
        let (result, _) = driver
            .execute_query_in_session(
                &params,
                "SELECT id FROM sales.orders",
                None,
                1,
                Some("sales"),
                None,
            )
            .await
            .expect("schema-aware SQL query");
        assert_eq!(result.rows, vec![vec![json!(1)]]);
    }

    #[tokio::test]
    async fn rpc_selected_database_reaches_metadata_query_and_batch_sessions() {
        let driver = test_driver(|req| {
            assert_eq!(
                req.params["schema"], "3",
                "selection must still be available"
            );
            assert_eq!(
                req.params["params"]["database"], "3",
                "selected DB must be scalar"
            );
            match req.method.as_str() {
                "get_tables" => json!([]),
                "execute_query" => json!({
                    "columns": ["key"], "rows": [["db3-key"]],
                    "affected_rows": 0, "pagination": null
                }),
                "execute_query_batch" => json!([]),
                unexpected => panic!("unexpected RPC: {unexpected}"),
            }
        });
        let mut params = test_connection_params();
        params.database = DatabaseSelection::Multiple(vec!["0".to_string(), "3".to_string()]);

        assert!(driver
            .get_tables(&params, Some("3"))
            .await
            .unwrap()
            .is_empty());
        let (query_result, _in_tx) = driver
            .execute_query_in_session(
                &params,
                "GET db3-key",
                None,
                1,
                Some("3"),
                Some(QuerySession::auto_commit("db3-session")),
            )
            .await
            .unwrap();
        assert_eq!(query_result.rows.len(), 1);
        let (results, _in_tx) = driver
            .execute_batch_in_session(
                &params,
                &["GET db3-key".to_string()],
                None,
                1,
                Some("3"),
                Some(QuerySession::auto_commit("db3-session")),
                None,
            )
            .await
            .unwrap();
        assert!(results.is_empty());
    }

    // Simulate the redis-rust selection behavior: DB 0 has no keys, DB 3
    // contains a key. Querying through a multi-DB connection must select the
    // requested database, not the first database in the connection list.
    #[tokio::test]
    async fn rpc_selected_database_query_uses_db3_instead_of_db0() {
        let driver = test_driver(|request| {
            assert_eq!(request.method, "execute_query");
            let selected = request.params["params"]["database"]
                .as_str()
                .expect("plugin must receive a scalar database");
            let rows = if selected == "3" {
                json!([["db3-only-key"]])
            } else {
                json!([])
            };
            json!({
                "columns": ["key"],
                "rows": rows,
                "affected_rows": 0,
                "pagination": null
            })
        });
        let mut params = test_connection_params();
        params.database = DatabaseSelection::Multiple(vec!["0".into(), "3".into()]);

        let (db0, _) = driver
            .execute_query_in_session(&params, "KEYS *", None, 1, Some("0"), None)
            .await
            .expect("DB 0 query");
        let (db3, _) = driver
            .execute_query_in_session(&params, "KEYS *", None, 1, Some("3"), None)
            .await
            .expect("DB 3 query");
        assert!(db0.rows.is_empty(), "DB 0 must be empty");
        assert_eq!(db3.rows, vec![vec![json!("db3-only-key")]]);
    }

    #[tokio::test]
    async fn rpc_non_session_batch_uses_selected_database() {
        let driver = test_driver(|request| {
            assert_eq!(request.method, "execute_query_batch");
            assert_eq!(request.params["params"]["database"], "3");
            assert_eq!(request.params["schema"], "3");
            json!([])
        });
        let mut params = test_connection_params();
        params.database = DatabaseSelection::Multiple(vec!["0".into(), "3".into()]);

        let results = driver
            .execute_batch(
                &params,
                &["GET db3-only-key".to_string()],
                None,
                1,
                Some("3"),
                None,
            )
            .await
            .expect("batch request");
        assert!(results.is_empty());
    }

    #[tokio::test]
    async fn rpc_single_database_plugin_request_is_not_rewritten() {
        let driver = test_driver(|req| {
            assert_eq!(req.method, "get_tables");
            assert_eq!(req.params["params"]["database"], "0");
            assert_eq!(req.params["schema"], "3");
            json!([])
        });
        let mut params = test_connection_params();
        params.database = DatabaseSelection::Single("0".to_string());
        assert!(driver
            .get_tables(&params, Some("3"))
            .await
            .unwrap()
            .is_empty());
    }

    fn test_connection_params() -> ConnectionParams {
        ConnectionParams {
            driver: "test-plugin".to_string(),
            read_only: false,
            transaction_mode: None,
            mcp_approval_mode: None,
            mcp_skip_read_only_transaction: None,
            host: Some("localhost".to_string()),
            port: Some(1234),
            username: Some("user".to_string()),
            password: Some("secret".to_string()),
            has_inline_password: false,
            connection_uri: None,
            connection_uri_in_keychain: None,
            database: DatabaseSelection::Single("db".to_string()),
            default_database: None,
            ssl_mode: None,
            ssl_ca: None,
            ssl_cert: None,
            ssl_key: None,
            enable_cleartext_plugin: None,
            pipes_as_concat: None,
            ssh_enabled: None,
            ssh_connection_id: None,
            ssh_host: None,
            ssh_port: None,
            ssh_user: None,
            ssh_password: None,
            ssh_key_file: None,
            ssh_key_passphrase: None,
            ssh_allow_passphrase_prompt: None,
            ssh_jump_chain: Vec::new(),
            docker_container: None,
            docker_compose_project: None,
            docker_compose_service: None,
            docker_network: None,
            docker_relay: None,
            k8s_ssh_mode: None,
            unix_socket_path: None,
            save_in_keychain: None,
            credential_profile_id: None,
            k8s_enabled: None,
            k8s_connection_id: None,
            k8s_context: None,
            k8s_namespace: None,
            k8s_resource_type: None,
            k8s_resource_name: None,
            k8s_port: None,
            k8s_kubectl_path: None,
            k8s_kubeconfig_path: None,
            ssm_enabled: None,
            ssm_target: None,
            ssm_profile: None,
            ssm_region: None,
            startup_script: None,
            pooler_mode: None,
            connect_timeout_secs: None,
            query_timeout_secs: None,
            use_iam_auth: None,
            iam_auto_generate_token: None,
            iam_aws_profile: None,
            iam_aws_region: None,
            iam_prompt_mfa: None,
            extra: HashMap::new(),
            connection_id: Some("conn-1".to_string()),
            proxy: None,
            socks5_proxy_host: None,
            socks5_proxy_port: None,
            socks5_proxy_username: None,
            socks5_proxy_password: None,
        }
    }

    #[tokio::test]
    async fn rpc_driver_returns_structurally_detected_raw_explain_output() {
        let request_query = "SELECT * FROM users";

        for (plugin_original_query, expected_original_query) in [
            (None, request_query),
            (Some(Value::Null), request_query),
            (Some(json!("SELECT id FROM users")), "SELECT id FROM users"),
        ] {
            let driver = test_driver(move |request| {
                assert_eq!(request.method, "explain_query");
                assert_eq!(request.params["query"], request_query);
                assert_eq!(request.params["analyze"], true);
                assert_eq!(request.params["schema"], "public");

                let mut result = json!({
                    "engine": "third-party-db",
                    "format": "third-party-plan-text",
                    "payload": "raw plan payload",
                    "ignored": "additional fields are allowed"
                });
                if let Some(original_query) = plugin_original_query.clone() {
                    result["original_query"] = original_query;
                }
                result
            });

            let output = driver
                .explain_query(
                    &test_connection_params(),
                    request_query,
                    true,
                    Some("public"),
                )
                .await
                .expect("raw explain output");

            let ExplainQueryOutput::Raw { raw } = output else {
                panic!("complete raw output must use the raw variant");
            };
            assert_eq!(raw.engine, "third-party-db");
            assert_eq!(raw.format, "third-party-plan-text");
            assert_eq!(raw.payload, "raw plan payload");
            assert_eq!(raw.original_query, expected_original_query);
        }
    }

    #[tokio::test]
    async fn rpc_driver_rejects_invalid_raw_explain_original_query() {
        let driver = test_driver(|_| {
            json!({
                "engine": "third-party-db",
                "format": "third-party-plan-text",
                "payload": "raw plan payload",
                "original_query": 42
            })
        });

        let error = driver
            .explain_query(
                &test_connection_params(),
                "SELECT * FROM users",
                false,
                None,
            )
            .await
            .expect_err("invalid original_query must fail");

        assert_eq!(
            error,
            "Plugin raw EXPLAIN field 'original_query' must be a string or null"
        );
    }

    #[tokio::test]
    async fn rpc_driver_preserves_realistic_parsed_explain_plan() {
        let parsed_plan = json!({
            "engine": "third-party-db",
            "root": {
                "id": "node-0",
                "node_type": "Index Scan",
                "relation": "users",
                "startup_cost": 0.15,
                "total_cost": 8.17,
                "plan_rows": 1,
                "actual_rows": null,
                "actual_time_ms": null,
                "actual_loops": null,
                "buffers_hit": null,
                "buffers_read": null,
                "filter": "email = 'alice@example.com'",
                "index_condition": null,
                "join_type": null,
                "hash_condition": null,
                "extra": {},
                "children": []
            },
            "planning_time_ms": 0.12,
            "execution_time_ms": null,
            "original_query": "SELECT * FROM users WHERE email = 'alice@example.com'",
            "driver": "third-party-db",
            "has_analyze_data": false,
            "raw_output": null
        });
        let expected_plan = parsed_plan.clone();
        let driver = test_driver(move |_| parsed_plan.clone());

        let output = driver
            .explain_query(
                &test_connection_params(),
                "SELECT * FROM users WHERE email = 'alice@example.com'",
                false,
                None,
            )
            .await
            .expect("parsed explain plan");

        let ExplainQueryOutput::Plan { plan } = output else {
            panic!("historical parsed plans must keep using the plan variant");
        };
        assert_eq!(plan, expected_plan);
    }

    #[tokio::test]
    async fn rpc_driver_falls_back_to_plan_for_malformed_raw_explain_objects() {
        let malformed_results = [
            json!({
                "engine": "third-party-db",
                "format": "third-party-plan-text"
            }),
            json!({
                "engine": "third-party-db",
                "format": 42,
                "payload": "raw plan payload"
            }),
            json!({
                "format": "third-party-plan-text",
                "payload": "raw plan payload"
            }),
        ];

        for malformed in malformed_results {
            let expected_plan = malformed.clone();
            let driver = test_driver(move |_| malformed.clone());

            let output = driver
                .explain_query(
                    &test_connection_params(),
                    "SELECT * FROM users",
                    false,
                    None,
                )
                .await
                .expect("malformed raw object must remain a plan");

            let ExplainQueryOutput::Plan { plan } = output else {
                panic!("incomplete raw output must use the plan variant");
            };
            assert_eq!(plan, expected_plan);
        }
    }

    #[tokio::test]
    async fn rpc_driver_uses_custom_ai_schema_context_when_available() {
        let driver = test_driver(|request| {
            assert_eq!(request.method, "get_ai_schema_context");
            assert_eq!(request.params["schema"], "public");
            assert_eq!(request.params["max_tables"], 20);
            json!({
                "tables": [{
                    "name": "users",
                    "columns": [],
                    "foreign_keys": []
                }],
                "total_table_count": 1
            })
        });

        let context = driver
            .get_ai_schema_context(&test_connection_params(), Some("public"), 20)
            .await
            .expect("get_ai_schema_context");

        assert_eq!(context.tables.len(), 1);
        assert_eq!(context.tables[0].name, "users");
        assert_eq!(context.total_table_count, 1);
    }

    #[tokio::test]
    async fn rpc_driver_forwards_params_to_get_create_foreign_key_sql() {
        let uri = "libsql://db.example.invalid?authToken=tok";
        let expected = uri.to_string();
        let driver = test_driver(move |request| {
            assert_eq!(request.method, "get_create_foreign_key_sql");
            assert_eq!(request.params["params"]["connection_uri"], expected);
            assert_eq!(request.params["table"], "orders");
            json!(["ALTER TABLE ..."])
        });
        let mut params = test_connection_params();
        params.connection_uri = Some(uri.to_string());

        let sql = driver
            .get_create_foreign_key_sql(
                &params,
                "orders",
                "fk_user",
                "user_id",
                "users",
                "id",
                Some("CASCADE"),
                Some("CASCADE"),
                None,
            )
            .await
            .expect("fk sql");
        assert_eq!(sql, vec!["ALTER TABLE ...".to_string()]);
    }

    #[tokio::test]
    async fn rpc_driver_builds_ai_schema_context_from_standard_metadata_as_fallback() {
        let driver = test_driver_result(|request| match request.method.as_str() {
            "get_ai_schema_context" => Err("Method not found (-32601)".to_string()),
            "get_tables" => Ok(json!([{ "name": "users" }])),
            "get_columns" => Ok(json!([{
                "name": "id",
                "data_type": "bigint",
                "is_pk": true,
                "is_nullable": false,
                "is_auto_increment": true
            }])),
            "get_foreign_keys" => Ok(json!([])),
            method => Err(format!("Unexpected method: {method}")),
        });

        let context = driver
            .get_ai_schema_context(&test_connection_params(), Some("public"), 20)
            .await
            .expect("fallback schema context");

        assert_eq!(context.tables.len(), 1);
        assert_eq!(context.tables[0].name, "users");
        assert_eq!(context.tables[0].columns[0].name, "id");
        assert_eq!(context.total_table_count, 1);
    }

    #[tokio::test]
    async fn rpc_driver_forwards_the_connection_uri_to_test_connection() {
        let uri = "mongodb+srv://cluster.example.invalid/app?retryWrites=true&w=majority";
        let expected = uri.to_string();
        let driver = test_driver(move |request| {
            assert_eq!(request.method, "test_connection");
            assert_eq!(request.params["params"]["connection_uri"], expected);
            Value::Null
        });
        let mut params = test_connection_params();
        params.connection_uri = Some(uri.to_string());

        driver
            .test_connection(&params)
            .await
            .expect("test connection");
    }

    #[tokio::test]
    async fn rpc_driver_forwards_the_connection_uri_to_subsequent_operations() {
        let uri = "mongodb+srv://cluster.example.invalid/app?retryWrites=true&w=majority";
        let expected = uri.to_string();
        let driver = test_driver(move |request| {
            assert_eq!(request.method, "get_databases");
            assert_eq!(request.params["params"]["connection_uri"], expected);
            json!(["app"])
        });
        let mut params = test_connection_params();
        params.connection_uri = Some(uri.to_string());

        let databases = driver.get_databases(&params).await.expect("get databases");

        assert_eq!(databases, vec!["app"]);
    }

    #[tokio::test]
    async fn rpc_driver_omits_the_connection_uri_when_unset() {
        let driver = test_driver(|request| {
            assert_eq!(request.method, "get_databases");
            assert!(request.params["params"].get("connection_uri").is_none());
            json!(["db"])
        });

        driver
            .get_databases(&test_connection_params())
            .await
            .expect("get databases");
    }

    /// A plugin without `execute_query_batch` keeps a transaction only on the
    /// session that opened it. Every statement of `execute_in_transaction` has
    /// to run there, not through the per-statement fallback without a session.
    #[tokio::test]
    async fn execute_in_transaction_runs_on_the_session_without_execute_query_batch() {
        let calls = Arc::new(std::sync::Mutex::new(Vec::<(String, Value)>::new()));
        let seen = Arc::clone(&calls);
        let driver = test_driver_result(move |request| {
            match request.method.as_str() {
                "execute_query_batch" => return Err("Method not found (-32601)".to_string()),
                "release_session" => return Ok(Value::Null),
                _ => assert_eq!(request.method, "execute_query"),
            }
            let query = request.params["query"].as_str().unwrap().to_string();
            let session = request.params["session_id"].clone();
            seen.lock().unwrap().push((query.clone(), session.clone()));
            let result = json!({"columns": [], "rows": [], "affected_rows": 1, "pagination": null});
            if session.is_null() {
                return Ok(result);
            }
            let in_transaction = query != "COMMIT" && query != "ROLLBACK";
            Ok(json!({"result": result, "in_transaction": in_transaction}))
        });

        let queries = vec![
            "INSERT INTO t VALUES (1)".to_string(),
            "UPDATE t SET id = 2".to_string(),
        ];
        let results = driver
            .execute_in_transaction(&test_connection_params(), &queries, None)
            .await
            .expect("the transaction commits");
        assert_eq!(results.len(), 2);

        let calls = calls.lock().unwrap().clone();
        let statements: Vec<&str> = calls.iter().map(|(query, _)| query.as_str()).collect();
        assert_eq!(
            statements,
            [
                "BEGIN",
                "INSERT INTO t VALUES (1)",
                "UPDATE t SET id = 2",
                "COMMIT"
            ]
        );
        let session = &calls[0].1;
        assert!(session.is_string());
        for (query, used) in &calls {
            assert_eq!(
                used, session,
                "{query} ran outside the transaction's session"
            );
        }
    }

    /// A statement that leaves the transaction (the plugin reports none open
    /// any more) stops the run before the next statement and is an error.
    #[tokio::test]
    async fn execute_in_transaction_stops_when_the_session_leaves_the_transaction() {
        let calls = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let seen = Arc::clone(&calls);
        let driver = test_driver_result(move |request| {
            match request.method.as_str() {
                "execute_query_batch" => return Err("Method not found (-32601)".to_string()),
                "release_session" => return Ok(Value::Null),
                _ => assert_eq!(request.method, "execute_query"),
            }
            let query = request.params["query"].as_str().unwrap().to_string();
            seen.lock().unwrap().push(query.clone());
            Ok(json!({
                "result": {"columns": [], "rows": [], "affected_rows": 1, "pagination": null},
                "in_transaction": query == "BEGIN"
            }))
        });

        let queries = vec![
            "INSERT INTO t VALUES (1)".to_string(),
            "INSERT INTO t VALUES (2)".to_string(),
        ];
        let error = driver
            .execute_in_transaction(&test_connection_params(), &queries, None)
            .await
            .expect_err("a statement outside the transaction is refused");
        assert!(error.contains("transaction"), "{error}");
        assert_eq!(
            *calls.lock().unwrap(),
            ["BEGIN", "INSERT INTO t VALUES (1)", "ROLLBACK"]
        );
    }

    /// A cancelled import drops the future in the middle of the transaction.
    /// The session still has to be rolled back and released.
    #[tokio::test]
    async fn execute_in_transaction_rolls_back_and_releases_the_session_when_dropped() {
        let (seen_tx, mut seen_rx) = mpsc::unbounded_channel::<(String, Value)>();
        let (tx, mut rx) = mpsc::channel::<PluginCommand>(8);
        tokio::spawn(async move {
            let mut unanswered = Vec::new();
            while let Some(command) = rx.recv().await {
                let PluginCommand::Call(request, response_tx) = command else {
                    continue;
                };
                let call = match request.method.as_str() {
                    "execute_query" => request.params["query"].as_str().unwrap().to_string(),
                    method => method.to_string(),
                };
                let _ = seen_tx.send((call.clone(), request.params["session_id"].clone()));
                if call.starts_with("INSERT") {
                    unanswered.push(response_tx);
                    continue;
                }
                let _ = response_tx.send(Ok(json!({
                    "result": {"columns": [], "rows": [], "affected_rows": 0, "pagination": null},
                    "in_transaction": call == "BEGIN"
                })));
            }
        });
        let mut driver = test_driver(|_| Value::Null);
        Arc::get_mut(&mut driver.process).unwrap().sender = tx;
        let _process = Arc::clone(&driver.process);

        let import = tokio::spawn(async move {
            let queries = vec!["INSERT INTO t VALUES (1)".to_string()];
            driver
                .execute_in_transaction(&test_connection_params(), &queries, None)
                .await
        });
        let (begin, session) = seen_rx.recv().await.unwrap();
        assert_eq!(begin, "BEGIN");
        assert!(session.is_string());
        assert_eq!(seen_rx.recv().await.unwrap().0, "INSERT INTO t VALUES (1)");

        import.abort();
        assert!(import.await.unwrap_err().is_cancelled());

        for expected in ["ROLLBACK", "release_session"] {
            let call = tokio::time::timeout(Duration::from_secs(5), seen_rx.recv())
                .await
                .unwrap_or_else(|_| panic!("{expected} was not sent after the cancel"))
                .unwrap();
            assert_eq!(call, (expected.to_string(), session.clone()));
        }
    }

    #[tokio::test]
    async fn rpc_driver_forwards_execute_query_batch() {
        let driver = test_driver(|request| {
            assert_eq!(request.method, "execute_query_batch");
            assert_eq!(request.params["params"]["driver"], "test-plugin");
            assert_eq!(
                request.params["queries"],
                json!(["CREATE TEMP TABLE t(id INT)", "SELECT * FROM t"])
            );
            assert_eq!(request.params["limit"], 50);
            assert_eq!(request.params["page"], 2);
            assert_eq!(request.params["schema"], "public");
            json!([
                {
                    "result": {
                        "columns": [],
                        "rows": [],
                        "affected_rows": 0,
                        "pagination": null
                    },
                    "error": null,
                    "execution_time_ms": 1.5
                },
                {
                    "result": null,
                    "error": "boom",
                    "execution_time_ms": 2.5
                }
            ])
        });

        let queries = vec![
            "CREATE TEMP TABLE t(id INT)".to_string(),
            "SELECT * FROM t".to_string(),
        ];
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let progress_seen = Arc::clone(&seen);
        let progress: Arc<BatchProgressFn> = Arc::new(move |idx, result| {
            progress_seen
                .lock()
                .expect("progress lock")
                .push((idx, result.result.is_some()));
        });

        let results = driver
            .execute_batch(
                &test_connection_params(),
                &queries,
                Some(50),
                2,
                Some("public"),
                Some(progress.as_ref()),
            )
            .await
            .expect("execute_query_batch");

        assert_eq!(results.len(), 2);
        assert!(results[0].result.is_some());
        assert_eq!(results[1].error.as_deref(), Some("boom"));
        assert_eq!(
            *seen.lock().expect("progress lock"),
            vec![(0, true), (1, false)]
        );
    }

    #[test]
    fn parse_query_response_accepts_a_bare_query_result() {
        // The shape a plugin built before session pinning answers with.
        let value = serde_json::json!({
            "columns": ["id"],
            "rows": [[1]],
            "affected_rows": 0,
            "pagination": null
        });
        let (result, in_transaction) =
            parse_query_response(value).expect("bare QueryResult is a valid response");
        assert_eq!(result.columns, vec!["id".to_string()]);
        assert!(!in_transaction);
    }

    #[test]
    fn parse_query_response_reads_the_session_aware_wrapper() {
        let value = serde_json::json!({
            "result": {
                "columns": ["id"],
                "rows": [[1]],
                "affected_rows": 0,
                "pagination": null
            },
            "in_transaction": true
        });
        let (result, in_transaction) =
            parse_query_response(value).expect("wrapper form is a valid response");
        assert_eq!(result.columns, vec!["id".to_string()]);
        assert!(in_transaction);
    }

    #[test]
    fn parse_session_error_reads_a_failed_statement_and_its_state() {
        let failed =
            serde_json::json!({ "error": "deferred FK violated", "in_transaction": false });
        assert_eq!(
            parse_session_error(&failed),
            Some(("deferred FK violated".to_string(), false))
        );
        // A result wrapper, or a bare result, is not an error.
        let ok = serde_json::json!({ "result": { "columns": [] }, "in_transaction": true });
        assert_eq!(parse_session_error(&ok), None);
        let bare = serde_json::json!({ "columns": ["error"], "rows": [] });
        assert_eq!(parse_session_error(&bare), None);
    }

    #[test]
    fn parse_query_response_reads_a_null_flag_as_false() {
        let value = serde_json::json!({
            "result": {
                "columns": ["id"],
                "rows": [[1]],
                "affected_rows": 0,
                "pagination": null
            },
            "in_transaction": null
        });
        let (result, in_transaction) =
            parse_query_response(value).expect("a null flag still marks the wrapper");
        assert_eq!(result.columns, vec!["id".to_string()]);
        assert!(!in_transaction);
    }

    #[test]
    fn parse_query_response_treats_a_result_column_as_a_bare_result() {
        // A query selecting a column literally named "result" must not be
        // mistaken for the wrapper, which is why the wrapper is recognised
        // by `in_transaction` being present too.
        let value = serde_json::json!({
            "columns": ["result"],
            "rows": [["ok"]],
            "affected_rows": 0,
            "pagination": null,
            "result": "not a wrapper"
        });
        let (result, in_transaction) =
            parse_query_response(value).expect("a result column is not a wrapper");
        assert_eq!(result.columns, vec!["result".to_string()]);
        assert!(!in_transaction);
    }

    #[test]
    fn parse_batch_response_accepts_a_bare_array() {
        // The shape a plugin built before session pinning answers with.
        let value = serde_json::json!([
            { "result": null, "error": "boom", "execution_time_ms": 1.5 }
        ]);
        let (results, in_transaction) =
            parse_batch_response(value).expect("bare array is a valid response");
        assert_eq!(results.len(), 1);
        assert!(!in_transaction);
    }

    #[test]
    fn parse_batch_response_reads_the_session_aware_object() {
        let value = serde_json::json!({
            "results": [{ "result": null, "error": "boom", "execution_time_ms": 1.5 }],
            "in_transaction": true
        });
        let (results, in_transaction) =
            parse_batch_response(value).expect("object form is a valid response");
        assert_eq!(results.len(), 1);
        assert!(in_transaction);
    }

    #[test]
    fn parse_batch_response_defaults_in_transaction_to_false() {
        let value = serde_json::json!({ "results": [] });
        let (results, in_transaction) =
            parse_batch_response(value).expect("object without the flag is valid");
        assert!(results.is_empty());
        assert!(!in_transaction);
    }

    #[tokio::test]
    async fn rpc_driver_execute_batch_falls_back_when_method_missing() {
        let call_count = Arc::new(AtomicU64::new(0));
        let call_count_for_driver = Arc::clone(&call_count);
        let driver = test_driver_result(move |request| {
            let idx = call_count_for_driver.fetch_add(1, Ordering::SeqCst);
            match idx {
                0 => {
                    assert_eq!(request.method, "execute_query_batch");
                    Err("method not found: -32601".to_string())
                }
                1 => {
                    assert_eq!(request.method, "execute_query");
                    assert_eq!(request.params["query"], "SELECT 1");
                    Ok(json!({
                        "columns": ["one"],
                        "rows": [[1]],
                        "affected_rows": 0,
                        "pagination": null
                    }))
                }
                2 => {
                    assert_eq!(request.method, "execute_query");
                    assert_eq!(request.params["query"], "BROKEN");
                    Err("statement failed".to_string())
                }
                _ => panic!("unexpected request {}", idx),
            }
        });

        let queries = vec!["SELECT 1".to_string(), "BROKEN".to_string()];
        let results = driver
            .execute_batch(&test_connection_params(), &queries, None, 1, None, None)
            .await
            .expect("fallback execute_batch");

        assert_eq!(call_count.load(Ordering::SeqCst), 3);
        assert!(results[0].result.is_some());
        assert_eq!(results[1].error.as_deref(), Some("statement failed"));
    }

    #[tokio::test]
    async fn rpc_driver_forwards_get_triggers() {
        let driver = test_driver(|request| {
            assert_eq!(request.method, "get_triggers");
            assert_eq!(request.params["schema"], "public");
            assert_eq!(request.params["params"]["driver"], "test-plugin");
            json!([
                {
                    "name": "users_audit_trg",
                    "table_name": "users",
                    "event": "INSERT OR UPDATE",
                    "timing": "AFTER",
                    "definition": "CREATE TRIGGER users_audit_trg ..."
                }
            ])
        });

        let triggers = driver
            .get_triggers(&test_connection_params(), Some("public"))
            .await
            .expect("get_triggers");

        assert_eq!(triggers.len(), 1);
        assert_eq!(triggers[0].name, "users_audit_trg");
        assert_eq!(triggers[0].table_name, "users");
        assert_eq!(triggers[0].event, "INSERT OR UPDATE");
        assert_eq!(triggers[0].timing, "AFTER");
        assert_eq!(
            triggers[0].definition.as_deref(),
            Some("CREATE TRIGGER users_audit_trg ...")
        );
    }

    #[tokio::test]
    async fn rpc_driver_forwards_get_trigger_definition() {
        let driver = test_driver(|request| {
            assert_eq!(request.method, "get_trigger_definition");
            assert_eq!(request.params["trigger_name"], "users_audit_trg");
            assert_eq!(request.params["table_name"], "users");
            assert_eq!(request.params["schema"], "public");
            assert_eq!(request.params["params"]["driver"], "test-plugin");
            json!("CREATE TRIGGER users_audit_trg ...")
        });

        let definition = driver
            .get_trigger_definition(
                &test_connection_params(),
                "users_audit_trg",
                "users",
                Some("public"),
            )
            .await
            .expect("get_trigger_definition");

        assert_eq!(definition, "CREATE TRIGGER users_audit_trg ...");
    }

    #[tokio::test]
    async fn rpc_driver_forwards_create_trigger() {
        let driver = test_driver(|request| {
            assert_eq!(request.method, "create_trigger");
            assert_eq!(
                request.params["trigger_sql"],
                "CREATE TRIGGER users_audit_trg ..."
            );
            assert_eq!(request.params["schema"], "public");
            assert_eq!(request.params["params"]["driver"], "test-plugin");
            Value::Null
        });

        driver
            .create_trigger(
                &test_connection_params(),
                "CREATE TRIGGER users_audit_trg ...",
                Some("public"),
            )
            .await
            .expect("create_trigger");
    }

    #[tokio::test]
    async fn rpc_driver_forwards_drop_trigger() {
        let driver = test_driver(|request| {
            assert_eq!(request.method, "drop_trigger");
            assert_eq!(request.params["trigger_name"], "users_audit_trg");
            assert_eq!(request.params["table_name"], "users");
            assert_eq!(request.params["schema"], "public");
            assert_eq!(request.params["params"]["driver"], "test-plugin");
            Value::Null
        });

        driver
            .drop_trigger(
                &test_connection_params(),
                "users_audit_trg",
                "users",
                Some("public"),
            )
            .await
            .expect("drop_trigger");
    }

    #[tokio::test]
    async fn rpc_driver_forwards_save_blob_to_file() {
        let driver = test_driver(|request| {
            assert_eq!(request.method, "save_blob_to_file");
            assert_eq!(request.params["table"], "documents");
            assert_eq!(request.params["col_name"], "content");
            assert_eq!(request.params["pk_map"]["id"], 42);
            assert_eq!(request.params["schema"], "public");
            assert_eq!(request.params["file_path"], "/tmp/out.pdf");
            assert_eq!(request.params["params"]["driver"], "test-plugin");
            Value::Null
        });

        let mut pk_map = HashMap::new();
        pk_map.insert("id".to_string(), json!(42));

        driver
            .save_blob_to_file(
                &test_connection_params(),
                "documents",
                "content",
                &pk_map,
                Some("public"),
                "/tmp/out.pdf",
            )
            .await
            .expect("save_blob_to_file");
    }

    #[tokio::test]
    async fn rpc_driver_save_blob_falls_back_when_method_missing() {
        let driver = test_driver_result(|request| {
            assert_eq!(request.method, "save_blob_to_file");
            Err("Method not found (-32601)".to_string())
        });

        let pk_map = HashMap::new();
        let result = driver
            .save_blob_to_file(&test_connection_params(), "t", "c", &pk_map, None, "/tmp/x")
            .await;

        assert!(result.is_err());
        assert!(result
            .unwrap_err()
            .contains("BLOB file export not supported"));
    }

    #[tokio::test]
    async fn rpc_driver_forwards_fetch_blob_as_data_url() {
        let driver = test_driver(|request| {
            assert_eq!(request.method, "fetch_blob_as_data_url");
            assert_eq!(request.params["table"], "images");
            assert_eq!(request.params["col_name"], "data");
            assert_eq!(request.params["pk_map"]["id"], 7);
            assert_eq!(request.params["schema"], "public");
            assert_eq!(request.params["params"]["driver"], "test-plugin");
            // The documented BLOB wire format (see drivers/common/blob.rs)
            json!("BLOB:12:image/png:iVBORw0KGgo=")
        });

        let mut pk_map = HashMap::new();
        pk_map.insert("id".to_string(), json!(7));

        let url = driver
            .fetch_blob_as_data_url(
                &test_connection_params(),
                "images",
                "data",
                &pk_map,
                Some("public"),
            )
            .await
            .expect("fetch_blob_as_data_url");

        assert_eq!(url, "BLOB:12:image/png:iVBORw0KGgo=");
    }

    #[tokio::test]
    async fn rpc_driver_fetch_blob_falls_back_when_method_missing() {
        let driver = test_driver_result(|request| {
            assert_eq!(request.method, "fetch_blob_as_data_url");
            Err("Method not found (-32601)".to_string())
        });

        let pk_map = HashMap::new();
        let result = driver
            .fetch_blob_as_data_url(&test_connection_params(), "t", "c", &pk_map, None)
            .await;

        assert!(result.is_err());
        assert!(result.unwrap_err().contains("BLOB preview not supported"));
    }

    #[tokio::test]
    async fn rpc_driver_forwards_get_materialized_views() {
        let driver = test_driver(|request| {
            assert_eq!(request.method, "get_materialized_views");
            assert_eq!(request.params["schema"], "public");
            assert_eq!(request.params["params"]["driver"], "test-plugin");
            json!([{ "name": "mv_sales", "schema": "public" }])
        });

        let views = driver
            .get_materialized_views(&test_connection_params(), Some("public"))
            .await
            .expect("get_materialized_views");

        assert_eq!(views.len(), 1);
        assert_eq!(views[0].name, "mv_sales");
    }

    #[tokio::test]
    async fn rpc_driver_materialized_views_falls_back_when_method_missing() {
        let driver = test_driver_result(|request| {
            assert_eq!(request.method, "get_materialized_views");
            Err("Method not found (-32601)".to_string())
        });

        let views = driver
            .get_materialized_views(&test_connection_params(), None)
            .await
            .expect("fallback returns empty vec");

        assert!(views.is_empty());
    }

    #[tokio::test]
    async fn rpc_driver_get_approximate_row_count_falls_back_when_method_missing() {
        let driver = test_driver_result(|request| {
            assert_eq!(request.method, "get_approximate_row_count");
            Err("Method not found (-32601)".to_string())
        });

        let count = driver
            .get_approximate_row_count(&test_connection_params(), "users", None)
            .await
            .expect("a missing method means no estimate");

        assert_eq!(count, None);
    }

    #[tokio::test]
    async fn rpc_driver_get_approximate_row_count_forwards_the_estimate() {
        let driver = test_driver_result(|request| {
            assert_eq!(request.method, "get_approximate_row_count");
            assert_eq!(request.params["table"], "users");
            assert_eq!(request.params["schema"], "dbo");
            Ok(json!(128400))
        });

        let count = driver
            .get_approximate_row_count(&test_connection_params(), "users", Some("dbo"))
            .await
            .expect("the plugin returns its estimate");
        assert_eq!(count, Some(128400));

        let none = test_driver_result(|_| Ok(json!(null)))
            .get_approximate_row_count(&test_connection_params(), "users", None)
            .await
            .expect("null means no estimate");
        assert_eq!(none, None);
    }

    #[tokio::test]
    async fn rpc_driver_get_approximate_row_count_reports_other_errors() {
        let driver = test_driver_result(|_| Err("boom".to_string()));

        let result = driver
            .get_approximate_row_count(&test_connection_params(), "users", None)
            .await;

        assert!(result.is_err());
    }

    #[tokio::test]
    async fn rpc_driver_render_insert_statements_falls_back_when_method_missing() {
        let driver = test_driver_result(|request| {
            assert_eq!(request.method, "render_insert_statements");
            Err("Method not found (-32601)".to_string())
        });

        let rendered = driver
            .render_insert_statements("users", None, &["id".to_string()], &[vec![json!(1)]])
            .await
            .expect("a missing method falls back to the host renderer");

        assert!(rendered.is_none());
    }

    #[tokio::test]
    async fn rpc_driver_render_insert_statements_forwards_the_batch() {
        let driver = test_driver_result(|request| {
            assert_eq!(request.method, "render_insert_statements");
            assert_eq!(request.params["table"], "users");
            assert_eq!(request.params["schema"], "dbo");
            assert_eq!(request.params["columns"], json!(["id", "name"]));
            assert_eq!(request.params["rows"], json!([[1, "Ann"], [2, null]]));
            Ok(json!([
                "INSERT INTO [users] ([id], [name]) VALUES (1, N'Ann'), (2, NULL);"
            ]))
        });

        let rendered = driver
            .render_insert_statements(
                "users",
                Some("dbo"),
                &["id".to_string(), "name".to_string()],
                &[vec![json!(1), json!("Ann")], vec![json!(2), json!(null)]],
            )
            .await
            .expect("the plugin renders the batch");

        assert_eq!(
            rendered,
            Some(vec![
                "INSERT INTO [users] ([id], [name]) VALUES (1, N'Ann'), (2, NULL);".to_string()
            ])
        );
    }

    #[tokio::test]
    async fn rpc_driver_insert_renderer_receives_bound_connection() {
        let driver = test_driver_result(|request| {
            assert_eq!(request.method, "render_insert_statements");
            assert_eq!(request.params["params"]["database"], "export-source");
            Ok(json!([]))
        });
        let mut params = test_connection_params();
        params.database = crate::models::DatabaseSelection::Single("export-source".into());
        let bound = driver.bind_connection_params(&params).unwrap();
        assert_eq!(
            bound
                .render_insert_statements("items", None, &["id".into()], &[vec![json!(1)]])
                .await
                .unwrap(),
            Some(vec![])
        );
    }

    #[tokio::test]
    async fn rpc_driver_render_insert_statements_reports_other_errors() {
        let driver = test_driver_result(|_| Err("boom".to_string()));

        let result = driver
            .render_insert_statements("users", None, &["id".to_string()], &[vec![json!(1)]])
            .await;

        assert!(result.is_err());
    }

    /// Regression: the ER diagram against a plugin lacking `get_schema_snapshot`
    /// (the PostgreSQL plugin, as of this writing) rendered a silently blank
    /// canvas — the batch RPC failed with "method not found" and there was
    /// no fallback, unlike get_materialized_views above. Unlike that one, an
    /// empty-Vec fallback here would be actively misleading ("no tables"
    /// instead of "no fast batch endpoint"), so this composes the same shape
    /// from get_tables/get_columns/get_foreign_keys instead.
    #[tokio::test]
    async fn rpc_driver_get_schema_snapshot_falls_back_to_composed_metadata_when_method_missing() {
        let driver = test_driver_result(|request| match request.method.as_str() {
            "get_schema_snapshot" => Err("Method not found (-32601)".to_string()),
            "get_tables" => Ok(json!([{ "name": "products" }])),
            "get_columns" => Ok(json!([
                { "name": "id", "data_type": "integer", "is_pk": true, "is_nullable": false, "is_auto_increment": true },
            ])),
            "get_foreign_keys" => Ok(json!([
                { "name": "fk_products_category", "column_name": "category_id", "ref_table": "categories", "ref_column": "id" },
            ])),
            other => panic!("unexpected method: {other}"),
        });

        let snapshot = driver
            .get_schema_snapshot(&test_connection_params(), Some("public"))
            .await
            .expect("fallback composes a snapshot from get_tables/get_columns/get_foreign_keys");

        assert_eq!(snapshot.len(), 1);
        assert_eq!(snapshot[0].name, "products");
        assert_eq!(snapshot[0].columns.len(), 1);
        assert_eq!(snapshot[0].columns[0].name, "id");
        assert_eq!(snapshot[0].foreign_keys.len(), 1);
        assert_eq!(snapshot[0].foreign_keys[0].ref_table, "categories");
    }

    #[tokio::test]
    async fn rpc_driver_get_schema_snapshot_falls_back_on_the_json_rpc_code_not_the_message_text() {
        // Regression: is_method_not_found used to check only the
        // stringified error, but PluginCallError's Display never writes the
        // JSON-RPC code (only the message) — a plugin returning a real
        // -32601 with any message other than the English "method not
        // found" would silently skip this fallback, and the ER diagram
        // would show an error instead of composing from get_tables/
        // get_columns/get_foreign_keys.
        let driver = test_driver_detailed(|request| match request.method.as_str() {
            "get_schema_snapshot" => Err(PluginCallError::Remote(JsonRpcError {
                code: -32601,
                message: "Méthode inconnue".to_string(),
            })),
            "get_tables" => Ok(json!([{ "name": "products" }])),
            "get_columns" => Ok(json!([
                { "name": "id", "data_type": "integer", "is_pk": true, "is_nullable": false, "is_auto_increment": true },
            ])),
            "get_foreign_keys" => Ok(json!([])),
            other => panic!("unexpected method: {other}"),
        });

        let snapshot = driver
            .get_schema_snapshot(&test_connection_params(), Some("public"))
            .await
            .expect("fallback must trigger on the JSON-RPC code, not the message text");

        assert_eq!(snapshot.len(), 1);
        assert_eq!(snapshot[0].name, "products");
    }

    #[tokio::test]
    async fn rpc_driver_get_schema_snapshot_does_not_fall_back_on_a_different_remote_error_code() {
        // A structured error that isn't -32601 must still propagate as a
        // real failure, not be swallowed as "method not found".
        let driver = test_driver_detailed(|_| {
            Err(PluginCallError::Remote(JsonRpcError {
                code: -32000,
                message: "connection lost".to_string(),
            }))
        });

        let result = driver
            .get_schema_snapshot(&test_connection_params(), Some("public"))
            .await;

        assert_eq!(result.unwrap_err(), "connection lost");
    }

    #[tokio::test]
    async fn rpc_driver_forwards_get_materialized_view_columns() {
        let driver = test_driver(|request| {
            assert_eq!(request.method, "get_materialized_view_columns");
            assert_eq!(request.params["view_name"], "mv_sales");
            assert_eq!(request.params["schema"], "public");
            json!([{ "name": "total", "data_type": "numeric", "is_pk": false, "is_nullable": true, "is_auto_increment": false }])
        });

        let cols = driver
            .get_materialized_view_columns(&test_connection_params(), "mv_sales", Some("public"))
            .await
            .expect("get_materialized_view_columns");

        assert_eq!(cols.len(), 1);
        assert_eq!(cols[0].name, "total");
    }

    #[tokio::test]
    async fn rpc_driver_materialized_view_columns_falls_back_when_method_missing() {
        let driver = test_driver_result(|request| {
            assert_eq!(request.method, "get_materialized_view_columns");
            Err("Method not found (-32601)".to_string())
        });

        let cols = driver
            .get_materialized_view_columns(&test_connection_params(), "mv_x", None)
            .await
            .expect("fallback returns empty vec");

        assert!(cols.is_empty());
    }

    #[tokio::test]
    async fn rpc_driver_forwards_get_materialized_view_definition() {
        let driver = test_driver(|request| {
            assert_eq!(request.method, "get_materialized_view_definition");
            assert_eq!(request.params["view_name"], "mv_sales");
            json!("SELECT sum(amount) FROM sales")
        });

        let def = driver
            .get_materialized_view_definition(&test_connection_params(), "mv_sales", Some("public"))
            .await
            .expect("get_materialized_view_definition");

        assert_eq!(def, "SELECT sum(amount) FROM sales");
    }

    #[tokio::test]
    async fn rpc_driver_materialized_view_definition_falls_back_when_method_missing() {
        let driver = test_driver_result(|request| {
            assert_eq!(request.method, "get_materialized_view_definition");
            Err("Method not found (-32601)".to_string())
        });

        let result = driver
            .get_materialized_view_definition(&test_connection_params(), "mv_x", None)
            .await;

        assert!(result.is_err());
        assert!(result
            .unwrap_err()
            .contains("Materialized views are not supported"));
    }

    #[tokio::test]
    async fn rpc_driver_forwards_refresh_materialized_view() {
        let driver = test_driver(|request| {
            assert_eq!(request.method, "refresh_materialized_view");
            assert_eq!(request.params["view_name"], "mv_sales");
            assert_eq!(request.params["schema"], "public");
            assert_eq!(request.params["params"]["driver"], "test-plugin");
            Value::Null
        });

        driver
            .refresh_materialized_view(&test_connection_params(), "mv_sales", Some("public"))
            .await
            .expect("refresh_materialized_view");
    }

    #[tokio::test]
    async fn rpc_driver_refresh_materialized_view_falls_back_when_method_missing() {
        let driver = test_driver_result(|request| {
            assert_eq!(request.method, "refresh_materialized_view");
            Err("Method not found (-32601)".to_string())
        });

        let result = driver
            .refresh_materialized_view(&test_connection_params(), "mv_x", None)
            .await;

        assert!(result.is_err());
        assert!(result
            .unwrap_err()
            .contains("Materialized views are not supported"));
    }

    #[tokio::test]
    async fn rpc_driver_map_inferred_type_uses_manifest_mappings() {
        let (tx, _rx) = mpsc::channel::<PluginCommand>(1);
        let (shutdown_tx, _shutdown_rx) = oneshot::channel();

        let mut manifest = test_manifest();
        manifest
            .type_mappings
            .insert("DATETIME".to_string(), "TIMESTAMP".to_string());
        manifest
            .type_mappings
            .insert("JSON".to_string(), "JSONB".to_string());

        let driver = RpcDriver {
            manifest,
            process: Arc::new(PluginProcess {
                plugin_id: "test-plugin".to_string(),
                route_selected_database: false,
                sender: tx,
                next_id: AtomicU64::new(1),
                accepting_calls: std::sync::atomic::AtomicBool::new(true),
                shutdown_tx: tokio::sync::Mutex::new(Some(shutdown_tx)),
                manager_task: tokio::sync::Mutex::new(None),
                pid: None,
                initialization_settings: None,
                initialized: OnceCell::new(),
            }),
            data_types: Vec::new(),
            connection_metadata: false,
            metadata_cache: Arc::new(ConnectionMetadataCache::default()),
            connection_params: None,
        };

        // Mapped types
        assert_eq!(driver.map_inferred_type("DATETIME"), "TIMESTAMP");
        assert_eq!(driver.map_inferred_type("JSON"), "JSONB");
        // Lookup is case-insensitive (input is uppercased before matching)
        assert_eq!(driver.map_inferred_type("datetime"), "TIMESTAMP");
        // Unmapped types pass through unchanged
        assert_eq!(driver.map_inferred_type("INTEGER"), "INTEGER");
        assert_eq!(driver.map_inferred_type("TEXT"), "TEXT");
    }

    #[tokio::test]
    async fn rpc_driver_map_inferred_type_passthrough_without_mappings() {
        let (tx, _rx) = mpsc::channel::<PluginCommand>(1);
        let (shutdown_tx, _shutdown_rx) = oneshot::channel();

        let driver = RpcDriver {
            manifest: test_manifest(), // empty type_mappings
            process: Arc::new(PluginProcess {
                plugin_id: "test-plugin".to_string(),
                route_selected_database: false,
                sender: tx,
                next_id: AtomicU64::new(1),
                accepting_calls: std::sync::atomic::AtomicBool::new(true),
                shutdown_tx: tokio::sync::Mutex::new(Some(shutdown_tx)),
                manager_task: tokio::sync::Mutex::new(None),
                pid: None,
                initialization_settings: None,
                initialized: OnceCell::new(),
            }),
            data_types: Vec::new(),
            connection_metadata: false,
            metadata_cache: Arc::new(ConnectionMetadataCache::default()),
            connection_params: None,
        };

        assert_eq!(driver.map_inferred_type("DATETIME"), "DATETIME");
        assert_eq!(driver.map_inferred_type("JSON"), "JSON");
    }

    #[tokio::test]
    async fn with_primary_database_coerces_multiple_to_first_selected() {
        let mut driver = test_driver(|_| json!(true));
        // Schema-based plugins (route_selected_database = false) flatten
        // Multiple to Single(primary) so the pool connects to one database.
        Arc::get_mut(&mut driver.process)
            .unwrap()
            .route_selected_database = false;
        let mut params = test_connection_params();
        params.database = DatabaseSelection::Multiple(vec![
            "tabularis_pr822_demo".to_string(),
            "tabularis_test_secondary".to_string(),
        ]);

        let coerced = driver.with_primary_database(&params);

        assert_eq!(coerced.database.primary(), "tabularis_pr822_demo");
        assert!(matches!(coerced.database, DatabaseSelection::Single(_)));
    }

    #[tokio::test]
    async fn with_primary_database_leaves_single_database_unchanged() {
        let driver = test_driver(|_| json!(true));
        let params = test_connection_params(); // database: Single("db")

        let coerced = driver.with_primary_database(&params);

        assert_eq!(coerced.database.primary(), "db");
    }

    /// Non-Postgres engines have no known maintenance database, so an empty
    /// selection is left as-is — the plugin owns whatever default makes
    /// sense for it.
    #[tokio::test]
    async fn with_primary_database_leaves_empty_selection_alone_for_unknown_engines() {
        let driver = test_driver(|_| json!(true)); // test_manifest() -> engine: None
        let mut params = test_connection_params();
        params.database = DatabaseSelection::Single(String::new());

        let coerced = driver.with_primary_database(&params);

        assert_eq!(coerced.database.primary(), "");
    }

    /// Regression test: "All databases" mode (the *default* radio selection
    /// in the Databases tab) persists `database` as `Single("")`. Postgres
    /// pool creation (deadpool-postgres) rejects both a missing AND an
    /// empty dbname, so this must fall back to the "postgres" maintenance
    /// database — the same convention the built-in Postgres driver already
    /// uses for `get_databases` (`drivers/postgres/mod.rs`).
    #[tokio::test]
    async fn with_primary_database_falls_back_to_postgres_maintenance_db_for_postgresql_engine() {
        let mut driver = test_driver(|_| json!(true));
        driver.manifest.engine = Some("postgresql".to_string());
        let mut params = test_connection_params();
        params.database = DatabaseSelection::Single(String::new());

        let coerced = driver.with_primary_database(&params);

        assert_eq!(coerced.database.primary(), "postgres");
    }

    /// Same fallback for an empty `Multiple` selection (belt-and-suspenders;
    /// today's UI never persists an empty array, but `primary()` treats it
    /// identically to `Single("")`).
    #[tokio::test]
    async fn with_primary_database_falls_back_to_postgres_maintenance_db_for_empty_multiple() {
        let mut driver = test_driver(|_| json!(true));
        driver.manifest.engine = Some("postgres".to_string());
        let mut params = test_connection_params();
        params.database = DatabaseSelection::Multiple(vec![]);

        let coerced = driver.with_primary_database(&params);

        assert_eq!(coerced.database.primary(), "postgres");
    }

    /// "All databases" on a plugin that asked for a database on the Databases
    /// tab (`connection_fields.database`): the plugin gets the connection's
    /// `default_database`, e.g. the `namespace/database` a SurrealDB user
    /// signs in to, for an empty `Single` and an empty `Multiple` alike.
    #[tokio::test]
    async fn with_primary_database_sends_default_database_when_none_is_selected() {
        let driver = test_driver(|_| json!(true)); // route_selected_database = true
        let mut params = test_connection_params();
        params.default_database = Some(" app/main ".to_string());

        params.database = DatabaseSelection::Single(String::new());
        assert_eq!(
            driver.with_primary_database(&params).database.primary(),
            "app/main"
        );

        params.database = DatabaseSelection::Multiple(vec![]);
        assert_eq!(
            driver.with_primary_database(&params).database.primary(),
            "app/main"
        );
    }

    /// `default_database` only stands in while no database is selected: a
    /// selected one, or a multi-database selection still to be routed, wins.
    #[tokio::test]
    async fn with_primary_database_prefers_a_selected_database_over_default_database() {
        let driver = test_driver(|_| json!(true));
        let mut params = test_connection_params(); // database: Single("db")
        params.default_database = Some("app".to_string());

        assert_eq!(
            driver.with_primary_database(&params).database.primary(),
            "db"
        );

        let selection = DatabaseSelection::Multiple(vec!["app/logs".into(), "app/main".into()]);
        params.database = selection.clone();
        assert_eq!(driver.with_primary_database(&params).database, selection);
    }

    /// It also comes before an engine's maintenance database, and a blank
    /// one is ignored.
    #[tokio::test]
    async fn with_primary_database_prefers_default_database_over_the_maintenance_db() {
        let mut driver = test_driver(|_| json!(true));
        driver.manifest.engine = Some("postgresql".to_string());
        let mut params = test_connection_params();
        params.database = DatabaseSelection::Single(String::new());

        params.default_database = Some("analytics".to_string());
        assert_eq!(
            driver.with_primary_database(&params).database.primary(),
            "analytics"
        );

        params.default_database = Some("   ".to_string());
        assert_eq!(
            driver.with_primary_database(&params).database.primary(),
            "postgres"
        );
    }

    /// Regression: a PostgreSQL-plugin connection saved with "Choose
    /// databases" (multi-db opt-in) persists `database` as
    /// `DatabaseSelection::Multiple(...)`,
    /// which serializes to a bare JSON array. The plugin's
    /// `database: Option<String>` field can't represent an array, so an
    /// un-coerced `test_connection`/`ping` call silently resolved to `None`
    /// on the plugin side and pool creation failed with a missing-dbname
    /// error — even though the connection itself was perfectly valid.
    #[tokio::test]
    async fn rpc_driver_test_connection_sends_primary_database_for_multi_db_opt_in() {
        let mut driver = test_driver(|request| {
            assert_eq!(request.method, "test_connection");
            // The plugin must see a plain string, never a JSON array.
            assert_eq!(request.params["params"]["database"], "tabularis_pr822_demo");
            json!(true)
        });
        // Schema-based plugin: with_primary_database flattens Multiple to primary.
        Arc::get_mut(&mut driver.process)
            .unwrap()
            .route_selected_database = false;

        let mut params = test_connection_params();
        params.database = DatabaseSelection::Multiple(vec![
            "tabularis_pr822_demo".to_string(),
            "tabularis_test_secondary".to_string(),
        ]);

        driver
            .test_connection(&params)
            .await
            .expect("test_connection must succeed once database is coerced to a string");
    }

    #[tokio::test]
    async fn rpc_driver_ping_sends_primary_database_for_multi_db_opt_in() {
        let mut driver = test_driver(|request| {
            assert_eq!(request.method, "ping");
            assert_eq!(request.params["params"]["database"], "tabularis_pr822_demo");
            json!(true)
        });
        // Schema-based plugin: with_primary_database flattens Multiple to primary.
        Arc::get_mut(&mut driver.process)
            .unwrap()
            .route_selected_database = false;

        let mut params = test_connection_params();
        params.database = DatabaseSelection::Multiple(vec![
            "tabularis_pr822_demo".to_string(),
            "tabularis_test_secondary".to_string(),
        ]);

        driver
            .ping(&params)
            .await
            .expect("ping must succeed once database is coerced to a string");
    }

    /// Regression test: upstream's session-pinning feature (merged into this
    /// branch) added `execute_query_in_session`'s plugin RPC call with a raw
    /// `params` — the same un-coerced-database bug `with_primary_database`
    /// exists to prevent everywhere else in this file. A multi-db opt-in
    /// connection's `Multiple(...)` selection would reach the plugin as a
    /// bare JSON array on this path too.
    #[tokio::test]
    async fn rpc_driver_execute_query_in_session_sends_primary_database_for_multi_db_opt_in() {
        let mut driver = test_driver(|request| {
            assert_eq!(request.method, "execute_query");
            assert_eq!(request.params["params"]["database"], "tabularis_pr822_demo");
            json!({ "columns": [], "rows": [], "affected_rows": 0 })
        });
        // Schema-based plugin: with_primary_database flattens Multiple to primary.
        Arc::get_mut(&mut driver.process)
            .unwrap()
            .route_selected_database = false;

        let mut params = test_connection_params();
        params.database = DatabaseSelection::Multiple(vec![
            "tabularis_pr822_demo".to_string(),
            "tabularis_test_secondary".to_string(),
        ]);

        driver
            .execute_query_in_session(&params, "SELECT 1", None, 1, None, None)
            .await
            .expect("execute_query_in_session must succeed once database is coerced to a string");
    }

    /// Same regression, for `execute_batch_in_session`'s plugin RPC call.
    #[tokio::test]
    async fn rpc_driver_execute_batch_in_session_sends_primary_database_for_multi_db_opt_in() {
        let mut driver = test_driver(|request| {
            assert_eq!(request.method, "execute_query_batch");
            assert_eq!(request.params["params"]["database"], "tabularis_pr822_demo");
            json!([{ "result": { "columns": [], "rows": [], "affected_rows": 0 }, "error": null }])
        });
        // Schema-based plugin: with_primary_database flattens Multiple to primary.
        Arc::get_mut(&mut driver.process)
            .unwrap()
            .route_selected_database = false;

        let mut params = test_connection_params();
        params.database = DatabaseSelection::Multiple(vec![
            "tabularis_pr822_demo".to_string(),
            "tabularis_test_secondary".to_string(),
        ]);

        driver
            .execute_batch_in_session(
                &params,
                &["SELECT 1".to_string()],
                None,
                1,
                None,
                None,
                None,
            )
            .await
            .expect("execute_batch_in_session must succeed once database is coerced to a string");
    }

    /// Regression test: `for_connection`'s metadata snapshot stored the raw
    /// `params.clone()` as `connection_params`, which `call_with_connection`
    /// injects verbatim into SQL-building RPCs (create-table/column/index/FK
    /// DDL templates). A multi-db opt-in connection's `Multiple(...)`
    /// selection would reach the plugin as a bare JSON array, exactly the
    /// bug `with_primary_database` exists to prevent elsewhere.
    #[tokio::test]
    async fn for_connection_snapshot_coerces_database_for_sql_building_rpcs() {
        let mut driver = test_driver(|request| match request.method.as_str() {
            "get_connection_metadata" => json!({}),
            "routine_create_template" => {
                assert_eq!(request.params["params"]["database"], "tabularis_pr822_demo");
                json!("CREATE FUNCTION my_routine() BEGIN END")
            }
            other => panic!("unexpected method {other}"),
        })
        .with_connection_metadata(true);
        // Schema-based plugin: with_primary_database flattens Multiple to primary.
        Arc::get_mut(&mut driver.process)
            .unwrap()
            .route_selected_database = false;

        let mut params = test_connection_params();
        params.database = DatabaseSelection::Multiple(vec![
            "tabularis_pr822_demo".to_string(),
            "tabularis_test_secondary".to_string(),
        ]);

        let snapshot = driver.for_connection(&params).await.unwrap().unwrap();
        let sql = snapshot
            .routine_create_template("FUNCTION", Some("public"))
            .await
            .expect("routine_create_template must succeed once database is coerced to a string");
        assert_eq!(sql, "CREATE FUNCTION my_routine() BEGIN END");
    }

    /// Regression test for the more severe sibling of the same bug: "All
    /// databases" is the *default* radio selection in the Databases tab and
    /// persists `database` as `Single("")`. Without the maintenance-db
    /// fallback, every plugin-backed Postgres connection saved with the
    /// default database mode would fail to connect at all.
    #[tokio::test]
    async fn rpc_driver_test_connection_falls_back_to_postgres_for_all_databases_mode() {
        let mut driver = test_driver(|request| {
            assert_eq!(request.method, "test_connection");
            assert_eq!(request.params["params"]["database"], "postgres");
            json!(true)
        });
        driver.manifest.engine = Some("postgresql".to_string());

        let mut params = test_connection_params();
        params.database = DatabaseSelection::Single(String::new());

        driver
            .test_connection(&params)
            .await
            .expect("test_connection must fall back to the postgres maintenance db");
    }

    /// Regression test for #822's second recurrence of the same bug: dropping
    /// a table in the nested multi-db tree triggered a schema refresh that
    /// omitted the per-call `database` override, sending the connection's raw
    /// `Multiple(...)` straight to the plugin and crashing the whole
    /// connection's sidebar with "Pool creation failed". `get_schemas` (and
    /// every other RPC in this impl — see `with_primary_database`'s doc
    /// comment) must coerce it the same way `ping`/`test_connection` already
    /// did, so a gap like that degrades to the primary database instead of
    /// crashing.
    #[tokio::test]
    async fn rpc_driver_get_schemas_coerces_multi_db_opt_in_when_no_override_is_applied() {
        let mut driver = test_driver(|request| {
            assert_eq!(request.method, "get_schemas");
            assert_eq!(request.params["params"]["database"], "tabularis_pr822_demo");
            json!(["public"])
        });
        // Schema-based plugin: with_primary_database flattens Multiple to primary.
        Arc::get_mut(&mut driver.process)
            .unwrap()
            .route_selected_database = false;

        let mut params = test_connection_params();
        params.database = DatabaseSelection::Multiple(vec![
            "tabularis_pr822_demo".to_string(),
            "tabularis_test_secondary".to_string(),
        ]);

        driver
            .get_schemas(&params)
            .await
            .expect("get_schemas must succeed once database is coerced to a string");
    }

    /// Connecting in "All databases" mode first lists the databases: the
    /// plugin must get the connection's `default_database` there, or a
    /// SurrealDB namespace or database user cannot sign in to list them.
    #[tokio::test]
    async fn rpc_driver_get_databases_sends_default_database_for_all_databases_mode() {
        let driver = test_driver(|request| {
            assert_eq!(request.method, "get_databases");
            assert_eq!(request.params["params"]["database"], "app/main");
            json!(["app/main"])
        });

        let mut params = test_connection_params();
        params.database = DatabaseSelection::Single(String::new());
        params.default_database = Some("app/main".to_string());

        let databases = driver
            .get_databases(&params)
            .await
            .expect("get_databases must send the connection's default_database");
        assert_eq!(databases, vec!["app/main".to_string()]);
    }

    /// Same coverage as above but for the "all databases" default mode
    /// (`Single("")`), and for `get_tables` — the other half of the
    /// drop-table repro's actual call chain (`refreshTables` calls
    /// `get_tables`, not `get_schemas`, without a database override).
    #[tokio::test]
    async fn rpc_driver_get_tables_falls_back_to_postgres_for_all_databases_mode() {
        let mut driver = test_driver(|request| {
            assert_eq!(request.method, "get_tables");
            assert_eq!(request.params["params"]["database"], "postgres");
            json!([])
        });
        driver.manifest.engine = Some("postgresql".to_string());

        let mut params = test_connection_params();
        params.database = DatabaseSelection::Single(String::new());

        driver
            .get_tables(&params, None)
            .await
            .expect("get_tables must fall back to the postgres maintenance db");
    }

    #[tokio::test]
    async fn cancel_server_session_refuses_when_capability_is_false() {
        let mut driver = test_driver(|request| {
            panic!("unexpected RPC call when server_session_cancel is false: {request:?}");
        });
        driver.manifest.capabilities.server_sessions = true;
        driver.manifest.capabilities.server_session_cancel = false;

        let params = test_connection_params();
        let err = driver
            .cancel_server_session(&params, "55")
            .await
            .expect_err("cancel_server_session must fail when server_session_cancel is false");
        assert!(
            err.contains("Query-only cancellation is not supported"),
            "unexpected error: {err}"
        );
    }
}

#[cfg(test)]
#[path = "table_query_template_tests.rs"]
mod table_query_template_tests;

#[cfg(test)]
#[path = "column_stats_tests.rs"]
mod column_stats_tests;

#[cfg(test)]
#[path = "query_classification_tests.rs"]
mod query_classification_tests;

#[cfg(test)]
#[path = "read_only_tests.rs"]
mod read_only_tests;

#[cfg(test)]
#[path = "manual_commit_tests.rs"]
mod manual_commit_tests;

#[cfg(test)]
#[path = "startup_tests.rs"]
mod startup_tests;

#[cfg(test)]
#[path = "cancel_tests.rs"]
mod cancel_tests;

#[cfg(test)]
#[path = "ddl_context_tests.rs"]
mod ddl_context_tests;

#[cfg(all(test, unix))]
#[path = "process_exit_tests.rs"]
mod process_exit_tests;
