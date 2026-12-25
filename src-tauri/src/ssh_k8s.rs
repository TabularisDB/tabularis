//! Kubernetes target on the SSH host: `kubectl` and its kubeconfig live on
//! the bastion, not on this machine.
//!
//! Over its own SSH session the tunnel runs [`K8sRemoteTarget::watch_script`],
//! which keeps a `kubectl port-forward` on the bastion's loopback running and
//! prints the port kubectl picked. A pod restart ends the port-forward; the
//! script starts a new one and reports its port, so a cached tunnel follows.

/// The workload a tunnel forwards to, as entered on the connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct K8sRemoteTarget {
    pub context: String,
    pub namespace: String,
    pub resource_type: String,
    pub resource_name: String,
    /// Port on the workload.
    pub port: u16,
    /// kubectl and kubeconfig paths on the SSH host; `None` uses its defaults.
    pub kubectl_path: Option<String>,
    pub kubeconfig_path: Option<String>,
}

/// Quotes `value` as one POSIX `sh` word. A leading `~/` stays outside the
/// quotes so the SSH host expands it to its own home directory.
pub fn sh_quote(value: &str) -> String {
    let quote = |v: &str| format!("'{}'", v.replace('\'', r"'\''"));
    match value.strip_prefix("~/") {
        Some(rest) => format!("\"$HOME\"/{}", quote(rest)),
        None => quote(value),
    }
}

fn non_empty(value: &Option<String>) -> Option<&str> {
    value.as_deref().map(str::trim).filter(|v| !v.is_empty())
}

/// The `sh` command line that runs kubectl with `args` on the SSH host.
pub fn kubectl_line(
    kubectl_path: &Option<String>,
    kubeconfig_path: &Option<String>,
    args: &[&str],
) -> String {
    let mut words = Vec::with_capacity(args.len() + 2);
    if let Some(kubeconfig) = non_empty(kubeconfig_path) {
        words.push(format!("KUBECONFIG={}", sh_quote(kubeconfig)));
    }
    words.push(sh_quote(non_empty(kubectl_path).unwrap_or("kubectl")));
    words.extend(args.iter().map(|arg| sh_quote(arg)));
    words.join(" ")
}

impl K8sRemoteTarget {
    pub fn describe(&self) -> String {
        format!(
            "Kubernetes {}/{}:{} in '{}' ({})",
            self.resource_type, self.resource_name, self.port, self.namespace, self.context
        )
    }

    pub fn cache_key(&self) -> String {
        // Debug quoting keeps the fields apart whatever characters they hold.
        format!(
            "{:?}",
            (
                &self.context,
                &self.namespace,
                &self.resource_type,
                &self.resource_name,
                self.port,
                non_empty(&self.kubectl_path).unwrap_or(""),
                non_empty(&self.kubeconfig_path).unwrap_or(""),
            )
        )
    }

    /// Every value is quoted into the script; this rejects what quoting
    /// cannot carry on one line and what kubectl would reject anyway.
    pub fn validate(&self) -> Result<(), String> {
        let fields = [
            ("context", self.context.as_str()),
            ("namespace", self.namespace.as_str()),
            ("resource name", self.resource_name.as_str()),
        ];
        for (label, value) in fields {
            if value.trim().is_empty() {
                return Err(format!("Missing K8s {label}"));
            }
        }
        let paths = [&self.kubectl_path, &self.kubeconfig_path];
        let mut all = fields
            .iter()
            .map(|(_, v)| *v)
            .chain(paths.into_iter().filter_map(|p| p.as_deref()));
        if all.any(|v| v.chars().any(char::is_control)) {
            return Err("K8s settings must not contain control characters".to_string());
        }
        if !crate::k8s_tunnel::RESOURCE_TYPES.contains(&self.resource_type.as_str()) {
            return Err(format!(
                "Unsupported resource type '{}'. Supported types: {}.",
                self.resource_type,
                crate::k8s_tunnel::RESOURCE_TYPES.join(", ")
            ));
        }
        if self.port == 0 {
            return Err("Missing K8s port".to_string());
        }
        Ok(())
    }

    /// POSIX `sh` script, fed to `sh -s` on the SSH host. Prints
    /// `ok 127.0.0.1:<port>` whenever a port-forward is up and `err <message>`
    /// for kubectl's errors, and runs until the session ends.
    pub fn watch_script(&self) -> Result<String, String> {
        self.validate()?;
        let resource = format!("{}/{}", self.resource_type, self.resource_name);
        let ports = format!(":{}", self.port);
        let port_forward = kubectl_line(
            &self.kubectl_path,
            &self.kubeconfig_path,
            &[
                "port-forward",
                "--address",
                "127.0.0.1",
                "--pod-running-timeout=10s",
                "--context",
                &self.context,
                "--namespace",
                &self.namespace,
                &resource,
                &ports,
            ],
        );
        let kubectl = sh_quote(non_empty(&self.kubectl_path).unwrap_or("kubectl"));
        Ok(WATCH_SCRIPT
            .replace("__KUBECTL__", &kubectl)
            .replace("__PORT_FORWARD__", &port_forward))
    }

    /// The address a script line reports, or `None` for any other line.
    pub fn parse_report(&self, line: &str) -> Option<Result<(String, u16), String>> {
        let line = line.trim();
        if let Some(message) = line
            .strip_prefix("err")
            .filter(|m| m.is_empty() || m.starts_with(' '))
        {
            let message = match message.trim() {
                "" => "kubectl reported an error without a message",
                message => message,
            };
            return Some(Err(format!("{}: {}", self.describe(), message)));
        }
        let port = line.strip_prefix("ok 127.0.0.1:")?;
        Some(
            port.parse::<u16>()
                .map(|port| ("127.0.0.1".to_string(), port))
                .map_err(|_| format!("{}: unexpected kubectl output '{}'", self.describe(), line)),
        )
    }
}

const WATCH_SCRIPT: &str = r#"command -v __KUBECTL__ >/dev/null 2>&1 || { echo "err kubectl was not found on the SSH host"; exit 0; }
# Without a terminal, nothing signals these processes when the SSH session
# ends. A write to the closed session fails, so the heartbeat notices and
# takes the whole process group, kubectl included, down with it.
( trap '' PIPE; while sleep 10; do echo alive || break; done; kill 0 ) &
while :; do
  __PORT_FORWARD__ 2>&1 | while IFS= read -r line; do
    case "$line" in
      "Forwarding from 127.0.0.1:"*) port=${line#Forwarding from 127.0.0.1:}; echo "ok 127.0.0.1:${port%% *}" ;;
      error:*) echo "err ${line#error: }" ;;
      "Error from server"*|"Unable to connect to the server"*) echo "err $line" ;;
    esac
  done
  # Until kubectl forwards again, its old port may be gone or reused.
  echo "err kubectl port-forward stopped on the SSH host; restarting"
  sleep 2
done
"#;

#[cfg(test)]
mod live_tests;
#[cfg(test)]
mod tests;
