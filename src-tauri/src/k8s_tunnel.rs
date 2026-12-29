mod command;

pub use command::{validate_k8s_path, K8sCommandOptions};

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::net::{TcpListener, TcpStream};
use std::process::{Child, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

// Constants for timeouts and configuration
const K8S_TUNNEL_TIMEOUT_SECS: u64 = 15;
/// How long kubectl waits for a running pod of the resource. It is shorter than
/// the tunnel timeout, so kubectl exits with its own error (for example a
/// workload without pods) before the tunnel gives up with a generic one.
const K8S_POD_RUNNING_TIMEOUT_SECS: u64 = 10;
const _: () = assert!(K8S_POD_RUNNING_TIMEOUT_SECS < K8S_TUNNEL_TIMEOUT_SECS);
const K8S_CONNECT_RETRY_MS: u64 = 200;
const LOG_BUFFER_INITIAL_CAPACITY: usize = 64;
const PORT_REUSE_GRACE: Duration = Duration::from_secs(1);
const PORT_REUSE_POLL: Duration = Duration::from_millis(10);

#[derive(Clone)]
pub struct K8sTunnel {
    pub local_port: u16,
    child: Arc<Mutex<Child>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct K8sTunnelKey {
    context: String,
    namespace: String,
    resource_type: String,
    resource_name: String,
    port: u16,
    kubectl: command::KubectlSelection,
    kubeconfig: command::KubeconfigSelection,
    proxy: Option<String>,
}

/// Where kubectl runs for discovery and tests: on this machine (optionally
/// through a proxy) or on an SSH host.
pub trait Kubectl {
    /// kubectl's stdout, or `failure_context` with its stderr.
    fn run(&self, args: &[&str], failure_context: &str) -> Result<String, String>;

    fn verify(&self) -> Result<(), String> {
        self.run(
            &["version", "--client"],
            "kubectl version check failed. Please verify your kubectl installation",
        )
        .map(|_| ())
    }
}

impl Kubectl for K8sCommandOptions {
    fn run(&self, args: &[&str], failure_context: &str) -> Result<String, String> {
        command::run_kubectl(args, self, failure_context)
            .map(|output| String::from_utf8_lossy(&output.stdout).into_owned())
    }
}

pub static TUNNELS: OnceLock<Mutex<HashMap<K8sTunnelKey, K8sTunnel>>> = OnceLock::new();

pub fn get_tunnels() -> &'static Mutex<HashMap<K8sTunnelKey, K8sTunnel>> {
    TUNNELS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn stop_all_tunnels() {
    let tunnels = {
        let mut tunnels = get_tunnels()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        tunnels
            .drain()
            .map(|(_, tunnel)| tunnel)
            .collect::<Vec<_>>()
    };

    for tunnel in tunnels {
        tunnel.stop();
    }
}

/// Allocate a local TCP port for kubectl port-forward.
///
/// When `preferred` is set (replacing a dead tunnel), require that port so
/// existing connection pools that still point at it keep working. If the bind
/// fails, return an error. Callers retain the preferred port across failed
/// respawns by leaving the dead map entry until
/// [`insert_tunnel`] succeeds (see [`reuse_or_discard_dead`]).
pub(crate) fn allocate_local_port(preferred: Option<u16>) -> Result<u16, String> {
    if let Some(port) = preferred {
        let listener = bind_preferred_port(port, PORT_REUSE_GRACE).map_err(|e| {
            format!(
                "Failed to reuse local port {} for Kubernetes tunnel: {}",
                port, e
            )
        })?;
        return Ok(listener.local_addr().unwrap().port());
    }

    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| {
        let err = format!("Failed to find free local port: {}", e);
        eprintln!("[K8s Tunnel Error] {}", err);
        err
    })?;
    Ok(listener.local_addr().unwrap().port())
}

/// Bind `port` on loopback, retrying while it is in use until `grace` ends.
///
/// A child process started by another thread can hold a just-closed socket for
/// a moment: it owns copies of the parent's descriptors until it execs, and on
/// macOS close-on-exec is set only after the socket is created, so a child
/// spawned in between keeps it until it exits.
fn bind_preferred_port(port: u16, grace: Duration) -> std::io::Result<TcpListener> {
    let deadline = Instant::now() + grace;
    loop {
        match TcpListener::bind(("127.0.0.1", port)) {
            Err(error)
                if error.kind() == std::io::ErrorKind::AddrInUse && Instant::now() < deadline =>
            {
                thread::sleep(PORT_REUSE_POLL)
            }
            result => return result,
        }
    }
}

/// Look up a cached tunnel for `key`.
///
/// - `Ok(local_port)` — an alive tunnel can be reused as-is.
/// - `Err(Some(previous_local_port))` — a dead entry is still cached; callers
///   should respawn on that port so existing pools stay valid. The dead entry
///   is left in place until [`insert_tunnel`] replaces it, so a failed respawn
///   still remembers the previous port on the next attempt.
/// - `Err(None)` — nothing cached; allocate a fresh ephemeral port.
pub fn reuse_or_discard_dead(key: &K8sTunnelKey) -> Result<u16, Option<u16>> {
    let tunnels = get_tunnels().lock().unwrap();
    match tunnels.get(key) {
        Some(tunnel) if tunnel.is_alive() => Ok(tunnel.local_port),
        Some(tunnel) => {
            let previous = tunnel.local_port;
            log::info!(
                "Cached K8s tunnel on port {} is dead; keeping map entry until replacement is inserted",
                previous
            );
            Err(Some(previous))
        }
        None => Err(None),
    }
}

/// Publish `tunnel` for `key` and return the cached local port.
///
/// Keep an already-live tunnel when concurrent creators race to publish.
/// Stop the redundant child and return the surviving port to every caller.
pub fn insert_tunnel(key: K8sTunnelKey, tunnel: K8sTunnel) -> u16 {
    let mut tunnels = get_tunnels().lock().unwrap();
    if let Some(existing) = tunnels.get(&key).filter(|existing| existing.is_alive()) {
        let local_port = existing.local_port;
        log::debug!(
            "Reusing concurrently created K8s tunnel on port {}; stopping redundant tunnel on port {}",
            local_port,
            tunnel.local_port
        );
        tunnel.stop();
        return local_port;
    }
    let local_port = tunnel.local_port;
    if let Some(displaced) = tunnels.insert(key, tunnel) {
        displaced.stop();
    }
    local_port
}

impl K8sTunnel {
    /// Create a new kubectl port-forward tunnel.
    ///
    /// Spawns `kubectl port-forward --context <ctx> -n <ns> <res_type>/<res_name> <local_port>:<remote_port>`
    /// and waits for the local port to become connectable.
    pub fn new(
        context: &str,
        namespace: &str,
        resource_type: &str,
        resource_name: &str,
        remote_port: u16,
        options: &K8sCommandOptions,
        preferred_local_port: Option<u16>,
    ) -> Result<Self, String> {
        eprintln!(
            "[K8s Tunnel] New request: context={}, namespace={}, {}/{}:{}",
            context, namespace, resource_type, resource_name, remote_port
        );

        // Verify kubectl is available
        options.verify()?;

        // Require the previous local port when replacing a dead tunnel so
        // cached pools never point at a different endpoint after a respawn.
        let local_port = allocate_local_port(preferred_local_port)?;
        eprintln!("[K8s Tunnel] Assigned local port: {}", local_port);

        // Build the kubectl port-forward command
        let port_forward_spec = format!("{}:{}", local_port, remote_port);
        let resource = format!("{}/{}", resource_type, resource_name);
        let pod_running_timeout = format!("--pod-running-timeout={K8S_POD_RUNNING_TIMEOUT_SECS}s");
        let args = [
            "port-forward",
            &pod_running_timeout,
            "--context",
            context,
            "--namespace",
            namespace,
            &resource,
            &port_forward_spec,
        ];

        eprintln!(
            "[K8s Tunnel] Executing: {} {:?}",
            options.kubectl_label(),
            args
        );

        command::ensure_proxy_route(options, &args)?;
        let mut kubectl = command::kubectl_command(options);
        kubectl
            .args(args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // Tracked from spawn: the tunnel is only cached once it is ready.
        let spawned =
            crate::tunnel_processes::Starting::spawn(&mut kubectl, crate::tunnel_processes::kill);
        let (starting, child_arc) = spawned.map_err(|error| {
            let err = command::kubectl_spawn_error(options, &error);
            eprintln!("[K8s Tunnel Error] {}", err);
            err
        })?;

        let (stdout, stderr) = {
            let mut child = child_arc.lock().unwrap();
            (child.stdout.take(), child.stderr.take())
        };

        // Capture stdout/stderr in background threads
        let stdout_log = Arc::new(Mutex::new(Vec::with_capacity(LOG_BUFFER_INITIAL_CAPACITY)));
        let stderr_log = Arc::new(Mutex::new(Vec::with_capacity(LOG_BUFFER_INITIAL_CAPACITY)));

        if let Some(stdout) = stdout {
            let log = stdout_log.clone();
            thread::spawn(move || {
                let reader = BufReader::new(stdout);
                for line in reader.lines() {
                    if let Ok(l) = line {
                        #[cfg(debug_assertions)]
                        eprintln!("[K8s kubectl Out] {}", l);
                        if let Ok(mut g) = log.lock() {
                            g.push(l);
                        }
                    }
                }
            });
        }

        if let Some(stderr) = stderr {
            let log = stderr_log.clone();
            thread::spawn(move || {
                let reader = BufReader::new(stderr);
                for line in reader.lines() {
                    if let Ok(l) = line {
                        #[cfg(debug_assertions)]
                        eprintln!("[K8s kubectl Err] {}", l);
                        if let Ok(mut g) = log.lock() {
                            g.push(l);
                        }
                    }
                }
            });
        }

        // Wait for the tunnel to become ready
        let start = Instant::now();
        let timeout = Duration::from_secs(K8S_TUNNEL_TIMEOUT_SECS);
        let mut ready = false;

        while start.elapsed() < timeout {
            // Check if process is still alive
            {
                let mut c = child_arc.lock().unwrap();
                if let Ok(Some(status)) = c.try_wait() {
                    let stdout_content = stdout_log.lock().unwrap().join("\n");
                    let stderr_content = stderr_log.lock().unwrap().join("\n");
                    let err_msg = format!(
                        "kubectl port-forward exited prematurely with status: {}.\nStderr: {}\nStdout: {}",
                        status, stderr_content, stdout_content
                    );
                    eprintln!("[K8s Tunnel Error] {}", err_msg);
                    return Err(err_msg);
                }
            }

            // Try connecting to the local port
            match TcpStream::connect(format!("127.0.0.1:{}", local_port)) {
                Ok(_) => {
                    eprintln!(
                        "[K8s Tunnel] Tunnel established successfully on port {}",
                        local_port
                    );
                    ready = true;
                    break;
                }
                Err(_) => {
                    thread::sleep(Duration::from_millis(K8S_CONNECT_RETRY_MS));
                }
            }
        }

        if !ready {
            if let Ok(mut c) = child_arc.lock() {
                let _ = c.kill();
            }
            let err = format!(
                "Timed out waiting for kubectl port-forward to establish ({}s)",
                K8S_TUNNEL_TIMEOUT_SECS
            );
            eprintln!("[K8s Tunnel Error] {}", err);
            return Err(err);
        }

        starting.started();
        Ok(Self {
            local_port,
            child: child_arc,
        })
    }

    /// Stop the tunnel by killing the kubectl child process.
    pub fn stop(&self) {
        if let Ok(mut c) = self.child.lock() {
            let _ = c.kill();
            eprintln!("[K8s Tunnel] Stopped tunnel on port {}", self.local_port);
        }
        crate::tunnel_processes::untrack(&self.child);
    }

    /// A kubectl port-forward dies when the pod restarts, the network drops, or
    /// credentials expire. A cached tunnel therefore goes stale on its own, so
    /// reuse has to prove the process is still running rather than trust the map.
    pub fn is_alive(&self) -> bool {
        match self.child.lock() {
            Ok(mut c) => matches!(c.try_wait(), Ok(None)),
            Err(_) => false,
        }
    }
}

/// Build a deterministic, collision-safe tunnel map key from K8s parameters
/// and the effective command selections.
#[inline]
pub fn build_tunnel_key(
    context: &str,
    namespace: &str,
    resource_type: &str,
    resource_name: &str,
    port: u16,
    options: &K8sCommandOptions,
) -> K8sTunnelKey {
    K8sTunnelKey {
        context: context.to_string(),
        namespace: namespace.to_string(),
        resource_type: resource_type.to_string(),
        resource_name: resource_name.to_string(),
        port,
        kubectl: options.kubectl_selection(),
        kubeconfig: options.kubeconfig_selection(),
        proxy: options.proxy_url().map(str::to_string),
    }
}

/// Test a K8s connection by verifying context and namespace reachability.
pub fn test_k8s_connection(
    context: &str,
    namespace: &str,
    kubectl: &dyn Kubectl,
) -> Result<String, String> {
    eprintln!(
        "[K8s Test] Testing connection: context={}, namespace={}",
        context, namespace
    );

    kubectl.verify()?;

    let stdout = kubectl.run(
        &[
            "--context",
            context,
            "get",
            "namespace",
            namespace,
            "-o",
            "name",
        ],
        "K8s connection test failed",
    )?;

    let stdout = stdout.trim().to_string();
    eprintln!("[K8s Test] Connection successful: {}", stdout);
    Ok(format!(
        "Kubernetes connection to context '{}' namespace '{}' verified successfully!",
        context, namespace
    ))
}

/// List available kubectl contexts from kubeconfig.
pub fn get_k8s_contexts(kubectl: &dyn Kubectl) -> Result<Vec<String>, String> {
    let output = kubectl.run(
        &["config", "get-contexts", "-o", "name"],
        "Failed to list K8s contexts",
    )?;

    let contexts = parse_lines(&output);
    eprintln!("[K8s Discovery] Found {} contexts", contexts.len());
    Ok(contexts)
}

/// List namespaces in a given kubectl context.
pub fn get_k8s_namespaces(context: &str, kubectl: &dyn Kubectl) -> Result<Vec<String>, String> {
    let output = kubectl.run(
        &["--context", context, "get", "namespaces", "-o", "name"],
        &format!("Failed to list namespaces in context '{}'", context),
    )?;

    let namespaces = parse_lines_with_prefix(&output, "namespace/");
    eprintln!(
        "[K8s Discovery] Found {} namespaces in context '{}'",
        namespaces.len(),
        context
    );
    Ok(namespaces)
}

/// Resource types that the port-forward supports; `kubectl port-forward` takes
/// each of them as `<type>/<name>`.
pub const RESOURCE_TYPES: [&str; 5] = ["service", "pod", "deployment", "replicaset", "statefulset"];

/// List the resources of one supported type in a given context and namespace.
pub fn get_k8s_resources(
    context: &str,
    namespace: &str,
    resource_type: &str,
    kubectl: &dyn Kubectl,
) -> Result<Vec<String>, String> {
    if !RESOURCE_TYPES.contains(&resource_type) {
        return Err(format!(
            "Unsupported resource type '{}'. Supported types: {}.",
            resource_type,
            RESOURCE_TYPES.join(", ")
        ));
    }

    let error_context = format!(
        "Failed to list {} in context '{}' namespace '{}'",
        resource_type, context, namespace
    );
    let resources = if resource_type == "replicaset" {
        // A Deployment keeps its old ReplicaSets with 0 replicas; they have no
        // pod to forward to, so only ReplicaSets with replicas are listed.
        let output = kubectl.run(
            &[
                "--context",
                context,
                "--namespace",
                namespace,
                "get",
                resource_type,
                "--no-headers",
                "-o",
                "custom-columns=NAME:.metadata.name,REPLICAS:.status.replicas",
            ],
            &error_context,
        )?;
        parse_active_replica_sets(&output)
    } else {
        let output = kubectl.run(
            &[
                "--context",
                context,
                "--namespace",
                namespace,
                "get",
                resource_type,
                "-o",
                "name",
            ],
            &error_context,
        )?;
        parse_resource_names(&output)
    };
    eprintln!(
        "[K8s Discovery] Found {} {} in context '{}' namespace '{}'",
        resources.len(),
        resource_type,
        context,
        namespace
    );
    Ok(resources)
}

/// List exposed service ports in a given context and namespace.
pub fn get_k8s_resource_ports(
    context: &str,
    namespace: &str,
    resource_type: &str,
    resource_name: &str,
    kubectl: &dyn Kubectl,
) -> Result<Vec<u16>, String> {
    if resource_type != "service" {
        return Err(format!(
            "Unsupported resource type '{}'. Only 'service' is supported.",
            resource_type
        ));
    }

    let output = kubectl.run(
        &[
            "--context",
            context,
            "--namespace",
            namespace,
            "get",
            resource_type,
            resource_name,
            "-o",
            "jsonpath={.spec.ports[*].port}",
        ],
        &format!(
            "Failed to list ports for {} '{}' in context '{}' namespace '{}'",
            resource_type, resource_name, context, namespace
        ),
    )?;

    Ok(parse_resource_ports(&&output))
}

/// Parse newline-separated output into a list of trimmed, non-empty strings.
fn parse_lines(output: &str) -> Vec<String> {
    output
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .map(String::from)
        .collect()
}

/// Parse newline-separated output, stripping a prefix from each line.
fn parse_lines_with_prefix(output: &str, prefix: &str) -> Vec<String> {
    output
        .lines()
        .map(|l| l.trim().strip_prefix(prefix).unwrap_or(l.trim()))
        .filter(|l| !l.is_empty())
        .map(String::from)
        .collect()
}

/// Parse `kubectl get <type> -o name` output into resource names. The kind
/// prefix of a workload carries its API group (`deployment.apps/db`), so
/// everything up to the first `/` is dropped.
fn parse_resource_names(output: &str) -> Vec<String> {
    parse_lines(output)
        .into_iter()
        .map(|line| match line.split_once('/') {
            Some((_, name)) => name.to_string(),
            None => line,
        })
        .collect()
}

/// Parse `NAME REPLICAS` rows of `kubectl get replicaset -o custom-columns=...`
/// into the names of the ReplicaSets with at least one replica. kubectl prints
/// `<none>` when `status.replicas` is not set, which happens at 0 replicas.
fn parse_active_replica_sets(output: &str) -> Vec<String> {
    output
        .lines()
        .filter_map(|line| {
            let mut columns = line.split_whitespace();
            let name = columns.next()?;
            let replicas = columns.next()?.parse::<u32>().ok()?;
            (replicas > 0).then(|| name.to_string())
        })
        .collect()
}

fn parse_resource_ports(output: &str) -> Vec<u16> {
    output
        .split_whitespace()
        .filter_map(|value| value.parse::<u16>().ok())
        .collect()
}

#[cfg(test)]
mod tests;
