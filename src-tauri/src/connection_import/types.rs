//! Neutral intermediate representation shared by every foreign-app importer.
//!
//! Each importer reads a third-party client's on-disk config and produces an
//! [`ImportEnvelope`]. The analyzer then annotates each connection and the
//! converter turns the envelope into Tabularis' own `ExportPayload`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// A single connection extracted from a foreign app, in a driver-neutral shape.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportedConnection {
    pub name: String,
    pub host: String,
    pub port: u16,
    pub database: String,
    pub username: String,
    /// Human-readable database label as named by the source app
    /// (e.g. "PostgreSQL", "MySQL", "MariaDB"). Mapped to a Tabularis driver id
    /// by `driver_map`.
    pub driver_label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh: Option<ImportedSsh>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssl: Option<ImportedSsl>,
    /// Kubernetes port-forward to reach the database through.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub k8s: Option<ImportedK8s>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_name: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<ImportWarning>,
}

/// A warning about one imported connection, shown in the import preview.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportWarning {
    /// English text, shown when the preview has no translation for `code`.
    pub message: String,
    /// Key under `connections.importFromApp.warnings` of a translated text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// Values for the placeholders of the translated text.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub params: BTreeMap<String, String>,
}

impl ImportWarning {
    /// A warning with a translated text under `connections.importFromApp.warnings.<code>`.
    pub fn coded(code: &str, message: String, params: &[(&str, &str)]) -> Self {
        Self {
            message,
            code: Some(code.to_string()),
            params: params
                .iter()
                .map(|(key, value)| (key.to_string(), value.to_string()))
                .collect(),
        }
    }
}

impl From<String> for ImportWarning {
    fn from(message: String) -> Self {
        Self {
            message,
            code: None,
            params: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportedSsh {
    pub host: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    pub username: String,
    /// "password" or "ssh_key" (mirrors `SshConnection::auth_type`).
    pub auth_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub private_key_path: Option<String>,
}

/// A Kubernetes port-forward, in Tabularis terms (mirrors `K8sConnection`).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ImportedK8s {
    pub context: String,
    pub namespace: String,
    /// One of `k8s_tunnel::RESOURCE_TYPES`.
    pub resource_type: String,
    pub resource_name: String,
    /// Database port inside the cluster.
    pub port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportedSsl {
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ca_certificate_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_certificate_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_key_path: Option<String>,
}

/// Secrets recovered for a connection (by its index in `connections`).
/// Kept entirely Rust-side; never serialized to the frontend.
#[derive(Debug, Clone, Default)]
pub struct ImportedCredentials {
    pub password: Option<String>,
    pub ssh_password: Option<String>,
    pub ssh_key_passphrase: Option<String>,
}

impl ImportedCredentials {
    pub fn is_empty(&self) -> bool {
        self.password.is_none() && self.ssh_password.is_none() && self.ssh_key_passphrase.is_none()
    }
}

/// The full result of importing from one source app.
#[derive(Debug, Clone, Default)]
pub struct ImportEnvelope {
    pub source_name: String,
    pub connections: Vec<ImportedConnection>,
    /// Map of connection index -> recovered secrets. Sparse: only present when
    /// credentials were requested and found.
    pub credentials_by_index: std::collections::HashMap<usize, ImportedCredentials>,
    pub group_names: Vec<String>,
    /// True when the user denied a Keychain prompt mid-import, so some
    /// passwords may be missing even though `include_passwords` was requested.
    pub credentials_aborted: bool,
}
