#[cfg(test)]
mod tests {
    use crate::models::{ConnectionParams, ConnectionsFile, SavedConnection};
    #[cfg(unix)]
    use crate::persistence::write_private_file;
    use crate::persistence::{
        apply_secret_persistence, load_connections_file, save_connections_file,
    };

    #[test]
    fn save_preserves_unknown_fields_without_resurrecting_known_changes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("connections.json");
        std::fs::write(
            &path,
            r#"{"schemaVersion":3,"connections":[{"id":"conn-1","name":"prod","environment":"production","readReplicaLag":42,"params":{"driver":"mysql","host":"old","database":"testdb","awsRegion":"eu-west-1","connectionUri":"mysql://x"}},{"id":"conn-2","name":"delete","params":{"driver":"mysql","database":"testdb","awsRegion":"us-east-1"}}]}"#,
        )
        .unwrap();

        let mut file = load_connections_file(&path).unwrap();
        file.connections
            .retain(|connection| connection.id != "conn-2");
        file.connections[0].environment = None;
        file.connections[0].params.host = Some("new".to_string());
        save_connections_file(&path, &file).unwrap();

        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let connection = &saved["connections"][0];
        assert_eq!(saved["schemaVersion"], 3);
        assert_eq!(connection["readReplicaLag"], 42);
        assert_eq!(connection["params"]["awsRegion"], "eu-west-1");
        assert_eq!(connection["params"]["host"], "new");
        assert!(connection.get("environment").is_none());
        assert_eq!(saved["connections"].as_array().unwrap().len(), 1);
        assert!(connection["params"].get("connectionUri").is_none());
        assert!(serde_json::from_value::<crate::models::ConnectionsFile>(saved).is_ok());
    }

    fn connection_with_secret(save_in_keychain: bool) -> SavedConnection {
        SavedConnection {
            id: "conn-1".to_string(),
            name: "prod".to_string(),
            params: ConnectionParams {
                driver: "mysql".to_string(),
                password: Some("db-secret".to_string()),
                ssh_password: Some("ssh-secret".to_string()),
                save_in_keychain: Some(save_in_keychain),
                ..ConnectionParams::default()
            },
            plugin_secret_keys: Vec::new(),
            group_id: None,
            sort_order: None,
            detect_json_in_text_columns: None,
            appearance: None,
            tag_ids: None,
            environment: None,
            managed: false,
            managed_by: None,
        }
    }

    #[test]
    fn rewriting_an_old_snapshot_drops_explicit_null_approval() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("connections.json");
        let old = serde_json::json!({"connections":[{
            "id":"saved", "name":"DB", "params":{
                "driver":"sqlite", "database":"scratch.db", "mcp_approval_mode":null
            }
        }]});
        std::fs::write(&path, old.to_string()).unwrap();
        let file = load_connections_file(&path).unwrap();
        save_connections_file(&path, &file).unwrap();

        let raw: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        let params = raw["connections"][0]["params"].as_object().unwrap();
        assert!(!params.contains_key("mcp_approval_mode"));
    }

    #[test]
    fn save_connections_file_with_keychain_default_writes_no_password() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("connections.json");
        let file = ConnectionsFile {
            connections: vec![connection_with_secret(true)],
            ..ConnectionsFile::default()
        };

        save_connections_file(&path, &file).unwrap();

        let saved = std::fs::read_to_string(&path).unwrap();
        assert!(!saved.contains("db-secret"));
        assert!(!saved.contains("ssh-secret"));
        let parsed: serde_json::Value = serde_json::from_str(&saved).unwrap();
        assert_eq!(parsed["connections"][0]["params"]["save_in_keychain"], true);
        assert!(parsed["connections"][0]["params"]["password"].is_null());
    }

    #[test]
    fn save_connections_file_keeps_password_when_keychain_is_off() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("connections.json");
        let file = ConnectionsFile {
            connections: vec![connection_with_secret(false)],
            ..ConnectionsFile::default()
        };

        save_connections_file(&path, &file).unwrap();

        let saved = std::fs::read_to_string(&path).unwrap();
        assert!(saved.contains("db-secret"));
        assert!(saved.contains("ssh-secret"));
    }

    #[test]
    fn unavailable_keychain_keeps_the_secret_and_clears_the_flag() {
        let mut params = connection_with_secret(true).params;
        apply_secret_persistence(&mut params, false);
        assert_eq!(params.password.as_deref(), Some("db-secret"));
        assert_eq!(params.ssh_password.as_deref(), Some("ssh-secret"));
        assert_eq!(params.save_in_keychain, Some(false));
    }

    #[test]
    fn stored_keychain_strips_secrets() {
        let mut params = connection_with_secret(true).params;
        apply_secret_persistence(&mut params, true);
        assert!(params.password.is_none());
        assert!(params.ssh_password.is_none());
        assert_eq!(params.save_in_keychain, Some(true));
    }

    #[test]
    fn save_clears_credential_profile_id_from_disk() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("connections.json");
        let mut file = ConnectionsFile {
            connections: vec![SavedConnection {
                id: "conn-1".to_string(),
                name: "linked".to_string(),
                params: ConnectionParams {
                    driver: "mysql".to_string(),
                    database: crate::models::DatabaseSelection::Single("app".to_string()),
                    credential_profile_id: Some("profile-1".to_string()),
                    save_in_keychain: Some(true),
                    ..ConnectionParams::default()
                },
                plugin_secret_keys: Vec::new(),
                group_id: None,
                sort_order: None,
                detect_json_in_text_columns: None,
                appearance: None,
                tag_ids: None,
                environment: None,
                managed: false,
                managed_by: None,
            }],
            ..ConnectionsFile::default()
        };
        save_connections_file(&path, &file).unwrap();
        assert!(std::fs::read_to_string(&path)
            .unwrap()
            .contains("credential_profile_id"));

        file.connections[0].params.credential_profile_id = None;
        save_connections_file(&path, &file).unwrap();

        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert!(saved["connections"][0]["params"]
            .get("credential_profile_id")
            .is_none());
        assert!(!std::fs::read_to_string(&path)
            .unwrap()
            .contains("credential_profile_id"));
    }

    #[test]
    fn pooler_mode_round_trips_and_stays_absent_when_none() {
        // "transaction" serializes and deserializes back.
        let with_mode = ConnectionParams {
            driver: "postgresql".to_string(),
            pooler_mode: Some("transaction".to_string()),
            ..ConnectionParams::default()
        };
        let json = serde_json::to_value(&with_mode).unwrap();
        assert_eq!(json["pooler_mode"], "transaction");

        let back: ConnectionParams = serde_json::from_value(json).unwrap();
        assert_eq!(back.pooler_mode.as_deref(), Some("transaction"));

        // None omits the key entirely (skip_serializing_if) — backward-compat:
        // old connections.json entries have no pooler_mode key.
        let without_mode = ConnectionParams {
            driver: "postgresql".to_string(),
            ..ConnectionParams::default()
        };
        let json = serde_json::to_value(&without_mode).unwrap();
        assert!(json.get("pooler_mode").is_none());

        // A legacy JSON object without the key deserializes as None.
        // `driver` and `database` are the required fields (no #[serde(default)]);
        // a realistic old connections.json entry carries them; pooler_mode is absent.
        let legacy = serde_json::json!({"driver": "postgresql", "database": "appdb"});
        let parsed: ConnectionParams = serde_json::from_value(legacy).unwrap();
        assert!(parsed.pooler_mode.is_none());
    }

    #[test]
    fn connect_timeout_round_trips_and_stays_absent_when_none() {
        let with_timeout = ConnectionParams {
            driver: "mysql".to_string(),
            connect_timeout_secs: Some(15),
            ..ConnectionParams::default()
        };
        let json = serde_json::to_value(&with_timeout).unwrap();
        assert_eq!(json["connect_timeout_secs"], 15);
        let back: ConnectionParams = serde_json::from_value(json).unwrap();
        assert_eq!(back.connect_timeout_secs, Some(15));

        let json = serde_json::to_value(ConnectionParams::default()).unwrap();
        assert!(json.get("connect_timeout_secs").is_none());

        let legacy = serde_json::json!({"driver": "mysql", "database": "appdb"});
        let parsed: ConnectionParams = serde_json::from_value(legacy).unwrap();
        assert_eq!(parsed.connect_timeout_secs, None);
    }

    #[test]
    fn query_timeout_round_trips_and_stays_absent_when_none() {
        let with_timeout = ConnectionParams {
            driver: "postgres".to_string(),
            query_timeout_secs: Some(120),
            ..ConnectionParams::default()
        };
        let json = serde_json::to_value(&with_timeout).unwrap();
        assert_eq!(json["query_timeout_secs"], 120);
        let back: ConnectionParams = serde_json::from_value(json).unwrap();
        assert_eq!(back.query_timeout_secs, Some(120));

        let json = serde_json::to_value(ConnectionParams::default()).unwrap();
        assert!(json.get("query_timeout_secs").is_none());

        let legacy = serde_json::json!({"driver": "postgres", "database": "appdb"});
        let parsed: ConnectionParams = serde_json::from_value(legacy).unwrap();
        assert_eq!(parsed.query_timeout_secs, None);
    }

    #[cfg(unix)]
    #[test]
    fn write_private_file_creates_mode_0600_with_the_given_content() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("connections.json");
        write_private_file(&path, b"{\"secret\":\"db-secret\"}").unwrap();

        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "{\"secret\":\"db-secret\"}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn write_private_file_tightens_an_existing_0644_file() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ssh_connections.json");
        std::fs::write(&path, b"old").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o644
        );

        write_private_file(&path, b"new-secret").unwrap();

        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "new-secret");
    }

    #[test]
    fn strips_plugin_secret_values_but_preserves_markers() {
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join("connections.json");
        let connection = SavedConnection {
            id: "connection-1".into(),
            name: "Plugin".into(),
            params: ConnectionParams {
                driver: "bigquery".into(),
                database: crate::models::DatabaseSelection::Single("project".into()),
                extra: [
                    ("location".into(), "EU".into()),
                    ("credential".into(), "private-value".into()),
                ]
                .into_iter()
                .collect(),
                ..Default::default()
            },
            plugin_secret_keys: vec!["credential".into()],
            group_id: None,
            sort_order: None,
            detect_json_in_text_columns: None,
            appearance: None,
            tag_ids: None,
            environment: None,
            managed: false,
            managed_by: None,
        };
        let file = ConnectionsFile {
            connections: vec![connection],
            ..Default::default()
        };

        save_connections_file(&path, &file).expect("save connections");
        let stored = std::fs::read_to_string(path).expect("read connections");
        assert!(!stored.contains("private-value"));
        assert!(stored.contains("credential"));
        assert!(stored.contains("location"));
        assert!(stored.contains("EU"));
    }

    #[test]
    fn concurrent_updates_all_land() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("connections.json");
        std::thread::scope(|scope| {
            for n in 0..8 {
                let path = &path;
                scope.spawn(move || {
                    crate::persistence::update_connections_file(path, |file| {
                        let mut connection = connection_with_secret(true);
                        connection.id = format!("conn-{n}");
                        file.connections.push(connection);
                        Ok(())
                    })
                    .unwrap();
                });
            }
        });

        let stored = load_connections_file(&path).unwrap();
        assert_eq!(stored.connections.len(), 8);
    }

    #[test]
    fn a_write_bumps_the_generation_of_that_file_only() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("connections.json");
        let other = dir.path().join("other.json");
        let before = crate::persistence::file_generation(&path);

        crate::persistence::update_connections_file(&path, |_| Ok(())).unwrap();

        assert_eq!(crate::persistence::file_generation(&path), before + 1);
        assert_eq!(crate::persistence::file_generation(&other), 0);
    }

    #[test]
    fn a_managed_connection_is_written_without_its_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("connections.json");
        let mut connection = connection_with_secret(false);
        connection.managed_by = Some("team-share".to_string());

        crate::persistence::update_connections_file(&path, |file| {
            file.connections.push(connection);
            Ok(())
        })
        .unwrap();

        let stored = std::fs::read_to_string(&path).unwrap();
        assert!(!stored.contains("db-secret"));
        assert!(!stored.contains("ssh-secret"));
        assert!(stored.contains("team-share"));
    }

    #[test]
    fn a_managed_ssh_profile_is_written_without_its_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ssh_connections.json");
        let profile = crate::models::SshConnection {
            id: "ssh-1".to_string(),
            name: "bastion".to_string(),
            host: "bastion".to_string(),
            port: 22,
            user: "ops".to_string(),
            auth_type: None,
            password: Some("ssh-secret".to_string()),
            key_file: None,
            key_passphrase: Some("key-secret".to_string()),
            allow_passphrase_prompt: None,
            save_in_keychain: Some(false),
            jump_host_id: None,
            managed_by: Some("team-share".to_string()),
        };

        crate::persistence::write_ssh_connections_file(&path, &[profile]).unwrap();

        let stored = crate::persistence::load_ssh_connections_file(&path).unwrap();
        assert_eq!(stored[0].password, None);
        assert_eq!(stored[0].key_passphrase, None);
        assert_eq!(stored[0].managed_by.as_deref(), Some("team-share"));
    }
}
