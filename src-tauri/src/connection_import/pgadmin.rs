//! pgAdmin 4 importer. Reads the `servers.json` file that pgAdmin writes from
//! Tools > Import/Export Servers or from `setup.py dump-servers`:
//! `{"Servers": {"1": {"Name", "Group", "Host", "Port", ...}}}`.
//!
//! pgAdmin manages only PostgreSQL-compatible servers and the file has no
//! server type, so every server maps to the PostgreSQL driver. The file has
//! no passwords, so none are imported. Connection settings come from the
//! `ConnectionParameters` object (pgAdmin 6 and later) or from the older
//! top-level keys (`SSLMode`, `HostAddr`, `SSLCert`, ...).

use std::path::Path;

use serde_json::{Map, Value};

use super::types::{ImportEnvelope, ImportedConnection, ImportedSsh, ImportedSsl};
use super::{ForeignAppImporter, ForeignImportError};

const DRIVER_LABEL: &str = "PostgreSQL";
const DEFAULT_PORT: u16 = 5432;
const DEFAULT_TUNNEL_PORT: u16 = 22;
const DEFAULT_DATABASE: &str = "postgres";

type Object = Map<String, Value>;

#[derive(Default)]
pub struct PgAdminImporter;

#[async_trait::async_trait]
impl ForeignAppImporter for PgAdminImporter {
    fn id(&self) -> &'static str {
        "pgadmin4"
    }
    fn display_name(&self) -> &'static str {
        "pgAdmin 4"
    }
    fn import_file_types(&self) -> Option<Vec<&'static str>> {
        Some(vec!["json"])
    }
    async fn is_available(&self) -> bool {
        false
    }
    async fn connection_count(&self) -> usize {
        0
    }

    async fn import(
        &self,
        _include_passwords: bool,
        file: Option<&Path>,
    ) -> Result<ImportEnvelope, ForeignImportError> {
        let path = file
            .filter(|p| p.is_file())
            .ok_or_else(|| ForeignImportError::FileNotFound(self.display_name().to_string()))?;
        let text = std::fs::read_to_string(path)
            .map_err(|e| ForeignImportError::ParseError(e.to_string()))?;
        let root: Value = serde_json::from_str(&text)
            .map_err(|e| ForeignImportError::ParseError(e.to_string()))?;
        let servers = root
            .get("Servers")
            .and_then(Value::as_object)
            .ok_or_else(|| {
                ForeignImportError::UnsupportedFormat(
                    "Expected a pgAdmin servers.json export with a \"Servers\" object".into(),
                )
            })?;

        let mut envelope = ImportEnvelope {
            source_name: self.display_name().to_string(),
            ..Default::default()
        };
        for (key, value) in sorted_servers(servers) {
            let Some(server) = value.as_object() else {
                log::warn!("pgAdmin import: skipped server \"{key}\", entry is not an object");
                continue;
            };
            let Some(conn) = parse_server(key, server) else {
                continue;
            };
            if let Some(group) = &conn.group_name {
                if !envelope.group_names.contains(group) {
                    envelope.group_names.push(group.clone());
                }
            }
            envelope.connections.push(conn);
        }

        if envelope.connections.is_empty() {
            return Err(ForeignImportError::NoConnectionsFound);
        }
        envelope.group_names.sort();
        Ok(envelope)
    }
}

/// Servers in pgAdmin's order: numeric keys ("1", "2", "10") by value, then
/// any other keys by name.
fn sorted_servers(servers: &Object) -> Vec<(&String, &Value)> {
    let mut entries: Vec<(&String, &Value)> = servers.iter().collect();
    entries.sort_by(
        |(a, _), (b, _)| match (a.parse::<u64>(), b.parse::<u64>()) {
            (Ok(x), Ok(y)) => x.cmp(&y),
            (Ok(_), Err(_)) => std::cmp::Ordering::Less,
            (Err(_), Ok(_)) => std::cmp::Ordering::Greater,
            (Err(_), Err(_)) => a.cmp(b),
        },
    );
    entries
}

/// A trimmed, non-empty string value. Numbers are accepted as text.
fn text(obj: &Object, key: &str) -> Option<String> {
    let value = match obj.get(key)? {
        Value::String(s) => s.trim().to_string(),
        Value::Number(n) => n.to_string(),
        _ => return None,
    };
    Some(value).filter(|v| !v.is_empty())
}

/// A port from a JSON number or a numeric string.
fn port(obj: &Object, key: &str) -> Option<u16> {
    match obj.get(key)? {
        Value::Number(n) => n.as_u64().and_then(|p| u16::try_from(p).ok()),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
    .filter(|p| *p != 0)
}

/// pgAdmin stores flags as `0`/`1`; older files and hand-written files can
/// use `true`/`false` or strings.
fn flag(obj: &Object, key: &str) -> bool {
    match obj.get(key) {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_i64().is_some_and(|v| v != 0),
        Some(Value::String(s)) => matches!(s.trim().to_ascii_lowercase().as_str(), "1" | "true"),
        _ => false,
    }
}

/// A connection setting from `ConnectionParameters` (`key`), or from the
/// top-level key that older pgAdmin versions wrote (`legacy_key`).
fn conn_param(server: &Object, key: &str, legacy_key: &str) -> Option<String> {
    server
        .get("ConnectionParameters")
        .and_then(Value::as_object)
        .and_then(|params| text(params, key))
        .or_else(|| text(server, legacy_key))
}

fn parse_server(key: &str, server: &Object) -> Option<ImportedConnection> {
    let name = text(server, "Name").unwrap_or_else(|| "Untitled".to_string());
    let port = port(server, "Port").unwrap_or(DEFAULT_PORT);
    let host = text(server, "Host");
    let host_addr = conn_param(server, "hostaddr", "HostAddr");
    let socket_dir = host.as_deref().filter(|h| h.starts_with('/'));

    let mut warnings = Vec::new();
    // libpq dials `hostaddr` over TCP when it is set. A `Host` that starts
    // with `/` is the directory of a Unix socket.
    let (host, unix_socket_path) = match (host.as_deref(), host_addr, socket_dir) {
        (Some(h), Some(addr), None) if h != addr => {
            // The plugin accepts one host for both dialing and TLS. Keep
            // the destination and the original verification mode intact.
            warnings.push(format!(
                "Using hostaddr {addr} to connect. The driver cannot use a separate host name ({h}) for authentication or TLS verification. Check the server certificate before connecting."
            ));
            (addr, None)
        }
        (_, Some(addr), _) => (addr, None),
        (Some(h), None, None) => (h.to_string(), None),
        (_, None, Some(dir)) => ("localhost".to_string(), Some(socket_file(dir, port))),
        (None, None, _) => {
            if text(server, "Service").is_some() {
                log::warn!(
                    "pgAdmin import: skipped server \"{name}\" ({key}), it uses a pg_service.conf service and has no host"
                );
            } else {
                log::warn!("pgAdmin import: skipped server \"{name}\" ({key}), no host");
            }
            return None;
        }
    };

    let auth_method = text(server, "AuthMethod").unwrap_or_else(|| "password".to_string());
    if flag(server, "KerberosAuthentication") {
        warnings.push(
            "pgAdmin uses Kerberos authentication for this server. Tabularis imports it as a password connection."
                .to_string(),
        );
    } else if !auth_method.eq_ignore_ascii_case("password") {
        warnings.push(format!(
            "pgAdmin uses \"{auth_method}\" authentication for this server. Tabularis imports it as a password connection."
        ));
    }

    let ssh = if flag(server, "UseSSHTunnel") {
        let tunnel = parse_tunnel(server);
        if tunnel.is_none() {
            warnings.push(
                "The pgAdmin SSH tunnel has no tunnel host. The tunnel was not imported."
                    .to_string(),
            );
        }
        tunnel
    } else {
        None
    };

    Some(ImportedConnection {
        name,
        host,
        port,
        database: text(server, "MaintenanceDB").unwrap_or_else(|| DEFAULT_DATABASE.to_string()),
        username: text(server, "Username")
            .or_else(|| text(server, "SharedUsername"))
            .unwrap_or_default(),
        driver_label: DRIVER_LABEL.to_string(),
        ssh,
        ssl: parse_ssl(server),
        group_name: text(server, "Group"),
        warnings,
        unix_socket_path,
    })
}

/// The socket file that libpq uses in the directory `dir` for `port`.
fn socket_file(dir: &str, port: u16) -> String {
    format!("{}/.s.PGSQL.{port}", dir.trim_end_matches('/'))
}

fn parse_tunnel(server: &Object) -> Option<ImportedSsh> {
    let host = text(server, "TunnelHost")?;
    // `TunnelAuthentication`: 0 = password, 1 = identity file.
    let use_key = flag(server, "TunnelAuthentication");
    Some(ImportedSsh {
        host,
        port: Some(port(server, "TunnelPort").unwrap_or(DEFAULT_TUNNEL_PORT)),
        username: text(server, "TunnelUsername").unwrap_or_default(),
        auth_type: if use_key { "ssh_key" } else { "password" }.to_string(),
        private_key_path: use_key
            .then(|| text(server, "TunnelIdentityFile"))
            .flatten(),
    })
}

/// pgAdmin uses the libpq `sslmode` values, which are also the Tabularis
/// PostgreSQL SSL modes. An unknown mode is left unset (Tabularis then uses
/// `prefer`). Certificate paths alone give an SSL block with mode `prefer`.
fn parse_ssl(server: &Object) -> Option<ImportedSsl> {
    let mode = conn_param(server, "sslmode", "SSLMode").and_then(|m| map_ssl_mode(&m));
    let ca = conn_param(server, "sslrootcert", "SSLRootCert");
    let cert = conn_param(server, "sslcert", "SSLCert");
    let key = conn_param(server, "sslkey", "SSLKey");
    if mode.is_none() && ca.is_none() && cert.is_none() && key.is_none() {
        return None;
    }
    Some(ImportedSsl {
        mode: mode.unwrap_or("prefer").to_string(),
        ca_certificate_path: ca,
        client_certificate_path: cert,
        client_key_path: key,
    })
}

fn map_ssl_mode(raw: &str) -> Option<&'static str> {
    Some(match raw.trim().to_ascii_lowercase().as_str() {
        "disable" => "disable",
        "allow" => "allow",
        "prefer" => "prefer",
        "require" => "require",
        "verify-ca" => "verify-ca",
        "verify-full" => "verify-full",
        other => {
            log::warn!("pgAdmin import: unknown SSL mode \"{other}\", left unset");
            return None;
        }
    })
}
