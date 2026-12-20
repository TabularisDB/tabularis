//! Native Tabularis-JSON import: preview + apply operating directly on an
//! [`ExportPayload`], so no native field is lost the way the foreign-app neutral
//! envelope would drop it. Reuses the shared [`ImportPreview`] /
//! [`ImportResolution`] types and the same group-resolution semantics as
//! [`super::convert`], so the frontend renders the identical per-item picker.

use std::collections::{HashMap, HashSet};

use super::analyzer::{
    dup_key_existing, existing_keys, ImportItem, ImportItemStatus, ImportPreview,
};
use super::convert::{new_id, resolve_group, ImportResolution};
use crate::models::{ConnectionGroup, ExportPayload, SavedConnection};

/// Source name shown in the preview header for a Tabularis JSON import.
pub const TABULARIS_SOURCE_NAME: &str = "Tabularis";

/// Build a preview from a parsed Tabularis export payload, annotating each
/// connection against the user's existing connections (duplicate detection) and
/// seeding the group name from the payload's own group hierarchy.
pub fn preview(
    payload: &ExportPayload,
    existing: &[SavedConnection],
    registered_ids: &[String],
) -> ImportPreview {
    preview_with_ssh(payload, existing, &[], registered_ids)
}

pub(crate) fn preview_with_ssh(
    payload: &ExportPayload,
    existing: &[SavedConnection],
    profiles: &[crate::models::SshConnection],
    registered_ids: &[String],
) -> ImportPreview {
    let existing_keys = existing_keys(existing, profiles);

    let items = payload
        .connections
        .iter()
        .enumerate()
        .map(|(index, conn)| {
            let driver_installed = registered_ids.iter().any(|r| r == &conn.params.driver);
            let warnings = if driver_installed {
                Vec::new()
            } else {
                vec![format!(
                    "Database driver \"{}\" is not installed",
                    conn.params.driver
                )]
            };
            let key = dup_key_existing(conn, &payload.ssh_connections);
            let status = if let Some((_, id, name)) = existing_keys
                .iter()
                .find(|(k, _, _)| Some(k) == key.as_ref())
            {
                ImportItemStatus::Duplicate {
                    existing_id: id.clone(),
                    existing_name: name.clone(),
                    warnings,
                }
            } else if warnings.is_empty() {
                ImportItemStatus::Ready
            } else {
                ImportItemStatus::Warnings { warnings }
            };

            let group_name = conn
                .group_id
                .as_ref()
                .and_then(|gid| payload.groups.iter().find(|g| &g.id == gid))
                .map(|g| g.name.clone());

            let has_password =
                conn.params.password.is_some() || conn.params.save_in_keychain == Some(true);
            let has_ssh =
                conn.params.ssh_enabled == Some(true) || conn.params.ssh_connection_id.is_some();

            ImportItem {
                index,
                name: conn.name.clone(),
                driver_id: conn.params.driver.clone(),
                driver_installed,
                host: conn.params.host.clone().unwrap_or_default(),
                port: conn.params.port.unwrap_or(0),
                unix_socket_path: conn.params.unix_socket_path.clone(),
                database: conn.params.database.primary().to_string(),
                username: conn.params.username.clone().unwrap_or_default(),
                has_ssh,
                ssh_endpoint: key.and_then(|k| k.ssh),
                has_password,
                group_name,
                status,
            }
        })
        .collect();

    ImportPreview {
        source_name: TABULARIS_SOURCE_NAME.to_string(),
        credentials_aborted: false,
        items,
    }
}

/// Apply the payload using the per-item resolutions, preserving every native
/// field and only overriding group assignment and record ids. Newly-imported
/// connections get fresh ids (with their linked SSH record remapped) so the
/// import never clobbers an unrelated existing connection; `replace` reuses the
/// chosen existing id.
pub fn apply(
    payload: &ExportPayload,
    resolutions: &[ImportResolution],
    existing_groups: &[ConnectionGroup],
) -> ExportPayload {
    let mut out = ExportPayload {
        version: 1,
        groups: Vec::new(),
        connections: Vec::new(),
        ssh_connections: Vec::new(),
        k8s_connections: Vec::new(),
        // Carried through wholesale so any tag_ids on imported connections
        // keep resolving; the merge in apply_export_payload dedups by id.
        tags: payload.tags.clone(),
        credential_profiles: Vec::new(),
        credential_profile_secrets: HashMap::new(),
        plugin_secrets: HashMap::new(),
    };
    let mut group_ids: HashMap<String, String> = HashMap::new();
    let mut profile_ids: HashMap<String, String> = HashMap::new();
    let mut ssh_ids: HashMap<String, String> = HashMap::new();
    // Original payload group ids to preserve verbatim (with their ancestor
    // chain) for connections that keep their source group.
    let mut keep_original: HashSet<String> = HashSet::new();

    for res in resolutions {
        if res.action == "skip" {
            continue;
        }
        let conn = match payload.connections.get(res.index) {
            Some(c) => c.clone(),
            None => continue,
        };

        // Only trust an original group id that actually resolves in the payload.
        let original_group = conn
            .group_id
            .clone()
            .filter(|gid| payload.groups.iter().any(|g| &g.id == gid));

        // Group assignment mirrors `convert::build_payload`: new group by name
        // (optionally nested), an existing group id, explicit "none" (empty
        // string), or — by default — keep the source group.
        let group_id = if res.action == "replace" {
            if let Some(g) = &original_group {
                keep_original.insert(g.clone());
            }
            original_group.clone()
        } else if let Some(name) = res
            .new_group_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let parent = res
                .new_group_parent_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            Some(resolve_group(
                name,
                parent,
                existing_groups,
                &mut group_ids,
                &mut out,
            ))
        } else if let Some(gid) = &res.group_id {
            (!gid.is_empty()).then(|| gid.clone())
        } else {
            if let Some(g) = &original_group {
                keep_original.insert(g.clone());
            }
            original_group.clone()
        };

        let source_connection_id = conn.id.clone();
        let mut new_conn = conn;
        new_conn.id = if res.action == "replace" {
            res.replace_existing_id.clone().unwrap_or_else(new_id)
        } else {
            new_id()
        };
        new_conn.group_id = group_id;
        new_conn.sort_order = None;
        // The marker comes from the instance, never from the imported file.
        new_conn.managed = false;
        if let Some(secrets) = payload.plugin_secrets.get(&source_connection_id) {
            out.plugin_secrets
                .insert(new_conn.id.clone(), secrets.clone());
        }

        // Remap the linked SSH record (and any jump-host chain it depends on)
        // to fresh ids so copies never share or clobber the originals' keychain entries.
        if let Some(old_ssh_id) = new_conn.params.ssh_connection_id.clone() {
            if let Some(remapped_id) = remap_ssh_chain(
                &old_ssh_id,
                &payload.ssh_connections,
                &mut ssh_ids,
                &mut out.ssh_connections,
            ) {
                new_conn.params.ssh_connection_id = Some(remapped_id);
            }
        }

        // Remap the linked credential profile the same way, sharing one fresh
        // profile id between connections that referenced the same source
        // profile, and never overwriting an existing profile with that id.
        if let Some(old_profile_id) = new_conn.params.credential_profile_id.clone() {
            if let Some(profile) = payload
                .credential_profiles
                .iter()
                .find(|profile| profile.id == old_profile_id)
            {
                let new_profile_id = match profile_ids.get(&old_profile_id) {
                    Some(id) => id.clone(),
                    None => {
                        let id = new_id();
                        let mut imported = profile.clone();
                        imported.id = id.clone();
                        out.credential_profiles.push(imported);
                        if let Some(password) =
                            payload.credential_profile_secrets.get(&old_profile_id)
                        {
                            out.credential_profile_secrets
                                .insert(id.clone(), password.clone());
                        }
                        profile_ids.insert(old_profile_id, id.clone());
                        id
                    }
                };
                new_conn.params.credential_profile_id = Some(new_profile_id);
            }
        }

        out.connections.push(new_conn);
    }

    include_group_chains(payload, &keep_original, &mut out);
    out
}

/// Add every kept original group plus its ancestor chain to `out.groups`,
/// preserving the payload's ids and hierarchy (deduped by id).
fn include_group_chains(
    payload: &ExportPayload,
    keep_original: &HashSet<String>,
    out: &mut ExportPayload,
) {
    let mut included: HashSet<String> = out.groups.iter().map(|g| g.id.clone()).collect();
    for start in keep_original {
        let mut current = Some(start.clone());
        while let Some(id) = current {
            if !included.insert(id.clone()) {
                break; // already added (and so is its chain)
            }
            match payload.groups.iter().find(|g| g.id == id) {
                Some(group) => {
                    out.groups.push(group.clone());
                    current = group.parent_id.clone();
                }
                None => break,
            }
        }
    }
}

fn remap_ssh_chain(
    old_id: &str,
    source: &[crate::models::SshConnection],
    ssh_ids: &mut HashMap<String, String>,
    out: &mut Vec<crate::models::SshConnection>,
) -> Option<String> {
    let start_id = crate::application::tunnels::normalized_id_ref(Some(old_id))?;
    if let Some(existing) = ssh_ids.get(start_id) {
        return Some(existing.clone());
    }

    // Walk iteratively and cap at one hop beyond MAX_SSH_JUMP_HOPS so deep
    // imports cannot overflow the stack while still preserving an over-limit
    // chain for downstream validation to reject explicitly.
    let max_nodes = crate::application::tunnels::MAX_SSH_JUMP_HOPS + 2;
    let mut chain: Vec<&crate::models::SshConnection> = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    let mut current_id = Some(start_id);
    let mut tail_remapped_jump: Option<String> = None;

    while let Some(id) = current_id {
        if let Some(existing) = ssh_ids.get(id) {
            tail_remapped_jump = Some(existing.clone());
            break;
        }
        if !seen.insert(id) || chain.len() >= max_nodes {
            break;
        }
        let Some(ssh) = source.iter().find(|s| s.id == id) else {
            break;
        };
        chain.push(ssh);
        current_id = crate::application::tunnels::normalized_id_ref(ssh.jump_host_id.as_deref());
    }

    if chain.is_empty() {
        return None;
    }

    let mut next_jump_id = tail_remapped_jump;
    for ssh in chain.into_iter().rev() {
        let fresh_id = new_id();
        let mut ssh_clone = ssh.clone();
        ssh_clone.id = fresh_id.clone();
        ssh_clone.jump_host_id = next_jump_id;
        ssh_ids.insert(ssh.id.clone(), fresh_id.clone());
        out.push(ssh_clone);
        next_jump_id = Some(fresh_id);
    }

    next_jump_id
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ConnectionParams, CredentialProfile, DatabaseSelection, SshConnection};

    fn group(id: &str, name: &str, parent: Option<&str>) -> ConnectionGroup {
        ConnectionGroup {
            id: id.into(),
            name: name.into(),
            parent_id: parent.map(str::to_string),
            collapsed: false,
            sort_order: 0,
        }
    }

    fn conn(id: &str, name: &str, host: &str, db: &str, group_id: Option<&str>) -> SavedConnection {
        SavedConnection {
            id: id.into(),
            name: name.into(),
            params: ConnectionParams {
                driver: "postgres".into(),
                host: Some(host.into()),
                port: Some(5432),
                username: Some("user".into()),
                database: DatabaseSelection::Single(db.into()),
                ..Default::default()
            },
            plugin_secret_keys: Vec::new(),
            group_id: group_id.map(str::to_string),
            sort_order: Some(3),
            detect_json_in_text_columns: None,
            appearance: None,
            tag_ids: None,
            environment: None,
            managed: false,
            managed_by: None,
        }
    }

    fn res(index: usize, action: &str) -> ImportResolution {
        ImportResolution {
            index,
            action: action.into(),
            replace_existing_id: None,
            group_id: None,
            new_group_name: None,
            new_group_parent_id: None,
        }
    }

    fn payload(groups: Vec<ConnectionGroup>, connections: Vec<SavedConnection>) -> ExportPayload {
        ExportPayload {
            version: 1,
            groups,
            connections,
            ssh_connections: Vec::new(),
            k8s_connections: Vec::new(),
            tags: Vec::new(),
            credential_profiles: Vec::new(),
            credential_profile_secrets: HashMap::new(),
            plugin_secrets: HashMap::new(),
        }
    }

    #[test]
    fn preview_marks_duplicates_and_seeds_group_name() {
        let p = payload(
            vec![group("g1", "Work", None)],
            vec![conn("c1", "Prod", "db.example.com", "app", Some("g1"))],
        );
        let existing = vec![conn(
            "existing",
            "Existing Prod",
            "db.example.com",
            "app",
            None,
        )];
        let preview = preview(&p, &existing, &["postgres".into()]);

        assert_eq!(preview.source_name, "Tabularis");
        assert_eq!(preview.items[0].group_name.as_deref(), Some("Work"));
        assert!(matches!(
            preview.items[0].status,
            ImportItemStatus::Duplicate { .. }
        ));
    }

    #[test]
    fn preview_warns_on_uninstalled_driver() {
        let p = payload(vec![], vec![conn("c1", "Prod", "h", "app", None)]);
        let preview = preview(&p, &[], &["mysql".into()]);
        assert!(matches!(
            preview.items[0].status,
            ImportItemStatus::Warnings { .. }
        ));
        assert!(!preview.items[0].driver_installed);
    }

    #[test]
    fn apply_default_keeps_original_group_with_hierarchy() {
        // Nested: root "A" > "A1"; connection lives in A1.
        let p = payload(
            vec![group("A", "A", None), group("A1", "A1", Some("A"))],
            vec![conn("c1", "Prod", "h", "app", Some("A1"))],
        );
        let out = apply(&p, &[res(0, "import")], &[]);

        assert_eq!(out.connections.len(), 1);
        // Fresh connection id, but the source group is kept.
        assert_ne!(out.connections[0].id, "c1");
        assert_eq!(out.connections[0].group_id.as_deref(), Some("A1"));
        // Both the group and its ancestor are carried over verbatim.
        let ids: Vec<&str> = out.groups.iter().map(|g| g.id.as_str()).collect();
        assert!(ids.contains(&"A1") && ids.contains(&"A"));
    }

    #[test]
    fn apply_never_carries_an_incoming_managed_marker() {
        let mut connection = conn("c1", "Prod", "h", "app", None);
        connection.managed = true;
        let p = payload(vec![], vec![connection]);
        let out = apply(&p, &[res(0, "import")], &[]);

        assert_eq!(out.connections.len(), 1);
        assert!(!out.connections[0].managed);
    }

    #[test]
    fn apply_new_group_name_overrides_source() {
        let p = payload(
            vec![group("A", "A", None)],
            vec![conn("c1", "Prod", "h", "app", Some("A"))],
        );
        let mut r = res(0, "import");
        r.new_group_name = Some("Imported".into());
        let out = apply(&p, &[r], &[]);

        // A fresh group is minted; the original "A" is not carried over.
        assert_eq!(out.groups.len(), 1);
        assert_eq!(out.groups[0].name, "Imported");
        assert_eq!(
            out.connections[0].group_id.as_deref(),
            Some(out.groups[0].id.as_str())
        );
    }

    #[test]
    fn apply_existing_group_id_and_explicit_none() {
        let p = payload(
            vec![group("A", "A", None)],
            vec![
                conn("c1", "One", "h1", "app", Some("A")),
                conn("c2", "Two", "h2", "app", Some("A")),
            ],
        );
        let mut assign = res(0, "import");
        assign.group_id = Some("user-group".into());
        let mut clear = res(1, "import");
        clear.group_id = Some(String::new());
        let out = apply(&p, &[assign, clear], &[]);

        assert_eq!(out.connections[0].group_id.as_deref(), Some("user-group"));
        assert_eq!(out.connections[1].group_id, None);
        // Neither kept the source group, so "A" isn't imported.
        assert!(out.groups.is_empty());
    }

    #[test]
    fn apply_skips_and_replaces() {
        let p = payload(
            vec![],
            vec![
                conn("c1", "Keep", "h1", "app", None),
                conn("c2", "Drop", "h2", "app", None),
            ],
        );
        let mut replace = res(0, "replace");
        replace.replace_existing_id = Some("target-id".into());
        let out = apply(&p, &[replace, res(1, "skip")], &[]);

        assert_eq!(out.connections.len(), 1);
        assert_eq!(out.connections[0].id, "target-id");
    }

    #[test]
    fn apply_remaps_shared_credential_profile_to_one_fresh_id() {
        let mut first = conn("c1", "One", "h1", "app", None);
        first.params.credential_profile_id = Some("profile-old".into());
        let mut second = conn("c2", "Two", "h2", "app", None);
        second.params.credential_profile_id = Some("profile-old".into());
        let mut p = payload(vec![], vec![first, second]);
        p.credential_profiles.push(CredentialProfile {
            id: "profile-old".into(),
            name: "Shared login".into(),
            username: "deploy".into(),
        });
        p.credential_profile_secrets
            .insert("profile-old".into(), "shared-password".into());

        let out = apply(&p, &[res(0, "import"), res(1, "import")], &[]);

        assert_eq!(out.credential_profiles.len(), 1);
        let new_profile_id = &out.credential_profiles[0].id;
        assert_ne!(new_profile_id, "profile-old");
        assert_eq!(
            out.connections[0].params.credential_profile_id.as_ref(),
            Some(new_profile_id)
        );
        assert_eq!(
            out.connections[1].params.credential_profile_id.as_ref(),
            Some(new_profile_id)
        );
        assert_eq!(out.credential_profile_secrets.len(), 1);
        assert_eq!(
            out.credential_profile_secrets.get(new_profile_id),
            Some(&"shared-password".to_string())
        );
    }

    #[test]
    fn apply_remaps_linked_ssh_to_fresh_id() {
        let mut c = conn("c1", "Prod", "h", "app", None);
        c.params.ssh_enabled = Some(true);
        c.params.ssh_connection_id = Some("ssh-old".into());
        let mut p = payload(vec![], vec![c]);
        p.ssh_connections.push(SshConnection {
            managed_by: None,
            id: "ssh-old".into(),
            name: "bastion".into(),
            host: "bastion".into(),
            port: 22,
            user: "deploy".into(),
            auth_type: Some("password".into()),
            password: None,
            key_file: None,
            key_passphrase: None,
            allow_passphrase_prompt: None,
            save_in_keychain: Some(false),
            jump_host_id: None,
        });

        let out = apply(&p, &[res(0, "import")], &[]);
        assert_eq!(out.ssh_connections.len(), 1);
        let new_ssh_id = &out.ssh_connections[0].id;
        assert_ne!(new_ssh_id, "ssh-old");
        assert_eq!(
            out.connections[0].params.ssh_connection_id.as_ref(),
            Some(new_ssh_id)
        );
    }

    #[test]
    fn apply_remaps_ssh_jump_host_chain_with_fresh_ids() {
        let mut c = conn("c1", "db", "db.internal", "app", None);
        c.params.ssh_connection_id = Some("ssh-target".into());
        let mut p = payload(vec![], vec![c]);
        p.ssh_connections.push(SshConnection {
            managed_by: None,
            id: "ssh-bastion".into(),
            name: "bastion".into(),
            host: "bastion.internal".into(),
            port: 22,
            user: "deploy".into(),
            auth_type: Some("password".into()),
            password: None,
            key_file: None,
            key_passphrase: None,
            allow_passphrase_prompt: None,
            save_in_keychain: Some(false),
            jump_host_id: None,
        });
        p.ssh_connections.push(SshConnection {
            managed_by: None,
            id: "ssh-target".into(),
            name: "target".into(),
            host: "db-gate.internal".into(),
            port: 22,
            user: "deploy".into(),
            auth_type: Some("password".into()),
            password: None,
            key_file: None,
            key_passphrase: None,
            allow_passphrase_prompt: None,
            save_in_keychain: Some(false),
            jump_host_id: Some("ssh-bastion".into()),
        });

        let out = apply(&p, &[res(0, "import")], &[]);
        assert_eq!(out.ssh_connections.len(), 2);
        let imported_bastion = out
            .ssh_connections
            .iter()
            .find(|s| s.name == "bastion")
            .unwrap();
        let imported_target = out
            .ssh_connections
            .iter()
            .find(|s| s.name == "target")
            .unwrap();
        assert_ne!(imported_bastion.id, "ssh-bastion");
        assert_ne!(imported_target.id, "ssh-target");
        assert_eq!(
            imported_target.jump_host_id.as_deref(),
            Some(imported_bastion.id.as_str())
        );
        assert_eq!(
            out.connections[0].params.ssh_connection_id.as_deref(),
            Some(imported_target.id.as_str())
        );
    }

    #[test]
    fn apply_normalizes_padded_jump_host_id_and_preserves_over_limit_chain_for_validation() {
        let mut c = conn("c1", "db", "db.internal", "app", None);
        c.params.ssh_connection_id = Some("  ssh-6  ".into());
        let mut p = payload(vec![], vec![c]);
        // Build a 6-hop chain (7 profiles: ssh-0 <- ssh-1 <- ... <- ssh-6) with padded jump IDs.
        for idx in 0..=6 {
            p.ssh_connections.push(SshConnection {
                managed_by: None,
                id: format!("ssh-{idx}"),
                name: format!("hop-{idx}"),
                host: format!("hop-{idx}.internal"),
                port: 22,
                user: "deploy".into(),
                auth_type: Some("password".into()),
                password: None,
                key_file: None,
                key_passphrase: None,
                allow_passphrase_prompt: None,
                save_in_keychain: Some(false),
                jump_host_id: (idx > 0).then(|| format!("  ssh-{}  ", idx - 1)),
            });
        }

        let out = apply(&p, &[res(0, "import")], &[]);
        assert_eq!(out.ssh_connections.len(), 7);
        let target_id = out.connections[0]
            .params
            .ssh_connection_id
            .as_deref()
            .unwrap();
        let target = out
            .ssh_connections
            .iter()
            .find(|s| s.id == target_id)
            .unwrap();
        let err = crate::application::tunnels::resolve_ssh_jump_chain(
            Some(&target.id),
            target.jump_host_id.as_deref(),
            &out.ssh_connections,
        )
        .unwrap_err();
        assert!(err.contains("cannot exceed"), "unexpected error: {err}");
    }
}
