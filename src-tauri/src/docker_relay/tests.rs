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

        let label = format!("label={SIDECAR_LABEL}={}", std::process::id());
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
    fn missing_container_fails_to_start() {
        let error = DockerRelay::start(target(&unique("tbx-missing"), 5432), RelayMode::Exec)
            .err()
            .expect("no container");
        assert!(error.contains("No running Docker container"), "{error}");
    }
}
