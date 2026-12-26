//! `start_query`, `query_status` and `cancel_query`: reads that run in the
//! background while the client goes on using the server.
//!
//! A background query passes the same checks, approval and read-only
//! enforcement as `run_query`, see [`prepare_query`] and [`approve_query`].
//! Its rows are kept as a paged result, so asking for them never runs the
//! query again. Job ids live in the memory of this process, which serves one
//! client over stdio: they mean nothing to another session.

use super::approval::QueryApproval;
use super::connection_access;
use super::output::ToolOutputFormat;
use super::protocol::{JsonRpcError, Tool};
use super::query_call::{approve_query, prepare_query, ActivityLog, PreparedQuery, QueryCall};
use super::result_pages::{self, invalid_params, PageReply, Paging, Source};
use super::{output_format_schema, tool_result, CallAudit};
use crate::application::query_jobs::{
    JobLimits, JobState, JobTicket, JobView, QueryJobs, StartRefused,
};
use crate::application::result_snapshots::ResultSnapshot;
use crate::config::{self, AppConfig};
use crate::drivers::cancellable::{Cancellable, CancellableQuery};
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::sync::OnceLock;
use std::time::Duration;
use uuid::Uuid;

#[cfg(test)]
mod tests;

pub(super) const START_TOOL: &str = "start_query";
pub(super) const STATUS_TOOL: &str = "query_status";
pub(super) const CANCEL_TOOL: &str = "cancel_query";

const READS_ONLY: &str = "start_query only runs read queries. Use run_query for this statement.";

pub(super) const LIMITS: JobLimits = JobLimits {
    active: 4,
    ended: 64,
    lifetime: Duration::from_secs(15 * 60),
    run_time: Duration::from_secs(30 * 60),
    stop_time: Duration::from_secs(15),
};

/// How long `cancel_query` waits for the database to confirm. The client can't
/// use other tools meanwhile.
const CANCEL_WAIT: Duration = Duration::from_secs(1);

/// Clients kill a server that is still there about 2 s after they asked it to
/// stop, and the tunnels and plugins are stopped after the queries.
const SHUTDOWN_WAIT: Duration = Duration::from_millis(1000);
/// For requests to stop that nobody confirms, such as the cancel notification
/// of a plugin, to leave this process.
const SHUTDOWN_FLUSH: Duration = Duration::from_millis(300);

/// A completed job only has the handle of its result.
type Jobs = QueryJobs<Source, Uuid>;

fn jobs() -> &'static Jobs {
    static JOBS: OnceLock<Jobs> = OnceLock::new();
    JOBS.get_or_init(|| QueryJobs::new(LIMITS))
}

/// Stops every query of the session before this one. Their ids stop working.
pub(super) fn forget_all() {
    jobs().forget_all();
}

/// Stops every query because the process is about to end. A query that waits
/// for approval is taken back from the app.
pub(super) async fn stop_all() {
    if !jobs().stop_all(SHUTDOWN_WAIT, SHUTDOWN_FLUSH).await {
        tokio::time::sleep(SHUTDOWN_FLUSH).await;
    }
}

pub(super) async fn tool_start_query(
    args: &Map<String, Value>,
    config: &AppConfig,
    session_id: &str,
    audit: &mut CallAudit,
    format: ToolOutputFormat,
) -> Result<Value, JsonRpcError> {
    let activity = ActivityLog::new(config, session_id);
    let call = QueryCall::from_arguments(args)?;
    let paging = Paging::for_background(args)?;
    let query = prepare_query(call, Some(READS_ONLY), config, audit).await?;

    let needs_approval = query.approval == QueryApproval::Required;
    let ticket = jobs()
        .start(query.source.clone(), needs_approval)
        .map_err(refused)?;
    let view = ticket.view().ok_or_else(unknown_job)?;
    let reply = StatusReply::new(ticket.id(), &view);

    // From here on the job writes the entry for this call, when it ends.
    let job = Job {
        query,
        paging,
        config: config.clone(),
        activity,
        audit: audit.clone(),
        ticket,
    };
    audit.unlogged = true;
    tokio::spawn(job.run());
    tool_result(&reply, format)
}

struct Job {
    query: PreparedQuery,
    paging: Paging,
    config: AppConfig,
    activity: ActivityLog,
    audit: CallAudit,
    ticket: JobTicket<Source, Uuid>,
}

impl Job {
    async fn run(mut self) {
        let outcome = self.execute().await;
        let source = &self.query.source;
        let ended = self.ticket.finish(outcome, |snapshot| {
            result_pages::keep(source.clone(), snapshot)
        });

        let audit = &mut self.audit;
        source.record(source.saved_connection().ok().as_ref(), audit);
        match ended {
            JobState::Cancelled => audit.status = "cancelled".to_string(),
            JobState::Failed(error) => audit.set_failed(&error),
            JobState::CancelUnconfirmed(reason) => audit.set_failed(&unconfirmed(&reason)),
            _ => {}
        }
        // The ticket is dropped after this, which is what a shutdown waits for.
        self.activity.write(audit);
    }

    async fn execute(&mut self) -> Result<Cancellable<ResultSnapshot>, String> {
        let cancel = self.ticket.cancel_signal();
        tokio::select! {
            biased;
            _ = cancel.notified() => return Ok(Cancellable::Stopped),
            approved = approve_query(
                &mut self.query,
                &self.config,
                &self.activity.session_id,
                &mut self.audit,
            ) => approved.map_err(|error| error.message)?,
        }
        let query = &mut self.query;
        query
            .ensure_allowed(&mut self.audit)
            .map_err(|error| error.message)?;
        let config = current_access(
            &query.source,
            "Access to the connection changed before the query ran, so it did not run.",
        )?;
        query.reloaded_readonly |= config::is_connection_readonly(&config, &query.conn.id);

        if !self.ticket.begin() {
            return Ok(Cancellable::Stopped);
        }
        let run = CancellableQuery {
            params: &query.db_params,
            query: &query.text,
            limit: Some(self.paging.rows_to_read()),
            schema: None,
            read_only: query.runs_read_only(&self.config),
        };
        let outcome = self
            .ticket
            .supervise(query.driver.execute_cancellable(run, cancel))
            .await?;
        let result = match outcome {
            Cancellable::Finished(result) => result,
            Cancellable::Stopped => return Ok(Cancellable::Stopped),
            Cancellable::Unconfirmed(reason) => return Ok(Cancellable::Unconfirmed(reason)),
        };
        current_access(
            &query.source,
            "Access to the connection changed while the query ran, so its result was discarded.",
        )?;
        self.audit.rows = Some(result.rows.len().min(self.paging.limit()));
        let snapshot = self.paging.capture(result).map_err(|error| error.message)?;
        Ok(Cancellable::Finished(snapshot))
    }
}

/// Reads the settings again and checks that MCP access is still on and the
/// client may still use the connection as it was when the query was started.
fn current_access(source: &Source, changed: &str) -> Result<AppConfig, String> {
    let config = connection_access::load_enabled_config().map_err(|error| error.message)?;
    let conn = source.saved_connection().map_err(|error| error.message)?;
    source
        .ensure_accessible(&conn, &config)
        .map_err(|_| changed.to_string())?;
    Ok(config)
}

pub(super) fn tool_query_status(
    args: &Map<String, Value>,
    config: &AppConfig,
    audit: &mut CallAudit,
    format: ToolOutputFormat,
) -> Result<Value, JsonRpcError> {
    let id = job_argument(args)?;
    let view = jobs().get(id).ok_or_else(unknown_job)?;
    let conn = view.source.saved_connection();
    view.source.record(conn.as_ref().ok(), audit);

    let mut reply = StatusReply::new(id, &view);
    let JobState::Completed(handle) = view.state else {
        reply.hide_error_unless(may_read(&view.source, config));
        audit.unlogged = true;
        return tool_result(&reply, format);
    };
    // The query is done, whatever became of its rows.
    match result_pages::open(handle, config, audit) {
        Ok(held) => {
            let page = result_pages::page_reply(Some((handle, &held)), &held.snapshot, 1, audit)?;
            reply.page = Some(page);
            tool_result(&reply, format)
        }
        Err(error) => {
            audit.set_failed(&error.message);
            reply.result_error = Some(error.message);
            tool_result(&reply, format)
        }
    }
}

pub(super) async fn tool_cancel_query(
    args: &Map<String, Value>,
    config: &AppConfig,
    audit: &mut CallAudit,
    format: ToolOutputFormat,
) -> Result<Value, JsonRpcError> {
    let id = job_argument(args)?;
    let before = jobs().cancel(id).ok_or_else(unknown_job)?;
    let conn = before.source.saved_connection();
    before.source.record(conn.as_ref().ok(), audit);

    let view = jobs().ended(id, CANCEL_WAIT).await.unwrap_or(before);
    let mut reply = StatusReply::new(id, &view);
    reply.hide_error_unless(may_read(&view.source, config));
    if matches!(view.state, JobState::Completed(_)) {
        reply.message = Some(
            "The query finished before it could be cancelled. query_status returns its result."
                .to_string(),
        );
    }
    tool_result(&reply, format)
}

fn may_read(source: &Source, config: &AppConfig) -> bool {
    source
        .saved_connection()
        .is_ok_and(|conn| source.ensure_accessible(&conn, config).is_ok())
}

#[derive(Serialize)]
struct StatusReply<'a> {
    job_id: String,
    state: &'static str,
    elapsed_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    /// Why a completed query has no rows to show any more.
    #[serde(skip_serializing_if = "Option::is_none")]
    result_error: Option<String>,
    #[serde(flatten)]
    page: Option<PageReply<'a>>,
}

impl StatusReply<'_> {
    fn new(id: Uuid, view: &JobView<Source, Uuid>) -> Self {
        let message = |text: &str| Some(text.to_string());
        let (state, message, error) = match &view.state {
            JobState::WaitingForApproval => (
                "waiting_for_approval",
                message("The user has to approve this query in Tabularis."),
                None,
            ),
            JobState::Running => ("running", None, None),
            JobState::CancelRequested => (
                "cancel_requested",
                message("The query was asked to stop. It may still be running."),
                None,
            ),
            JobState::Completed(_) => ("completed", None, None),
            JobState::Failed(error) => ("failed", None, Some(error.clone())),
            JobState::Cancelled => ("cancelled", None, None),
            JobState::CancelUnconfirmed(reason) => {
                ("cancel_unconfirmed", None, Some(unconfirmed(reason)))
            }
        };
        Self {
            job_id: id.to_string(),
            state,
            elapsed_ms: view.elapsed.as_millis() as u64,
            message,
            error,
            result_error: None,
            page: None,
        }
    }

    /// Database errors can quote data, so they need the access rows need.
    fn hide_error_unless(&mut self, allowed: bool) {
        if !allowed && self.error.is_some() {
            self.error = Some("Not shown, because access to the connection changed.".to_string());
        }
    }
}

fn unconfirmed(reason: &str) -> String {
    format!("Cancel requested, not confirmed: {reason}. The query may still be running.")
}

fn job_argument(args: &Map<String, Value>) -> Result<Uuid, JsonRpcError> {
    let id = args
        .get("job_id")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params("Missing job_id"))?;
    Uuid::parse_str(id).map_err(|_| unknown_job())
}

fn unknown_job() -> JsonRpcError {
    invalid_params(format!(
        "Unknown job. A job_id comes from {START_TOOL}, only works in the session that started \
         it, and expires {} minutes after the query ended.",
        LIMITS.lifetime.as_secs() / 60
    ))
}

fn refused(reason: StartRefused) -> JsonRpcError {
    JsonRpcError {
        code: -32000,
        message: match reason {
            StartRefused::TooMany => format!(
                "{} background queries are already waiting or running. Wait for one to end, or \
                 stop one with {CANCEL_TOOL}.",
                LIMITS.active
            ),
            StartRefused::Closing => "The server is shutting down.".to_string(),
        },
        data: None,
    }
}

pub(super) fn tools(default_output_format: &str) -> [Tool; 3] {
    let job_schema = || {
        json!({
            "type": "object",
            "properties": {
                "job_id": { "type": "string", "description": "The job_id returned by start_query" },
                "output_format": output_format_schema(default_output_format)
            },
            "required": ["job_id"]
        })
    };
    [
        Tool {
            name: START_TOOL.to_string(),
            description: Some(format!("Start a read query in the background and return a job_id at once, for queries that take long. Other tools work while it runs. Follow it with query_status and stop it with cancel_query. Up to {} run at a time, for up to {} minutes each. Writes are refused: use run_query for them.", LIMITS.active, LIMITS.run_time.as_secs() / 60)),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "connection_id": { "type": "string", "description": "The connection ID or name" },
                    "query": { "type": "string", "description": "The read query to run" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": result_pages::MAX_SNAPSHOT_ROWS, "description": "Maximum rows to keep (default: 100)" },
                    "page_size": { "type": "integer", "minimum": 1, "maximum": result_pages::MAX_PAGE_ROWS, "description": "Rows per page of the result (default: 100)" },
                    "database": { "type": "string", "description": "Optional database name to query. Defaults to the connection's configured primary database." },
                    "output_format": output_format_schema(default_output_format)
                },
                "required": ["connection_id", "query"]
            }),
        },
        Tool {
            name: STATUS_TOOL.to_string(),
            description: Some("Get the state of a query started with start_query: waiting_for_approval, running, cancel_requested, completed, failed, cancelled or cancel_unconfirmed. A completed query comes with the first page of its rows and a handle; read more pages with fetch_result_page. This never runs the query again.".to_string()),
            input_schema: job_schema(),
        },
        Tool {
            name: CANCEL_TOOL.to_string(),
            description: Some("Stop a query started with start_query. The state is cancelled only when the query never started or the database confirmed that it stopped. With cancel_unconfirmed it may still be running, because its driver can't confirm. A query that finished first stays completed.".to_string()),
            input_schema: job_schema(),
        },
    ]
}
