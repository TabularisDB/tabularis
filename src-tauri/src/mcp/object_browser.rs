//! The `list_schemas` and `list_objects` tools: what a connection has, without
//! running a query on it.
//!
//! A cursor carries its own position and the list it belongs to, so the server
//! keeps nothing between two pages. It grants no access: every call resolves
//! the connection again.

use super::database_scope::{accepts_database, allows_every_database};
use super::output::ToolOutputFormat;
use super::protocol::{JsonRpcError, Tool};
use super::{
    find_connection, output_format_schema, resolve_loaded_db_driver, tool_result, CallAudit,
};
use crate::application::object_catalog::{
    self, CatalogError, CatalogPage, ObjectKey, ObjectKind, Position,
};
use crate::config::AppConfig;
use crate::drivers::driver_trait::{DatabaseDriver, DriverCapabilities};
use crate::models::{ConnectionParams, DatabaseSelection, SavedConnection};
use crate::plugins::driver::fallback_database;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::sync::Arc;

#[cfg(test)]
mod tests;

pub(super) const SCHEMAS_TOOL: &str = "list_schemas";
pub(super) const OBJECTS_TOOL: &str = "list_objects";

const DEFAULT_PAGE_SIZE: usize = 100;
const MAX_PAGE_SIZE: usize = 500;

/// The list a cursor was made for. It must not continue another one.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
struct Scope {
    connection: String,
    /// The database that was read, also when the client left it out: another
    /// one can become the default between two pages.
    database: String,
    schema: Option<String>,
    /// `None` for the list of schemas.
    kind: Option<ObjectKind>,
}

#[derive(Deserialize, Serialize)]
struct Cursor {
    scope: Scope,
    after: Position,
}

/// The `page_size` and `cursor` arguments.
struct Paging {
    size: usize,
    cursor: Option<Cursor>,
}

impl Paging {
    fn from_arguments(args: &Map<String, Value>) -> Result<Self, JsonRpcError> {
        let size = match argument(args, "page_size") {
            None => DEFAULT_PAGE_SIZE,
            Some(value) => value
                .as_u64()
                .and_then(|size| usize::try_from(size).ok())
                .filter(|size| (1..=MAX_PAGE_SIZE).contains(size))
                .ok_or_else(|| {
                    invalid_params(format!(
                        "Invalid page_size: expected a whole number from 1 to {MAX_PAGE_SIZE}"
                    ))
                })?,
        };
        let cursor = string_argument(args, "cursor")?
            .map(|text| {
                URL_SAFE_NO_PAD
                    .decode(text)
                    .ok()
                    .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                    .ok_or_else(|| {
                        invalid_params("Invalid cursor: pass next_cursor as it was returned")
                    })
            })
            .transpose()?;
        Ok(Self { size, cursor })
    }

    /// Refuses a cursor of another list. Call it before the driver reads.
    fn check_scope(&self, scope: &Scope) -> Result<(), JsonRpcError> {
        if self
            .cursor
            .as_ref()
            .is_some_and(|cursor| cursor.scope != *scope)
        {
            return Err(invalid_params(
                "This cursor belongs to another list. Repeat the call without a cursor.",
            ));
        }
        Ok(())
    }

    /// Cuts the page out of `keys`, and encodes the cursor for the next one.
    fn cut(&self, scope: Scope, keys: Vec<ObjectKey>) -> (CatalogPage, Option<String>) {
        let after = self.cursor.as_ref().map(|cursor| &cursor.after);
        let mut page = object_catalog::page(keys, after, self.size);
        let next = page.next.take().map(|after| {
            let cursor = serde_json::to_vec(&Cursor { scope, after })
                .expect("serializing a cursor cannot fail");
            URL_SAFE_NO_PAD.encode(cursor)
        });
        (page, next)
    }
}

/// [`super::resolve_db_driver`], with the first selected database made explicit
/// when the client names none. A plugin without schemas would otherwise get
/// the whole selection, and may read none of it.
async fn resolve_browsed_driver(
    conn_id: &str,
    database: Option<&str>,
    config: &AppConfig,
) -> Result<(SavedConnection, ConnectionParams, Arc<dyn DatabaseDriver>), JsonRpcError> {
    let mut conn = find_connection(conn_id)?;
    if database.is_none() {
        if let DatabaseSelection::Multiple(selected) = &conn.params.database {
            let first = selected.first().cloned().unwrap_or_default();
            conn.params.database = DatabaseSelection::Single(first);
        }
    }
    resolve_loaded_db_driver(conn, conn_id, database, config).await
}

/// The database a cursor belongs to. With none selected, it is the one a plugin
/// falls back to, which can change between two pages too.
fn browsed_database(driver: &dyn DatabaseDriver, params: &ConnectionParams) -> String {
    match params.database.primary() {
        "" => fallback_database(driver.manifest().engine.as_deref(), params),
        selected => selected.to_string(),
    }
}

pub(super) async fn tool_list_schemas(
    args: &Map<String, Value>,
    config: &AppConfig,
    audit: &mut CallAudit,
    format: ToolOutputFormat,
) -> Result<Value, JsonRpcError> {
    let conn_id = connection_argument(args)?;
    audit.connection_id = Some(conn_id.to_string());
    let database = string_argument(args, "database")?;
    audit.database = database.map(str::to_string);
    let paging = Paging::from_arguments(args)?;

    let (conn, params, driver) = resolve_browsed_driver(conn_id, database, config).await?;
    audit.connection_name = Some(conn.name.clone());

    let scope = Scope {
        connection: conn.id,
        database: browsed_database(driver.as_ref(), &params),
        schema: None,
        kind: None,
    };
    paging.check_scope(&scope)?;
    let capabilities = &driver.manifest().capabilities;
    let keys = object_catalog::list_schemas(driver.as_ref(), &params)
        .await
        .map_err(|error| catalog_error(error, &params, capabilities))?;
    let (page, next_cursor) = paging.cut(scope, keys);
    audit.rows = Some(page.items.len());

    let schemas: Vec<String> = page.items.into_iter().map(|key| key.name).collect();
    tool_result(
        &json!({
            "supports_schemas": capabilities.schemas,
            "object_kinds": ObjectKind::supported(capabilities),
            "schemas": schemas,
            "total": page.total,
            "next_cursor": next_cursor,
        }),
        format,
    )
}

#[derive(Serialize)]
struct ListedObject {
    name: String,
    qualified_name: String,
    kind: ObjectKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    routine_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    signature: Option<String>,
}

pub(super) async fn tool_list_objects(
    args: &Map<String, Value>,
    config: &AppConfig,
    audit: &mut CallAudit,
    format: ToolOutputFormat,
) -> Result<Value, JsonRpcError> {
    let conn_id = connection_argument(args)?;
    audit.connection_id = Some(conn_id.to_string());
    let database = string_argument(args, "database")?;
    audit.database = database.map(str::to_string);
    let kind = string_argument(args, "kind")?.ok_or_else(|| invalid_params("Missing kind"))?;
    let kind = ObjectKind::parse(kind).ok_or_else(|| {
        invalid_params(format!(
            "Invalid kind: expected one of {}",
            kind_names(&ObjectKind::ALL)
        ))
    })?;
    let requested_schema = string_argument(args, "schema")?;
    let paging = Paging::from_arguments(args)?;

    let (conn, params, driver) = resolve_browsed_driver(conn_id, database, config).await?;
    audit.connection_name = Some(conn.name.clone());

    let capabilities = &driver.manifest().capabilities;
    let schema = object_catalog::resolve_schema(capabilities, requested_schema)
        .map_err(|error| catalog_error(error, &params, capabilities))?;
    let scope = Scope {
        connection: conn.id,
        database: browsed_database(driver.as_ref(), &params),
        schema: schema.clone(),
        kind: Some(kind),
    };
    paging.check_scope(&scope)?;
    let keys = object_catalog::list_objects(driver.as_ref(), &params, schema.as_deref(), kind)
        .await
        .map_err(|error| catalog_error(error, &params, capabilities))?;
    let (page, next_cursor) = paging.cut(scope, keys);
    audit.rows = Some(page.items.len());

    let objects: Vec<ListedObject> = page
        .items
        .into_iter()
        .map(|key| ListedObject {
            qualified_name: object_catalog::qualified_name(
                driver.as_ref(),
                schema.as_deref(),
                &key.name,
            ),
            name: key.name,
            kind,
            routine_type: key.routine_type,
            signature: key.signature,
        })
        .collect();
    tool_result(
        &json!({
            "schema": schema,
            "objects": objects,
            "total": page.total,
            "next_cursor": next_cursor,
        }),
        format,
    )
}

pub(super) fn tools(default_output_format: &str) -> [Tool; 2] {
    let connection_id =
        json!({ "type": "string", "description": "The ID or name of the connection" });
    let database = json!({ "type": "string", "description": "Database to use on a connection with several databases selected (optional, defaults to the first one)" });
    let page_size = json!({ "type": "integer", "minimum": 1, "maximum": MAX_PAGE_SIZE, "default": DEFAULT_PAGE_SIZE, "description": "Most items to return in one page" });
    let cursor = json!({ "type": "string", "description": "next_cursor of the previous page, with the other arguments unchanged. Leave out for the first page." });
    [
        Tool {
            name: SCHEMAS_TOOL.to_string(),
            description: Some("List the schemas of a connection and the kinds of objects that list_objects can list on it. A connection with supports_schemas false has no named schemas: call list_objects without a schema.".to_string()),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "connection_id": connection_id,
                    "database": database,
                    "page_size": page_size,
                    "cursor": cursor,
                    "output_format": output_format_schema(default_output_format)
                },
                "required": ["connection_id"]
            }),
        },
        Tool {
            name: OBJECTS_TOOL.to_string(),
            description: Some("List the tables, views, materialized views or routines of a connection, sorted by name. Returns names, not definitions. There are more objects while next_cursor is not null.".to_string()),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "connection_id": connection_id,
                    "kind": {
                        "type": "string",
                        "enum": ObjectKind::ALL,
                        "description": "Kind of object to list. list_schemas returns the kinds the connection supports."
                    },
                    "schema": { "type": "string", "description": "Schema name from list_schemas (defaults to 'public' for PostgreSQL). Not accepted by a connection without named schemas." },
                    "database": database,
                    "page_size": page_size,
                    "cursor": cursor,
                    "output_format": output_format_schema(default_output_format)
                },
                "required": ["connection_id", "kind"]
            }),
        },
    ]
}

/// A null argument counts as left out.
fn argument<'a>(args: &'a Map<String, Value>, name: &str) -> Option<&'a Value> {
    args.get(name).filter(|value| !value.is_null())
}

/// A blank argument counts as left out, one of another type does not: the call
/// would answer about something the client did not ask for.
fn string_argument<'a>(
    args: &'a Map<String, Value>,
    name: &str,
) -> Result<Option<&'a str>, JsonRpcError> {
    argument(args, name)
        .map(|value| {
            value
                .as_str()
                .ok_or_else(|| invalid_params(format!("Invalid {name}: expected a string")))
        })
        .transpose()
        .map(|text| text.filter(|text| !text.is_empty()))
}

fn connection_argument(args: &Map<String, Value>) -> Result<&str, JsonRpcError> {
    args.get("connection_id")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_params("Missing connection_id"))
}

fn kind_names(kinds: &[ObjectKind]) -> String {
    let names: Vec<&str> = kinds.iter().map(|kind| kind.as_str()).collect();
    names.join(", ")
}

/// The error for the client. It suggests `database` only where the connection
/// accepts it.
fn catalog_error(
    error: CatalogError,
    params: &ConnectionParams,
    capabilities: &DriverCapabilities,
) -> JsonRpcError {
    match error {
        CatalogError::UnsupportedKind(kind) => invalid_params(format!(
            "This connection does not support objects of kind '{}'. Supported kinds: {}",
            kind.as_str(),
            kind_names(&ObjectKind::supported(capabilities))
        )),
        CatalogError::SchemasNotSupported if accepts_database(capabilities) => invalid_params(
            "This connection has no named schemas. Leave out 'schema', and use 'database' to pick a database.",
        ),
        CatalogError::SchemasNotSupported => {
            invalid_params("This connection has no named schemas. Leave out 'schema'.")
        }
        CatalogError::SchemaRequired => {
            invalid_params("Missing schema. Call list_schemas for the available schemas.")
        }
        CatalogError::UnknownSchema(schema) => invalid_params(format!(
            "Schema '{schema}' was not found. Call list_schemas for the available schemas."
        )),
        CatalogError::NoDatabaseSelected => JsonRpcError {
            code: -32000,
            message: if allows_every_database(params, capabilities) {
                "This connection has no database selected. Pass 'database', or select one in Tabularis."
            } else {
                "This connection has no database selected. Select one in Tabularis."
            }
            .to_string(),
            data: None,
        },
        CatalogError::Driver(message) => JsonRpcError {
            code: -32000,
            message,
            data: None,
        },
    }
}

fn invalid_params(message: impl Into<String>) -> JsonRpcError {
    JsonRpcError {
        code: -32602,
        message: message.into(),
        data: None,
    }
}
