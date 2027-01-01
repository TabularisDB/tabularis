use crate::drivers::driver_trait::DatabaseDriver;
use crate::models::{
    ConnectionParams, ForeignKey, Index, RoutineInfo, TableColumn, TableInfo, TableSchema,
    TriggerInfo, ViewInfo,
};
use crate::runtime::RuntimeContext;
use serde::Serialize;
use serde_json::Value;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug)]
pub enum MetadataCommand {
    GetConnectionMetadata {
        connection_id: String,
    },
    GetAvailableDatabases {
        connection_id: String,
    },
    GetSchemas {
        connection_id: String,
        database: Option<String>,
    },
    GetTables {
        connection_id: String,
        schema: Option<String>,
        database: Option<String>,
    },
    GetColumns {
        connection_id: String,
        table_name: String,
        schema: Option<String>,
        database: Option<String>,
    },
    GetApproximateRowCount {
        connection_id: String,
        table_name: String,
        schema: Option<String>,
        database: Option<String>,
    },
    GetForeignKeys {
        connection_id: String,
        table_name: String,
        schema: Option<String>,
        database: Option<String>,
    },
    GetIndexes {
        connection_id: String,
        table_name: String,
        schema: Option<String>,
        database: Option<String>,
    },
    GetViews {
        connection_id: String,
        schema: Option<String>,
        database: Option<String>,
    },
    GetViewColumns {
        connection_id: String,
        view_name: String,
        schema: Option<String>,
        database: Option<String>,
    },
    GetMaterializedViews {
        connection_id: String,
        schema: Option<String>,
        database: Option<String>,
    },
    GetMaterializedViewColumns {
        connection_id: String,
        view_name: String,
        schema: Option<String>,
        database: Option<String>,
    },
    GetMaterializedViewDefinition {
        connection_id: String,
        view_name: String,
        schema: Option<String>,
        database: Option<String>,
    },
    GetRoutines {
        connection_id: String,
        schema: Option<String>,
        database: Option<String>,
    },
    GetTriggers {
        connection_id: String,
        schema: Option<String>,
        database: Option<String>,
    },
    GetSchemaSnapshot {
        connection_id: String,
        schema: Option<String>,
        database: Option<String>,
    },
    GetSelectedSchemas {
        connection_id: String,
        database: Option<String>,
    },
    SetSelectedSchemas {
        connection_id: String,
        schemas: Vec<String>,
        database: Option<String>,
    },
    GetSchemaPreference {
        connection_id: String,
        database: Option<String>,
    },
    SetSchemaPreference {
        connection_id: String,
        schema: String,
        database: Option<String>,
    },
}

async fn note_metadata_failure<T>(
    runtime: &RuntimeContext,
    state: &Arc<crate::runtime::state::ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: &str,
    database: Option<&str>,
    result: &Result<T, String>,
) {
    if let Err(error) = result {
        super::missing_database::note_driver_failure(
            runtime,
            state,
            session_id,
            connection_id,
            database.filter(|name| !name.is_empty()),
            error,
        )
        .await;
    }
}

pub async fn execute(
    runtime: &RuntimeContext,
    state: &Arc<crate::runtime::state::ApplicationState>,
    session_id: Option<Uuid>,
    command: MetadataCommand,
) -> Result<Value, String> {
    match command {
        MetadataCommand::GetConnectionMetadata { connection_id } => {
            json(get_connection_metadata(runtime, state, session_id, &connection_id).await?)
        }
        MetadataCommand::GetAvailableDatabases { connection_id } => {
            json(get_available_databases(runtime, state, session_id, &connection_id).await?)
        }
        MetadataCommand::GetSchemas {
            connection_id,
            database,
        } => json(get_schemas(runtime, state, session_id, &connection_id, database).await?),
        MetadataCommand::GetTables {
            connection_id,
            schema,
            database,
        } => json(get_tables(runtime, state, session_id, &connection_id, schema, database).await?),
        MetadataCommand::GetColumns {
            connection_id,
            table_name,
            schema,
            database,
        } => json(
            get_columns(
                runtime,
                state,
                session_id,
                &connection_id,
                table_name,
                schema,
                database,
            )
            .await?,
        ),
        MetadataCommand::GetApproximateRowCount {
            connection_id,
            table_name,
            schema,
            database,
        } => json(
            get_approximate_row_count(
                runtime,
                state,
                session_id,
                &connection_id,
                table_name,
                schema,
                database,
            )
            .await?,
        ),
        MetadataCommand::GetForeignKeys {
            connection_id,
            table_name,
            schema,
            database,
        } => json(
            get_foreign_keys(
                runtime,
                state,
                session_id,
                &connection_id,
                table_name,
                schema,
                database,
            )
            .await?,
        ),
        MetadataCommand::GetIndexes {
            connection_id,
            table_name,
            schema,
            database,
        } => json(
            get_indexes(
                runtime,
                state,
                session_id,
                &connection_id,
                table_name,
                schema,
                database,
            )
            .await?,
        ),
        MetadataCommand::GetViews {
            connection_id,
            schema,
            database,
        } => json(get_views(runtime, state, session_id, &connection_id, schema, database).await?),
        MetadataCommand::GetViewColumns {
            connection_id,
            view_name,
            schema,
            database,
        } => json(
            get_view_columns(
                runtime,
                state,
                session_id,
                &connection_id,
                view_name,
                schema,
                database,
            )
            .await?,
        ),
        MetadataCommand::GetMaterializedViews {
            connection_id,
            schema,
            database,
        } => json(
            get_materialized_views(runtime, state, session_id, &connection_id, schema, database)
                .await?,
        ),
        MetadataCommand::GetMaterializedViewColumns {
            connection_id,
            view_name,
            schema,
            database,
        } => json(
            get_materialized_view_columns(
                runtime,
                state,
                session_id,
                &connection_id,
                view_name,
                schema,
                database,
            )
            .await?,
        ),
        MetadataCommand::GetMaterializedViewDefinition {
            connection_id,
            view_name,
            schema,
            database,
        } => json(
            get_materialized_view_definition(
                runtime,
                state,
                session_id,
                &connection_id,
                view_name,
                schema,
                database,
            )
            .await?,
        ),
        MetadataCommand::GetRoutines {
            connection_id,
            schema,
            database,
        } => {
            json(get_routines(runtime, state, session_id, &connection_id, schema, database).await?)
        }
        MetadataCommand::GetTriggers {
            connection_id,
            schema,
            database,
        } => {
            json(get_triggers(runtime, state, session_id, &connection_id, schema, database).await?)
        }
        MetadataCommand::GetSchemaSnapshot {
            connection_id,
            schema,
            database,
        } => json(
            get_schema_snapshot(runtime, state, session_id, &connection_id, schema, database)
                .await?,
        ),
        MetadataCommand::GetSelectedSchemas {
            connection_id,
            database,
        } => json(get_selected_schemas(runtime, &connection_id, database)),
        MetadataCommand::SetSelectedSchemas {
            connection_id,
            schemas,
            database,
        } => {
            set_selected_schemas(runtime, connection_id, schemas, database)?;
            Ok(Value::Null)
        }
        MetadataCommand::GetSchemaPreference {
            connection_id,
            database,
        } => json(get_schema_preference(runtime, &connection_id, database)),
        MetadataCommand::SetSchemaPreference {
            connection_id,
            schema,
            database,
        } => {
            set_schema_preference(runtime, connection_id, schema, database)?;
            Ok(Value::Null)
        }
    }
}

async fn driver_and_params(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    connection_id: &str,
    database: Option<String>,
) -> Result<(Arc<dyn DatabaseDriver>, ConnectionParams), String> {
    let runtime_for_resolution = runtime.clone();
    let connection_id_for_resolution = connection_id.to_string();
    let (_driver_id, mut params) =
        crate::application::access_control::spawn_blocking_in_tenant_scope(move || {
            crate::application::connections::resolve_saved_connection_params(
                &runtime_for_resolution,
                session_id,
                &connection_id_for_resolution,
            )
        })
        .await
        .map_err(|error| error.to_string())??;
    if let Some(db) = database.filter(|db| !db.is_empty()) {
        params.database = crate::models::DatabaseSelection::Single(db);
    }
    let driver = crate::drivers::registry::get_connection_driver(&params).await?;
    Ok((driver, params))
}

/// Capabilities and type catalog reported by a connection's driver. Only
/// plugins that discover them per connection answer; static drivers return
/// `None` so the frontend keeps using their manifest.
pub async fn get_connection_metadata(
    runtime: &RuntimeContext,
    state: &Arc<crate::runtime::state::ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: &str,
) -> Result<Option<crate::plugins::connection_metadata::ConnectionMetadata>, String> {
    let result = async {
        let driver_id =
            crate::application::connections::saved_connection_driver(runtime, connection_id)?;
        let driver = crate::drivers::registry::get_driver(&driver_id)
            .await
            .ok_or_else(|| crate::drivers::registry::unsupported_driver_message(&driver_id))?;
        if !driver.has_connection_metadata() {
            return Ok(None);
        }
        let (driver, _params) = driver_and_params(runtime, session_id, connection_id, None).await?;
        Ok(Some(
            crate::plugins::connection_metadata::ConnectionMetadata {
                capabilities: driver.manifest().capabilities.clone(),
                data_types: driver.get_data_types(),
                type_mappings: driver.manifest().type_mappings.clone(),
            },
        ))
    }
    .await;
    note_metadata_failure(runtime, state, session_id, connection_id, None, &result).await;
    result
}

pub async fn get_ai_schema_context(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    connection_id: &str,
    schema: Option<String>,
    database: Option<String>,
    references: &[crate::ai_schema_context::SchemaReference],
) -> Result<String, String> {
    use crate::ai_schema_context::{add_referenced, format_for_prompt, DEFAULT_MAX_TABLES};

    let (driver, params) =
        driver_and_params(runtime, session_id, connection_id, database.clone()).await?;

    let identifier_quote = driver.manifest().capabilities.identifier_quote.as_str();
    let mut context = driver
        .get_ai_schema_context(&params, schema.as_deref(), DEFAULT_MAX_TABLES)
        .await?;
    let other_schemas = add_referenced(
        driver.as_ref(),
        &params,
        schema.as_deref(),
        DEFAULT_MAX_TABLES,
        references,
        &mut context,
    )
    .await;
    let mut prompt = format_for_prompt(
        &context,
        &other_schemas,
        identifier_quote,
        schema.as_deref(),
    );
    let tables: Vec<String> = context
        .tables
        .iter()
        .map(|table| table.name.clone())
        .collect();
    let other_tables: Vec<crate::schema_notes::QualifiedTable<'_>> = other_schemas
        .iter()
        .map(|other| crate::schema_notes::QualifiedTable {
            schema: other.schema.as_str(),
            table: other.table.name.as_str(),
        })
        .collect();
    if let Some(notes) = crate::application::schema_notes::prompt_section(
        runtime.paths.config_dir(),
        connection_id,
        &tables,
        &other_tables,
        database.as_deref(),
        schema.as_deref(),
    ) {
        if !prompt.is_empty() {
            prompt.push_str("\n\n");
        }
        prompt.push_str(&notes);
    }
    Ok(prompt)
}

pub async fn get_available_databases(
    runtime: &RuntimeContext,
    state: &Arc<crate::runtime::state::ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: &str,
) -> Result<Vec<String>, String> {
    let result = async {
        let (driver, params) = driver_and_params(runtime, session_id, connection_id, None).await?;
        driver.get_databases(&params).await
    }
    .await;
    note_metadata_failure(runtime, state, session_id, connection_id, None, &result).await;
    result
}

pub async fn get_schemas(
    runtime: &RuntimeContext,
    state: &Arc<crate::runtime::state::ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: &str,
    database: Option<String>,
) -> Result<Vec<String>, String> {
    let database_hint = database.clone();
    let result = async {
        let (driver, params) =
            driver_and_params(runtime, session_id, connection_id, database).await?;
        driver.get_schemas(&params).await
    }
    .await;
    note_metadata_failure(
        runtime,
        state,
        session_id,
        connection_id,
        database_hint.as_deref(),
        &result,
    )
    .await;
    result
}

pub async fn get_tables(
    runtime: &RuntimeContext,
    state: &Arc<crate::runtime::state::ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: &str,
    schema: Option<String>,
    database: Option<String>,
) -> Result<Vec<TableInfo>, String> {
    let database_hint = database.clone();
    let result = async {
        let (driver, params) =
            driver_and_params(runtime, session_id, connection_id, database).await?;
        driver.get_tables(&params, schema.as_deref()).await
    }
    .await;
    note_metadata_failure(
        runtime,
        state,
        session_id,
        connection_id,
        database_hint.as_deref(),
        &result,
    )
    .await;
    result
}

pub async fn get_columns(
    runtime: &RuntimeContext,
    state: &Arc<crate::runtime::state::ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: &str,
    table_name: String,
    schema: Option<String>,
    database: Option<String>,
) -> Result<Vec<TableColumn>, String> {
    let database_hint = database.clone();
    let result = async {
        let (driver, params) =
            driver_and_params(runtime, session_id, connection_id, database).await?;
        driver
            .get_columns(&params, &table_name, schema.as_deref())
            .await
    }
    .await;
    note_metadata_failure(
        runtime,
        state,
        session_id,
        connection_id,
        database_hint.as_deref(),
        &result,
    )
    .await;
    result
}

/// The table's approximate row count from the engine's statistics, or
/// `None` when the driver has none (#709).
pub async fn get_approximate_row_count(
    runtime: &RuntimeContext,
    state: &Arc<crate::runtime::state::ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: &str,
    table_name: String,
    schema: Option<String>,
    database: Option<String>,
) -> Result<Option<u64>, String> {
    let database_hint = database.clone();
    let result = async {
        let (driver, params) =
            driver_and_params(runtime, session_id, connection_id, database).await?;
        driver
            .get_approximate_row_count(&params, &table_name, schema.as_deref())
            .await
    }
    .await;
    note_metadata_failure(
        runtime,
        state,
        session_id,
        connection_id,
        database_hint.as_deref(),
        &result,
    )
    .await;
    result
}

pub async fn get_foreign_keys(
    runtime: &RuntimeContext,
    state: &Arc<crate::runtime::state::ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: &str,
    table_name: String,
    schema: Option<String>,
    database: Option<String>,
) -> Result<Vec<ForeignKey>, String> {
    let database_hint = database.clone();
    let result = async {
        let (driver, params) =
            driver_and_params(runtime, session_id, connection_id, database).await?;
        driver
            .get_foreign_keys(&params, &table_name, schema.as_deref())
            .await
    }
    .await;
    note_metadata_failure(
        runtime,
        state,
        session_id,
        connection_id,
        database_hint.as_deref(),
        &result,
    )
    .await;
    result
}

pub async fn get_indexes(
    runtime: &RuntimeContext,
    state: &Arc<crate::runtime::state::ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: &str,
    table_name: String,
    schema: Option<String>,
    database: Option<String>,
) -> Result<Vec<Index>, String> {
    let database_hint = database.clone();
    let result = async {
        let (driver, params) =
            driver_and_params(runtime, session_id, connection_id, database).await?;
        driver
            .get_indexes(&params, &table_name, schema.as_deref())
            .await
    }
    .await;
    note_metadata_failure(
        runtime,
        state,
        session_id,
        connection_id,
        database_hint.as_deref(),
        &result,
    )
    .await;
    result
}

pub async fn get_views(
    runtime: &RuntimeContext,
    state: &Arc<crate::runtime::state::ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: &str,
    schema: Option<String>,
    database: Option<String>,
) -> Result<Vec<ViewInfo>, String> {
    let database_hint = database.clone();
    let result = async {
        let (driver, params) =
            driver_and_params(runtime, session_id, connection_id, database).await?;
        driver.get_views(&params, schema.as_deref()).await
    }
    .await;
    note_metadata_failure(
        runtime,
        state,
        session_id,
        connection_id,
        database_hint.as_deref(),
        &result,
    )
    .await;
    result
}

pub async fn get_view_columns(
    runtime: &RuntimeContext,
    state: &Arc<crate::runtime::state::ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: &str,
    view_name: String,
    schema: Option<String>,
    database: Option<String>,
) -> Result<Vec<TableColumn>, String> {
    let database_hint = database.clone();
    let result = async {
        let (driver, params) =
            driver_and_params(runtime, session_id, connection_id, database).await?;
        driver
            .get_view_columns(&params, &view_name, schema.as_deref())
            .await
    }
    .await;
    note_metadata_failure(
        runtime,
        state,
        session_id,
        connection_id,
        database_hint.as_deref(),
        &result,
    )
    .await;
    result
}

pub async fn get_materialized_views(
    runtime: &RuntimeContext,
    state: &Arc<crate::runtime::state::ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: &str,
    schema: Option<String>,
    database: Option<String>,
) -> Result<Vec<ViewInfo>, String> {
    let database_hint = database.clone();
    let result = async {
        let (driver, params) =
            driver_and_params(runtime, session_id, connection_id, database).await?;
        driver
            .get_materialized_views(&params, schema.as_deref())
            .await
    }
    .await;
    note_metadata_failure(
        runtime,
        state,
        session_id,
        connection_id,
        database_hint.as_deref(),
        &result,
    )
    .await;
    result
}

pub async fn get_materialized_view_columns(
    runtime: &RuntimeContext,
    state: &Arc<crate::runtime::state::ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: &str,
    view_name: String,
    schema: Option<String>,
    database: Option<String>,
) -> Result<Vec<TableColumn>, String> {
    let database_hint = database.clone();
    let result = async {
        let (driver, params) =
            driver_and_params(runtime, session_id, connection_id, database).await?;
        driver
            .get_materialized_view_columns(&params, &view_name, schema.as_deref())
            .await
    }
    .await;
    note_metadata_failure(
        runtime,
        state,
        session_id,
        connection_id,
        database_hint.as_deref(),
        &result,
    )
    .await;
    result
}

pub async fn get_materialized_view_definition(
    runtime: &RuntimeContext,
    state: &Arc<crate::runtime::state::ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: &str,
    view_name: String,
    schema: Option<String>,
    database: Option<String>,
) -> Result<String, String> {
    let database_hint = database.clone();
    let result = async {
        let (driver, params) =
            driver_and_params(runtime, session_id, connection_id, database).await?;
        driver
            .get_materialized_view_definition(&params, &view_name, schema.as_deref())
            .await
    }
    .await;
    note_metadata_failure(
        runtime,
        state,
        session_id,
        connection_id,
        database_hint.as_deref(),
        &result,
    )
    .await;
    result
}

pub async fn get_routines(
    runtime: &RuntimeContext,
    state: &Arc<crate::runtime::state::ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: &str,
    schema: Option<String>,
    database: Option<String>,
) -> Result<Vec<RoutineInfo>, String> {
    let database_hint = database.clone();
    let result = async {
        let (driver, params) =
            driver_and_params(runtime, session_id, connection_id, database).await?;
        driver.get_routines(&params, schema.as_deref()).await
    }
    .await;
    note_metadata_failure(
        runtime,
        state,
        session_id,
        connection_id,
        database_hint.as_deref(),
        &result,
    )
    .await;
    result
}

pub async fn get_triggers(
    runtime: &RuntimeContext,
    state: &Arc<crate::runtime::state::ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: &str,
    schema: Option<String>,
    database: Option<String>,
) -> Result<Vec<TriggerInfo>, String> {
    let database_hint = database.clone();
    let result = async {
        let (driver, params) =
            driver_and_params(runtime, session_id, connection_id, database).await?;
        driver.get_triggers(&params, schema.as_deref()).await
    }
    .await;
    note_metadata_failure(
        runtime,
        state,
        session_id,
        connection_id,
        database_hint.as_deref(),
        &result,
    )
    .await;
    result
}

pub async fn get_schema_snapshot(
    runtime: &RuntimeContext,
    state: &Arc<crate::runtime::state::ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: &str,
    schema: Option<String>,
    database: Option<String>,
) -> Result<Vec<TableSchema>, String> {
    let database_hint = database.clone();
    let result = async {
        let (driver, params) =
            driver_and_params(runtime, session_id, connection_id, database).await?;
        driver.get_schema_snapshot(&params, schema.as_deref()).await
    }
    .await;
    note_metadata_failure(
        runtime,
        state,
        session_id,
        connection_id,
        database_hint.as_deref(),
        &result,
    )
    .await;
    result
}

pub fn get_selected_schemas(
    runtime: &RuntimeContext,
    connection_id: &str,
    database: Option<String>,
) -> Vec<String> {
    load_config(runtime)
        .selected_schemas
        .and_then(|schemas| {
            schemas
                .get(&crate::config::schema_storage_key(
                    connection_id,
                    database.as_deref(),
                ))
                .cloned()
        })
        .unwrap_or_default()
}

pub fn set_selected_schemas(
    runtime: &RuntimeContext,
    connection_id: String,
    schemas: Vec<String>,
    database: Option<String>,
) -> Result<(), String> {
    crate::application::persistence::set_selected_schemas(
        runtime,
        crate::config::schema_storage_key(&connection_id, database.as_deref()),
        schemas,
    )
}

pub fn get_schema_preference(
    runtime: &RuntimeContext,
    connection_id: &str,
    database: Option<String>,
) -> Option<String> {
    load_config(runtime)
        .schema_preferences
        .and_then(|preferences| {
            crate::config::resolve_schema_preference(
                &preferences,
                connection_id,
                database.as_deref(),
            )
        })
}

pub fn set_schema_preference(
    runtime: &RuntimeContext,
    connection_id: String,
    schema: String,
    database: Option<String>,
) -> Result<(), String> {
    crate::application::persistence::set_schema_preference(
        runtime,
        crate::config::schema_storage_key(&connection_id, database.as_deref()),
        schema,
    )
}

fn load_config(runtime: &RuntimeContext) -> crate::config::AppConfig {
    crate::application::persistence::load_config(runtime)
}

fn json(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|error| error.to_string())
}

#[cfg(test)]
#[path = "metadata_tests.rs"]
mod tests;
