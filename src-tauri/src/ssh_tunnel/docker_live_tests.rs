//! End-to-end check of the Docker target against a real `sshd` and Docker: a
//! container recreated with a new IP is reached through the same cached
//! tunnel, on both SSH backends.
//!
//! Needs Docker (the user in the `docker` group), `sshd` and `ssh-keygen`.
//! Ignored by default; run with (one at a time, since each test creates a
//! Docker network and hosts often have few free address pools):
//! `cargo test --no-default-features --lib docker_live -- --ignored --test-threads=1`
//!
//! The throwaway `sshd` listens on 127.0.0.1 with a host key kept under
//! `target/`, and both backends record it in `~/.ssh/known_hosts`.

use super::*;
use crate::ssh_docker::{DockerTarget, WatchTarget};
use std::io::Read;
use std::path::PathBuf;
use std::sync::atomic::AtomicUsize;

static FIXTURES: AtomicUsize = AtomicUsize::new(0);

fn run(program: &str, args: &[&str]) -> String {
    let output = Command::new(program).args(args).output().unwrap();
    assert!(
        output.status.success(),
        "{program} {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

fn keygen(path: &Path) {
    // Tests run in parallel and ssh-keygen refuses to overwrite a key.
    static KEYGEN: Mutex<()> = Mutex::new(());
    let _guard = KEYGEN.lock().unwrap_or_else(|e| e.into_inner());
    if !path.exists() {
        run(
            "ssh-keygen",
            &[
                "-q",
                "-t",
                "ed25519",
                "-N",
                "",
                "-f",
                path.to_str().unwrap(),
            ],
        );
    }
}

/// Creates `name`, falling back to an explicit subnet when Docker's default
/// address pools are used up (common on machines with many Compose projects).
fn create_network(name: &str) {
    let auto = Command::new("docker")
        .args(["network", "create", name])
        .output()
        .unwrap();
    if auto.status.success() {
        return;
    }
    for octet in 200..=250u8 {
        let subnet = format!("10.{octet}.77.0/24");
        let explicit = Command::new("docker")
            .args(["network", "create", "--subnet", &subnet, name])
            .output()
            .unwrap();
        if explicit.status.success() {
            return;
        }
    }
    panic!(
        "could not create Docker network {name}: {}",
        String::from_utf8_lossy(&auto.stderr)
    );
}

/// A local `sshd` for the current user plus a Docker network and a container
/// on it that answers every TCP connection on 5432 with its tag.
struct Fixture {
    _dir: tempfile::TempDir,
    sshd: Child,
    ssh_port: u16,
    user: String,
    key: PathBuf,
    network: String,
    container: String,
    subnet_base: String,
}

impl Fixture {
    fn start() -> Self {
        let id = format!(
            "tbx-docker-live-{}-{}",
            std::process::id(),
            FIXTURES.fetch_add(1, Ordering::Relaxed)
        );
        let keys = Path::new(env!("CARGO_MANIFEST_DIR")).join("target/ssh-docker-live");
        std::fs::create_dir_all(&keys).unwrap();
        // Stable keys: a new host key on a reused port would trip the
        // known_hosts mismatch check.
        let host_key = keys.join("host_ed25519");
        let key = keys.join("client_ed25519");
        keygen(&host_key);
        keygen(&key);

        // Docker first: if it fails (e.g. address pools exhausted), no sshd
        // has been started yet that nothing would stop.
        let network = id.clone();
        create_network(&network);
        let subnet = run(
            "docker",
            &[
                "network",
                "inspect",
                &network,
                "-f",
                "{{range .IPAM.Config}}{{.Subnet}}{{end}}",
            ],
        );
        let subnet_base = subnet.rsplit_once('.').unwrap().0.to_string();

        let dir = tempfile::tempdir().unwrap();
        let authorized = dir.path().join("authorized_keys");
        std::fs::copy(key.with_extension("pub"), &authorized).unwrap();
        let ssh_port = free_local_port().unwrap();
        let config = dir.path().join("sshd_config");
        std::fs::write(
            &config,
            format!(
                "Port {ssh_port}\nListenAddress 127.0.0.1\nHostKey {}\nPidFile {}\n\
                 AuthorizedKeysFile {}\nPasswordAuthentication no\n\
                 KbdInteractiveAuthentication no\nUsePAM no\nStrictModes no\n",
                host_key.display(),
                dir.path().join("sshd.pid").display(),
                authorized.display(),
            ),
        )
        .unwrap();
        // sshd re-executes itself, so it must be started by absolute path.
        let sshd_path = ["/usr/sbin/sshd", "/usr/bin/sshd"]
            .into_iter()
            .find(|p| Path::new(p).exists())
            .expect("sshd not found");
        let sshd = Command::new(sshd_path)
            .args(["-D", "-e", "-f", config.to_str().unwrap()])
            // Session processes inherit these; a test harness pipe held open
            // by them would keep `cargo test` from finishing.
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while TcpStream::connect(("127.0.0.1", ssh_port)).is_err() {
            assert!(Instant::now() < deadline, "sshd did not start");
            thread::sleep(Duration::from_millis(50));
        }

        let fixture = Self {
            _dir: dir,
            sshd,
            ssh_port,
            user: std::env::var("USER").unwrap(),
            key,
            network,
            container: format!("{id}-db"),
            subnet_base,
        };
        fixture.run_container(10, "one");
        fixture
    }

    /// (Re)creates the container under the same name at `.<host>`.
    fn run_container(&self, host: u8, tag: &str) {
        let _ = Command::new("docker")
            .args(["rm", "-f", &self.container])
            .output();
        let ip = format!("{}.{host}", self.subnet_base);
        let serve = format!("while true; do echo {tag} | nc -l -p 5432; done");
        run(
            "docker",
            &[
                "run",
                "-d",
                "--name",
                &self.container,
                "--network",
                &self.network,
                "--ip",
                &ip,
                "busybox:1.37.0",
                "sh",
                "-c",
                &serve,
            ],
        );
    }

    fn target(&self) -> DockerTarget {
        DockerTarget {
            container: Some(self.container.clone()),
            compose_project: None,
            compose_service: None,
            network: None,
            port: 5432,
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = Command::new("docker")
            .args(["rm", "-f", &self.container])
            .output();
        let _ = Command::new("docker")
            .args(["network", "rm", &self.network])
            .output();
        let _ = self.sshd.kill();
        let _ = self.sshd.wait();
    }
}

/// Stops the tunnel even when an assertion fails, so its `ssh` process does
/// not outlive the test.
struct StopOnDrop<F: FnMut()>(F);

impl<F: FnMut()> Drop for StopOnDrop<F> {
    fn drop(&mut self) {
        (self.0)();
    }
}

fn read_tag(port: u16) -> Option<String> {
    let mut stream =
        TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_secs(2)).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    let mut buf = [0u8; 32];
    let n = stream.read(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf[..n]).trim().to_string())
}

/// Polls with fresh connections, as a driver reconnecting would: the
/// container needs a moment to listen, and the watcher to see the restart.
fn wait_for_tag(port: u16, tag: &str) {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let got = read_tag(port);
        if got.as_deref() == Some(tag) {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "expected {tag:?} through 127.0.0.1:{port}, got {got:?}"
        );
        thread::sleep(Duration::from_millis(200));
    }
}

#[test]
#[ignore = "needs Docker and sshd"]
fn docker_live_system_ssh_cached_tunnel_follows_recreated_container() {
    let fixture = Fixture::start();
    let params = crate::models::ConnectionParams {
        driver: "mysql".to_string(),
        port: Some(5432),
        ssh_enabled: Some(true),
        ssh_host: Some("127.0.0.1".to_string()),
        ssh_port: Some(fixture.ssh_port),
        ssh_user: Some(fixture.user.clone()),
        ssh_key_file: Some(fixture.key.display().to_string()),
        docker_container: Some(fixture.container.clone()),
        ..Default::default()
    };

    let first =
        crate::application::tunnels::resolve_expanded_connection_params(&params, None).unwrap();
    let local_port = first.port.unwrap();
    assert_eq!(first.host.as_deref(), Some("127.0.0.1"));
    let lease = crate::application::tunnels::ssh_tunnel_lease(&params).unwrap();
    let _stop = StopOnDrop({
        let lease = lease.clone();
        move || {
            crate::application::tunnels::discard_ssh_tunnel(&lease);
        }
    });
    wait_for_tag(local_port, "one");

    fixture.run_container(11, "two");

    // Reconnecting reuses the cached tunnel and reaches the new container.
    let again =
        crate::application::tunnels::resolve_expanded_connection_params(&params, None).unwrap();
    assert_eq!(again.port, Some(local_port));
    assert_eq!(
        crate::application::tunnels::ssh_tunnel_lease(&params).map(|l| l.generation),
        Some(lease.generation)
    );
    wait_for_tag(local_port, "two");
}

#[test]
#[ignore = "needs Docker and sshd"]
fn docker_live_russh_tunnel_follows_recreated_container() {
    let fixture = Fixture::start();
    let key = fixture.key.display().to_string();
    let tunnel = SshTunnel::new_russh(
        "127.0.0.1",
        fixture.ssh_port,
        &fixture.user,
        None,
        Some(&key),
        None,
        ForwardTarget::Watched(WatchTarget::Docker(fixture.target())),
        free_local_port().unwrap(),
        next_generation(),
        "127.0.0.1",
        fixture.ssh_port,
    )
    .unwrap();
    let _stop = StopOnDrop({
        let tunnel = tunnel.clone();
        move || tunnel.stop()
    });
    wait_for_tag(tunnel.local_port, "one");

    fixture.run_container(11, "two");

    wait_for_tag(tunnel.local_port, "two");
    assert!(tunnel.is_alive());
}

/// Connects once and waits for the tunnel to record why it dropped the
/// connection, as the connection test reads it after the driver fails.
fn wait_for_forward_error(port: u16) -> String {
    let after_seq = current_forward_error_seq(port);
    let _ = read_tag(port);
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(error) = read_forward_error_since(port, after_seq) {
            return error;
        }
        assert!(Instant::now() < deadline, "no forward error recorded");
        thread::sleep(Duration::from_millis(100));
    }
}

#[test]
#[ignore = "needs Docker and sshd"]
fn docker_live_wrong_container_port_reports_why_on_both_backends() {
    let fixture = Fixture::start();
    let key = fixture.key.display().to_string();
    // The container only listens on 5432.
    let mut target = fixture.target();
    target.port = 3306;
    let tunnel = SshTunnel::new_russh(
        "127.0.0.1",
        fixture.ssh_port,
        &fixture.user,
        None,
        Some(&key),
        None,
        ForwardTarget::Watched(WatchTarget::Docker(target)),
        free_local_port().unwrap(),
        next_generation(),
        "127.0.0.1",
        fixture.ssh_port,
    )
    .unwrap();
    let _stop = StopOnDrop({
        let tunnel = tunnel.clone();
        move || tunnel.stop()
    });
    let error = wait_for_forward_error(tunnel.local_port);
    assert!(error.contains("could not connect to"), "{error}");
    assert!(error.contains(":3306"), "{error}");

    let params = crate::models::ConnectionParams {
        driver: "mysql".to_string(),
        port: Some(3306),
        ssh_enabled: Some(true),
        ssh_host: Some("127.0.0.1".to_string()),
        ssh_port: Some(fixture.ssh_port),
        ssh_user: Some(fixture.user.clone()),
        ssh_key_file: Some(key.clone()),
        docker_container: Some(fixture.container.clone()),
        ..Default::default()
    };
    let resolved =
        crate::application::tunnels::resolve_expanded_connection_params(&params, None).unwrap();
    let lease = crate::application::tunnels::ssh_tunnel_lease(&params).unwrap();
    let _stop_system = StopOnDrop(move || {
        crate::application::tunnels::discard_ssh_tunnel(&lease);
    });
    let error = wait_for_forward_error(resolved.port.unwrap());
    assert!(error.contains("could not connect to"), "{error}");
    assert!(error.contains(":3306"), "{error}");
}

#[test]
#[ignore = "needs Docker and sshd"]
fn docker_live_stopped_container_is_not_dialed() {
    let fixture = Fixture::start();
    let key = fixture.key.display().to_string();
    let tunnel = SshTunnel::new_russh(
        "127.0.0.1",
        fixture.ssh_port,
        &fixture.user,
        None,
        Some(&key),
        None,
        ForwardTarget::Watched(WatchTarget::Docker(fixture.target())),
        free_local_port().unwrap(),
        next_generation(),
        "127.0.0.1",
        fixture.ssh_port,
    )
    .unwrap();
    let _stop = StopOnDrop({
        let tunnel = tunnel.clone();
        move || tunnel.stop()
    });
    wait_for_tag(tunnel.local_port, "one");

    run("docker", &["stop", "-t", "0", &fixture.container]);

    // Its old address may go to another container: once the watcher has seen
    // the stop, connections are refused instead of dialing it.
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let error = wait_for_forward_error(tunnel.local_port);
        if error.contains("is not running") {
            break;
        }
        assert!(Instant::now() < deadline, "still dialing: {error}");
        thread::sleep(Duration::from_millis(200));
    }
}

#[test]
#[ignore = "needs Docker and sshd"]
fn docker_live_missing_container_fails_to_open() {
    let fixture = Fixture::start();
    let mut target = fixture.target();
    target.container = Some(format!("{}-missing", fixture.container));
    let key = fixture.key.display().to_string();
    let err = SshTunnel::new_with_target(
        "127.0.0.1",
        fixture.ssh_port,
        &fixture.user,
        None,
        Some(&key),
        None,
        false,
        ForwardTarget::Watched(WatchTarget::Docker(target)),
        None,
        None,
        None,
    )
    .err()
    .expect("a missing container must not open a tunnel");
    assert!(err.contains("no such object"), "{err}");
}

#[test]
#[ignore = "needs Docker and sshd"]
fn docker_live_lists_running_containers() {
    let fixture = Fixture::start();
    let key = fixture.key.display().to_string();
    let output = run_ssh_command_with_askpass(
        "127.0.0.1",
        fixture.ssh_port,
        &fixture.user,
        None,
        Some(&key),
        None,
        false,
        None,
        None,
        None,
        crate::ssh_docker::LIST_CONTAINERS_COMMAND,
    )
    .unwrap();
    let containers = crate::ssh_docker::parse_container_list(&output);
    let ours = containers
        .iter()
        .find(|c| c.name == fixture.container)
        .expect("fixture container listed");
    assert_eq!(ours.image, "busybox:1.37.0");
    assert_eq!(ours.networks, [fixture.network.clone()]);
}
