use std::fs;

use super::merge::{merge_payload, MergeContext, MergeOutcome, TOMBSTONE_RETENTION_DAYS};
use super::vault::{
    self, KdfParams, VaultEntry, VaultGroup, VaultK8sProfile, VaultPayload, VaultSshProfile,
    VaultTag, DEFAULT_VAULT_FILENAME,
};
use super::{EntrySecrets, SshSecrets};
use crate::models::{
    ConnectionGroup, ConnectionParams, ConnectionTag, DatabaseSelection, K8sConnection,
    SshConnection,
};

fn ssh_profile(id: &str, host: &str, password: Option<&str>) -> SshConnection {
    SshConnection {
        id: id.to_string(),
        name: format!("tunnel-{id}"),
        host: host.to_string(),
        port: 22,
        user: "deploy".to_string(),
        auth_type: Some("password".to_string()),
        password: password.map(str::to_string),
        key_file: None,
        key_passphrase: None,
        allow_passphrase_prompt: None,
        save_in_keychain: Some(true),
        jump_host_id: None,
        managed_by: None,
    }
}

fn vault_ssh(id: &str, host: &str, password: Option<&str>, updated_at: &str) -> VaultSshProfile {
    VaultSshProfile {
        profile: ssh_profile(id, host, password),
        updated_at: updated_at.to_string(),
        updated_by: "alice@box".to_string(),
        deleted: false,
    }
}

fn ssh_payload(profiles: Vec<VaultSshProfile>) -> VaultPayload {
    VaultPayload {
        ssh_profiles: profiles,
        ..Default::default()
    }
}

/// Argon2 parameters that keep the crypto tests fast. The production
/// parameters live in `export_crypto` and are exercised by its own tests.
fn cheap_kdf() -> KdfParams {
    KdfParams {
        m_cost: 8,
        t_cost: 1,
        p_cost: 1,
        ..KdfParams::default()
    }
}

fn params(host: &str, password: Option<&str>) -> ConnectionParams {
    ConnectionParams {
        driver: "mysql".to_string(),
        host: Some(host.to_string()),
        port: Some(3306),
        username: Some("app".to_string()),
        password: password.map(str::to_string),
        database: DatabaseSelection::Single("shop".to_string()),
        ..Default::default()
    }
}

fn entry(id: &str, host: &str, password: Option<&str>, updated_at: &str) -> VaultEntry {
    VaultEntry {
        id: id.to_string(),
        name: format!("conn-{id}"),
        params: params(host, password),
        group_id: None,
        tag_ids: None,
        environment: None,
        detect_json_in_text_columns: None,
        appearance: None,
        updated_at: updated_at.to_string(),
        updated_by: "alice@box".to_string(),
        deleted: false,
    }
}

fn payload(entries: Vec<VaultEntry>) -> VaultPayload {
    VaultPayload {
        entries,
        ..Default::default()
    }
}

fn ctx() -> MergeContext {
    MergeContext {
        now: "2026-09-15T12:00:00.000Z".to_string(),
        actor: "bob@laptop".to_string(),
        tombstone_cutoff: "2026-06-17T00:00:00.000Z".to_string(),
    }
}

fn outcomes(notes: &[super::merge::MergeNote]) -> Vec<MergeOutcome> {
    notes.iter().map(|n| n.outcome).collect()
}

mod merge {
    use super::*;

    #[test]
    fn pulls_an_entry_a_teammate_added() {
        let base = VaultPayload::default();
        let remote = payload(vec![entry("a", "db.internal", Some("s3cret"), "T1")]);
        let local = VaultPayload::default();

        let (merged, notes) = merge_payload(&base, &remote, &local, &ctx());

        assert_eq!(merged.entries.len(), 1);
        assert_eq!(merged.entries[0].params.password.as_deref(), Some("s3cret"));
        assert_eq!(outcomes(&notes), vec![MergeOutcome::PulledFromShare]);
    }

    #[test]
    fn pushes_an_entry_shared_here() {
        let base = VaultPayload::default();
        let remote = VaultPayload::default();
        let local = payload(vec![entry("a", "db.internal", Some("s3cret"), "T1")]);

        let (merged, notes) = merge_payload(&base, &remote, &local, &ctx());

        assert_eq!(merged.entries.len(), 1);
        // The push is stamped with this machine's clock and identity.
        assert_eq!(merged.entries[0].updated_at, ctx().now);
        assert_eq!(merged.entries[0].updated_by, ctx().actor);
        assert_eq!(outcomes(&notes), vec![MergeOutcome::PushedFromLocal]);
    }

    #[test]
    fn pulls_a_remote_edit_when_nothing_changed_here() {
        let base = payload(vec![entry("a", "old.host", Some("pw"), "T1")]);
        let remote = payload(vec![entry("a", "new.host", Some("pw"), "T2")]);
        let local = payload(vec![entry("a", "old.host", Some("pw"), "T1")]);

        let (merged, notes) = merge_payload(&base, &remote, &local, &ctx());

        assert_eq!(merged.entries[0].params.host.as_deref(), Some("new.host"));
        assert_eq!(outcomes(&notes), vec![MergeOutcome::PulledFromShare]);
    }

    #[test]
    fn local_wins_when_both_sides_changed() {
        let base = payload(vec![entry("a", "old.host", Some("pw"), "T1")]);
        let remote = payload(vec![entry("a", "their.host", Some("pw"), "T2")]);
        let local = payload(vec![entry("a", "my.host", Some("pw"), "T1")]);

        let (merged, notes) = merge_payload(&base, &remote, &local, &ctx());

        assert_eq!(merged.entries[0].params.host.as_deref(), Some("my.host"));
        assert_eq!(merged.entries[0].updated_by, ctx().actor);
        assert_eq!(outcomes(&notes), vec![MergeOutcome::ConflictLocalWins]);
    }

    #[test]
    fn a_password_change_here_reaches_the_share() {
        let base = payload(vec![entry("a", "db", Some("old-pw"), "T1")]);
        let remote = payload(vec![entry("a", "db", Some("old-pw"), "T1")]);
        let local = payload(vec![entry("a", "db", Some("new-pw"), "T1")]);

        let (merged, notes) = merge_payload(&base, &remote, &local, &ctx());

        assert_eq!(merged.entries[0].params.password.as_deref(), Some("new-pw"));
        assert_eq!(outcomes(&notes), vec![MergeOutcome::PushedFromLocal]);
    }

    #[test]
    fn deleting_here_leaves_a_tombstone_without_credentials() {
        let base = payload(vec![entry("a", "db", Some("s3cret"), "T1")]);
        let remote = payload(vec![entry("a", "db", Some("s3cret"), "T1")]);
        let local = VaultPayload::default();

        let (merged, notes) = merge_payload(&base, &remote, &local, &ctx());

        assert_eq!(merged.entries.len(), 1);
        assert!(merged.entries[0].deleted);
        assert!(merged.entries[0].params.password.is_none());
        assert!(merged.entries[0].params.host.is_none());
        assert_eq!(outcomes(&notes), vec![MergeOutcome::TombstonedLocally]);
    }

    #[test]
    fn deleting_something_a_teammate_edited_is_reported_as_a_conflict() {
        // The removal still wins, but their edit is being thrown away, so the
        // caller has to be able to say so rather than log routine housekeeping.
        let base = payload(vec![entry("a", "db", Some("pw"), "T1")]);
        let remote = payload(vec![entry("a", "db.moved", Some("new-pw"), "T2")]);
        let local = VaultPayload::default();

        let (merged, notes) = merge_payload(&base, &remote, &local, &ctx());

        assert!(merged.entries[0].deleted);
        assert_eq!(outcomes(&notes), vec![MergeOutcome::ConflictLocalWins]);
    }

    #[test]
    fn deleting_something_nobody_touched_is_not_a_conflict() {
        let base = payload(vec![entry("a", "db", Some("pw"), "T1")]);
        let remote = base.clone();
        let local = VaultPayload::default();

        let (_, notes) = merge_payload(&base, &remote, &local, &ctx());

        assert_eq!(outcomes(&notes), vec![MergeOutcome::TombstonedLocally]);
    }

    #[test]
    fn an_entry_never_synced_here_is_not_read_as_a_deletion() {
        // No base at all: a teammate's entry must be pulled, not tombstoned.
        let base = VaultPayload::default();
        let remote = payload(vec![entry("a", "db", Some("pw"), "T1")]);
        let local = VaultPayload::default();

        let (merged, notes) = merge_payload(&base, &remote, &local, &ctx());

        assert!(!merged.entries[0].deleted);
        assert_eq!(outcomes(&notes), vec![MergeOutcome::PulledFromShare]);
    }

    #[test]
    fn identical_sides_without_a_base_are_not_a_conflict() {
        // The situation on a first unlock, or after the base cache was lost.
        let base = VaultPayload::default();
        let remote = payload(vec![entry("a", "db", Some("pw"), "T1")]);
        let local = payload(vec![entry("a", "db", Some("pw"), "T9")]);

        let (merged, notes) = merge_payload(&base, &remote, &local, &ctx());

        assert_eq!(merged, remote, "nothing should be rewritten");
        assert!(notes.is_empty(), "no note for two identical records");
    }

    #[test]
    fn a_remote_tombstone_keeps_its_original_stamp() {
        let mut tombstone = entry("a", "db", None, "T1");
        tombstone.deleted = true;
        let base = payload(vec![entry("a", "db", Some("pw"), "T0")]);
        let remote = payload(vec![tombstone.clone()]);
        let local = VaultPayload::default();

        let (merged, _) = merge_payload(&base, &remote, &local, &ctx());

        // Re-stamping on every sync would keep the tombstone alive forever.
        assert_eq!(merged.entries[0].updated_at, "T1");
    }

    #[test]
    fn expired_tombstones_are_dropped() {
        let mut old = entry("a", "db", None, "2020-01-01T00:00:00.000Z");
        old.deleted = true;
        let base = payload(vec![old.clone()]);
        let remote = payload(vec![old]);
        let local = VaultPayload::default();

        let (merged, notes) = merge_payload(&base, &remote, &local, &ctx());

        assert!(merged.entries.is_empty());
        assert_eq!(outcomes(&notes), vec![MergeOutcome::TombstoneExpired]);
        assert!(TOMBSTONE_RETENTION_DAYS > 0);
    }

    #[test]
    fn two_members_adding_different_connections_keep_both() {
        let base = VaultPayload::default();
        let remote = payload(vec![entry("theirs", "their.db", Some("pw1"), "T1")]);
        let local = payload(vec![entry("mine", "my.db", Some("pw2"), "T1")]);

        let (merged, _) = merge_payload(&base, &remote, &local, &ctx());

        let mut ids: Vec<&str> = merged.entries.iter().map(|e| e.id.as_str()).collect();
        ids.sort_unstable();
        assert_eq!(ids, vec!["mine", "theirs"]);
    }

    #[test]
    fn an_ssh_profile_travels_with_its_credentials() {
        // The point of sharing profiles at all: a teammate receiving the
        // connection must also receive a usable tunnel.
        let base = VaultPayload::default();
        let remote = ssh_payload(vec![vault_ssh(
            "s1",
            "bastion.internal",
            Some("tunnel-pw"),
            "T1",
        )]);
        let local = VaultPayload::default();

        let (merged, notes) = merge_payload(&base, &remote, &local, &ctx());

        assert_eq!(merged.ssh_profiles.len(), 1);
        assert_eq!(
            merged.ssh_profiles[0].profile.password.as_deref(),
            Some("tunnel-pw")
        );
        assert_eq!(outcomes(&notes), vec![MergeOutcome::PulledFromShare]);
    }

    #[test]
    fn an_ssh_profile_edited_here_wins_a_conflict() {
        let base = ssh_payload(vec![vault_ssh("s1", "old.bastion", Some("pw"), "T1")]);
        let remote = ssh_payload(vec![vault_ssh("s1", "their.bastion", Some("pw"), "T2")]);
        let local = ssh_payload(vec![vault_ssh("s1", "my.bastion", Some("pw"), "T1")]);

        let (merged, notes) = merge_payload(&base, &remote, &local, &ctx());

        assert_eq!(merged.ssh_profiles[0].profile.host, "my.bastion");
        assert_eq!(merged.ssh_profiles[0].updated_by, ctx().actor);
        assert_eq!(outcomes(&notes), vec![MergeOutcome::ConflictLocalWins]);
    }

    #[test]
    fn removing_an_ssh_profile_leaves_a_tombstone_without_credentials() {
        let base = ssh_payload(vec![vault_ssh("s1", "bastion", Some("tunnel-pw"), "T1")]);
        let remote = base.clone();
        let local = VaultPayload::default();

        let (merged, notes) = merge_payload(&base, &remote, &local, &ctx());

        assert!(merged.ssh_profiles[0].deleted);
        assert!(merged.ssh_profiles[0].profile.password.is_none());
        assert!(merged.ssh_profiles[0].profile.key_passphrase.is_none());
        assert_eq!(outcomes(&notes), vec![MergeOutcome::TombstonedLocally]);
    }

    #[test]
    fn an_unchanged_ssh_profile_is_not_rewritten() {
        // Guards against a sync loop: materialising a profile locally and
        // reading it back must compare equal to what the vault holds.
        let profile = vault_ssh("s1", "bastion", Some("pw"), "T1");
        let base = ssh_payload(vec![profile.clone()]);
        let remote = base.clone();
        let local = base.clone();

        let (merged, notes) = merge_payload(&base, &remote, &local, &ctx());

        assert_eq!(merged, remote);
        assert!(notes.is_empty());
    }

    #[test]
    fn a_k8s_tunnel_travels_with_the_connection() {
        let profile = |name: &str, updated_at: &str| VaultK8sProfile {
            profile: K8sConnection {
                id: "k1".to_string(),
                name: name.to_string(),
                context: "prod-cluster".to_string(),
                namespace: "data".to_string(),
                resource_type: "service".to_string(),
                resource_name: "postgres".to_string(),
                port: 5432,
                kubectl_path: None,
                kubeconfig_path: None,
                managed_by: None,
            },
            updated_at: updated_at.to_string(),
            updated_by: "alice@box".to_string(),
            deleted: false,
        };
        let payload = |profiles: Vec<VaultK8sProfile>| VaultPayload {
            k8s_profiles: profiles,
            ..Default::default()
        };

        // Pulled from the share when a teammate added it.
        let (merged, notes) = merge_payload(
            &VaultPayload::default(),
            &payload(vec![profile("prod", "T1")]),
            &VaultPayload::default(),
            &ctx(),
        );
        assert_eq!(merged.k8s_profiles[0].profile.resource_name, "postgres");
        assert_eq!(outcomes(&notes), vec![MergeOutcome::PulledFromShare]);

        // A remote edit lands when nothing changed here.
        let (merged, _) = merge_payload(
            &payload(vec![profile("prod", "T1")]),
            &payload(vec![profile("production", "T2")]),
            &payload(vec![profile("prod", "T1")]),
            &ctx(),
        );
        assert_eq!(merged.k8s_profiles[0].profile.name, "production");
    }

    #[test]
    fn groups_and_tags_merge_like_entries() {
        let group = |name: &str, updated_at: &str| VaultGroup {
            group: ConnectionGroup {
                id: "g1".to_string(),
                name: name.to_string(),
                collapsed: false,
                sort_order: 0,
                parent_id: None,
            },
            updated_at: updated_at.to_string(),
            deleted: false,
        };
        let tag = |name: &str, updated_at: &str| VaultTag {
            tag: ConnectionTag {
                id: "t1".to_string(),
                name: name.to_string(),
                color: "#f97316".to_string(),
            },
            updated_at: updated_at.to_string(),
            deleted: false,
        };

        let base = VaultPayload {
            groups: vec![group("Staging", "T1")],
            tags: vec![tag("legacy", "T1")],
            ..Default::default()
        };
        let remote = VaultPayload {
            groups: vec![group("Production", "T2")],
            tags: vec![tag("legacy", "T1")],
            ..Default::default()
        };
        let local = VaultPayload {
            groups: vec![group("Staging", "T1")],
            tags: vec![tag("critical", "T1")],
            ..Default::default()
        };

        let (merged, _) = merge_payload(&base, &remote, &local, &ctx());

        assert_eq!(merged.groups[0].group.name, "Production");
        assert_eq!(merged.tags[0].tag.name, "critical");
    }
}

mod vault_file {
    use super::*;

    fn seeded_payload() -> VaultPayload {
        payload(vec![entry("a", "db.internal", Some("s3cret"), "T1")])
    }

    #[test]
    fn the_right_password_opens_the_payload() {
        let kdf = cheap_kdf();
        let key = vault::derive_key("correct horse", &kdf).unwrap();
        let file = vault::create(kdf, &key, &seeded_payload()).unwrap();

        assert!(vault::verify_key(&file, &key));
        let opened = vault::open_payload(&file, &key).unwrap();
        assert_eq!(opened, seeded_payload());
    }

    #[test]
    fn a_wrong_password_is_rejected_before_the_payload_is_touched() {
        let kdf = cheap_kdf();
        let key = vault::derive_key("correct horse", &kdf).unwrap();
        let file = vault::create(kdf.clone(), &key, &seeded_payload()).unwrap();

        let wrong = vault::derive_key("battery staple", &kdf).unwrap();
        assert!(!vault::verify_key(&file, &wrong));
        assert!(vault::open_payload(&file, &wrong).is_err());
    }

    #[test]
    fn credentials_are_not_readable_in_the_file_itself() {
        let kdf = cheap_kdf();
        let key = vault::derive_key("pw", &kdf).unwrap();
        let file = vault::create(kdf, &key, &seeded_payload()).unwrap();

        let json = serde_json::to_string(&file).unwrap();
        assert!(!json.contains("s3cret"));
        assert!(!json.contains("db.internal"));
    }

    #[test]
    fn resealing_bumps_the_revision() {
        let kdf = cheap_kdf();
        let key = vault::derive_key("pw", &kdf).unwrap();
        let mut file = vault::create(kdf, &key, &VaultPayload::default()).unwrap();
        assert_eq!(file.revision, 1);

        vault::reseal(&mut file, &key, &seeded_payload()).unwrap();

        assert_eq!(file.revision, 2);
        assert_eq!(vault::open_payload(&file, &key).unwrap(), seeded_payload());
    }

    #[test]
    fn write_then_read_round_trips_and_leaves_no_temp_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DEFAULT_VAULT_FILENAME);
        let kdf = cheap_kdf();
        let key = vault::derive_key("pw", &kdf).unwrap();
        let file = vault::create(kdf, &key, &seeded_payload()).unwrap();

        vault::write(&path, &file).unwrap();
        let read_back = vault::read(&path).unwrap().unwrap();

        assert_eq!(read_back.revision, file.revision);
        assert_eq!(
            vault::open_payload(&read_back, &key).unwrap(),
            seeded_payload()
        );
        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "temp files left behind: {leftovers:?}"
        );
    }

    #[test]
    fn overwriting_an_existing_vault_works() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DEFAULT_VAULT_FILENAME);
        let kdf = cheap_kdf();
        let key = vault::derive_key("pw", &kdf).unwrap();
        let mut file = vault::create(kdf, &key, &VaultPayload::default()).unwrap();

        vault::write(&path, &file).unwrap();
        vault::reseal(&mut file, &key, &seeded_payload()).unwrap();
        vault::write(&path, &file).unwrap();

        let read_back = vault::read(&path).unwrap().unwrap();
        assert_eq!(read_back.revision, 2);
    }

    #[test]
    fn a_missing_vault_reads_as_none() {
        let dir = tempfile::tempdir().unwrap();
        assert!(vault::read(&dir.path().join("nothing.json"))
            .unwrap()
            .is_none());
    }

    #[test]
    fn a_foreign_json_file_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("other.json");
        fs::write(&path, r#"{"hello":"world"}"#).unwrap();
        assert!(vault::read(&path).is_err());
    }

    #[test]
    fn the_base_cache_round_trips_and_ignores_another_key() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(vault::BASE_CACHE_FILENAME);
        let kdf = cheap_kdf();
        let key = vault::derive_key("pw", &kdf).unwrap();
        let other = vault::derive_key("другой", &kdf).unwrap();

        let cache = vault::seal_base_cache(&key, 7, &seeded_payload()).unwrap();
        fs::write(&path, serde_json::to_string(&cache).unwrap()).unwrap();

        assert_eq!(
            vault::read_base_cache(&path, &key),
            Some(seeded_payload()),
            "the owner reads its own base"
        );
        assert_eq!(
            vault::read_base_cache(&path, &other),
            None,
            "a base sealed with another key is ignored, never guessed"
        );
    }

    #[test]
    fn a_folder_resolves_to_the_default_file_name() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            vault::resolve_vault_path(dir.path()),
            dir.path().join(DEFAULT_VAULT_FILENAME)
        );
        let explicit = dir.path().join("team.json");
        assert_eq!(vault::resolve_vault_path(&explicit), explicit);
    }
}

mod locking {
    use super::*;

    #[test]
    fn a_second_holder_is_refused_and_the_lock_frees_on_drop() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DEFAULT_VAULT_FILENAME);
        let lock_path = vault::lock_path_for(&path);

        let held = vault::VaultLock::acquire(&path).unwrap();
        assert!(lock_path.is_file());

        // Simulate the contended case without waiting out the retry budget:
        // the lock file exists, so creating it exclusively must fail.
        assert!(fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock_path)
            .is_err());

        drop(held);
        assert!(!lock_path.exists(), "the lock must not outlive its holder");
        vault::VaultLock::acquire(&path).unwrap();
    }

    #[test]
    fn a_stale_lock_is_broken() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DEFAULT_VAULT_FILENAME);
        let lock_path = vault::lock_path_for(&path);
        fs::write(&lock_path, "someone who crashed").unwrap();

        // Age the lock past the staleness threshold.
        let stale = std::time::SystemTime::now() - std::time::Duration::from_secs(600);
        filetime::set_file_mtime(&lock_path, filetime::FileTime::from_system_time(stale)).unwrap();

        let lock = vault::VaultLock::acquire(&path).expect("a stale lock must not block the team");
        drop(lock);
    }
}

mod appearance {
    use super::*;
    use crate::models::{ConnectionAppearance, IconOverride};

    fn look(icon: Option<IconOverride>, color: Option<&str>) -> ConnectionAppearance {
        ConnectionAppearance {
            icon,
            accent_color: color.map(str::to_string),
        }
    }

    #[test]
    fn a_colour_and_an_emoji_are_shareable() {
        let local = look(
            Some(IconOverride::Emoji {
                value: "🐘".to_string(),
            }),
            Some("#f97316"),
        );
        assert_eq!(vault::strip_local_appearance(Some(&local)), Some(local));
    }

    #[test]
    fn an_uploaded_image_does_not_travel_but_its_colour_does() {
        // The path points into this machine's data directory; a teammate
        // would resolve it to nothing.
        let local = look(
            Some(IconOverride::Image {
                path: "connection-icons/abc.png".to_string(),
            }),
            Some("#f97316"),
        );
        let shared = vault::strip_local_appearance(Some(&local)).unwrap();
        assert!(shared.icon.is_none());
        assert_eq!(shared.accent_color.as_deref(), Some("#f97316"));
    }

    #[test]
    fn an_image_with_nothing_else_leaves_nothing_to_share() {
        let local = look(
            Some(IconOverride::Image {
                path: "connection-icons/abc.png".to_string(),
            }),
            None,
        );
        assert_eq!(vault::strip_local_appearance(Some(&local)), None);
        assert_eq!(vault::strip_local_appearance(None), None);
    }

    #[test]
    fn the_teams_look_wins_over_the_members_one() {
        let shared = look(
            Some(IconOverride::Pack {
                id: "postgres".to_string(),
            }),
            Some("#2563eb"),
        );
        let local = look(None, Some("#dc2626"));
        let merged = vault::merge_appearance(Some(&shared), Some(&local)).unwrap();
        assert_eq!(merged, shared);
    }

    #[test]
    fn a_members_uploaded_image_survives_a_team_without_an_icon() {
        // The share cannot carry an image, so overwriting one with nothing
        // would silently undo a choice the member cannot get back.
        let image = IconOverride::Image {
            path: "connection-icons/abc.png".to_string(),
        };
        let shared = look(None, Some("#2563eb"));
        let local = look(Some(image.clone()), None);

        let merged = vault::merge_appearance(Some(&shared), Some(&local)).unwrap();
        assert_eq!(merged.icon, Some(image.clone()));
        assert_eq!(merged.accent_color.as_deref(), Some("#2563eb"));

        // And with no team appearance at all it is still kept.
        let merged = vault::merge_appearance(None, Some(&local)).unwrap();
        assert_eq!(merged.icon, Some(image));
    }

    #[test]
    fn nothing_anywhere_stays_nothing() {
        assert_eq!(vault::merge_appearance(None, None), None);
    }
}

mod secrets {
    use super::*;

    #[test]
    fn blank_secrets_are_read_as_absent() {
        let mut p = params("db", Some("   "));
        p.ssh_password = Some(String::new());
        let secrets = EntrySecrets::from_params(&p);

        assert_eq!(secrets, EntrySecrets::default());
    }

    #[test]
    fn an_edit_that_omits_the_password_keeps_the_shared_one() {
        // The connection modal only sends a password back when the user
        // retyped it. Treating "absent" as "cleared" would wipe the
        // credential for the whole team.
        let mut stored = EntrySecrets::from_params(&params("db", Some("team-pw")));
        stored.ssh_password = Some("ssh-pw".to_string());

        let mut edited = params("db.new", None);
        edited.ssh_enabled = Some(true);
        stored.overlay(&edited);

        assert_eq!(stored.password.as_deref(), Some("team-pw"));
        assert_eq!(stored.ssh_password.as_deref(), Some("ssh-pw"));
    }

    #[test]
    fn a_retyped_password_replaces_the_shared_one() {
        let mut stored = EntrySecrets::from_params(&params("db", Some("old-pw")));
        stored.overlay(&params("db", Some("new-pw")));
        assert_eq!(stored.password.as_deref(), Some("new-pw"));
    }

    #[test]
    fn turning_the_ssh_tunnel_off_drops_the_ssh_secrets() {
        let mut stored = EntrySecrets::from_params(&params("db", Some("pw")));
        stored.ssh_password = Some("ssh-pw".to_string());
        stored.ssh_key_passphrase = Some("phrase".to_string());

        let mut edited = params("db", None);
        edited.ssh_enabled = Some(false);
        stored.overlay(&edited);

        assert!(stored.ssh_password.is_none());
        assert!(stored.ssh_key_passphrase.is_none());
        // The database password is untouched by an SSH change.
        assert_eq!(stored.password.as_deref(), Some("pw"));
    }

    #[test]
    fn an_ssh_edit_that_omits_the_password_keeps_the_shared_one() {
        let mut stored = SshSecrets {
            password: Some("tunnel-pw".to_string()),
            key_passphrase: Some("phrase".to_string()),
        };
        stored.overlay(&SshSecrets::default());

        assert_eq!(stored.password.as_deref(), Some("tunnel-pw"));
        assert_eq!(stored.key_passphrase.as_deref(), Some("phrase"));
    }

    #[test]
    fn a_retyped_tunnel_password_replaces_the_shared_one() {
        let mut stored = SshSecrets {
            password: Some("old".to_string()),
            key_passphrase: None,
        };
        stored.overlay(&SshSecrets {
            password: Some("new".to_string()),
            key_passphrase: None,
        });

        assert_eq!(stored.password.as_deref(), Some("new"));
    }

    #[test]
    fn secrets_round_trip_through_params() {
        let mut source = params("db", Some("pw"));
        source.ssh_password = Some("ssh-pw".to_string());
        let secrets = EntrySecrets::from_params(&source);

        let mut target = params("db", None);
        secrets.apply_to(&mut target);

        assert_eq!(target.password.as_deref(), Some("pw"));
        assert_eq!(target.ssh_password.as_deref(), Some("ssh-pw"));
    }
}

mod local_side {
    use super::*;
    use crate::models::{ConnectionsFile, SavedConnection};
    use crate::team_share::local::{
        apply_payload, build_payload, is_team, leave_share, reconcile_k8s_flags, wanted_profiles,
        LocalFiles, LocalRemovals, SecretMaps,
    };
    use crate::team_share::SOURCE_ID;

    fn saved(id: &str, managed_by: Option<&str>) -> SavedConnection {
        SavedConnection {
            id: id.to_string(),
            name: format!("conn-{id}"),
            params: params("db", None),
            group_id: None,
            sort_order: None,
            detect_json_in_text_columns: None,
            appearance: None,
            tag_ids: None,
            environment: None,
            managed: false,
            plugin_secret_keys: Vec::new(),
            managed_by: managed_by.map(str::to_string),
        }
    }

    fn group(id: &str, parent_id: Option<&str>) -> ConnectionGroup {
        ConnectionGroup {
            id: id.to_string(),
            name: format!("group-{id}"),
            collapsed: false,
            sort_order: 0,
            parent_id: parent_id.map(str::to_string),
        }
    }

    fn tag(id: &str) -> ConnectionTag {
        ConnectionTag {
            id: id.to_string(),
            name: format!("tag-{id}"),
            color: "#f97316".to_string(),
        }
    }

    fn k8s(id: &str, managed_by: Option<&str>) -> K8sConnection {
        K8sConnection {
            id: id.to_string(),
            name: format!("tunnel-{id}"),
            context: "prod".to_string(),
            namespace: "default".to_string(),
            resource_type: "service".to_string(),
            resource_name: "db".to_string(),
            port: 5432,
            kubectl_path: None,
            kubeconfig_path: None,
            managed_by: managed_by.map(str::to_string),
        }
    }

    fn files(connections: Vec<SavedConnection>) -> LocalFiles {
        LocalFiles {
            connections: ConnectionsFile {
                connections,
                ..ConnectionsFile::default()
            },
            ..LocalFiles::default()
        }
    }

    fn group_tombstone(id: &str) -> VaultGroup {
        VaultGroup {
            group: group(id, None),
            updated_at: "T2".to_string(),
            deleted: true,
        }
    }

    fn tag_tombstone(id: &str) -> VaultTag {
        VaultTag {
            tag: tag(id),
            updated_at: "T2".to_string(),
            deleted: true,
        }
    }

    #[test]
    fn only_the_team_share_owns_what_it_flags() {
        assert!(is_team(&Some(SOURCE_ID.to_string())));
        assert!(!is_team(&None));
        assert!(!is_team(&Some("another-source".to_string())));
    }

    #[test]
    fn the_local_payload_carries_only_shared_connections_with_their_secrets() {
        let local = files(vec![
            saved("shared", Some(SOURCE_ID)),
            saved("local", None),
            saved("plugin", Some("another-source")),
        ]);
        let mut secrets = SecretMaps::default();
        secrets.connections.insert(
            "shared".to_string(),
            EntrySecrets::from_params(&params("db", Some("team-pw"))),
        );

        let payload = build_payload(
            &local,
            &secrets,
            &VaultPayload::default(),
            &LocalRemovals::default(),
        );

        assert_eq!(payload.entries.len(), 1);
        assert_eq!(payload.entries[0].id, "shared");
        assert_eq!(
            payload.entries[0].params.password.as_deref(),
            Some("team-pw")
        );
    }

    #[test]
    fn a_shared_ssh_profile_travels_without_this_machines_flag() {
        let mut shared = saved("c1", Some(SOURCE_ID));
        shared.params.ssh_enabled = Some(true);
        shared.params.ssh_connection_id = Some("s1".to_string());
        let mut local = files(vec![shared]);
        let mut profile = ssh_profile("s1", "bastion", None);
        profile.managed_by = Some(SOURCE_ID.to_string());
        local.ssh = vec![profile];

        let payload = build_payload(
            &local,
            &SecretMaps::default(),
            &VaultPayload::default(),
            &LocalRemovals::default(),
        );

        assert_eq!(payload.ssh_profiles.len(), 1);
        assert_eq!(payload.ssh_profiles[0].profile.managed_by, None);
    }

    #[test]
    fn a_pulled_connection_lands_flagged_and_without_secrets() {
        let mut local = files(vec![]);
        let remote = payload(vec![entry("c1", "db", Some("team-pw"), "T1")]);

        let secrets = apply_payload(&mut local, &remote);

        let landed = &local.connections.connections[0];
        assert!(is_team(&landed.managed_by));
        assert!(landed.params.password.is_none());
        assert_eq!(
            secrets.connections["c1"].password.as_deref(),
            Some("team-pw")
        );
    }

    #[test]
    fn a_teammates_deletion_leaves_a_local_connection_with_the_same_id_alone() {
        let mut local = files(vec![saved("c1", None)]);
        let mut tombstone = entry("c1", "db", None, "T2");
        tombstone.deleted = true;

        apply_payload(&mut local, &payload(vec![tombstone]));

        assert_eq!(local.connections.connections.len(), 1);
    }

    #[test]
    fn a_dropped_group_stays_while_a_local_connection_still_uses_it() {
        let mut shared = saved("shared", Some(SOURCE_ID));
        shared.group_id = Some("g1".to_string());
        let mut mine = saved("mine", None);
        mine.group_id = Some("g1".to_string());
        let mut local = files(vec![shared, mine]);
        local.connections.groups = vec![group("g1", None)];

        let remote = VaultPayload {
            groups: vec![group_tombstone("g1")],
            ..Default::default()
        };
        apply_payload(&mut local, &remote);

        let connections = &local.connections.connections;
        // The shared connection follows the team out of the group…
        assert_eq!(connections[0].group_id, None);
        // …the local one keeps its organisation, and so does the group.
        assert_eq!(connections[1].group_id.as_deref(), Some("g1"));
        assert_eq!(local.connections.groups.len(), 1);
    }

    #[test]
    fn a_dropped_group_used_by_a_local_subgroup_stays_too() {
        let mut mine = saved("mine", None);
        mine.group_id = Some("child".to_string());
        let mut local = files(vec![mine]);
        local.connections.groups = vec![group("parent", None), group("child", Some("parent"))];

        let remote = VaultPayload {
            groups: vec![group_tombstone("parent")],
            ..Default::default()
        };
        apply_payload(&mut local, &remote);

        assert_eq!(local.connections.groups.len(), 2);
    }

    #[test]
    fn a_dropped_group_nobody_here_uses_goes_and_its_subgroups_become_roots() {
        let mut shared = saved("shared", Some(SOURCE_ID));
        shared.group_id = Some("parent".to_string());
        let mut local = files(vec![shared]);
        local.connections.groups = vec![group("parent", None), group("child", Some("parent"))];

        let remote = VaultPayload {
            groups: vec![group_tombstone("parent")],
            ..Default::default()
        };
        apply_payload(&mut local, &remote);

        let groups = &local.connections.groups;
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].id, "child");
        assert_eq!(groups[0].parent_id, None);
    }

    #[test]
    fn a_dropped_tag_leaves_the_shared_connections_only() {
        let mut shared = saved("shared", Some(SOURCE_ID));
        shared.tag_ids = Some(vec!["t1".to_string()]);
        let mut mine = saved("mine", None);
        mine.tag_ids = Some(vec!["t1".to_string()]);
        let mut local = files(vec![shared, mine]);
        local.connections.tags = vec![tag("t1")];

        let remote = VaultPayload {
            tags: vec![tag_tombstone("t1")],
            ..Default::default()
        };
        apply_payload(&mut local, &remote);

        let connections = &local.connections.connections;
        assert_eq!(connections[0].tag_ids, Some(vec![]));
        assert_eq!(connections[1].tag_ids, Some(vec!["t1".to_string()]));
        assert_eq!(local.connections.tags.len(), 1);
    }

    #[test]
    fn a_dropped_tag_nobody_here_wears_goes() {
        let mut shared = saved("shared", Some(SOURCE_ID));
        shared.tag_ids = Some(vec!["t1".to_string()]);
        let mut local = files(vec![shared]);
        local.connections.tags = vec![tag("t1")];

        let remote = VaultPayload {
            tags: vec![tag_tombstone("t1")],
            ..Default::default()
        };
        apply_payload(&mut local, &remote);

        assert!(local.connections.tags.is_empty());
    }

    #[test]
    fn leaving_an_open_share_gives_the_credentials_back() {
        let mut local = files(vec![saved("shared", Some(SOURCE_ID)), saved("mine", None)]);
        let mut profile = ssh_profile("s1", "bastion", None);
        profile.managed_by = Some(SOURCE_ID.to_string());
        local.ssh = vec![profile];
        let mut secrets = SecretMaps::default();
        secrets.connections.insert(
            "shared".to_string(),
            EntrySecrets::from_params(&params("db", Some("team-pw"))),
        );
        secrets.ssh.insert(
            "s1".to_string(),
            SshSecrets {
                password: Some("tunnel-pw".to_string()),
                key_passphrase: None,
            },
        );

        let outcome = leave_share(&mut local, true, Some(&secrets));

        let kept = &local.connections.connections[0];
        assert_eq!(kept.managed_by, None);
        assert_eq!(kept.params.password.as_deref(), Some("team-pw"));
        assert_eq!(local.ssh[0].managed_by, None);
        assert_eq!(local.ssh[0].password.as_deref(), Some("tunnel-pw"));
        assert_eq!(outcome.restored_connections, vec!["shared".to_string()]);
        assert_eq!(outcome.restored_ssh_profiles, vec!["s1".to_string()]);
        assert_eq!(outcome.kept_without_credentials, 0);
    }

    #[test]
    fn leaving_a_locked_share_keeps_the_connections_without_credentials() {
        let mut local = files(vec![saved("shared", Some(SOURCE_ID))]);

        let outcome = leave_share(&mut local, true, None);

        assert_eq!(local.connections.connections[0].managed_by, None);
        assert!(local.connections.connections[0].params.password.is_none());
        assert_eq!(outcome.kept_without_credentials, 1);
    }

    #[test]
    fn leaving_without_keeping_drops_only_the_team_share_records() {
        let mut local = files(vec![
            saved("shared", Some(SOURCE_ID)),
            saved("mine", None),
            saved("plugin", Some("another-source")),
        ]);
        local.k8s = vec![k8s("k1", Some(SOURCE_ID)), k8s("k2", None)];

        leave_share(&mut local, false, None);

        let ids: Vec<&str> = local
            .connections
            .connections
            .iter()
            .map(|c| c.id.as_str())
            .collect();
        assert_eq!(ids, vec!["mine", "plugin"]);
        assert_eq!(local.k8s.len(), 1);
        assert_eq!(local.k8s[0].id, "k2");
    }

    #[test]
    fn tunnels_follow_the_shared_connections_that_use_them() {
        let mut shared = saved("shared", Some(SOURCE_ID));
        shared.params.k8s_enabled = Some(true);
        shared.params.k8s_connection_id = Some("k1".to_string());
        shared.params.ssh_enabled = Some(true);
        shared.params.ssh_connection_id = Some("s1".to_string());
        let mut mine = saved("mine", None);
        mine.params.k8s_enabled = Some(true);
        mine.params.k8s_connection_id = Some("k2".to_string());
        let local = files(vec![shared, mine]);

        let (wanted_ssh, wanted_k8s) = wanted_profiles(&local.connections, &local.ssh);
        assert!(wanted_ssh.contains("s1"));
        assert!(wanted_k8s.contains("k1"));
        assert!(!wanted_k8s.contains("k2"));

        let mut tunnels = vec![
            k8s("k1", None),
            k8s("k2", Some(SOURCE_ID)),
            k8s("k3", Some("another-source")),
        ];
        assert!(reconcile_k8s_flags(&mut tunnels, &wanted_k8s));
        assert!(is_team(&tunnels[0].managed_by));
        assert_eq!(tunnels[1].managed_by, None);
        assert_eq!(tunnels[2].managed_by.as_deref(), Some("another-source"));
        assert!(!reconcile_k8s_flags(&mut tunnels, &wanted_k8s));
    }

    fn shared_base(ids: &[&str]) -> VaultPayload {
        payload(
            ids.iter()
                .map(|id| entry(id, "db", Some("team-pw"), "T1"))
                .collect(),
        )
    }

    #[test]
    fn a_shared_connection_missing_here_travels_unchanged_unless_deleted_here() {
        // The file lost "gone" (a stale copy written over a sync result, say)
        // but nobody here deleted it: the share must not read that as a
        // deletion.
        let local = files(vec![saved("kept", Some(SOURCE_ID))]);
        let base = shared_base(&["kept", "gone"]);

        let payload = build_payload(
            &local,
            &SecretMaps::default(),
            &base,
            &LocalRemovals::default(),
        );

        let carried = payload.entries.iter().find(|e| e.id == "gone").unwrap();
        assert_eq!(carried, &base.entries[1]);
        let (merged, _) = merge_payload(&base, &base, &payload, &ctx());
        assert!(merged.entries.iter().all(|e| !e.deleted));
    }

    #[test]
    fn a_shared_connection_deleted_here_is_tombstoned() {
        let local = files(vec![saved("kept", Some(SOURCE_ID))]);
        let base = shared_base(&["kept", "gone"]);
        let mut removals = LocalRemovals::default();
        removals.record(crate::managed::ManagedKind::Connection, "gone");

        let payload = build_payload(&local, &SecretMaps::default(), &base, &removals);

        assert!(payload.entries.iter().all(|e| e.id != "gone"));
        let (merged, _) = merge_payload(&base, &base, &payload, &ctx());
        assert!(merged.entries.iter().any(|e| e.id == "gone" && e.deleted));
    }

    #[test]
    fn a_synced_removal_is_forgotten_and_a_newer_one_kept() {
        let mut removals = LocalRemovals::default();
        removals.record(crate::managed::ManagedKind::Connection, "a");
        let synced = removals.clone();
        removals.record(crate::managed::ManagedKind::SshProfile, "s");

        removals.forget(&synced);

        assert!(removals.connections.is_empty());
        assert!(removals.ssh.contains("s"));
    }

    #[test]
    fn a_shared_profile_brings_its_jump_hosts() {
        let mut shared = saved("shared", Some(SOURCE_ID));
        shared.params.ssh_enabled = Some(true);
        shared.params.ssh_connection_id = Some("inner".to_string());
        let mut local = files(vec![shared]);
        let mut inner = ssh_profile("inner", "db-host", None);
        inner.jump_host_id = Some("middle".to_string());
        let mut middle = ssh_profile("middle", "hop", None);
        middle.jump_host_id = Some("outer".to_string());
        local.ssh = vec![
            inner,
            middle,
            ssh_profile("outer", "bastion", None),
            ssh_profile("other", "x", None),
        ];

        let (wanted_ssh, _) = wanted_profiles(&local.connections, &local.ssh);

        assert_eq!(wanted_ssh.len(), 3);
        assert!(wanted_ssh.contains("outer"));
        assert!(!wanted_ssh.contains("other"));
    }
}

/// Membership changes and syncs against a real vault in a temp directory, with
/// a sync step that can be made to fail before or after the vault is written.
mod membership_side {
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};

    use zeroize::Zeroizing;

    use super::{cheap_kdf, entry, params, payload};
    use crate::credential_cache::CredentialCache;
    use crate::managed::ManagedKind;
    use crate::models::{ConnectionsFile, SavedConnection};
    use crate::persistence;
    use crate::runtime::events::NoopRuntimeEvents;
    use crate::runtime::paths::FixedRuntimePaths;
    use crate::runtime::secrets::RuntimeSecrets;
    use crate::runtime::RuntimeContext;
    use crate::team_share::membership::{disable_with, set_connections_shared_with};
    use crate::team_share::vault::{self, VaultPayload};
    use crate::team_share::{
        open_session, sync_session, Session, SyncFailure, SyncReport, TeamShareState, SOURCE_ID,
    };

    #[derive(Default)]
    struct MemorySecrets(Mutex<HashMap<String, String>>);

    impl RuntimeSecrets for MemorySecrets {
        fn get(&self, account: &str) -> Result<Option<String>, String> {
            Ok(self.0.lock().unwrap().get(account).cloned())
        }
        fn set(&self, account: &str, secret: &str) -> Result<(), String> {
            self.0
                .lock()
                .unwrap()
                .insert(account.to_string(), secret.to_string());
            Ok(())
        }
        fn delete(&self, account: &str) -> Result<(), String> {
            self.0.lock().unwrap().remove(account);
            Ok(())
        }
    }

    struct Fixture {
        _dir: tempfile::TempDir,
        runtime: RuntimeContext,
        secrets: Arc<MemorySecrets>,
        cache: CredentialCache,
        state: TeamShareState,
        key: Zeroizing<[u8; 32]>,
        vault_path: PathBuf,
    }

    impl Fixture {
        /// A local connection "c1" with its password in the keychain, and an
        /// unlocked share holding `remote`.
        fn new(remote: VaultPayload) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let secrets = Arc::new(MemorySecrets::default());
            let runtime = RuntimeContext::new(
                Arc::new(FixedRuntimePaths::new(dir.path().into(), dir.path().into())),
                Arc::new(NoopRuntimeEvents),
                secrets.clone(),
            );
            let mut c1 = saved("c1");
            c1.params.save_in_keychain = Some(true);
            secrets.set("c1:db", "local-pw").unwrap();
            write_connections(
                &runtime,
                ConnectionsFile {
                    connections: vec![c1],
                    ..Default::default()
                },
            );

            let kdf = cheap_kdf();
            let key = vault::derive_key("master", &kdf).unwrap();
            let file = vault::create(kdf, &key, &remote).unwrap();
            let vault_path = dir.path().join("share").join("team.vault");
            std::fs::create_dir_all(vault_path.parent().unwrap()).unwrap();
            vault::write(&vault_path, &file).unwrap();

            let state = TeamShareState::default();
            open_session(&runtime, &state, key.clone(), vault_path.clone(), &file).unwrap();
            Self {
                _dir: dir,
                runtime,
                secrets,
                cache: CredentialCache::default(),
                state,
                key,
                vault_path,
            }
        }

        fn share(
            &self,
            shared: bool,
            sync: &mut dyn FnMut(
                &RuntimeContext,
                &TeamShareState,
                &mut Session,
            ) -> Result<SyncReport, SyncFailure>,
        ) -> Result<(), String> {
            set_connections_shared_with(
                &self.runtime,
                &self.cache,
                &self.state,
                vec!["c1".to_string()],
                shared,
                sync,
            )
            .map(|_| ())
        }

        fn sync(&self) {
            let mut session = self.state.session();
            sync_session(&self.runtime, &self.state, session.as_mut().unwrap()).unwrap();
        }

        fn local(&self) -> ConnectionsFile {
            persistence::read_connections_file(&self.runtime.paths.connections_file()).unwrap()
        }

        fn connection(&self, id: &str) -> Option<SavedConnection> {
            self.local().connections.into_iter().find(|c| c.id == id)
        }

        fn remote(&self) -> VaultPayload {
            let file = vault::read(&self.vault_path).unwrap().unwrap();
            vault::open_payload(&file, &self.key).unwrap()
        }

        fn keychain(&self, account: &str) -> Option<String> {
            self.secrets.get(account).unwrap()
        }
    }

    fn saved(id: &str) -> SavedConnection {
        SavedConnection {
            id: id.to_string(),
            name: format!("conn-{id}"),
            params: params("db", None),
            group_id: None,
            sort_order: None,
            detect_json_in_text_columns: None,
            appearance: None,
            tag_ids: None,
            environment: None,
            managed: false,
            plugin_secret_keys: Vec::new(),
            managed_by: None,
        }
    }

    fn write_connections(runtime: &RuntimeContext, file: ConnectionsFile) {
        let path = runtime.paths.connections_file();
        persistence::with_connections_file_exclusive(|| {
            persistence::write_connections_file(&path, &file)
        })
        .unwrap();
    }

    fn fail_before_write(
        _: &RuntimeContext,
        _: &TeamShareState,
        _: &mut Session,
    ) -> Result<SyncReport, SyncFailure> {
        Err(SyncFailure {
            message: "share unreachable".to_string(),
            vault_written: false,
        })
    }

    /// Runs the real sync, so the vault is written, then fails as if the
    /// local write-back had.
    fn fail_after_write(
        runtime: &RuntimeContext,
        state: &TeamShareState,
        session: &mut Session,
    ) -> Result<SyncReport, SyncFailure> {
        sync_session(runtime, state, session)?;
        Err(SyncFailure {
            message: "disk full".to_string(),
            vault_written: true,
        })
    }

    fn remote_entry(fixture: &Fixture, id: &str) -> Option<vault::VaultEntry> {
        fixture.remote().entries.into_iter().find(|e| e.id == id)
    }

    #[test]
    fn sharing_moves_the_password_from_the_keychain_into_the_vault() {
        let fixture = Fixture::new(VaultPayload::default());

        fixture.share(true, &mut sync_session).unwrap();

        let c1 = fixture.connection("c1").unwrap();
        assert_eq!(c1.managed_by.as_deref(), Some(SOURCE_ID));
        assert_eq!(c1.params.password, None);
        let shared = remote_entry(&fixture, "c1").unwrap();
        assert_eq!(shared.params.password.as_deref(), Some("local-pw"));
        assert_eq!(fixture.keychain("c1:db"), None);
    }

    #[test]
    fn sharing_that_fails_before_the_vault_write_is_undone() {
        let fixture = Fixture::new(VaultPayload::default());

        let err = fixture.share(true, &mut fail_before_write).unwrap_err();

        assert_eq!(err, "share unreachable");
        let c1 = fixture.connection("c1").unwrap();
        assert_eq!(c1.managed_by, None);
        assert_eq!(c1.params.save_in_keychain, Some(true));
        assert_eq!(fixture.keychain("c1:db").as_deref(), Some("local-pw"));
        assert!(remote_entry(&fixture, "c1").is_none());
        assert!(fixture
            .state
            .read()
            .as_ref()
            .unwrap()
            .secrets
            .connections
            .get("c1")
            .is_none());
    }

    #[test]
    fn sharing_that_fails_after_the_vault_write_stays_shared() {
        let fixture = Fixture::new(VaultPayload::default());

        fixture.share(true, &mut fail_after_write).unwrap();

        let c1 = fixture.connection("c1").unwrap();
        assert_eq!(c1.managed_by.as_deref(), Some(SOURCE_ID));
        let shared = remote_entry(&fixture, "c1").unwrap();
        assert_eq!(shared.params.password.as_deref(), Some("local-pw"));
        // The vault holds the password, so the keychain copy goes.
        assert_eq!(fixture.keychain("c1:db"), None);
    }

    #[test]
    fn unsharing_that_fails_after_the_vault_write_stays_local() {
        let fixture = Fixture::new(VaultPayload::default());
        fixture.share(true, &mut sync_session).unwrap();

        fixture.share(false, &mut fail_after_write).unwrap();

        let c1 = fixture.connection("c1").unwrap();
        assert_eq!(c1.managed_by, None);
        assert_eq!(c1.params.save_in_keychain, Some(true));
        assert_eq!(fixture.keychain("c1:db").as_deref(), Some("local-pw"));
        assert!(remote_entry(&fixture, "c1").unwrap().deleted);
    }

    #[test]
    fn unsharing_that_fails_before_the_vault_write_is_undone() {
        let fixture = Fixture::new(VaultPayload::default());
        fixture.share(true, &mut sync_session).unwrap();

        fixture.share(false, &mut fail_before_write).unwrap_err();

        let c1 = fixture.connection("c1").unwrap();
        assert_eq!(c1.managed_by.as_deref(), Some(SOURCE_ID));
        // The share still holds the password: no second copy in the keychain.
        assert_eq!(fixture.keychain("c1:db"), None);
        assert!(fixture.state.removals().connections.is_empty());
        assert!(!remote_entry(&fixture, "c1").unwrap().deleted);
    }

    #[test]
    fn a_rollback_keeps_an_edit_made_while_the_sync_ran() {
        let fixture = Fixture::new(VaultPayload::default());
        let path = fixture.runtime.paths.connections_file();

        let mut edit_then_fail =
            |runtime: &RuntimeContext, state: &TeamShareState, session: &mut Session| {
                persistence::update_connections_file(&path, |file| {
                    file.connections[0].name = "renamed meanwhile".to_string();
                    file.connections.push(saved("c2"));
                    Ok(())
                })
                .unwrap();
                fail_before_write(runtime, state, session)
            };
        fixture.share(true, &mut edit_then_fail).unwrap_err();

        let c1 = fixture.connection("c1").unwrap();
        assert_eq!(c1.name, "renamed meanwhile");
        assert_eq!(c1.managed_by, None);
        assert!(fixture.connection("c2").is_some());
    }

    #[test]
    fn a_stale_save_does_not_delete_a_shared_connection_for_everyone() {
        let fixture = Fixture::new(payload(vec![entry("team", "db", Some("pw"), "T1")]));
        assert!(fixture.connection("team").is_some());

        // A writer holding a copy read before the pull saves it back.
        write_connections(
            &fixture.runtime,
            ConnectionsFile {
                connections: vec![saved("c1")],
                ..Default::default()
            },
        );
        fixture.sync();

        assert!(!remote_entry(&fixture, "team").unwrap().deleted);
        assert!(fixture.connection("team").is_some());
    }

    #[test]
    fn a_shared_connection_deleted_here_is_deleted_on_the_share() {
        let fixture = Fixture::new(payload(vec![entry("team", "db", Some("pw"), "T1")]));
        let path = fixture.runtime.paths.connections_file();
        persistence::update_connections_file(&path, |file| {
            file.connections.retain(|c| c.id != "team");
            Ok(())
        })
        .unwrap();
        fixture
            .state
            .removals()
            .record(ManagedKind::Connection, "team");

        fixture.sync();

        assert!(remote_entry(&fixture, "team").unwrap().deleted);
        assert!(fixture.state.removals().connections.is_empty());
    }

    #[test]
    fn leaving_with_kept_connections_puts_passwords_in_the_keychain() {
        // Whoever shared it chose not to use the keychain; this machine must
        // still not write the team's password into its file.
        let mut team = entry("team", "db", Some("team-pw"), "T1");
        team.params.save_in_keychain = Some(false);
        let fixture = Fixture::new(payload(vec![team]));

        disable_with(&fixture.runtime, &fixture.cache, &fixture.state, true).unwrap();

        let kept = fixture.connection("team").unwrap();
        assert_eq!(kept.managed_by, None);
        assert_eq!(kept.params.password, None);
        assert_eq!(kept.params.save_in_keychain, Some(true));
        assert_eq!(fixture.keychain("team:db").as_deref(), Some("team-pw"));
        assert!(fixture.state.read().is_none());
    }

    #[test]
    fn locking_clears_the_credentials() {
        let fixture = Fixture::new(VaultPayload::default());

        crate::team_share::lock_with(&fixture.state);

        assert!(fixture.state.read().is_none());
        assert!(fixture.state.session().is_none());
    }
}

#[test]
fn a_command_never_prints_the_master_password() {
    let command = super::TeamShareCommand::Unlock {
        master_password: zeroize::Zeroizing::new("hunter2".to_string()),
    };
    assert!(!format!("{command:?}").contains("hunter2"));
}
