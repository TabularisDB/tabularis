use crate::local_relationships::*;

fn sample_input() -> LocalRelationshipInput {
    LocalRelationshipInput {
        database: Some("app".to_string()),
        source_schema: Some("public".to_string()),
        source_table: "orders".to_string(),
        source_column: "customer_code".to_string(),
        target_schema: Some("public".to_string()),
        target_table: "customers".to_string(),
        target_column: "code".to_string(),
        name: Some("orders_customer_code_fk".to_string()),
    }
}

#[test]
fn create_update_delete_and_roundtrip_serialize() {
    let mut stored = StoredLocalRelationships::default();
    let created = create_relationship(&mut stored, sample_input()).unwrap();
    assert_eq!(stored.relationships.len(), 1);
    assert_eq!(created.source_table, "orders");
    assert_eq!(created.target_table, "customers");

    let mut updated_input = sample_input();
    updated_input.target_column = "customer_ref".to_string();
    updated_input.name = None;
    let updated = update_relationship(&mut stored, &created.id, updated_input).unwrap();
    assert_eq!(updated.id, created.id);
    assert_eq!(updated.target_column, "customer_ref");
    assert_eq!(updated.name, None);

    let serialized = serialize_stored(&stored).unwrap();
    let parsed = parse_document(&serialized).unwrap();
    assert_eq!(parsed, stored);

    delete_relationship(&mut stored, &created.id).unwrap();
    assert!(stored.relationships.is_empty());
}

#[test]
fn rejects_identical_source_and_target_column() {
    let mut stored = StoredLocalRelationships::default();
    let invalid = LocalRelationshipInput {
        database: None,
        source_schema: Some("public".to_string()),
        source_table: "orders".to_string(),
        source_column: "id".to_string(),
        target_schema: Some("public".to_string()),
        target_table: "orders".to_string(),
        target_column: "id".to_string(),
        name: None,
    };
    assert!(create_relationship(&mut stored, invalid).is_err());
}

#[test]
fn allows_self_referential_table_with_different_columns() {
    let mut stored = StoredLocalRelationships::default();
    let self_ref = LocalRelationshipInput {
        database: None,
        source_schema: None,
        source_table: "employees".to_string(),
        source_column: "manager_id".to_string(),
        target_schema: None,
        target_table: "employees".to_string(),
        target_column: "id".to_string(),
        name: None,
    };
    assert!(create_relationship(&mut stored, self_ref).is_ok());
}

#[test]
fn rejects_duplicate_mapping() {
    let mut stored = StoredLocalRelationships::default();
    create_relationship(&mut stored, sample_input()).unwrap();
    assert!(create_relationship(&mut stored, sample_input()).is_err());
}

#[test]
fn rejects_wrong_format_or_version() {
    assert!(parse_document(r#"{"format":"other","version":1,"relationships":[]}"#).is_err());
    assert!(parse_document(
        r#"{"format":"tabularis-local-relationships","version":99,"relationships":[]}"#
    )
    .is_err());
}

