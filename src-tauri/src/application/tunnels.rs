use crate::models::{
    ConnectionParams, K8sConnection, K8sConnectionInput, SshConnection, SshConnectionInput,
    SshJumpHop, SshTestParams,
};
use crate::runtime::RuntimeContext;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::Duration;
use uuid::Uuid;

const SSH_SECRET_SUFFIX: &str = "ssh";
const SSH_PASSPHRASE_SUFFIX: &str = "ssh_passphrase";
const WEB_ASKPASS_TIMEOUT: Duration = Duration::from_secs(120);
const DESKTOP_ASKPASS_TIMEOUT: Duration = Duration::from_secs(300);
/// Fallback remote port when a connection omits one (MySQL's default).
const DEFAULT_REMOTE_PORT: u16 = 3306;
pub const MAX_SSH_JUMP_HOPS: usize = 5;

pub(crate) fn normalized_id_ref(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty())
}

pub(crate) fn normalize_optional_id(value: Option<String>) -> Option<String> {
    value.and_then(|s| {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

/// Serializes read-validate-write mutations on `ssh_connections.json` and its
/// keychain entries so concurrent save/update/delete/import calls cannot
/// clobber one another or restore a deleted bastion.
pub(crate) fn with_ssh_profiles_exclusive<T>(operation: impl FnOnce() -> T) -> T {
    static SSH_PROFILES_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    let _guard = SSH_PROFILES_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    operation()
}

/// Same as [`with_ssh_profiles_exclusive`], for `k8s_connections.json`.
pub(crate) fn with_k8s_profiles_exclusive<T>(operation: impl FnOnce() -> T) -> T {
    static K8S_PROFILES_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    let _guard = K8S_PROFILES_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    operation()
}

pub(crate) fn resolve_ssh_jump_chain(
    target_id: Option<&str>,
    jump_host_id: Option<&str>,
    all: &[SshConnection],
) -> Result<Vec<SshJumpHop>, String> {
    let Some(first_jump_id) = jump_host_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(Vec::new());
    };

    let mut visited: HashSet<&str> = HashSet::new();
    if let Some(id) = target_id {
        visited.insert(id);
    }

    let mut chain_innermost_first: Vec<SshJumpHop> = Vec::new();
    let mut current_id = Some(first_jump_id);

    while let Some(id) = current_id {
        if !visited.insert(id) {
            return Err("SSH jump-host chain contains a cycle".to_string());
        }
        if chain_innermost_first.len() >= MAX_SSH_JUMP_HOPS {
            return Err(format!(
                "SSH jump-host chain cannot exceed {MAX_SSH_JUMP_HOPS} hops"
            ));
        }
        let profile = all
            .iter()
            .find(|c| c.id == id)
            .ok_or_else(|| format!("Jump host SSH profile with ID {id} not found"))?;
        chain_innermost_first.push(SshJumpHop {
            id: profile.id.clone(),
            host: profile.host.clone(),
            port: profile.port,
            user: profile.user.clone(),
            password: profile.password.clone(),
            key_file: profile.key_file.clone(),
            key_passphrase: profile.key_passphrase.clone(),
            allow_passphrase_prompt: profile.allow_passphrase_prompt,
        });
        current_id = profile
            .jump_host_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
    }

    chain_innermost_first.reverse();
    Ok(chain_innermost_first)
}

pub(crate) fn validate_affected_ssh_jump_chains_for_ids(
    edited_ids: &[&str],
    all: &[SshConnection],
) -> Result<(), String> {
    let mut affected: HashSet<&str> = HashSet::new();
    let mut queue: Vec<&str> = Vec::new();
    for id in edited_ids {
        if let Some(norm) = normalized_id_ref(Some(id)) {
            if affected.insert(norm) {
                queue.push(norm);
            }
        }
    }

    while let Some(current) = queue.pop() {
        for connection in all {
            if normalized_id_ref(connection.jump_host_id.as_deref()) == Some(current)
                && affected.insert(connection.id.as_str())
            {
                queue.push(connection.id.as_str());
            }
        }
    }

    for connection in all {
        if affected.contains(connection.id.as_str()) {
            resolve_ssh_jump_chain(
                Some(&connection.id),
                connection.jump_host_id.as_deref(),
                all,
            )?;
        }
    }
    Ok(())
}

#[derive(Debug)]
pub enum TunnelCommand {
    GetSshConnections,
    SaveSshConnection {
        name: String,
        ssh: SshConnectionInput,
    },
    UpdateSshConnection {
        id: String,
        name: String,
        ssh: SshConnectionInput,
    },
    DeleteSshConnection {
        id: String,
    },
    TestSshConnection {
        ssh: SshTestParams,
    },
    /// Without `ssh`, the containers on this machine.
    ListDockerContainers {
        ssh: Option<SshTestParams>,
    },
    RespondSshAskpass {
        id: u64,
        response: Option<String>,
    },
    GetK8sConnections,
    SaveK8sConnection {
        k8s: K8sConnectionInput,
    },
    UpdateK8sConnection {
        id: String,
        k8s: K8sConnectionInput,
    },
    DeleteK8sConnection {
        id: String,
    },
    TestK8sConnection {
        context: String,
        namespace: String,
        options: crate::k8s_tunnel::K8sCommandOptions,
        ssh: Option<K8sSshRoute>,
    },
    GetK8sContexts {
        options: crate::k8s_tunnel::K8sCommandOptions,
        ssh: Option<K8sSshRoute>,
    },
    GetK8sNamespaces {
        context: String,
        options: crate::k8s_tunnel::K8sCommandOptions,
        ssh: Option<K8sSshRoute>,
    },
    GetK8sResources {
        context: String,
        namespace: String,
        resource_type: String,
        options: crate::k8s_tunnel::K8sCommandOptions,
        ssh: Option<K8sSshRoute>,
    },
    GetK8sResourcePorts {
        context: String,
        namespace: String,
        resource_type: String,
        resource_name: String,
        options: crate::k8s_tunnel::K8sCommandOptions,
        ssh: Option<K8sSshRoute>,
    },
    ValidateK8sPath {
        path: String,
        kind: String,
    },
    TestSsmConnection {
        target: String,
        profile: Option<String>,
        region: Option<String>,
        host: String,
        port: u16,
    },
}

pub async fn execute(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    command: TunnelCommand,
) -> Result<Value, String> {
    match command {
        TunnelCommand::GetSshConnections => json(get_ssh_connections(runtime, false)?),
        TunnelCommand::SaveSshConnection { name, ssh } => {
            json(save_ssh_connection(runtime, name, ssh, false)?)
        }
        TunnelCommand::UpdateSshConnection { id, name, ssh } => {
            json(update_ssh_connection(runtime, id, name, ssh, false)?)
        }
        TunnelCommand::DeleteSshConnection { id } => {
            delete_ssh_connection(runtime, &id)?;
            Ok(Value::Null)
        }
        TunnelCommand::TestSshConnection { ssh } => {
            json(test_ssh_connection(runtime, ssh, session_id).await?)
        }
        TunnelCommand::ListDockerContainers { ssh } => {
            json(list_docker_containers(runtime, ssh, session_id).await?)
        }
        TunnelCommand::RespondSshAskpass { id, response } => {
            crate::askpass::respond_for_session(session_id, id, response)?;
            Ok(Value::Null)
        }
        TunnelCommand::GetK8sConnections => json(get_k8s_connections(runtime)?),
        TunnelCommand::SaveK8sConnection { k8s } => json(save_k8s_connection(runtime, k8s)?),
        TunnelCommand::UpdateK8sConnection { id, k8s } => {
            json(update_k8s_connection(runtime, id, k8s)?)
        }
        TunnelCommand::DeleteK8sConnection { id } => {
            delete_k8s_connection(runtime, &id)?;
            Ok(Value::Null)
        }
        TunnelCommand::TestK8sConnection {
            context,
            namespace,
            options,
            ssh,
        } => json(
            with_kubectl(runtime, session_id, options, ssh, move |kubectl| {
                crate::k8s_tunnel::test_k8s_connection(&context, &namespace, kubectl)
            })
            .await?,
        ),
        TunnelCommand::GetK8sContexts { options, ssh } => {
            // The kubeconfig, and so its contexts, is local in proxy mode.
            let ssh = ssh.filter(|route| route.mode == K8sSshMode::Remote);
            json(
                with_kubectl(runtime, session_id, options, ssh, |kubectl| {
                    crate::k8s_tunnel::get_k8s_contexts(kubectl)
                })
                .await?,
            )
        }
        TunnelCommand::GetK8sNamespaces {
            context,
            options,
            ssh,
        } => json(
            with_kubectl(runtime, session_id, options, ssh, move |kubectl| {
                crate::k8s_tunnel::get_k8s_namespaces(&context, kubectl)
            })
            .await?,
        ),
        TunnelCommand::GetK8sResources {
            context,
            namespace,
            resource_type,
            options,
            ssh,
        } => json(
            with_kubectl(runtime, session_id, options, ssh, move |kubectl| {
                crate::k8s_tunnel::get_k8s_resources(&context, &namespace, &resource_type, kubectl)
            })
            .await?,
        ),
        TunnelCommand::GetK8sResourcePorts {
            context,
            namespace,
            resource_type,
            resource_name,
            options,
            ssh,
        } => json(
            with_kubectl(runtime, session_id, options, ssh, move |kubectl| {
                crate::k8s_tunnel::get_k8s_resource_ports(
                    &context,
                    &namespace,
                    &resource_type,
                    &resource_name,
                    kubectl,
                )
            })
            .await?,
        ),
        TunnelCommand::ValidateK8sPath { path, kind } => {
            crate::k8s_tunnel::validate_k8s_path(&path, &kind)?;
            Ok(Value::Null)
        }
        TunnelCommand::TestSsmConnection {
            target,
            profile,
            region,
            host,
            port,
        } => json(
            run_blocking(move || {
                crate::ssm_tunnel::test_ssm_connection(
                    &target,
                    profile.as_deref(),
                    region.as_deref(),
                    &host,
                    port,
                )
            })
            .await?,
        ),
    }
}

async fn run_blocking<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(|error| error.to_string())?
}

pub fn get_ssh_connections(
    runtime: &RuntimeContext,
    reveal_secrets: bool,
) -> Result<Vec<SshConnection>, String> {
    let mut connections: Vec<SshConnection> = load_json(&ssh_path(runtime))?;
    for connection in &mut connections {
        normalize_ssh_auth_type(connection);
        if let Some(managed_by) = connection.managed_by.clone() {
            // A managed profile's secrets come from its source. A listing
            // takes them only when they are at hand: it must not prompt.
            if reveal_secrets && crate::managed::is_available(&managed_by) {
                let _ = crate::managed::resolve_ssh_secrets(runtime, connection);
            }
        } else if connection.save_in_keychain.unwrap_or(false) {
            connection.password = runtime
                .secrets
                .get(&secret_account(&connection.id, SSH_SECRET_SUFFIX))?;
            connection.key_passphrase = runtime
                .secrets
                .get(&secret_account(&connection.id, SSH_PASSPHRASE_SUFFIX))?;
        }
        if !reveal_secrets {
            connection.password = None;
            connection.key_passphrase = None;
        }
    }
    Ok(connections)
}

pub fn save_ssh_connection(
    runtime: &RuntimeContext,
    name: String,
    mut ssh: SshConnectionInput,
    reveal_secrets: bool,
) -> Result<SshConnection, String> {
    ssh.jump_host_id = normalize_optional_id(ssh.jump_host_id);
    validate_ssh_input(&name, &ssh)?;
    with_ssh_profiles_exclusive(|| {
        let path = ssh_path(runtime);
        let mut connections: Vec<SshConnection> = load_json(&path)?;
        resolve_ssh_jump_chain(None, ssh.jump_host_id.as_deref(), &connections)?;
        let id = Uuid::new_v4().to_string();
        let input_password = ssh.password.clone();
        let input_passphrase = ssh.key_passphrase.clone();
        let connection = persist_ssh_input(runtime, id, name, ssh, None)?;
        connections.push(connection.clone());
        crate::persistence::write_ssh_connections_file(&path, &connections)?;
        Ok(with_input_secrets(
            redact_ssh(connection, reveal_secrets),
            reveal_secrets,
            input_password,
            input_passphrase,
        ))
    })
}

pub fn update_ssh_connection(
    runtime: &RuntimeContext,
    id: String,
    name: String,
    mut ssh: SshConnectionInput,
    reveal_secrets: bool,
) -> Result<SshConnection, String> {
    ssh.jump_host_id = normalize_optional_id(ssh.jump_host_id);
    validate_ssh_input(&name, &ssh)?;
    with_ssh_profiles_exclusive(|| {
        let path = ssh_path(runtime);
        let mut connections: Vec<SshConnection> = load_json(&path)?;
        let index = connections
            .iter()
            .position(|connection| connection.id == id)
            .ok_or_else(|| "SSH connection not found".to_string())?;
        let mut candidate_connections = connections.clone();
        candidate_connections[index].jump_host_id = ssh.jump_host_id.clone();
        validate_affected_ssh_jump_chains_for_ids(&[id.as_str()], &candidate_connections)?;
        let previous = connections[index].clone();
        // A managed profile keeps its secrets with its source, so none of the
        // keychain work applies. Refused while the source is unavailable:
        // saving then would drop the credentials just typed.
        crate::managed::require_available(
            runtime,
            previous.managed_by.as_deref(),
            crate::managed::ManagedKind::SshProfile,
        )?;
        let input_password = ssh.password.clone();
        let input_passphrase = ssh.key_passphrase.clone();
        let connection = if previous.is_managed() {
            managed_ssh_from_input(id, name, ssh, &previous)
        } else {
            persist_ssh_input(runtime, id, name, ssh, Some(&previous))?
        };
        connections[index] = connection.clone();
        crate::persistence::write_ssh_connections_file(&path, &connections)?;
        crate::managed::notify_managed_change(
            runtime,
            connection.managed_by.as_deref(),
            crate::managed::ManagedKind::SshProfile,
            &connection.id,
            crate::managed::ManagedChange::Saved {
                secrets: Some(crate::managed::TypedSecrets::SshProfile {
                    password: input_password.as_deref(),
                    key_passphrase: input_passphrase.as_deref(),
                }),
            },
        );
        Ok(with_input_secrets(
            redact_ssh(connection, reveal_secrets),
            reveal_secrets,
            input_password,
            input_passphrase,
        ))
    })
}

pub fn delete_ssh_connection(runtime: &RuntimeContext, id: &str) -> Result<(), String> {
    with_ssh_profiles_exclusive(|| {
        let path = ssh_path(runtime);
        if !path.exists() {
            return Ok(());
        }
        let mut connections: Vec<SshConnection> = load_json(&path)?;
        let target_id = normalized_id_ref(Some(id)).unwrap_or(id);
        let dependents: Vec<String> = connections
            .iter()
            .filter(|connection| {
                connection.id != target_id
                    && normalized_id_ref(connection.jump_host_id.as_deref()) == Some(target_id)
            })
            .map(|connection| connection.name.clone())
            .collect();
        if !dependents.is_empty() {
            return Err(format!(
                "Cannot delete SSH profile because it is used as a jump host by: {}",
                dependents.join(", ")
            ));
        }
        let managed_by = connections
            .iter()
            .find(|connection| connection.id == target_id)
            .and_then(|connection| connection.managed_by.clone());
        connections.retain(|connection| connection.id != target_id);
        runtime
            .secrets
            .delete(&secret_account(target_id, SSH_SECRET_SUFFIX))?;
        runtime
            .secrets
            .delete(&secret_account(target_id, SSH_PASSPHRASE_SUFFIX))?;
        crate::persistence::write_ssh_connections_file(&path, &connections)?;
        // Propagate the removal to the profile's source, so it does not come
        // back on the next sync.
        crate::managed::notify_managed_change(
            runtime,
            managed_by.as_deref(),
            crate::managed::ManagedKind::SshProfile,
            target_id,
            crate::managed::ManagedChange::Deleted,
        );
        Ok(())
    })
}

pub async fn test_ssh_connection(
    runtime: &RuntimeContext,
    mut ssh: SshTestParams,
    session_id: Option<Uuid>,
) -> Result<String, String> {
    restore_ssh_test_secrets(runtime, &mut ssh)?;
    emit_progress(
        runtime,
        session_id,
        ssh.progress_id.as_deref(),
        "sshTunnel",
        "start",
        Some(format!("{}@{}:{}", ssh.user, ssh.host, ssh.port)),
    );
    let progress_id = ssh.progress_id.clone();
    let result = with_ssh_login(runtime, ssh, session_id, |login| {
        crate::ssh_tunnel::test_ssh_connection_with_askpass(
            &login.ssh.host,
            login.ssh.port,
            &login.ssh.user,
            login.ssh.password.as_deref(),
            login.ssh.key_file.as_deref(),
            login.ssh.key_passphrase.as_deref(),
            login.allow_prompt,
            login.askpass,
            login.tcp_host.as_deref(),
            login.tcp_port,
        )
    })
    .await;

    match &result {
        Ok(_) => emit_progress(
            runtime,
            session_id,
            progress_id.as_deref(),
            "sshTunnel",
            "ok",
            None,
        ),
        Err(error) => emit_progress(
            runtime,
            session_id,
            progress_id.as_deref(),
            "sshTunnel",
            "error",
            Some(error.clone()),
        ),
    }
    result
}

/// The running Docker containers on an SSH host, or on this machine without
/// `ssh`, for picking a container target. Logs in exactly like
/// [`test_ssh_connection`].
pub async fn list_docker_containers(
    runtime: &RuntimeContext,
    ssh: Option<SshTestParams>,
    session_id: Option<Uuid>,
) -> Result<Vec<crate::ssh_docker::DockerContainerInfo>, String> {
    let Some(mut ssh) = ssh else {
        return tokio::task::spawn_blocking(crate::docker_relay::list_containers)
            .await
            .map_err(|e| e.to_string())?;
    };
    restore_ssh_test_secrets(runtime, &mut ssh)?;
    let output = with_ssh_login(runtime, ssh, session_id, |login| {
        crate::ssh_tunnel::run_ssh_command_with_askpass(
            &login.ssh.host,
            login.ssh.port,
            &login.ssh.user,
            login.ssh.password.as_deref(),
            login.ssh.key_file.as_deref(),
            login.ssh.key_passphrase.as_deref(),
            login.allow_prompt,
            login.askpass,
            login.tcp_host.as_deref(),
            login.tcp_port,
            crate::ssh_docker::LIST_CONTAINERS_COMMAND,
        )
    })
    .await?;
    Ok(crate::ssh_docker::parse_container_list(&output))
}

/// Kubernetes discovery through a connection's SSH login.
#[derive(Debug, Clone, Deserialize)]
pub struct K8sSshRoute {
    pub mode: K8sSshMode,
    pub ssh: SshTestParams,
}

/// Runs `run` against kubectl here, on the SSH host, or here through a
/// SOCKS5 tunnel to the SSH host, as `route` says.
async fn with_kubectl<T: Send + 'static>(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    options: crate::k8s_tunnel::K8sCommandOptions,
    route: Option<K8sSshRoute>,
    run: impl FnOnce(&dyn crate::k8s_tunnel::Kubectl) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let Some(K8sSshRoute { mode, mut ssh }) = route else {
        return run_blocking(move || run(&options)).await;
    };
    restore_ssh_test_secrets(runtime, &mut ssh)?;
    with_ssh_login(runtime, ssh, session_id, move |login| match mode {
        K8sSshMode::Remote => run(&RemoteKubectl {
            paths: options.entered_paths().clone(),
            askpass: Mutex::new(login.askpass),
            ssh: login.ssh,
            allow_prompt: login.allow_prompt,
            tcp_host: login.tcp_host,
            tcp_port: login.tcp_port,
        }),
        K8sSshMode::Proxy => {
            let tunnel = crate::ssh_tunnel::SshTunnel::new_with_target(
                &login.ssh.host,
                login.ssh.port,
                &login.ssh.user,
                login.ssh.password.as_deref(),
                login.ssh.key_file.as_deref(),
                login.ssh.key_passphrase.as_deref(),
                login.allow_prompt,
                crate::ssh_tunnel::ForwardTarget::Socks5,
                login.askpass,
                login.tcp_host.as_deref(),
                login.tcp_port,
            )?;
            let credentials = tunnel
                .socks5_credentials
                .as_ref()
                .map(|c| (c.username.as_str(), c.password.as_str()));
            let url = socks5_proxy_url(tunnel.local_port, credentials);
            let result = run(&options.with_proxy(url));
            tunnel.stop();
            result
        }
    })
    .await
}

/// kubectl on the SSH host, one SSH login per command.
struct RemoteKubectl {
    paths: (Option<String>, Option<String>),
    /// The askpass bridge serves the first login only.
    askpass: Mutex<Option<crate::askpass::AskpassServer>>,
    ssh: SshTestParams,
    allow_prompt: bool,
    tcp_host: Option<String>,
    tcp_port: Option<u16>,
}

impl crate::k8s_tunnel::Kubectl for RemoteKubectl {
    fn run(&self, args: &[&str], failure_context: &str) -> Result<String, String> {
        let line = crate::ssh_k8s::kubectl_line(&self.paths.0, &self.paths.1, args);
        let askpass = self
            .askpass
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        crate::ssh_tunnel::run_ssh_command_with_askpass(
            &self.ssh.host,
            self.ssh.port,
            &self.ssh.user,
            self.ssh.password.as_deref(),
            self.ssh.key_file.as_deref(),
            self.ssh.key_passphrase.as_deref(),
            self.allow_prompt,
            askpass,
            self.tcp_host.as_deref(),
            self.tcp_port,
            &line,
        )
        .map_err(|e| format!("{failure_context}: {e}"))
    }

    /// A missing kubectl fails the command itself; checking first would cost
    /// a second SSH login.
    fn verify(&self) -> Result<(), String> {
        Ok(())
    }
}

/// One SSH login for a test or a one-off command: the form's settings plus
/// the askpass bridge and, behind jump hosts, the local forward to dial.
struct SshLogin {
    ssh: SshTestParams,
    allow_prompt: bool,
    askpass: Option<crate::askpass::AskpassServer>,
    tcp_host: Option<String>,
    tcp_port: Option<u16>,
}

/// Opens any jump-host chain and the askpass bridge for `ssh`, runs `login`
/// on a blocking thread, then closes the chain.
async fn with_ssh_login<T: Send + 'static>(
    runtime: &RuntimeContext,
    mut ssh: SshTestParams,
    session_id: Option<Uuid>,
    login: impl FnOnce(SshLogin) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    ssh.jump_host_id = normalize_optional_id(ssh.jump_host_id);
    let jump_hops = if ssh.jump_host_id.is_some() {
        let all_ssh = get_ssh_connections(runtime, true)?;
        resolve_ssh_jump_chain(
            ssh.connection_id.as_deref(),
            ssh.jump_host_id.as_deref(),
            &all_ssh,
        )?
    } else {
        Vec::new()
    };

    let allow_prompt = ssh.allow_passphrase_prompt.unwrap_or(false);
    let askpass = if allow_prompt || ssh.password.is_some() || ssh.key_passphrase.is_some() {
        Some(crate::askpass::start_scoped_server_with(
            runtime.events.clone(),
            session_id,
            if session_id.is_some() {
                WEB_ASKPASS_TIMEOUT
            } else {
                DESKTOP_ASKPASS_TIMEOUT
            },
            crate::askpass::AskpassOptions {
                password: ssh.password.clone(),
                key_passphrase: ssh.key_passphrase.clone(),
                key_path: ssh.key_file.clone(),
                allow_ui: allow_prompt,
            },
        )?)
    } else {
        None
    };
    let events = runtime.events.clone();
    tokio::task::spawn_blocking(move || {
        let ((tcp_host, tcp_port), ephemeral_hops) = if !jump_hops.is_empty() {
            let hop_askpass = |hop: &SshJumpHop| scoped_hop_askpass(&events, hop, session_id);
            let ((host, port), hops) =
                open_ephemeral_ssh_jump_chain(&jump_hops, &ssh.host, ssh.port, Some(&hop_askpass))?;
            ((Some(host), Some(port)), hops)
        } else {
            ((None, None), Vec::new())
        };
        let result = login(SshLogin {
            ssh,
            allow_prompt,
            askpass,
            tcp_host,
            tcp_port,
        });
        for tunnel in ephemeral_hops.into_iter().rev() {
            tunnel.stop();
        }
        result
    })
    .await
    .map_err(|error| error.to_string())?
}

fn restore_ssh_test_secrets(
    runtime: &RuntimeContext,
    ssh: &mut SshTestParams,
) -> Result<(), String> {
    if let Some(connection_id) = ssh.connection_id.as_deref() {
        let saved = get_ssh_connection(runtime, connection_id, true)?;
        if ssh.password.as_deref().is_none_or(str::is_empty) {
            ssh.password = saved.password;
        }
        if ssh.key_passphrase.as_deref().is_none_or(str::is_empty) {
            ssh.key_passphrase = saved.key_passphrase;
        }
    }
    if let Some(connection_id) = ssh.db_connection_id.as_deref() {
        let saved_params =
            crate::persistence::load_connections_file(&runtime.paths.connections_file())
                .ok()
                .and_then(|file| {
                    file.connections
                        .into_iter()
                        .find(|connection| connection.id == connection_id)
                        .map(|connection| connection.params)
                });
        if ssh.password.as_deref().is_none_or(str::is_empty) {
            ssh.password = runtime
                .secrets
                .get(&secret_account(connection_id, SSH_SECRET_SUFFIX))?
                .or_else(|| {
                    saved_params
                        .as_ref()
                        .and_then(|params| params.ssh_password.clone())
                });
        }
        if ssh.key_passphrase.as_deref().is_none_or(str::is_empty) {
            ssh.key_passphrase = runtime
                .secrets
                .get(&secret_account(connection_id, SSH_PASSPHRASE_SUFFIX))?
                .or_else(|| {
                    saved_params
                        .as_ref()
                        .and_then(|params| params.ssh_key_passphrase.clone())
                });
        }
    }
    Ok(())
}

pub fn get_k8s_connections(runtime: &RuntimeContext) -> Result<Vec<K8sConnection>, String> {
    load_json(&k8s_path(runtime))
}

pub fn save_k8s_connection(
    runtime: &RuntimeContext,
    k8s: K8sConnectionInput,
) -> Result<K8sConnection, String> {
    validate_k8s_input(&k8s)?;
    with_k8s_profiles_exclusive(|| {
        let path = k8s_path(runtime);
        let mut connections: Vec<K8sConnection> = load_json(&path)?;
        // A new tunnel is local; it joins a source only when a managed
        // connection starts routing through it.
        let connection = k8s_from_input(Uuid::new_v4().to_string(), k8s, None);
        connections.push(connection.clone());
        crate::persistence::write_k8s_connections_file(&path, &connections)?;
        Ok(connection)
    })
}

pub fn update_k8s_connection(
    runtime: &RuntimeContext,
    id: String,
    k8s: K8sConnectionInput,
) -> Result<K8sConnection, String> {
    validate_k8s_input(&k8s)?;
    with_k8s_profiles_exclusive(|| {
        let path = k8s_path(runtime);
        let mut connections: Vec<K8sConnection> = load_json(&path)?;
        let index = connections
            .iter()
            .position(|connection| connection.id == id)
            .ok_or_else(|| format!("K8s connection with ID {id} not found"))?;
        // A managed tunnel stays managed across an edit, and its source hears
        // about it. It holds no secrets, so a locked source is no reason to
        // refuse the edit.
        let managed_by = connections[index].managed_by.clone();
        let connection = k8s_from_input(id, k8s, managed_by);
        connections[index] = connection.clone();
        crate::persistence::write_k8s_connections_file(&path, &connections)?;
        crate::managed::notify_managed_change(
            runtime,
            connection.managed_by.as_deref(),
            crate::managed::ManagedKind::K8sTunnel,
            &connection.id,
            crate::managed::ManagedChange::Saved { secrets: None },
        );
        Ok(connection)
    })
}

pub fn delete_k8s_connection(runtime: &RuntimeContext, id: &str) -> Result<(), String> {
    with_k8s_profiles_exclusive(|| {
        let path = k8s_path(runtime);
        if !path.exists() {
            return Ok(());
        }
        let mut connections: Vec<K8sConnection> = load_json(&path)?;
        let managed_by = connections
            .iter()
            .find(|connection| connection.id == id)
            .and_then(|connection| connection.managed_by.clone());
        connections.retain(|connection| connection.id != id);
        crate::persistence::write_k8s_connections_file(&path, &connections)?;
        crate::managed::notify_managed_change(
            runtime,
            managed_by.as_deref(),
            crate::managed::ManagedKind::K8sTunnel,
            id,
            crate::managed::ManagedChange::Deleted,
        );
        Ok(())
    })
}

pub fn resolve_ssh_user(override_user: Option<&str>, profile_user: &str) -> String {
    override_user
        .map(str::trim)
        .filter(|user| !user.is_empty())
        .unwrap_or(profile_user)
        .to_string()
}

pub fn expand_connection_params(
    runtime: &RuntimeContext,
    params: &ConnectionParams,
) -> Result<ConnectionParams, String> {
    let mut expanded = params.clone();
    if uses_ssh_login(&expanded) {
        if let Some(id) = expanded.ssh_connection_id.as_deref() {
            let all_ssh = get_ssh_connections(runtime, true)?;
            let mut ssh = all_ssh
                .iter()
                .find(|connection| connection.id == id)
                .cloned()
                .ok_or_else(|| format!("SSH connection with ID {id} not found"))?;
            // A managed profile needs its source: while it is unavailable this
            // fails with the reason (and asks for the master password) instead
            // of an SSH authentication error.
            crate::managed::resolve_ssh_secrets(runtime, &mut ssh)?;
            expanded.ssh_jump_chain =
                resolve_ssh_jump_chain(Some(&ssh.id), ssh.jump_host_id.as_deref(), &all_ssh)?;
            expanded.ssh_host = Some(ssh.host);
            expanded.ssh_port = Some(ssh.port);
            expanded.ssh_user = Some(resolve_ssh_user(expanded.ssh_user.as_deref(), &ssh.user));
            expanded.ssh_password = ssh.password;
            expanded.ssh_key_file = ssh.key_file;
            expanded.ssh_key_passphrase = ssh.key_passphrase;
            expanded.ssh_allow_passphrase_prompt = ssh.allow_passphrase_prompt;
        }
    }
    if expanded.k8s_enabled.unwrap_or(false) {
        if let Some(id) = expanded.k8s_connection_id.as_deref() {
            let k8s = get_k8s_connections(runtime)?
                .into_iter()
                .find(|connection| connection.id == id)
                .ok_or_else(|| format!("K8s connection with ID {id} not found"))?;
            expanded.k8s_context = Some(k8s.context);
            expanded.k8s_namespace = Some(k8s.namespace);
            expanded.k8s_resource_type = Some(k8s.resource_type);
            expanded.k8s_resource_name = Some(k8s.resource_name);
            expanded.k8s_port = Some(k8s.port);
            expanded.k8s_kubectl_path = k8s.kubectl_path;
            expanded.k8s_kubeconfig_path = k8s.kubeconfig_path;
        }
    }
    Ok(expanded)
}

pub fn resolve_connection_params(
    runtime: &RuntimeContext,
    params: &ConnectionParams,
    session_id: Option<Uuid>,
) -> Result<ConnectionParams, String> {
    let (resolved, _lease) =
        resolve_connection_params_with_lease(runtime, params, session_id, true)?;
    Ok(resolved)
}

/// Resolves tunnel, proxy, or local Docker transport for `params` and returns
/// any [`crate::docker_relay::RelayLease`] keeping a local Docker relay alive
/// for the caller's operation.
///
/// When `register_relay_owner` is `false`, `params.connection_id` stays intact
/// for secret and proxy lookup, but the relay is not bound to a persistent
/// owner and retires once its last active lease (and any existing owners) go
/// away.
pub fn resolve_connection_params_with_lease(
    runtime: &RuntimeContext,
    params: &ConnectionParams,
    session_id: Option<Uuid>,
    register_relay_owner: bool,
) -> Result<(ConnectionParams, Option<crate::docker_relay::RelayLease>), String> {
    let params = expand_connection_params(runtime, params)?;
    let askpass = scoped_askpass(runtime, &params, session_id)?;
    let events = runtime.events.clone();
    let hop_askpass = |hop: &SshJumpHop| scoped_hop_askpass(&events, hop, session_id);
    resolve_expanded_connection_params_with_hops(
        &params,
        askpass,
        Some(&hop_askpass),
        register_relay_owner,
    )
}

pub fn resolve_expanded_connection_params(
    params: &ConnectionParams,
    askpass_server: Option<crate::askpass::AskpassServer>,
) -> Result<ConnectionParams, String> {
    let (resolved, _lease) =
        resolve_expanded_connection_params_with_lease(params, askpass_server, true)?;
    Ok(resolved)
}

/// Like [`resolve_expanded_connection_params`], returning any
/// [`crate::docker_relay::RelayLease`] acquired for a local Docker relay and
/// letting the caller opt out of registering a persistent relay owner.
pub fn resolve_expanded_connection_params_with_lease(
    params: &ConnectionParams,
    askpass_server: Option<crate::askpass::AskpassServer>,
    register_relay_owner: bool,
) -> Result<(ConnectionParams, Option<crate::docker_relay::RelayLease>), String> {
    resolve_expanded_connection_params_with_hops(params, askpass_server, None, register_relay_owner)
}

type HopAskpassFactory<'a> = &'a (dyn Fn(&SshJumpHop) -> Result<Option<crate::askpass::AskpassServer>, String>
         + Send
         + Sync);

/// One SSH login, as `SshTunnel::new_with_target` takes it. `tcp_host` and
/// `tcp_port` are the local forward to dial through when the host sits
/// behind a jump hop or proxy.
struct SshDial<'a> {
    host: &'a str,
    port: u16,
    user: &'a str,
    password: Option<&'a str>,
    key_file: Option<&'a str>,
    key_passphrase: Option<&'a str>,
    allow_passphrase_prompt: bool,
    target: crate::ssh_tunnel::ForwardTarget,
    askpass: Option<crate::askpass::AskpassServer>,
    tcp_host: Option<&'a str>,
    tcp_port: Option<u16>,
}

/// Opens each SSH session of a cached route. Tests pass a fake to make one
/// login fail.
type DialSsh<'a> = &'a dyn Fn(SshDial<'_>) -> Result<crate::ssh_tunnel::SshTunnel, String>;

fn dial_ssh(dial: SshDial<'_>) -> Result<crate::ssh_tunnel::SshTunnel, String> {
    crate::ssh_tunnel::SshTunnel::new_with_target(
        dial.host,
        dial.port,
        dial.user,
        dial.password,
        dial.key_file,
        dial.key_passphrase,
        dial.allow_passphrase_prompt,
        dial.target,
        dial.askpass,
        dial.tcp_host,
        dial.tcp_port,
    )
}

fn resolve_expanded_connection_params_with_hops(
    params: &ConnectionParams,
    askpass_server: Option<crate::askpass::AskpassServer>,
    hop_askpass: Option<HopAskpassFactory<'_>>,
    register_relay_owner: bool,
) -> Result<(ConnectionParams, Option<crate::docker_relay::RelayLease>), String> {
    let (mut resolved, lease) = resolve_connection_transport_with_hops(
        params,
        askpass_server,
        hop_askpass,
        register_relay_owner,
    )?;
    // Only file/folder drivers store a path in `database`; for network drivers
    // it is a schema name and must be passed through untouched.
    if crate::drivers::registry::is_local_path_driver(&resolved.driver) {
        resolved.database = crate::fs_path::sanitize_database_selection(&resolved.database);
    }
    Ok((resolved, lease))
}

/// SSH, Kubernetes and AWS SSM each rewrite host/port to a local tunnel, so at
/// most one of them can be active for a connection.
pub(crate) fn ensure_single_tunnel(params: &ConnectionParams) -> Result<(), String> {
    let enabled: Vec<&str> = [
        ("SSH", params.ssh_enabled),
        ("Kubernetes", params.k8s_enabled),
        ("AWS SSM", params.ssm_enabled),
    ]
    .into_iter()
    .filter(|(_, on)| on.unwrap_or(false))
    .map(|(name, _)| name)
    .collect();

    if enabled.len() > 1 {
        return Err(format!(
            "{} tunnels cannot both be enabled for the same connection",
            enabled.join(" and ")
        ));
    }
    Ok(())
}

#[cfg_attr(not(test), allow(dead_code))]
fn resolve_connection_transport(
    params: &ConnectionParams,
    askpass_server: Option<crate::askpass::AskpassServer>,
) -> Result<ConnectionParams, String> {
    let (resolved, _lease) =
        resolve_connection_transport_with_hops(params, askpass_server, None, true)?;
    Ok(resolved)
}

/// Resolve the tunnel / proxy transport for a connection (K8s, SSM, SSH or a
/// database-scope proxy) and return params pointing at the local endpoint.
fn resolve_connection_transport_with_hops(
    params: &ConnectionParams,
    askpass_server: Option<crate::askpass::AskpassServer>,
    hop_askpass: Option<HopAskpassFactory<'_>>,
    register_relay_owner: bool,
) -> Result<(ConnectionParams, Option<crate::docker_relay::RelayLease>), String> {
    ensure_single_tunnel(params)?;
    let params = without_socks5_proxy(params);
    let params = params.as_ref();

    // K8s results are already on localhost; do not re-proxy.
    if params.k8s_enabled.unwrap_or(false) {
        let resolved = match k8s_ssh_mode(params)? {
            None => resolve_k8s_params(params)?,
            // The SSH tunnel's target is the port-forward on the SSH host.
            Some(K8sSshMode::Remote) => {
                let mut resolved =
                    resolve_ssh_params_with_hops(params, askpass_server, hop_askpass)?;
                resolved.k8s_enabled = Some(false);
                resolved
            }
            // The SSH tunnel is a SOCKS5 proxy for the local kubectl.
            Some(K8sSshMode::Proxy) => {
                let via = resolve_ssh_params_with_hops(params, askpass_server, hop_askpass)?;
                let options = k8s_command_options(params).with_proxy(socks5_url(&via)?);
                resolve_k8s_params_with(params, options)?
            }
        };
        return Ok((resolved, None));
    }
    if params.ssm_enabled.unwrap_or(false) {
        return Ok((resolve_ssm_params(params)?, None));
    }
    if params.ssh_enabled.unwrap_or(false) {
        return Ok((
            resolve_ssh_params_with_hops(params, askpass_server, hop_askpass)?,
            None,
        ));
    }
    if let Some(target) = docker_target(params) {
        let (resolved, lease) = resolve_local_docker_params(params, &target, register_relay_owner)?;
        return Ok((resolved, Some(lease)));
    }

    // A local Unix socket is a file on this machine: there is no host:port to
    // proxy, so the database-scope proxy does not apply.
    if params.local_unix_socket_path().is_some() {
        return Ok((params.clone(), None));
    }

    // Direct DB connection — apply database-scope proxy when configured.
    let mut resolved = params.clone();
    if let Some(proxy) = crate::proxy::resolve_for_connection(
        crate::proxy::SCOPE_DATABASE,
        params.connection_id.as_deref(),
        params.proxy.as_ref(),
    ) {
        let host = resolved.host.as_deref().unwrap_or("localhost").to_string();
        let port = resolved.port.unwrap_or(DEFAULT_REMOTE_PORT);
        if !is_loopback_host(&host) {
            let fwd_port = crate::proxy::ensure_forward(&proxy, &host, port)?;
            log::info!(
                "Database {}:{} reached via proxy forward on 127.0.0.1:{}",
                host,
                port,
                fwd_port
            );
            resolved.host = Some("127.0.0.1".to_string());
            resolved.port = Some(fwd_port);
        }
    }
    Ok((resolved, None))
}

fn is_loopback_host(host: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    h == "localhost" || h == "127.0.0.1" || h == "::1" || h == "[::1]"
}

/// The SSH forward target for a connection: a Docker container on the SSH
/// host when one is configured, a dynamic SOCKS5 proxy for drivers with the
/// `socks5_proxy` capability, a remote Unix socket path when one is
/// configured, or the database host:port otherwise.
/// The Docker container the connection targets, if any. The port is the
/// one inside the container.
fn docker_target(params: &ConnectionParams) -> Option<crate::ssh_docker::DockerTarget> {
    crate::ssh_docker::DockerTarget::is_configured(
        &params.docker_container,
        &params.docker_compose_service,
    )
    .then(|| crate::ssh_docker::DockerTarget {
        container: params.docker_container.clone(),
        compose_project: params.docker_compose_project.clone(),
        compose_service: params.docker_compose_service.clone(),
        network: params.docker_network.clone(),
        port: params.port.unwrap_or(DEFAULT_REMOTE_PORT),
    })
}

/// A container on this machine, reached through a local Docker relay.
fn resolve_local_docker_params(
    params: &ConnectionParams,
    target: &crate::ssh_docker::DockerTarget,
    register_relay_owner: bool,
) -> Result<(ConnectionParams, crate::docker_relay::RelayLease), String> {
    let mode = crate::docker_relay::RelayMode::parse(params.docker_relay.as_deref())?;
    let owner = register_relay_owner
        .then_some(params.connection_id.as_deref())
        .flatten();
    let (local_port, lease) = crate::docker_relay::ensure_relay(target, mode, owner)?;
    let mut resolved = params.clone();
    resolved.host = Some("127.0.0.1".to_string());
    resolved.port = Some(local_port);
    resolved.unix_socket_path = None;
    Ok((resolved, lease))
}

/// How a Kubernetes connection uses the connection's SSH login.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum K8sSshMode {
    /// kubectl and its kubeconfig are on the SSH host.
    Remote,
    /// kubectl runs here and reaches the cluster API through a SOCKS5 tunnel.
    Proxy,
}

/// The SSH mode of an enabled Kubernetes tunnel, if it goes through SSH.
fn k8s_ssh_mode(params: &ConnectionParams) -> Result<Option<K8sSshMode>, String> {
    if !params.k8s_enabled.unwrap_or(false) {
        return Ok(None);
    }
    match params.k8s_ssh_mode.as_deref().map(str::trim) {
        None | Some("") => Ok(None),
        Some("remote") => Ok(Some(K8sSshMode::Remote)),
        Some("proxy") => Ok(Some(K8sSshMode::Proxy)),
        Some(other) => Err(format!("Unknown Kubernetes SSH mode '{other}'")),
    }
}

/// Whether the connection logs in over SSH: its own SSH tunnel, or a
/// Kubernetes tunnel that goes through the SSH host.
pub(crate) fn uses_ssh_login(params: &ConnectionParams) -> bool {
    params.ssh_enabled.unwrap_or(false) || matches!(k8s_ssh_mode(params), Ok(Some(_)))
}

fn k8s_command_options(params: &ConnectionParams) -> crate::k8s_tunnel::K8sCommandOptions {
    crate::k8s_tunnel::K8sCommandOptions::new(
        params.k8s_kubectl_path.clone(),
        params.k8s_kubeconfig_path.clone(),
    )
}

/// The `socks5://` URL of the SOCKS5 tunnel `via` points at.
fn socks5_url(via: &ConnectionParams) -> Result<String, String> {
    let port = via
        .socks5_proxy_port
        .ok_or("The SSH tunnel did not open a SOCKS5 proxy")?;
    let credentials = via
        .socks5_proxy_username
        .as_deref()
        .zip(via.socks5_proxy_password.as_deref());
    Ok(socks5_proxy_url(port, credentials))
}

fn socks5_proxy_url(port: u16, credentials: Option<(&str, &str)>) -> String {
    match credentials {
        Some((user, password)) => format!("socks5://{user}:{password}@127.0.0.1:{port}"),
        None => format!("socks5://127.0.0.1:{port}"),
    }
}

pub(crate) fn ssh_forward_target(params: &ConnectionParams) -> crate::ssh_tunnel::ForwardTarget {
    match k8s_ssh_mode(params) {
        Ok(Some(K8sSshMode::Remote)) => {
            return crate::ssh_tunnel::ForwardTarget::Watched(
                crate::ssh_docker::WatchTarget::Kubernetes(crate::ssh_k8s::K8sRemoteTarget {
                    context: params.k8s_context.clone().unwrap_or_default(),
                    namespace: params.k8s_namespace.clone().unwrap_or_default(),
                    resource_type: params.k8s_resource_type.clone().unwrap_or_default(),
                    resource_name: params.k8s_resource_name.clone().unwrap_or_default(),
                    port: params.k8s_port.unwrap_or(0),
                    kubectl_path: params.k8s_kubectl_path.clone(),
                    kubeconfig_path: params.k8s_kubeconfig_path.clone(),
                }),
            );
        }
        Ok(Some(K8sSshMode::Proxy)) => return crate::ssh_tunnel::ForwardTarget::Socks5,
        _ => {}
    }
    if let Some(target) = docker_target(params) {
        return crate::ssh_tunnel::ForwardTarget::Watched(crate::ssh_docker::WatchTarget::Docker(
            target,
        ));
    }
    if crate::drivers::registry::is_socks5_proxy_driver(&params.driver) {
        return crate::ssh_tunnel::ForwardTarget::Socks5;
    }
    match params.unix_socket_path() {
        Some(path) => crate::ssh_tunnel::ForwardTarget::UnixSocket {
            path: path.to_string(),
        },
        None => crate::ssh_tunnel::ForwardTarget::Fixed {
            host: params.host.as_deref().unwrap_or("localhost").to_string(),
            port: params.port.unwrap_or(DEFAULT_REMOTE_PORT),
        },
    }
}

#[cfg_attr(not(test), allow(dead_code))]
fn resolve_ssh_params(
    params: &ConnectionParams,
    askpass_server: Option<crate::askpass::AskpassServer>,
) -> Result<ConnectionParams, String> {
    resolve_ssh_params_with_hops(params, askpass_server, None)
}

fn resolve_ssh_params_with_hops(
    params: &ConnectionParams,
    askpass_server: Option<crate::askpass::AskpassServer>,
    hop_askpass: Option<HopAskpassFactory<'_>>,
) -> Result<ConnectionParams, String> {
    let (target, proxy, key) = ssh_tunnel_route(params)?;
    let tunnel = open_shared_tunnel_with_leases(&key, || {
        open_ssh_tunnel_leased(
            params,
            &target,
            proxy,
            askpass_server,
            hop_askpass,
            &dial_ssh,
        )
    })?;
    Ok(point_at_tunnel(params, &tunnel, &target))
}

/// Active in-flight hop leases keyed by `(hop_key, generation)`.
/// Always lock `crate::ssh_tunnel::get_tunnels()` before locking this map.
fn in_flight_hop_leases() -> &'static Mutex<HashMap<(String, u64), usize>> {
    static LEASES: OnceLock<Mutex<HashMap<(String, u64), usize>>> = OnceLock::new();
    LEASES.get_or_init(Default::default)
}

/// RAII guard holding in-flight leases on parent jump hops while a child hop or
/// leaf tunnel is still dialing. Releases leases on failure or transfers them
/// atomically when the child tunnel is inserted into the cache.
struct HopLeaseGuard {
    leased: Vec<(String, u64)>,
}

impl HopLeaseGuard {
    fn new() -> Self {
        Self { leased: Vec::new() }
    }

    fn acquire_under_lock(&mut self, key: String, generation: u64) {
        let mut leases = in_flight_hop_leases()
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        *leases.entry((key.clone(), generation)).or_insert(0) += 1;
        self.leased.push((key, generation));
    }

    fn release_under_lock(&mut self) {
        if self.leased.is_empty() {
            return;
        }
        let mut leases = in_flight_hop_leases()
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        for entry in self.leased.drain(..) {
            if let Some(count) = leases.get_mut(&entry) {
                if *count <= 1 {
                    leases.remove(&entry);
                } else {
                    *count -= 1;
                }
            }
        }
    }
}

impl Drop for HopLeaseGuard {
    fn drop(&mut self) {
        if !self.leased.is_empty() {
            let _tunnels = crate::ssh_tunnel::get_tunnels()
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            self.release_under_lock();
        }
    }
}

fn open_shared_tunnel_with_leases(
    key: &str,
    open: impl FnOnce() -> Result<(crate::ssh_tunnel::SshTunnel, HopLeaseGuard), String>,
) -> Result<crate::ssh_tunnel::SshTunnel, String> {
    if let Some(tunnel) = live_tunnel(key) {
        log::debug!("Reusing existing SSH tunnel on port {}", tunnel.local_port);
        return Ok(tunnel);
    }
    let lock = tunnel_open_lock(key);
    let _opening = lock.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(tunnel) = live_tunnel(key) {
        log::debug!(
            "Reusing SSH tunnel on port {} opened by another caller",
            tunnel.local_port
        );
        return Ok(tunnel);
    }
    let (tunnel, leases) = open()?;
    Ok(cache_tunnel_releasing_leases(
        key.to_string(),
        tunnel,
        leases,
    ))
}

fn open_shared_hop_leased(
    key: &str,
    open: impl FnOnce() -> Result<crate::ssh_tunnel::SshTunnel, String>,
    leases: &mut HopLeaseGuard,
) -> Result<crate::ssh_tunnel::SshTunnel, String> {
    if let Some(tunnel) = live_tunnel_leased(key, leases) {
        log::debug!("Reusing existing SSH tunnel on port {}", tunnel.local_port);
        return Ok(tunnel);
    }
    let lock = tunnel_open_lock(key);
    let _opening = lock.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(tunnel) = live_tunnel_leased(key, leases) {
        log::debug!(
            "Reusing SSH tunnel on port {} opened by another caller",
            tunnel.local_port
        );
        return Ok(tunnel);
    }
    let tunnel = open()?;
    Ok(cache_tunnel_leased(key.to_string(), tunnel, leases))
}

/// The live cached tunnel for `key`, or one opened with `open` and cached.
/// Callers for the same key take turns, and each re-checks the cache once it
/// has the key's lock, so concurrent callers share one SSH login. Callers for
/// other keys do not wait.
pub(crate) fn open_shared_tunnel(
    key: &str,
    open: impl FnOnce() -> Result<crate::ssh_tunnel::SshTunnel, String>,
) -> Result<crate::ssh_tunnel::SshTunnel, String> {
    if let Some(tunnel) = live_tunnel(key) {
        log::debug!("Reusing existing SSH tunnel on port {}", tunnel.local_port);
        return Ok(tunnel);
    }
    let lock = tunnel_open_lock(key);
    let _opening = lock.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(tunnel) = live_tunnel(key) {
        log::debug!(
            "Reusing SSH tunnel on port {} opened by another caller",
            tunnel.local_port
        );
        return Ok(tunnel);
    }
    Ok(cache_tunnel(key.to_string(), open()?))
}

/// The lock held while the tunnel for `key` is being opened. Entries are
/// kept: there is one per tunnel key, and those come from saved connections.
fn tunnel_open_lock(key: &str) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
    LOCKS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .entry(key.to_string())
        .or_default()
        .clone()
}

fn append_proxy_suffix(base_key: String, proxy: Option<&crate::proxy::ProxyEndpoint>) -> String {
    match proxy {
        Some(p) => {
            let proto = match p.protocol {
                crate::proxy::ProxyProtocol::Http => "http",
                crate::proxy::ProxyProtocol::Socks5 => "socks5",
            };
            let user = p.username.as_deref().unwrap_or("");
            format!("{base_key}|px:{proto}:{}:{}:{user}", p.host.trim(), p.port)
        }
        None => base_key,
    }
}

fn jump_chain_hop_keys(
    hops: &[SshJumpHop],
    final_host: &str,
    final_port: u16,
    proxy: Option<&crate::proxy::ProxyEndpoint>,
) -> Vec<String> {
    let mut keys = Vec::with_capacity(hops.len());
    let mut prefix = String::new();
    for (idx, hop) in hops.iter().enumerate() {
        let (next_host, next_port) = hops
            .get(idx + 1)
            .map(|next| (next.host.as_str(), next.port))
            .unwrap_or((final_host, final_port));
        let hop_target = crate::ssh_tunnel::ForwardTarget::Fixed {
            host: next_host.to_string(),
            port: next_port,
        };
        let base = format!(
            "{}|id:{}",
            crate::ssh_tunnel::build_tunnel_key(&hop.user, &hop.host, hop.port, &hop_target),
            hop.id
        );
        let hop_key = if idx == 0 {
            append_proxy_suffix(base, proxy)
        } else {
            format!("{prefix}|via:{base}")
        };
        prefix = hop_key.clone();
        keys.push(hop_key);
    }
    keys
}

fn jump_chain_key_prefix(
    hops: &[SshJumpHop],
    final_host: &str,
    final_port: u16,
    proxy: Option<&crate::proxy::ProxyEndpoint>,
) -> String {
    jump_chain_hop_keys(hops, final_host, final_port, proxy)
        .pop()
        .unwrap_or_default()
}

fn open_ephemeral_ssh_jump_chain(
    hops: &[SshJumpHop],
    final_host: &str,
    final_port: u16,
    hop_askpass: Option<HopAskpassFactory<'_>>,
) -> Result<((String, u16), Vec<crate::ssh_tunnel::SshTunnel>), String> {
    let mut upstream: Option<(String, u16)> = None;
    let mut opened: Vec<crate::ssh_tunnel::SshTunnel> = Vec::with_capacity(hops.len());

    for (idx, hop) in hops.iter().enumerate() {
        let (next_host, next_port) = hops
            .get(idx + 1)
            .map(|next| (next.host.as_str(), next.port))
            .unwrap_or((final_host, final_port));
        let hop_target = crate::ssh_tunnel::ForwardTarget::Fixed {
            host: next_host.to_string(),
            port: next_port,
        };
        let (tcp_host, tcp_port) = upstream
            .as_ref()
            .map(|(h, p)| (Some(h.clone()), Some(*p)))
            .unwrap_or((None, None));

        let askpass = match hop_askpass {
            Some(factory) => match factory(hop) {
                Ok(server) => server,
                Err(error) => {
                    for tunnel in opened.into_iter().rev() {
                        tunnel.stop();
                    }
                    return Err(error);
                }
            },
            None => None,
        };

        log::info!(
            "Creating ephemeral SSH jump-host tunnel for {}@{}:{} -> {}:{}",
            hop.user,
            hop.host,
            hop.port,
            next_host,
            next_port
        );
        match crate::ssh_tunnel::SshTunnel::new_with_target(
            &hop.host,
            hop.port,
            &hop.user,
            hop.password.as_deref(),
            hop.key_file.as_deref(),
            hop.key_passphrase.as_deref(),
            hop.allow_passphrase_prompt.unwrap_or(false),
            hop_target,
            askpass,
            tcp_host.as_deref(),
            tcp_port,
        ) {
            Ok(tunnel) => {
                upstream = Some(("127.0.0.1".to_string(), tunnel.local_port));
                opened.push(tunnel);
            }
            Err(error) => {
                for tunnel in opened.into_iter().rev() {
                    tunnel.stop();
                }
                return Err(error);
            }
        }
    }

    let endpoint = upstream.ok_or_else(|| "Empty SSH jump-host chain".to_string())?;
    Ok((endpoint, opened))
}

/// The cached jump hops a route goes through, outermost first, and the local
/// endpoint of the last one. `new_hops` are the hops this call opened rather
/// than reused, which a failed route must release.
struct OpenedJumpChain {
    endpoint: (String, u16),
    hops: Vec<(String, u64)>,
    leases: HopLeaseGuard,
}

fn open_ssh_jump_chain(
    hops: &[SshJumpHop],
    final_host: &str,
    final_port: u16,
    proxy: Option<&crate::proxy::ProxyEndpoint>,
    hop_askpass: Option<HopAskpassFactory<'_>>,
    dial: DialSsh<'_>,
) -> Result<OpenedJumpChain, String> {
    let hop_keys = jump_chain_hop_keys(hops, final_host, final_port, proxy);
    let mut upstream: Option<(String, u16)> = None;
    let mut opened_hops: Vec<(String, u64)> = Vec::with_capacity(hops.len());
    let mut leases = HopLeaseGuard::new();

    for (idx, (hop, hop_key)) in hops.iter().zip(hop_keys).enumerate() {
        let (next_host, next_port) = hops
            .get(idx + 1)
            .map(|next| (next.host.as_str(), next.port))
            .unwrap_or((final_host, final_port));
        let hop_target = crate::ssh_tunnel::ForwardTarget::Fixed {
            host: next_host.to_string(),
            port: next_port,
        };
        let hop_parents = opened_hops.clone();

        let opened = open_shared_hop_leased(
            &hop_key,
            || {
                let (tcp_host, tcp_port) = if idx == 0 {
                    if let Some(proxy) = proxy {
                        let fwd_port = crate::proxy::ensure_forward(proxy, &hop.host, hop.port)?;
                        log::info!(
                            "SSH jump host {}:{} reached via proxy forward on 127.0.0.1:{}",
                            hop.host,
                            hop.port,
                            fwd_port
                        );
                        (Some("127.0.0.1".to_string()), Some(fwd_port))
                    } else {
                        (None, None)
                    }
                } else {
                    upstream
                        .as_ref()
                        .map(|(h, p)| (Some(h.clone()), Some(*p)))
                        .unwrap_or((None, None))
                };

                let askpass = match hop_askpass {
                    Some(factory) => factory(hop)?,
                    None => None,
                };

                log::info!(
                    "Creating SSH jump-host tunnel for {}@{}:{} -> {}:{}",
                    hop.user,
                    hop.host,
                    hop.port,
                    next_host,
                    next_port
                );
                let mut hop_tunnel = dial(SshDial {
                    host: &hop.host,
                    port: hop.port,
                    user: &hop.user,
                    password: hop.password.as_deref(),
                    key_file: hop.key_file.as_deref(),
                    key_passphrase: hop.key_passphrase.as_deref(),
                    allow_passphrase_prompt: hop.allow_passphrase_prompt.unwrap_or(false),
                    target: hop_target.clone(),
                    askpass,
                    tcp_host: tcp_host.as_deref(),
                    tcp_port,
                })?;
                hop_tunnel.parent_hops = hop_parents;
                Ok(hop_tunnel)
            },
            &mut leases,
        );
        let tunnel = match opened {
            Ok(tunnel) => tunnel,
            Err(error) => {
                let mut tunnels = crate::ssh_tunnel::get_tunnels()
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner);
                leases.release_under_lock();
                release_unshared_hops(&mut tunnels, &opened_hops);
                return Err(error);
            }
        };

        opened_hops.push((hop_key, tunnel.generation));
        upstream = Some(("127.0.0.1".to_string(), tunnel.local_port));
    }

    let endpoint = upstream.ok_or_else(|| "Empty SSH jump-host chain".to_string())?;
    Ok(OpenedJumpChain {
        endpoint,
        hops: opened_hops,
        leases,
    })
}

#[cfg(test)]
fn open_ssh_tunnel(
    params: &ConnectionParams,
    target: &crate::ssh_tunnel::ForwardTarget,
    proxy: Option<crate::proxy::ProxyEndpoint>,
    askpass_server: Option<crate::askpass::AskpassServer>,
    hop_askpass: Option<HopAskpassFactory<'_>>,
    dial: DialSsh<'_>,
) -> Result<crate::ssh_tunnel::SshTunnel, String> {
    open_ssh_tunnel_leased(params, target, proxy, askpass_server, hop_askpass, dial)
        .map(|(tunnel, _leases)| tunnel)
}

fn open_ssh_tunnel_leased(
    params: &ConnectionParams,
    target: &crate::ssh_tunnel::ForwardTarget,
    proxy: Option<crate::proxy::ProxyEndpoint>,
    askpass_server: Option<crate::askpass::AskpassServer>,
    hop_askpass: Option<HopAskpassFactory<'_>>,
    dial: DialSsh<'_>,
) -> Result<(crate::ssh_tunnel::SshTunnel, HopLeaseGuard), String> {
    let ssh_host = params.ssh_host.as_deref().ok_or("Missing SSH Host")?;
    let ssh_port = params.ssh_port.unwrap_or(22);
    let ssh_user = params.ssh_user.as_deref().ok_or("Missing SSH User")?;
    let ((tcp_host, tcp_port), parent_hops, mut leases) = if !params.ssh_jump_chain.is_empty() {
        let chain = open_ssh_jump_chain(
            &params.ssh_jump_chain,
            ssh_host,
            ssh_port,
            proxy.as_ref(),
            hop_askpass,
            dial,
        )?;
        let (host, port) = chain.endpoint;
        ((Some(host), Some(port)), chain.hops, chain.leases)
    } else if let Some(proxy) = proxy {
        let fwd_port = crate::proxy::ensure_forward(&proxy, ssh_host, ssh_port)?;
        log::info!(
            "SSH bastion {}:{} reached via proxy forward on 127.0.0.1:{}",
            ssh_host,
            ssh_port,
            fwd_port
        );
        (
            (Some("127.0.0.1".to_string()), Some(fwd_port)),
            Vec::new(),
            HopLeaseGuard::new(),
        )
    } else {
        ((None, None), Vec::new(), HopLeaseGuard::new())
    };

    log::info!(
        "Creating new SSH tunnel for {}@{}:{}",
        ssh_user,
        ssh_host,
        ssh_port
    );
    let allow_prompt = params.ssh_allow_passphrase_prompt.unwrap_or(false);
    let mut tunnel = dial(SshDial {
        host: ssh_host,
        port: ssh_port,
        user: ssh_user,
        password: params.ssh_password.as_deref(),
        key_file: params.ssh_key_file.as_deref(),
        key_passphrase: params.ssh_key_passphrase.as_deref(),
        allow_passphrase_prompt: allow_prompt,
        target: target.clone(),
        askpass: askpass_server,
        tcp_host: tcp_host.as_deref(),
        tcp_port,
    })
    .map_err(|e| {
        eprintln!("[Connection Error] SSH Tunnel setup failed: {}", e);
        // Release this route's in-flight hop leases first, then stop any hops
        // that neither a cached tunnel nor another in-flight dial still needs.
        let mut tunnels = crate::ssh_tunnel::get_tunnels()
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        leases.release_under_lock();
        release_unshared_hops(&mut tunnels, &parent_hops);
        e
    })?;
    tunnel.parent_hops = parent_hops;
    log::info!(
        "SSH tunnel created successfully on port {}",
        tunnel.local_port
    );
    Ok((tunnel, leases))
}

/// How `params` reach their SSH tunnel: the forward target, the SSH-scope
/// proxy in front of the bastion, and the `TUNNELS` key.
fn ssh_tunnel_route(
    params: &ConnectionParams,
) -> Result<
    (
        crate::ssh_tunnel::ForwardTarget,
        Option<crate::proxy::ProxyEndpoint>,
        String,
    ),
    String,
> {
    let ssh_host = params.ssh_host.as_deref().ok_or("Missing SSH Host")?;
    let ssh_port = params.ssh_port.unwrap_or(22);
    let ssh_user = params.ssh_user.as_deref().ok_or("Missing SSH User")?;
    let target = ssh_forward_target(params);
    let base_key = crate::ssh_tunnel::build_tunnel_key(ssh_user, ssh_host, ssh_port, &target);

    let proxy = crate::proxy::resolve_for_connection(
        crate::proxy::SCOPE_SSH_TUNNEL,
        params.connection_id.as_deref(),
        params.proxy.as_ref(),
    );
    let key = if params.ssh_jump_chain.is_empty() {
        append_proxy_suffix(base_key, proxy.as_ref())
    } else {
        let prefix =
            jump_chain_key_prefix(&params.ssh_jump_chain, ssh_host, ssh_port, proxy.as_ref());
        format!("{prefix}|via:{base_key}")
    };
    Ok((target, proxy, key))
}

/// The SSH tunnel instance a connection goes through, including any cached
/// parent jump-host hops so stale-tunnel recovery discards the whole chain.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TunnelLease {
    pub key: String,
    pub generation: u64,
    pub parent_hops: Vec<(String, u64)>,
}

/// The cached SSH tunnel that expanded `params` would use right now, if any.
pub(crate) fn ssh_tunnel_lease(params: &ConnectionParams) -> Option<TunnelLease> {
    if !uses_ssh_login(params) || ensure_single_tunnel(params).is_err() {
        return None;
    }
    let (_, _, key) = ssh_tunnel_route(params).ok()?;
    let tunnels = crate::ssh_tunnel::get_tunnels().lock().unwrap();
    let tunnel = tunnels.get(&key)?;
    Some(TunnelLease {
        key,
        generation: tunnel.generation,
        parent_hops: tunnel.parent_hops.clone(),
    })
}

/// Stops and uncaches the tunnel `lease` names and any leased parent jump hops
/// that are no longer referenced by another live cached tunnel. Returns false,
/// touching nothing, when the leaf tunnel was already replaced or removed.
pub(crate) fn discard_ssh_tunnel(lease: &TunnelLease) -> bool {
    let mut tunnels = crate::ssh_tunnel::get_tunnels().lock().unwrap();
    if tunnels.get(&lease.key).map(|t| t.generation) != Some(lease.generation) {
        return false;
    }
    if let Some(tunnel) = tunnels.remove(&lease.key) {
        tunnel.stop();
    }
    release_unshared_hops(&mut tunnels, &lease.parent_hops);
    true
}

/// Stops and uncaches `hops`, innermost first. A hop stays when another live
/// cached tunnel still dials through it, when another route holds an in-flight
/// lease on it while dialing a child, or when its key now holds a newer
/// generation.
fn release_unshared_hops(
    tunnels: &mut HashMap<String, crate::ssh_tunnel::SshTunnel>,
    hops: &[(String, u64)],
) {
    let leases = in_flight_hop_leases()
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    for (hop_key, hop_generation) in hops.iter().rev() {
        let has_in_flight_lease = leases
            .get(&(hop_key.clone(), *hop_generation))
            .copied()
            .unwrap_or(0)
            > 0;
        if has_in_flight_lease {
            continue;
        }
        let still_shared = tunnels.values().any(|other| {
            other.is_alive()
                && other
                    .parent_hops
                    .iter()
                    .any(|(k, g)| k == hop_key && g == hop_generation)
        });
        if still_shared {
            continue;
        }
        if tunnels.get(hop_key).map(|t| t.generation) == Some(*hop_generation) {
            if let Some(tunnel) = tunnels.remove(hop_key) {
                tunnel.stop();
            }
        }
    }
}

fn live_tunnel_leased(
    key: &str,
    leases: &mut HopLeaseGuard,
) -> Option<crate::ssh_tunnel::SshTunnel> {
    let mut tunnels = crate::ssh_tunnel::get_tunnels()
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    let tunnel = tunnels.get(key)?;
    if tunnel.is_alive() {
        leases.acquire_under_lock(key.to_string(), tunnel.generation);
        return Some(tunnel.clone());
    }
    log::info!(
        "Discarding dead SSH tunnel on port {}; the session ended",
        tunnel.local_port
    );
    tunnel.stop();
    tunnels.remove(key);
    None
}

fn cache_tunnel_leased(
    key: String,
    tunnel: crate::ssh_tunnel::SshTunnel,
    leases: &mut HopLeaseGuard,
) -> crate::ssh_tunnel::SshTunnel {
    let mut tunnels = crate::ssh_tunnel::get_tunnels()
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    if let Some(existing) = tunnels.get(&key).filter(|t| t.is_alive()) {
        tunnel.stop();
        leases.acquire_under_lock(key, existing.generation);
        return existing.clone();
    }
    let generation = tunnel.generation;
    if let Some(dead) = tunnels.insert(key.clone(), tunnel.clone()) {
        dead.stop();
    }
    leases.acquire_under_lock(key, generation);
    tunnel
}

fn cache_tunnel_releasing_leases(
    key: String,
    tunnel: crate::ssh_tunnel::SshTunnel,
    mut leases: HopLeaseGuard,
) -> crate::ssh_tunnel::SshTunnel {
    let mut tunnels = crate::ssh_tunnel::get_tunnels()
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    let cached = if let Some(existing) = tunnels.get(&key).filter(|t| t.is_alive()) {
        tunnel.stop();
        existing.clone()
    } else {
        if let Some(dead) = tunnels.insert(key, tunnel.clone()) {
            dead.stop();
        }
        tunnel
    };
    leases.release_under_lock();
    cached
}

/// The cached SSH tunnel for `key`, if its session is still up. A dead one
/// (bastion restarted, network dropped, `ssh` exited) is dropped from the
/// cache so the caller opens a new one instead of handing out a port that
/// no longer forwards.
pub(crate) fn live_tunnel(key: &str) -> Option<crate::ssh_tunnel::SshTunnel> {
    let mut tunnels = crate::ssh_tunnel::get_tunnels().lock().unwrap();
    let tunnel = tunnels.get(key)?;
    if tunnel.is_alive() {
        return Some(tunnel.clone());
    }
    log::info!(
        "Discarding dead SSH tunnel on port {}; the session ended",
        tunnel.local_port
    );
    tunnel.stop();
    tunnels.remove(key);
    None
}

/// Caches `tunnel` under `key` and returns the tunnel to use. When another
/// connection cached a live tunnel for the same key while this one was
/// being opened, that one wins and `tunnel` is stopped, so connections
/// through one bastion keep sharing a single tunnel.
pub(crate) fn cache_tunnel(
    key: String,
    tunnel: crate::ssh_tunnel::SshTunnel,
) -> crate::ssh_tunnel::SshTunnel {
    let mut tunnels = crate::ssh_tunnel::get_tunnels().lock().unwrap();
    if let Some(existing) = tunnels.get(&key).filter(|t| t.is_alive()) {
        tunnel.stop();
        return existing.clone();
    }
    if let Some(dead) = tunnels.insert(key, tunnel.clone()) {
        dead.stop();
    }
    tunnel
}

/// Params that reach the database through `tunnel`: a SOCKS5 proxy (with
/// the listener's credentials, when it has any) for drivers with the
/// `socks5_proxy` capability, or a rewritten `host`/`port` otherwise.
/// A Unix socket target also clears any local socket path and disables
/// database TLS: the server side of a Unix socket cannot negotiate it,
/// and the SSH tunnel already encrypts the whole path.
pub(crate) fn point_at_tunnel(
    params: &ConnectionParams,
    tunnel: &crate::ssh_tunnel::SshTunnel,
    target: &crate::ssh_tunnel::ForwardTarget,
) -> ConnectionParams {
    let mut resolved = params.clone();
    match target {
        crate::ssh_tunnel::ForwardTarget::Socks5 => {
            let credentials = tunnel.socks5_credentials.as_ref();
            resolved.socks5_proxy_host = Some("127.0.0.1".to_string());
            resolved.socks5_proxy_port = Some(tunnel.local_port);
            resolved.socks5_proxy_username = credentials.map(|c| c.username.clone());
            resolved.socks5_proxy_password = credentials.map(|c| c.password.clone());
        }
        crate::ssh_tunnel::ForwardTarget::Fixed { .. }
        | crate::ssh_tunnel::ForwardTarget::Watched(_) => {
            resolved.host = Some("127.0.0.1".to_string());
            resolved.port = Some(tunnel.local_port);
            // The tunnel owns the route: a leftover local socket path would make the
            // drivers bypass the tunnel's local port and dial the socket instead.
            resolved.unix_socket_path = None;
        }
        crate::ssh_tunnel::ForwardTarget::UnixSocket { .. } => {
            resolved.host = Some("127.0.0.1".to_string());
            resolved.port = Some(tunnel.local_port);
            resolved.unix_socket_path = None;
            resolved.ssl_mode = Some("disable".to_string());
        }
    }
    resolved
}

/// `params` without the `socks5_proxy_*` fields. Only SSH tunnel resolution
/// may set them; a value that came in with the request is discarded.
fn without_socks5_proxy(params: &ConnectionParams) -> std::borrow::Cow<'_, ConnectionParams> {
    if params.socks5_proxy_host.is_none()
        && params.socks5_proxy_port.is_none()
        && params.socks5_proxy_username.is_none()
        && params.socks5_proxy_password.is_none()
    {
        return std::borrow::Cow::Borrowed(params);
    }
    let mut cleared = params.clone();
    cleared.socks5_proxy_host = None;
    cleared.socks5_proxy_port = None;
    cleared.socks5_proxy_username = None;
    cleared.socks5_proxy_password = None;
    std::borrow::Cow::Owned(cleared)
}

/// Resolve AWS SSM tunnel params synchronously. Like SSH, the session forwards
/// to the connection's own host/port; unlike SSH there is no saved-connection
/// indirection, so every field is inline.
pub(crate) fn resolve_ssm_params(params: &ConnectionParams) -> Result<ConnectionParams, String> {
    let target = params
        .ssm_target
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .ok_or("Missing AWS SSM target")?;
    let profile = params.ssm_profile.as_deref();
    let region = params.ssm_region.as_deref();
    let remote_host = params.host.as_deref().unwrap_or("localhost");
    let remote_port = params.port.unwrap_or(DEFAULT_REMOTE_PORT);

    let map_key =
        crate::ssm_tunnel::build_tunnel_key(target, profile, region, remote_host, remote_port);

    {
        let mut tunnels = crate::ssm_tunnel::get_tunnels().lock().unwrap();
        if let Some(tunnel) = tunnels.get(&map_key) {
            if tunnel.is_alive() {
                log::debug!("Reusing existing SSM tunnel on port {}", tunnel.local_port);
                let mut new_params = params.clone();
                new_params.ssm_enabled = Some(false);
                new_params.host = Some("127.0.0.1".to_string());
                new_params.port = Some(tunnel.local_port);
                new_params.unix_socket_path = None;
                return Ok(new_params);
            }
            log::info!(
                "Discarding dead SSM tunnel on port {}; the session ended",
                tunnel.local_port
            );
            if let Some(dead) = tunnels.remove(&map_key) {
                dead.forget_if_ended();
            }
        }
    }

    log::info!(
        "Creating new SSM tunnel to {}:{} via {}",
        remote_host,
        remote_port,
        target
    );

    let tunnel =
        crate::ssm_tunnel::SsmTunnel::new(target, profile, region, remote_host, remote_port)
            .map_err(|e| {
                eprintln!("[Connection Error] SSM Tunnel setup failed: {}", e);
                e
            })?;

    let local_port = tunnel.local_port;
    log::info!("SSM tunnel created successfully on port {}", local_port);

    let displaced = crate::ssm_tunnel::get_tunnels()
        .lock()
        .unwrap()
        .insert(map_key, tunnel);
    if let Some(displaced) = displaced {
        displaced.forget_if_ended();
    }

    let mut new_params = params.clone();
    new_params.ssm_enabled = Some(false);
    new_params.host = Some("127.0.0.1".to_string());
    new_params.port = Some(local_port);
    new_params.unix_socket_path = None;
    Ok(new_params)
}

fn scoped_hop_askpass(
    events: &std::sync::Arc<dyn crate::runtime::events::RuntimeEvents>,
    hop: &SshJumpHop,
    session_id: Option<Uuid>,
) -> Result<Option<crate::askpass::AskpassServer>, String> {
    let allow_ui = hop.allow_passphrase_prompt.unwrap_or(false);
    if !allow_ui && hop.password.is_none() && hop.key_passphrase.is_none() {
        return Ok(None);
    }
    crate::askpass::start_scoped_server_with(
        events.clone(),
        session_id,
        if session_id.is_some() {
            WEB_ASKPASS_TIMEOUT
        } else {
            DESKTOP_ASKPASS_TIMEOUT
        },
        crate::askpass::AskpassOptions {
            password: hop.password.clone(),
            key_passphrase: hop.key_passphrase.clone(),
            key_path: hop.key_file.clone(),
            allow_ui,
        },
    )
    .map(Some)
}

fn scoped_askpass(
    runtime: &RuntimeContext,
    params: &ConnectionParams,
    session_id: Option<Uuid>,
) -> Result<Option<crate::askpass::AskpassServer>, String> {
    if !params.ssh_allow_passphrase_prompt.unwrap_or(false)
        && params.ssh_password.is_none()
        && params.ssh_key_passphrase.is_none()
    {
        return Ok(None);
    }
    crate::askpass::start_scoped_server_with(
        runtime.events.clone(),
        session_id,
        if session_id.is_some() {
            WEB_ASKPASS_TIMEOUT
        } else {
            DESKTOP_ASKPASS_TIMEOUT
        },
        crate::askpass::AskpassOptions {
            password: params.ssh_password.clone(),
            key_passphrase: params.ssh_key_passphrase.clone(),
            key_path: params.ssh_key_file.clone(),
            allow_ui: params.ssh_allow_passphrase_prompt.unwrap_or(false),
        },
    )
    .map(Some)
}

pub(crate) fn resolve_k8s_params(params: &ConnectionParams) -> Result<ConnectionParams, String> {
    resolve_k8s_params_with(params, k8s_command_options(params))
}

fn resolve_k8s_params_with(
    params: &ConnectionParams,
    options: crate::k8s_tunnel::K8sCommandOptions,
) -> Result<ConnectionParams, String> {
    let context = params.k8s_context.as_deref().ok_or("Missing K8s context")?;
    let namespace = params
        .k8s_namespace
        .as_deref()
        .ok_or("Missing K8s namespace")?;
    let resource_type = params
        .k8s_resource_type
        .as_deref()
        .ok_or("Missing K8s resource type")?;
    let resource_name = params
        .k8s_resource_name
        .as_deref()
        .ok_or("Missing K8s resource name")?;
    let port = params.k8s_port.ok_or("Missing K8s port")?;
    let key = crate::k8s_tunnel::build_tunnel_key(
        context,
        namespace,
        resource_type,
        resource_name,
        port,
        &options,
    );
    let preferred_local_port = match crate::k8s_tunnel::reuse_or_discard_dead(&key) {
        Ok(local_port) => {
            let mut resolved = params.clone();
            resolved.k8s_enabled = Some(false);
            resolved.host = Some("127.0.0.1".to_string());
            resolved.port = Some(local_port);
            resolved.unix_socket_path = None;
            return Ok(resolved);
        }
        Err(previous) => previous,
    };
    let tunnel = crate::k8s_tunnel::K8sTunnel::new(
        context,
        namespace,
        resource_type,
        resource_name,
        port,
        &options,
        preferred_local_port,
    )?;
    let local_port = crate::k8s_tunnel::insert_tunnel(key, tunnel);
    let mut resolved = params.clone();
    resolved.k8s_enabled = Some(false);
    resolved.host = Some("127.0.0.1".to_string());
    resolved.port = Some(local_port);
    resolved.unix_socket_path = None;
    Ok(resolved)
}

fn persist_ssh_input(
    runtime: &RuntimeContext,
    id: String,
    name: String,
    ssh: SshConnectionInput,
    previous: Option<&SshConnection>,
) -> Result<SshConnection, String> {
    let keychain = ssh.save_in_keychain.unwrap_or(false);
    if keychain {
        set_secret(runtime, &id, SSH_SECRET_SUFFIX, ssh.password.as_deref())?;
        set_secret(
            runtime,
            &id,
            SSH_PASSPHRASE_SUFFIX,
            ssh.key_passphrase.as_deref(),
        )?;
    } else {
        runtime
            .secrets
            .delete(&secret_account(&id, SSH_SECRET_SUFFIX))?;
        runtime
            .secrets
            .delete(&secret_account(&id, SSH_PASSPHRASE_SUFFIX))?;
    }
    Ok(SshConnection {
        id,
        name,
        host: ssh.host,
        port: ssh.port,
        user: ssh.user,
        auth_type: Some(ssh.auth_type),
        password: (!keychain)
            .then(|| {
                ssh.password
                    .or_else(|| previous.and_then(|value| value.password.clone()))
            })
            .flatten(),
        key_file: ssh.key_file,
        key_passphrase: (!keychain)
            .then(|| {
                ssh.key_passphrase
                    .or_else(|| previous.and_then(|value| value.key_passphrase.clone()))
            })
            .flatten(),
        allow_passphrase_prompt: ssh.allow_passphrase_prompt,
        save_in_keychain: ssh.save_in_keychain,
        jump_host_id: normalize_optional_id(ssh.jump_host_id),
        // A brand-new profile is local; it joins a source only when a managed
        // connection starts tunnelling through it.
        managed_by: None,
    })
}

/// The profile an edit form produces for a managed profile: secrets stay on
/// it only in memory, for the source (`write_ssh_connections_file` strips
/// them), and the keychain is not touched.
fn managed_ssh_from_input(
    id: String,
    name: String,
    ssh: SshConnectionInput,
    previous: &SshConnection,
) -> SshConnection {
    SshConnection {
        id,
        name,
        host: ssh.host,
        port: ssh.port,
        user: ssh.user,
        auth_type: Some(ssh.auth_type),
        password: None,
        key_file: ssh.key_file,
        key_passphrase: None,
        allow_passphrase_prompt: ssh.allow_passphrase_prompt,
        save_in_keychain: ssh.save_in_keychain,
        jump_host_id: normalize_optional_id(ssh.jump_host_id),
        managed_by: previous.managed_by.clone(),
    }
}

fn validate_ssh_input(name: &str, ssh: &SshConnectionInput) -> Result<(), String> {
    if name.trim().is_empty() {
        return Err("Connection name is required".to_string());
    }
    if ssh.host.trim().is_empty() {
        return Err("SSH host is required".to_string());
    }
    if ssh.user.trim().is_empty() {
        return Err("SSH user is required".to_string());
    }
    if ssh.port == 0 {
        return Err("SSH port must be between 1 and 65535".to_string());
    }
    if !matches!(ssh.auth_type.as_str(), "password" | "ssh_key") {
        return Err("Authentication type must be password or ssh_key".to_string());
    }
    Ok(())
}

fn validate_k8s_input(k8s: &K8sConnectionInput) -> Result<(), String> {
    if k8s.name.trim().is_empty()
        || k8s.context.trim().is_empty()
        || k8s.namespace.trim().is_empty()
        || k8s.resource_name.trim().is_empty()
        || !crate::k8s_tunnel::RESOURCE_TYPES.contains(&k8s.resource_type.as_str())
        || k8s.port == 0
    {
        return Err("Invalid Kubernetes connection profile".to_string());
    }
    crate::k8s_tunnel::validate_k8s_path(
        k8s.kubectl_path.as_deref().unwrap_or_default(),
        "kubectl",
    )?;
    crate::k8s_tunnel::validate_k8s_path(
        k8s.kubeconfig_path.as_deref().unwrap_or_default(),
        "kubeconfig",
    )
}

fn k8s_from_input(
    id: String,
    input: K8sConnectionInput,
    managed_by: Option<String>,
) -> K8sConnection {
    K8sConnection {
        managed_by,
        id,
        name: input.name,
        context: input.context,
        namespace: input.namespace,
        resource_type: input.resource_type,
        resource_name: input.resource_name,
        port: input.port,
        kubectl_path: input.kubectl_path,
        kubeconfig_path: input.kubeconfig_path,
    }
}

fn get_ssh_connection(
    runtime: &RuntimeContext,
    id: &str,
    reveal_secrets: bool,
) -> Result<SshConnection, String> {
    get_ssh_connections(runtime, reveal_secrets)?
        .into_iter()
        .find(|connection| connection.id == id)
        .ok_or_else(|| format!("SSH connection with ID {id} not found"))
}

fn normalize_ssh_auth_type(connection: &mut SshConnection) {
    if connection.auth_type.is_none() {
        connection.auth_type = Some(
            if connection
                .key_file
                .as_deref()
                .is_some_and(|key| !key.trim().is_empty())
            {
                "ssh_key"
            } else {
                "password"
            }
            .to_string(),
        );
    }
}

fn redact_ssh(mut connection: SshConnection, reveal_secrets: bool) -> SshConnection {
    if !reveal_secrets {
        connection.password = None;
        connection.key_passphrase = None;
    }
    connection
}

fn with_input_secrets(
    mut connection: SshConnection,
    reveal_secrets: bool,
    password: Option<String>,
    passphrase: Option<String>,
) -> SshConnection {
    if reveal_secrets {
        connection.password = password;
        connection.key_passphrase = passphrase;
    }
    connection
}

fn set_secret(
    runtime: &RuntimeContext,
    id: &str,
    suffix: &str,
    value: Option<&str>,
) -> Result<(), String> {
    if let Some(value) = value.filter(|value| !value.is_empty()) {
        runtime.secrets.set(&secret_account(id, suffix), value)?;
    }
    Ok(())
}

fn emit_progress(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    progress_id: Option<&str>,
    step: &str,
    status: &str,
    detail: Option<String>,
) {
    let Some(id) = progress_id else { return };
    let payload = serde_json::json!({
        "id": id,
        "step": step,
        "status": status,
        "detail": detail,
    });
    let _ = match session_id {
        Some(session_id) => runtime
            .events
            .emit_to(session_id, "connection-test-progress", payload),
        None => runtime.events.emit("connection-test-progress", payload),
    };
}

fn ssh_path(runtime: &RuntimeContext) -> PathBuf {
    runtime.paths.config_dir().join("ssh_connections.json")
}

fn k8s_path(runtime: &RuntimeContext) -> PathBuf {
    runtime.paths.config_dir().join("k8s_connections.json")
}

fn secret_account(id: &str, suffix: &str) -> String {
    format!("{id}:{suffix}")
}

fn load_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Vec<T>, String> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let content = fs::read_to_string(path).map_err(|error| error.to_string())?;
    serde_json::from_str(&content).map_err(|error| error.to_string())
}

fn json(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|error| error.to_string())
}

#[cfg(test)]
#[path = "tunnels_tests.rs"]
mod tests;
