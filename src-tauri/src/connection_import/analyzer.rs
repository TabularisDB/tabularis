//! Annotates an [`ImportEnvelope`] against the user's existing connections and
//! the set of registered drivers, producing the serializable [`ImportPreview`]
//! the frontend renders.

use serde::Serialize;

use super::types::ImportEnvelope;
use super::{driver_map, expand_home};
use crate::models::{SavedConnection, SshConnection};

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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unix_socket_path: Option<String>,
    pub database: String,
    pub username: String,
    pub has_ssh: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_endpoint: Option<SshEndpoint>,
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
        #[serde(skip_serializing_if = "Vec::is_empty")]
        warnings: Vec<String>,
    },
    Warnings {
        warnings: Vec<String>,
    },
}

/// Build the preview. `registered_ids` is the set of drivers Tabularis can use
/// right now (built-in + plugins); `file_exists` lets tests stub path checks.
pub fn analyze(
    envelope: &ImportEnvelope,
    existing: &[SavedConnection],
    registered_ids: &[String],
    file_exists: &dyn Fn(&str) -> bool,
) -> ImportPreview {
    analyze_with_ssh(envelope, existing, &[], registered_ids, file_exists)
}

pub(crate) fn analyze_with_ssh(
    envelope: &ImportEnvelope,
    existing: &[SavedConnection],
    profiles: &[SshConnection],
    registered_ids: &[String],
    file_exists: &dyn Fn(&str) -> bool,
) -> ImportPreview {
    let existing_keys = existing_keys(existing, profiles);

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

            let ssh_endpoint = conn
                .ssh
                .as_ref()
                .map(|ssh| SshEndpoint::new(&ssh.host, ssh.port.unwrap_or(22), &ssh.username));
            let key = dup_key(
                &driver_id,
                &conn.host,
                conn.port,
                &conn.database,
                &conn.username,
                conn.unix_socket_path.as_deref(),
                ssh_endpoint.clone(),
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
                unix_socket_path: conn.unix_socket_path.clone(),
                database: conn.database.clone(),
                username: conn.username.clone(),
                has_ssh: conn.ssh.is_some(),
                ssh_endpoint,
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
) -> Vec<String> {
    let mut warnings = conn.warnings.clone();

    if let Some(ssh) = &conn.ssh {
        if let Some(key) = ssh.private_key_path.as_deref().filter(|s| !s.is_empty()) {
            if !file_exists(&expand_home(key)) {
                warnings.push(format!("SSH private key not found: {}", key));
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
                    warnings.push(format!("{} not found: {}", label, p));
                }
            }
        }
    }
    if !driver_installed {
        warnings.push(format!(
            "Database driver \"{}\" is not installed",
            driver_id
        ));
    }
    warnings
}

/// Only public routing fields belong in the preview, never SSH credentials.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SshEndpoint {
    host: String,
    port: u16,
    user: String,
}

impl SshEndpoint {
    fn new(host: &str, port: u16, user: &str) -> Self {
        Self {
            host: norm(host),
            port,
            user: user.trim().to_owned(),
        }
    }
}

#[derive(PartialEq, Eq)]
pub(crate) struct DupKey {
    driver: String,
    host: String,
    port: u16,
    database: String,
    username: String,
    socket: String,
    pub(crate) ssh: Option<SshEndpoint>,
}

fn dup_key(
    driver: &str,
    host: &str,
    port: u16,
    database: &str,
    username: &str,
    unix_socket_path: Option<&str>,
    ssh: Option<SshEndpoint>,
) -> DupKey {
    DupKey {
        driver: driver_map::canonical_id(driver),
        host: norm(host),
        port,
        database: norm(database),
        username: norm(username),
        // Unlike host names, Unix socket paths are case-sensitive.
        socket: unix_socket_path.unwrap_or_default().trim().to_string(),
        ssh,
    }
}

pub(crate) fn existing_keys(
    existing: &[SavedConnection],
    profiles: &[SshConnection],
) -> Vec<(DupKey, String, String)> {
    existing
        .iter()
        .filter_map(|c| Some((dup_key_existing(c, profiles)?, c.id.clone(), c.name.clone())))
        .collect()
}

pub(crate) fn dup_key_existing(c: &SavedConnection, profiles: &[SshConnection]) -> Option<DupKey> {
    // An unresolved SSH profile must never match a local connection.
    let ssh = if c.params.ssh_enabled == Some(true) {
        Some(if let Some(id) = &c.params.ssh_connection_id {
            let profile = profiles.iter().find(|p| &p.id == id)?;
            let user = crate::application::tunnels::resolve_ssh_user(
                c.params.ssh_user.as_deref(),
                &profile.user,
            );
            SshEndpoint::new(&profile.host, profile.port, &user)
        } else {
            SshEndpoint::new(
                c.params.ssh_host.as_deref()?,
                c.params.ssh_port.unwrap_or(22),
                c.params.ssh_user.as_deref().unwrap_or_default(),
            )
        })
    } else {
        None
    };
    Some(dup_key(
        &c.params.driver,
        c.params.host.as_deref().unwrap_or(""),
        c.params.port.unwrap_or(0),
        c.params.database.primary(),
        c.params.username.as_deref().unwrap_or(""),
        c.params.unix_socket_path.as_deref(),
        ssh,
    ))
}

fn norm(value: &str) -> String {
    value.trim().to_ascii_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection_import::types::ImportedConnection;
    use crate::models::{ConnectionParams, DatabaseSelection};

    fn conn(
        name: &str,
        host: &str,
        port: u16,
        db: &str,
        user: &str,
        driver: &str,
    ) -> ImportedConnection {
        ImportedConnection {
            name: name.to_string(),
            host: host.to_string(),
            port,
            database: db.to_string(),
            username: user.to_string(),
            driver_label: driver.to_string(),
            ssh: None,
            ssl: None,
            group_name: None,
            warnings: Vec::new(),
            unix_socket_path: None,
        }
    }

    fn saved(id: &str, name: &str, host: &str, port: u16, db: &str, user: &str) -> SavedConnection {
        SavedConnection {
            id: id.to_string(),
            name: name.to_string(),
            params: ConnectionParams {
                driver: "postgres".to_string(),
                host: Some(host.to_string()),
                port: Some(port),
                username: Some(user.to_string()),
                database: DatabaseSelection::Single(db.to_string()),
                ..Default::default()
            },
            plugin_secret_keys: Vec::new(),
            group_id: None,
            sort_order: None,
            detect_json_in_text_columns: None,
            appearance: None,
            tag_ids: None,
            environment: None,
            managed: false,
            managed_by: None,
        }
    }

    fn envelope(conns: Vec<ImportedConnection>) -> ImportEnvelope {
        ImportEnvelope {
            source_name: "Test".to_string(),
            connections: conns,
            ..Default::default()
        }
    }

    #[test]
    fn marks_duplicates() {
        let env = envelope(vec![conn("A", "Host", 5432, "DB", "User", "PostgreSQL")]);
        let existing = vec![saved("x", "Existing", "host", 5432, "db", "user")];
        let preview = analyze(&env, &existing, &["postgresql".into()], &|_| true);
        assert!(matches!(
            preview.items[0].status,
            ImportItemStatus::Duplicate { .. }
        ));
    }

    #[test]
    fn duplicate_matching_uses_canonical_driver_and_ssh_destination() {
        let mut incoming = conn("A", "localhost", 5432, "db", "user", "PostgreSQL");
        incoming.unix_socket_path = Some("/tmp/.s.PGSQL.5432".into());
        let mut existing = saved("x", "Existing", "localhost", 5432, "db", "user");
        existing.params.unix_socket_path = incoming.unix_socket_path.clone();
        let duplicate =
            |c: &ImportedConnection, saved: &SavedConnection, profiles: &[SshConnection]| {
                let result = analyze_with_ssh(
                    &envelope(vec![c.clone()]),
                    std::slice::from_ref(saved),
                    profiles,
                    &["postgresql".into()],
                    &|_| true,
                );
                matches!(result.items[0].status, ImportItemStatus::Duplicate { .. })
            };
        existing.params.driver = "mysql".into();
        assert!(!duplicate(&incoming, &existing, &[]));
        existing.params.driver = "postgres".into();
        assert!(duplicate(&incoming, &existing, &[]));
        incoming.ssh = Some(crate::connection_import::types::ImportedSsh {
            host: "jump.example".into(),
            username: "ops".into(),
            port: None,
            auth_type: "password".into(),
            private_key_path: None,
        });
        assert!(!duplicate(&incoming, &existing, &[]));
        existing.params.ssh_enabled = Some(true);
        existing.params.ssh_connection_id = Some("jump".into());
        assert!(!duplicate(&incoming, &existing, &[]));
        let mut profile: SshConnection = serde_json::from_value(serde_json::json!({
            "id": "jump", "name": "Bastion", "host": "other.example", "user": "ops", "port": 22
        }))
        .unwrap();
        assert!(!duplicate(
            &incoming,
            &existing,
            std::slice::from_ref(&profile)
        ));
        profile.host = "JUMP.example".into();
        assert!(duplicate(
            &incoming,
            &existing,
            std::slice::from_ref(&profile)
        ));
        profile.user = "base".into();
        existing.params.ssh_user = Some(" ".into());
        assert!(!duplicate(
            &incoming,
            &existing,
            std::slice::from_ref(&profile)
        ));
        existing.params.ssh_user = Some(" ops ".into());
        assert!(duplicate(
            &incoming,
            &existing,
            std::slice::from_ref(&profile)
        ));
        profile.port = 2222;
        assert!(!duplicate(&incoming, &existing, &[profile]));
    }

    #[test]
    fn duplicate_detection_distinguishes_tcp_and_socket_paths() {
        let mut incoming = conn("A", "localhost", 5432, "db", "user", "PostgreSQL");
        let mut existing = saved("x", "Existing", "localhost", 5432, "db", "user");
        let socket = "/tmp/DB/.s.PGSQL.5432";
        for (incoming_path, existing_path, duplicate) in [
            (Some(socket), None, false),
            (None, Some(socket), false),
            (Some(socket), Some("/tmp/db/.s.PGSQL.5432"), false),
            (Some(socket), Some(" /tmp/DB/.s.PGSQL.5432 "), true),
            (None, Some("  "), true),
        ] {
            incoming.unix_socket_path = incoming_path.map(String::from);
            existing.params.unix_socket_path = existing_path.map(String::from);
            let preview = analyze(
                &envelope(vec![incoming.clone()]),
                std::slice::from_ref(&existing),
                &["postgresql".into()],
                &|_| true,
            );
            let item = serde_json::to_value(&preview.items[0]).unwrap();
            assert_eq!(item["unixSocketPath"].as_str(), incoming_path);
            assert_eq!(item["status"]["kind"] == "duplicate", duplicate);
        }
    }

    #[test]
    fn duplicate_preview_preserves_import_and_certificate_warnings() {
        let mut incoming = conn("A", "127.0.0.1", 5432, "db", "user", "PostgreSQL");
        incoming.warnings.push("Check the TLS name".into());
        incoming.ssl = Some(crate::connection_import::types::ImportedSsl {
            mode: "verify-full".into(),
            ca_certificate_path: Some("/missing.pem".into()),
            client_certificate_path: None,
            client_key_path: None,
        });
        let existing = saved("x", "Existing", "127.0.0.1", 5432, "db", "user");
        let preview = analyze(
            &envelope(vec![incoming]),
            &[existing],
            &["postgresql".into()],
            &|_| false,
        );
        let status = serde_json::to_value(&preview.items[0].status).unwrap();
        assert_eq!(status["kind"], "duplicate");
        assert_eq!(status["existingId"], "x");
        assert_eq!(status["warnings"][0], "Check the TLS name");
        assert_eq!(
            status["warnings"][1],
            "CA certificate not found: /missing.pem"
        );
    }

    #[test]
    fn warns_on_uninstalled_driver() {
        let env = envelope(vec![conn("A", "h", 27017, "db", "u", "MongoDB")]);
        let preview = analyze(&env, &[], &["postgresql".into()], &|_| true);
        match &preview.items[0].status {
            ImportItemStatus::Warnings { warnings } => {
                assert!(warnings.iter().any(|w| w.contains("not installed")));
            }
            other => panic!("expected warnings, got {:?}", other),
        }
        assert_eq!(preview.items[0].driver_id, "mongodb");
        assert!(!preview.items[0].driver_installed);
    }

    #[test]
    fn ready_when_known_and_unique() {
        let env = envelope(vec![conn("A", "h", 5432, "db", "u", "PostgreSQL")]);
        let preview = analyze(&env, &[], &["postgresql".into()], &|_| true);
        assert!(matches!(preview.items[0].status, ImportItemStatus::Ready));
    }

    #[test]
    fn duplicate_status_serializes_camel_case_fields() {
        // The frontend reads `existingId` / `existingName`; a snake_case leak
        // here surfaces as `Duplicate of ""` in the UI (see analyzer note).
        let env = envelope(vec![conn("A", "Host", 5432, "DB", "User", "PostgreSQL")]);
        let existing = vec![saved("x", "Existing Name", "host", 5432, "db", "user")];
        let preview = analyze(&env, &existing, &["postgresql".into()], &|_| true);
        let json = serde_json::to_value(&preview.items[0].status).unwrap();
        assert_eq!(json["kind"], "duplicate");
        assert_eq!(json["existingId"], "x");
        assert_eq!(json["existingName"], "Existing Name");
        assert!(json.get("existing_name").is_none());
    }
}
