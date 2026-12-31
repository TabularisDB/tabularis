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
pub(super) fn cache(key: &str, owners: &[&str]) -> Arc<AtomicBool> {
    // ensure_relay would otherwise start the real orphan sweep (`docker ps`).
    ORPHAN_SWEEP.call_once(|| {});
    let stopped = Arc::new(AtomicBool::new(false));
    relays().lock().unwrap().insert(
        key.to_string(),
        CachedRelay {
            relay: DockerRelay {
                local_port: 1,
                stopped: Arc::clone(&stopped),
            },
            owners: owners.iter().map(|o| o.to_string()).collect(),
            leases: 0,
            released: false,
        },
    );
    stopped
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
fn a_disconnect_leaves_the_relay_to_a_connection_test_using_it() {
    let target = named("tbx-lease-db");
    let key = format!("{}|Exec", target.cache_key());
    let stopped = cache(&key, &["tbx-lease-saved"]);
    // A connection test reuses the saved connection's relay.
    let lease = ensure_relay(&target, RelayMode::Exec, None).unwrap();
    release_relays("tbx-lease-saved");
    assert!(!stopped.load(Ordering::SeqCst), "stopped under the test");
    assert!(relays().lock().unwrap().contains_key(&key));
    drop(lease);
    assert!(stopped.load(Ordering::SeqCst), "outlived its last user");
    assert!(!relays().lock().unwrap().contains_key(&key));
}

#[test]
fn returning_a_lease_stops_no_relay_a_saved_connection_still_uses() {
    let owned = named("tbx-lease-owned");
    let owned_stopped = cache(&format!("{}|Exec", owned.cache_key()), &["tbx-lease-a"]);
    drop(ensure_relay(&owned, RelayMode::Exec, None).unwrap());
    assert!(!owned_stopped.load(Ordering::SeqCst));

    // One only connection tests used lives until shutdown, as before.
    let test_only = named("tbx-lease-test-only");
    let test_only_stopped = cache(&format!("{}|Exec", test_only.cache_key()), &[]);
    drop(ensure_relay(&test_only, RelayMode::Exec, None).unwrap());
    assert!(!test_only_stopped.load(Ordering::SeqCst));

    // Disconnected during a test, then connected again before it ended.
    let reconnected = named("tbx-lease-reconnected");
    let reconnected_stopped = cache(
        &format!("{}|Exec", reconnected.cache_key()),
        &["tbx-lease-b"],
    );
    let lease = ensure_relay(&reconnected, RelayMode::Exec, None).unwrap();
    release_relays("tbx-lease-b");
    ensure_relay(&reconnected, RelayMode::Exec, Some("tbx-lease-b")).unwrap();
    drop(lease);
    assert!(!reconnected_stopped.load(Ordering::SeqCst));
}

#[test]
fn a_lease_kept_until_shutdown_leaves_a_released_relay_running() {
    let target = named("tbx-lease-kept");
    let key = format!("{}|Exec", target.cache_key());
    let stopped = cache(&key, &["tbx-lease-kept-saved"]);
    let test = ensure_relay(&target, RelayMode::Exec, None).unwrap();
    release_relays("tbx-lease-kept-saved");
    // Reused meanwhile by a caller that dials after giving its lease back.
    ensure_relay(&target, RelayMode::Exec, None)
        .unwrap()
        .keep_until_shutdown();
    drop(test);
    assert!(!stopped.load(Ordering::SeqCst), "stopped under the caller");
    assert_eq!(relays().lock().unwrap()[&key].leases, 0);

    // Kept on a relay a saved connection uses: its disconnect still stops it.
    let owned = named("tbx-lease-kept-owned");
    let owned_stopped = cache(
        &format!("{}|Exec", owned.cache_key()),
        &["tbx-lease-kept-a"],
    );
    ensure_relay(&owned, RelayMode::Exec, None)
        .unwrap()
        .keep_until_shutdown();
    release_relays("tbx-lease-kept-a");
    assert!(owned_stopped.load(Ordering::SeqCst), "outlived its owner");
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
