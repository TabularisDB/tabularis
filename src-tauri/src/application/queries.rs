use super::oracle_statements;
use super::query_sessions::{SessionRun, TransactionEnd};
use crate::commands::TransactionalCancelSignal;
use crate::drivers::driver_trait::{
    BatchProgressFn, DatabaseDriver, DriverCapabilities, QuerySession, TransactionalProgressFn,
};
use crate::models::{
    BatchStatementResult, ExplainQueryOutput, QueryResult, TransactionalBatchResult,
};
use crate::runtime::{state::ApplicationState, RuntimeContext};
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;
use tokio::task::AbortHandle;
use uuid::Uuid;

pub const WEB_MAX_ROWS_PER_PAGE: u32 = 10_000;
pub const WEB_MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum QueryResponsePolicy {
    Unbounded,
    WebBounded,
}

#[derive(Debug)]
pub enum QueryCommand {
    Execute {
        connection_id: String,
        query: String,
        limit: Option<u32>,
        page: Option<u32>,
        schema: Option<String>,
        query_session_id: Option<String>,
        manual_commit: bool,
        read_only: bool,
        database: Option<String>,
    },
    PluginReadOnly {
        connection_id: String,
        query: String,
        schema: Option<String>,
    },
    ExecuteBatch {
        connection_id: String,
        queries: Vec<String>,
        limit: Option<u32>,
        page: Option<u32>,
        schema: Option<String>,
        query_session_id: Option<String>,
        manual_commit: bool,
        batch_id: Option<String>,
        database: Option<String>,
    },
    ExecuteTransactionalBatch {
        connection_id: String,
        queries: Vec<String>,
        schema: Option<String>,
        batch_id: Option<String>,
        query_request_id: Option<String>,
        database: Option<String>,
    },
    CancelTransactionalBatch {
        connection_id: String,
        query_request_id: Option<String>,
    },
    Count {
        connection_id: String,
        query: String,
        schema: Option<String>,
        query_session_id: Option<String>,
        database: Option<String>,
    },
    Explain {
        connection_id: String,
        query: String,
        analyze: bool,
        schema: Option<String>,
        database: Option<String>,
    },
    ReleaseSession {
        connection_id: String,
        query_session_id: String,
    },
    EndTransaction {
        connection_id: String,
        query_session_id: String,
        end: TransactionEnd,
    },
    GetServerNow {
        connection_id: String,
    },
    OpenTransactions {
        connection_id: String,
    },
    PreviewDml {
        connection_id: String,
        sql: String,
        schema: Option<String>,
        database: Option<String>,
        limit: Option<u32>,
    },
    DeleteImpact {
        request: super::delete_impact::DeleteImpactRequest,
    },
}

#[derive(Clone, Copy)]
pub struct QueryRequestScope<'a> {
    pub session_id: Option<Uuid>,
    pub request_id: Option<&'a str>,
}

struct SignalRegistration {
    signals: Arc<std::sync::Mutex<crate::commands::ScopedSignalMap>>,
    slot: String,
    signal: Arc<TransactionalCancelSignal>,
}

impl SignalRegistration {
    fn new(
        cancellation: &crate::commands::QueryCancellationState,
        slot: String,
        signal: Arc<TransactionalCancelSignal>,
    ) -> Self {
        crate::commands::register_scoped_signal(
            &cancellation.scoped_signals,
            slot.clone(),
            signal.clone(),
        );
        Self {
            signals: cancellation.scoped_signals.clone(),
            slot,
            signal,
        }
    }
}

impl Drop for SignalRegistration {
    fn drop(&mut self) {
        self.signal.cancel();
        crate::commands::unregister_scoped_signal(&self.signals, &self.slot, &self.signal);
    }
}

struct QueryTaskRegistration {
    handles: Arc<std::sync::Mutex<crate::commands::AbortHandleMap>>,
    slot: String,
    handle: Arc<AbortHandle>,
}

impl QueryTaskRegistration {
    fn new(
        cancellation: &crate::commands::QueryCancellationState,
        slot: String,
        handle: Arc<AbortHandle>,
    ) -> Self {
        crate::commands::register_abort_handle(&cancellation.handles, slot.clone(), handle.clone());
        Self {
            handles: cancellation.handles.clone(),
            slot,
            handle,
        }
    }
}

impl Drop for QueryTaskRegistration {
    fn drop(&mut self) {
        self.handle.abort();
        crate::commands::unregister_abort_handle(&self.handles, &self.slot, &self.handle);
    }
}

impl QueryRequestScope<'_> {
    pub const DESKTOP: Self = Self {
        session_id: None,
        request_id: None,
    };
}

pub async fn execute(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    session_id: Option<Uuid>,
    request_id: &str,
    command: QueryCommand,
    lease: super::api::RequestLease,
) -> Result<Value, String> {
    let scope = QueryRequestScope {
        session_id,
        request_id: Some(request_id),
    };
    let connection_id = command.connection_id().to_string();
    emit_query_status(runtime, scope, &connection_id, "started");

    let result = match command {
        QueryCommand::Execute {
            connection_id,
            query,
            limit,
            page,
            schema,
            query_session_id,
            manual_commit,
            read_only,
            database,
        } => run_single_query(
            runtime,
            state,
            &state.query_cancellation,
            scope,
            QueryResponsePolicy::WebBounded,
            connection_id,
            query,
            limit,
            page,
            schema,
            query_session_id,
            manual_commit,
            read_only,
            database,
        )
        .await
        .and_then(json),
        QueryCommand::PluginReadOnly {
            connection_id,
            query,
            schema,
        } => execute_plugin_read_only_query(runtime, connection_id, query, schema)
            .await
            .and_then(json),
        QueryCommand::ExecuteBatch {
            connection_id,
            queries,
            limit,
            page,
            schema,
            query_session_id,
            manual_commit,
            batch_id,
            database,
        } => execute_query_batch(
            runtime,
            state,
            &state.query_cancellation,
            scope,
            QueryResponsePolicy::WebBounded,
            connection_id,
            queries,
            limit,
            page,
            schema,
            query_session_id,
            manual_commit,
            batch_id,
            database,
        )
        .await
        .and_then(json),
        QueryCommand::ExecuteTransactionalBatch {
            connection_id,
            queries,
            schema,
            batch_id,
            query_request_id,
            database,
        } => execute_transactional_batch(
            runtime,
            &state.query_cancellation,
            scope,
            QueryResponsePolicy::WebBounded,
            connection_id,
            queries,
            schema,
            batch_id,
            query_request_id,
            database,
        )
        .await
        .and_then(json),
        QueryCommand::CancelTransactionalBatch {
            connection_id,
            query_request_id,
        } => {
            cancel_transactional_batch(
                &state.query_cancellation,
                scope.session_id,
                &connection_id,
                query_request_id.as_deref(),
            )?;
            Ok(Value::Null)
        }
        QueryCommand::Count {
            connection_id,
            query,
            schema,
            query_session_id,
            database,
        } => count_query(
            runtime,
            scope.session_id,
            connection_id,
            query,
            schema,
            query_session_id,
            database,
        )
        .await
        .and_then(json),
        QueryCommand::Explain {
            connection_id,
            query,
            analyze,
            schema,
            database,
        } => explain_query_plan(
            runtime,
            &state.query_cancellation,
            scope,
            connection_id,
            query,
            analyze,
            schema,
            database,
        )
        .await
        .and_then(json),
        QueryCommand::ReleaseSession {
            connection_id,
            query_session_id,
        } => {
            super::query_sessions::release(
                runtime,
                scope.session_id,
                &connection_id,
                &query_session_id,
            )
            .await?;
            Ok(Value::Null)
        }
        QueryCommand::EndTransaction {
            connection_id,
            query_session_id,
            end,
        } => super::query_sessions::end_transaction(
            runtime,
            scope.session_id,
            &connection_id,
            &query_session_id,
            end,
            lease,
        )
        .await
        .map(|()| Value::Null),
        QueryCommand::OpenTransactions { connection_id } => json(
            super::query_sessions::open_transactions(scope.session_id, &connection_id),
        ),
        QueryCommand::GetServerNow { connection_id } => {
            get_server_now(runtime, scope.session_id, connection_id)
                .await
                .and_then(json)
        }
        QueryCommand::PreviewDml {
            connection_id,
            sql,
            schema,
            database,
            limit,
        } => super::dml_preview::preview(
            runtime,
            scope.session_id,
            super::dml_preview::DmlPreviewRequest {
                connection_id,
                sql,
                schema,
                database,
                limit,
            },
        )
        .await
        .and_then(json),
        QueryCommand::DeleteImpact { request } => {
            super::delete_impact::check(runtime, scope.session_id, request)
                .await
                .and_then(json)
        }
    };

    emit_query_status(
        runtime,
        scope,
        &connection_id,
        if result.is_ok() {
            "completed"
        } else {
            "failed"
        },
    );
    result
}

impl QueryCommand {
    fn connection_id(&self) -> &str {
        match self {
            Self::Execute { connection_id, .. }
            | Self::PluginReadOnly { connection_id, .. }
            | Self::ExecuteBatch { connection_id, .. }
            | Self::Count { connection_id, .. }
            | Self::Explain { connection_id, .. }
            | Self::GetServerNow { connection_id }
            | Self::OpenTransactions { connection_id }
            | Self::PreviewDml { connection_id, .. }
            | Self::ExecuteTransactionalBatch { connection_id, .. }
            | Self::CancelTransactionalBatch { connection_id, .. }
            | Self::ReleaseSession { connection_id, .. }
            | Self::EndTransaction { connection_id, .. } => connection_id,
            Self::DeleteImpact { request } => &request.connection_id,
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn execute_query(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    cancellation: &crate::commands::QueryCancellationState,
    scope: QueryRequestScope<'_>,
    policy: QueryResponsePolicy,
    connection_id: String,
    query: String,
    limit: Option<u32>,
    page: Option<u32>,
    schema: Option<String>,
    query_session_id: Option<String>,
    manual_commit: bool,
    database: Option<String>,
) -> Result<QueryResult, String> {
    run_single_query(
        runtime,
        state,
        cancellation,
        scope,
        policy,
        connection_id,
        query,
        limit,
        page,
        schema,
        query_session_id,
        manual_commit,
        false,
        database,
    )
    .await
}

/// [`execute_query`], with `read_only` for a query the user did not start:
/// it has to be a single read, and the driver runs it with its read-only
/// protection even on a writable connection, as MCP's `run_query` does. It
/// stays out of the tab's session, whose open transaction it must not end.
#[allow(clippy::too_many_arguments)]
pub async fn run_single_query(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    cancellation: &crate::commands::QueryCancellationState,
    scope: QueryRequestScope<'_>,
    policy: QueryResponsePolicy,
    connection_id: String,
    query: String,
    limit: Option<u32>,
    page: Option<u32>,
    schema: Option<String>,
    query_session_id: Option<String>,
    manual_commit: bool,
    read_only: bool,
    database: Option<String>,
) -> Result<QueryResult, String> {
    log::info!(
        "Executing query on connection: {} | Query: {}",
        connection_id,
        query
    );
    let database_hint = database.clone();
    let (driver, params, _admitted) =
        driver_and_params(runtime, scope.session_id, &connection_id, database).await?;
    let sanitized_query = sanitize_execution_query(&query, &driver.manifest().capabilities);
    let dropped = crate::sql_database_statements::dropped_database(&sanitized_query);
    let driver_id = params.driver.clone();

    super::read_only::validate_session_query(
        driver.as_ref(),
        &params,
        &sanitized_query,
        query_session_id.is_some() && !read_only,
    )
    .await?;
    if read_only
        && super::read_only::classify_query(driver.as_ref(), &params, &sanitized_query).await
            != "select"
    {
        return Err("Only a single read query can run in read-only mode".to_string());
    }
    let query_session_id = query_session_id.filter(|_| !read_only);
    let manual_commit = manual_commit && !read_only;
    // Count the run only after the grant check. A run registered earlier would
    // look busy and keep an expired grant alive.
    let _connection_run = query_session_id
        .is_none()
        .then(|| super::query_sessions::begin_connection_run(scope.session_id, &connection_id));
    let schema_change =
        super::schema_changes::changes_schema(&sanitized_query, &driver.manifest().capabilities);
    let settles_transaction = super::schema_changes::settles_transaction(
        &sanitized_query,
        &driver.manifest().capabilities,
    );
    let ends_transaction =
        super::schema_changes::ends_transaction(&sanitized_query, &driver.manifest().capabilities);
    let run = SessionRun::prepare(
        driver.as_ref(),
        &params,
        std::slice::from_ref(&sanitized_query),
        manual_commit,
        query_session_id.is_some(),
    )
    .await?;

    let effective_limit = response_limit(policy, limit);
    let (mut tab_session, run) = join_tab_session(
        scope.session_id,
        &connection_id,
        query_session_id.as_deref(),
        &driver,
        &params,
        std::slice::from_ref(&sanitized_query),
        run,
    )
    .await?;
    if run.manual_commit() {
        // Started here too: a first run dropped before it reports still
        // leaves a transaction for the idle rollback to watch.
        super::query_sessions::watch_idle_transactions(runtime);
    }
    let session_driver = driver.clone();
    let task_session = tab_session
        .as_ref()
        .map(|session| session.key().to_string());
    let manual_commit = run.manual_commit();
    let (task, cancel) = spawn_in_session(tab_session.take(), async move {
        if params.read_only || read_only {
            if let Some(id) = task_session.as_deref() {
                driver.release_session(id).await;
            }
            let page = page.unwrap_or(1);
            let schema = schema.as_deref();
            let result = if params.read_only {
                super::read_only::execute_query(
                    driver.as_ref(),
                    &params,
                    &sanitized_query,
                    effective_limit,
                    page,
                    schema,
                )
                .await
            } else {
                driver
                    .execute_read_only_query(
                        &params,
                        &sanitized_query,
                        effective_limit,
                        page,
                        schema,
                    )
                    .await
            };
            return result.map(|result| (result, false));
        }
        driver
            .execute_query_in_session(
                &params,
                &sanitized_query,
                effective_limit,
                page.unwrap_or(1),
                schema.as_deref(),
                task_session
                    .as_deref()
                    .map(|id| QuerySession { id, manual_commit }),
            )
            .await
    });
    let _registration = QueryTaskRegistration::new(
        cancellation,
        cancellation_slot(scope, &connection_id),
        Arc::new(cancel),
    );
    let (result, mut tab_session) = split_held(task.await);
    // A cancelled statement may or may not have reached the database before the
    // task was dropped. A refresh reads the catalogue, so it is right either way.
    let cancelled_ddl = schema_change && matches!(&result, Err(error) if error.is_cancelled());
    if !matches!(&result, Ok(Ok(_))) {
        let change = run.pending_change_unknown();
        // A failed run changed nothing, but it can end the transaction that
        // was holding an earlier change back.
        let schema = super::schema_changes::Run::changed(cancelled_ddl);
        report_held_state(
            runtime,
            session_driver.as_ref(),
            tab_session.take(),
            change,
            schema,
        )
        .await;
    }

    match result {
        Ok(Ok((mut query_result, in_transaction))) => {
            // `COMMIT AND CHAIN` leaves a transaction open, so the boundary is
            // passed on: what the tab held was committed and is visible now.
            let tab_key = tab_session.as_ref().map(|session| session.key());
            let schema = super::schema_changes::Run {
                changed: schema_change
                    || (settles_transaction
                        && !reports_transactions(&session_driver, tab_key).await),
                crossed_boundary: ends_transaction,
                changed_before_boundary: false,
            };
            let change = run.pending_change([true]);
            report_run(
                runtime,
                scope.session_id,
                &connection_id,
                tab_session.take(),
                in_transaction,
                change,
                schema,
            );
            super::frontend_json::prepare_result(&driver_id, &mut query_result);
            enforce_response_size(policy, &query_result)?;
            log::info!(
                "Query executed successfully, returned {} rows",
                query_result.rows.len()
            );
            if let Some(database) = dropped {
                emit_database_dropped(runtime, scope.session_id, &connection_id, &database);
            }
            Ok(query_result)
        }
        Ok(Err(error)) => {
            log::error!("Query execution failed: {error}");
            super::missing_database::note_driver_failure(
                runtime,
                state,
                scope.session_id,
                &connection_id,
                database_hint.as_deref(),
                &error,
            )
            .await;
            Err(error)
        }
        Err(error) if error.is_cancelled() => {
            emit_query_cancelled(runtime, scope, &connection_id);
            if cancelled_ddl && query_session_id.is_none() {
                emit_schema_changed(runtime, scope.session_id, &connection_id);
            }
            log::warn!("Query was cancelled");
            Err("Query cancelled".to_string())
        }
        Err(error) => Err(format!("Query task failed: {error}")),
    }
}

/// Execute a query requested by a sandboxed UI plugin.
///
/// Plugin queries must pass the Rust classifier and then use the driver's
/// read-only execution mode so SQL text alone is never the security boundary.
pub async fn execute_plugin_read_only_query(
    runtime: &RuntimeContext,
    connection_id: String,
    query: String,
    schema: Option<String>,
) -> Result<QueryResult, String> {
    if query.trim().is_empty() || query.len() > 100_000 {
        return Err("Plugin query must contain between 1 and 100,000 characters".to_string());
    }

    let query = sanitize_user_query(&query);
    let (driver, params, _admitted) =
        driver_and_params(runtime, None, &connection_id, None).await?;
    if crate::ai_activity::classify_query_kind_for_capabilities(
        &query,
        Some(&driver.manifest().capabilities),
    ) != "select"
    {
        return Err("Plugin queries must be classified as read-only".to_string());
    }

    match params.driver.as_str() {
        "sqlite" | "postgresql" | "mysql" | "mariadb" => {
            execute_bounded_plugin_query(driver.as_ref(), &params, &query, schema.as_deref()).await
        }
        _ => Err("This driver does not support sandboxed read-only queries".to_string()),
    }
}

async fn execute_bounded_plugin_query(
    driver: &dyn DatabaseDriver,
    params: &crate::models::ConnectionParams,
    query: &str,
    schema: Option<&str>,
) -> Result<QueryResult, String> {
    let result = driver
        .execute_read_only_query(params, query, Some(WEB_MAX_ROWS_PER_PAGE), 1, schema)
        .await?;
    if result.truncated {
        return Err(format!(
            "Plugin query returned more than {WEB_MAX_ROWS_PER_PAGE} rows; narrow the query or add a LIMIT"
        ));
    }
    enforce_response_size(QueryResponsePolicy::WebBounded, &result)?;
    Ok(result)
}

#[allow(clippy::too_many_arguments)]
pub async fn execute_query_batch(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    cancellation: &crate::commands::QueryCancellationState,
    scope: QueryRequestScope<'_>,
    policy: QueryResponsePolicy,
    connection_id: String,
    queries: Vec<String>,
    limit: Option<u32>,
    page: Option<u32>,
    schema: Option<String>,
    query_session_id: Option<String>,
    manual_commit: bool,
    batch_id: Option<String>,
    database: Option<String>,
) -> Result<Vec<BatchStatementResult>, String> {
    log::info!(
        "Executing query batch on connection: {} | {} statement(s)",
        connection_id,
        queries.len()
    );
    let database_hint = database.clone();
    let (driver, params, _admitted) =
        driver_and_params(runtime, scope.session_id, &connection_id, database).await?;
    let capabilities = &driver.manifest().capabilities;
    let sanitized_queries: Vec<String> = queries
        .iter()
        .map(|query| sanitize_execution_query(query, capabilities))
        .collect();
    let dropped_per_statement: Vec<Option<String>> = sanitized_queries
        .iter()
        .map(|query| crate::sql_database_statements::dropped_database(query))
        .collect();
    let driver_id = params.driver.clone();

    // Validate the entire batch before sending its first statement.
    for query in &sanitized_queries {
        super::read_only::validate_session_query(
            driver.as_ref(),
            &params,
            query,
            query_session_id.is_some(),
        )
        .await?;
    }
    // Count the run only after the grant check. A run registered earlier would
    // look busy and keep an expired grant alive.
    let _connection_run = query_session_id
        .is_none()
        .then(|| super::query_sessions::begin_connection_run(scope.session_id, &connection_id));
    let schema_change_per_statement: Vec<bool> = sanitized_queries
        .iter()
        .map(|query| super::schema_changes::changes_schema(query, &driver.manifest().capabilities))
        .collect();
    let settles_transaction_per_statement: Vec<bool> = sanitized_queries
        .iter()
        .map(|query| {
            super::schema_changes::settles_transaction(query, &driver.manifest().capabilities)
        })
        .collect();
    let ends_transaction_per_statement: Vec<bool> = sanitized_queries
        .iter()
        .map(|query| {
            super::schema_changes::ends_transaction(query, &driver.manifest().capabilities)
        })
        .collect();
    let run = SessionRun::prepare(
        driver.as_ref(),
        &params,
        &sanitized_queries,
        manual_commit,
        query_session_id.is_some(),
    )
    .await?;

    let progress: Option<Arc<BatchProgressFn>> = batch_id.map(|batch_id| {
        let events = runtime.events.clone();
        let session_id = scope.session_id;
        let driver_id = driver_id.clone();
        Arc::new(move |index, statement: &BatchStatementResult| {
            let statement = super::frontend_json::prepared_statement(&driver_id, statement);
            if enforce_response_size(policy, &statement).is_err() {
                return;
            }
            let payload = serde_json::json!({
                "batch_id": batch_id,
                "index": index,
                "statement": statement,
            });
            let _ = emit_event(&*events, session_id, "batch-statement-complete", payload);
        }) as Arc<BatchProgressFn>
    });
    let effective_limit = response_limit(policy, limit);
    let (mut tab_session, run) = join_tab_session(
        scope.session_id,
        &connection_id,
        query_session_id.as_deref(),
        &driver,
        &params,
        &sanitized_queries,
        run,
    )
    .await?;
    if run.manual_commit() {
        // Started here too: a first run dropped before it reports still
        // leaves a transaction for the idle rollback to watch.
        super::query_sessions::watch_idle_transactions(runtime);
    }
    let session_driver = driver.clone();
    let task_session = tab_session
        .as_ref()
        .map(|session| session.key().to_string());
    let manual_commit = run.manual_commit();
    let (task, cancel) = spawn_in_session(tab_session.take(), async move {
        if params.read_only {
            if let Some(id) = task_session.as_deref() {
                driver.release_session(id).await;
            }
            let mut results = Vec::with_capacity(sanitized_queries.len());
            for (index, query) in sanitized_queries.iter().enumerate() {
                let started = std::time::Instant::now();
                let outcome = super::read_only::execute_query(
                    driver.as_ref(),
                    &params,
                    query,
                    effective_limit,
                    page.unwrap_or(1),
                    schema.as_deref(),
                )
                .await;
                let result = BatchStatementResult::from_outcome(started, outcome);
                if let Some(callback) = progress.as_deref() {
                    callback(index, &result);
                }
                results.push(result);
            }
            return Ok((results, false));
        }
        driver
            .execute_batch_in_session(
                &params,
                &sanitized_queries,
                effective_limit,
                page.unwrap_or(1),
                schema.as_deref(),
                task_session
                    .as_deref()
                    .map(|id| QuerySession { id, manual_commit }),
                progress.as_deref(),
            )
            .await
    });
    let _registration = QueryTaskRegistration::new(
        cancellation,
        cancellation_slot(scope, &connection_id),
        Arc::new(cancel),
    );
    let (result, mut tab_session) = split_held(task.await);
    // A cancelled script may have run some of its DDL before it was dropped.
    let cancelled_ddl = schema_change_per_statement.iter().any(|ddl| *ddl)
        && matches!(&result, Err(error) if error.is_cancelled());
    if !matches!(&result, Ok(Ok(_))) {
        let change = run.pending_change_unknown();
        let schema = super::schema_changes::Run::changed(cancelled_ddl);
        report_held_state(
            runtime,
            session_driver.as_ref(),
            tab_session.take(),
            change,
            schema,
        )
        .await;
    }

    match result {
        Ok(Ok((mut batch_results, in_transaction))) => {
            // One event per batch: a statement counts when it ran without error.
            let ran = |flags: &[bool], index: usize| {
                flags.get(index).copied().unwrap_or(false)
                    && batch_results
                        .get(index)
                        .is_some_and(|statement| statement.result.is_some())
            };
            // `COMMIT; BEGIN` and `COMMIT AND CHAIN` leave a transaction open,
            // so the last boundary splits the batch: DDL before it went with
            // that transaction, DDL after it belongs to the one now open.
            let last_boundary = (0..batch_results.len())
                .rev()
                .find(|index| ran(&ends_transaction_per_statement, *index));
            let ddl_in = |mut range: std::ops::Range<usize>| {
                range.any(|index| ran(&schema_change_per_statement, index))
            };
            let changed_before_boundary = last_boundary.is_some_and(|boundary| ddl_in(0..boundary));
            let changed_after_boundary =
                ddl_in(last_boundary.map_or(0, |boundary| boundary + 1)..batch_results.len());
            // A driver that does not report transactions announced its DDL at
            // once, so ending the transaction is when a rollback must be told.
            let settled_transaction = (0..batch_results.len())
                .any(|index| ran(&settles_transaction_per_statement, index));
            let tab_key = tab_session.as_ref().map(|session| session.key());
            let changed = changed_after_boundary
                || (settled_transaction && !reports_transactions(&session_driver, tab_key).await);
            let schema = super::schema_changes::Run {
                changed,
                crossed_boundary: last_boundary.is_some(),
                changed_before_boundary,
            };
            let change = run.pending_change(batch_results.iter().map(|r| r.error.is_none()));
            report_run(
                runtime,
                scope.session_id,
                &connection_id,
                tab_session.take(),
                in_transaction,
                change,
                schema,
            );
            for result in batch_results.iter_mut().filter_map(|s| s.result.as_mut()) {
                super::frontend_json::prepare_result(&driver_id, result);
            }
            enforce_response_size(policy, &batch_results)?;
            let mut noted_missing = std::collections::HashSet::new();
            for (dropped, statement) in dropped_per_statement.iter().zip(&batch_results) {
                if let Some(database) = dropped {
                    if statement.result.is_some() {
                        emit_database_dropped(runtime, scope.session_id, &connection_id, database);
                    }
                }
                if let Some(error) = &statement.error {
                    let Some(name) = crate::drivers::db_error::database_from_message(
                        &driver_id,
                        error,
                        database_hint.as_deref(),
                    ) else {
                        continue;
                    };
                    if !noted_missing.insert(name) {
                        continue;
                    }
                    super::missing_database::note_driver_failure(
                        runtime,
                        state,
                        scope.session_id,
                        &connection_id,
                        database_hint.as_deref(),
                        error,
                    )
                    .await;
                }
            }
            Ok(batch_results)
        }
        Ok(Err(error)) => {
            super::missing_database::note_driver_failure(
                runtime,
                state,
                scope.session_id,
                &connection_id,
                database_hint.as_deref(),
                &error,
            )
            .await;
            Err(error)
        }
        Err(error) if error.is_cancelled() => {
            emit_query_cancelled(runtime, scope, &connection_id);
            if cancelled_ddl && query_session_id.is_none() {
                emit_schema_changed(runtime, scope.session_id, &connection_id);
            }
            Err("Query cancelled".to_string())
        }
        Err(error) => Err(format!("Query task failed: {error}")),
    }
}

fn prepare_transactional_queries(queries: &[String]) -> Result<Vec<String>, String> {
    let prepared_queries: Vec<String> = queries
        .iter()
        .map(|query| query.trim().trim_end_matches(';').to_string())
        .filter(|query| !query.is_empty())
        .collect();

    for query in &prepared_queries {
        if crate::drivers::common::transaction_effect(query)
            != crate::drivers::common::TransactionEffect::None
        {
            return Err(
                "Transactional batch cannot include explicit transaction-control statements"
                    .to_string(),
            );
        }
    }

    Ok(prepared_queries)
}

fn register_transactional_cancel_signal(
    cancellation: &crate::commands::QueryCancellationState,
    scope: QueryRequestScope<'_>,
    connection_id: &str,
    query_request_id: Option<&str>,
) -> (Arc<TransactionalCancelSignal>, SignalRegistration) {
    let effective_request_id = query_request_id.or(scope.request_id);
    let slot = scoped_cancellation_slot(scope.session_id, connection_id, effective_request_id);
    let signal = Arc::new(TransactionalCancelSignal::new());
    let registration = SignalRegistration::new(cancellation, slot, signal.clone());
    (signal, registration)
}

#[allow(clippy::too_many_arguments)]
pub async fn execute_transactional_batch(
    runtime: &RuntimeContext,
    cancellation: &crate::commands::QueryCancellationState,
    scope: QueryRequestScope<'_>,
    policy: QueryResponsePolicy,
    connection_id: String,
    queries: Vec<String>,
    schema: Option<String>,
    batch_id: Option<String>,
    query_request_id: Option<String>,
    database: Option<String>,
) -> Result<TransactionalBatchResult, String> {
    let conn_id = connection_id.clone();
    execute_transactional_batch_with_resolver(
        runtime,
        cancellation,
        scope,
        policy,
        &connection_id,
        queries,
        schema,
        batch_id,
        query_request_id,
        async move { driver_and_params(runtime, scope.session_id, &conn_id, database).await },
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn execute_transactional_batch_with_resolver<F>(
    runtime: &RuntimeContext,
    cancellation: &crate::commands::QueryCancellationState,
    scope: QueryRequestScope<'_>,
    policy: QueryResponsePolicy,
    connection_id: &str,
    queries: Vec<String>,
    schema: Option<String>,
    batch_id: Option<String>,
    query_request_id: Option<String>,
    resolve_driver: F,
) -> Result<TransactionalBatchResult, String>
where
    F: std::future::Future<
        Output = Result<
            (
                Arc<dyn DatabaseDriver>,
                crate::models::ConnectionParams,
                Option<super::query_sessions::ConnectionRun>,
            ),
            String,
        >,
    >,
{
    // Register before driver/connection lookup so a cancel sent during startup
    // isn't dropped with "No running transactional batch found".
    let (signal, _registration) = register_transactional_cancel_signal(
        cancellation,
        scope,
        connection_id,
        query_request_id.as_deref(),
    );
    let prepared_queries = prepare_transactional_queries(&queries)?;

    let (driver, params, _admitted) = tokio::select! {
        biased;
        _ = signal.notified() => {
            let result = TransactionalBatchResult {
                completed_batches: 0,
                total_batches: prepared_queries.len(),
                cancelled: true,
                rollback_error: None,
                affected_rows: None,
            };
            enforce_response_size(policy, &result)?;
            return Ok(result);
        }
        resolved = resolve_driver => resolved?,
    };

    execute_transactional_batch_with_signal(
        runtime,
        scope,
        policy,
        &driver,
        &params,
        prepared_queries,
        schema,
        batch_id,
        &signal,
    )
    .await
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn execute_transactional_batch_with_driver(
    runtime: &RuntimeContext,
    cancellation: &crate::commands::QueryCancellationState,
    scope: QueryRequestScope<'_>,
    policy: QueryResponsePolicy,
    driver: &Arc<dyn DatabaseDriver>,
    params: &crate::models::ConnectionParams,
    connection_id: &str,
    queries: Vec<String>,
    schema: Option<String>,
    batch_id: Option<String>,
    query_request_id: Option<String>,
) -> Result<TransactionalBatchResult, String> {
    let (signal, _registration) = register_transactional_cancel_signal(
        cancellation,
        scope,
        connection_id,
        query_request_id.as_deref(),
    );
    let prepared_queries = prepare_transactional_queries(&queries)?;
    execute_transactional_batch_with_signal(
        runtime,
        scope,
        policy,
        driver,
        params,
        prepared_queries,
        schema,
        batch_id,
        &signal,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn execute_transactional_batch_with_signal(
    runtime: &RuntimeContext,
    scope: QueryRequestScope<'_>,
    policy: QueryResponsePolicy,
    driver: &Arc<dyn DatabaseDriver>,
    params: &crate::models::ConnectionParams,
    prepared_queries: Vec<String>,
    schema: Option<String>,
    batch_id: Option<String>,
    signal: &TransactionalCancelSignal,
) -> Result<TransactionalBatchResult, String> {
    if params.read_only || driver.manifest().capabilities.readonly {
        return Err(
            "Connection is read-only; transactional write batches are not allowed".to_string(),
        );
    }
    if !driver.manifest().capabilities.transactional_batch {
        return Err(
            "This driver does not guarantee single-connection transactional batch execution"
                .to_string(),
        );
    }

    let progress: Option<Arc<TransactionalProgressFn>> = batch_id.map(|batch_id| {
        let events = runtime.events.clone();
        let session_id = scope.session_id;
        Arc::new(move |completed_batches, total_batches| {
            let payload = serde_json::json!({
                "batchId": batch_id,
                "completedBatches": completed_batches,
                "totalBatches": total_batches,
            });
            let _ = emit_event(
                &*events,
                session_id,
                "transactional-batch-progress",
                payload,
            );
        }) as Arc<TransactionalProgressFn>
    });

    let result = driver
        .execute_transactional_batch(
            params,
            &prepared_queries,
            schema.as_deref(),
            signal,
            progress.as_deref(),
        )
        .await?;
    enforce_response_size(policy, &result)?;
    Ok(result)
}

pub async fn explain_query_plan(
    runtime: &RuntimeContext,
    cancellation: &crate::commands::QueryCancellationState,
    scope: QueryRequestScope<'_>,
    connection_id: String,
    query: String,
    analyze: bool,
    schema: Option<String>,
    database: Option<String>,
) -> Result<ExplainQueryOutput, String> {
    // Visual EXPLAIN uses a separate driver RPC which has no protected
    // execution contract yet. Raw EXPLAIN can use the protected query path.
    super::read_only::ensure_writable(runtime, &connection_id)?;
    let sanitized_query = sanitize_user_query(&query);
    let (driver, params, _admitted) =
        driver_and_params(runtime, scope.session_id, &connection_id, database).await?;
    // One explainable statement only, read with the driver's own comment and
    // lexer rules, so a `# note` header on MySQL does not hide an explainable
    // statement and a `; DELETE …` tail never reaches the driver's EXPLAIN.
    crate::drivers::common::check_explainable_statement(
        &sanitized_query,
        &driver.manifest().capabilities,
    )?;

    let task = crate::application::access_control::spawn_in_tenant_scope(async move {
        driver
            .explain_query(&params, &sanitized_query, analyze, schema.as_deref())
            .await
    });
    let _registration = QueryTaskRegistration::new(
        cancellation,
        cancellation_slot(scope, &connection_id),
        Arc::new(task.abort_handle()),
    );
    let result = task.await;

    match result {
        Ok(result) => result,
        Err(error) if error.is_cancelled() => {
            emit_query_cancelled(runtime, scope, &connection_id);
            Err("Explain query cancelled".to_string())
        }
        Err(error) => Err(format!("Explain query task failed: {error}")),
    }
}

pub async fn count_query(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    connection_id: String,
    query: String,
    schema: Option<String>,
    query_session_id: Option<String>,
    database: Option<String>,
) -> Result<u64, String> {
    let (driver, params, _admitted) =
        driver_and_params(runtime, session_id, &connection_id, database).await?;

    let count_query = crate::drivers::common::build_count_query(&query);
    let result = if params.read_only {
        super::read_only::execute_query(
            driver.as_ref(),
            &params,
            &count_query,
            None,
            1,
            schema.as_deref(),
        )
        .await
    } else {
        match query_session_id.as_deref() {
            Some(tab_id) => {
                // Held until the count returns, so an idle rollback waits.
                let _read =
                    super::query_sessions::hold_for_read(session_id, &connection_id, tab_id)?;
                let id = super::query_sessions::key(session_id, &connection_id, tab_id);
                crate::commands::read_in_open_transaction(
                    driver.as_ref(),
                    &params,
                    &count_query,
                    None,
                    1,
                    schema.as_deref(),
                    &id,
                )
                .await
            }
            None => {
                driver
                    .execute_query(&params, &count_query, None, 1, schema.as_deref())
                    .await
            }
        }
    };
    let result = match result {
        Ok(result) => result,
        // The count would miss the tab's uncommitted rows: keep the error.
        Err(error)
            if in_open_transaction(session_id, &connection_id, query_session_id.as_deref()) =>
        {
            return Err(error)
        }
        Err(error) => {
            return count_by_reading(driver.as_ref(), &params, &query, schema.as_deref(), error)
                .await
        }
    };
    Ok(result
        .rows
        .first()
        .and_then(|row| row.first())
        .and_then(Value::as_i64)
        .map(|count| count as u64)
        .unwrap_or(0))
}

/// Whether the tab `tab_id` holds an open transaction on the connection.
fn in_open_transaction(owner: Option<Uuid>, connection_id: &str, tab_id: Option<&str>) -> bool {
    tab_id.is_some_and(|tab_id| {
        super::query_sessions::open_transactions(owner, connection_id)
            .iter()
            .any(|open| open.session_id == tab_id)
    })
}

/// Counts `query` by reading its rows once when its count failed with what
/// may be MySQL's 1060 (repeated column names) and it is a plain read.
/// Otherwise, or when the driver cannot count it, keeps `error`; a read the
/// query timeout stops returns the timeout's error.
async fn count_by_reading(
    driver: &dyn DatabaseDriver,
    params: &crate::models::ConnectionParams,
    query: &str,
    schema: Option<&str>,
    error: String,
) -> Result<u64, String> {
    if !may_count_by_reading(driver, params, query, &error).await {
        return Err(error);
    }
    driver
        .count_rows_by_reading(params, query, schema)
        .await?
        .ok_or(error)
}

/// Whether a failed count of `query` may be retried by reading its rows:
/// only a plain read whose error may be 1060. The driver checks the number.
async fn may_count_by_reading(
    driver: &dyn DatabaseDriver,
    params: &crate::models::ConnectionParams,
    query: &str,
    error: &str,
) -> bool {
    // The message can quote the query, so this is only a hint.
    error.contains("1060 (42S21)")
        && super::read_only::classify_query(driver, params, query).await == "select"
}

fn server_now_sql(capabilities: &DriverCapabilities) -> &'static str {
    match capabilities.sql_dialect {
        Some(crate::drivers::driver_trait::SqlDialect::Sqlite) => {
            "SELECT datetime('now', 'localtime')"
        }
        _ => "SELECT NOW()",
    }
}

pub async fn get_server_now(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    connection_id: String,
) -> Result<String, String> {
    let (driver, params, _admitted) =
        driver_and_params(runtime, session_id, &connection_id, None).await?;
    let query = server_now_sql(&driver.manifest().capabilities);
    let result = driver
        .execute_query(&params, query, Some(1), 1, None)
        .await?;
    result
        .rows
        .first()
        .and_then(|row| row.first())
        .map(|value| match value {
            Value::String(value) => value.clone(),
            other => other.to_string(),
        })
        .ok_or_else(|| "No timestamp returned from server".to_string())
}

pub fn cancel_query(
    cancellation: &crate::commands::QueryCancellationState,
    session_id: Option<Uuid>,
    connection_id: &str,
    query_request_id: Option<&str>,
) -> Result<(), String> {
    cancel_registered_queries(cancellation, session_id, connection_id, query_request_id)
}

pub fn cancel_transactional_batch(
    cancellation: &crate::commands::QueryCancellationState,
    session_id: Option<Uuid>,
    connection_id: &str,
    query_request_id: Option<&str>,
) -> Result<(), String> {
    let slots = matching_cancel_slots(
        &cancellation.scoped_signals,
        session_id,
        connection_id,
        query_request_id,
        false,
    );
    let signals = {
        let mut registered = cancellation
            .scoped_signals
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        slots
            .into_iter()
            .flat_map(|slot| registered.remove(&slot).unwrap_or_default())
            .collect::<Vec<_>>()
    };
    if signals.is_empty() {
        return Err("No running transactional batch found".to_string());
    }
    for signal in signals {
        signal.cancel();
    }
    Ok(())
}

fn drain_slots_with_prefix<T>(
    map: &std::sync::Mutex<std::collections::HashMap<String, Vec<T>>>,
    prefix: &str,
) -> Vec<T> {
    let mut registered = map.lock().unwrap_or_else(|error| error.into_inner());
    let slots = registered
        .keys()
        .filter(|slot| slot.starts_with(prefix))
        .cloned()
        .collect::<Vec<_>>();
    slots
        .into_iter()
        .flat_map(|slot| registered.remove(&slot).unwrap_or_default())
        .collect()
}

pub fn cancel_session_queries(
    cancellation: &crate::commands::QueryCancellationState,
    session_id: Uuid,
) {
    let prefix = format!("web-query:{session_id}:");
    for handle in drain_slots_with_prefix(&cancellation.handles, &prefix) {
        handle.abort();
    }
    for signal in drain_slots_with_prefix(&cancellation.scoped_signals, &prefix) {
        signal.cancel();
    }
}

pub(crate) fn cancel_registered_queries(
    cancellation: &crate::commands::QueryCancellationState,
    session_id: Option<Uuid>,
    connection_id: &str,
    query_request_id: Option<&str>,
) -> Result<(), String> {
    let slots =
        cancellation_slots_for_cancel(cancellation, session_id, connection_id, query_request_id);
    if slots.is_empty() {
        return Err("No running query found".to_string());
    }

    let mut handles = Vec::<Arc<AbortHandle>>::new();
    {
        let mut registered = cancellation
            .handles
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        for slot in &slots {
            handles.extend(registered.remove(slot).unwrap_or_default());
        }
    }
    if handles.is_empty() {
        return Err("No running query found".to_string());
    }
    for handle in handles {
        handle.abort();
    }
    Ok(())
}

fn response_limit(policy: QueryResponsePolicy, requested: Option<u32>) -> Option<u32> {
    match policy {
        QueryResponsePolicy::Unbounded => requested,
        QueryResponsePolicy::WebBounded => Some(
            requested
                .unwrap_or(WEB_MAX_ROWS_PER_PAGE)
                .min(WEB_MAX_ROWS_PER_PAGE),
        ),
    }
}

fn enforce_response_size<T: Serialize>(
    policy: QueryResponsePolicy,
    response: &T,
) -> Result<(), String> {
    if policy == QueryResponsePolicy::Unbounded {
        return Ok(());
    }
    let bytes = serde_json::to_vec(response).map_err(|error| error.to_string())?;
    if bytes.len() > WEB_MAX_RESPONSE_BYTES {
        return Err(format!(
            "Query response exceeds the web limit of {WEB_MAX_RESPONSE_BYTES} bytes; use pagination with at most {WEB_MAX_ROWS_PER_PAGE} rows per page"
        ));
    }
    Ok(())
}

pub(super) async fn driver_and_params(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    connection_id: &str,
    database: Option<String>,
) -> Result<
    (
        Arc<dyn DatabaseDriver>,
        crate::models::ConnectionParams,
        Option<super::query_sessions::ConnectionRun>,
    ),
    String,
> {
    let runtime = runtime.clone();
    let connection_id = connection_id.to_string();
    let resolved = runtime.clone();
    let blocking_id = connection_id.clone();
    let (_driver_id, mut params) =
        crate::application::access_control::spawn_blocking_in_tenant_scope(move || {
            crate::application::connections::resolve_saved_connection_params(
                &resolved,
                session_id,
                &blocking_id,
            )
        })
        .await
        .map_err(|error| error.to_string())??;
    // `spawn_blocking` does not carry the window scope, so the saved read-only
    // flag is still set. Apply the grant on this task, where the scope lives.
    let saved_read_only = params.read_only;
    super::read_only::apply_active_unlock(&runtime, &connection_id, &mut params);
    // Count an admitted grant before the driver lookup. Expiry and lock see
    // the request while that await runs, and the caller keeps this guard until
    // the request ends. A run registered before the grant check would instead
    // keep an already expired grant alive.
    let admitted = (saved_read_only && !params.read_only)
        .then(|| super::query_sessions::begin_connection_run(session_id, &connection_id));
    if let Some(db) = database.filter(|db| !db.is_empty()) {
        params.database = crate::models::DatabaseSelection::Single(db);
    }
    let driver = crate::drivers::registry::get_connection_driver(&params).await?;
    // Roll back and lock can remove the grant during the lookup above. The
    // driver was resolved with the old flag, so do not hand that connection out.
    if saved_read_only
        && !params.read_only
        && !super::read_only::is_allowed(&runtime, &connection_id)
    {
        return Err(super::read_only::WRITE_BLOCKED.into());
    }
    Ok((driver, params, admitted))
}

/// The task of a [`spawn_in_session`] run: the work's outcome and the
/// operation it handed back.
type SessionTask<T> = tokio::task::JoinHandle<(
    Result<T, tokio::task::JoinError>,
    Option<super::query_sessions::SessionOperation>,
)>;

/// Run `work` in its own task, and return a task that holds the run's
/// tab-session operation until the work stopped, with the handle that
/// cancels the work. Aborting a task only stops it at its next await, after
/// any call it already sent to the driver, so the operation must not end
/// before: a Commit or Rollback accepted earlier could reach the driver ahead
/// of that call. A cancelled run still hands its operation back, so the
/// caller can ask the driver what the run left.
fn spawn_in_session<T: Send + 'static>(
    session: Option<super::query_sessions::SessionOperation>,
    work: impl std::future::Future<Output = T> + Send + 'static,
) -> (SessionTask<T>, AbortHandle) {
    let mut session = session;
    if let Some(session) = session.as_mut() {
        session.mark_sent();
    }
    let work = crate::application::access_control::spawn_in_tenant_scope(work);
    let cancel = work.abort_handle();
    let task = tokio::spawn(async move {
        let held = session;
        (work.await, held)
    });
    (task, cancel)
}

/// The outcome of a [`spawn_in_session`] task, and the operation it handed
/// back. A task that panicked ended its operation itself.
fn split_held<T>(
    joined: Result<
        (
            Result<T, tokio::task::JoinError>,
            Option<super::query_sessions::SessionOperation>,
        ),
        tokio::task::JoinError,
    >,
) -> (
    Result<T, tokio::task::JoinError>,
    Option<super::query_sessions::SessionOperation>,
) {
    match joined {
        Ok((outcome, session)) => (outcome, session),
        Err(error) => (Err(error), None),
    }
}

/// Register a run in its tab session, if it has one. A run that joins an
/// open or starting Manual commit transaction runs and counts as Manual
/// commit, even when its request did not ask for it.
async fn join_tab_session(
    owner: Option<Uuid>,
    connection_id: &str,
    tab_id: Option<&str>,
    driver: &Arc<dyn DatabaseDriver>,
    params: &crate::models::ConnectionParams,
    queries: &[String],
    run: SessionRun,
) -> Result<(Option<super::query_sessions::SessionOperation>, SessionRun), String> {
    let Some(tab_id) = tab_id else {
        return Ok((None, run));
    };
    let session = super::query_sessions::register(
        owner,
        connection_id,
        tab_id,
        driver.clone(),
        run.manual_commit(),
    )?;
    let run = if session.manual_commit() && !run.manual_commit() {
        SessionRun::prepare(driver.as_ref(), params, queries, true, true).await?
    } else {
        run
    };
    Ok((Some(session), run))
}

/// End a tab-session run that returned no state (a failure, a cancellation)
/// with the state the driver still holds, or none when it cannot tell.
async fn report_held_state(
    runtime: &RuntimeContext,
    driver: &dyn DatabaseDriver,
    tab_session: Option<super::query_sessions::SessionOperation>,
    change: super::query_sessions::PendingChange,
    schema: super::schema_changes::Run,
) {
    let Some(tab_session) = tab_session else {
        return;
    };
    let in_transaction = driver.session_in_transaction(tab_session.key()).await;
    super::query_sessions::report(runtime, tab_session, in_transaction, change, schema);
}

/// Report a finished run on its tab, which settles its schema change too.
/// Without a tab nothing holds the change back, so it is announced at once.
#[allow(clippy::too_many_arguments)]
fn report_run(
    runtime: &RuntimeContext,
    owner: Option<Uuid>,
    connection_id: &str,
    tab_session: Option<super::query_sessions::SessionOperation>,
    in_transaction: bool,
    change: super::query_sessions::PendingChange,
    schema: super::schema_changes::Run,
) {
    match tab_session {
        Some(session) => {
            super::query_sessions::report(runtime, session, Some(in_transaction), change, schema)
        }
        None if schema.changed || schema.changed_before_boundary => {
            emit_schema_changed(runtime, owner, connection_id)
        }
        None => {}
    }
}

fn scoped_cancellation_slot(
    session_id: Option<Uuid>,
    connection_id: &str,
    request_id: Option<&str>,
) -> String {
    match (session_id, request_id) {
        (Some(session_id), Some(request_id)) => format!(
            "web-query:{session_id}:{}:{connection_id}:{request_id}",
            connection_id.len()
        ),
        (None, Some(request_id)) => format!(
            "desktop-query:{}:{connection_id}:{request_id}",
            connection_id.len()
        ),
        _ => connection_id.to_string(),
    }
}

fn cancellation_slot(scope: QueryRequestScope<'_>, connection_id: &str) -> String {
    scoped_cancellation_slot(scope.session_id, connection_id, scope.request_id)
}

fn matching_cancel_slots<T>(
    map: &std::sync::Mutex<std::collections::HashMap<String, Vec<T>>>,
    session_id: Option<Uuid>,
    connection_id: &str,
    query_request_id: Option<&str>,
    fallback_to_bare_connection: bool,
) -> Vec<String> {
    let Some(session_id) = session_id else {
        if let Some(request_id) = query_request_id {
            let scoped = scoped_cancellation_slot(None, connection_id, Some(request_id));
            if !fallback_to_bare_connection {
                return vec![scoped];
            }
            let has_scoped = map
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .contains_key(&scoped);
            if has_scoped {
                return vec![scoped];
            }
        }
        return vec![connection_id.to_string()];
    };
    let prefix = format!(
        "web-query:{session_id}:{}:{connection_id}:",
        connection_id.len()
    );
    if let Some(request_id) = query_request_id {
        return vec![format!("{prefix}{request_id}")];
    }
    map.lock()
        .unwrap_or_else(|error| error.into_inner())
        .keys()
        .filter(|slot| slot.starts_with(&prefix))
        .cloned()
        .collect()
}

fn cancellation_slots_for_cancel(
    state: &crate::commands::QueryCancellationState,
    session_id: Option<Uuid>,
    connection_id: &str,
    query_request_id: Option<&str>,
) -> Vec<String> {
    matching_cancel_slots(
        &state.handles,
        session_id,
        connection_id,
        query_request_id,
        true,
    )
}

pub(super) fn sanitize_user_query(query: &str) -> String {
    normalize_query_quotes(query.trim().trim_end_matches(';'))
}

fn sanitize_execution_query(query: &str, capabilities: &DriverCapabilities) -> String {
    if oracle_statements::uses_oracle_syntax(capabilities) {
        let mut query = normalize_query_quotes(query.trim());
        oracle_statements::prepare_for_execution(&mut query, capabilities);
        query
    } else {
        sanitize_user_query(query)
    }
}

fn normalize_query_quotes(query: &str) -> String {
    query
        .replace(['\u{2018}', '\u{2019}'], "'")
        .replace(['\u{201C}', '\u{201D}'], "\"")
}

fn emit_database_dropped(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    connection_id: &str,
    database: &str,
) {
    let payload = serde_json::json!({
        "connectionId": connection_id,
        "database": database,
    });
    let _ = emit_event(&*runtime.events, session_id, "database-dropped", payload);
}

/// Tells open Explorers that objects on this connection were added, renamed or
/// removed. The payload names only the connection: each client refreshes the
/// layout it shows, which it knows better than the statement does.
pub(super) fn emit_schema_changed(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    connection_id: &str,
) {
    let payload = serde_json::json!({"connectionId": connection_id});
    let _ = emit_event(&*runtime.events, session_id, "schema-changed", payload);
}

/// Whether the driver tells us if the tab's session is inside a transaction.
/// One that does not cannot hold a schema change back, see
/// `schema_changes::settles_transaction`. Asked only after a statement that
/// settles a transaction, so ordinary runs pay nothing.
async fn reports_transactions(driver: &Arc<dyn DatabaseDriver>, session: Option<&str>) -> bool {
    match session {
        Some(id) => driver.session_in_transaction(id).await.is_some(),
        None => false,
    }
}

fn emit_query_status(
    runtime: &RuntimeContext,
    scope: QueryRequestScope<'_>,
    connection_id: &str,
    status: &str,
) {
    let (Some(session_id), Some(request_id)) = (scope.session_id, scope.request_id) else {
        return;
    };
    let _ = runtime.events.emit_to(
        session_id,
        "query-status",
        serde_json::json!({
            "requestId": request_id,
            "connectionId": connection_id,
            "status": status,
        }),
    );
}

fn emit_query_cancelled(
    runtime: &RuntimeContext,
    scope: QueryRequestScope<'_>,
    connection_id: &str,
) {
    let (Some(session_id), Some(request_id)) = (scope.session_id, scope.request_id) else {
        return;
    };
    let _ = runtime.events.emit_to(
        session_id,
        "query-cancelled",
        serde_json::json!({
            "requestId": request_id,
            "connectionId": connection_id,
        }),
    );
}

fn emit_event(
    events: &dyn crate::runtime::events::RuntimeEvents,
    session_id: Option<Uuid>,
    event: &str,
    payload: Value,
) -> Result<(), String> {
    if let Some(session_id) = session_id {
        events.emit_to(session_id, event, payload)
    } else {
        events.emit(event, payload)
    }
}

fn json<T: Serialize>(value: T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|error| error.to_string())
}

#[cfg(test)]
#[path = "queries_tests.rs"]
mod tests;
