//! Annotates an [`ImportEnvelope`] against the user's existing connections and
//! the set of registered drivers, producing the serializable [`ImportPreview`]
//! the frontend renders.

use serde::Serialize;

use super::types::{ImportEnvelope, ImportWarning};
use super::{driver_map, expand_home};
use crate::models::{ConnectionParams, K8sConnection, SavedConnection};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    pub source_name: String,
    pub credentials_aborted: bool,
    pub items: Vec<ImportItem>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportItem {
    /// Index into the envelope; the apply step resolves connections by this.
    pub index: usize,
    pub name: String,
    pub driver_id: String,
    pub driver_installed: bool,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub username: String,
    pub has_ssh: bool,
    pub has_password: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_name: Option<String>,
    pub status: ImportItemStatus,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ImportItemStatus {
    Ready,
    // `rename_all` on the enum only renames variant tags, not the fields inside
    // struct variants — those need their own annotation to reach the
    // camelCase keys the frontend reads (`existingId` / `existingName`).
    #[serde(rename_all = "camelCase")]
    Duplicate {
        existing_id: String,
        existing_name: String,
        /// Shown next to the duplicate notice, so that a replace does not hide them.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        warnings: Vec<ImportWarning>,
    },
    Warnings {
        warnings: Vec<ImportWarning>,
    },
}

/// Build the preview. `registered_ids` is the set of drivers Tabularis can use
/// right now (built-in + plugins); `file_exists` lets tests stub path checks.
pub fn analyze(
    envelope: &ImportEnvelope,
    existing: &[SavedConnection],
    existing_k8s: &[K8sConnection],
    registered_ids: &[String],
    file_exists: &dyn Fn(&str) -> bool,
) -> ImportPreview {
    let existing_keys: Vec<(DupKey, String, String)> = existing
        .iter()
        .map(|c| {
            (
                dup_key_existing(c, existing_k8s),
                c.id.clone(),
                c.name.clone(),
            )
        })
        .collect();

    let items = envelope
        .connections
        .iter()
        .enumerate()
        .map(|(index, conn)| {
            let (driver_id, driver_installed) =
                driver_map::map_driver_label(&conn.driver_label, registered_ids);
            let has_password = envelope
                .credentials_by_index
                .get(&index)
                .map(|c| c.password.is_some())
                .unwrap_or(false);

            let key = dup_key(
                &conn.host,
                conn.port,
                &conn.database,
                &conn.username,
                conn.k8s.as_ref().map(|k| {
                    k8s_target(
                        &k.context,
                        &k.namespace,
                        &k.resource_type,
                        &k.resource_name,
                        k.port,
                    )
                }),
            );
            let warnings = collect_warnings(conn, driver_installed, &driver_id, file_exists);
            let status =
                if let Some((_, id, name)) = existing_keys.iter().find(|(k, _, _)| k == &key) {
                    ImportItemStatus::Duplicate {
                        existing_id: id.clone(),
                        existing_name: name.clone(),
                        warnings,
                    }
                } else if warnings.is_empty() {
                    ImportItemStatus::Ready
                } else {
                    ImportItemStatus::Warnings { warnings }
                };

            ImportItem {
                index,
                name: conn.name.clone(),
                driver_id,
                driver_installed,
                host: conn.host.clone(),
                port: conn.port,
                database: conn.database.clone(),
                username: conn.username.clone(),
                has_ssh: conn.ssh.is_some(),
                has_password,
                group_name: conn.group_name.clone(),
                status,
            }
        })
        .collect();

    ImportPreview {
        source_name: envelope.source_name.clone(),
        credentials_aborted: envelope.credentials_aborted,
        items,
    }
}

fn collect_warnings(
    conn: &super::types::ImportedConnection,
    driver_installed: bool,
    driver_id: &str,
    file_exists: &dyn Fn(&str) -> bool,
) -> Vec<ImportWarning> {
    let mut warnings = conn.warnings.clone();

    if let Some(ssh) = &conn.ssh {
        if let Some(key) = ssh.private_key_path.as_deref().filter(|s| !s.is_empty()) {
            if !file_exists(&expand_home(key)) {
                warnings.push(format!("SSH private key not found: {}", key).into());
            }
        }
    }
    if let Some(ssl) = &conn.ssl {
        for (path, label) in [
            (&ssl.ca_certificate_path, "CA certificate"),
            (&ssl.client_certificate_path, "Client certificate"),
            (&ssl.client_key_path, "Client key"),
        ] {
            if let Some(p) = path.as_deref().filter(|s| !s.is_empty()) {
                if !file_exists(&expand_home(p)) {
                    warnings.push(format!("{} not found: {}", label, p).into());
                }
            }
        }
    }
    if !driver_installed {
        warnings.push(format!("Database driver \"{}\" is not installed", driver_id).into());
    }
    warnings
}

pub(crate) struct DupKey {
    endpoint: Vec<String>,
    k8s_target: Option<String>,
}

/// Two keys match when host, port, database and user match. The Kubernetes
/// target counts only when both sides have one: two port-forwards to different
/// clusters share `localhost` and the local port, but a connection saved
/// without a port-forward (for example by an earlier import) still matches the
/// same data source imported with one, so that "replace" can add it.
impl PartialEq for DupKey {
    fn eq(&self, other: &Self) -> bool {
        self.endpoint == other.endpoint
            && match (&self.k8s_target, &other.k8s_target) {
                (Some(a), Some(b)) => a == b,
                _ => true,
            }
    }
}

fn dup_key(
    host: &str,
    port: u16,
    database: &str,
    username: &str,
    k8s_target: Option<String>,
) -> DupKey {
    DupKey {
        endpoint: vec![norm(host), port.to_string(), norm(database), norm(username)],
        k8s_target,
    }
}

/// `k8s_records` resolves a connection's `k8s_connection_id`.
pub(crate) fn dup_key_existing(c: &SavedConnection, k8s_records: &[K8sConnection]) -> DupKey {
    dup_key(
        c.params.host.as_deref().unwrap_or(""),
        c.params.port.unwrap_or(0),
        c.params.database.primary(),
        c.params.username.as_deref().unwrap_or(""),
        saved_k8s_target(&c.params, k8s_records),
    )
}

fn saved_k8s_target(params: &ConnectionParams, k8s_records: &[K8sConnection]) -> Option<String> {
    if params.k8s_enabled != Some(true) {
        return None;
    }
    match params.k8s_connection_id.as_deref() {
        Some(id) => k8s_records.iter().find(|r| r.id == id).map(|r| {
            k8s_target(
                &r.context,
                &r.namespace,
                &r.resource_type,
                &r.resource_name,
                r.port,
            )
        }),
        None => Some(k8s_target(
            params.k8s_context.as_deref().unwrap_or(""),
            params.k8s_namespace.as_deref().unwrap_or(""),
            params.k8s_resource_type.as_deref().unwrap_or(""),
            params.k8s_resource_name.as_deref().unwrap_or(""),
            params.k8s_port.unwrap_or(0),
        )),
    }
}

fn k8s_target(
    context: &str,
    namespace: &str,
    resource_type: &str,
    resource_name: &str,
    port: u16,
) -> String {
    format!("{context}/{namespace}/{resource_type}/{resource_name}:{port}")
}

fn norm(value: &str) -> String {
    value.trim().to_ascii_lowercase()
}

#[cfg(test)]
mod tests;
