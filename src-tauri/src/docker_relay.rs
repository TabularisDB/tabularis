//! Docker container target on this machine.
//!
//! Docker Desktop (macOS, Windows) does not route container IPs to the host,
//! so instead of dialing the container a local listener relays every
//! connection through the Docker CLI: `docker exec` into the container
//! (default), or a throwaway busybox container sharing its network namespace
//! for images without a shell. The container is looked up on every
//! connection, so a recreated one is picked up without a watcher.

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

use crate::ssh_docker::{DockerContainerInfo, DockerTarget};

const DOCKER_PROGRAM: &str = "docker";
/// Image of the `run` relay. Pinned so a `latest` change cannot alter it.
pub const SIDECAR_IMAGE: &str = "busybox:1.37";
/// Label on `run` relays, valued with this process id so shutdown removes
/// only this instance's sidecars.
const SIDECAR_LABEL: &str = "tabularis.relay";

#[cfg(unix)]
const EXTRA_SEARCH_DIRS: &[&str] = &[
    "/usr/local/bin",
    "/opt/homebrew/bin",
    "/Applications/Docker.app/Contents/Resources/bin",
];
#[cfg(windows)]
const EXTRA_SEARCH_DIRS: &[&str] = &[r"C:\Program Files\Docker\Docker\resources\bin"];

/// How a connection reaches the database inside the container.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RelayMode {
    /// `docker exec` a relay (nc, socat or bash) inside the container.
    Exec,
    /// A busybox container in the target's network namespace runs `nc`.
    Run,
}

impl RelayMode {
    pub fn parse(value: Option<&str>) -> Result<Self, String> {
        match value.map(str::trim).filter(|v| !v.is_empty()) {
            None | Some("exec") => Ok(Self::Exec),
            Some("run") => Ok(Self::Run),
            Some(other) => Err(format!("Unknown Docker relay '{other}'")),
        }
    }
}

/// Shell script `docker exec` runs: the first relay tool the image has.
/// bash's `/dev/tcp` covers the Debian-based database images, which ship
/// neither nc nor socat.
pub fn exec_script(port: u16) -> String {
    format!(
        "if command -v nc >/dev/null 2>&1; then exec nc 127.0.0.1 {port}; fi\n\
         if command -v socat >/dev/null 2>&1; then exec socat - TCP:127.0.0.1:{port}; fi\n\
         if command -v bash >/dev/null 2>&1; then exec bash -c 'exec 3<>/dev/tcp/127.0.0.1/{port}; cat <&3 & cat >&3; kill $!'; fi\n\
         echo 'No nc, socat or bash in the container: use the helper container relay' >&2\n\
         exit 127\n"
    )
}

/// Docker CLI arguments that relay one connection to `container_id`.
pub fn relay_args(mode: RelayMode, container_id: &str, port: u16, sidecar: &str) -> Vec<String> {
    match mode {
        RelayMode::Exec => vec![
            "exec".into(),
            "-i".into(),
            container_id.into(),
            "sh".into(),
            "-c".into(),
            exec_script(port),
        ],
        RelayMode::Run => vec![
            "run".into(),
            "--rm".into(),
            "-i".into(),
            "--name".into(),
            sidecar.into(),
            "--label".into(),
            format!("{SIDECAR_LABEL}={}", std::process::id()),
            "--network".into(),
            format!("container:{container_id}"),
            SIDECAR_IMAGE.into(),
            "nc".into(),
            "127.0.0.1".into(),
            port.to_string(),
        ],
    }
}

/// `docker ps` arguments listing the IDs of running containers that match
/// `target`. A name is anchored so `db` does not also match `db-old`.
pub fn lookup_args(target: &DockerTarget) -> Vec<String> {
    let mut args = vec!["ps".to_string(), "-q".to_string()];
    let mut filter = |value: String| {
        args.push("--filter".to_string());
        args.push(value);
    };
    if let Some(name) = target.container.as_deref().map(str::trim) {
        // Names only hold [A-Za-z0-9_.-] (see `validate`); `.` is the one
        // regex metacharacter among them.
        filter(format!("name=^/?{}$", name.replace('.', "\\.")));
    } else {
        if let Some(project) = target.compose_project.as_deref().map(str::trim) {
            filter(format!("label=com.docker.compose.project={project}"));
        }
        if let Some(service) = target.compose_service.as_deref().map(str::trim) {
            filter(format!("label=com.docker.compose.service={service}"));
        }
    }
    args
}

/// The first container ID in `docker ps -q` output.
pub fn first_container_id(output: &str) -> Option<String> {
    output
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(str::to_string)
}

fn docker_program() -> OsString {
    let path = search_path();
    std::env::current_dir()
        .ok()
        .and_then(|cwd| which::which_in(DOCKER_PROGRAM, Some(&path), cwd).ok())
        .map(OsString::from)
        .unwrap_or_else(|| DOCKER_PROGRAM.into())
}

fn search_path() -> OsString {
    crate::ssm_tunnel::extend_path(
        &std::env::var_os("PATH").unwrap_or_default(),
        EXTRA_SEARCH_DIRS,
    )
}

fn docker_command() -> Command {
    let mut command = Command::new(docker_program());
    command.env("PATH", search_path());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

/// Runs the Docker CLI to completion and returns its standard output.
fn docker_output(args: &[String]) -> Result<String, String> {
    let output = docker_command()
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("Could not run docker: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("docker {} failed: {}", args[0], stderr.trim()));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// ID of the running container `target` names on this machine.
pub fn lookup_container(target: &DockerTarget) -> Result<String, String> {
    let output = docker_output(&lookup_args(target))?;
    first_container_id(&output)
        .ok_or_else(|| format!("No running Docker container matches {}", target.describe()))
}

/// Running containers on this machine, for the connection form.
pub fn list_containers() -> Result<Vec<DockerContainerInfo>, String> {
    let output = docker_output(&["ps".into(), "--format".into(), "{{json .}}".into()])?;
    Ok(crate::ssh_docker::parse_container_list(&output))
}

/// A local listener whose connections are relayed into a container.
pub struct DockerRelay {
    local_port: u16,
    stopped: Arc<AtomicBool>,
}

impl DockerRelay {
    /// Starts relaying to `target`, failing early when no container matches.
    pub fn start(target: DockerTarget, mode: RelayMode) -> Result<Self, String> {
        target.validate()?;
        lookup_container(&target)?;
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .map_err(|e| format!("Could not open a local port for Docker: {e}"))?;
        let local_port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let stopped = Arc::new(AtomicBool::new(false));
        let accept_stopped = Arc::clone(&stopped);
        let description = target.describe();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                if accept_stopped.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(stream) = stream else { continue };
                let target = target.clone();
                std::thread::spawn(move || relay_connection(stream, &target, mode));
            }
        });
        log::info!("[Docker] relaying 127.0.0.1:{local_port} to {description} ({mode:?})");
        Ok(Self {
            local_port,
            stopped,
        })
    }

    pub fn local_port(&self) -> u16 {
        self.local_port
    }

    pub fn stop(&self) {
        if !self.stopped.swap(true, Ordering::SeqCst) {
            // Wake the blocking accept so its thread sees the flag.
            let _ = TcpStream::connect(("127.0.0.1", self.local_port));
        }
    }
}

fn relay_connection(client: TcpStream, target: &DockerTarget, mode: RelayMode) {
    let container_id = match lookup_container(target) {
        Ok(id) => id,
        Err(error) => {
            log::warn!("[Docker] {error}");
            return;
        }
    };
    let port = target.port;
    let sidecar = format!("tabularis-relay-{}", uuid::Uuid::new_v4().simple());
    if mode == RelayMode::Run {
        SIDECARS_STARTED.store(true, Ordering::SeqCst);
    }
    let mut command = docker_command();
    command
        .args(relay_args(mode, &container_id, port, &sidecar))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let (starting, child) =
        match crate::tunnel_processes::Starting::spawn(&mut command, crate::tunnel_processes::kill)
        {
            Ok(spawned) => spawned,
            Err(error) => {
                log::warn!("[Docker] could not start the relay: {error}");
                return;
            }
        };
    starting.started();

    let (stdin, stdout, stderr) = {
        let mut guard = child.lock().unwrap_or_else(PoisonError::into_inner);
        (guard.stdin.take(), guard.stdout.take(), guard.stderr.take())
    };
    if let Some(stderr) = stderr {
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                log::warn!("[Docker] relay: {line}");
            }
        });
    }
    let to_client = stdout
        .zip(client.try_clone().ok())
        .map(|(mut out, mut sink)| {
            std::thread::spawn(move || {
                let _ = std::io::copy(&mut out, &mut sink);
                let _ = sink.shutdown(Shutdown::Both);
            })
        });
    if let Some(mut stdin) = stdin {
        let mut source = &client;
        let mut buffer = [0u8; 16 * 1024];
        while let Ok(read) = source.read(&mut buffer) {
            if read == 0 || stdin.write_all(&buffer[..read]).is_err() {
                break;
            }
        }
    }
    // Database clients do not half-close: the client is gone, so is the relay.
    {
        let mut guard = child.lock().unwrap_or_else(PoisonError::into_inner);
        let _ = guard.kill();
        let _ = guard.wait();
    }
    crate::tunnel_processes::untrack(&child);
    if mode == RelayMode::Run {
        // Killing `docker run` leaves its container running.
        let _ = docker_output(&["rm".into(), "-f".into(), sidecar]);
    }
    if let Some(handle) = to_client {
        let _ = handle.join();
    }
}

/// Set once a `run` relay starts, so shutdown only asks Docker for sidecars
/// when there can be some.
static SIDECARS_STARTED: AtomicBool = AtomicBool::new(false);

fn relays() -> &'static Mutex<HashMap<String, DockerRelay>> {
    static RELAYS: OnceLock<Mutex<HashMap<String, DockerRelay>>> = OnceLock::new();
    RELAYS.get_or_init(Default::default)
}

/// Local port relaying to `target`, reusing the relay of an earlier
/// connection to the same container.
pub fn ensure_relay(target: &DockerTarget, mode: RelayMode) -> Result<u16, String> {
    let key = format!("{}|{mode:?}", target.cache_key());
    let mut relays = relays().lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(relay) = relays.get(&key) {
        if !relay.stopped.load(Ordering::SeqCst) {
            return Ok(relay.local_port());
        }
    }
    let relay = DockerRelay::start(target.clone(), mode)?;
    let port = relay.local_port();
    relays.insert(key, relay);
    Ok(port)
}

/// Stops every relay and removes this process's helper containers.
pub fn stop_all_relays() {
    let drained: Vec<DockerRelay> = relays()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .drain()
        .map(|(_, relay)| relay)
        .collect();
    for relay in &drained {
        relay.stop();
    }
    if !SIDECARS_STARTED.load(Ordering::SeqCst) {
        return;
    }
    let label = format!("label={SIDECAR_LABEL}={}", std::process::id());
    if let Ok(ids) = docker_output(&["ps".into(), "-q".into(), "--filter".into(), label]) {
        let ids: Vec<String> = ids.split_whitespace().map(str::to_string).collect();
        if !ids.is_empty() {
            let mut args = vec!["rm".to_string(), "-f".to_string()];
            args.extend(ids);
            let _ = docker_output(&args);
        }
    }
}

#[cfg(test)]
mod tests;
