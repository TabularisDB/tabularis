use super::*;

fn container(name: &str) -> DockerTarget {
    DockerTarget {
        container: Some(name.to_string()),
        compose_project: None,
        compose_service: None,
        network: None,
        port: 5432,
    }
}

fn service(project: Option<&str>, service: &str) -> DockerTarget {
    DockerTarget {
        container: None,
        compose_project: project.map(str::to_string),
        compose_service: Some(service.to_string()),
        network: None,
        port: 5432,
    }
}

mod validate {
    use super::*;

    #[test]
    fn accepts_docker_names() {
        assert!(container("myapp-postgres-1").validate().is_ok());
        assert!(container("db_1.internal").validate().is_ok());
        assert!(service(Some("myapp"), "postgres").validate().is_ok());
    }

    #[test]
    fn rejects_shell_metacharacters() {
        for bad in [
            "db;rm -rf /",
            "db$(id)",
            "db name",
            "-db",
            "db'",
            "db|x",
            "db\nx",
        ] {
            assert!(container(bad).validate().is_err(), "{bad:?} was accepted");
        }
        let mut target = service(Some("my app"), "postgres");
        assert!(target.validate().unwrap_err().contains("Compose project"));
        target = container("db");
        target.network = Some("net`x`".to_string());
        assert!(target.validate().unwrap_err().contains("network"));
    }

    #[test]
    fn needs_exactly_one_selector() {
        let mut target = container("db");
        target.compose_service = Some("postgres".to_string());
        assert!(target.validate().unwrap_err().contains("not both"));

        target.container = Some("  ".to_string());
        target.compose_service = None;
        assert!(target
            .validate()
            .unwrap_err()
            .contains("Set a Docker container"));
    }

    #[test]
    fn needs_a_port() {
        let mut target = container("db");
        target.port = 0;
        assert!(target.validate().unwrap_err().contains("port"));
    }

    #[test]
    fn configured_ignores_blank_fields() {
        assert!(!DockerTarget::is_configured(&None, &Some(" ".to_string())));
        assert!(DockerTarget::is_configured(&Some("db".to_string()), &None));
        assert!(DockerTarget::is_configured(
            &None,
            &Some("postgres".to_string())
        ));
    }
}

mod watch_script {
    use super::*;

    #[test]
    fn container_looks_up_and_watches_by_name() {
        let script = container("myapp-db-1").watch_script().unwrap();
        assert!(script.contains("id=$(echo myapp-db-1 2>&1)"));
        assert!(script.contains(
            "--filter event=start --filter event=die --filter container=myapp-db-1 --format"
        ));
    }

    #[test]
    fn compose_service_uses_labels_so_recreated_containers_match() {
        let script = service(Some("myapp"), "postgres").watch_script().unwrap();
        let filters = "--filter label=com.docker.compose.service=postgres \
                       --filter label=com.docker.compose.project=myapp";
        assert!(script.contains(&format!("id=$(docker ps -q {filters} 2>&1)")));
        assert!(script.contains(&format!("--filter event=die {filters} --format")));
        assert!(script.contains("Compose service 'myapp/postgres' is not running"));
    }

    #[test]
    fn invalid_target_produces_no_script() {
        assert!(container("x;y").watch_script().is_err());
    }
}

mod parse_report {
    use super::*;

    #[test]
    fn single_network_address() {
        assert_eq!(
            container("db").parse_report(r#"ok true myapp_default="172.18.0.3""#),
            Some(Ok("172.18.0.3".to_string()))
        );
    }

    #[test]
    fn host_network_is_the_ssh_hosts_loopback() {
        assert_eq!(
            container("db").parse_report(r#"ok true host="""#),
            Some(Ok("127.0.0.1".to_string()))
        );
    }

    #[test]
    fn several_networks_need_a_choice() {
        let line = r#"ok true backend="172.18.0.3" frontend="172.19.0.5""#;
        let err = container("db").parse_report(line).unwrap().unwrap_err();
        assert!(err.contains("several Docker networks (backend, frontend)"));

        let mut target = container("db");
        target.network = Some("frontend".to_string());
        assert_eq!(
            target.parse_report(line),
            Some(Ok("172.19.0.5".to_string()))
        );

        target.network = Some("other".to_string());
        let err = target.parse_report(line).unwrap().unwrap_err();
        assert!(err.contains("not attached to Docker network 'other'"));
    }

    #[test]
    fn stopped_container_is_an_error() {
        let err = container("db")
            .parse_report(r#"ok false bridge="""#)
            .unwrap()
            .unwrap_err();
        assert_eq!(err, "container 'db' is not running");
    }

    #[test]
    fn container_without_address_is_an_error() {
        let err = container("db")
            .parse_report("ok true")
            .unwrap()
            .unwrap_err();
        assert!(err.contains("no IP address"));
    }

    #[test]
    fn docker_errors_are_passed_through() {
        let line = "err permission denied while trying to connect to the Docker daemon socket";
        let err = container("db").parse_report(line).unwrap().unwrap_err();
        assert_eq!(
            err,
            "container 'db': permission denied while trying to connect to the Docker daemon socket"
        );
    }

    #[test]
    fn other_output_is_ignored() {
        assert_eq!(container("db").parse_report("Welcome to Ubuntu"), None);
        assert_eq!(container("db").parse_report(""), None);
    }
}

mod address {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn a_recreated_container_replaces_the_address() {
        let target = WatchTarget::Docker(container("db"));
        let address = DockerAddress::new();
        address.feed(&target, r#"ok true net="172.18.0.3""#);
        assert_eq!(
            address.current(),
            Some(Ok(("172.18.0.3".to_string(), 5432)))
        );

        // The watcher reports again on the new container's `start` event.
        address.feed(&target, r#"ok true net="172.18.0.9""#);
        assert_eq!(
            address.current(),
            Some(Ok(("172.18.0.9".to_string(), 5432)))
        );
    }

    #[test]
    fn banners_do_not_clear_the_address() {
        let target = WatchTarget::Docker(container("db"));
        let address = DockerAddress::new();
        address.feed(&target, r#"ok true net="172.18.0.3""#);
        address.feed(&target, "Last login: today");
        assert_eq!(
            address.current(),
            Some(Ok(("172.18.0.3".to_string(), 5432)))
        );
    }

    #[test]
    fn wait_first_returns_the_first_report() {
        let address = Arc::new(DockerAddress::new());
        let feeder = address.clone();
        let handle = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            feeder.feed(
                &WatchTarget::Docker(container("db")),
                "err docker was not found on the SSH host",
            );
        });
        let result = address.wait_first(Duration::from_secs(5));
        handle.join().unwrap();
        assert!(result.unwrap_err().contains("docker was not found"));
    }

    #[test]
    fn wait_first_times_out() {
        let err = DockerAddress::new()
            .wait_first(Duration::from_millis(10))
            .unwrap_err();
        assert!(err.contains("Timed out"));
    }
}

#[test]
fn line_buffer_joins_split_chunks() {
    let mut lines = Vec::new();
    let mut buffer = LineBuffer::default();
    buffer.push(b"ok true ne", |l| lines.push(l.to_string()));
    buffer.push(b"t=1.2.3.4\r\nerr x\npartial", |l| {
        lines.push(l.to_string())
    });
    assert_eq!(lines, ["ok true net=1.2.3.4", "err x"]);
}

#[test]
fn cache_key_has_no_address() {
    let mut target = service(Some("app"), "db");
    target.network = Some("backend".to_string());
    assert_eq!(target.cache_key(), "compose=app/db@backend:5432");
    assert_eq!(container("db").cache_key(), "container=db@:5432");
}

mod container_list {
    use super::*;

    const COMPOSE_LINE: &str = r#"{"Command":"\"docker-entrypoint.s…\"","CreatedAt":"2026-12-20 10:00:00 +0100 CET","ID":"abc","Image":"postgres:17-alpine","Labels":"com.docker.compose.project=myapp,com.docker.compose.project.config_files=/srv/a.yml,/srv/b.yml,com.docker.compose.service=db","LocalVolumes":"1","Mounts":"x","Names":"myapp-db-1","Networks":"myapp_default","Ports":"5432/tcp","RunningFor":"1 hour","Size":"0B","State":"running","Status":"Up 1 hour"}"#;

    #[test]
    fn reads_compose_labels_ports_and_networks() {
        let containers = parse_container_list(COMPOSE_LINE);
        assert_eq!(
            containers,
            [DockerContainerInfo {
                name: "myapp-db-1".to_string(),
                image: "postgres:17-alpine".to_string(),
                compose_project: Some("myapp".to_string()),
                compose_service: Some("db".to_string()),
                ports: vec![5432],
                networks: vec!["myapp_default".to_string()],
            }]
        );
    }

    #[test]
    fn plain_container_has_no_compose_fields_and_sorted_output() {
        let output = format!(
            "Welcome!\n{}\n{}\n",
            r#"{"Names":"zeta","Image":"redis","Labels":"","Ports":"6379/tcp","Networks":"bridge,extra"}"#,
            r#"{"Names":"alpha","Image":"mysql","Labels":"","Ports":"","Networks":"bridge"}"#,
        );
        let containers = parse_container_list(&output);
        assert_eq!(containers.len(), 2);
        assert_eq!(containers[0].name, "alpha");
        assert!(containers[0].ports.is_empty());
        assert_eq!(containers[1].compose_project, None);
        assert_eq!(containers[1].networks, ["bridge", "extra"]);
    }

    #[test]
    fn ports_use_the_container_side_and_skip_udp() {
        assert_eq!(
            container_ports("0.0.0.0:5433->5432/tcp, [::]:5433->5432/tcp, 53/udp, 8000-8002/tcp"),
            [5432, 8000, 8001, 8002]
        );
        assert!(container_ports("1-60000/tcp, garbage").is_empty());
    }

    #[test]
    fn empty_output_is_an_empty_list() {
        assert!(parse_container_list("").is_empty());
    }
}

/// When `docker events` ends (the daemon restarted), the script must end the
/// whole session: the backgrounded heartbeat would otherwise hold the channel
/// open and keep a tunnel that can no longer follow the container.
#[cfg(unix)]
#[test]
fn script_ends_the_session_when_docker_events_stops() {
    use std::io::{Read, Write};
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::Duration;

    let dir = tempfile::tempdir().unwrap();
    let docker = dir.path().join("docker");
    // `inspect` answers, `events` exits at once like a stopped daemon.
    std::fs::write(
        &docker,
        "#!/bin/sh\n[ \"$1\" = inspect ] && echo 'true net=\"10.0.0.2\"'\nexit 0\n",
    )
    .unwrap();
    std::fs::set_permissions(&docker, std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = format!(
        "{}:{}",
        dir.path().display(),
        std::env::var("PATH").unwrap()
    );

    let mut child = Command::new("sh")
        .arg("-s")
        .env("PATH", path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // The script's `kill 0` must only reach its own process group.
        .process_group(0)
        .spawn()
        .unwrap();
    let script = container("db").watch_script().unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(script.as_bytes())
        .unwrap();

    // The channel closes only once every process holding stdout is gone.
    let mut stdout = child.stdout.take().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut out = String::new();
        let _ = stdout.read_to_string(&mut out);
        let _ = tx.send(out);
    });
    let out = rx.recv_timeout(Duration::from_secs(5));
    // Leaves nothing behind whatever the outcome: `-pid` is the script's group.
    let _ = Command::new("kill")
        .args(["--", &format!("-{}", child.id())])
        .output();
    let _ = child.wait();
    let out = out.expect("the watch script kept the session open after docker events stopped");
    assert!(out.contains("ok true net=\"10.0.0.2\""), "{out}");
    assert!(out.contains("err docker events stopped"), "{out}");
}
