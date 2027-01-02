use std::collections::HashMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, OnceCell};

use crate::drivers::driver_trait::{DriverCapabilities, PluginManifest, SqlDialect};
use crate::models::{ConnectionParams, DataTypeInfo};

/// Adds discovery support to the single-driver command without changing the
/// serialized manifest of static drivers or the registered manifest itself.
#[derive(Serialize)]
pub struct DriverManifestDetails {
    #[serde(flatten)]
    pub manifest: PluginManifest,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_metadata: Option<bool>,
}

/// Only connection-dependent fields belong here. Connection-form fields and
/// plugin identity always come from the installed manifest.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConnectionCapabilityOverrides {
    pub schemas: Option<bool>,
    pub views: Option<bool>,
    pub materialized_views: Option<bool>,
    pub routines: Option<bool>,
    pub routine_debug: Option<bool>,
    pub triggers: Option<bool>,
    pub user_management: Option<bool>,
    pub server_sessions: Option<bool>,
    pub server_session_cancel: Option<bool>,
    pub server_session_blocking_chains: Option<bool>,
    pub routine_management: Option<bool>,
    pub identifier_quote: Option<String>,
    /// An unknown dialect is ignored with a warning, keeping the manifest's.
    #[serde(
        default,
        deserialize_with = "crate::drivers::sql_dialect::deserialize_lenient_override"
    )]
    pub sql_dialect: Option<SqlDialect>,
    pub alter_primary_key: Option<bool>,
    pub alter_column: Option<bool>,
    pub create_foreign_keys: Option<bool>,
    pub manage_tables: Option<bool>,
    pub readonly: Option<bool>,
    pub explain: Option<bool>,
    pub auto_increment_keyword: Option<String>,
    pub serial_type: Option<String>,
    pub inline_pk: Option<bool>,
}

impl ConnectionCapabilityOverrides {
    pub fn apply(&self, base: &DriverCapabilities) -> Result<DriverCapabilities, String> {
        let mut result = base.clone();
        macro_rules! apply {
            ($($field:ident),+ $(,)?) => { $(
                if let Some(value) = &self.$field {
                    result.$field = value.clone();
                }
            )+ };
        }
        apply!(
            schemas,
            views,
            materialized_views,
            routines,
            triggers,
            user_management,
            server_sessions,
            server_session_blocking_chains,
            routine_management,
            identifier_quote,
            alter_primary_key,
            alter_column,
            create_foreign_keys,
            manage_tables,
            explain,
            auto_increment_keyword,
            serial_type,
            inline_pk
        );
        if let Some(dialect) = self.sql_dialect {
            result.sql_dialect = Some(dialect);
        }
        if self.routine_debug == Some(false) {
            result.routine_debug = None;
        }
        // Discovery cannot lift a manifest-level read-only or cancel restriction.
        result.readonly = base.readonly || self.readonly.unwrap_or(false);
        result.server_session_cancel =
            base.server_session_cancel && self.server_session_cancel.unwrap_or(true);
        if let Some(quote) = &self.identifier_quote {
            if !matches!(quote.as_str(), "\"" | "`" | "[") {
                return Err(
                    "connection metadata identifier_quote must be a double quote, a backtick or ["
                        .into(),
                );
            }
        }
        Ok(result)
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConnectionMetadataOverrides {
    #[serde(default)]
    pub capabilities: ConnectionCapabilityOverrides,
    pub data_types: Option<Vec<DataTypeInfo>>,
    pub type_mappings: Option<HashMap<String, String>>,
}

/// A connection-local snapshot. Never inserted into the driver registry.
#[derive(Debug, Clone, Serialize)]
pub struct ConnectionMetadata {
    pub capabilities: DriverCapabilities,
    pub data_types: Vec<DataTypeInfo>,
    pub type_mappings: HashMap<String, String>,
}

impl ConnectionMetadataOverrides {
    pub fn resolve(
        &self,
        manifest: &PluginManifest,
        data_types: &[DataTypeInfo],
    ) -> Result<ConnectionMetadata, String> {
        let types = self.data_types.as_deref().unwrap_or(data_types);
        if self.data_types.is_some() {
            for ty in types {
                if ty.name.trim().is_empty()
                    || !matches!(
                        ty.category.as_str(),
                        "numeric" | "string" | "date" | "binary" | "json" | "spatial" | "other"
                    )
                {
                    return Err(
                        "connection metadata contains an invalid data type name or category".into(),
                    );
                }
            }
        }
        Ok(ConnectionMetadata {
            capabilities: self.capabilities.apply(&manifest.capabilities)?,
            data_types: types.to_vec(),
            type_mappings: self
                .type_mappings
                .clone()
                .unwrap_or_else(|| manifest.type_mappings.clone()),
        })
    }
}

type MetadataCell = Arc<OnceCell<ConnectionMetadata>>;

const MAX_INSTANCE_METADATA_ENTRIES: usize = 128;
const MAX_METADATA_ENTRIES_PER_TENANT: usize = 64;
const MAX_TOTAL_TENANT_METADATA_ENTRIES: usize = 256;

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
struct MetadataCacheKey {
    tenant_scope: Option<String>,
    connection_id: Option<String>,
    fingerprint: [u8; 32],
}

struct MetadataCacheEntry {
    cell: MetadataCell,
    last_access: u64,
}

#[derive(Default)]
struct MetadataCacheState {
    entries: HashMap<MetadataCacheKey, MetadataCacheEntry>,
    next_access: u64,
}

impl MetadataCacheState {
    fn tick(&mut self) -> u64 {
        self.next_access = self.next_access.wrapping_add(1).max(1);
        self.next_access
    }
}

/// Per-process cache, bounded for temporary and multi-tenant connections.
/// Keys retain optional tenant scope, connection IDs, and parameter hashes —
/// never URLs, passwords, or serialized parameters.
#[derive(Default)]
pub struct ConnectionMetadataCache {
    state: Mutex<MetadataCacheState>,
}

impl ConnectionMetadataCache {
    pub async fn entry(&self, params: &ConnectionParams) -> Result<MetadataCell, String> {
        let tenant_scope = crate::application::access_control::current_tenant_cache_scope();
        self.entry_for_scope(tenant_scope, params).await
    }

    pub async fn entry_for_scope(
        &self,
        tenant_scope: Option<String>,
        params: &ConnectionParams,
    ) -> Result<MetadataCell, String> {
        // Sort object keys, including plugin extras, even with preserve_order enabled.
        let mut value = serde_json::to_value(params).map_err(|e| e.to_string())?;
        value.sort_all_objects();
        let bytes = serde_json::to_vec(&value).map_err(|e| e.to_string())?;
        let fingerprint: [u8; 32] = Sha256::digest(&bytes).into();
        let key = MetadataCacheKey {
            tenant_scope: tenant_scope.clone(),
            connection_id: params.connection_id.clone(),
            fingerprint,
        };
        let mut state = self.state.lock().await;
        if state.entries.contains_key(&key) {
            let seq = state.tick();
            let entry = state.entries.get_mut(&key).expect("checked above");
            entry.last_access = seq;
            return Ok(entry.cell.clone());
        }
        if let Some(ref tenant) = tenant_scope {
            let tenant_count = state
                .entries
                .keys()
                .filter(|k| k.tenant_scope.as_deref() == Some(tenant.as_str()))
                .count();
            if tenant_count >= MAX_METADATA_ENTRIES_PER_TENANT {
                if let Some(victim) = state
                    .entries
                    .iter()
                    .filter(|(k, _)| k.tenant_scope.as_deref() == Some(tenant.as_str()))
                    .min_by_key(|(_, e)| e.last_access)
                    .map(|(k, _)| k.clone())
                {
                    state.entries.remove(&victim);
                }
            }
            let total_tenant_count = state
                .entries
                .keys()
                .filter(|k| k.tenant_scope.is_some())
                .count();
            if total_tenant_count >= MAX_TOTAL_TENANT_METADATA_ENTRIES {
                if let Some(victim) = state
                    .entries
                    .iter()
                    .filter(|(k, _)| k.tenant_scope.is_some())
                    .min_by_key(|(_, e)| e.last_access)
                    .map(|(k, _)| k.clone())
                {
                    state.entries.remove(&victim);
                }
            }
        } else {
            let instance_count = state
                .entries
                .keys()
                .filter(|k| k.tenant_scope.is_none())
                .count();
            if instance_count >= MAX_INSTANCE_METADATA_ENTRIES {
                if let Some(victim) = state
                    .entries
                    .iter()
                    .filter(|(k, _)| k.tenant_scope.is_none())
                    .min_by_key(|(_, e)| e.last_access)
                    .map(|(k, _)| k.clone())
                {
                    state.entries.remove(&victim);
                }
            }
        }
        let seq = state.tick();
        let cell = Arc::new(OnceCell::new());
        state.entries.insert(
            key,
            MetadataCacheEntry {
                cell: cell.clone(),
                last_access: seq,
            },
        );
        Ok(cell)
    }

    pub async fn invalidate(&self, connection_id: Option<&str>) {
        self.state
            .lock()
            .await
            .entries
            .retain(|k, _| k.connection_id.as_deref() != connection_id);
    }

    /// Invalidate cached discovery results for one tenant (and optional
    /// connection ID), leaving every other tenant's cached metadata intact.
    pub async fn invalidate_for_tenant(&self, tenant_id: &str, connection_id: Option<&str>) {
        self.state.lock().await.entries.retain(|k, _| {
            if k.tenant_scope.as_deref() != Some(tenant_id) {
                return true;
            }
            match connection_id {
                Some(target) => k.connection_id.as_deref() != Some(target),
                None => false,
            }
        });
    }

    #[cfg(test)]
    pub(crate) async fn len(&self) -> usize {
        self.state.lock().await.entries.len()
    }
}

#[cfg(test)]
#[path = "connection_metadata_tests.rs"]
mod tests;
