//! Docker container target for the SSH tunnel.
//!
//! A container's IP changes whenever it is recreated, so the tunnel never
//! stores one. Over its own SSH session it runs [`DockerTarget::watch_script`]
//! on the SSH host, which prints the container's addresses once and again on
//! every `start` event of that container. Each new local connection forwards
//! to the latest address, so a cached tunnel follows a recreated container.

use std::sync::{Condvar, Mutex};
use std::time::Duration;

const COMPOSE_PROJECT_LABEL: &str = "com.docker.compose.project";
const COMPOSE_SERVICE_LABEL: &str = "com.docker.compose.service";

/// The container a tunnel forwards to, as entered on the connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DockerTarget {
    /// Container name or ID. Mutually exclusive with `compose_service`.
    pub container: Option<String>,
    /// Optional Compose project narrowing `compose_service`.
    pub compose_project: Option<String>,
    pub compose_service: Option<String>,
    /// Network whose address to use when the container is on several.
    pub network: Option<String>,
    /// Port inside the container.
    pub port: u16,
}

pub(crate) fn non_empty(value: &Option<String>) -> Option<&str> {
    value.as_deref().map(str::trim).filter(|v| !v.is_empty())
}

/// Accepts Docker's own name charset. Every value is pasted into a shell
/// script, so this check is also what keeps the script injection-free.
fn check_name<'a>(label: &str, value: &'a str) -> Result<&'a str, String> {
    let mut chars = value.chars();
    let valid = value.len() <= 255
        && chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'));
    if valid {
        Ok(value)
    } else {
        Err(format!(
            "Invalid Docker {label} '{value}': use letters, digits, '_', '.' or '-', starting with a letter or digit"
        ))
    }
}

impl DockerTarget {
    /// Whether any Docker target field is set on the connection.
    pub fn is_configured(container: &Option<String>, compose_service: &Option<String>) -> bool {
        non_empty(container).is_some() || non_empty(compose_service).is_some()
    }

    /// Human-readable name used in logs and error messages.
    pub fn describe(&self) -> String {
        match (non_empty(&self.container), non_empty(&self.compose_service)) {
            (Some(container), _) => format!("container '{container}'"),
            (None, Some(service)) => match non_empty(&self.compose_project) {
                Some(project) => format!("Compose service '{project}/{service}'"),
                None => format!("Compose service '{service}'"),
            },
            (None, None) => "container".to_string(),
        }
    }

    /// Stable identity for the tunnel cache key (no address in it).
    pub fn cache_key(&self) -> String {
        let selector = match non_empty(&self.container) {
            Some(container) => format!("container={container}"),
            None => format!(
                "compose={}/{}",
                non_empty(&self.compose_project).unwrap_or(""),
                non_empty(&self.compose_service).unwrap_or("")
            ),
        };
        let network = non_empty(&self.network).unwrap_or("");
        format!("{selector}@{network}:{}", self.port)
    }

    /// Checks the fields before anything runs on the SSH host.
    pub fn validate(&self) -> Result<(), String> {
        match (non_empty(&self.container), non_empty(&self.compose_service)) {
            (Some(_), Some(_)) => {
                return Err(
                    "Set either a Docker container or a Compose service, not both".to_string(),
                )
            }
            (None, None) => {
                return Err("Set a Docker container or a Compose service".to_string());
            }
            (Some(container), None) => {
                check_name("container", container)?;
            }
            (None, Some(service)) => {
                check_name("Compose service", service)?;
                if let Some(project) = non_empty(&self.compose_project) {
                    check_name("Compose project", project)?;
                }
            }
        }
        if let Some(network) = non_empty(&self.network) {
            check_name("network", network)?;
        }
        if self.port == 0 {
            return Err("Set the database port inside the Docker container".to_string());
        }
        Ok(())
    }

    /// POSIX `sh` script, fed to `sh -s` on the SSH host. Prints one
    /// `ok <running> <network>="<ip>"...` or `err <message>` line now and
    /// after every start or stop of the container, and runs until the session
    /// ends.
    /// The address is JSON-quoted because Docker 29 prints a missing one as
    /// `invalid IP`, which would split on whitespace.
    pub fn watch_script(&self) -> Result<String, String> {
        self.validate()?;
        let (lookup, events) = match non_empty(&self.container) {
            Some(container) => (
                format!("echo {container}"),
                format!("--filter container={container}"),
            ),
            None => {
                let mut filters = format!(
                    "--filter label={COMPOSE_SERVICE_LABEL}={}",
                    non_empty(&self.compose_service).unwrap_or("")
                );
                if let Some(project) = non_empty(&self.compose_project) {
                    filters.push_str(&format!(
                        " --filter label={COMPOSE_PROJECT_LABEL}={project}"
                    ));
                }
                (format!("docker ps -q {filters}"), filters)
            }
        };
        Ok(WATCH_SCRIPT
            .replace("__LOOKUP__", &lookup)
            .replace("__EVENTS__", &events)
            .replace("__DESC__", &self.describe()))
    }

    /// The address a script line reports, or `None` for a line that is not
    /// a report (login banners and the like).
    pub fn parse_report(&self, line: &str) -> Option<Result<String, String>> {
        let line = line.trim();
        if let Some(message) = line
            .strip_prefix("err")
            .filter(|m| m.is_empty() || m.starts_with(' '))
        {
            let message = match message.trim() {
                "" => "Docker reported an error without a message",
                message => message,
            };
            return Some(Err(format!("{}: {}", self.describe(), message)));
        }
        let rest = line.strip_prefix("ok ")?;
        let mut fields = rest.split_whitespace();
        if fields.next() != Some("true") {
            return Some(Err(format!("{} is not running", self.describe())));
        }
        let networks: Vec<(&str, &str)> = fields
            .map(|field| {
                let (name, ip) = field.split_once('=').unwrap_or((field, ""));
                (name, ip.trim_matches('"'))
            })
            .collect();
        Some(
            pick_address(&networks, non_empty(&self.network))
                .map_err(|e| format!("{} {}", self.describe(), e)),
        )
    }
}

/// `network=ip` pairs → the address to dial. A container on the host network
/// has no address of its own and is reached on the SSH host's loopback.
fn pick_address(networks: &[(&str, &str)], wanted: Option<&str>) -> Result<String, String> {
    let address = |name: &str, ip: &str| match (name, ip) {
        ("host", "") => Some("127.0.0.1".to_string()),
        (_, "") => None,
        (_, ip) => Some(ip.to_string()),
    };
    let names = || {
        networks
            .iter()
            .map(|(name, _)| *name)
            .collect::<Vec<_>>()
            .join(", ")
    };
    if let Some(wanted) = wanted {
        let (name, ip) = networks
            .iter()
            .find(|(name, _)| *name == wanted)
            .ok_or_else(|| {
                format!(
                    "is not attached to Docker network '{wanted}' (attached: {})",
                    names()
                )
            })?;
        return address(name, ip)
            .ok_or_else(|| format!("has no IP address on Docker network '{wanted}'"));
    }
    let found: Vec<String> = networks
        .iter()
        .filter_map(|(name, ip)| address(name, ip))
        .collect();
    match found.as_slice() {
        [ip] => Ok(ip.clone()),
        [] => Err("has no IP address on any Docker network".to_string()),
        _ => Err(format!(
            "is attached to several Docker networks ({}); set the Docker network to use",
            names()
        )),
    }
}

const WATCH_SCRIPT: &str = r#"command -v docker >/dev/null 2>&1 || { echo "err docker was not found on the SSH host"; exit 0; }
last() { printf '%s\n' "$1" | grep -v '^[[:space:]]*$' | tail -n 1; }
report() {
  id=$(__LOOKUP__ 2>&1) || { echo "err $(last "$id")"; return; }
  id=$(printf '%s\n' "$id" | head -n 1)
  [ -n "$id" ] || { echo "err __DESC__ is not running"; return; }
  out=$(docker inspect --format '{{.State.Running}}{{range $k, $v := .NetworkSettings.Networks}} {{$k}}={{json $v.IPAddress}}{{end}}' "$id" 2>&1) || { echo "err $(last "$out")"; return; }
  echo "ok $out"
}
# Without a terminal, nothing signals these processes when the SSH session
# ends. A write to the closed session fails, so the heartbeat notices and
# takes the whole process group, `docker events` included, down with it.
( trap '' PIPE; while sleep 10; do echo alive || break; done; kill 0 ) &
# Events from before the first report, so a start in between is not missed.
since=$(date +%s)
report
# A stop reports the container as not running: the tunnel then refuses new
# connections instead of dialing an address Docker may hand to another one.
docker events --since "$since" --filter type=container --filter event=start --filter event=die __EVENTS__ --format '{{.Action}}' | while read -r _; do report; done
echo "err docker events stopped on the SSH host"
# End the session (the heartbeat holds it open), so the tunnel counts as dead
# and the next connection opens a fresh one.
kill 0
"#;

/// Lists the running containers on the SSH host, one JSON object per line.
pub const LIST_CONTAINERS_COMMAND: &str = "docker ps --format '{{json .}}'";

/// A running container offered for selection on the connection form.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct DockerContainerInfo {
    pub name: String,
    pub image: String,
    pub compose_project: Option<String>,
    pub compose_service: Option<String>,
    /// TCP ports the container exposes, as seen inside the container.
    pub ports: Vec<u16>,
    pub networks: Vec<String>,
}

#[derive(serde::Deserialize)]
struct PsLine {
    #[serde(rename = "Names", default)]
    names: String,
    #[serde(rename = "Image", default)]
    image: String,
    #[serde(rename = "Labels", default)]
    labels: String,
    #[serde(rename = "Ports", default)]
    ports: String,
    #[serde(rename = "Networks", default)]
    networks: String,
}

/// Parses [`LIST_CONTAINERS_COMMAND`] output. Lines that are not JSON (login
/// banners) are skipped; containers come back sorted by name.
pub fn parse_container_list(output: &str) -> Vec<DockerContainerInfo> {
    let mut containers: Vec<DockerContainerInfo> = output
        .lines()
        .filter_map(|line| serde_json::from_str::<PsLine>(line.trim()).ok())
        .filter_map(|line| {
            let name = line.names.split(',').next()?.trim().to_string();
            if name.is_empty() {
                return None;
            }
            // Label values can contain commas (Compose config file lists), so
            // only `key=value` pieces count.
            let label = |key: &str| {
                line.labels
                    .split(',')
                    .filter_map(|pair| pair.split_once('='))
                    .find(|(k, _)| *k == key)
                    .map(|(_, v)| v.to_string())
                    .filter(|v| !v.is_empty())
            };
            Some(DockerContainerInfo {
                compose_project: label(COMPOSE_PROJECT_LABEL),
                compose_service: label(COMPOSE_SERVICE_LABEL),
                ports: container_ports(&line.ports),
                networks: line
                    .networks
                    .split(',')
                    .map(str::trim)
                    .filter(|n| !n.is_empty())
                    .map(str::to_string)
                    .collect(),
                image: line.image,
                name,
            })
        })
        .collect();
    containers.sort_by(|a, b| a.name.cmp(&b.name));
    containers
}

/// Container-side TCP ports from `docker ps` `Ports`, e.g.
/// `0.0.0.0:5433->5432/tcp, [::]:5433->5432/tcp, 6379/tcp, 8000-8002/tcp`.
fn container_ports(ports: &str) -> Vec<u16> {
    const MAX_RANGE: u16 = 64;
    let mut found = Vec::new();
    for entry in ports.split(',') {
        let entry = entry.trim();
        let Some(spec) = entry.strip_suffix("/tcp") else {
            continue;
        };
        let spec = spec.rsplit_once("->").map_or(spec, |(_, inner)| inner);
        let (start, end) = match spec.split_once('-') {
            Some((start, end)) => (start.parse::<u16>(), end.parse::<u16>()),
            None => (spec.parse::<u16>(), spec.parse::<u16>()),
        };
        if let (Ok(start), Ok(end)) = (start, end) {
            if start <= end && end - start < MAX_RANGE {
                found.extend(start..=end);
            }
        }
    }
    found.sort_unstable();
    found.dedup();
    found
}

/// A target whose address is looked up on the SSH host by a watcher script
/// and followed while the tunnel runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WatchTarget {
    Docker(DockerTarget),
    /// `kubectl port-forward` on the SSH host (see [`crate::ssh_k8s`]).
    Kubernetes(crate::ssh_k8s::K8sRemoteTarget),
}

impl WatchTarget {
    pub fn validate(&self) -> Result<(), String> {
        match self {
            Self::Docker(t) => t.validate(),
            Self::Kubernetes(t) => t.validate(),
        }
    }

    pub fn describe(&self) -> String {
        match self {
            Self::Docker(t) => format!("{}:{}", t.describe(), t.port),
            Self::Kubernetes(t) => t.describe(),
        }
    }

    pub fn cache_key(&self) -> String {
        match self {
            Self::Docker(t) => format!("docker->{}", t.cache_key()),
            Self::Kubernetes(t) => format!("k8s->{}", t.cache_key()),
        }
    }

    pub fn watch_script(&self) -> Result<String, String> {
        match self {
            Self::Docker(t) => t.watch_script(),
            Self::Kubernetes(t) => t.watch_script(),
        }
    }

    /// The `host:port` a script line reports, as [`DockerTarget::parse_report`].
    pub fn parse_report(&self, line: &str) -> Option<Result<(String, u16), String>> {
        match self {
            Self::Docker(t) => t.parse_report(line).map(|r| r.map(|ip| (ip, t.port))),
            Self::Kubernetes(t) => t.parse_report(line),
        }
    }
}

/// The address a tunnel currently forwards to, fed by the watcher.
#[derive(Default)]
pub struct DockerAddress {
    state: Mutex<Option<Result<(String, u16), String>>>,
    changed: Condvar,
}

impl DockerAddress {
    pub fn new() -> Self {
        Self::default()
    }

    /// Applies one line of watcher output.
    pub fn feed(&self, target: &WatchTarget, line: &str) {
        let Some(report) = target.parse_report(line) else {
            return;
        };
        match &report {
            Ok((host, port)) => {
                log::info!("[SSH Watch] {} is at {}:{}", target.describe(), host, port)
            }
            Err(e) => log::warn!("[SSH Watch] {}", e),
        }
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        *state = Some(report);
        self.changed.notify_all();
    }

    /// The latest report, if the watcher sent one yet.
    pub fn current(&self) -> Option<Result<(String, u16), String>> {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Blocks until the watcher's first report, so opening the tunnel fails
    /// with the remote tool's own error (not found, permission denied, ...).
    pub fn wait_first(&self, timeout: Duration) -> Result<(String, u16), String> {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let (state, _) = self
            .changed
            .wait_timeout_while(state, timeout, |s| s.is_none())
            .unwrap_or_else(|e| e.into_inner());
        state.clone().unwrap_or_else(|| {
            Err(format!(
                "Timed out after {}s waiting for the target address",
                timeout.as_secs()
            ))
        })
    }
}

/// Splits watcher output that arrives in arbitrary chunks into lines.
#[derive(Default)]
pub struct LineBuffer(Vec<u8>);

impl LineBuffer {
    pub fn push(&mut self, chunk: &[u8], mut on_line: impl FnMut(&str)) {
        self.0.extend_from_slice(chunk);
        while let Some(end) = self.0.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = self.0.drain(..=end).collect();
            on_line(String::from_utf8_lossy(&line).trim_end());
        }
    }
}

#[cfg(test)]
mod tests;
