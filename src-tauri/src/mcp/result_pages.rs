//! Paged `run_query` results: the `page_size` argument, and the tools that
//! read more pages of a result or close it.
//!
//! The rows stay in the memory of this process, which serves one client over
//! stdio, so a handle means nothing to another session and nothing outlives
//! this one. They must not reach stderr either, which clients save to files:
//! see [`log_text`].

use super::approval::{query_approval, QueryApproval};
use super::output::ToolOutputFormat;
use super::protocol::{JsonRpcError, JsonRpcRequest, JsonRpcResponse, Tool};
use super::{
    background_queries, connection_access, find_connection, output_format_schema, tool_result,
    CallAudit,
};
use crate::application::result_snapshots::{
    CaptureLimits, Ended, HandleError, HeldSnapshot, ResultPage, ResultSnapshot, SnapshotStore,
    StoreLimits, TooManyColumns,
};
use crate::config::AppConfig;
use crate::models::{ConnectionParams, QueryResult, SavedConnection};
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::borrow::Cow;
use std::sync::OnceLock;
use std::time::Duration;
use uuid::Uuid;

#[cfg(test)]
mod tests;

pub(super) const FETCH_TOOL: &str = "fetch_result_page";
pub(super) const CLOSE_TOOL: &str = "close_result";

/// Same default as `run_query` without paging.
const DEFAULT_LIMIT: usize = 100;
/// A page has no place for affected rows, and a write must not run just to
/// find that out.
pub(super) const READS_ONLY: &str =
    "page_size only works with read queries. Run this statement without it.";
pub(super) const MAX_PAGE_ROWS: usize = 1_000;
pub(super) const MAX_SNAPSHOT_ROWS: usize = 10_000;
const MAX_PAGE_BYTES: usize = 256 * 1024;
const MAX_SNAPSHOT_BYTES: usize = 16 * 1024 * 1024;
const STORE_LIMITS: StoreLimits = StoreLimits {
    snapshots: 8,
    retained_bytes: 64 * 1024 * 1024,
    lifetime: Duration::from_secs(15 * 60),
};

/// Background results have room of their own, so they never push out what
/// `run_query` returned. There is a slot for every job that can still answer.
const BACKGROUND_LIMITS: StoreLimits = StoreLimits {
    snapshots: background_queries::LIMITS.ended,
    ..STORE_LIMITS
};

fn results() -> &'static SnapshotStore<Source> {
    static RESULTS: OnceLock<SnapshotStore<Source>> = OnceLock::new();
    RESULTS.get_or_init(|| SnapshotStore::new(STORE_LIMITS))
}

fn background_results() -> &'static SnapshotStore<Source> {
    static RESULTS: OnceLock<SnapshotStore<Source>> = OnceLock::new();
    RESULTS.get_or_init(|| SnapshotStore::new(BACKGROUND_LIMITS))
}

/// The store that issued `handle`, also if its result is gone by now.
fn store_of(handle: Uuid) -> &'static SnapshotStore<Source> {
    match results().get(handle) {
        Err(HandleError::Unknown) => background_results(),
        _ => results(),
    }
}

/// Where a snapshot was read, to check on every fetch that the client may
/// still read it.
#[derive(Clone)]
pub(super) struct Source {
    connection_id: String,
    connection_name: String,
    /// The connection as saved on disk when the query ran.
    params: ConnectionParams,
    /// The approval a read needed then, by the connection's own mode or the
    /// global one.
    approval: QueryApproval,
    /// Database the caller picked, if any.
    database: Option<String>,
}

impl Source {
    /// `conn` is the connection as read before its secrets were added.
    pub(super) fn new(conn: &SavedConnection, database: Option<&str>, config: &AppConfig) -> Self {
        Self {
            connection_id: conn.id.clone(),
            connection_name: conn.name.clone(),
            params: conn.params.clone(),
            approval: read_approval(conn, config),
            database: database.map(str::to_string),
        }
    }

    /// `conn` is the connection as saved now, which may have a new name.
    pub(super) fn record(&self, conn: Option<&SavedConnection>, audit: &mut CallAudit) {
        let name = conn
            .filter(|conn| conn.id == self.connection_id)
            .map_or(&self.connection_name, |conn| &conn.name);
        audit.connection_id = Some(self.connection_id.clone());
        audit.connection_name = Some(name.clone());
        audit.database = self.database.clone();
    }

    pub(super) fn saved_connection(&self) -> Result<SavedConnection, JsonRpcError> {
        find_connection(&self.connection_id)
    }

    /// The connection must still exist, be enabled for MCP and have the
    /// settings the query ran with. Those include the selected databases, so
    /// one that was removed from the selection can't be read any more. An
    /// edited host or login may point to other data: that needs a new query.
    /// So does another approval mode, whether it was changed on the connection
    /// or globally.
    pub(super) fn ensure_accessible(
        &self,
        conn: &SavedConnection,
        config: &AppConfig,
    ) -> Result<(), JsonRpcError> {
        connection_access::ensure_connection_enabled(conn, config, &self.connection_id)?;
        if conn.id != self.connection_id
            || conn.managed_by.is_some()
            || conn.params != self.params
            || read_approval(conn, config) != self.approval
        {
            return Err(handle_error(HandleError::Ended(Ended::Revoked)));
        }
        Ok(())
    }
}

fn read_approval(conn: &SavedConnection, config: &AppConfig) -> QueryApproval {
    query_approval(
        config.mcp_approval_mode.as_deref(),
        conn.params.mcp_approval_mode.flatten(),
        "select",
    )
}

/// A `run_query` call with `page_size`, or a background query.
#[derive(Debug)]
pub(super) struct Paging {
    page_size: usize,
    limit: usize,
}

impl Paging {
    pub(super) fn from_arguments(args: &Map<String, Value>) -> Result<Option<Self>, JsonRpcError> {
        let Some(page_size) = count_argument(args, "page_size", MAX_PAGE_ROWS)? else {
            return Ok(None);
        };
        let limit = count_argument(args, "limit", MAX_SNAPSHOT_ROWS)?.unwrap_or(DEFAULT_LIMIT);
        Ok(Some(Self { page_size, limit }))
    }

    /// The result of a background query is always read in pages.
    pub(super) fn for_background(args: &Map<String, Value>) -> Result<Self, JsonRpcError> {
        Ok(Self {
            page_size: count_argument(args, "page_size", MAX_PAGE_ROWS)?.unwrap_or(DEFAULT_LIMIT),
            limit: count_argument(args, "limit", MAX_SNAPSHOT_ROWS)?.unwrap_or(DEFAULT_LIMIT),
        })
    }

    /// Rows to ask the driver for: one more than the limit tells a result cut
    /// off by it from one that ends there, whatever the driver reports.
    pub(super) fn rows_to_read(&self) -> u32 {
        self.limit as u32 + 1
    }

    pub(super) fn limit(&self) -> usize {
        self.limit
    }

    pub(super) fn capture(&self, result: QueryResult) -> Result<ResultSnapshot, JsonRpcError> {
        let limits = CaptureLimits {
            rows: self.limit,
            page_rows: self.page_size,
            page_bytes: MAX_PAGE_BYTES,
            retained_bytes: MAX_SNAPSHOT_BYTES,
        };
        ResultSnapshot::capture(result, &limits).map_err(|TooManyColumns| JsonRpcError {
            code: -32000,
            message: "The result has too many columns to page. Select fewer columns.".to_string(),
            data: None,
        })
    }

    /// Answers with the first page, and keeps the rows if there are more.
    pub(super) fn first_page(
        &self,
        source: Source,
        result: QueryResult,
        audit: &mut CallAudit,
        format: ToolOutputFormat,
    ) -> Result<Value, JsonRpcError> {
        let snapshot = self.capture(result)?;
        if snapshot.total_pages() == 1 {
            return tool_result(&page_reply(None, &snapshot, 1, audit)?, format);
        }
        let (handle, held) = results().insert(source, snapshot);
        let reply = page_reply(Some((handle, &held)), &held.snapshot, 1, audit)?;
        tool_result(&reply, format)
    }
}

/// Keeps the result of a background query and returns its handle.
pub(super) fn keep(source: Source, snapshot: ResultSnapshot) -> Uuid {
    background_results().insert(source, snapshot).0
}

/// Text of a page reply. The handle comes first, next to what it is good for.
#[derive(Serialize)]
pub(super) struct PageReply<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    handle: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expires_in_seconds: Option<u64>,
    #[serde(flatten)]
    page: ResultPage<'a>,
}

pub(super) fn page_reply<'a>(
    held: Option<(Uuid, &HeldSnapshot<Source>)>,
    snapshot: &'a ResultSnapshot,
    number: usize,
    audit: &mut CallAudit,
) -> Result<PageReply<'a>, JsonRpcError> {
    let page = snapshot.page(number).ok_or_else(|| {
        invalid_params(format!(
            "Page {number} does not exist: this result has {} pages.",
            snapshot.total_pages()
        ))
    })?;
    audit.rows = Some(page.rows.len());
    Ok(PageReply {
        handle: held.map(|(handle, _)| handle.to_string()),
        expires_in_seconds: held.map(|(_, held)| held.expires_in().as_secs()),
        page,
    })
}

/// The result behind `handle`, if the client may still read it.
pub(super) fn open(
    handle: Uuid,
    config: &AppConfig,
    audit: &mut CallAudit,
) -> Result<HeldSnapshot<Source>, JsonRpcError> {
    let store = store_of(handle);
    let held = store.get(handle).map_err(handle_error)?;
    let conn = held.source.saved_connection();
    held.source.record(conn.as_ref().ok(), audit);
    if let Err(error) = conn.and_then(|conn| held.source.ensure_accessible(&conn, config)) {
        // Gone for good: giving access back does not bring old rows back.
        let _ = store.end(handle, Ended::Revoked);
        return Err(error);
    }
    Ok(held)
}

pub(super) fn tool_fetch_result_page(
    args: &Map<String, Value>,
    config: &AppConfig,
    audit: &mut CallAudit,
    format: ToolOutputFormat,
) -> Result<Value, JsonRpcError> {
    let handle = handle_argument(args)?;
    let number =
        count_argument(args, "page", usize::MAX)?.ok_or_else(|| invalid_params("Missing page"))?;

    let held = open(handle, config, audit)?;
    let reply = page_reply(Some((handle, &held)), &held.snapshot, number, audit)?;
    tool_result(&reply, format)
}

pub(super) fn tool_close_result(
    args: &Map<String, Value>,
    audit: &mut CallAudit,
    format: ToolOutputFormat,
) -> Result<Value, JsonRpcError> {
    let handle = handle_argument(args)?;
    let held = store_of(handle)
        .end(handle, Ended::Closed)
        .map_err(handle_error)?;
    let conn = held.source.saved_connection().ok();
    held.source.record(conn.as_ref(), audit);
    tool_result(&json!({ "closed": true }), format)
}

/// Releases every result, when the client disconnects or starts over.
pub(super) fn release_all() {
    results().clear();
    background_results().clear();
}

pub(super) fn tools(default_output_format: &str) -> [Tool; 2] {
    [
        Tool {
            name: FETCH_TOOL.to_string(),
            description: Some("Read a page of a result that run_query or query_status returned with a handle. The rows come from that execution: the query does not run again, and the same page always has the same rows.".to_string()),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "handle": { "type": "string", "description": "The handle returned by run_query or query_status" },
                    "page": { "type": "integer", "minimum": 1, "description": "Page number, starting at 1 (the page that came with the handle)" },
                    "output_format": output_format_schema(default_output_format)
                },
                "required": ["handle", "page"]
            }),
        },
        Tool {
            name: CLOSE_TOOL.to_string(),
            description: Some("Release a paged result that is no longer needed. Results are also released when they expire and when the session ends.".to_string()),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "handle": { "type": "string", "description": "The handle returned by run_query or query_status" },
                    "output_format": output_format_schema(default_output_format)
                },
                "required": ["handle"]
            }),
        },
    ]
}

/// The tool `request` calls, if its result can hold a page of rows, or a
/// database error that quotes them.
pub(super) fn paged_tool(request: &JsonRpcRequest) -> Option<&'static str> {
    if request.method != "tools/call" {
        return None;
    }
    let params = request.params.as_ref()?;
    match params["name"].as_str()? {
        FETCH_TOOL => Some(FETCH_TOOL),
        background_queries::STATUS_TOOL => Some(background_queries::STATUS_TOOL),
        background_queries::CANCEL_TOOL => Some(background_queries::CANCEL_TOOL),
        "run_query" if !params["arguments"]["page_size"].is_null() => Some("run_query"),
        _ => None,
    }
}

/// What to write to stderr for `response`, which is `json` on the wire: the
/// response itself, or only its size when it carries a page of rows.
pub(super) fn log_text<'a>(
    paged_tool: Option<&str>,
    response: &JsonRpcResponse,
    json: &'a str,
) -> Cow<'a, str> {
    match paged_tool {
        Some(tool) if response.result.is_some() => {
            format!("{tool} page ({} bytes)", json.len()).into()
        }
        _ => json.into(),
    }
}

fn handle_argument(args: &Map<String, Value>) -> Result<Uuid, JsonRpcError> {
    let handle = args
        .get("handle")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params("Missing handle"))?;
    Uuid::parse_str(handle).map_err(|_| handle_error(HandleError::Unknown))
}

/// A whole number from 1 to `max`. A null argument counts as left out.
fn count_argument(
    args: &Map<String, Value>,
    name: &str,
    max: usize,
) -> Result<Option<usize>, JsonRpcError> {
    let Some(value) = args.get(name).filter(|value| !value.is_null()) else {
        return Ok(None);
    };
    value
        .as_u64()
        .and_then(|count| usize::try_from(count).ok())
        .filter(|count| (1..=max).contains(count))
        .map(Some)
        .ok_or_else(|| {
            invalid_params(if max == usize::MAX {
                format!("Invalid {name}: expected a whole number from 1")
            } else {
                format!(
                    "Invalid {name} for a paged result: expected a whole number from 1 to {max}"
                )
            })
        })
}

fn handle_error(error: HandleError) -> JsonRpcError {
    let reason = match error {
        HandleError::Unknown => {
            return invalid_params(
                "Unknown result handle. A handle comes from run_query with page_size or from query_status, and only works in the session that created it.",
            )
        }
        HandleError::Ended(Ended::Closed) => "This result was closed",
        HandleError::Ended(Ended::Expired) => "This result has expired",
        HandleError::Ended(Ended::Evicted) => "This result was released to make room for newer ones",
        HandleError::Ended(Ended::Revoked) => {
            "This result was released because access to its connection changed"
        }
    };
    JsonRpcError {
        code: -32000,
        message: format!("{reason}. Run the query again if you still need it."),
        data: None,
    }
}

pub(super) fn invalid_params(message: impl Into<String>) -> JsonRpcError {
    JsonRpcError {
        code: -32602,
        message: message.into(),
        data: None,
    }
}
