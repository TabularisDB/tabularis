//! End-to-end check of Kubernetes through an SSH host, against a real `sshd`
//! and cluster: kubectl on the SSH host (a cached tunnel follows a recreated
//! pod) and kubectl here through the SSH host's SOCKS5 proxy.
//!
//! Ignored by default. Needs an `sshd` for the current user whose `kubectl`
//! reaches the cluster, and a Postgres pod named `pg` behind a service `pg`:
//!
//! ```sh
//! kubectl -n tbx-k8s-test run pg --image=postgres:17 --env=POSTGRES_PASSWORD=secret --labels=app=pg
//! kubectl -n tbx-k8s-test expose pod pg --port=5432
//! TBX_K8S_LIVE="<ssh port>,<private key>,<context>,tbx-k8s-test" \
//!   cargo test --no-default-features --lib k8s_live -- --ignored --test-threads=1
//! ```

use super::*;
use crate::k8s_tunnel::{K8sCommandOptions, K8sTunnel};
use crate::ssh_docker::WatchTarget;
use crate::ssh_tunnel::{ForwardTarget, SshTunnel};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::process::Command;
use std::time::{Duration, Instant};

struct Live {
    ssh_port: u16,
    key: String,
    context: String,
    namespace: String,
}

fn live() -> Live {
    let spec = std::env::var("TBX_K8S_LIVE").expect("set TBX_K8S_LIVE, see the module docs");
    let parts: Vec<&str> = spec.split(',').collect();
    Live {
        ssh_port: parts[0].parse().unwrap(),
        key: parts[1].to_string(),
        context: parts[2].to_string(),
        namespace: parts[3].to_string(),
    }
}

fn user() -> String {
    std::env::var("USER").unwrap()
}

/// Postgres answers an SSLRequest with a single `S` or `N`.
fn postgres_answers(port: u16) -> bool {
    let Ok(mut stream) = TcpStream::connect(("127.0.0.1", port)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut reply = [0u8; 1];
    stream.write_all(&[0, 0, 0, 8, 4, 210, 22, 47]).is_ok()
        && stream.read_exact(&mut reply).is_ok()
        && matches!(reply[0], b'S' | b'N')
}

fn wait_for_postgres(port: u16) {
    let deadline = Instant::now() + Duration::from_secs(90);
    while Instant::now() < deadline {
        if postgres_answers(port) {
            return;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    panic!("Postgres did not answer on 127.0.0.1:{port}");
}

fn kubectl(live: &Live, args: &[&str]) {
    let status = Command::new("kubectl")
        .args(["--context", &live.context, "--namespace", &live.namespace])
        .args(args)
        .status()
        .unwrap();
    assert!(status.success(), "kubectl {args:?} failed");
}

#[test]
#[ignore = "needs sshd and a Kubernetes cluster"]
fn k8s_live_remote_kubectl_follows_a_recreated_pod() {
    let live = live();
    let target = ForwardTarget::Watched(WatchTarget::Kubernetes(K8sRemoteTarget {
        context: live.context.clone(),
        namespace: live.namespace.clone(),
        resource_type: "service".to_string(),
        resource_name: "pg".to_string(),
        port: 5432,
        kubectl_path: None,
        kubeconfig_path: None,
    }));
    let tunnel = SshTunnel::new_with_target(
        "127.0.0.1",
        live.ssh_port,
        &user(),
        None,
        Some(&live.key),
        None,
        false,
        target,
        None,
        None,
        None,
    )
    .unwrap();
    wait_for_postgres(tunnel.local_port);

    kubectl(&live, &["delete", "pod", "pg", "--wait=true"]);
    kubectl(
        &live,
        &[
            "run",
            "pg",
            "--image=postgres:17",
            "--env=POSTGRES_PASSWORD=secret",
            "--labels=app=pg",
        ],
    );
    kubectl(
        &live,
        &["wait", "--for=condition=Ready", "pod/pg", "--timeout=120s"],
    );

    wait_for_postgres(tunnel.local_port);
    assert!(tunnel.is_alive());
    tunnel.stop();
}

#[test]
#[ignore = "needs sshd and a Kubernetes cluster"]
fn k8s_live_local_kubectl_through_the_socks5_proxy() {
    let live = live();
    // A dead proxy must fail, or the check below would pass without it.
    let dead = K8sCommandOptions::default().with_proxy("socks5://127.0.0.1:9".to_string());
    assert!(K8sTunnel::new(
        &live.context,
        &live.namespace,
        "service",
        "pg",
        5432,
        &dead,
        None
    )
    .is_err());

    let socks = SshTunnel::new_with_target(
        "127.0.0.1",
        live.ssh_port,
        &user(),
        None,
        Some(&live.key),
        None,
        false,
        ForwardTarget::Socks5,
        None,
        None,
        None,
    )
    .unwrap();
    let options =
        K8sCommandOptions::default().with_proxy(format!("socks5://127.0.0.1:{}", socks.local_port));
    let tunnel = K8sTunnel::new(
        &live.context,
        &live.namespace,
        "service",
        "pg",
        5432,
        &options,
        None,
    )
    .unwrap();
    wait_for_postgres(tunnel.local_port);
    tunnel.stop();
    socks.stop();
}
