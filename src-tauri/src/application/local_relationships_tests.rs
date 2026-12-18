use super::*;
use crate::local_relationships::LocalRelationshipInput;
use std::fs;
use tempfile::tempdir;

fn sample_input(source_col: &str, target_col: &str) -> LocalRelationshipInput {
    LocalRelationshipInput {
        database: Some("shop".to_string()),
        source_schema: Some("public".to_string()),
        source_table: "orders".to_string(),
        source_column: source_col.to_string(),
        target_schema: Some("public".to_string()),
        target_table: "customers".to_string(),
        target_column: target_col.to_string(),
        name: None,
    }
}

#[test]
fn persists_creates_updates_and_deletes_per_connection() {
    let dir = tempdir().unwrap();
    let config_dir = dir.path();

    assert!(load(config_dir, "conn-a").unwrap().relationships.is_empty());

    let created = create(config_dir, "conn-a", sample_input("customer_code", "code")).unwrap();
    assert_eq!(created.relationships.len(), 1);
    let id = created.relationships[0].id.clone();

    // Isolated from another connection.
    assert!(load(config_dir, "conn-b").unwrap().relationships.is_empty());

    let updated = update_item(
        config_dir,
        "conn-a",
        &id,
        sample_input("customer_id", "id"),
    )
    .unwrap();
    assert_eq!(updated.relationships[0].source_column, "customer_id");
    assert_eq!(updated.relationships[0].target_column, "id");

    let after_delete = delete(config_dir, "conn-a", &id).unwrap();
    assert!(after_delete.relationships.is_empty());
}

#[test]
fn refuses_to_overwrite_corrupted_file() {
    let dir = tempdir().unwrap();
    let config_dir = dir.path();
    let path = relationships_path(config_dir, "conn-a").unwrap();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, "{not valid json").unwrap();

    assert!(load(config_dir, "conn-a").is_err());
    assert!(create(config_dir, "conn-a", sample_input("a", "b")).is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), "{not valid json");
}

#[test]
fn remove_for_connection_removes_existing_and_ignores_missing() {
    let dir = tempdir().unwrap();
    let config_dir = dir.path();

    create(config_dir, "conn-a", sample_input("a", "b")).unwrap();
    remove_for_connection(config_dir, "conn-a").unwrap();
    assert!(!relationships_path(config_dir, "conn-a").unwrap().exists());

    remove_for_connection(config_dir, "never-existed").unwrap();
    assert!(remove_for_connection(config_dir, "../escape").is_err());
}

