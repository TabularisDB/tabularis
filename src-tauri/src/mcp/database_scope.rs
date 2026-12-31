use crate::drivers::driver_trait::DriverCapabilities;
use crate::models::{ConnectionParams, DatabaseSelection};

use super::protocol::JsonRpcError;

/// Whether a client can name a database on such a connection at all.
pub(super) fn accepts_database(capabilities: &DriverCapabilities) -> bool {
    !(capabilities.file_based || capabilities.folder_based || capabilities.single_database)
}

/// An empty selection is the saved form of "All databases", except where the
/// connection string names the database or there is nothing to select.
pub(super) fn allows_every_database(
    params: &ConnectionParams,
    capabilities: &DriverCapabilities,
) -> bool {
    accepts_database(capabilities)
        && params.database.as_vec().is_empty()
        && !capabilities.no_connection_required
        && !params.connection_uri_in_keychain.unwrap_or(false)
        && params.connection_uri.as_deref().unwrap_or("").is_empty()
}

/// Select a configured database without widening the saved connection's scope.
/// Local paths and implicit databases cannot be selected through MCP input.
pub(super) fn apply_database_override(
    params: &mut ConnectionParams,
    database: Option<&str>,
    capabilities: &DriverCapabilities,
) -> Result<(), JsonRpcError> {
    let Some(database) = database else {
        return Ok(());
    };

    if !accepts_database(capabilities) {
        return Err(JsonRpcError {
            code: -32602,
            message: "The 'database' parameter is not supported for this connection".to_string(),
            data: None,
        });
    }

    // Compare exact names: normalization could grant access to a different database.
    let selection = params.database.as_vec();
    if !allows_every_database(params, capabilities)
        && !selection.iter().any(|configured| configured == database)
    {
        return Err(JsonRpcError {
            code: -32602,
            message: "Database is not in the configured database selection for this connection"
                .to_string(),
            data: None,
        });
    }

    params.database = DatabaseSelection::Single(database.to_string());
    Ok(())
}

#[cfg(test)]
mod tests;
