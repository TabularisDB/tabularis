//! Names of the schemas and objects a connection has, read through the
//! driver's metadata methods and cut into pages.
//!
//! A page starts after the last item of the one before it, not at an offset,
//! so nothing is repeated or skipped when objects are created or dropped
//! between two pages. The exception is a group of routines that the driver
//! reports with equal keys, as overloads without a signature: nothing tells
//! them apart, so dropping one between two pages can skip another.

use crate::drivers::driver_trait::{DatabaseDriver, DriverCapabilities, SqlDialect};
use crate::dump_utils::DumpDialect;
use crate::models::{ConnectionParams, RoutineInfo};
use serde::{Deserialize, Serialize};

#[cfg(test)]
mod tests;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ObjectKind {
    Table,
    View,
    MaterializedView,
    Routine,
}

impl ObjectKind {
    pub const ALL: [Self; 4] = [
        Self::Table,
        Self::View,
        Self::MaterializedView,
        Self::Routine,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Table => "table",
            Self::View => "view",
            Self::MaterializedView => "materialized_view",
            Self::Routine => "routine",
        }
    }

    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.as_str() == name)
    }

    /// Every driver lists tables; the other kinds are declared.
    pub fn is_supported(self, capabilities: &DriverCapabilities) -> bool {
        match self {
            Self::Table => true,
            Self::View => capabilities.views,
            Self::MaterializedView => capabilities.materialized_views,
            Self::Routine => capabilities.routines,
        }
    }

    pub fn supported(capabilities: &DriverCapabilities) -> Vec<Self> {
        Self::ALL
            .into_iter()
            .filter(|kind| kind.is_supported(capabilities))
            .collect()
    }
}

/// What tells two objects of one kind and schema apart. The field order is
/// the sort order.
#[derive(Clone, Debug, Default, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
pub struct ObjectKey {
    pub name: String,
    /// `FUNCTION` or `PROCEDURE`, for a routine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routine_type: Option<String>,
    /// Argument signature of a routine, if the driver reports one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
}

impl From<String> for ObjectKey {
    fn from(name: String) -> Self {
        Self {
            name,
            ..Self::default()
        }
    }
}

impl From<RoutineInfo> for ObjectKey {
    fn from(routine: RoutineInfo) -> Self {
        Self {
            name: routine.name,
            routine_type: Some(routine.routine_type),
            signature: routine.identity_args,
        }
    }
}

/// The last item of a page. `repeat` counts the equal keys before it: a driver
/// that reports overloads without a signature lists the same key twice. It is
/// a position in the group, not an identity.
#[derive(Clone, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
pub struct Position {
    pub key: ObjectKey,
    #[serde(default)]
    pub repeat: usize,
}

#[derive(Debug, Eq, PartialEq)]
pub struct CatalogPage {
    pub items: Vec<ObjectKey>,
    /// Items in the whole list, not only on this page.
    pub total: usize,
    /// Where the next page starts; `None` on the last one.
    pub next: Option<Position>,
}

/// Sorts `keys` and takes up to `size` of them, starting after `after`.
pub fn page(mut keys: Vec<ObjectKey>, after: Option<&Position>, size: usize) -> CatalogPage {
    keys.sort_unstable();
    let total = keys.len();

    let mut positions: Vec<Position> = Vec::with_capacity(total);
    for key in keys {
        let repeat = match positions.last() {
            Some(last) if last.key == key => last.repeat + 1,
            _ => 0,
        };
        positions.push(Position { key, repeat });
    }

    let start = after.map_or(0, |after| {
        positions.partition_point(|position| position <= after)
    });
    let end = start.saturating_add(size).min(total);
    let next = (start < end && end < total).then(|| positions[end - 1].clone());
    let items = positions
        .drain(start..end)
        .map(|position| position.key)
        .collect();
    CatalogPage { items, total, next }
}

#[derive(Debug, Eq, PartialEq)]
pub enum CatalogError {
    UnsupportedKind(ObjectKind),
    /// The driver has no named schemas. Such a driver may read a schema as a
    /// database name, and so reach one the connection does not select.
    SchemasNotSupported,
    SchemaRequired,
    UnknownSchema(String),
    NoDatabaseSelected,
    Driver(String),
}

/// Names of the schemas, empty for a driver without named ones.
pub async fn list_schemas(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
) -> Result<Vec<ObjectKey>, CatalogError> {
    if !driver.manifest().capabilities.schemas {
        return Ok(Vec::new());
    }
    let schemas = driver
        .get_schemas(params)
        .await
        .map_err(CatalogError::Driver)?;
    Ok(schemas.into_iter().map(ObjectKey::from).collect())
}

/// The schema to list: the requested one, else `public` on PostgreSQL. `None`
/// for a driver without named schemas.
pub fn resolve_schema(
    capabilities: &DriverCapabilities,
    requested: Option<&str>,
) -> Result<Option<String>, CatalogError> {
    match (capabilities.schemas, requested) {
        (false, None) => Ok(None),
        (false, Some(_)) => Err(CatalogError::SchemasNotSupported),
        (true, Some(schema)) => Ok(Some(schema.to_string())),
        (true, None) if capabilities.sql_dialect == Some(SqlDialect::Postgres) => {
            Ok(Some("public".to_string()))
        }
        (true, None) => Err(CatalogError::SchemaRequired),
    }
}

/// Every object of one kind in `schema`, which comes from [`resolve_schema`].
/// Anything that can't be listed is an error, so an empty list means that
/// there are no such objects.
pub async fn list_objects(
    driver: &dyn DatabaseDriver,
    params: &ConnectionParams,
    schema: Option<&str>,
    kind: ObjectKind,
) -> Result<Vec<ObjectKey>, CatalogError> {
    let capabilities = &driver.manifest().capabilities;
    if !kind.is_supported(capabilities) {
        return Err(CatalogError::UnsupportedKind(kind));
    }
    // MySQL has no current database then, and its catalog queries match nothing.
    if capabilities.sql_dialect == Some(SqlDialect::Mysql) && params.database.primary().is_empty() {
        return Err(CatalogError::NoDatabaseSelected);
    }
    // Drivers answer an unknown schema with an empty list.
    if let Some(schema) = schema {
        let schemas = driver
            .get_schemas(params)
            .await
            .map_err(CatalogError::Driver)?;
        if !schemas.iter().any(|known| known == schema) {
            return Err(CatalogError::UnknownSchema(schema.to_string()));
        }
    }

    let keys = match kind {
        ObjectKind::Table => driver
            .get_tables(params, schema)
            .await
            .map(|tables| tables.into_iter().map(|t| t.name.into()).collect()),
        ObjectKind::View => driver
            .get_views(params, schema)
            .await
            .map(|views| views.into_iter().map(|v| v.name.into()).collect()),
        ObjectKind::MaterializedView => driver
            .get_materialized_views(params, schema)
            .await
            .map(|views| views.into_iter().map(|v| v.name.into()).collect()),
        ObjectKind::Routine => driver
            .get_routines(params, schema)
            .await
            .map(|routines| routines.into_iter().map(ObjectKey::from).collect()),
    };
    keys.map_err(CatalogError::Driver)
}

/// `name` quoted for the driver, with its schema where the driver has them.
pub fn qualified_name(driver: &dyn DatabaseDriver, schema: Option<&str>, name: &str) -> String {
    let manifest = driver.manifest();
    DumpDialect::from_capabilities(&manifest.id, &manifest.capabilities).table_ref(schema, name)
}
