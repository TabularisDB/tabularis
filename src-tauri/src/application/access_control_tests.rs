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
    let initial_epoch = store.current_epoch();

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
    assert_eq!(store.current_epoch(), initial_epoch);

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

    // Narrow null -> ["app_prod", "reporting"] (disruptive -> bumps epoch)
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
    assert_eq!(store.current_epoch(), initial_epoch + 1);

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
    assert_eq!(store.current_epoch(), initial_epoch + 1);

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
    assert_eq!(store.current_epoch(), initial_epoch + 1);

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
    assert_eq!(store.current_epoch(), initial_epoch + 2);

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
