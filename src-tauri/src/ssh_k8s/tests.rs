use super::*;

fn target() -> K8sRemoteTarget {
    K8sRemoteTarget {
        context: "prod".to_string(),
        namespace: "db".to_string(),
        resource_type: "service".to_string(),
        resource_name: "postgres".to_string(),
        port: 5432,
        kubectl_path: None,
        kubeconfig_path: None,
    }
}

#[test]
fn quotes_single_quotes_and_keeps_home_expandable() {
    assert_eq!(sh_quote("it's"), r"'it'\''s'");
    assert_eq!(sh_quote("~/.kube/config"), "\"$HOME\"/'.kube/config'");
    assert_eq!(sh_quote("$(reboot)"), "'$(reboot)'");
}

#[test]
fn kubectl_line_sets_the_kubeconfig_and_quotes_each_argument() {
    let line = kubectl_line(
        &Some("/opt/kubectl".to_string()),
        &Some("~/k.yaml".to_string()),
        &["get", "ns", "a b"],
    );
    assert_eq!(
        line,
        "KUBECONFIG=\"$HOME\"/'k.yaml' '/opt/kubectl' 'get' 'ns' 'a b'"
    );
    assert_eq!(
        kubectl_line(&None, &Some(" ".to_string()), &["version"]),
        "'kubectl' 'version'"
    );
}

#[test]
fn script_quotes_the_context_and_asks_kubectl_for_a_free_port() {
    let mut t = target();
    t.context = "arn:aws:eks:eu-west-1:1:cluster/x'y".to_string();
    let script = t.watch_script().unwrap();
    assert!(script.contains(r"'--context' 'arn:aws:eks:eu-west-1:1:cluster/x'\''y'"));
    assert!(script.contains("'service/postgres' ':5432'"));
    assert!(script.contains("'--address' '127.0.0.1'"));
}

#[test]
fn validate_rejects_what_the_script_cannot_carry() {
    let mut t = target();
    t.namespace = "db\nreboot".to_string();
    assert!(t.validate().unwrap_err().contains("control characters"));

    let mut t = target();
    t.resource_type = "secret".to_string();
    assert!(t
        .validate()
        .unwrap_err()
        .contains("Unsupported resource type"));

    let mut t = target();
    t.port = 0;
    assert!(t.validate().is_err());

    let mut t = target();
    t.resource_name = " ".to_string();
    assert_eq!(t.validate().unwrap_err(), "Missing K8s resource name");
}

#[test]
fn parse_report_reads_ports_and_errors() {
    let t = target();
    assert_eq!(
        t.parse_report("ok 127.0.0.1:41235"),
        Some(Ok(("127.0.0.1".to_string(), 41235)))
    );
    let err = t
        .parse_report("err services \"postgres\" not found")
        .unwrap()
        .unwrap_err();
    assert!(
        err.contains("not found") && err.contains("service/postgres"),
        "{err}"
    );
    assert_eq!(t.parse_report("alive"), None);
    assert_eq!(t.parse_report("Handling connection for 41235"), None);
    assert!(t.parse_report("ok 127.0.0.1:nope").unwrap().is_err());
}

#[test]
fn cache_key_separates_kubeconfigs() {
    let mut other = target();
    other.kubeconfig_path = Some("/etc/k.yaml".to_string());
    assert_ne!(target().cache_key(), other.cache_key());
}

#[test]
fn cache_key_does_not_merge_paths_containing_the_separator() {
    let mut a = target();
    a.kubectl_path = Some("/opt/kubectl|one".to_string());
    a.kubeconfig_path = Some("two".to_string());
    let mut b = target();
    b.kubectl_path = Some("/opt/kubectl".to_string());
    b.kubeconfig_path = Some("one|two".to_string());
    assert_ne!(a.cache_key(), b.cache_key());
}

/// kubectl reports a missing resource or an unreachable API server without
/// the `error:` prefix; those must still reach the tunnel as the cause.
/// The first `count` reports of the watch script, run with `kubectl_body` as
/// a stub kubectl.
#[cfg(unix)]
fn watch_reports(kubectl_body: &str, count: usize) -> Vec<String> {
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::Duration;

    let dir = tempfile::tempdir().unwrap();
    let kubectl = dir.path().join("kubectl");
    std::fs::write(&kubectl, format!("#!/bin/sh\n{kubectl_body}")).unwrap();
    std::fs::set_permissions(&kubectl, std::fs::Permissions::from_mode(0o755)).unwrap();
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
    let script = target().watch_script().unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(script.as_bytes())
        .unwrap();

    let stdout = child.stdout.take().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if (line.starts_with("err") || line.starts_with("ok")) && tx.send(line).is_err() {
                return;
            }
        }
    });
    let reports: Vec<String> = (0..count)
        .map_while(|_| rx.recv_timeout(Duration::from_secs(5)).ok())
        .collect();
    let _ = Command::new("kill")
        .args(["--", &format!("-{}", child.id())])
        .output();
    let _ = child.wait();
    reports
}

#[cfg(unix)]
#[test]
fn script_reports_kubectl_server_errors() {
    for (output, expected) in [
        (
            "Error from server (NotFound): services \"postgres\" not found",
            "err Error from server (NotFound)",
        ),
        (
            "Unable to connect to the server: dial tcp 10.0.0.1:6443: i/o timeout",
            "err Unable to connect to the server",
        ),
    ] {
        let reports = watch_reports(&format!("echo '{output}' >&2\nexit 1\n"), 1);
        assert!(
            reports
                .first()
                .is_some_and(|line| line.starts_with(expected)),
            "{reports:?}"
        );
    }
}

#[cfg(unix)]
#[test]
fn script_withdraws_the_port_when_kubectl_exits() {
    let reports = watch_reports(
        "echo 'Forwarding from 127.0.0.1:41234 -> 5432'\nexit 0\n",
        2,
    );
    assert_eq!(
        reports.first().map(String::as_str),
        Some("ok 127.0.0.1:41234")
    );
    assert!(
        reports.get(1).is_some_and(|line| line.starts_with("err ")),
        "{reports:?}"
    );
}
