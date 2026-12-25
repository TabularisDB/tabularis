use super::*;

fn named(name: &str) -> DockerTarget {
    DockerTarget {
        container: Some(name.to_string()),
        compose_project: None,
        compose_service: None,
        network: None,
        port: 5432,
    }
}

#[test]
fn relay_mode_defaults_to_exec() {
    assert_eq!(RelayMode::parse(None), Ok(RelayMode::Exec));
    assert_eq!(RelayMode::parse(Some(" ")), Ok(RelayMode::Exec));
    assert_eq!(RelayMode::parse(Some("exec")), Ok(RelayMode::Exec));
    assert_eq!(RelayMode::parse(Some("run")), Ok(RelayMode::Run));
    assert!(RelayMode::parse(Some("socat")).is_err());
}

#[test]
fn exec_script_tries_nc_then_socat_then_bash() {
    let script = exec_script(5432);
    let nc = script.find("exec nc 127.0.0.1 5432").unwrap();
    let socat = script.find("exec socat - TCP:127.0.0.1:5432").unwrap();
    let bash = script.find("/dev/tcp/127.0.0.1/5432").unwrap();
    assert!(nc < socat && socat < bash);
    assert!(script.trim_end().ends_with("exit 127"));
}

#[test]
fn exec_relay_runs_the_script_in_the_container() {
    let args = relay_args(RelayMode::Exec, "abc123", 3306, "unused");
    assert_eq!(&args[..5], ["exec", "-i", "abc123", "sh", "-c"]);
    assert_eq!(args[5], exec_script(3306));
}

#[test]
fn run_relay_joins_the_container_network_namespace() {
    let args = relay_args(RelayMode::Run, "abc123", 3306, "tabularis-relay-x");
    let joined = args.join(" ");
    assert!(joined.starts_with("run --rm -i --name tabularis-relay-x --label tabularis.relay="));
    assert!(joined.ends_with(&format!(
        "--network container:abc123 {SIDECAR_IMAGE} nc 127.0.0.1 3306"
    )));
}

#[test]
fn lookup_by_name_is_anchored_and_escapes_dots() {
    assert_eq!(
        lookup_args(&named("app.db-1")),
        ["ps", "-q", "--filter", r"name=^/?app\.db-1$"]
    );
}

#[test]
fn lookup_by_compose_filters_on_labels() {
    let target = DockerTarget {
        container: None,
        compose_project: Some("shop".into()),
        compose_service: Some("db".into()),
        network: None,
        port: 5432,
    };
    assert_eq!(
        lookup_args(&target),
        [
            "ps",
            "-q",
            "--filter",
            "label=com.docker.compose.project=shop",
            "--filter",
            "label=com.docker.compose.service=db",
        ]
    );

    let service_only = DockerTarget {
        compose_project: None,
        ..target
    };
    assert_eq!(
        lookup_args(&service_only),
        [
            "ps",
            "-q",
            "--filter",
            "label=com.docker.compose.service=db"
        ]
    );
}

#[test]
fn lookup_ignores_a_blank_container_next_to_a_service() {
    let target = DockerTarget {
        container: Some(" ".into()),
        compose_project: Some("".into()),
        compose_service: Some("db".into()),
        network: None,
        port: 5432,
    };
    assert_eq!(
        lookup_args(&target),
        [
            "ps",
            "-q",
            "--filter",
            "label=com.docker.compose.service=db"
        ]
    );
}

#[test]
fn a_hex_container_of_twelve_or_more_is_also_looked_up_by_id() {
    assert_eq!(
        id_lookup_args(&named("3f2a9c1b0d4e")).unwrap(),
        ["ps", "-q", "--filter", "id=3f2a9c1b0d4e"]
    );
    assert_eq!(id_lookup_args(&named("db")), None);
    assert_eq!(id_lookup_args(&named("postgres-main")), None);
}

#[test]
fn only_sidecars_of_dead_processes_on_this_host_are_orphaned() {
    let alive = |pid| pid == 10;
    assert!(orphaned_owner("box:11", "box", alive));
    assert!(!orphaned_owner("box:10", "box", alive));
    assert!(!orphaned_owner("other:11", "box", alive));
    // The label of a Tabularis that predates the host in it.
    assert!(!orphaned_owner("11", "box", alive));
}

/// A cached relay without a listener, for the cache rules.
fn cache(key: &str, owners: &[&str]) -> Arc<AtomicBool> {
    insert_cached_relay_for_test(key, 1, owners)
}

#[test]
fn a_conflicting_target_does_not_reuse_a_cached_relay() {
    let target = named("tbx-conflict-db");
    cache(&format!("{}|Exec", target.cache_key()), &[]);
    let conflicting = DockerTarget {
        compose_service: Some("other".into()),
        ..target
    };
    let error = ensure_relay(&conflicting, RelayMode::Exec, None).expect_err("conflict");
    assert!(error.contains("not both"), "{error}");
}

#[test]
fn disconnecting_retires_only_relays_it_was_the_last_user_of() {
    let shared = cache("tbx-release-shared", &["tbx-a", "tbx-b"]);
    let own = cache("tbx-release-own", &["tbx-a"]);
    let test_only = cache("tbx-release-test", &[]);
    release_relays("tbx-a");
    assert!(!shared.load(Ordering::SeqCst));
    assert!(own.load(Ordering::SeqCst));
    assert!(!test_only.load(Ordering::SeqCst));
    let relays = relays().lock().unwrap();
    assert!(relays.contains_key("tbx-release-shared"));
    assert!(!relays.contains_key("tbx-release-own"));
    assert!(relays.contains_key("tbx-release-test"));
}

#[test]
fn disconnecting_waits_for_an_active_operation_lease_before_stopping() {
    let target = named("tbx-lease-disconnect");
    let key = format!("{}|Exec", target.cache_key());
    let stopped = cache(&key, &["tbx-lease-disconnect-conn"]);

    let (port, lease) = ensure_relay(&target, RelayMode::Exec, None).expect("reuse");
    assert_eq!(port, 1);

    release_relays("tbx-lease-disconnect-conn");
    assert!(
        !stopped.load(Ordering::SeqCst),
        "relay must stay alive while lease is held"
    );
    {
        let cache = relays().lock().unwrap();
        let entry = cache
            .get(&key)
            .expect("relay must remain cached while leased");
        assert!(entry.owners.is_empty());
        assert_eq!(entry.leases, 1);
    }

    drop(lease);
    assert!(
        stopped.load(Ordering::SeqCst),
        "relay must stop when last lease drops after owners disconnected"
    );
    assert!(!relays().lock().unwrap().contains_key(&key));
}

#[test]
fn dropping_a_lease_keeps_relay_running_while_a_saved_owner_remains() {
    let target = named("tbx-lease-owner-stays");
    let key = format!("{}|Exec", target.cache_key());
    let stopped = cache(&key, &["tbx-lease-owner-stays-conn"]);

    let (_port, lease) = ensure_relay(&target, RelayMode::Exec, None).expect("reuse");
    drop(lease);

    assert!(!stopped.load(Ordering::SeqCst));
    {
        let cache = relays().lock().unwrap();
        let entry = cache
            .get(&key)
            .expect("relay remains cached for saved owner");
        assert!(entry.owners.contains("tbx-lease-owner-stays-conn"));
        assert_eq!(entry.leases, 0);
    }

    release_relays("tbx-lease-owner-stays-conn");
    assert!(stopped.load(Ordering::SeqCst));
    assert!(!relays().lock().unwrap().contains_key(&key));
}

#[test]
fn concurrent_ownerless_leases_retire_relay_only_when_the_last_lease_drops() {
    let target = named("tbx-lease-concurrent");
    let key = format!("{}|Exec", target.cache_key());
    let stopped = cache(&key, &[]);

    let (_, lease1) = ensure_relay(&target, RelayMode::Exec, None).expect("lease 1");
    let (_, lease2) = ensure_relay(&target, RelayMode::Exec, None).expect("lease 2");
    assert_eq!(relays().lock().unwrap().get(&key).unwrap().leases, 2);

    drop(lease1);
    assert!(!stopped.load(Ordering::SeqCst));
    assert_eq!(relays().lock().unwrap().get(&key).unwrap().leases, 1);

    drop(lease2);
    assert!(stopped.load(Ordering::SeqCst));
    assert!(!relays().lock().unwrap().contains_key(&key));
}

#[test]
fn stale_lease_does_not_decrement_or_stop_a_replacement_relay() {
    let target = named("tbx-lease-aba");
    let key = format!("{}|Exec", target.cache_key());
    let _old_stopped = cache(&key, &[]);
    let (_, stale_lease) = ensure_relay(&target, RelayMode::Exec, None).expect("old lease");

    // Simulate the old relay being replaced under the same cache key with a newer generation ID.
    let new_stopped = cache(&key, &[]);
    let (_, active_lease) = ensure_relay(&target, RelayMode::Exec, None).expect("new lease");
    assert_eq!(relays().lock().unwrap().get(&key).unwrap().leases, 1);

    drop(stale_lease);
    assert!(
        !new_stopped.load(Ordering::SeqCst),
        "stale lease must not stop the replacement relay"
    );
    assert_eq!(
        relays().lock().unwrap().get(&key).unwrap().leases,
        1,
        "stale lease must not decrement the replacement relay's lease count"
    );

    drop(active_lease);
    assert!(new_stopped.load(Ordering::SeqCst));
    assert!(!relays().lock().unwrap().contains_key(&key));
}

#[test]
fn first_container_id_skips_blank_lines() {
    assert_eq!(first_container_id("\n  \nabc\ndef\n"), Some("abc".into()));
    assert_eq!(first_container_id(""), None);
}

/// Against the local Docker daemon:
/// `cargo test --no-default-features --lib docker_relay::tests::live -- --ignored --test-threads=1`
mod live {
    use super::*;
    use std::io::{Read, Write};
    use std::time::Duration;

    const TAG_PORT: u16 = 7000;

    /// Removes the test containers even when an assertion fails.
    struct Containers(Vec<String>);

    impl Drop for Containers {
        fn drop(&mut self) {
            for name in &self.0 {
                let _ = docker(&["rm", "-f", name]);
            }
        }
    }

    fn docker(args: &[&str]) -> String {
        let output = std::process::Command::new("docker")
            .args(args)
            .output()
            .expect("docker");
        assert!(
            output.status.success() || args[0] == "rm",
            "docker {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    fn unique(prefix: &str) -> String {
        format!("{prefix}-{}", uuid::Uuid::new_v4().simple())
    }

    /// A busybox container answering every connection with `tag`.
    fn start_tag_server(name: &str, tag: &str) {
        let script = format!("while true; do echo {tag} | nc -l -p {TAG_PORT}; done");
        docker(&[
            "run",
            "-d",
            "--name",
            name,
            SIDECAR_IMAGE,
            "sh",
            "-c",
            &script,
        ]);
    }

    fn read_tag(port: u16) -> String {
        // The server may still be starting: retry until it answers.
        for _ in 0..50 {
            if let Ok(mut stream) = TcpStream::connect(("127.0.0.1", port)) {
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut out = String::new();
                let _ = stream.read_to_string(&mut out);
                if !out.trim().is_empty() {
                    return out.trim().to_string();
                }
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        panic!("no answer through the relay on port {port}");
    }

    fn target(name: &str, port: u16) -> DockerTarget {
        DockerTarget {
            container: Some(name.to_string()),
            compose_project: None,
            compose_service: None,
            network: None,
            port,
        }
    }

    #[test]
    #[ignore = "needs a local Docker daemon"]
    fn exec_relay_follows_a_recreated_container() {
        let name = unique("tbx-relay-exec");
        let _guard = Containers(vec![name.clone()]);
        start_tag_server(&name, "first");
        let relay = DockerRelay::start(target(&name, TAG_PORT), RelayMode::Exec).unwrap();
        assert_eq!(read_tag(relay.local_port()), "first");

        docker(&["rm", "-f", &name]);
        start_tag_server(&name, "second");
        assert_eq!(read_tag(relay.local_port()), "second");
        relay.stop();
    }

    #[test]
    #[ignore = "needs a local Docker daemon"]
    fn run_relay_reaches_the_container_and_removes_its_sidecar() {
        let name = unique("tbx-relay-run");
        let _guard = Containers(vec![name.clone()]);
        start_tag_server(&name, "via-sidecar");
        let relay = DockerRelay::start(target(&name, TAG_PORT), RelayMode::Run).unwrap();
        assert_eq!(read_tag(relay.local_port()), "via-sidecar");
        relay.stop();

        let label = format!("label={SIDECAR_LABEL}={}", sidecar_owner());
        for _ in 0..50 {
            if docker(&["ps", "-aq", "--filter", &label]).trim().is_empty() {
                return;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        panic!("the helper container was not removed");
    }

    #[test]
    #[ignore = "needs a local Docker daemon"]
    fn exec_relay_falls_back_to_bash_without_nc() {
        // postgres:17 is Debian-based: bash, but neither nc nor socat.
        let name = unique("tbx-relay-bash");
        let _guard = Containers(vec![name.clone()]);
        docker(&[
            "run",
            "-d",
            "--name",
            &name,
            "-e",
            "POSTGRES_PASSWORD=x",
            "postgres:17",
        ]);
        let relay = DockerRelay::start(target(&name, 5432), RelayMode::Exec).unwrap();
        // An SSLRequest gets a one-byte answer, S or N, once the server is up.
        for _ in 0..100 {
            if let Ok(mut stream) = TcpStream::connect(("127.0.0.1", relay.local_port())) {
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let _ = stream.write_all(&[0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]);
                let mut reply = [0u8; 1];
                if stream.read_exact(&mut reply).is_ok() {
                    assert!(matches!(&reply, b"S" | b"N"), "reply {reply:?}");
                    relay.stop();
                    return;
                }
            }
            std::thread::sleep(Duration::from_millis(300));
        }
        panic!("postgres did not answer through the bash relay");
    }

    #[test]
    #[ignore = "needs a local Docker daemon"]
    fn bash_relay_closes_when_the_database_does() {
        let name = unique("tbx-relay-bash-eof");
        let _guard = Containers(vec![name.clone()]);
        docker(&[
            "run",
            "-d",
            "--name",
            &name,
            "-e",
            "POSTGRES_PASSWORD=x",
            "postgres:17",
        ]);
        let relay = DockerRelay::start(target(&name, 5432), RelayMode::Exec).unwrap();
        // A startup packet with an unknown protocol version: postgres
        // answers with an error and closes, while this client keeps its side
        // open.
        let bad_startup = [0, 0, 0, 8, 0, 9, 0, 0];
        for _ in 0..100 {
            if let Ok(mut stream) = TcpStream::connect(("127.0.0.1", relay.local_port())) {
                stream
                    .set_read_timeout(Some(Duration::from_secs(10)))
                    .unwrap();
                let _ = stream.write_all(&bad_startup);
                let mut reply = Vec::new();
                match stream.read_to_end(&mut reply) {
                    Ok(_) if reply.first() == Some(&b'E') => {
                        relay.stop();
                        return;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        panic!("the relay stayed open after postgres closed");
                    }
                    _ => {}
                }
            }
            std::thread::sleep(Duration::from_millis(300));
        }
        panic!("postgres did not answer through the bash relay");
    }

    #[test]
    #[ignore = "needs a local Docker daemon"]
    fn a_container_is_found_by_its_id() {
        let name = unique("tbx-relay-id");
        let _guard = Containers(vec![name.clone()]);
        start_tag_server(&name, "by-id");
        let id = docker(&["ps", "-q", "--filter", &format!("name={name}")]);
        let relay = DockerRelay::start(target(id.trim(), TAG_PORT), RelayMode::Exec).unwrap();
        assert_eq!(read_tag(relay.local_port()), "by-id");
        relay.stop();
    }

    #[test]
    #[ignore = "needs a local Docker daemon"]
    fn missing_container_fails_to_start() {
        let error = DockerRelay::start(target(&unique("tbx-missing"), 5432), RelayMode::Exec)
            .err()
            .expect("no container");
        assert!(error.contains("No running Docker container"), "{error}");
    }
}
