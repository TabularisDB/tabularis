use std::collections::HashSet;

use futures::future::join_all;
use serde::Deserialize;

use crate::drivers::common::quote_identifier;
use crate::drivers::driver_trait::DatabaseDriver;
use crate::models::{AiSchemaContext, ConnectionParams, ForeignKey, TableSchema};

pub const DEFAULT_MAX_TABLES: usize = 20;
const MAX_ALLOWED_TABLES: usize = 100;
const MAX_REFERENCES: usize = 1000;
const MAX_OTHER_SCHEMAS: usize = 4;

/// An identifier found in the SQL a request is about, with the qualifier
/// written before it. It can be a column or an alias: only the names that
/// exist in the database count.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SchemaReference {
    pub schema: Option<String>,
    pub name: String,
}

/// A table of a schema other than the one the request runs in.
pub struct OtherSchemaTable {
    pub schema: String,
    pub table: TableSchema,
}

#[derive(Clone, Copy)]
enum RelationKind {
    Table,
    View,
    MaterializedView,
}

/// Builds a bounded schema context from the common driver metadata API.
/// Plugin drivers inherit this behavior automatically through `RpcDriver`.
pub async fn load_from_driver<D: DatabaseDriver + ?Sized>(
    driver: &D,
    params: &ConnectionParams,
    schema: Option<&str>,
    max_tables: usize,
) -> Result<AiSchemaContext, String> {
    let tables = driver.get_tables(params, schema).await?;
    let total_table_count = tables.len();
    let limit = max_tables.clamp(1, MAX_ALLOWED_TABLES);

    let table_loads = tables.into_iter().take(limit).map(|table| async move {
        let (columns, foreign_keys) = tokio::join!(
            driver.get_columns(params, &table.name, schema),
            driver.get_foreign_keys(params, &table.name, schema),
        );

        Ok::<TableSchema, String>(TableSchema {
            name: table.name,
            columns: columns?,
            // Relationships enrich join generation, but a driver that cannot
            // expose them should still provide useful table/column context.
            foreign_keys: foreign_keys.unwrap_or_default(),
        })
    });

    let tables = join_all(table_loads)
        .await
        .into_iter()
        .collect::<Result<Vec<_>, _>>()?;

    Ok(AiSchemaContext {
        tables,
        total_table_count,
    })
}

/// Moves the tables and views named in `references` to the front of `context`,
/// loading the ones the driver left out, and returns those of other schemas.
///
/// A driver describes the first tables of a schema and no views, so in a large
/// schema the tables of the SQL being edited can be missing. This runs on the
/// standard metadata methods, on top of whatever context the driver returned,
/// so plugins need no change. A relation that cannot be read is left out.
pub async fn add_referenced<D: DatabaseDriver + ?Sized>(
    driver: &D,
    params: &ConnectionParams,
    schema: Option<&str>,
    max_tables: usize,
    references: &[SchemaReference],
    context: &mut AiSchemaContext,
) -> Vec<OtherSchemaTable> {
    let references = &references[..references.len().min(MAX_REFERENCES)];
    if references.is_empty() {
        return Vec::new();
    }
    let names: HashSet<String> = references.iter().map(|r| r.name.to_lowercase()).collect();
    let shown: HashSet<String> = context
        .tables
        .iter()
        .map(|table| table.name.to_lowercase())
        .collect();
    let missing: HashSet<String> = names.difference(&shown).cloned().collect();
    let all_tables_shown = context.total_table_count <= context.tables.len();
    let (relations, other_schemas) = tokio::join!(
        find_relations(driver, params, schema, &missing, !all_tables_shown),
        find_in_other_schemas(driver, params, schema, references),
    );

    let other_tables: Vec<OtherSchemaTable> = join_all(
        other_schemas
            .iter()
            .flat_map(|(schema, relations)| relations.iter().map(move |r| (schema, r)))
            .take(max_tables)
            .map(|(schema, relation)| async move {
                describe(driver, params, Some(schema), relation)
                    .await
                    .map(|table| OtherSchemaTable {
                        schema: schema.clone(),
                        table,
                    })
            }),
    )
    .await
    .into_iter()
    .flatten()
    .collect();

    let loaded = join_all(
        relations
            .iter()
            .take(max_tables)
            .map(|relation| async move {
                let table = describe(driver, params, schema, relation).await?;
                Some((matches!(relation.1, RelationKind::Table), table))
            }),
    )
    .await;
    // `total_table_count` counts the base tables; views come on top of them.
    let mut tables = Vec::new();
    for (is_table, table) in loaded.into_iter().flatten() {
        context.total_table_count += usize::from(!is_table);
        tables.push(table);
    }
    let (named, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut context.tables)
        .into_iter()
        .partition(|table| names.contains(&table.name.to_lowercase()));
    tables.extend(named);
    tables.extend(rest);
    tables.truncate(max_tables.saturating_sub(other_tables.len()));
    context.tables = tables;
    other_tables
}

type Relation = (String, RelationKind);

/// The relations of `schema` whose name is in `names` (lowercase).
async fn find_relations<D: DatabaseDriver + ?Sized>(
    driver: &D,
    params: &ConnectionParams,
    schema: Option<&str>,
    names: &HashSet<String>,
    include_tables: bool,
) -> Vec<Relation> {
    if names.is_empty() {
        return Vec::new();
    }
    let capabilities = &driver.manifest().capabilities;
    let (tables, views, materialized_views) = tokio::join!(
        async {
            match include_tables {
                true => driver.get_tables(params, schema).await.unwrap_or_default(),
                false => Vec::new(),
            }
        },
        async {
            match capabilities.views {
                true => driver.get_views(params, schema).await.unwrap_or_default(),
                false => Vec::new(),
            }
        },
        async {
            match capabilities.materialized_views {
                true => driver
                    .get_materialized_views(params, schema)
                    .await
                    .unwrap_or_default(),
                false => Vec::new(),
            }
        },
    );
    let tables = tables.into_iter().map(|t| (t.name, RelationKind::Table));
    let views = views.into_iter().map(|v| (v.name, RelationKind::View));
    let materialized_views = materialized_views
        .into_iter()
        .map(|v| (v.name, RelationKind::MaterializedView));
    tables
        .chain(views)
        .chain(materialized_views)
        .filter(|(name, _)| names.contains(&name.to_lowercase()))
        .collect()
}

/// `a.b` can be a table alias and a column, so a qualifier only counts when the
/// connection has a schema of that name.
async fn find_in_other_schemas<D: DatabaseDriver + ?Sized>(
    driver: &D,
    params: &ConnectionParams,
    current: Option<&str>,
    references: &[SchemaReference],
) -> Vec<(String, Vec<Relation>)> {
    let current = current.map(str::to_lowercase);
    let mut names = std::collections::HashMap::<String, HashSet<String>>::new();
    for reference in references {
        if let Some(schema) = reference.schema.as_deref().map(str::to_lowercase) {
            if Some(&schema) != current.as_ref() {
                names
                    .entry(schema)
                    .or_default()
                    .insert(reference.name.to_lowercase());
            }
        }
    }
    if names.is_empty() || !driver.manifest().capabilities.schemas {
        return Vec::new();
    }
    let schemas = driver.get_schemas(params).await.unwrap_or_default();
    join_all(
        schemas
            .into_iter()
            .filter_map(|schema| Some((names.get(&schema.to_lowercase())?, schema)))
            .take(MAX_OTHER_SCHEMAS)
            .map(|(names, schema)| async move {
                let relations = find_relations(driver, params, Some(&schema), names, true).await;
                (schema, relations)
            }),
    )
    .await
}

async fn describe<D: DatabaseDriver + ?Sized>(
    driver: &D,
    params: &ConnectionParams,
    schema: Option<&str>,
    (name, kind): &Relation,
) -> Option<TableSchema> {
    let (columns, foreign_keys) = match kind {
        RelationKind::Table => tokio::join!(
            driver.get_columns(params, name, schema),
            driver.get_foreign_keys(params, name, schema),
        ),
        RelationKind::View => (
            driver.get_view_columns(params, name, schema).await,
            Ok(Vec::new()),
        ),
        RelationKind::MaterializedView => (
            driver
                .get_materialized_view_columns(params, name, schema)
                .await,
            Ok(Vec::new()),
        ),
    };
    match columns {
        Ok(columns) => Some(TableSchema {
            name: name.clone(),
            columns,
            foreign_keys: foreign_keys.unwrap_or_default(),
        }),
        Err(error) => {
            log::warn!("AI context: could not describe a referenced table: {error}");
            None
        }
    }
}

/// Renders driver-provided metadata into the stable prompt format shared by
/// every AI provider. Drivers never control the surrounding system prompt.
pub fn format_for_prompt(
    context: &AiSchemaContext,
    other_schemas: &[OtherSchemaTable],
    identifier_quote: &str,
    schema: Option<&str>,
) -> String {
    let quote = if identifier_quote.is_empty() {
        "\""
    } else {
        identifier_quote
    };
    let mut lines = Vec::new();

    for OtherSchemaTable { schema, table } in other_schemas {
        push_table(
            &mut lines,
            format!(
                "{}.{}",
                quote_identifier(schema, quote),
                quote_identifier(&table.name, quote)
            ),
            table,
            Some(schema),
        );
    }
    for table in &context.tables {
        push_table(
            &mut lines,
            quote_identifier(&table.name, quote),
            table,
            schema,
        );
    }

    let omitted = context
        .total_table_count
        .saturating_sub(context.tables.len());
    if omitted > 0 {
        lines.push(format!("... and {omitted} more tables (not shown)"));
    }

    lines.join("\n")
}

fn push_table(lines: &mut Vec<String>, name: String, table: &TableSchema, schema: Option<&str>) {
    lines.push(format!("Table: {name}"));
    for column in &table.columns {
        let mut description = format!("  - {} {}", column.name, column.data_type);
        if column.is_pk {
            description.push_str(" PK");
        }
        if !column.is_nullable {
            description.push_str(" NOT NULL");
        }
        if let Some(default) = &column.default_value {
            description.push_str(&format!(" DEFAULT {default}"));
        }
        lines.push(description);
    }
    for foreign_key in &table.foreign_keys {
        lines.push(format!(
            "  FK: {} -> {}.{}",
            foreign_key.column_name,
            referenced_table(foreign_key, schema),
            foreign_key.ref_column
        ));
    }
}

/// The referenced table, qualified when it lives in another schema or database.
fn referenced_table(foreign_key: &ForeignKey, schema: Option<&str>) -> String {
    match foreign_key.ref_schema.as_deref() {
        Some(ref_schema) if !ref_schema.is_empty() && Some(ref_schema) != schema => {
            format!("{ref_schema}.{}", foreign_key.ref_table)
        }
        _ => foreign_key.ref_table.clone(),
    }
}
