use super::*;
use crate::models::{ConnectionParams, DatabaseSelection, SavedConnection};
use tempfile::TempDir;

fn sample_connection(id: &str, database: DatabaseSelection) -> SavedConnection {
    let params = ConnectionParams {
        driver: "postgres".to_string(),
        database,
        ..Default::default()
    };
    SavedConnection {
        id: id.to_string(),
        name: id.to_string(),
        params,
        plugin_secret_keys: Vec::new(),
        managed: true,
        managed_by: None,
        group_id: None,
        sort_order: None,
        detect_json_in_text_columns: None,
        appearance: None,
        tag_ids: None,
        environment: None,
    }
}

#[test]
fn validates_identifiers_and_allowed_databases() {
    assert!(AuthenticatedPrincipal::new("tenant-a", "alice").is_ok());
    assert!(AuthenticatedPrincipal::new("", "alice").is_err());
    assert!(AuthenticatedPrincipal::new(" tenant-a", "alice").is_err());
    assert!(AuthenticatedPrincipal::new("tenant-a", "alice\n").is_err());
    assert!(AuthenticatedPrincipal::new(&"a".repeat(257), "alice").is_err());

    let empty_list = AccessGrant {
        tenant_id: "tenant-a".into(),
        user_id: "alice".into(),
        connection_id: "provisioned-a".into(),
        allowed_databases: Some(vec![]),
    };
    assert!(empty_list.validate_and_normalize().is_err());

    let dup_list = AccessGrant {
        tenant_id: "tenant-a".into(),
        user_id: "alice".into(),
        connection_id: "provisioned-a".into(),
        allowed_databases: Some(vec![
            "app_prod".into(),
            "app_prod".into(),
            "reporting".into(),
        ]),
    };
    let normalized = dup_list.validate_and_normalize().unwrap();
    assert_eq!(
        normalized.allowed_databases,
        Some(vec!["app_prod".into(), "reporting".into()])
    );
}

#[test]
fn atomic_persistence_and_narrowing_classification() {
    let dir = TempDir::new().unwrap();
    let store = AccessGrantStore::empty();
    let key = AccessGrantKey {
        tenant_id: "tenant-a".into(),
        user_id: "alice".into(),
        connection_id: "provisioned-a".into(),
    };
    let other_key = AccessGrantKey {
        tenant_id: "tenant-b".into(),
        user_id: "bob".into(),
        connection_id: "provisioned-b".into(),
    };
    let initial_epoch = store.current_epoch_for(&key);

    // Insert grant with null allowed_databases (widening -> non-disruptive)
    let (_, outcome) = store
        .commit_upsert(
            dir.path(),
            AccessGrant {
                tenant_id: "tenant-a".into(),
                user_id: "alice".into(),
                connection_id: "provisioned-a".into(),
                allowed_databases: None,
            },
        )
        .unwrap();
    assert_eq!(outcome.kind, GrantMutationKind::Widened);
    assert_eq!(store.current_epoch_for(&key), initial_epoch);

    // File exists with 0600 permissions on Unix and no leftover temp files.
    let path = dir.path().join(ACCESS_GRANTS_FILE_NAME);
    assert!(path.exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }
    let entries: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(entries, vec![ACCESS_GRANTS_FILE_NAME.to_string()]);

    // Narrow null -> ["app_prod", "reporting"] (disruptive -> bumps only this grant's epoch)
    let (_, outcome) = store
        .commit_upsert(
            dir.path(),
            AccessGrant {
                tenant_id: "tenant-a".into(),
                user_id: "alice".into(),
                connection_id: "provisioned-a".into(),
                allowed_databases: Some(vec!["app_prod".into(), "reporting".into()]),
            },
        )
        .unwrap();
    assert_eq!(outcome.kind, GrantMutationKind::Narrowed);
    assert_eq!(store.current_epoch_for(&key), initial_epoch + 1);
    assert_eq!(store.current_epoch_for(&other_key), 1);

    // Identical no-op -> non-disruptive
    let (_, outcome) = store
        .commit_upsert(
            dir.path(),
            AccessGrant {
                tenant_id: "tenant-a".into(),
                user_id: "alice".into(),
                connection_id: "provisioned-a".into(),
                allowed_databases: Some(vec!["reporting".into(), "app_prod".into()]),
            },
        )
        .unwrap();
    assert_eq!(outcome.kind, GrantMutationKind::Unchanged);
    assert_eq!(store.current_epoch_for(&key), initial_epoch + 1);

    // Widening ["app_prod", "reporting"] -> ["app_prod", "reporting", "analytics"] -> non-disruptive
    let (_, outcome) = store
        .commit_upsert(
            dir.path(),
            AccessGrant {
                tenant_id: "tenant-a".into(),
                user_id: "alice".into(),
                connection_id: "provisioned-a".into(),
                allowed_databases: Some(vec![
                    "app_prod".into(),
                    "reporting".into(),
                    "analytics".into(),
                ]),
            },
        )
        .unwrap();
    assert_eq!(outcome.kind, GrantMutationKind::Widened);
    assert_eq!(store.current_epoch_for(&key), initial_epoch + 1);

    // Narrowing drops reporting & analytics -> disruptive
    let (_, outcome) = store
        .commit_upsert(
            dir.path(),
            AccessGrant {
                tenant_id: "tenant-a".into(),
                user_id: "alice".into(),
                connection_id: "provisioned-a".into(),
                allowed_databases: Some(vec!["app_prod".into()]),
            },
        )
        .unwrap();
    assert_eq!(outcome.kind, GrantMutationKind::Narrowed);
    assert_eq!(store.current_epoch_for(&key), initial_epoch + 2);
    assert_eq!(store.current_epoch_for(&other_key), 1);

    // Reload from disk preserves exact grants
    let reloaded = AccessGrantStore::load_from_dir(dir.path()).unwrap();
    let alice = AuthenticatedPrincipal::new("tenant-a", "alice").unwrap();
    assert!(reloaded.authorize(&alice, "provisioned-a", Some("app_prod")));
    assert!(!reloaded.authorize(&alice, "provisioned-a", Some("reporting")));
    assert!(!reloaded.authorize(&alice, "provisioned-a", None));

    // Filter connections narrows visible databases
    let filtered = reloaded.filter_connections(
        &alice,
        vec![
            sample_connection(
                "provisioned-a",
                DatabaseSelection::Multiple(vec!["app_prod".into(), "reporting".into()]),
            ),
            sample_connection("provisioned-b", DatabaseSelection::Single("billing".into())),
        ],
    );
    assert_eq!(filtered.len(), 1);
    assert_eq!(filtered[0].id, "provisioned-a");
    assert_eq!(
        filtered[0].params.database,
        DatabaseSelection::Single("app_prod".into())
    );
}

#[test]
fn prune_orphans_removes_missing_connections() {
    let dir = TempDir::new().unwrap();
    let store = AccessGrantStore::empty();
    store
        .commit_upsert(
            dir.path(),
            AccessGrant {
                tenant_id: "tenant-a".into(),
                user_id: "alice".into(),
                connection_id: "provisioned-a".into(),
                allowed_databases: None,
            },
        )
        .unwrap();
    store
        .commit_upsert(
            dir.path(),
            AccessGrant {
                tenant_id: "tenant-b".into(),
                user_id: "bob".into(),
                connection_id: "provisioned-b".into(),
                allowed_databases: None,
            },
        )
        .unwrap();

    let valid = HashSet::from(["provisioned-a".to_string()]);
    let removed = store.prune_orphans(dir.path(), &valid).unwrap();
    assert_eq!(removed, 1);

    let reloaded = AccessGrantStore::load_from_dir(dir.path()).unwrap();
    let remaining = reloaded.list(&GrantFilter::default());
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].connection_id, "provisioned-a");
}

#[test]
fn classify_upsert_covers_all_transitions() {
    assert_eq!(classify_upsert(None, &None), GrantMutationKind::Widened);
    assert_eq!(
        classify_upsert(None, &Some(vec!["a".into()])),
        GrantMutationKind::Widened
    );
    assert_eq!(
        classify_upsert(Some(&None), &None),
        GrantMutationKind::Unchanged
    );
    assert_eq!(
        classify_upsert(Some(&None), &Some(vec!["a".into()])),
        GrantMutationKind::Narrowed
    );
    assert_eq!(
        classify_upsert(Some(&Some(vec!["a".into()])), &None),
        GrantMutationKind::Widened
    );
    assert_eq!(
        classify_upsert(
            Some(&Some(vec!["a".into(), "b".into()])),
            &Some(vec!["b".into(), "a".into()])
        ),
        GrantMutationKind::Unchanged
    );
    assert_eq!(
        classify_upsert(
            Some(&Some(vec!["a".into()])),
            &Some(vec!["a".into(), "b".into()])
        ),
        GrantMutationKind::Widened
    );
    assert_eq!(
        classify_upsert(
            Some(&Some(vec!["a".into(), "b".into()])),
            &Some(vec!["a".into(), "c".into()])
        ),
        GrantMutationKind::Narrowed
    );
}

#[test]
fn narrow_connection_databases_intersects_or_falls_back_to_allowlist() {
    let mut multi = sample_connection(
        "c1",
        DatabaseSelection::Multiple(vec!["app_prod".into(), "reporting".into(), "logs".into()]),
    );
    narrow_connection_databases(&mut multi, &["app_prod".into(), "reporting".into()]);
    assert_eq!(
        multi.params.database,
        DatabaseSelection::Multiple(vec!["app_prod".into(), "reporting".into()])
    );

    let mut single = sample_connection("c2", DatabaseSelection::Single("other".into()));
    narrow_connection_databases(&mut single, &["app_prod".into()]);
    assert_eq!(
        single.params.database,
        DatabaseSelection::Single("app_prod".into())
    );
}

#[test]
fn grant_structs_reject_unknown_fields() {
    let typo_grant = serde_json::json!({
        "tenant_id": "tenant-a",
        "user_id": "alice",
        "connection_id": "provisioned-a",
        "allowedDatabases": ["app_prod"]
    });
    assert!(serde_json::from_value::<AccessGrant>(typo_grant).is_err());

    let typo_key = serde_json::json!({
        "tenant_id": "tenant-a",
        "user_id": "alice",
        "connection_id": "provisioned-a",
        "extra": true
    });
    assert!(serde_json::from_value::<AccessGrantKey>(typo_key).is_err());
}

#[test]
fn principal_workspace_dir_isolates_tenants_users_and_resists_traversal() {
    let base = std::path::Path::new("/tmp/tabularis-test");
    let alice_a = AuthenticatedPrincipal::new("tenant-a", "alice").unwrap();
    let bob_a = AuthenticatedPrincipal::new("tenant-a", "bob").unwrap();
    let alice_b = AuthenticatedPrincipal::new("tenant-b", "alice").unwrap();
    let traversal = AuthenticatedPrincipal::new("../escape", "../../root").unwrap();

    let dir_alice_a = principal_workspace_dir(base, &alice_a);
    let dir_bob_a = principal_workspace_dir(base, &bob_a);
    let dir_alice_b = principal_workspace_dir(base, &alice_b);
    let dir_traversal = principal_workspace_dir(base, &traversal);

    assert_ne!(dir_alice_a, dir_bob_a);
    assert_ne!(dir_alice_a, dir_alice_b);
    assert!(dir_traversal.starts_with(base.join("tenants")));
    assert!(!dir_traversal.to_string_lossy().contains(".."));
}

#[test]
fn prune_orphans_preserves_and_advances_monotonic_epochs() {
    let temp = tempfile::tempdir().unwrap();
    let store = AccessGrantStore::empty();
    let key = AccessGrantKey {
        tenant_id: "tenant-a".into(),
        user_id: "alice".into(),
        connection_id: "provisioned-a".into(),
    };
    store
        .commit_upsert(
            temp.path(),
            AccessGrant {
                tenant_id: "tenant-a".into(),
                user_id: "alice".into(),
                connection_id: "provisioned-a".into(),
                allowed_databases: None,
            },
        )
        .unwrap();
    let epoch_before = store.current_epoch_for(&key);
    let pruned = store
        .prune_orphans(temp.path(), &std::collections::HashSet::new())
        .unwrap();
    assert_eq!(pruned, 1);
    let epoch_after = store.current_epoch_for(&key);
    assert!(
        epoch_after > epoch_before,
        "epoch must advance monotonically on prune rather than resetting to 0"
    );
}
