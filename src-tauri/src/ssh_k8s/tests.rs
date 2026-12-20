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
