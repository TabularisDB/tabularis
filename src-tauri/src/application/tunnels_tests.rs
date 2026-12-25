use super::*;
use crate::models::DatabaseSelection;
use crate::runtime::events::NoopRuntimeEvents;
use crate::runtime::paths::FixedRuntimePaths;
use crate::runtime::secrets::RuntimeSecrets;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct MemorySecrets {
    values: Mutex<HashMap<String, String>>,
}

impl RuntimeSecrets for MemorySecrets {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        Ok(self.values.lock().unwrap().get(account).cloned())
    }

    fn set(&self, account: &str, secret: &str) -> Result<(), String> {
        self.values
            .lock()
            .unwrap()
            .insert(account.to_string(), secret.to_string());
        Ok(())
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        self.values.lock().unwrap().remove(account);
        Ok(())
    }
}

fn fixture() -> (tempfile::TempDir, RuntimeContext) {
    let temp = tempfile::tempdir().unwrap();
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            temp.path().to_path_buf(),
            temp.path().to_path_buf(),
        )),
        Arc::new(NoopRuntimeEvents),
        Arc::new(MemorySecrets::default()),
    );
    (temp, runtime)
}

fn ssh_input() -> SshConnectionInput {
    SshConnectionInput {
        host: "bastion.example.com".to_string(),
        port: 22,
        user: "browser-user".to_string(),
        auth_type: "password".to_string(),
        password: Some("stored-password".to_string()),
        key_file: None,
        key_passphrase: Some("stored-passphrase".to_string()),
        allow_passphrase_prompt: Some(true),
        save_in_keychain: Some(true),
        jump_host_id: None,
    }
}

#[test]
fn ssh_profile_secrets_are_write_only_for_web_responses() {
    let (_temp, runtime) = fixture();
    let saved = save_ssh_connection(
        &runtime,
        "Production bastion".to_string(),
        ssh_input(),
        false,
    )
    .unwrap();

    assert!(saved.password.is_none());
    assert!(saved.key_passphrase.is_none());
    let persisted: Vec<SshConnection> = load_json(&ssh_path(&runtime)).unwrap();
    assert!(persisted[0].password.is_none());
    assert!(persisted[0].key_passphrase.is_none());
    assert_eq!(
        runtime
            .secrets
            .get(&secret_account(&saved.id, SSH_SECRET_SUFFIX))
            .unwrap()
            .as_deref(),
        Some("stored-password")
    );

    let desktop = get_ssh_connections(&runtime, true).unwrap();
    assert_eq!(desktop[0].password.as_deref(), Some("stored-password"));
    let web = get_ssh_connections(&runtime, false).unwrap();
    assert!(web[0].password.is_none());
}

#[test]
fn saved_tunnel_profiles_expand_without_exposing_secrets() {
    let (_temp, runtime) = fixture();
    let ssh = save_ssh_connection(
        &runtime,
        "Production bastion".to_string(),
        ssh_input(),
        false,
    )
    .unwrap();
    let k8s = save_k8s_connection(
        &runtime,
        K8sConnectionInput {
            name: "Production cluster".to_string(),
            context: "prod".to_string(),
            namespace: "database".to_string(),
            resource_type: "service".to_string(),
            resource_name: "postgres".to_string(),
            port: 5432,
            kubectl_path: None,
            kubeconfig_path: None,
        },
    )
    .unwrap();

    let ssh_params = expand_connection_params(
        &runtime,
        &ConnectionParams {
            driver: "postgres".to_string(),
            database: DatabaseSelection::Single("app".to_string()),
            ssh_enabled: Some(true),
            ssh_connection_id: Some(ssh.id.clone()),
            ..ConnectionParams::default()
        },
    )
    .unwrap();
    assert_eq!(ssh_params.ssh_host.as_deref(), Some("bastion.example.com"));
    assert_eq!(ssh_params.ssh_user.as_deref(), Some(ssh.user.as_str()));
    assert_eq!(ssh_params.ssh_password.as_deref(), Some("stored-password"));

    let ssh_override = expand_connection_params(
        &runtime,
        &ConnectionParams {
            driver: "postgres".to_string(),
            database: DatabaseSelection::Single("app".to_string()),
            ssh_enabled: Some(true),
            ssh_connection_id: Some(ssh.id.clone()),
            ssh_user: Some("  custom-user  ".to_string()),
            ..ConnectionParams::default()
        },
    )
    .unwrap();
    assert_eq!(ssh_override.ssh_user.as_deref(), Some("custom-user"));
    assert_eq!(
        ssh_override.ssh_host.as_deref(),
        Some("bastion.example.com")
    );
    assert_eq!(
        ssh_override.ssh_password.as_deref(),
        Some("stored-password")
    );

    let ssh_blank_override = expand_connection_params(
        &runtime,
        &ConnectionParams {
            driver: "postgres".to_string(),
            database: DatabaseSelection::Single("app".to_string()),
            ssh_enabled: Some(true),
            ssh_connection_id: Some(ssh.id),
            ssh_user: Some("   ".to_string()),
            ..ConnectionParams::default()
        },
    )
    .unwrap();
    assert_eq!(
        ssh_blank_override.ssh_user.as_deref(),
        Some(ssh.user.as_str())
    );

    let k8s_params = expand_connection_params(
        &runtime,
        &ConnectionParams {
            driver: "postgres".to_string(),
            database: DatabaseSelection::Single("app".to_string()),
            k8s_enabled: Some(true),
            k8s_connection_id: Some(k8s.id),
            ..ConnectionParams::default()
        },
    )
    .unwrap();
    assert_eq!(k8s_params.k8s_context.as_deref(), Some("prod"));
    assert_eq!(k8s_params.k8s_resource_name.as_deref(), Some("postgres"));
}

#[test]
fn ssh_tests_restore_inline_plaintext_secrets_from_saved_database_connections() {
    let (_temp, runtime) = fixture();
    let file = crate::models::ConnectionsFile {
        connections: vec![crate::models::SavedConnection {
            id: "database-1".to_string(),
            name: "Database".to_string(),
            params: ConnectionParams {
                driver: "postgres".to_string(),
                database: DatabaseSelection::Single("app".to_string()),
                ssh_password: Some("inline-password".to_string()),
                ssh_key_passphrase: Some("inline-passphrase".to_string()),
                save_in_keychain: Some(false),
                ..ConnectionParams::default()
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
        }],
        ..crate::models::ConnectionsFile::default()
    };
    crate::persistence::save_connections_file(&runtime.paths.connections_file(), &file).unwrap();
    let mut test = SshTestParams {
        host: "bastion.example.com".to_string(),
        port: 22,
        user: "browser-user".to_string(),
        password: None,
        key_file: None,
        key_passphrase: None,
        allow_passphrase_prompt: None,
        connection_id: None,
        jump_host_id: None,
        db_connection_id: Some("database-1".to_string()),
        progress_id: None,
    };

    restore_ssh_test_secrets(&runtime, &mut test).unwrap();

    assert_eq!(test.password.as_deref(), Some("inline-password"));
    assert_eq!(test.key_passphrase.as_deref(), Some("inline-passphrase"));
}

#[test]
fn profile_validation_rejects_invalid_inputs() {
    let (_temp, runtime) = fixture();
    let mut ssh = ssh_input();
    ssh.auth_type = "agent".to_string();
    assert!(
        save_ssh_connection(&runtime, "Invalid".to_string(), ssh, false)
            .unwrap_err()
            .contains("password or ssh_key")
    );

    let error = save_k8s_connection(
        &runtime,
        K8sConnectionInput {
            name: "Invalid".to_string(),
            context: "prod".to_string(),
            namespace: "database".to_string(),
            resource_type: "job".to_string(),
            resource_name: "postgres".to_string(),
            port: 5432,
            kubectl_path: None,
            kubeconfig_path: None,
        },
    )
    .unwrap_err();
    assert_eq!(error, "Invalid Kubernetes connection profile");
}

#[test]
fn k8s_profiles_accept_every_supported_resource_type() {
    let (_temp, runtime) = fixture();
    let input = |resource_type: &str| K8sConnectionInput {
        name: "Workload".to_string(),
        context: "prod".to_string(),
        namespace: "database".to_string(),
        resource_type: resource_type.to_string(),
        resource_name: "oracle-db".to_string(),
        port: 1521,
        kubectl_path: None,
        kubeconfig_path: None,
    };

    let saved = save_k8s_connection(&runtime, input("statefulset")).unwrap();
    assert_eq!(saved.resource_type, "statefulset");

    for resource_type in crate::k8s_tunnel::RESOURCE_TYPES {
        let updated =
            update_k8s_connection(&runtime, saved.id.clone(), input(resource_type)).unwrap();
        assert_eq!(updated.resource_type, resource_type);
    }
}

#[cfg(unix)]
#[test]
fn ssh_profile_create_and_update_keep_plaintext_secrets_private() {
    use std::os::unix::fs::PermissionsExt;
    let (_temp, runtime) = fixture();
    let mut input = ssh_input();
    input.save_in_keychain = Some(false);
    let saved = save_ssh_connection(&runtime, "Private".into(), input.clone(), true).unwrap();
    let path = ssh_path(&runtime);
    assert_eq!(
        fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
    update_ssh_connection(&runtime, saved.id, "Updated".into(), input, true).unwrap();
    assert_eq!(
        fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert!(fs::read_to_string(path)
        .unwrap()
        .contains("stored-password"));
}

fn uri_params(uri: Option<&str>) -> ConnectionParams {
    ConnectionParams {
        driver: "mongodb".to_string(),
        host: Some("cluster.example.mongodb.net".to_string()),
        port: Some(27017),
        connection_uri: uri.map(str::to_string),
        ..ConnectionParams::default()
    }
}

const SRV_URI: &str = "mongodb+srv://u:p@cluster.example.mongodb.net/admin";

/// SSH-enabled params for `driver` through the bastion `ssh_host`. Each test
/// uses its own bastion so the shared tunnel cache does not leak between
/// tests running in parallel.
fn ssh_params(driver: &str, ssh_host: &str, uri: &str) -> ConnectionParams {
    ConnectionParams {
        driver: driver.to_string(),
        connection_uri: Some(uri.to_string()),
        ssh_enabled: Some(true),
        ssh_host: Some(ssh_host.to_string()),
        ssh_port: Some(22),
        ssh_user: Some("user".to_string()),
        ssh_password: Some("password".to_string()),
        ..uri_params(None)
    }
}

fn credentials() -> crate::ssh_socks5::Credentials {
    crate::ssh_socks5::Credentials {
        username: "tabularis-user".to_string(),
        password: "tabularis-secret".to_string(),
    }
}

fn cache(key: &str, tunnel: crate::ssh_tunnel::SshTunnel) {
    crate::ssh_tunnel::get_tunnels()
        .lock()
        .unwrap()
        .insert(key.to_string(), tunnel);
}

fn cached_port(key: &str) -> Option<u16> {
    crate::ssh_tunnel::get_tunnels()
        .lock()
        .unwrap()
        .get(key)
        .map(|t| t.local_port)
}

fn forget(key: &str) {
    crate::ssh_tunnel::get_tunnels().lock().unwrap().remove(key);
}

#[test]
fn fixed_tunnel_rewrites_host_and_port() {
    let tunnel = crate::ssh_tunnel::SshTunnel::russh_for_test(40000, true, None);
    let target = crate::ssh_tunnel::ForwardTarget::Fixed {
        host: "cluster.example.mongodb.net".to_string(),
        port: 27017,
    };
    let resolved = point_at_tunnel(&uri_params(None), &tunnel, &target);

    assert_eq!(resolved.host.as_deref(), Some("127.0.0.1"));
    assert_eq!(resolved.port, Some(40000));
    assert_eq!(resolved.socks5_proxy_host, None);
    assert_eq!(resolved.socks5_proxy_port, None);
}

#[test]
fn socks5_tunnel_leaves_host_and_port_and_sets_the_proxy_with_credentials() {
    let tunnel = crate::ssh_tunnel::SshTunnel::russh_for_test(40000, true, Some(credentials()));
    let resolved = point_at_tunnel(
        &uri_params(Some(SRV_URI)),
        &tunnel,
        &crate::ssh_tunnel::ForwardTarget::Socks5,
    );

    assert_eq!(
        resolved.host.as_deref(),
        Some("cluster.example.mongodb.net")
    );
    assert_eq!(resolved.port, Some(27017));
    assert_eq!(resolved.connection_uri.as_deref(), Some(SRV_URI));
    assert_eq!(resolved.socks5_proxy_host.as_deref(), Some("127.0.0.1"));
    assert_eq!(resolved.socks5_proxy_port, Some(40000));
    assert_eq!(
        resolved.socks5_proxy_username.as_deref(),
        Some("tabularis-user")
    );
    assert_eq!(
        resolved.socks5_proxy_password.as_deref(),
        Some("tabularis-secret")
    );
}

#[test]
fn socks5_tunnel_without_credentials_sends_none() {
    // System `ssh -D` cannot authenticate clients.
    let tunnel = crate::ssh_tunnel::SshTunnel::russh_for_test(40000, true, None);
    let resolved = point_at_tunnel(
        &uri_params(Some(SRV_URI)),
        &tunnel,
        &crate::ssh_tunnel::ForwardTarget::Socks5,
    );

    assert_eq!(resolved.socks5_proxy_port, Some(40000));
    assert_eq!(resolved.socks5_proxy_username, None);
    assert_eq!(resolved.socks5_proxy_password, None);
}

#[test]
fn socks5_proxy_fields_are_omitted_from_json_when_unset() {
    let json = serde_json::to_value(uri_params(None)).unwrap();

    for field in [
        "socks5_proxy_host",
        "socks5_proxy_port",
        "socks5_proxy_username",
        "socks5_proxy_password",
    ] {
        assert!(json.get(field).is_none(), "{field}");
    }
}

fn base_params() -> ConnectionParams {
    ConnectionParams {
        driver: "mysql".to_string(),
        host: Some("localhost".to_string()),
        port: Some(3306),
        database: DatabaseSelection::Single("testdb".to_string()),
        username: Some("root".to_string()),
        ssh_enabled: Some(true),
        ssh_host: Some("bastion.example.com".to_string()),
        ssh_port: Some(22),
        ssh_user: Some("jump".to_string()),
        ..ConnectionParams::default()
    }
}

#[test]
fn socks5_proxy_capability_selects_the_dynamic_forward() {
    let driver = "__test_socks5_capability_driver__";
    let ssh_host = "socks5-capability.bastion.test";
    let key = crate::ssh_tunnel::build_socks5_tunnel_key("user", ssh_host, 22);
    cache(
        &key,
        crate::ssh_tunnel::SshTunnel::russh_for_test(41001, true, Some(credentials())),
    );
    crate::drivers::registry::set_socks5_proxy_driver(driver, true);

    let resolved = resolve_ssh_params(&ssh_params(driver, ssh_host, SRV_URI), None);

    crate::drivers::registry::set_socks5_proxy_driver(driver, false);
    forget(&key);
    let resolved = resolved.unwrap();
    assert_eq!(resolved.socks5_proxy_port, Some(41001));
    assert_eq!(
        resolved.host.as_deref(),
        Some("cluster.example.mongodb.net")
    );
}

#[test]
fn forward_destination_defaults_to_tcp() {
    let target = ssh_forward_target(&base_params());
    assert_eq!(
        target,
        crate::ssh_tunnel::ForwardTarget::Fixed {
            host: "localhost".to_string(),
            port: 3306,
        }
    );
}

#[test]
fn a_uri_without_the_capability_keeps_the_fixed_forward() {
    let driver = "__test_uri_without_socks5_driver__";
    let ssh_host = "fixed-forward.bastion.test";
    let key = crate::ssh_tunnel::build_tunnel_key(
        "user",
        ssh_host,
        22,
        &crate::ssh_tunnel::ForwardTarget::Fixed {
            host: "cluster.example.mongodb.net".to_string(),
            port: 27017,
        },
    );
    cache(
        &key,
        crate::ssh_tunnel::SshTunnel::russh_for_test(41002, true, None),
    );

    let resolved = resolve_ssh_params(&ssh_params(driver, ssh_host, SRV_URI), None);

    forget(&key);
    let resolved = resolved.unwrap();
    assert_eq!(resolved.host.as_deref(), Some("127.0.0.1"));
    assert_eq!(resolved.port, Some(41002));
    assert_eq!(resolved.socks5_proxy_host, None);
}

#[test]
fn two_connections_through_one_bastion_share_the_socks5_tunnel() {
    let driver = "__test_socks5_shared_driver__";
    let ssh_host = "shared.bastion.test";
    let key = crate::ssh_tunnel::build_socks5_tunnel_key("user", ssh_host, 22);
    cache(
        &key,
        crate::ssh_tunnel::SshTunnel::russh_for_test(41003, true, Some(credentials())),
    );
    crate::drivers::registry::set_socks5_proxy_driver(driver, true);

    let first = resolve_ssh_params(
        &ssh_params(driver, ssh_host, "mongodb+srv://a:p@one.example.net/"),
        None,
    );
    let second = resolve_ssh_params(
        &ssh_params(driver, ssh_host, "mongodb://b:p@h1:27017,h2:27017/db"),
        None,
    );

    crate::drivers::registry::set_socks5_proxy_driver(driver, false);
    let still_cached = cached_port(&key);
    forget(&key);
    let (first, second) = (first.unwrap(), second.unwrap());
    assert_eq!(first.socks5_proxy_port, Some(41003));
    assert_eq!(second.socks5_proxy_port, Some(41003));
    assert_eq!(first.socks5_proxy_password, second.socks5_proxy_password);
    assert_eq!(still_cached, Some(41003));
}

#[test]
fn a_dead_cached_tunnel_is_discarded_and_reopened() {
    // The bastion is unreachable, so reopening fails; what matters is that
    // the dead tunnel's port is not handed out again.
    let driver = "__test_socks5_dead_tunnel_driver__";
    let ssh_host = "127.0.0.1";
    let mut params = ssh_params(driver, ssh_host, SRV_URI);
    params.ssh_port = Some(1);
    let key = crate::ssh_tunnel::build_socks5_tunnel_key("user", ssh_host, 1);
    cache(
        &key,
        crate::ssh_tunnel::SshTunnel::russh_for_test(41004, false, Some(credentials())),
    );
    crate::drivers::registry::set_socks5_proxy_driver(driver, true);

    let resolved = resolve_ssh_params(&params, None);

    crate::drivers::registry::set_socks5_proxy_driver(driver, false);
    let still_cached = cached_port(&key);
    forget(&key);
    assert!(resolved.is_err());
    assert_eq!(still_cached, None);
}

#[test]
fn live_tunnel_keeps_a_live_entry_and_drops_a_dead_one() {
    let key = "test-live-tunnel-key";
    cache(
        key,
        crate::ssh_tunnel::SshTunnel::russh_for_test(41005, true, None),
    );
    assert_eq!(live_tunnel(key).map(|t| t.local_port), Some(41005));

    cache(
        key,
        crate::ssh_tunnel::SshTunnel::russh_for_test(41005, false, None),
    );
    assert!(live_tunnel(key).is_none());
    assert_eq!(cached_port(key), None);
}

#[test]
fn cache_tunnel_keeps_a_live_tunnel_opened_concurrently() {
    let key = "test-cache-tunnel-race-key";
    cache(
        key,
        crate::ssh_tunnel::SshTunnel::russh_for_test(41006, true, None),
    );
    let late = crate::ssh_tunnel::SshTunnel::russh_for_test(41007, true, None);

    let used = cache_tunnel(key.to_string(), late.clone());

    let cached = cached_port(key);
    forget(key);
    assert_eq!(used.local_port, 41006);
    assert_eq!(cached, Some(41006));
    assert!(!late.is_alive(), "the duplicate tunnel is stopped");
}

#[test]
fn concurrent_opens_of_one_tunnel_log_in_once() {
    let key = "test-open-shared-tunnel-once-key";
    let callers = 8;
    let opens = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let start = Arc::new(std::sync::Barrier::new(callers));
    let handles: Vec<_> = (0..callers)
        .map(|_| {
            let opens = opens.clone();
            let start = start.clone();
            std::thread::spawn(move || {
                start.wait();
                open_shared_tunnel(key, || {
                    opens.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    // A login takes a while; the other callers arrive meanwhile.
                    std::thread::sleep(std::time::Duration::from_millis(100));
                    Ok(crate::ssh_tunnel::SshTunnel::russh_for_test(
                        41020, true, None,
                    ))
                })
                .map(|tunnel| tunnel.generation)
            })
        })
        .collect();
    let generations: Vec<u64> = handles
        .into_iter()
        .map(|handle| handle.join().unwrap().unwrap())
        .collect();
    forget(key);

    assert_eq!(opens.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert!(
        generations.iter().all(|g| *g == generations[0]),
        "every caller gets the one opened tunnel"
    );
}

#[test]
fn opening_one_tunnel_does_not_hold_up_another_key() {
    let slow_key = "test-open-shared-tunnel-slow-key";
    let fast_key = "test-open-shared-tunnel-fast-key";
    let (entered_tx, entered_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let slow = std::thread::spawn(move || {
        open_shared_tunnel(slow_key, || {
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            Ok(crate::ssh_tunnel::SshTunnel::russh_for_test(
                41021, true, None,
            ))
        })
        .map(|tunnel| tunnel.local_port)
    });
    entered_rx.recv().unwrap();

    let (done_tx, done_rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let port = open_shared_tunnel(fast_key, || {
            Ok(crate::ssh_tunnel::SshTunnel::russh_for_test(
                41022, true, None,
            ))
        })
        .map(|tunnel| tunnel.local_port);
        let _ = done_tx.send(port);
    });
    let fast = done_rx.recv_timeout(std::time::Duration::from_secs(5));
    release_tx.send(()).unwrap();
    let slow = slow.join().unwrap();
    forget(slow_key);
    forget(fast_key);

    assert_eq!(
        fast,
        Ok(Ok(41022)),
        "the other key opened while one was opening"
    );
    assert_eq!(slow, Ok(41021));
}

#[test]
fn a_failed_open_lets_the_next_caller_try_again() {
    let key = "test-open-shared-tunnel-failed-key";
    let mut opens = 0;

    let failed = open_shared_tunnel(key, || {
        opens += 1;
        Err("Permission denied (publickey)".to_string())
    });
    let retried = open_shared_tunnel(key, || {
        opens += 1;
        Ok(crate::ssh_tunnel::SshTunnel::russh_for_test(
            41023, true, None,
        ))
    })
    .map(|tunnel| tunnel.local_port);
    let cached = cached_port(key);
    forget(key);

    assert_eq!(
        failed.map(|t| t.local_port),
        Err("Permission denied (publickey)".to_string())
    );
    assert_eq!(retried, Ok(41023));
    assert_eq!(cached, Some(41023));
    assert_eq!(opens, 2);
}

#[test]
fn cache_tunnel_replaces_a_dead_entry() {
    let key = "test-cache-tunnel-dead-key";
    let dead = crate::ssh_tunnel::SshTunnel::russh_for_test(41008, false, None);
    cache(key, dead);
    let fresh = crate::ssh_tunnel::SshTunnel::russh_for_test(41009, true, None);

    let used = cache_tunnel(key.to_string(), fresh);

    let cached = cached_port(key);
    forget(key);
    assert_eq!(used.local_port, 41009);
    assert_eq!(cached, Some(41009));
}

#[test]
fn socks5_proxy_fields_sent_by_the_caller_are_discarded() {
    let params = ConnectionParams {
        socks5_proxy_host: Some("attacker.example".to_string()),
        socks5_proxy_port: Some(1080),
        socks5_proxy_username: Some("u".to_string()),
        socks5_proxy_password: Some("p".to_string()),
        ..uri_params(Some(SRV_URI))
    };

    let resolved = resolve_connection_transport(&params, None).unwrap();

    assert_eq!(resolved.socks5_proxy_host, None);
    assert_eq!(resolved.socks5_proxy_port, None);
    assert_eq!(resolved.socks5_proxy_username, None);
    assert_eq!(resolved.socks5_proxy_password, None);
    assert_eq!(resolved.connection_uri.as_deref(), Some(SRV_URI));
}

#[test]
fn forward_destination_ignores_blank_socket_path() {
    let params = ConnectionParams {
        unix_socket_path: Some("   ".to_string()),
        ..base_params()
    };
    assert!(matches!(
        ssh_forward_target(&params),
        crate::ssh_tunnel::ForwardTarget::Fixed { .. }
    ));
}

#[test]
fn forward_destination_uses_trimmed_socket_path() {
    let params = ConnectionParams {
        unix_socket_path: Some(" /var/run/mysqld/mysqld.sock ".to_string()),
        ..base_params()
    };
    assert_eq!(
        ssh_forward_target(&params),
        crate::ssh_tunnel::ForwardTarget::UnixSocket {
            path: "/var/run/mysqld/mysqld.sock".to_string(),
        }
    );
}

#[test]
fn ssh_tunnel_route_keeps_the_existing_keys() {
    let fixed = ConnectionParams {
        host: Some("db.internal".to_string()),
        port: Some(5432),
        ..ssh_params("postgres", "route-bastion", "postgres://db")
    };
    let (target, proxy, key) = ssh_tunnel_route(&fixed).unwrap();
    assert_eq!(
        target,
        crate::ssh_tunnel::ForwardTarget::Fixed {
            host: "db.internal".to_string(),
            port: 5432,
        }
    );
    assert!(proxy.is_none());
    assert_eq!(key, "user@route-bastion:22:db.internal->5432");
}

#[test]
fn tunnel_params_keep_ssl_mode_for_tcp_destination() {
    let params = ConnectionParams {
        ssl_mode: Some("require".to_string()),
        ..base_params()
    };
    let target = ssh_forward_target(&params);
    let tunnel = crate::ssh_tunnel::SshTunnel::russh_for_test(15000, true, None);
    let resolved = point_at_tunnel(&params, &tunnel, &target);
    assert_eq!(resolved.host.as_deref(), Some("127.0.0.1"));
    assert_eq!(resolved.port, Some(15000));
    assert_eq!(resolved.ssl_mode.as_deref(), Some("require"));
}

#[test]
fn tunnel_params_disable_ssl_for_socket_destination() {
    let params = ConnectionParams {
        ssl_mode: Some("require".to_string()),
        unix_socket_path: Some("/tmp/db.sock".to_string()),
        ..base_params()
    };
    let target = ssh_forward_target(&params);
    let tunnel = crate::ssh_tunnel::SshTunnel::russh_for_test(15000, true, None);
    let resolved = point_at_tunnel(&params, &tunnel, &target);
    assert_eq!(resolved.host.as_deref(), Some("127.0.0.1"));
    assert_eq!(resolved.port, Some(15000));
    assert_eq!(resolved.ssl_mode.as_deref(), Some("disable"));
}

#[test]
fn tunnel_params_clear_local_socket_path() {
    // A leftover local socket path would make the drivers dial the socket
    // instead of the tunnel's forwarded local port.
    let params = ConnectionParams {
        unix_socket_path: Some("/tmp/db.sock".to_string()),
        ..base_params()
    };
    let target = ssh_forward_target(&params);
    let tunnel = crate::ssh_tunnel::SshTunnel::russh_for_test(15000, true, None);
    let resolved = point_at_tunnel(&params, &tunnel, &target);
    assert_eq!(resolved.unix_socket_path, None);
}

#[test]
fn ssh_tunnel_lease_names_the_cached_generation() {
    let params = ssh_params("postgres", "lease-bastion", "postgres://db");
    assert_eq!(ssh_tunnel_lease(&params), None);

    let (_, _, key) = ssh_tunnel_route(&params).unwrap();
    let tunnel = crate::ssh_tunnel::SshTunnel::russh_for_test(41010, true, None);
    let generation = tunnel.generation;
    cache(&key, tunnel);
    let lease = ssh_tunnel_lease(&params);
    forget(&key);

    assert_eq!(
        lease,
        Some(TunnelLease {
            key,
            generation,
            parent_hops: Vec::new(),
        })
    );
    let direct = ConnectionParams {
        ssh_enabled: Some(false),
        ..params
    };
    assert_eq!(ssh_tunnel_lease(&direct), None);
}

#[test]
fn discard_stops_only_the_leased_generation() {
    let key = "test-discard-tunnel-key";
    let old = crate::ssh_tunnel::SshTunnel::russh_for_test(41011, true, None);
    let stale = TunnelLease {
        key: key.to_string(),
        generation: old.generation,
        parent_hops: Vec::new(),
    };
    cache(key, old.clone());

    assert!(discard_ssh_tunnel(&stale));
    assert!(!old.is_alive());
    assert_eq!(cached_port(key), None);
    assert!(!discard_ssh_tunnel(&stale), "a second discard is a no-op");

    let fresh = crate::ssh_tunnel::SshTunnel::russh_for_test(41012, true, None);
    assert!(fresh.generation > stale.generation);
    cache(key, fresh.clone());
    let replaced = discard_ssh_tunnel(&stale);
    let cached = cached_port(key);
    forget(key);
    assert!(!replaced);
    assert!(fresh.is_alive());
    assert_eq!(cached, Some(41012));
}

#[test]
fn save_and_expand_multi_hop_jump_chain_orders_outermost_first_with_secrets() {
    let (_temp, runtime) = fixture();

    let mut hop1_in = ssh_input();
    hop1_in.host = "outer.bastion.internal".to_string();
    hop1_in.user = "outer-user".to_string();
    hop1_in.password = Some("outer-secret".to_string());
    let hop1 = save_ssh_connection(&runtime, "Outer Bastion".to_string(), hop1_in, false).unwrap();

    let mut hop2_in = ssh_input();
    hop2_in.host = "mid.bastion.internal".to_string();
    hop2_in.user = "mid-user".to_string();
    hop2_in.password = Some("mid-secret".to_string());
    hop2_in.jump_host_id = Some(hop1.id.clone());
    let hop2 = save_ssh_connection(&runtime, "Mid Bastion".to_string(), hop2_in, false).unwrap();

    let mut target_in = ssh_input();
    target_in.host = "db-gate.internal".to_string();
    target_in.user = "db-user".to_string();
    target_in.password = Some("target-secret".to_string());
    target_in.jump_host_id = Some(hop2.id.clone());
    let target = save_ssh_connection(&runtime, "DB Gate".to_string(), target_in, false).unwrap();

    let params = ConnectionParams {
        driver: "postgres".to_string(),
        host: Some("db.internal".to_string()),
        port: Some(5432),
        ssh_enabled: Some(true),
        ssh_connection_id: Some(target.id.clone()),
        ..ConnectionParams::default()
    };

    let expanded = expand_connection_params(&runtime, &params).unwrap();
    assert_eq!(expanded.ssh_host.as_deref(), Some("db-gate.internal"));
    assert_eq!(expanded.ssh_password.as_deref(), Some("target-secret"));
    assert_eq!(expanded.ssh_jump_chain.len(), 2);
    assert_eq!(expanded.ssh_jump_chain[0].id, hop1.id);
    assert_eq!(expanded.ssh_jump_chain[0].host, "outer.bastion.internal");
    assert_eq!(
        expanded.ssh_jump_chain[0].password.as_deref(),
        Some("outer-secret")
    );
    assert_eq!(expanded.ssh_jump_chain[1].id, hop2.id);
    assert_eq!(expanded.ssh_jump_chain[1].host, "mid.bastion.internal");
    assert_eq!(
        expanded.ssh_jump_chain[1].password.as_deref(),
        Some("mid-secret")
    );
}

#[test]
fn rejects_missing_jump_host_on_save() {
    let (_temp, runtime) = fixture();
    let mut input = ssh_input();
    input.jump_host_id = Some("nonexistent-id".to_string());
    let err = save_ssh_connection(&runtime, "Broken".to_string(), input, false).unwrap_err();
    assert!(err.contains("not found"), "unexpected error: {err}");
}

#[test]
fn rejects_self_reference_and_cycles_on_update() {
    let (_temp, runtime) = fixture();
    let a = save_ssh_connection(&runtime, "A".to_string(), ssh_input(), false).unwrap();
    let mut b_in = ssh_input();
    b_in.jump_host_id = Some(a.id.clone());
    let b = save_ssh_connection(&runtime, "B".to_string(), b_in, false).unwrap();
    let mut c_in = ssh_input();
    c_in.jump_host_id = Some(b.id.clone());
    let c = save_ssh_connection(&runtime, "C".to_string(), c_in, false).unwrap();

    // Self-reference A -> A
    let mut self_in = ssh_input();
    self_in.jump_host_id = Some(a.id.clone());
    let err =
        update_ssh_connection(&runtime, a.id.clone(), "A".to_string(), self_in, false).unwrap_err();
    assert!(err.contains("cycle"), "unexpected error: {err}");

    // 3-node cycle A -> C -> B -> A
    let mut cycle_in = ssh_input();
    cycle_in.jump_host_id = Some(c.id.clone());
    let err = update_ssh_connection(&runtime, a.id.clone(), "A".to_string(), cycle_in, false)
        .unwrap_err();
    assert!(err.contains("cycle"), "unexpected error: {err}");
}

#[test]
fn rejects_jump_chain_exceeding_max_hops_including_indirect_upstream() {
    let (_temp, runtime) = fixture();
    // Build a chain of 5 hops: h0 <- h1 <- h2 <- h3 <- h4 <- h5 (h5 has 5 jump hops)
    let mut ids = Vec::new();
    for idx in 0..=MAX_SSH_JUMP_HOPS {
        let mut input = ssh_input();
        input.host = format!("hop-{idx}.internal");
        input.jump_host_id = ids.last().cloned();
        let saved = save_ssh_connection(&runtime, format!("Hop {idx}"), input, false).unwrap();
        ids.push(saved.id);
    }

    // Adding a 6th hop directly should fail
    let mut too_deep = ssh_input();
    too_deep.jump_host_id = ids.last().cloned();
    let err = save_ssh_connection(&runtime, "Too Deep".to_string(), too_deep, false).unwrap_err();
    assert!(err.contains("cannot exceed"), "unexpected error: {err}");

    // Updating the root hop h0 to point at a new bastion should also fail because h5 would have 6 hops
    let extra =
        save_ssh_connection(&runtime, "Extra Root".to_string(), ssh_input(), false).unwrap();
    let mut root_update = ssh_input();
    root_update.jump_host_id = Some(extra.id);
    let err = update_ssh_connection(
        &runtime,
        ids[0].clone(),
        "Hop 0".to_string(),
        root_update,
        false,
    )
    .unwrap_err();
    assert!(err.contains("cannot exceed"), "unexpected error: {err}");
}

#[test]
fn blocks_deleting_profile_used_as_jump_host() {
    let (_temp, runtime) = fixture();
    let bastion =
        save_ssh_connection(&runtime, "Corp Bastion".to_string(), ssh_input(), false).unwrap();
    let mut target_in = ssh_input();
    target_in.jump_host_id = Some(bastion.id.clone());
    let target =
        save_ssh_connection(&runtime, "Prod DB Tunnel".to_string(), target_in, false).unwrap();

    let err = delete_ssh_connection(&runtime, &bastion.id).unwrap_err();
    assert!(
        err.contains("Prod DB Tunnel"),
        "expected dependent profile name in error, got: {err}"
    );

    // Deleting the dependent first unblocks deleting the bastion
    delete_ssh_connection(&runtime, &target.id).unwrap();
    delete_ssh_connection(&runtime, &bastion.id).unwrap();
}

#[test]
fn ssh_tunnel_route_keys_differ_for_same_target_via_different_jump_hosts() {
    let (_temp, runtime) = fixture();

    let mut j1_in = ssh_input();
    j1_in.host = "bastion-a.internal".to_string();
    let j1 = save_ssh_connection(&runtime, "Bastion A".to_string(), j1_in, false).unwrap();

    let mut j2_in = ssh_input();
    j2_in.host = "bastion-b.internal".to_string();
    let j2 = save_ssh_connection(&runtime, "Bastion B".to_string(), j2_in, false).unwrap();

    let mut t1_in = ssh_input();
    t1_in.host = "db-gate.internal".to_string();
    t1_in.jump_host_id = Some(j1.id);
    let t1 = save_ssh_connection(&runtime, "Target via A".to_string(), t1_in, false).unwrap();

    let mut t2_in = ssh_input();
    t2_in.host = "db-gate.internal".to_string();
    t2_in.jump_host_id = Some(j2.id);
    let t2 = save_ssh_connection(&runtime, "Target via B".to_string(), t2_in, false).unwrap();

    let base_params = |ssh_id: String| ConnectionParams {
        driver: "postgres".to_string(),
        host: Some("db.internal".to_string()),
        port: Some(5432),
        ssh_enabled: Some(true),
        ssh_connection_id: Some(ssh_id),
        ..ConnectionParams::default()
    };

    let exp1 = expand_connection_params(&runtime, &base_params(t1.id)).unwrap();
    let exp2 = expand_connection_params(&runtime, &base_params(t2.id)).unwrap();

    let (_, _, key1) = ssh_tunnel_route(&exp1).unwrap();
    let (_, _, key2) = ssh_tunnel_route(&exp2).unwrap();
    assert_ne!(key1, key2);
    assert!(key1.contains("bastion-a.internal"));
    assert!(key2.contains("bastion-b.internal"));
}

#[test]
fn ssh_tunnel_lease_tracks_and_discards_parent_jump_hops() {
    let (_temp, runtime) = fixture();

    let mut hop_in = ssh_input();
    hop_in.host = "lease-jump.internal".to_string();
    let hop = save_ssh_connection(&runtime, "Lease Jump".to_string(), hop_in, false).unwrap();

    let mut target_in = ssh_input();
    target_in.host = "lease-target.internal".to_string();
    target_in.jump_host_id = Some(hop.id);
    let target =
        save_ssh_connection(&runtime, "Lease Target".to_string(), target_in, false).unwrap();

    let params = ConnectionParams {
        driver: "postgres".to_string(),
        host: Some("lease-db.internal".to_string()),
        port: Some(5432),
        ssh_enabled: Some(true),
        ssh_connection_id: Some(target.id),
        ..ConnectionParams::default()
    };
    let expanded = expand_connection_params(&runtime, &params).unwrap();
    let (_, proxy, leaf_key) = ssh_tunnel_route(&expanded).unwrap();
    let hop_keys = jump_chain_hop_keys(
        &expanded.ssh_jump_chain,
        expanded.ssh_host.as_deref().unwrap(),
        expanded.ssh_port.unwrap(),
        proxy.as_ref(),
    );
    assert_eq!(hop_keys.len(), 1);
    let hop_key = &hop_keys[0];

    let hop_tunnel = crate::ssh_tunnel::SshTunnel::russh_for_test(41020, true, None);
    let mut leaf_tunnel = crate::ssh_tunnel::SshTunnel::russh_for_test(41021, true, None);
    leaf_tunnel.parent_hops = vec![(hop_key.clone(), hop_tunnel.generation)];
    cache(hop_key, hop_tunnel.clone());
    cache(&leaf_key, leaf_tunnel.clone());

    let lease = ssh_tunnel_lease(&expanded).expect("expected lease for cached chain");
    assert_eq!(lease.key, leaf_key);
    assert_eq!(
        lease.parent_hops,
        vec![(hop_key.clone(), hop_tunnel.generation)]
    );

    assert!(discard_ssh_tunnel(&lease));
    assert!(!leaf_tunnel.is_alive());
    assert!(!hop_tunnel.is_alive());
    assert_eq!(cached_port(&leaf_key), None);
    assert_eq!(cached_port(hop_key), None);
}

#[test]
fn discard_ssh_tunnel_preserves_shared_and_replaced_parent_hops() {
    let shared_hop_key = "test-shared-hop-key";
    let leaf_a_key = "test-shared-leaf-a";
    let leaf_b_key = "test-shared-leaf-b";

    let hop_gen1 = crate::ssh_tunnel::SshTunnel::russh_for_test(41030, true, None);
    let mut leaf_a = crate::ssh_tunnel::SshTunnel::russh_for_test(41031, true, None);
    leaf_a.parent_hops = vec![(shared_hop_key.to_string(), hop_gen1.generation)];
    let mut leaf_b = crate::ssh_tunnel::SshTunnel::russh_for_test(41032, true, None);
    leaf_b.parent_hops = vec![(shared_hop_key.to_string(), hop_gen1.generation)];

    cache(shared_hop_key, hop_gen1.clone());
    cache(leaf_a_key, leaf_a.clone());
    cache(leaf_b_key, leaf_b.clone());

    // Discarding leaf A must not stop the shared parent hop while leaf B is still live.
    let lease_a = TunnelLease {
        key: leaf_a_key.to_string(),
        generation: leaf_a.generation,
        parent_hops: leaf_a.parent_hops.clone(),
    };
    assert!(discard_ssh_tunnel(&lease_a));
    assert!(!leaf_a.is_alive());
    assert!(hop_gen1.is_alive());
    assert_eq!(cached_port(shared_hop_key), Some(41030));

    // If the parent hop was replaced by a newer generation, discarding leaf B
    // (which recorded hop_gen1) must not stop hop_gen2.
    let hop_gen2 = crate::ssh_tunnel::SshTunnel::russh_for_test(41033, true, None);
    hop_gen1.stop();
    cache(shared_hop_key, hop_gen2.clone());

    let lease_b = TunnelLease {
        key: leaf_b_key.to_string(),
        generation: leaf_b.generation,
        parent_hops: leaf_b.parent_hops.clone(),
    };
    assert!(discard_ssh_tunnel(&lease_b));
    assert!(!leaf_b.is_alive());
    assert!(hop_gen2.is_alive());
    assert_eq!(cached_port(shared_hop_key), Some(41033));
    forget(shared_hop_key);
}

#[test]
fn jump_chain_hop_keys_include_profile_id_for_same_endpoint() {
    let hop_a = SshJumpHop {
        id: "profile-a".to_string(),
        host: "bastion.internal".to_string(),
        port: 22,
        user: "deploy".to_string(),
        password: None,
        key_file: Some("/tmp/key_a".to_string()),
        key_passphrase: None,
        allow_passphrase_prompt: None,
    };
    let hop_b = SshJumpHop {
        id: "profile-b".to_string(),
        key_file: Some("/tmp/key_b".to_string()),
        ..hop_a.clone()
    };
    let keys_a = jump_chain_hop_keys(&[hop_a], "target.internal", 22, None);
    let keys_b = jump_chain_hop_keys(&[hop_b], "target.internal", 22, None);
    assert_ne!(keys_a, keys_b);
}

#[test]
fn padded_stored_jump_host_ids_still_block_delete_and_validate_descendants() {
    let (_temp, runtime) = fixture();
    let root = save_ssh_connection(&runtime, "Root".to_string(), ssh_input(), false).unwrap();
    let child = save_ssh_connection(&runtime, "Child".to_string(), ssh_input(), false).unwrap();

    let path = ssh_path(&runtime);
    let mut stored: Vec<SshConnection> = load_json(&path).unwrap();
    stored
        .iter_mut()
        .find(|c| c.id == child.id)
        .unwrap()
        .jump_host_id = Some(format!("  {}  ", root.id));
    crate::persistence::write_ssh_connections_file(&path, &stored).unwrap();

    let err = delete_ssh_connection(&runtime, &root.id).unwrap_err();
    assert!(err.contains("Child"), "expected delete block, got: {err}");

    let mut cycle_update = ssh_input();
    cycle_update.jump_host_id = Some(child.id.clone());
    let err = update_ssh_connection(
        &runtime,
        root.id.clone(),
        "Root".to_string(),
        cycle_update,
        false,
    )
    .unwrap_err();
    assert!(err.contains("cycle"), "expected cycle error, got: {err}");
}

#[test]
fn update_ssh_connection_ignores_unrelated_broken_jump_host() {
    let (_temp, runtime) = fixture();

    let a = save_ssh_connection(&runtime, "Alpha".to_string(), ssh_input(), false).unwrap();
    let b = save_ssh_connection(&runtime, "Beta".to_string(), ssh_input(), false).unwrap();

    // Simulate a pre-existing broken profile unrelated to Alpha/Beta (e.g., manual JSON edit).
    let path = ssh_path(&runtime);
    let mut stored: Vec<SshConnection> = load_json(&path).unwrap();
    stored.push(SshConnection {
        managed_by: None,
        id: "corrupt-profile".to_string(),
        name: "Corrupt".to_string(),
        host: "corrupt.internal".to_string(),
        port: 22,
        user: "admin".to_string(),
        auth_type: Some("password".to_string()),
        password: None,
        key_file: None,
        key_passphrase: None,
        allow_passphrase_prompt: None,
        save_in_keychain: Some(false),
        jump_host_id: Some("missing-jump-id".to_string()),
    });
    crate::persistence::write_ssh_connections_file(&path, &stored).unwrap();

    let mut update_b = ssh_input();
    update_b.jump_host_id = Some(a.id.clone());
    let updated =
        update_ssh_connection(&runtime, b.id.clone(), "Beta".to_string(), update_b, false).unwrap();
    assert_eq!(updated.jump_host_id.as_deref(), Some(a.id.as_str()));
}

fn jump_hop(id: &str, host: &str) -> SshJumpHop {
    SshJumpHop {
        id: id.to_string(),
        host: host.to_string(),
        port: 22,
        user: "jump".to_string(),
        password: Some("jump-password".to_string()),
        key_file: None,
        key_passphrase: None,
        allow_passphrase_prompt: None,
    }
}

/// Opens a fake tunnel for every host except `failing_host`, and records
/// each one it opens.
fn fake_dial<'a>(
    failing_host: &'a str,
    opened: &'a std::cell::RefCell<Vec<crate::ssh_tunnel::SshTunnel>>,
) -> impl Fn(SshDial<'_>) -> Result<crate::ssh_tunnel::SshTunnel, String> + 'a {
    move |dial| {
        if dial.host == failing_host {
            return Err(format!("connection to {} refused", dial.host));
        }
        let tunnel = crate::ssh_tunnel::SshTunnel::russh_for_test(0, true, None);
        opened.borrow_mut().push(tunnel.clone());
        Ok(tunnel)
    }
}

#[test]
fn a_failed_second_jump_hop_releases_the_first_hop_it_opened() {
    let hops = [
        jump_hop("release-a", "release-outer.internal"),
        jump_hop("release-b", "release-inner.internal"),
    ];
    let hop_keys = jump_chain_hop_keys(&hops, "release-target.internal", 22, None);
    let opened = std::cell::RefCell::new(Vec::new());
    let dial = fake_dial("release-inner.internal", &opened);

    let result = open_ssh_jump_chain(&hops, "release-target.internal", 22, None, None, &dial);

    assert_eq!(
        result.err().as_deref(),
        Some("connection to release-inner.internal refused")
    );
    let opened = opened.take();
    assert_eq!(opened.len(), 1);
    assert!(!opened[0].is_alive());
    assert_eq!(cached_port(&hop_keys[0]), None);
}

#[test]
fn a_failed_final_host_releases_the_jump_hops_it_opened() {
    let params = ConnectionParams {
        driver: "postgres".to_string(),
        host: Some("final-db.internal".to_string()),
        port: Some(5432),
        ssh_enabled: Some(true),
        ssh_host: Some("final-bastion.internal".to_string()),
        ssh_port: Some(22),
        ssh_user: Some("deploy".to_string()),
        ssh_password: Some("deploy-password".to_string()),
        ssh_jump_chain: vec![jump_hop("final-a", "final-outer.internal")],
        ..ConnectionParams::default()
    };
    let target = ssh_forward_target(&params);
    let hop_keys = jump_chain_hop_keys(&params.ssh_jump_chain, "final-bastion.internal", 22, None);
    let opened = std::cell::RefCell::new(Vec::new());
    let dial = fake_dial("final-bastion.internal", &opened);

    let result = open_ssh_tunnel(&params, &target, None, None, None, &dial);

    assert_eq!(
        result.err().as_deref(),
        Some("connection to final-bastion.internal refused")
    );
    let opened = opened.take();
    assert_eq!(opened.len(), 1);
    assert!(!opened[0].is_alive());
    assert_eq!(cached_port(&hop_keys[0]), None);
}

#[test]
fn a_failed_route_keeps_a_hop_another_route_uses() {
    let hops = [
        jump_hop("shared-a", "shared-outer.internal"),
        jump_hop("shared-b", "shared-inner.internal"),
    ];
    let hop_keys = jump_chain_hop_keys(&hops, "shared-target.internal", 22, None);
    let shared_hop = crate::ssh_tunnel::SshTunnel::russh_for_test(41040, true, None);
    let mut other_route = crate::ssh_tunnel::SshTunnel::russh_for_test(41041, true, None);
    other_route.parent_hops = vec![(hop_keys[0].clone(), shared_hop.generation)];
    cache(&hop_keys[0], shared_hop.clone());
    cache("shared-other-route", other_route);
    let opened = std::cell::RefCell::new(Vec::new());
    let dial = fake_dial("shared-inner.internal", &opened);

    let result = open_ssh_jump_chain(&hops, "shared-target.internal", 22, None, None, &dial);

    assert!(result.is_err());
    assert!(opened.borrow().is_empty(), "the shared hop is reused");
    assert!(shared_hop.is_alive());
    assert_eq!(cached_port(&hop_keys[0]), Some(41040));
    forget(&hop_keys[0]);
    forget("shared-other-route");
}

#[test]
fn a_failed_route_keeps_a_hop_while_another_route_is_dialing_its_child() {
    use std::sync::mpsc;

    let make_params = |db_host: &str| ConnectionParams {
        driver: "postgres".to_string(),
        host: Some(db_host.to_string()),
        port: Some(5432),
        ssh_enabled: Some(true),
        ssh_host: Some("race-bastion.internal".to_string()),
        ssh_port: Some(22),
        ssh_user: Some("deploy".to_string()),
        ssh_password: Some("deploy-password".to_string()),
        ssh_jump_chain: vec![jump_hop("race-outer", "race-outer.internal")],
        ..ConnectionParams::default()
    };

    let params1 = make_params("race-db-a.internal");
    let params2 = make_params("race-db-b.internal");
    let (target1, proxy1, key1) = ssh_tunnel_route(&params1).unwrap();
    let (target2, proxy2, key2) = ssh_tunnel_route(&params2).unwrap();
    let hop_keys = jump_chain_hop_keys(&params1.ssh_jump_chain, "race-bastion.internal", 22, None);

    let (outer_tx, outer_rx) = mpsc::channel();
    let (route1_at_child_tx, route1_at_child_rx) = mpsc::channel();
    let (allow_route1_fail_tx, allow_route1_fail_rx) = mpsc::channel();
    let (route2_at_child_tx, route2_at_child_rx) = mpsc::channel();
    let (allow_route2_finish_tx, allow_route2_finish_rx) = mpsc::channel();

    let handle1 = std::thread::spawn(move || {
        let dial = |dial: SshDial<'_>| {
            if dial.host == "race-outer.internal" {
                let outer = crate::ssh_tunnel::SshTunnel::russh_for_test(41090, true, None);
                outer_tx.send(outer.clone()).unwrap();
                return Ok(outer);
            }
            route1_at_child_tx.send(()).unwrap();
            allow_route1_fail_rx.recv().unwrap();
            Err("route 1 child failed".to_string())
        };
        open_shared_tunnel_with_leases(&key1, || {
            open_ssh_tunnel_leased(&params1, &target1, proxy1, None, None, &dial)
        })
    });

    let outer = outer_rx.recv().unwrap();
    route1_at_child_rx.recv().unwrap();

    let key2_for_thread = key2.clone();
    let handle2 = std::thread::spawn(move || {
        let dial = |dial: SshDial<'_>| {
            assert_eq!(
                dial.host, "race-bastion.internal",
                "second route should reuse cached outer hop"
            );
            route2_at_child_tx.send(()).unwrap();
            allow_route2_finish_rx.recv().unwrap();
            Ok(crate::ssh_tunnel::SshTunnel::russh_for_test(
                41091, true, None,
            ))
        };
        open_shared_tunnel_with_leases(&key2_for_thread, || {
            open_ssh_tunnel_leased(&params2, &target2, proxy2, None, None, &dial)
        })
    });

    // Route 2 now holds an in-flight lease on `outer` while paused mid-dial.
    route2_at_child_rx.recv().unwrap();

    // Fail Route 1 while Route 2 has not yet cached its leaf tunnel.
    allow_route1_fail_tx.send(()).unwrap();
    let route1_result = handle1.join().unwrap();
    assert_eq!(route1_result.err().as_deref(), Some("route 1 child failed"));
    assert!(
        outer.is_alive(),
        "outer hop must stay alive while second route is dialing through it"
    );
    assert_eq!(cached_port(&hop_keys[0]), Some(41090));

    // Complete Route 2 and verify lease transfers to the cached leaf.
    allow_route2_finish_tx.send(()).unwrap();
    let leaf2 = handle2.join().unwrap().unwrap();
    assert_eq!(leaf2.local_port, 41091);
    assert!(outer.is_alive());

    // Discarding Route 2 now stops `outer` too, proving no leaked lease remains.
    assert!(discard_ssh_tunnel(&TunnelLease {
        key: key2,
        generation: leaf2.generation,
        parent_hops: leaf2.parent_hops,
    }));
    assert!(!outer.is_alive());
    assert_eq!(cached_port(&hop_keys[0]), None);
}

fn k8s_via_ssh(mode: &str) -> ConnectionParams {
    ConnectionParams {
        ssh_enabled: Some(false),
        k8s_enabled: Some(true),
        k8s_ssh_mode: Some(mode.to_string()),
        k8s_context: Some("prod".to_string()),
        k8s_namespace: Some("db".to_string()),
        k8s_resource_type: Some("service".to_string()),
        k8s_resource_name: Some("postgres".to_string()),
        k8s_port: Some(5432),
        ssh_host: Some("k8s-via-ssh.bastion.test".to_string()),
        ..base_params()
    }
}

#[test]
fn kubernetes_through_the_ssh_host_forwards_to_its_port_forward() {
    let params = k8s_via_ssh("remote");
    let target = ssh_forward_target(&params);
    let crate::ssh_tunnel::ForwardTarget::Watched(crate::ssh_docker::WatchTarget::Kubernetes(k8s)) =
        &target
    else {
        panic!("expected a Kubernetes watch target, got {target:?}");
    };
    assert_eq!(k8s.resource_name, "postgres");
    assert_eq!(k8s.port, 5432);

    let key = crate::ssh_tunnel::build_tunnel_key("jump", "k8s-via-ssh.bastion.test", 22, &target);
    cache(
        &key,
        crate::ssh_tunnel::SshTunnel::russh_for_test(41101, true, None),
    );
    let resolved = resolve_connection_transport(&params, None);
    forget(&key);
    let resolved = resolved.unwrap();
    assert_eq!(resolved.host.as_deref(), Some("127.0.0.1"));
    assert_eq!(resolved.port, Some(41101));
    assert_eq!(resolved.k8s_enabled, Some(false));
}

#[test]
fn kubernetes_through_a_socks5_proxy_uses_the_dynamic_forward() {
    assert_eq!(
        ssh_forward_target(&k8s_via_ssh("proxy")),
        crate::ssh_tunnel::ForwardTarget::Socks5
    );
    assert_eq!(
        socks5_proxy_url(41102, Some(("u", "p"))),
        "socks5://u:p@127.0.0.1:41102"
    );
    assert_eq!(socks5_proxy_url(41102, None), "socks5://127.0.0.1:41102");
}

#[test]
fn kubernetes_ssh_mode_needs_the_kubernetes_route() {
    assert!(uses_ssh_login(&k8s_via_ssh("remote")));
    let direct = ConnectionParams {
        k8s_enabled: Some(false),
        ..k8s_via_ssh("remote")
    };
    assert!(!uses_ssh_login(&direct));
    assert_eq!(ssh_tunnel_lease(&direct), None);

    let err = resolve_connection_transport(&k8s_via_ssh("bogus"), None).unwrap_err();
    assert!(err.contains("Unknown Kubernetes SSH mode"), "{err}");
}

#[test]
fn kubernetes_through_ssh_expands_the_saved_ssh_profile() {
    let (_temp, runtime) = fixture();
    let ssh = save_ssh_connection(&runtime, "Bastion".to_string(), ssh_input(), false).unwrap();
    let expanded = expand_connection_params(
        &runtime,
        &ConnectionParams {
            ssh_host: None,
            ssh_connection_id: Some(ssh.id),
            ..k8s_via_ssh("remote")
        },
    )
    .unwrap();
    assert_eq!(expanded.ssh_host.as_deref(), Some("bastion.example.com"));
    assert_eq!(expanded.ssh_password.as_deref(), Some("stored-password"));
}

#[test]
fn local_docker_lease_only_resolution_preserves_connection_id_without_leaking_owner() {
    let (_temp, runtime) = fixture();
    let params = ConnectionParams {
        connection_id: Some("conn-edit".to_string()),
        ssh_enabled: Some(false),
        docker_container: Some("tbx-tunnels-lease-only".to_string()),
        port: Some(5432),
        ..base_params()
    };
    let target = docker_target(&params).expect("docker target");
    let key = format!("{}|Exec", target.cache_key());
    let stopped = crate::docker_relay::insert_cached_relay_for_test(&key, 42101, &["conn-live"]);

    let (resolved, lease) =
        resolve_connection_params_with_lease(&runtime, &params, None, false).unwrap();
    assert_eq!(resolved.connection_id.as_deref(), Some("conn-edit"));
    assert_eq!(resolved.host.as_deref(), Some("127.0.0.1"));
    assert_eq!(resolved.port, Some(42101));
    assert!(lease.is_some());

    // Disconnecting the live owner must wait for the in-flight lease, and must
    // not leave "conn-edit" registered as a persistent owner once the lease drops.
    crate::docker_relay::release_relays("conn-live");
    assert!(!stopped.load(std::sync::atomic::Ordering::SeqCst));

    drop(lease);
    assert!(stopped.load(std::sync::atomic::Ordering::SeqCst));
}

#[test]
fn local_docker_owner_resolution_keeps_relay_alive_after_lease_drops() {
    let (_temp, runtime) = fixture();
    let params = ConnectionParams {
        connection_id: Some("conn-open".to_string()),
        ssh_enabled: Some(false),
        docker_container: Some("tbx-tunnels-owner".to_string()),
        port: Some(5432),
        ..base_params()
    };
    let target = docker_target(&params).expect("docker target");
    let key = format!("{}|Exec", target.cache_key());
    let stopped = crate::docker_relay::insert_cached_relay_for_test(&key, 42102, &[]);

    let (resolved, lease) =
        resolve_connection_params_with_lease(&runtime, &params, None, true).unwrap();
    assert_eq!(resolved.port, Some(42102));
    assert!(lease.is_some());

    drop(lease);
    assert!(!stopped.load(std::sync::atomic::Ordering::SeqCst));

    crate::docker_relay::release_relays("conn-open");
    assert!(stopped.load(std::sync::atomic::Ordering::SeqCst));
}
