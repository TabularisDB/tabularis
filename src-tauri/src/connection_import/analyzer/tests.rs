use super::*;
use crate::connection_import::types::ImportedConnection;
use crate::models::{ConnectionParams, DatabaseSelection};

fn conn(
    name: &str,
    host: &str,
    port: u16,
    db: &str,
    user: &str,
    driver: &str,
) -> ImportedConnection {
    ImportedConnection {
        name: name.to_string(),
        host: host.to_string(),
        port,
        database: db.to_string(),
        username: user.to_string(),
        driver_label: driver.to_string(),
        ssh: None,
        ssl: None,
        k8s: None,
        group_name: None,
        warnings: Vec::new(),
    }
}

fn saved(id: &str, name: &str, host: &str, port: u16, db: &str, user: &str) -> SavedConnection {
    SavedConnection {
        id: id.to_string(),
        name: name.to_string(),
        params: ConnectionParams {
            driver: "postgres".to_string(),
            host: Some(host.to_string()),
            port: Some(port),
            username: Some(user.to_string()),
            database: DatabaseSelection::Single(db.to_string()),
            ..Default::default()
        },
        plugin_secret_keys: Vec::new(),
        group_id: None,
        sort_order: None,
        detect_json_in_text_columns: None,
        appearance: None,
        tag_ids: None,
        environment: None,
        managed: false,
    }
}

fn envelope(conns: Vec<ImportedConnection>) -> ImportEnvelope {
    ImportEnvelope {
        source_name: "Test".to_string(),
        connections: conns,
        ..Default::default()
    }
}

#[test]
fn marks_duplicates() {
    let env = envelope(vec![conn("A", "Host", 5432, "DB", "User", "PostgreSQL")]);
    let existing = vec![saved("x", "Existing", "host", 5432, "db", "user")];
    let preview = analyze(&env, &existing, &[], &["postgres".into()], &|_| true);
    assert!(matches!(
        preview.items[0].status,
        ImportItemStatus::Duplicate { .. }
    ));
}

#[test]
fn warns_on_uninstalled_driver() {
    let env = envelope(vec![conn("A", "h", 27017, "db", "u", "MongoDB")]);
    let preview = analyze(&env, &[], &[], &["postgres".into()], &|_| true);
    match &preview.items[0].status {
        ImportItemStatus::Warnings { warnings } => {
            assert!(warnings.iter().any(|w| w.message.contains("not installed")));
        }
        other => panic!("expected warnings, got {:?}", other),
    }
    assert_eq!(preview.items[0].driver_id, "mongodb");
    assert!(!preview.items[0].driver_installed);
}

#[test]
fn ready_when_known_and_unique() {
    let env = envelope(vec![conn("A", "h", 5432, "db", "u", "PostgreSQL")]);
    let preview = analyze(&env, &[], &[], &["postgres".into()], &|_| true);
    assert!(matches!(preview.items[0].status, ImportItemStatus::Ready));
}

fn forward(context: &str) -> crate::connection_import::types::ImportedK8s {
    crate::connection_import::types::ImportedK8s {
        context: context.to_string(),
        namespace: "orders".to_string(),
        resource_type: "service".to_string(),
        resource_name: "oracle-db".to_string(),
        port: 1521,
    }
}

fn record(id: &str, context: &str) -> K8sConnection {
    K8sConnection {
        id: id.to_string(),
        name: id.to_string(),
        context: context.to_string(),
        namespace: "orders".to_string(),
        resource_type: "service".to_string(),
        resource_name: "oracle-db".to_string(),
        port: 1521,
        kubectl_path: None,
        kubeconfig_path: None,
    }
}

#[test]
fn duplicate_key_compares_the_k8s_target() {
    let mut existing = saved("x", "Test cluster", "localhost", 1522, "app", "app");
    existing.params.k8s_enabled = Some(true);
    existing.params.k8s_connection_id = Some("k8s-test".to_string());
    let records = vec![record("k8s-test", "test-cluster")];

    let mut same = conn("A", "localhost", 1522, "app", "app", "PostgreSQL");
    same.k8s = Some(forward("test-cluster"));
    let mut other = conn("B", "localhost", 1522, "app", "app", "PostgreSQL");
    other.k8s = Some(forward("prod-cluster"));
    let plain = conn("C", "localhost", 1522, "app", "app", "PostgreSQL");
    let env = envelope(vec![same, other, plain]);

    let preview = analyze(&env, &[existing], &records, &["postgres".into()], &|_| true);
    assert!(matches!(
        preview.items[0].status,
        ImportItemStatus::Duplicate { .. }
    ));
    assert!(matches!(preview.items[1].status, ImportItemStatus::Ready));
    // A connection without a port-forward matches either way.
    assert!(matches!(
        preview.items[2].status,
        ImportItemStatus::Duplicate { .. }
    ));
}

#[test]
fn saved_connection_without_a_port_forward_matches_the_import_with_one() {
    // A connection imported before the port-forward support has no target.
    let existing = saved("x", "Orders", "localhost", 1522, "app", "app");
    let mut imported = conn("A", "localhost", 1522, "app", "app", "PostgreSQL");
    imported.k8s = Some(forward("test-cluster"));

    let preview = analyze(
        &envelope(vec![imported]),
        &[existing],
        &[],
        &["postgres".into()],
        &|_| true,
    );
    assert!(matches!(
        preview.items[0].status,
        ImportItemStatus::Duplicate { .. }
    ));
}

#[test]
fn duplicate_key_reads_inline_k8s_params() {
    let mut existing = saved("x", "Inline", "localhost", 1522, "app", "app");
    existing.params.k8s_enabled = Some(true);
    existing.params.k8s_context = Some("test-cluster".to_string());
    existing.params.k8s_namespace = Some("orders".to_string());
    existing.params.k8s_resource_type = Some("service".to_string());
    existing.params.k8s_resource_name = Some("oracle-db".to_string());
    existing.params.k8s_port = Some(1521);

    let mut imported = conn("A", "localhost", 1522, "app", "app", "PostgreSQL");
    imported.k8s = Some(forward("test-cluster"));
    let preview = analyze(
        &envelope(vec![imported]),
        &[existing],
        &[],
        &["postgres".into()],
        &|_| true,
    );
    assert!(matches!(
        preview.items[0].status,
        ImportItemStatus::Duplicate { .. }
    ));
}

#[test]
fn duplicate_keeps_the_warnings_of_the_item() {
    let mut imported = conn("A", "Host", 5432, "DB", "User", "MongoDB");
    imported
        .warnings
        .push("Port-forward dropped".to_string().into());
    let env = envelope(vec![imported]);
    let existing = vec![saved("x", "Existing Name", "host", 5432, "db", "user")];
    let preview = analyze(&env, &existing, &[], &["postgres".into()], &|_| true);
    match &preview.items[0].status {
        ImportItemStatus::Duplicate { warnings, .. } => {
            let messages: Vec<_> = warnings.iter().map(|w| w.message.as_str()).collect();
            assert_eq!(messages.len(), 2, "{messages:?}");
            assert_eq!(messages[0], "Port-forward dropped");
            assert!(messages[1].contains("not installed"));
        }
        other => panic!("expected duplicate, got {:?}", other),
    }
    let json = serde_json::to_value(&preview.items[0].status).unwrap();
    assert_eq!(json["warnings"][0]["message"], "Port-forward dropped");
}

#[test]
fn duplicate_status_serializes_camel_case_fields() {
    // The frontend reads `existingId` / `existingName`; a snake_case leak
    // here surfaces as `Duplicate of ""` in the UI (see analyzer note).
    let env = envelope(vec![conn("A", "Host", 5432, "DB", "User", "PostgreSQL")]);
    let existing = vec![saved("x", "Existing Name", "host", 5432, "db", "user")];
    let preview = analyze(&env, &existing, &[], &["postgres".into()], &|_| true);
    let json = serde_json::to_value(&preview.items[0].status).unwrap();
    assert_eq!(json["kind"], "duplicate");
    assert_eq!(json["existingId"], "x");
    assert_eq!(json["existingName"], "Existing Name");
    assert!(json.get("existing_name").is_none());
    assert!(json.get("warnings").is_none());
}
