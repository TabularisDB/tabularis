//! Docker container target on this machine.
//!
//! Docker Desktop (macOS, Windows) does not route container IPs to the host,
//! so instead of dialing the container a local listener relays every
//! connection through the Docker CLI: `docker exec` into the container
//! (default), or a throwaway busybox container sharing its network namespace
//! for images without a shell. The container is looked up on every
//! connection, so a recreated one is picked up without a watcher.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Once, OnceLock, PoisonError};
use std::time::Duration;

use crate::ssh_docker::{non_empty, DockerContainerInfo, DockerTarget};

const DOCKER_PROGRAM: &str = "docker";
/// Image of the `run` relay. Pinned so a `latest` change cannot alter it.
pub const SIDECAR_IMAGE: &str = "busybox:1.37";
/// Label on `run` relays, valued `<host>:<pid>` of the Tabularis process,
/// so shutdown removes only this instance's sidecars and a later start can
/// remove those of an instance that died.
const SIDECAR_LABEL: &str = "tabularis.relay";
/// Longest wait for one Docker CLI call before it is killed.
const DOCKER_CLI_TIMEOUT: Duration = Duration::from_secs(20);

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
/// neither nc nor socat. Its two copies end together, so a database that
/// closes the connection also closes the relay's output.
pub fn exec_script(port: u16) -> String {
    format!(
        "if command -v nc >/dev/null 2>&1; then exec nc 127.0.0.1 {port}; fi\n\
         if command -v socat >/dev/null 2>&1; then exec socat - TCP:127.0.0.1:{port}; fi\n\
         if command -v bash >/dev/null 2>&1; then exec bash -c 'exec 3<>/dev/tcp/127.0.0.1/{port}; cat <&3 & r=$!; cat <&0 >&3 & w=$!; wait -n; kill $r $w 2>/dev/null'; fi\n\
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
            format!("{SIDECAR_LABEL}={}", sidecar_owner()),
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
    if let Some(name) = non_empty(&target.container) {
        // Names only hold [A-Za-z0-9_.-] (see `validate`); `.` is the one
        // regex metacharacter among them.
        filter(format!("name=^/?{}$", name.replace('.', "\\.")));
    } else {
        if let Some(project) = non_empty(&target.compose_project) {
            filter(format!("label=com.docker.compose.project={project}"));
        }
        if let Some(service) = non_empty(&target.compose_service) {
            filter(format!("label=com.docker.compose.service={service}"));
        }
    }
    args
}

/// `docker ps` arguments for a container given by ID, tried when no name
/// matches. Docker matches ID prefixes, so short hex names like `db` are
/// not taken for one.
pub fn id_lookup_args(target: &DockerTarget) -> Option<Vec<String>> {
    let id = non_empty(&target.container)?;
    (id.len() >= 12 && id.chars().all(|c| c.is_ascii_hexdigit())).then(|| {
        vec![
            "ps".to_string(),
            "-q".to_string(),
            "--filter".to_string(),
            format!("id={id}"),
        ]
    })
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
    let output =
        crate::tunnel_processes::output_within(docker_command().args(args), DOCKER_CLI_TIMEOUT)
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::TimedOut => format!(
                    "docker {} did not answer within {}s. Is Docker running?",
                    args[0],
                    DOCKER_CLI_TIMEOUT.as_secs()
                ),
                _ => format!("Could not run docker: {e}"),
            })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("docker {} failed: {}", args[0], stderr.trim()));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// ID of the running container `target` names on this machine.
pub fn lookup_container(target: &DockerTarget) -> Result<String, String> {
    if let Some(id) = first_container_id(&docker_output(&lookup_args(target))?) {
        return Ok(id);
    }
    if let Some(args) = id_lookup_args(target) {
        if let Some(id) = first_container_id(&docker_output(&args)?) {
            return Ok(id);
        }
    }
    Err(format!(
        "No running Docker container matches {}",
        target.describe()
    ))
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

    fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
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
    let mut command = docker_command();
    command
        .args(relay_args(mode, &container_id, port, &sidecar))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let spawned = {
        // Shutdown takes this lock before its sweep, so no relay starts a
        // sidecar after it.
        let shutting_down = SHUTTING_DOWN.lock().unwrap_or_else(PoisonError::into_inner);
        if *shutting_down {
            return;
        }
        if mode == RelayMode::Run {
            SIDECARS_STARTED.store(true, Ordering::SeqCst);
        }
        crate::tunnel_processes::Starting::spawn(&mut command, crate::tunnel_processes::kill)
    };
    let (starting, child) = match spawned {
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
/// Set by [`stop_all_relays`]: no relay or sidecar starts after it.
static SHUTTING_DOWN: Mutex<bool> = Mutex::new(false);

fn shutting_down() -> bool {
    *SHUTTING_DOWN.lock().unwrap_or_else(PoisonError::into_inner)
}

/// `<host>:<pid>`, the value of this process's [`SIDECAR_LABEL`].
fn sidecar_owner() -> String {
    format!(
        "{}:{}",
        sysinfo::System::host_name().unwrap_or_default(),
        std::process::id()
    )
}

/// Monotonic generation ID for cached relays so a stale [`RelayLease`] cannot
/// decrement or retire a newer relay inserted under the same cache key.
static NEXT_RELAY_ID: AtomicU64 = AtomicU64::new(1);

fn next_relay_id() -> u64 {
    NEXT_RELAY_ID.fetch_add(1, Ordering::Relaxed)
}

/// Keeps a cached local Docker relay alive for the duration of one operation
/// (such as a connection test or database listing), even if a saved connection
/// sharing the same relay disconnects in the meantime.
#[must_use]
#[derive(Debug)]
pub struct RelayLease {
    key: String,
    id: u64,
}

impl Drop for RelayLease {
    fn drop(&mut self) {
        let retired = {
            let mut cache = relays().lock().unwrap_or_else(PoisonError::into_inner);
            match cache.get_mut(&self.key) {
                Some(cached) if cached.id == self.id => {
                    cached.leases = cached.leases.saturating_sub(1);
                    if cached.leases == 0 && cached.owners.is_empty() {
                        cache.remove(&self.key).map(|entry| entry.relay)
                    } else {
                        None
                    }
                }
                _ => None,
            }
        };
        if let Some(relay) = retired {
            relay.stop();
        }
    }
}

/// A relay, the saved connections using it, and the count of active
/// per-operation [`RelayLease`]s keeping it alive.
struct CachedRelay {
    id: u64,
    relay: DockerRelay,
    owners: HashSet<String>,
    leases: usize,
}

fn relays() -> &'static Mutex<HashMap<String, CachedRelay>> {
    static RELAYS: OnceLock<Mutex<HashMap<String, CachedRelay>>> = OnceLock::new();
    RELAYS.get_or_init(Default::default)
}

#[cfg(test)]
pub(crate) fn insert_cached_relay_for_test(
    key: &str,
    local_port: u16,
    owners: &[&str],
) -> Arc<AtomicBool> {
    let stopped = Arc::new(AtomicBool::new(false));
    relays()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .insert(
            key.to_string(),
            CachedRelay {
                id: next_relay_id(),
                relay: DockerRelay {
                    local_port,
                    stopped: Arc::clone(&stopped),
                },
                owners: owners.iter().map(|o| o.to_string()).collect(),
                leases: 0,
            },
        );
    stopped
}

/// Local port relaying to `target` along with a [`RelayLease`] that keeps the
/// relay alive until dropped, reusing the relay of an earlier connection to the
/// same container. `owner` is the saved connection the relay is persistently
/// bound to, which [`release_relays`] retires it with once no active leases
/// remain.
pub fn ensure_relay(
    target: &DockerTarget,
    mode: RelayMode,
    owner: Option<&str>,
) -> Result<(u16, RelayLease), String> {
    // The cache key ignores a Compose service next to a container, so a
    // conflicting target must not reuse a relay.
    target.validate()?;
    static SWEEP: Once = Once::new();
    SWEEP.call_once(|| {
        std::thread::spawn(remove_orphaned_sidecars);
    });
    let key = format!("{}|{mode:?}", target.cache_key());
    let reuse = |cache: &mut HashMap<String, CachedRelay>| -> (Option<(u16, RelayLease)>, Option<DockerRelay>) {
        if cache.get(&key).is_some_and(|cached| cached.relay.is_stopped()) {
            let evicted = cache.remove(&key).map(|entry| entry.relay);
            return (None, evicted);
        }
        let Some(cached) = cache.get_mut(&key) else {
            return (None, None);
        };
        cached.owners.extend(owner.map(str::to_string));
        cached.leases += 1;
        let lease = RelayLease {
            key: key.clone(),
            id: cached.id,
        };
        (Some((cached.relay.local_port(), lease)), None)
    };
    let (reused, evicted) = {
        let mut cache = relays().lock().unwrap_or_else(PoisonError::into_inner);
        reuse(&mut cache)
    };
    if let Some(evicted) = evicted {
        evicted.stop();
    }
    if let Some(reused) = reused {
        return Ok(reused);
    }
    if shutting_down() {
        return Err("Tabularis is shutting down".to_string());
    }
    // Started unlocked: the container lookup waits on Docker.
    let relay = DockerRelay::start(target.clone(), mode)?;
    let outcome = {
        let mut cache = relays().lock().unwrap_or_else(PoisonError::into_inner);
        if shutting_down() {
            Err((relay, "Tabularis is shutting down".to_string()))
        } else {
            let (reused, evicted) = reuse(&mut cache);
            if let Some(reused) = reused {
                // Another connection started one meanwhile.
                Ok((reused, Some(relay), evicted))
            } else {
                let id = next_relay_id();
                let port = relay.local_port();
                cache.insert(
                    key.clone(),
                    CachedRelay {
                        id,
                        relay,
                        owners: owner.map(str::to_string).into_iter().collect(),
                        leases: 1,
                    },
                );
                Ok(((port, RelayLease { key, id }), None, evicted))
            }
        }
    };
    match outcome {
        Ok((leased, unused, evicted)) => {
            if let Some(unused) = unused {
                unused.stop();
            }
            if let Some(evicted) = evicted {
                evicted.stop();
            }
            Ok(leased)
        }
        Err((unused, error)) => {
            unused.stop();
            Err(error)
        }
    }
}

/// The saved connection `owner` disconnected: stops the relays it was the
/// last user of, so the local port does not stay open into the container.
/// Relays with active in-flight [`RelayLease`]s stay alive until their last
/// lease drops.
pub fn release_relays(owner: &str) {
    let mut retired = Vec::new();
    {
        let mut cache = relays().lock().unwrap_or_else(PoisonError::into_inner);
        let to_remove: Vec<String> = cache
            .iter_mut()
            .filter_map(|(key, cached)| {
                let was_owner = cached.owners.remove(owner);
                (was_owner && cached.owners.is_empty() && cached.leases == 0).then(|| key.clone())
            })
            .collect();
        for key in to_remove {
            if let Some(cached) = cache.remove(&key) {
                retired.push(cached.relay);
            }
        }
    }
    for relay in retired {
        relay.stop();
    }
}

/// Stops every relay and removes this process's helper containers.
pub fn stop_all_relays() {
    *SHUTTING_DOWN.lock().unwrap_or_else(PoisonError::into_inner) = true;
    let drained: Vec<CachedRelay> = relays()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .drain()
        .map(|(_, cached)| cached)
        .collect();
    for cached in &drained {
        cached.relay.stop();
    }
    if SIDECARS_STARTED.load(Ordering::SeqCst) {
        remove_sidecars(|owner| owner == sidecar_owner());
    }
}

/// Removes the sidecars of Tabularis processes on this host that are gone,
/// left behind when one crashed or Docker was busy during its shutdown.
fn remove_orphaned_sidecars() {
    let host = sysinfo::System::host_name().unwrap_or_default();
    let system = OnceLock::new();
    remove_sidecars(|owner| {
        orphaned_owner(owner, &host, |pid| {
            // Taken after the listing, so a helper listed there belongs to a
            // process that already existed when it is checked.
            let system = system.get_or_init(|| {
                let mut system = sysinfo::System::new();
                system.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
                system
            });
            system.process(sysinfo::Pid::from_u32(pid)).is_some()
        })
    });
}

/// Whether a sidecar labelled `owner` belongs to a process on `host` that
/// `alive` no longer finds. Labels of other hosts, sharing a remote Docker
/// daemon, are left alone.
pub fn orphaned_owner(owner: &str, host: &str, alive: impl Fn(u32) -> bool) -> bool {
    owner
        .rsplit_once(':')
        .filter(|(owner_host, _)| *owner_host == host)
        .and_then(|(_, pid)| pid.parse().ok())
        .is_some_and(|pid| !alive(pid))
}

fn remove_sidecars(remove: impl Fn(&str) -> bool) {
    let Ok(listing) = docker_output(&[
        "ps".into(),
        "-a".into(),
        "--filter".into(),
        format!("label={SIDECAR_LABEL}"),
        "--format".into(),
        format!("{{{{.ID}}}} {{{{.Label \"{SIDECAR_LABEL}\"}}}}"),
    ]) else {
        return;
    };
    let ids: Vec<String> = listing
        .lines()
        .filter_map(|line| line.trim().split_once(' '))
        .filter(|(_, owner)| remove(owner))
        .map(|(id, _)| id.to_string())
        .collect();
    if !ids.is_empty() {
        let mut args = vec!["rm".to_string(), "-f".to_string()];
        args.extend(ids);
        let _ = docker_output(&args);
    }
}

#[cfg(test)]
mod tests;
