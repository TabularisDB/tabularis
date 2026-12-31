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
        subject_type: GrantSubjectType::User,
        subject_id: "alice".into(),
        connection_id: "provisioned-a".into(),
        allowed_databases: Some(vec![]),
    };
    assert!(empty_list.validate_and_normalize().is_err());

    let dup_list = AccessGrant {
        tenant_id: "tenant-a".into(),
        subject_type: GrantSubjectType::User,
        subject_id: "alice".into(),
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
    let key = AccessGrantKey::user("tenant-a", "alice", "provisioned-a");
    let other_key = AccessGrantKey::user("tenant-b", "bob", "provisioned-b");
    let initial_epoch = store.current_epoch_for(&key);

    // Insert grant with null allowed_databases (widening -> non-disruptive)
    let (_, outcome) = store
        .commit_upsert(
            dir.path(),
            AccessGrant {
                tenant_id: "tenant-a".into(),
                subject_type: GrantSubjectType::User,
                subject_id: "alice".into(),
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
                subject_type: GrantSubjectType::User,
                subject_id: "alice".into(),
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
                subject_type: GrantSubjectType::User,
                subject_id: "alice".into(),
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
                subject_type: GrantSubjectType::User,
                subject_id: "alice".into(),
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
                subject_type: GrantSubjectType::User,
                subject_id: "alice".into(),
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
                subject_type: GrantSubjectType::User,
                subject_id: "alice".into(),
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
                subject_type: GrantSubjectType::User,
                subject_id: "bob".into(),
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
    let key = AccessGrantKey::user("tenant-a", "alice", "provisioned-a");
    store
        .commit_upsert(
            temp.path(),
            AccessGrant {
                tenant_id: "tenant-a".into(),
                subject_type: GrantSubjectType::User,
                subject_id: "alice".into(),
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

#[test]
fn parses_and_validates_groups_header() {
    assert_eq!(parse_groups_header("").unwrap(), Vec::<String>::new());
    assert_eq!(parse_groups_header("   ").unwrap(), Vec::<String>::new());
    assert_eq!(
        parse_groups_header(" eng , analytics , eng ").unwrap(),
        vec!["analytics".to_string(), "eng".to_string()]
    );
    // Rejects empty segments, control chars, oversized IDs, and excessive counts
    assert!(parse_groups_header(",").is_err());
    assert!(parse_groups_header("eng,").is_err());
    assert!(parse_groups_header(",eng").is_err());
    assert!(parse_groups_header("eng,,ops").is_err());
    assert!(parse_groups_header("eng,ops\nadmin").is_err());
    assert!(parse_groups_header(&"g".repeat(MAX_IDENTIFIER_BYTES + 1)).is_err());
    let too_many = (0..=MAX_PRINCIPAL_GROUPS)
        .map(|i| format!("g{i}"))
        .collect::<Vec<_>>()
        .join(",");
    assert!(parse_groups_header(&too_many).is_err());

    // Canonical ordering makes principal equality order-independent
    let p1 = AuthenticatedPrincipal::with_groups("tenant-a", "alice", vec!["b".into(), "a".into()])
        .unwrap();
    let p2 = AuthenticatedPrincipal::with_groups("tenant-a", "alice", vec!["a".into(), "b".into()])
        .unwrap();
    assert_eq!(p1, p2);
    assert_eq!(p1.groups, vec!["a".to_string(), "b".to_string()]);
}

#[test]
fn legacy_access_grants_json_without_subject_type_loads_as_user() {
    let dir = TempDir::new().unwrap();
    let legacy = serde_json::json!({
        "version": 1,
        "grants": [
            {
                "tenant_id": "tenant-a",
                "user_id": "alice",
                "connection_id": "provisioned-a",
                "allowed_databases": ["app_prod"]
            }
        ]
    });
    std::fs::write(
        dir.path().join(ACCESS_GRANTS_FILE_NAME),
        serde_json::to_string_pretty(&legacy).unwrap(),
    )
    .unwrap();

    let loaded = AccessGrantStore::load_from_dir(dir.path()).unwrap();
    let all = loaded.list(&GrantFilter::default());
    assert_eq!(all.len(), 1);
    assert_eq!(all[0].subject_type, GrantSubjectType::User);
    assert_eq!(all[0].subject_id, "alice");
    assert_eq!(all[0].allowed_databases, Some(vec!["app_prod".into()]));

    let alice = AuthenticatedPrincipal::new("tenant-a", "alice").unwrap();
    assert!(loaded.authorize(&alice, "provisioned-a", Some("app_prod")));
    assert!(!loaded.authorize(&alice, "provisioned-a", Some("other")));

    // Rejects unknown subject_type and commas in group subject_id
    let bad_type = serde_json::json!({
        "tenant_id": "tenant-a",
        "subject_type": "role",
        "subject_id": "eng",
        "connection_id": "provisioned-a"
    });
    assert!(serde_json::from_value::<AccessGrant>(bad_type).is_err());
    let comma_group = AccessGrant {
        tenant_id: "tenant-a".into(),
        subject_type: GrantSubjectType::Group,
        subject_id: "eng,ops".into(),
        connection_id: "provisioned-a".into(),
        allowed_databases: None,
    };
    assert!(comma_group.validate_and_normalize().is_err());
}

#[test]
fn user_and_group_grant_union_isolation_and_filtering() {
    let dir = TempDir::new().unwrap();
    let store = AccessGrantStore::empty();

    // User grant for alice: ["db_user"]
    store
        .commit_upsert(
            dir.path(),
            AccessGrant {
                tenant_id: "tenant-a".into(),
                subject_type: GrantSubjectType::User,
                subject_id: "alice".into(),
                connection_id: "conn-1".into(),
                allowed_databases: Some(vec!["db_user".into()]),
            },
        )
        .unwrap();
    // Group grant for eng: ["db_eng", "db_user"]
    store
        .commit_upsert(
            dir.path(),
            AccessGrant {
                tenant_id: "tenant-a".into(),
                subject_type: GrantSubjectType::Group,
                subject_id: "eng".into(),
                connection_id: "conn-1".into(),
                allowed_databases: Some(vec!["db_eng".into(), "db_user".into()]),
            },
        )
        .unwrap();
    // Group grant for admins: None (unrestricted) on conn-2
    store
        .commit_upsert(
            dir.path(),
            AccessGrant {
                tenant_id: "tenant-a".into(),
                subject_type: GrantSubjectType::Group,
                subject_id: "admins".into(),
                connection_id: "conn-2".into(),
                allowed_databases: None,
            },
        )
        .unwrap();
    // User grant for alice on conn-2: restricted ["db_only"], union with admins(None) -> unrestricted!
    store
        .commit_upsert(
            dir.path(),
            AccessGrant {
                tenant_id: "tenant-a".into(),
                subject_type: GrantSubjectType::User,
                subject_id: "alice".into(),
                connection_id: "conn-2".into(),
                allowed_databases: Some(vec!["db_only".into()]),
            },
        )
        .unwrap();

    let alice_eng =
        AuthenticatedPrincipal::with_groups("tenant-a", "alice", vec!["eng".into()]).unwrap();
    assert!(store.authorize(&alice_eng, "conn-1", Some("db_user")));
    assert!(store.authorize(&alice_eng, "conn-1", Some("db_eng")));
    assert!(!store.authorize(&alice_eng, "conn-1", Some("db_secret")));
    assert_eq!(
        store.allowed_databases(&alice_eng, "conn-1"),
        Some(Some(vec!["db_user".into(), "db_eng".into()]))
    );

    // Filter connections reflects union of allowed_databases
    let filtered = store.filter_connections(
        &alice_eng,
        vec![sample_connection(
            "conn-1",
            DatabaseSelection::Multiple(vec![
                "db_user".into(),
                "db_eng".into(),
                "db_secret".into(),
            ]),
        )],
    );
    assert_eq!(filtered.len(), 1);
    assert_eq!(
        filtered[0].params.database,
        DatabaseSelection::Multiple(vec!["db_user".into(), "db_eng".into()])
    );

    // Restricted user grant + unrestricted group grant => unrestricted
    let alice_admin =
        AuthenticatedPrincipal::with_groups("tenant-a", "alice", vec!["admins".into()]).unwrap();
    assert_eq!(store.allowed_databases(&alice_admin, "conn-2"), Some(None));
    assert!(store.authorize(&alice_admin, "conn-2", Some("any_db")));

    // Cross-tenant group isolation: tenant-b member of "eng" is denied
    let tenant_b_eng =
        AuthenticatedPrincipal::with_groups("tenant-b", "charlie", vec!["eng".into()]).unwrap();
    assert!(!store.authorize(&tenant_b_eng, "conn-1", Some("db_eng")));

    // Subject-type namespace isolation: user literally named "eng" does not inherit group "eng"
    let user_named_eng = AuthenticatedPrincipal::new("tenant-a", "eng").unwrap();
    assert!(!store.authorize(&user_named_eng, "conn-1", Some("db_eng")));

    // GrantFilter distinguishes subject_type, subject_id, and legacy user_id
    let only_groups = store.list(&GrantFilter {
        subject_type: Some(GrantSubjectType::Group),
        ..Default::default()
    });
    assert_eq!(only_groups.len(), 2);
    let legacy_user_filter = store.list(&GrantFilter {
        user_id: Some("eng".into()),
        ..Default::default()
    });
    assert!(legacy_user_filter.is_empty());
}

#[test]
fn user_and_group_epochs_stay_monotonic_and_isolated() {
    let dir = TempDir::new().unwrap();
    let store = AccessGrantStore::empty();
    let user_key = AccessGrantKey::user("tenant-a", "alice", "conn-1");
    let group_key = AccessGrantKey::group("tenant-a", "eng", "conn-1");
    let other_tenant_key = AccessGrantKey::user("tenant-b", "bob", "conn-1");

    // Seed unrestricted grants
    for key in [&user_key, &group_key, &other_tenant_key] {
        store
            .commit_upsert(
                dir.path(),
                AccessGrant {
                    tenant_id: key.tenant_id.clone(),
                    subject_type: key.subject_type,
                    subject_id: key.subject_id.clone(),
                    connection_id: key.connection_id.clone(),
                    allowed_databases: None,
                },
            )
            .unwrap();
    }

    // Narrow group grant twice -> epoch advances to 2, then 3
    let (_, o1) = store
        .commit_upsert(
            dir.path(),
            AccessGrant {
                tenant_id: "tenant-a".into(),
                subject_type: GrantSubjectType::Group,
                subject_id: "eng".into(),
                connection_id: "conn-1".into(),
                allowed_databases: Some(vec!["db1".into(), "db2".into()]),
            },
        )
        .unwrap();
    let (_, o2) = store
        .commit_upsert(
            dir.path(),
            AccessGrant {
                tenant_id: "tenant-a".into(),
                subject_type: GrantSubjectType::Group,
                subject_id: "eng".into(),
                connection_id: "conn-1".into(),
                allowed_databases: Some(vec!["db1".into()]),
            },
        )
        .unwrap();
    assert!(o2.committed_epoch > o1.committed_epoch);

    // Now narrow user grant for the first time: its epoch MUST exceed o2.committed_epoch
    // so tasks admitted for alice (in group eng) under o2.committed_epoch are torn down.
    let (_, o3) = store
        .commit_upsert(
            dir.path(),
            AccessGrant {
                tenant_id: "tenant-a".into(),
                subject_type: GrantSubjectType::User,
                subject_id: "alice".into(),
                connection_id: "conn-1".into(),
                allowed_databases: Some(vec!["db1".into()]),
            },
        )
        .unwrap();
    assert!(o3.committed_epoch > o2.committed_epoch);
    // Unrelated tenant's epoch is completely untouched
    assert_eq!(store.current_epoch_for(&other_tenant_key), 1);
}

#[test]
fn group_grant_rejects_user_id_field_and_duplicate_subject_fields() {
    let group_with_user_id = r#"{
        "tenant_id": "tenant-a",
        "subject_type": "group",
        "user_id": "eng",
        "connection_id": "conn-1"
    }"#;
    assert!(serde_json::from_str::<AccessGrant>(group_with_user_id).is_err());
    assert!(serde_json::from_str::<AccessGrantKey>(group_with_user_id).is_err());

    let both_fields = r#"{
        "tenant_id": "tenant-a",
        "subject_type": "user",
        "subject_id": "alice",
        "user_id": "alice",
        "connection_id": "conn-1"
    }"#;
    assert!(serde_json::from_str::<AccessGrant>(both_fields).is_err());
    assert!(serde_json::from_str::<AccessGrantKey>(both_fields).is_err());
}

#[tokio::test]
async fn invalidated_session_stays_denied_after_capacity_eviction_while_active_sessions_survive() {
    let store = AccessGrantStore::empty();
    let now = Instant::now();
    let ttl = Duration::from_secs(60 * 60);

    let delayed_revoked = Uuid::new_v4();
    let live_session = Uuid::new_v4();
    let unregistered_session = Uuid::new_v4();
    let alice = AuthenticatedPrincipal::new("tenant-a", "alice").unwrap();

    store.register_active_session_at(delayed_revoked, now + ttl, now);
    store.register_active_session_at(live_session, now + ttl, now);

    // Delayed RPC's session logs out / rotates first.
    store.cancel_tasks_for_session_with_limit_at(delayed_revoked, now, 4);
    assert!(store.is_session_invalidated_at(delayed_revoked, now));

    // Subsequent invalidations exceed the map capacity, forcing eviction of
    // `delayed_revoked` before its retention window elapses.
    for offset in 1..=8 {
        let churn = Uuid::new_v4();
        let t = now + Duration::from_secs(offset);
        store.register_active_session_at(churn, t + ttl, t);
        store.cancel_tasks_for_session_with_limit_at(churn, t, 4);
    }

    let check_time = now + Duration::from_secs(10);
    assert!(
        store.is_session_invalidated_at(delayed_revoked, check_time),
        "evicted invalidation marker must stay fail-closed while within retention"
    );
    assert!(
        store.is_session_invalidated_at(unregistered_session, check_time),
        "untracked session must fail closed during capacity overflow"
    );
    assert!(
        !store.is_session_invalidated_at(live_session, check_time),
        "active non-revoked session must remain allowed during capacity overflow"
    );

    // Verify `register_task` itself rejects the evicted invalidated session and
    // accepts the still-live session.
    let dummy_handle = tokio::spawn(async {}).abort_handle();
    assert!(
        store
            .register_task(
                delayed_revoked,
                alice.clone(),
                vec!["conn-1".into()],
                dummy_handle.clone(),
            )
            .is_none(),
        "delayed RPC for evicted invalidated session must be refused at registration"
    );
    let reg = store.register_task(live_session, alice, vec!["conn-1".into()], dummy_handle);
    assert!(
        reg.is_some(),
        "live registered session must still register tasks during overflow"
    );
    drop(reg);

    // Once the active session expires, it is also denied while overflow holds.
    assert!(
        store.is_session_invalidated_at(live_session, now + ttl + Duration::from_secs(1)),
        "expired active session must be denied during overflow"
    );

    // Once the retention window has elapsed past all evicted markers, overflow clears.
    let after_retention = now + INVALIDATED_SESSION_RETENTION + Duration::from_secs(30);
    assert!(!store.is_session_invalidated_at(unregistered_session, after_retention));
}
