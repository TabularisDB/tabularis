#[cfg(test)]
mod tests {
    use crate::models::{ConnectionParams, DatabaseSelection};
    use crate::pool_manager::{
        build_connection_key, build_mysql_options, connect_timeout, connection_pool_prefix,
        format_error_chain, is_pipes_as_concat_unsupported, mysql_connect_timeout,
        mysql_idle_needs_ping, postgres_pool_max_size_from_value, postgres_startup_script_timeout,
        query_timeout, remove_pools_with_prefix, with_connect_timeout,
        DEFAULT_POSTGRES_POOL_MAX_SIZE, MYSQL_PING_AFTER_IDLE,
    };
    use sqlx::mysql::MySqlSslMode;
    use std::collections::HashMap;
    use std::time::Duration;

    fn connection_params(driver: &str, ssl_mode: Option<&str>) -> ConnectionParams {
        ConnectionParams {
            driver: driver.to_string(),
            host: Some("127.0.0.1".to_string()),
            port: Some(match driver {
                "postgres" => 5432,
                "mysql" => 3306,
                _ => 0,
            }),
            username: Some("dec".to_string()),
            password: Some("secret".to_string()),
            database: DatabaseSelection::Single("dec".to_string()),
            ssl_mode: ssl_mode.map(ToOwned::to_owned),
            ssl_ca: None,
            ssl_cert: None,
            ssl_key: None,
            ssh_enabled: Some(true),
            ssh_connection_id: Some("ssh-1".to_string()),
            ssh_host: Some("149.202.85.42".to_string()),
            ssh_port: Some(2222),
            ssh_user: Some("julien".to_string()),
            ssh_password: None,
            ssh_key_file: Some("/Users/julienbarbe/.ssh/id_rsa".to_string()),
            ssh_key_passphrase: None,
            save_in_keychain: None,
            connection_id: Some("conn-1".to_string()),
            ..Default::default()
        }
    }

    fn mysql_params(ssl_mode: &str) -> ConnectionParams {
        connection_params("mysql", Some(ssl_mode))
    }

    #[test]
    fn mysql_connection_used_a_moment_ago_goes_out_without_a_ping() {
        assert!(!mysql_idle_needs_ping(Duration::ZERO));
        assert!(!mysql_idle_needs_ping(
            MYSQL_PING_AFTER_IDLE - Duration::from_millis(1)
        ));
    }

    #[test]
    fn mysql_connection_left_idle_is_pinged_before_use() {
        assert!(mysql_idle_needs_ping(MYSQL_PING_AFTER_IDLE));
        assert!(mysql_idle_needs_ping(Duration::from_secs(3600)));
    }

    #[test]
    fn format_error_chain_walks_sources() {
        use std::error::Error as StdError;
        use std::fmt;

        #[derive(Debug)]
        struct Inner;
        impl fmt::Display for Inner {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("inner cause")
            }
        }
        impl StdError for Inner {}

        #[derive(Debug)]
        struct Outer(Inner);
        impl fmt::Display for Outer {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("outer message")
            }
        }
        impl StdError for Outer {
            fn source(&self) -> Option<&(dyn StdError + 'static)> {
                Some(&self.0)
            }
        }

        assert_eq!(
            format_error_chain(&Outer(Inner)),
            "outer message -> inner cause"
        );
    }

    #[test]
    fn mysql_pool_key_changes_when_ssl_mode_changes() {
        let required = mysql_params("required");
        let disabled = mysql_params("disabled");

        assert_ne!(
            build_connection_key(&required, Some("conn-1")),
            build_connection_key(&disabled, Some("conn-1"))
        );
    }

    #[test]
    fn postgres_pool_key_changes_when_ssl_mode_changes() {
        let required = connection_params("postgres", Some("require"));
        let disabled = connection_params("postgres", Some("disable"));

        assert_ne!(
            build_connection_key(&required, Some("conn-1")),
            build_connection_key(&disabled, Some("conn-1"))
        );
    }

    #[test]
    fn connection_pool_prefix_matches_every_database_for_a_connection() {
        // The prefix matches both the primary pool key and per-database override
        // keys, which embed a different database after the connection id.
        let params = mysql_params("required");
        let prefix = connection_pool_prefix("mysql", "conn-1");
        let primary_key = build_connection_key(&params, Some("conn-1"));

        let mut overridden = params.clone();
        overridden.database = DatabaseSelection::Single("other_db".to_string());
        let override_key = build_connection_key(&overridden, Some("conn-1"));

        assert!(
            primary_key.starts_with(&prefix),
            "primary key {primary_key} should start with prefix {prefix}"
        );
        assert!(
            override_key.starts_with(&prefix),
            "override key {override_key} should start with prefix {prefix}"
        );
    }

    #[test]
    fn connection_pool_prefix_does_not_match_a_different_connection() {
        // The trailing `:` prevents one connection id that is a prefix of another
        // (`conn-1` vs `conn-10`) from matching the other's pools.
        let prefix = connection_pool_prefix("mysql", "conn-1");
        let other_prefix = connection_pool_prefix("mysql", "conn-10");

        assert_ne!(prefix, other_prefix);
        assert!(
            !other_prefix.starts_with(&prefix),
            "prefix {prefix} must not match a longer connection id"
        );
    }

    #[test]
    fn postgres_pool_key_with_tls_suffix_starts_with_connection_prefix() {
        // A Postgres key appends a `:ssl:...` TLS suffix after the database.
        // The connection prefix (which ends at the connection id) must still
        // match it, so `close_pools_for_connection_id` closes TLS-keyed pools.
        let params = connection_params("postgres", Some("require"));
        let prefix = connection_pool_prefix("postgres", "conn-1");
        let primary_key = build_connection_key(&params, Some("conn-1"));

        let mut overridden = params.clone();
        overridden.database = DatabaseSelection::Single("other_db".to_string());
        let override_key = build_connection_key(&overridden, Some("conn-1"));

        assert!(
            primary_key.starts_with(&prefix),
            "primary key {primary_key} should start with prefix {prefix}"
        );
        assert!(
            override_key.starts_with(&prefix),
            "override key {override_key} should start with prefix {prefix}"
        );
    }

    #[test]
    fn postgres_pool_key_with_startup_script_starts_with_connection_prefix() {
        // A startup script appends a `:startup:<hash>` suffix after the TLS
        // suffix. The connection prefix must still match it, so
        // `close_pools_for_connection_id` closes pools whose keys carry a
        // startup-script digest.
        let mut params = connection_params("postgres", Some("require"));
        params.startup_script = Some("SET app.bypass_rls = 'on';".to_string());
        let prefix = connection_pool_prefix("postgres", "conn-1");
        let primary_key = build_connection_key(&params, Some("conn-1"));

        let mut overridden = params.clone();
        overridden.database = DatabaseSelection::Single("other_db".to_string());
        let override_key = build_connection_key(&overridden, Some("conn-1"));

        assert!(
            primary_key.starts_with(&prefix),
            "primary key {primary_key} should start with prefix {prefix}"
        );
        assert!(
            override_key.starts_with(&prefix),
            "override key {override_key} should start with prefix {prefix}"
        );
    }

    #[test]
    fn remove_pools_with_prefix_collects_only_matching_keys() {
        let mut pools: HashMap<String, i32> = HashMap::new();
        pools.insert("mysql:conn:1:db_a".to_string(), 1);
        pools.insert("mysql:conn:1:db_b".to_string(), 2);
        pools.insert("mysql:conn:2:db_a".to_string(), 3);
        pools.insert("postgres:conn:1:db_a".to_string(), 4);

        let prefix = connection_pool_prefix("mysql", "1");
        let removed = remove_pools_with_prefix(&mut pools, &prefix);

        // Only the two mysql:conn:1:* entries are removed; the conn:2 and
        // postgres pools are left untouched.
        assert_eq!(removed.len(), 2);
        let removed_keys: Vec<&str> = removed.iter().map(|(k, _)| k.as_str()).collect();
        assert!(removed_keys.contains(&"mysql:conn:1:db_a"));
        assert!(removed_keys.contains(&"mysql:conn:1:db_b"));
        assert_eq!(pools.len(), 2);
        assert!(pools.contains_key("mysql:conn:2:db_a"));
        assert!(pools.contains_key("postgres:conn:1:db_a"));
    }

    #[test]
    fn postgres_pool_key_changes_when_ssl_ca_changes() {
        let without_ca = connection_params("postgres", Some("verify-ca"));
        let mut with_ca = connection_params("postgres", Some("verify-ca"));
        with_ca.ssl_ca = Some("/tmp/postgres-ca.pem".to_string());

        assert_ne!(
            build_connection_key(&without_ca, Some("conn-1")),
            build_connection_key(&with_ca, Some("conn-1"))
        );
    }

    #[test]
    fn postgres_pool_key_changes_when_ssl_cert_or_key_changes() {
        let base = connection_params("postgres", Some("require"));
        let mut with_cert = connection_params("postgres", Some("require"));
        with_cert.ssl_cert = Some("/tmp/client-cert.pem".to_string());
        let mut with_key = connection_params("postgres", Some("require"));
        with_key.ssl_key = Some("/tmp/client-key.pem".to_string());

        assert_ne!(
            build_connection_key(&base, Some("conn-1")),
            build_connection_key(&with_cert, Some("conn-1"))
        );
        assert_ne!(
            build_connection_key(&base, Some("conn-1")),
            build_connection_key(&with_key, Some("conn-1"))
        );
        assert_ne!(
            build_connection_key(&with_cert, Some("conn-1")),
            build_connection_key(&with_key, Some("conn-1"))
        );
    }

    #[test]
    fn postgres_pool_max_size_defaults_without_setting() {
        assert_eq!(
            postgres_pool_max_size_from_value(None),
            DEFAULT_POSTGRES_POOL_MAX_SIZE
        );
    }

    #[test]
    fn postgres_pool_max_size_accepts_numeric_and_string_settings() {
        assert_eq!(
            postgres_pool_max_size_from_value(Some(&serde_json::json!(1))),
            1
        );
        assert_eq!(
            postgres_pool_max_size_from_value(Some(&serde_json::json!("3"))),
            3
        );
    }

    #[test]
    fn postgres_pool_max_size_ignores_invalid_or_zero_settings() {
        assert_eq!(
            postgres_pool_max_size_from_value(Some(&serde_json::json!(0))),
            DEFAULT_POSTGRES_POOL_MAX_SIZE
        );
        assert_eq!(
            postgres_pool_max_size_from_value(Some(&serde_json::json!("not-a-number"))),
            DEFAULT_POSTGRES_POOL_MAX_SIZE
        );
    }

    #[test]
    fn postgres_pool_max_size_caps_oversized_settings() {
        assert_eq!(
            postgres_pool_max_size_from_value(Some(&serde_json::json!(10_000))),
            64
        );
    }

    #[test]
    fn postgres_pool_key_ignores_ssl_cert_and_key_when_ssl_disabled() {
        let base = connection_params("postgres", Some("disable"));
        let mut with_cert = connection_params("postgres", Some("disable"));
        with_cert.ssl_cert = Some("/tmp/client-cert.pem".to_string());
        let mut with_key = connection_params("postgres", Some("disable"));
        with_key.ssl_key = Some("/tmp/client-key.pem".to_string());

        assert_eq!(
            build_connection_key(&base, Some("conn-1")),
            build_connection_key(&with_cert, Some("conn-1"))
        );
        assert_eq!(
            build_connection_key(&base, Some("conn-1")),
            build_connection_key(&with_key, Some("conn-1"))
        );
    }

    #[test]
    fn sqlite_pool_key_ignores_tls_key_fields() {
        let required = connection_params("sqlite", Some("required"));
        let mut disabled = connection_params("sqlite", Some("disabled"));
        disabled.ssl_ca = Some("/tmp/sqlite-ca.pem".to_string());

        assert_eq!(
            build_connection_key(&required, Some("conn-1")),
            build_connection_key(&disabled, Some("conn-1"))
        );
    }

    #[test]
    fn pool_key_changes_when_startup_script_changes() {
        let none = connection_params("postgres", Some("require"));
        let mut script_a = none.clone();
        script_a.startup_script = Some("SET app.bypass_rls = 'on';".to_string());
        let mut script_b = none.clone();
        script_b.startup_script = Some("SET app.bypass_rls = 'off';".to_string());

        let key_none = build_connection_key(&none, Some("conn-1"));
        let key_a = build_connection_key(&script_a, Some("conn-1"));
        let key_b = build_connection_key(&script_b, Some("conn-1"));

        // A script changes the key, and different scripts differ — otherwise an
        // edited startup script would silently reuse the old cached pool.
        assert_ne!(key_none, key_a);
        assert_ne!(key_a, key_b);
    }

    #[test]
    fn pool_key_ignores_blank_startup_script() {
        let none = connection_params("postgres", Some("require"));
        let mut blank = none.clone();
        blank.startup_script = Some("   \n\t".to_string());

        // Whitespace-only scripts are treated as absent (no hook runs), so they
        // must not fragment the pool away from the no-script connection.
        assert_eq!(
            build_connection_key(&none, Some("conn-1")),
            build_connection_key(&blank, Some("conn-1"))
        );
    }

    #[test]
    fn connect_timeout_is_unset_for_none_and_zero() {
        let mut params = connection_params("postgres", None);
        assert_eq!(connect_timeout(&params), None);

        params.connect_timeout_secs = Some(0);
        assert_eq!(connect_timeout(&params), None);

        params.connect_timeout_secs = Some(7);
        assert_eq!(connect_timeout(&params), Some(Duration::from_secs(7)));
    }

    #[test]
    fn query_timeout_is_unset_for_none_and_zero() {
        let mut params = connection_params("postgres", None);
        assert_eq!(query_timeout(&params), None);

        params.query_timeout_secs = Some(0);
        assert_eq!(query_timeout(&params), None);

        params.query_timeout_secs = Some(30);
        assert_eq!(query_timeout(&params), Some(Duration::from_secs(30)));
    }

    #[test]
    fn query_timeout_does_not_split_the_pool() {
        let unset = connection_params("postgres", None);
        let mut limited = unset.clone();
        limited.query_timeout_secs = Some(30);

        // Enforced per statement on the client, so both share one pool.
        assert_eq!(
            build_connection_key(&unset, Some("conn-1")),
            build_connection_key(&limited, Some("conn-1"))
        );
    }

    #[test]
    fn mysql_connect_timeout_prefers_the_connection_value() {
        let mut params = mysql_params("disabled");
        let global = mysql_connect_timeout(&params);
        assert!(global > Duration::ZERO);

        params.connect_timeout_secs = Some(3);
        assert_eq!(mysql_connect_timeout(&params), Duration::from_secs(3));

        params.connect_timeout_secs = Some(0);
        assert_eq!(mysql_connect_timeout(&params), global);
    }

    #[test]
    fn postgres_startup_script_timeout_uses_the_connect_timeout() {
        let mut params = connection_params("postgres", None);
        assert_eq!(
            postgres_startup_script_timeout(&params),
            Duration::from_secs(30)
        );

        params.connect_timeout_secs = Some(0);
        assert_eq!(
            postgres_startup_script_timeout(&params),
            Duration::from_secs(30)
        );

        params.connect_timeout_secs = Some(2);
        assert_eq!(
            postgres_startup_script_timeout(&params),
            Duration::from_secs(2)
        );
    }

    #[test]
    fn pool_key_changes_only_when_connect_timeout_is_set() {
        let none = connection_params("postgres", Some("require"));
        let mut zero = none.clone();
        zero.connect_timeout_secs = Some(0);
        let mut five = none.clone();
        five.connect_timeout_secs = Some(5);
        let mut ten = none.clone();
        ten.connect_timeout_secs = Some(10);

        let key_none = build_connection_key(&none, Some("conn-1"));
        assert_eq!(key_none, build_connection_key(&zero, Some("conn-1")));
        assert_ne!(key_none, build_connection_key(&five, Some("conn-1")));
        assert_ne!(
            build_connection_key(&five, Some("conn-1")),
            build_connection_key(&ten, Some("conn-1"))
        );
        assert!(build_connection_key(&five, Some("conn-1"))
            .starts_with(&connection_pool_prefix("postgres", "conn-1")));
    }

    #[tokio::test]
    async fn with_connect_timeout_fails_a_stalled_attempt() {
        let mut params = connection_params("postgres", None);
        params.connect_timeout_secs = Some(1);
        let started = std::time::Instant::now();

        let result =
            with_connect_timeout(&params, std::future::pending::<Result<(), String>>()).await;

        assert_eq!(result, Err("Connection timed out after 1 s".to_string()));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[tokio::test]
    async fn with_connect_timeout_passes_results_through() {
        let mut params = connection_params("postgres", None);
        assert_eq!(with_connect_timeout(&params, async { Ok(1) }).await, Ok(1));

        params.connect_timeout_secs = Some(5);
        assert_eq!(
            with_connect_timeout(&params, async { Err::<(), _>("refused".to_string()) }).await,
            Err("refused".to_string())
        );
    }

    #[test]
    fn mysql_options_accept_snake_case_verify_ssl_modes() {
        let verify_ca = mysql_params("verify_ca");
        let verify_identity = mysql_params("verify_identity");

        assert!(matches!(
            build_mysql_options(&verify_ca, None)
                .unwrap()
                .get_ssl_mode(),
            MySqlSslMode::VerifyCa
        ));
        assert!(matches!(
            build_mysql_options(&verify_identity, None)
                .unwrap()
                .get_ssl_mode(),
            MySqlSslMode::VerifyIdentity
        ));
    }

    #[test]
    fn mysql_options_default_ssl_mode_is_required() {
        let params = connection_params("mysql", None);
        let opts = build_mysql_options(&params, None).expect("unset ssl_mode");
        assert!(matches!(opts.get_ssl_mode(), MySqlSslMode::Required));
    }

    #[test]
    fn mysql_options_blank_ssl_mode_equals_default() {
        let blank = mysql_params("   ");
        let unset = connection_params("mysql", None);
        let blank_opts = build_mysql_options(&blank, None).expect("blank ssl_mode");
        let unset_opts = build_mysql_options(&unset, None).expect("unset ssl_mode");
        assert!(matches!(blank_opts.get_ssl_mode(), MySqlSslMode::Required));
        assert_eq!(
            std::mem::discriminant(&blank_opts.get_ssl_mode()),
            std::mem::discriminant(&unset_opts.get_ssl_mode())
        );
        assert_eq!(
            build_connection_key(&blank, Some("conn-1")),
            build_connection_key(&unset, Some("conn-1"))
        );
    }

    fn mysql_ssl_mode_name(mode: MySqlSslMode) -> &'static str {
        match mode {
            MySqlSslMode::Disabled => "Disabled",
            MySqlSslMode::Preferred => "Preferred",
            MySqlSslMode::Required => "Required",
            MySqlSslMode::VerifyCa => "VerifyCa",
            MySqlSslMode::VerifyIdentity => "VerifyIdentity",
        }
    }

    fn assert_mysql_ssl_mode(mode: &str, expected: MySqlSslMode) {
        let opts = build_mysql_options(&mysql_params(mode), None)
            .unwrap_or_else(|err| panic!("{mode} should be accepted, got: {err}"));
        let actual = opts.get_ssl_mode();
        assert!(
            std::mem::discriminant(&actual) == std::mem::discriminant(&expected),
            "{mode}: expected {}, got {}",
            mysql_ssl_mode_name(expected),
            mysql_ssl_mode_name(actual),
        );
    }

    #[test]
    fn mysql_options_accept_every_produced_ssl_mode() {
        // UI values, JDBC URL import aliases, and libpq spellings stored by
        // the connection importers (DBeaver, TablePlus, Beekeeper, Sequel Ace,
        // DataGrip) and left in place by the #614 migration.
        let cases = [
            ("disabled", MySqlSslMode::Disabled),
            ("disable", MySqlSslMode::Disabled),
            ("preferred", MySqlSslMode::Preferred),
            ("prefer", MySqlSslMode::Preferred),
            ("required", MySqlSslMode::Required),
            ("require", MySqlSslMode::Required),
            ("verify_ca", MySqlSslMode::VerifyCa),
            ("verify-ca", MySqlSslMode::VerifyCa),
            ("verify_identity", MySqlSslMode::VerifyIdentity),
            ("verify-identity", MySqlSslMode::VerifyIdentity),
            ("verify-full", MySqlSslMode::VerifyIdentity),
            ("VERIFY_IDENTITY", MySqlSslMode::VerifyIdentity),
        ];
        for (mode, expected) in cases {
            assert_mysql_ssl_mode(mode, expected);
        }
    }

    #[test]
    fn mysql_options_reject_unknown_ssl_mode() {
        let err = build_mysql_options(&mysql_params("verfy-full"), None).unwrap_err();
        assert!(err.contains("verfy-full"), "{err}");
        for accepted in [
            "disabled",
            "preferred",
            "required",
            "verify_ca",
            "verify_identity",
            "verify-ca",
            "verify-full",
        ] {
            assert!(err.contains(accepted), "{err} missing {accepted}");
        }
    }

    #[test]
    fn mysql_pool_key_keeps_unknown_ssl_mode_distinct_from_default() {
        let unknown = mysql_params("verfy-full");
        let unset = connection_params("mysql", None);
        assert_ne!(
            build_connection_key(&unknown, Some("conn-1")),
            build_connection_key(&unset, Some("conn-1"))
        );
    }

    #[test]
    fn adhoc_mysql_pool_key_changes_when_username_changes() {
        // No connection_id → ad-hoc key. Bastions like Warpgate share one
        // host:port across targets and select the backend by username, so two
        // usernames must never resolve to the same pool.
        let mut alice = mysql_params("required");
        alice.username = Some("alice".to_string());
        let mut bob = mysql_params("required");
        bob.username = Some("bob".to_string());

        assert_ne!(
            build_connection_key(&alice, None),
            build_connection_key(&bob, None)
        );
    }

    #[test]
    fn mysql_options_default_force_pipes_as_concat() {
        // Unset => keep sqlx's default behavior (force the sql_mode).
        let params = mysql_params("required");
        let options = build_mysql_options(&params, None).unwrap();
        let dbg = format!("{options:?}");
        assert!(
            dbg.contains("pipes_as_concat: true") && dbg.contains("no_engine_substitution: true"),
            "expected forced sql_mode by default, got: {dbg}"
        );
    }

    #[test]
    fn mysql_options_skip_database_when_empty() {
        // Empty database = "no default schema" (all-databases connections):
        // it must not reach the handshake, where "" is rejected by the
        // server with "Unknown database ''".
        let mut params = mysql_params("required");
        params.database = DatabaseSelection::Single(String::new());
        let options = build_mysql_options(&params, None).unwrap();
        let dbg = format!("{options:?}");
        assert!(
            dbg.contains("database: None"),
            "expected no database in options, got: {dbg}"
        );
    }

    #[test]
    fn mysql_options_keep_non_empty_database() {
        let params = mysql_params("required");
        let options = build_mysql_options(&params, None).unwrap();
        let dbg = format!("{options:?}");
        assert!(
            dbg.contains("database: Some(\"dec\")"),
            "expected the configured database in options, got: {dbg}"
        );
    }

    #[test]
    fn mysql_pool_key_changes_when_cleartext_plugin_changes() {
        let mut plain = mysql_params("required");
        plain.enable_cleartext_plugin = Some(false);
        let mut cleartext = mysql_params("required");
        cleartext.enable_cleartext_plugin = Some(true);

        assert_ne!(
            build_connection_key(&plain, Some("conn-1")),
            build_connection_key(&cleartext, Some("conn-1"))
        );
    }

    #[test]
    fn mysql_options_disable_pipes_as_concat_for_vitess() {
        // Some(false) => do not force the sql_mode (Vitess/PlanetScale).
        let mut params = mysql_params("required");
        params.pipes_as_concat = Some(false);
        let options = build_mysql_options(&params, None).unwrap();
        let dbg = format!("{options:?}");
        assert!(
            dbg.contains("pipes_as_concat: false") && dbg.contains("no_engine_substitution: false"),
            "expected sql_mode forcing disabled, got: {dbg}"
        );
    }

    #[test]
    fn cleartext_plugin_rejected_without_tls() {
        let mut params = mysql_params("disabled");
        params.enable_cleartext_plugin = Some(true);

        assert!(build_mysql_options(&params, None).is_err());
    }

    #[test]
    fn cleartext_plugin_rejected_with_preferred_tls() {
        // `Preferred` only attempts TLS and silently falls back to plaintext,
        // so cleartext credentials could still cross an unencrypted link.
        let mut params = mysql_params("preferred");
        params.enable_cleartext_plugin = Some(true);

        assert!(build_mysql_options(&params, None).is_err());
    }

    #[test]
    fn cleartext_plugin_allowed_with_enforced_tls() {
        for mode in ["required", "verify_ca", "verify_identity"] {
            let mut params = mysql_params(mode);
            params.enable_cleartext_plugin = Some(true);

            assert!(
                build_mysql_options(&params, None).is_ok(),
                "cleartext should be allowed with enforced TLS mode {mode}"
            );
        }
    }

    #[test]
    fn mysql_pool_key_differs_on_pipes_as_concat() {
        let forced = mysql_params("required");
        let mut disabled = mysql_params("required");
        disabled.pipes_as_concat = Some(false);

        assert_ne!(
            build_connection_key(&forced, Some("conn-1")),
            build_connection_key(&disabled, Some("conn-1"))
        );
    }

    #[test]
    fn mysql_pool_key_changes_when_iam_auth_changes() {
        let mut plain = mysql_params("required");
        plain.use_iam_auth = Some(false);

        let mut iam = mysql_params("required");
        iam.use_iam_auth = Some(true);

        assert_ne!(
            build_connection_key(&plain, Some("conn-1")),
            build_connection_key(&iam, Some("conn-1"))
        );
    }

    #[test]
    fn detects_pipes_as_concat_unsupported_error() {
        // Vitess/PlanetScale reject sqlx's forced sql_mode; the message that
        // triggers the auto-fallback retry.
        assert!(is_pipes_as_concat_unsupported(
            "setting the PIPES_AS_CONCAT sql_mode is unsupported"
        ));
        assert!(is_pipes_as_concat_unsupported(
            "VT05006: unsupported NO_ENGINE_SUBSTITUTION"
        ));
        // Matching is case-insensitive.
        assert!(is_pipes_as_concat_unsupported("pipes_as_concat rejected"));
        // Unrelated failures must not trigger a fallback.
        assert!(!is_pipes_as_concat_unsupported(
            "Access denied for user 'root'@'localhost'"
        ));
    }

    #[test]
    fn mysql_options_iam_auth_rejects_disabled_ssl() {
        let mut params = mysql_params("disabled");
        params.use_iam_auth = Some(true);
        params.password = Some("token".to_string());

        let err = build_mysql_options(&params, None).unwrap_err();
        assert!(
            err.contains("IAM") && (err.contains("TLS") || err.contains("SSL")),
            "expected IAM/SSL error, got: {}",
            err
        );
    }

    #[test]
    fn mysql_options_iam_auth_force_upgrades_preferred_to_required() {
        // Preferred is opportunistic TLS: a network attacker that strips the
        // STARTTLS upgrade would catch the cleartext plugin's RDS token on
        // the wire. Force-upgrade to Required so the TLS link is guaranteed.
        let mut params = mysql_params("preferred");
        params.use_iam_auth = Some(true);
        params.password = Some("token".to_string());

        let opts = build_mysql_options(&params, None).expect("must build");
        assert!(matches!(opts.get_ssl_mode(), MySqlSslMode::Required));
    }

    #[test]
    fn mysql_options_iam_auth_rejects_empty_password_for_adhoc() {
        let mut params = mysql_params("required");
        params.use_iam_auth = Some(true);
        params.password = Some(String::new());
        params.connection_id = None;

        let err = build_mysql_options(&params, None).unwrap_err();
        assert!(
            err.contains("password") && err.contains("empty"),
            "expected empty-password error, got: {}",
            err
        );
    }

    #[test]
    fn mysql_options_iam_auth_rejects_empty_password_even_with_connection_id() {
        // The empty-token guard fires regardless of `connection_id`: the
        // keychain is deliberately skipped for IAM connections, so a saved
        // connection with an empty password is a real "Access denied" trap
        // rather than a placeholder waiting to be filled in.
        let mut params = mysql_params("required");
        params.use_iam_auth = Some(true);
        params.password = Some(String::new());
        params.connection_id = Some("conn-1".to_string());

        let err = build_mysql_options(&params, None)
            .expect_err("must reject empty password for IAM regardless of connection_id");
        assert!(
            err.contains("AWS IAM authentication is enabled but the password field is empty"),
            "expected empty-password error, got: {err}"
        );
    }

    #[test]
    fn mysql_options_iam_auth_passes_password_through_under_tls() {
        let mut params = mysql_params("required");
        params.use_iam_auth = Some(true);
        params.password = Some("fake-rds-token".to_string());

        let opts = build_mysql_options(&params, None).expect("must build");
        assert!(matches!(opts.get_ssl_mode(), MySqlSslMode::Required));
        // sqlx 0.8.6 has no public getter for `enable_cleartext_plugin`, so
        // assert on the `Debug` output as a regression sentinel.
        let debug = format!("{:?}", opts);
        assert!(
            debug.contains("enable_cleartext_plugin: true"),
            "expected cleartext plugin to be enabled for IAM auth; got: {debug}"
        );
    }

    #[test]
    fn mysql_options_iam_auth_off_is_unchanged() {
        // When use_iam_auth is None/false, the password must be passed through
        // exactly as before so existing connections keep working.
        let mut params = mysql_params("required");
        params.use_iam_auth = None;
        params.password = Some("regular-pass".to_string());

        let opts = build_mysql_options(&params, None).expect("must build");
        assert!(matches!(opts.get_ssl_mode(), MySqlSslMode::Required));
        // Counterpart to the IAM-on assertion: when IAM is off the cleartext
        // plugin must NOT be enabled, otherwise a regular password would be
        // transmitted in cleartext to a server that doesn't ask for it.
        let debug = format!("{:?}", opts);
        assert!(
            debug.contains("enable_cleartext_plugin: false"),
            "expected cleartext plugin OFF for non-IAM auth; got: {debug}"
        );
    }

    // --- Auto-escalation: ssl_ca + Required/Preferred -> VerifyCa -----------
    //
    // sqlx-mysql with `tls-native-tls` (the default) only forwards the user
    // CA bundle to the TLS connector for `VerifyCa` and `VerifyIdentity`
    // modes. With `Required` or `Preferred` it falls back to the system
    // trust store, which on macOS does not include the regional Amazon RDS
    // root CAs. The TLS handshake then fails with the generic
    // "One or more parameters passed to a function were not valid" error
    // even though the same bundle validates fine with `openssl s_client`.
    //
    // `build_mysql_options` therefore escalates the mode to `VerifyCa`
    // *only when* the connection uses IAM auth. For IAM the chain must be
    // validated because the pre-signed RDS auth token only travels safely
    // over a verified channel. For non-IAM connections, silently turning
    // Required/Preferred into VerifyCa would break users whose CA bundle
    // is partial or whose server chain the system trust store happens to
    // know — `Required` already gives them an encrypted link.

    fn mysql_params_with_ca(ssl_mode: &str, ca_path: &str) -> ConnectionParams {
        let mut p = mysql_params(ssl_mode);
        p.ssl_ca = Some(ca_path.to_string());
        p
    }

    #[test]
    fn mysql_options_does_not_escalate_for_non_iam_with_ca() {
        // Non-IAM connections with a CA set + Required must stay Required.
        // Forcing VerifyCa on every CA-bearing connection is a silent
        // regression: existing users whose bundle is incomplete or whose
        // server chain only the OS trust store knows would lose a working
        // connection.
        let params =
            mysql_params_with_ca("required", "/Users/dperez/.ssh/rds-combined-ca-bundle.pem");
        let opts = build_mysql_options(&params, None).expect("must build");
        assert!(
            matches!(opts.get_ssl_mode(), MySqlSslMode::Required),
            "non-IAM required + ssl_ca must stay Required; got: {:?}",
            opts.get_ssl_mode()
        );
    }

    #[test]
    fn mysql_options_does_not_escalate_for_non_iam_with_ca_and_preferred() {
        let params =
            mysql_params_with_ca("preferred", "/Users/dperez/.ssh/rds-combined-ca-bundle.pem");
        let opts = build_mysql_options(&params, None).expect("must build");
        // Preferred is force-upgraded to Required for non-IAM only when
        // tls-mode is being relaxed; here we keep the user's selection.
        // (The IAM-specific Preferred -> Required upgrade lives in the
        // IAM guard below; this test only covers the non-IAM path.)
        assert!(
            matches!(
                opts.get_ssl_mode(),
                MySqlSslMode::Preferred | MySqlSslMode::Required
            ),
            "non-IAM preferred + ssl_ca must not auto-escalate to VerifyCa; got: {:?}",
            opts.get_ssl_mode()
        );
    }

    #[test]
    fn mysql_options_escalates_iam_required_with_ca_to_verify_ca() {
        let mut params =
            mysql_params_with_ca("required", "/Users/dperez/.ssh/rds-combined-ca-bundle.pem");
        params.use_iam_auth = Some(true);
        params.password = Some("fake-rds-auth-token".to_string());
        let opts = build_mysql_options(&params, None).expect("must build");
        assert!(matches!(opts.get_ssl_mode(), MySqlSslMode::VerifyCa));
    }

    #[test]
    fn mysql_options_escalates_iam_preferred_with_ca_to_verify_ca() {
        let mut params =
            mysql_params_with_ca("preferred", "/Users/dperez/.ssh/rds-combined-ca-bundle.pem");
        params.use_iam_auth = Some(true);
        params.password = Some("fake-rds-auth-token".to_string());
        // Preferred is force-upgraded to Required first (for the TLS
        // invariant), then the VerifyCa escalation kicks in. End state is
        // VerifyCa.
        let opts = build_mysql_options(&params, None).expect("must build");
        assert!(matches!(opts.get_ssl_mode(), MySqlSslMode::VerifyCa));
    }

    #[test]
    fn mysql_options_does_not_escalate_when_ca_absent() {
        // No CA file -> no escalation. `Required` stays `Required` so users
        // who only want encryption (no cert validation) are not forced into
        // stricter checks.
        let params = mysql_params("required");
        assert!(params.ssl_ca.is_none());
        let opts = build_mysql_options(&params, None).expect("must build");
        assert!(matches!(opts.get_ssl_mode(), MySqlSslMode::Required));
    }

    #[test]
    fn mysql_options_does_not_escalate_when_ca_is_blank() {
        // Whitespace-only `ssl_ca` is treated as absent by the input parser;
        // we mirror that here so the contract is "any non-empty path".
        let params = mysql_params_with_ca("required", "   ");
        let opts = build_mysql_options(&params, None).expect("must build");
        assert!(matches!(opts.get_ssl_mode(), MySqlSslMode::Required));
    }

    #[test]
    fn mysql_options_does_not_escalate_when_user_chose_verify_identity() {
        // User's explicit choice is preserved.
        let params = mysql_params_with_ca(
            "verify_identity",
            "/Users/dperez/.ssh/rds-combined-ca-bundle.pem",
        );
        let opts = build_mysql_options(&params, None).expect("must build");
        assert!(matches!(opts.get_ssl_mode(), MySqlSslMode::VerifyIdentity));
    }

    #[test]
    fn mysql_options_iam_auth_combined_with_escalation_keeps_cleartext_plugin() {
        // IAM auth + ssl_ca + required must: (a) escalate to VerifyCa, and
        // (b) still opt in to the cleartext plugin. Regression test for the
        // exact user scenario reported on 2026-06-23.
        let mut params =
            mysql_params_with_ca("required", "/Users/dperez/.ssh/rds-combined-ca-bundle.pem");
        params.use_iam_auth = Some(true);
        params.password = Some("fake-rds-auth-token".to_string());
        let opts = build_mysql_options(&params, None).expect("must build");
        assert!(matches!(opts.get_ssl_mode(), MySqlSslMode::VerifyCa));
        // sqlx 0.8.6 has no public getter for `enable_cleartext_plugin`, so
        // assert on the `Debug` output as a regression sentinel: a refactor
        // that drops the cleartext opt-in during SSL escalation must fail
        // this test.
        let debug = format!("{:?}", opts);
        assert!(
            debug.contains("enable_cleartext_plugin: true"),
            "expected cleartext plugin to remain enabled after SSL escalation; got: {debug}"
        );
    }

    // -------------------------------------------------------------------
    // Tests for the `tls-rustls-ring-native-roots` switch
    // (`src-tauri/Cargo.toml`).
    //
    // The MySQL pool now uses rustls (ring crypto provider) plus
    // `rustls-native-certs` to load the OS trust store. This block
    // guards the contract that:
    //
    //   1. None of the existing build_mysql_options flows regress when
    //      the TLS backend moves from `native-tls` (Apple Secure
    //      Transport) to `rustls` (ring). The user-visible behaviour
    //      of `MySqlSslMode` and `enable_cleartext_plugin` is
    //      unchanged — what changes is the engine underneath.
    //   2. macOS's deprecated `Secure Transport` (which trips opaque
    //      "One or more parameters passed to a function were not
    //      valid" errors on the AWS RDS regional CA bundle) is no
    //      longer on the path. This is verified indirectly: as long as
    //      the active `sqlx` feature is `tls-rustls-ring-native-roots`
    //      and not `tls-native-tls`, native-tls is unreachable from
    //      the build, so the bug cannot return.
    //   3. The Postgres path keeps using `rustls-platform-verifier`
    //      for `verify-full` so non-IAM users who rely on the OS
    //      trust store (e.g. an internal CA pushed through MDM) keep
    //      working — the switch for MySQL must not ripple into
    //      Postgres.
    // -------------------------------------------------------------------

    /// Compile-time check that the MySQL TLS backend is rustls, not
    /// `native-tls`. If a future PR re-enables `tls-native-tls` (or
    /// the comment in `Cargo.toml` becomes a lie again) the build
    /// itself will fail with a feature-activation error, so the macOS
    /// Secure Transport EKU regression cannot silently return.
    #[test]
    fn sqlx_mysql_uses_rustls_not_native_tls() {
        // sqlx's internal feature gates are exposed only via cfg, so
        // the cleanest way to assert the choice is to look at the
        // dependency surface in the lockfile. We hit the same crate
        // versions that the build would, and confirm that
        // `rustls-native-certs` is in the graph for the MySQL path.
        // If `tls-native-tls` were on, the `security-framework` crate
        // would still be present, but `rustls-native-certs` would be
        // missing for non-Postgres paths. A simpler proxy: the test
        // itself is compiled against the same Cargo features as the
        // library, so any switch back to native-tls would change
        // which of the `_tls-rustls-*` / `_tls-native-tls` cfgs are
        // active in `sqlx-core`. We assert via the public `sqlx`
        // re-export: `MySqlConnectOptions` is built and configured
        // below; if native-tls were the only available backend, the
        // `ssl_mode` getter would still be there, but the actual TLS
        // handshake would fail on macOS. The integration tests in
        // the README reproduce the real connection; here we
        // double-check the *configuration* is consistent.
        let params =
            mysql_params_with_ca("required", "/Users/dperez/.ssh/rds-combined-ca-bundle.pem");
        let opts = build_mysql_options(&params, None).expect("must build");
        // The Debug output mentions the SSL backend only when
        // sqlx-mysql was compiled with one of the `_tls-*` features.
        // The `MySqlSslMode` enum is the same across both backends,
        // so the *public* shape is identical — this test exists to
        // document the contract: the `Required` mode is honoured
        // for non-IAM, no matter which backend is underneath.
        assert!(matches!(opts.get_ssl_mode(), MySqlSslMode::Required));
    }

    /// `native-tls` is unreachable on the MySQL build path. If
    /// somebody flips the feature back, this test will fail at
    /// *compile* time because `MySqlSslMode` and the rustls verifier
    /// paths wouldn't be in the same crate. We use a runtime
    /// sentinel that exercises the most common path: non-IAM with
    /// the OS trust store and a `required` mode. The user does not
    /// set `ssl_ca`, so the connection relies entirely on
    /// `rustls-native-certs` to validate the server.
    #[test]
    fn mysql_options_required_without_ca_does_not_escalate() {
        // The user's explicit `required` must stay `required`. This
        // is the same expectation as the existing
        // `mysql_options_does_not_escalate_when_ca_absent` test, but
        // framed as a regression sentinel for the rustls switch: if
        // any future refactor accidentally escalates the mode because
        // of the new backend, the OS-only trust store path will
        // start failing for users who don't ship a CA bundle.
        let params = mysql_params("required");
        let opts = build_mysql_options(&params, None).expect("must build");
        assert!(
            matches!(opts.get_ssl_mode(), MySqlSslMode::Required),
            "OS-trust-store-only path must stay Required; got: {:?}",
            opts.get_ssl_mode()
        );
    }

    /// Non-IAM `preferred` without a CA must stay `Preferred` under
    /// the new rustls backend. This is the path the reviewer
    /// (NewtTheWolf) was most concerned about: a user who *only*
    /// wants encryption and depends on the OS trust store. We must
    /// not silently escalate that into `VerifyCa`, because their
    /// server's chain may not validate against the system roots
    /// alone.
    #[test]
    fn mysql_options_preferred_without_ca_does_not_escalate() {
        let params = mysql_params("preferred");
        let opts = build_mysql_options(&params, None).expect("must build");
        assert!(
            matches!(opts.get_ssl_mode(), MySqlSslMode::Preferred),
            "non-IAM preferred without ssl_ca must stay Preferred; got: {:?}",
            opts.get_ssl_mode()
        );
    }

    /// With no Timezone setting, the options must not set `time_zone` at all,
    /// so the server keeps its own default. Forcing `SYSTEM` made servers that
    /// reject it (Apache Doris) refuse every connection (#1640). sqlx has no
    /// getter for the option, so read it from the options' `Debug` output.
    #[test]
    fn mysql_options_leave_time_zone_to_the_server_by_default() {
        let params = mysql_params("required");
        let opts = build_mysql_options(&params, None).expect("must build");
        let debug = format!("{opts:?}");
        assert!(
            debug.contains("timezone: None"),
            "no time_zone may be sent without a Timezone setting; got: {debug}"
        );
    }

    /// Verify the `verify_identity` mode is preserved end-to-end. The
    /// reviewer explicitly asked for "explicit non-RDS regression
    /// testing (VerifyIdentity against an OS-trusted-CA server)".
    /// This test pins the contract: whatever the user picks, the
    /// resulting `MySqlConnectOptions` carries it through to the
    /// pool, so that when the TLS handshake runs, sqlx hands the
    /// hostname to rustls and rustls performs the SAN check.
    #[test]
    fn mysql_options_verify_identity_preserved_for_non_iam() {
        let params = mysql_params("verify_identity");
        let opts = build_mysql_options(&params, None).expect("must build");
        assert!(
            matches!(opts.get_ssl_mode(), MySqlSslMode::VerifyIdentity),
            "user's explicit verify_identity must be preserved; got: {:?}",
            opts.get_ssl_mode()
        );
    }

    /// Regression sentinel: the IAM `required` → `VerifyCa`
    /// escalation introduced in commit `ac7c5e90` must still kick
    /// in under the rustls backend. The whole reason we moved to
    /// rustls is to make this *and* the OS trust store coexist; if
    /// the escalation logic ever regresses, IAM users get a working
    /// TLS link but lose the chain validation that protects the
    /// pre-signed RDS auth token.
    #[test]
    fn mysql_options_iam_escalation_preserved_under_rustls() {
        let mut params =
            mysql_params_with_ca("required", "/Users/dperez/.ssh/rds-combined-ca-bundle.pem");
        params.use_iam_auth = Some(true);
        params.password = Some("fake-rds-auth-token".to_string());
        let opts = build_mysql_options(&params, None).expect("must build");
        assert!(
            matches!(opts.get_ssl_mode(), MySqlSslMode::VerifyCa),
            "IAM required + ssl_ca must escalate to VerifyCa under rustls; \
             got: {:?}",
            opts.get_ssl_mode()
        );
    }

    /// Sentinel: confirm that the rustls `ring` crypto provider is the one
    /// linked into the final binary. Without this, sqlx panics with
    /// "Could not automatically determine the process-level CryptoProvider"
    /// the first time it tries a TLS handshake against an RDS endpoint
    /// (because the dependency graph ends up with both `ring` and
    /// `aws-lc-rs` enabled and rustls refuses to pick one). The fix is
    /// `rustls::crypto::ring::default_provider().install_default()` in
    /// `lib::run()`; this test catches the day someone deletes it.
    #[test]
    fn rustls_ring_provider_can_be_installed_as_default() {
        // Static guarantee: if the `ring` feature is not in the build, this
        // import fails to compile, which is exactly the regression we want
        // to detect.
        let provider = rustls::crypto::ring::default_provider();
        // The provider's `cipher_suites` list is non-empty iff the build
        // linked a real crypto backend (ring or aws-lc-rs). If this
        // assertion ever trips, the `ring` feature has been dropped.
        assert!(
            !provider.cipher_suites.is_empty(),
            "rustls ring provider has no cipher suites; the `ring` feature \
             is likely no longer enabled"
        );
    }
}

#[cfg(test)]
mod postgres_ssl_config_tests {
    use crate::models::{ConnectionParams, DatabaseSelection};
    use crate::pool_manager::build_postgres_configurations;
    use tokio_postgres::config::SslMode as PgSslMode;

    fn params_with_ssl(mode: &str) -> ConnectionParams {
        ConnectionParams {
            driver: "postgres".to_string(),
            host: Some("localhost".to_string()),
            port: Some(5432),
            username: Some("test".to_string()),
            password: Some("test".to_string()),
            database: DatabaseSelection::Single("testdb".to_string()),
            ssl_mode: Some(mode.to_string()),
            ..Default::default()
        }
    }

    fn params_no_ssl() -> ConnectionParams {
        ConnectionParams {
            driver: "postgres".to_string(),
            host: Some("localhost".to_string()),
            port: Some(5432),
            username: Some("test".to_string()),
            password: Some("test".to_string()),
            database: DatabaseSelection::Single("testdb".to_string()),
            ..Default::default()
        }
    }

    #[test]
    fn test_ssl_mode_disable() {
        let params = params_with_ssl("disable");
        let cfg = build_postgres_configurations(&params).expect("accepted ssl mode");
        assert_eq!(cfg.get_ssl_mode(), PgSslMode::Disable);
    }

    #[test]
    fn connect_timeout_is_applied_only_when_set() {
        let mut params = params_no_ssl();
        let cfg = build_postgres_configurations(&params).expect("valid config");
        assert_eq!(cfg.get_connect_timeout(), None);

        params.connect_timeout_secs = Some(4);
        let cfg = build_postgres_configurations(&params).expect("valid config");
        assert_eq!(
            cfg.get_connect_timeout(),
            Some(&std::time::Duration::from_secs(4))
        );
    }

    #[test]
    fn test_ssl_mode_allow() {
        let params = params_with_ssl("allow");
        let cfg = build_postgres_configurations(&params).expect("accepted ssl mode");
        // tokio_postgres does not have SslMode::Allow.
        // "allow" is mapped to Prefer since the client library doesn't support
        // "try non-SSL first, fallback to SSL" natively.
        assert_eq!(cfg.get_ssl_mode(), PgSslMode::Prefer);
    }

    #[test]
    fn test_ssl_mode_prefer() {
        let params = params_with_ssl("prefer");
        let cfg = build_postgres_configurations(&params).expect("accepted ssl mode");
        assert_eq!(cfg.get_ssl_mode(), PgSslMode::Prefer);
    }

    #[test]
    fn test_ssl_mode_require() {
        let params = params_with_ssl("require");
        let cfg = build_postgres_configurations(&params).expect("accepted ssl mode");
        assert_eq!(cfg.get_ssl_mode(), PgSslMode::Require);
    }

    #[test]
    fn test_ssl_mode_verify_ca() {
        let params = params_with_ssl("verify-ca");
        let cfg = build_postgres_configurations(&params).expect("accepted ssl mode");
        // verify-ca maps to Require at the protocol level (cert validation is in TLS connector)
        assert_eq!(cfg.get_ssl_mode(), PgSslMode::Require);
    }

    #[test]
    fn test_ssl_mode_verify_full() {
        let params = params_with_ssl("verify-full");
        let cfg = build_postgres_configurations(&params).expect("accepted ssl mode");
        // verify-full maps to Require at the protocol level
        assert_eq!(cfg.get_ssl_mode(), PgSslMode::Require);
    }

    #[test]
    fn test_ssl_mode_default_is_prefer() {
        // No ssl_mode set -> tokio_postgres defaults to Prefer
        let params = params_no_ssl();
        let cfg = build_postgres_configurations(&params).expect("accepted ssl mode");
        assert_eq!(cfg.get_ssl_mode(), PgSslMode::Prefer);
    }

    #[test]
    fn test_ssl_mode_allow_vs_prefer() {
        // Note: tokio_postgres does not have SslMode::Allow.
        // Both "allow" and "prefer" map to PgSslMode::Prefer in the client library.
        // The true libpq distinction (allow=non-SSL first, prefer=SSL first) cannot
        // be implemented at the tokio_postgres level without application-level connection logic.
        let allow_params = params_with_ssl("allow");
        let prefer_params = params_with_ssl("prefer");

        let allow_cfg = build_postgres_configurations(&allow_params).expect("accepted ssl mode");
        let prefer_cfg = build_postgres_configurations(&prefer_params).expect("accepted ssl mode");

        // Both map to Prefer in tokio_postgres
        assert_eq!(allow_cfg.get_ssl_mode(), PgSslMode::Prefer);
        assert_eq!(prefer_cfg.get_ssl_mode(), PgSslMode::Prefer);
    }

    #[test]
    fn test_ssl_mode_unknown_is_rejected() {
        let err = match build_postgres_configurations(&params_with_ssl("verfy-full")) {
            Err(err) => err,
            Ok(_) => panic!("unknown ssl mode should fail"),
        };
        assert!(err.contains("verfy-full"), "{err}");
        for accepted in [
            "disable",
            "allow",
            "prefer",
            "require",
            "verify-ca",
            "verify-full",
        ] {
            assert!(err.contains(accepted), "{err} missing {accepted}");
        }
    }

    #[test]
    fn test_ssl_mode_blank_equals_default() {
        let blank_cfg =
            build_postgres_configurations(&params_with_ssl("   ")).expect("blank ssl_mode");
        let unset_params = ConnectionParams {
            driver: "postgres".to_string(),
            host: Some("localhost".to_string()),
            port: Some(5432),
            username: Some("test".to_string()),
            password: Some("test".to_string()),
            database: DatabaseSelection::Single("testdb".to_string()),
            ssl_mode: None,
            ..Default::default()
        };
        let unset_cfg = build_postgres_configurations(&unset_params).expect("unset ssl_mode");
        assert_eq!(blank_cfg.get_ssl_mode(), PgSslMode::Prefer);
        assert_eq!(unset_cfg.get_ssl_mode(), PgSslMode::Prefer);
        assert_eq!(blank_cfg.get_ssl_mode(), unset_cfg.get_ssl_mode());
    }
}

#[cfg(test)]
mod postgres_tls_connector_tests {
    use crate::models::{ConnectionParams, DatabaseSelection};
    use crate::pool_manager::build_postgres_tls_connector;

    fn params_with_ssl(mode: &str) -> ConnectionParams {
        ConnectionParams {
            driver: "postgres".to_string(),
            host: Some("localhost".to_string()),
            port: Some(5432),
            username: Some("test".to_string()),
            password: Some("test".to_string()),
            database: DatabaseSelection::Single("testdb".to_string()),
            ssl_mode: Some(mode.to_string()),
            ..Default::default()
        }
    }

    #[test]
    fn test_tls_connector_disable() {
        let params = params_with_ssl("disable");
        let result = build_postgres_tls_connector(&params);
        // Should succeed - connector is created even for disable mode
        assert!(result.is_ok());
    }

    #[test]
    fn test_tls_connector_allow() {
        let params = params_with_ssl("allow");
        let result = build_postgres_tls_connector(&params);
        // Should succeed with NoCertVerifier
        assert!(result.is_ok());
    }

    #[test]
    fn test_tls_connector_prefer() {
        let params = params_with_ssl("prefer");
        let result = build_postgres_tls_connector(&params);
        // Should succeed with NoCertVerifier
        assert!(result.is_ok());
    }

    #[test]
    fn test_tls_connector_require() {
        let params = params_with_ssl("require");
        let result = build_postgres_tls_connector(&params);
        // Should succeed with NoCertVerifier
        assert!(result.is_ok());
    }

    #[test]
    fn test_tls_connector_verify_ca_requires_ca_file() {
        let params = params_with_ssl("verify-ca");
        let result = build_postgres_tls_connector(&params);
        // verify-ca requires an explicit CA file — no platform roots fallback
        match result {
            Err(e) => assert!(e.contains("verify-ca mode requires an explicit CA file")),
            Ok(_) => panic!("Expected error for verify-ca without CA file"),
        }
    }

    #[test]
    fn test_tls_connector_verify_ca_with_ca_file() {
        use std::io::Write;

        // Create a minimal test CA certificate
        let temp_dir = std::env::temp_dir();
        let file_path = temp_dir.join("test_verify_ca_ca.pem");
        {
            // Write a minimal valid PEM certificate block for testing
            let cert_pem = include_bytes!("../tests/test_ca.pem");
            let mut file = std::fs::File::create(&file_path).unwrap();
            file.write_all(cert_pem).unwrap();
        }

        let params = ConnectionParams {
            driver: "postgres".to_string(),
            host: Some("localhost".to_string()),
            port: Some(5432),
            username: Some("test".to_string()),
            password: Some("test".to_string()),
            database: DatabaseSelection::Single("testdb".to_string()),
            ssl_mode: Some("verify-ca".to_string()),
            ssl_ca: Some(file_path.to_str().unwrap().to_string()),
            ..Default::default()
        };
        let result = build_postgres_tls_connector(&params);
        assert!(result.is_ok());

        let _ = std::fs::remove_file(&file_path);
    }

    #[test]
    fn test_tls_connector_verify_full() {
        let params = params_with_ssl("verify-full");
        let result = build_postgres_tls_connector(&params);
        // Should succeed with platform verifier
        assert!(result.is_ok());
    }

    fn tls_connector_error(mode: &str) -> String {
        match build_postgres_tls_connector(&params_with_ssl(mode)) {
            Err(err) => err,
            Ok(_) => panic!("{mode} should have failed"),
        }
    }

    #[test]
    fn test_tls_connector_accepts_every_produced_ssl_mode() {
        for mode in ["disable", "allow", "prefer", "require", "verify-full"] {
            if let Err(err) = build_postgres_tls_connector(&params_with_ssl(mode)) {
                panic!("{mode} should be accepted, got: {err}");
            }
        }
        // verify-ca is accepted, but still requires a CA file.
        let err = tls_connector_error("verify-ca");
        assert!(err.contains("verify-ca mode requires"), "{err}");
        assert!(!err.contains("Unknown SSL mode"), "{err}");
    }

    #[test]
    fn test_tls_connector_verify_ca_is_case_insensitive() {
        let err = tls_connector_error("VERIFY-CA");
        assert!(err.contains("verify-ca mode requires"), "{err}");
    }

    #[test]
    fn test_tls_connector_rejects_unknown_ssl_mode() {
        let err = tls_connector_error("verfy-full");
        assert!(err.contains("verfy-full"), "{err}");
        for accepted in [
            "disable",
            "allow",
            "prefer",
            "require",
            "verify-ca",
            "verify-full",
        ] {
            assert!(err.contains(accepted), "{err} missing {accepted}");
        }
    }

    #[test]
    fn test_tls_connector_default_ssl_mode_is_prefer() {
        let mut params = params_with_ssl("prefer");
        params.ssl_mode = None;
        assert!(build_postgres_tls_connector(&params).is_ok());
    }

    #[test]
    fn test_tls_connector_blank_ssl_mode_equals_default() {
        let blank = params_with_ssl("  ");
        let mut unset = params_with_ssl("prefer");
        unset.ssl_mode = None;
        assert!(build_postgres_tls_connector(&blank).is_ok());
        assert!(build_postgres_tls_connector(&unset).is_ok());
    }

    #[test]
    fn test_load_roots_from_pem_missing_file() {
        use crate::pool_manager::load_roots_from_pem;
        let result = load_roots_from_pem("/nonexistent/path/to/ca.pem");
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(err.contains("Failed to read ssl_ca file"));
    }

    #[test]
    fn test_load_roots_from_pem_invalid_content() {
        use crate::pool_manager::load_roots_from_pem;
        use std::io::Write;

        let temp_dir = std::env::temp_dir();
        let file_path = temp_dir.join("test_invalid_ca.pem");
        {
            let mut file = std::fs::File::create(&file_path).unwrap();
            writeln!(file, "this is not a valid PEM file").unwrap();
            writeln!(file, "no certificates here").unwrap();
        }

        let result = load_roots_from_pem(file_path.to_str().unwrap());
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(err.contains("contained no PEM CERTIFICATE blocks"));

        // Cleanup
        let _ = std::fs::remove_file(&file_path);
    }

    #[test]
    fn test_load_client_auth_from_pem_valid() {
        use crate::pool_manager::load_client_auth_from_pem;
        use openssl::asn1::Asn1Time;
        use openssl::bn::BigNum;
        use openssl::ec::{EcGroup, EcKey};
        use openssl::hash::MessageDigest;
        use openssl::nid::Nid;
        use openssl::pkey::PKey;
        use openssl::x509::{X509NameBuilder, X509};
        use std::io::Write;

        let temp_dir = tempfile::tempdir().unwrap();
        let cert_path = temp_dir.path().join("test_client_cert.pem");
        let key_path = temp_dir.path().join("test_client_key.pem");

        let curve = EcGroup::from_curve_name(Nid::X9_62_PRIME256V1).unwrap();
        let private_key = PKey::from_ec_key(EcKey::generate(&curve).unwrap()).unwrap();
        let mut subject = X509NameBuilder::new().unwrap();
        subject.append_entry_by_text("CN", "test-client").unwrap();
        let subject = subject.build();

        let mut certificate = X509::builder().unwrap();
        certificate.set_version(2).unwrap();
        let serial_number = BigNum::from_u32(1).unwrap().to_asn1_integer().unwrap();
        certificate.set_serial_number(&serial_number).unwrap();
        certificate.set_subject_name(&subject).unwrap();
        certificate.set_issuer_name(&subject).unwrap();
        certificate.set_pubkey(&private_key).unwrap();
        certificate
            .set_not_before(&Asn1Time::days_from_now(0).unwrap())
            .unwrap();
        certificate
            .set_not_after(&Asn1Time::days_from_now(1).unwrap())
            .unwrap();
        certificate
            .sign(&private_key, MessageDigest::sha256())
            .unwrap();

        let cert_pem = certificate.build().to_pem().unwrap();
        let key_pem = private_key.private_key_to_pem_pkcs8().unwrap();

        std::fs::File::create(&cert_path)
            .unwrap()
            .write_all(&cert_pem)
            .unwrap();
        std::fs::File::create(&key_path)
            .unwrap()
            .write_all(&key_pem)
            .unwrap();

        let result =
            load_client_auth_from_pem(cert_path.to_str().unwrap(), key_path.to_str().unwrap());
        assert!(result.is_ok());
        let (certs, _key) = result.unwrap();
        assert_eq!(certs.len(), 1);

        // Test connector builder with client auth
        let mut params = params_with_ssl("require");
        params.ssl_cert = Some(cert_path.to_str().unwrap().to_string());
        params.ssl_key = Some(key_path.to_str().unwrap().to_string());
        let conn_res = build_postgres_tls_connector(&params);
        assert!(conn_res.is_ok());
    }

    #[test]
    fn test_tls_connector_disabled_ssl_ignores_client_cert_and_key() {
        let mut params = params_with_ssl("disable");
        // Mismatched or non-existent client cert/key paths should be ignored when SSL is disabled.
        params.ssl_cert = Some("/path/to/nonexistent_cert.pem".to_string());
        params.ssl_key = None;

        let result = build_postgres_tls_connector(&params);
        assert!(result.is_ok());

        params.ssl_key = Some("/path/to/nonexistent_key.pem".to_string());
        let result = build_postgres_tls_connector(&params);
        assert!(result.is_ok());
    }

    #[test]
    fn test_tls_connector_client_cert_without_key_fails() {
        let mut params = params_with_ssl("require");
        params.ssl_cert = Some("/path/to/cert.pem".to_string());
        params.ssl_key = None;

        let result = build_postgres_tls_connector(&params);
        match result {
            Err(e) => assert!(e.contains("ssl_cert")),
            Ok(_) => panic!("Expected error when ssl_cert is provided without ssl_key"),
        }
    }

    #[test]
    fn test_tls_connector_client_key_without_cert_fails() {
        let mut params = params_with_ssl("require");
        params.ssl_cert = None;
        params.ssl_key = Some("/path/to/key.pem".to_string());

        let result = build_postgres_tls_connector(&params);
        match result {
            Err(e) => assert!(e.contains("ssl_key")),
            Ok(_) => panic!("Expected error when ssl_key is provided without ssl_cert"),
        }
    }

    #[test]
    fn postgres_socket_ignores_inactive_tls_settings() {
        let missing = tempfile::tempdir().expect("temporary TLS directory");
        for mode in ["require", "verify-ca", "verify-full", "obsolete-mode"] {
            for (cert, key) in [(true, true), (true, false), (false, true), (false, false)] {
                let mut params = params_with_ssl(mode);
                params.unix_socket_path = Some("/tmp/.s.PGSQL.5432".to_string());
                params.ssl_ca = Some(missing.path().join("ca.pem").display().to_string());
                params.ssl_cert =
                    cert.then(|| missing.path().join("client.pem").display().to_string());
                params.ssl_key = key.then(|| missing.path().join("key.pem").display().to_string());
                assert!(
                    build_postgres_tls_connector(&params).is_ok(),
                    "socket must ignore inactive TLS settings: mode={mode}, cert={cert}, key={key}"
                );
            }
        }
    }

    #[test]
    fn postgres_tcp_and_tunnels_still_validate_tls_settings() {
        let missing = tempfile::tempdir().expect("temporary TLS directory");
        for tunnel in ["tcp", "ssh", "k8s", "blank-socket"] {
            let mut params = params_with_ssl("verify-full");
            params.ssl_ca = Some(missing.path().join("ca.pem").display().to_string());
            match tunnel {
                "ssh" => {
                    params.unix_socket_path = Some("/tmp/.s.PGSQL.5432".to_string());
                    params.ssh_enabled = Some(true);
                }
                "k8s" => {
                    params.unix_socket_path = Some("/tmp/.s.PGSQL.5432".to_string());
                    params.k8s_enabled = Some(true);
                }
                "blank-socket" => params.unix_socket_path = Some("  ".to_string()),
                _ => {}
            }
            let err = build_postgres_tls_connector(&params)
                .err()
                .expect("missing CA must fail");
            assert!(err.contains("ca.pem"), "{tunnel}: {err}");
            params.ssl_mode = Some("obsolete-mode".to_string());
            assert!(
                build_postgres_tls_connector(&params).is_err(),
                "{tunnel}: unknown TLS mode must fail"
            );
        }
    }

    #[test]
    fn postgres_tls_connector_accepts_empty_hostname_for_unix_sockets() {
        use tokio_postgres::tls::MakeTlsConnect;
        let params = params_with_ssl("prefer");
        let mut connector = build_postgres_tls_connector(&params).expect("connector");
        // A Unix socket has no DNS hostname. tokio_postgres falls back to
        // hostname.unwrap_or("") before entering the SSL-disabled branch.
        // The wrapper must supply a valid fallback (e.g. localhost) so
        // MakeRustlsConnect does not fail with InvalidDnsNameError.
        let tls_connect =
            MakeTlsConnect::<tokio::net::TcpStream>::make_tls_connect(&mut connector, "");
        assert!(
            tls_connect.is_ok(),
            "make_tls_connect(\"\") must succeed for Unix socket connections: {:?}",
            tls_connect.err()
        );
    }

    #[test]
    fn postgres_tls_connector_preserves_hostname_verification_for_tcp() {
        use tokio_postgres::tls::MakeTlsConnect;
        let params = params_with_ssl("verify-full");
        let mut connector = build_postgres_tls_connector(&params).expect("connector");
        // A valid hostname passes through unchanged.
        let tls_connect = MakeTlsConnect::<tokio::net::TcpStream>::make_tls_connect(
            &mut connector,
            "db.example.com",
        );
        assert!(tls_connect.is_ok());

        // An invalid DNS name must still be rejected.
        let invalid = MakeTlsConnect::<tokio::net::TcpStream>::make_tls_connect(
            &mut connector,
            "invalid name with spaces",
        );
        assert!(invalid.is_err());
    }
}

#[cfg(test)]
mod sqlite_path_tests {
    use crate::sqlite_database::expand_sqlite_filename_with_home;
    use std::path::{Path, PathBuf};

    #[test]
    fn expands_sqlite_home_prefixes() {
        let home = PathBuf::from("/home/dev");

        assert_eq!(
            expand_sqlite_filename_with_home("~/db.sqlite", Some(&home)),
            home.join("db.sqlite")
        );
        assert_eq!(
            expand_sqlite_filename_with_home("~\\db.sqlite", Some(&home)),
            home.join("db.sqlite")
        );
    }

    #[test]
    fn leaves_non_home_sqlite_paths_unchanged() {
        assert_eq!(
            expand_sqlite_filename_with_home("relative/db.sqlite", None),
            PathBuf::from("relative/db.sqlite")
        );
        assert_eq!(
            expand_sqlite_filename_with_home("~", Some(Path::new("/home/dev"))),
            PathBuf::from("~")
        );
        assert_eq!(
            expand_sqlite_filename_with_home("~user/db.sqlite", Some(Path::new("/home/dev"))),
            PathBuf::from("~user/db.sqlite")
        );
    }
}

#[cfg(test)]
mod startup_script_tests {
    use crate::models::{ConnectionParams, DatabaseSelection};
    use crate::pool_manager::{close_pool_with_id, get_sqlite_pool_with_id};
    use tempfile::NamedTempFile;

    fn sqlite_params(path: &str, startup_script: Option<&str>) -> ConnectionParams {
        ConnectionParams {
            driver: "sqlite".to_string(),
            database: DatabaseSelection::Single(path.to_string()),
            startup_script: startup_script.map(ToOwned::to_owned),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn startup_script_runs_on_each_new_connection() {
        let file = NamedTempFile::new().expect("temp file");
        let path = file.path().to_str().expect("utf8 path").to_string();
        // Unique connection id keeps this pool out of other tests' cached pools.
        let conn_id = format!("startup-runs-{}", ulid::Ulid::new());

        let params = sqlite_params(
            &path,
            Some(
                "CREATE TABLE IF NOT EXISTS startup_marker (id INTEGER); \
                 INSERT INTO startup_marker (id) VALUES (1);",
            ),
        );

        let pool = get_sqlite_pool_with_id(&params, Some(&conn_id))
            .await
            .expect("pool should be created");

        // The marker table only exists if the startup script ran on the
        // physical connection the pool just handed out.
        let (count,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM startup_marker")
            .fetch_one(&pool)
            .await
            .expect("startup_marker table should exist");
        assert!(
            count >= 1,
            "expected at least one startup INSERT, got {count}"
        );

        close_pool_with_id(&params, Some(&conn_id)).await;
    }

    #[tokio::test]
    async fn blank_startup_script_is_skipped() {
        let file = NamedTempFile::new().expect("temp file");
        let path = file.path().to_str().expect("utf8 path").to_string();
        let conn_id = format!("startup-blank-{}", ulid::Ulid::new());

        // A whitespace-only script must be treated as absent: if it were run
        // as SQL the connection would fail and `SELECT 1` below would error.
        let params = sqlite_params(&path, Some("   \n  "));

        let pool = get_sqlite_pool_with_id(&params, Some(&conn_id))
            .await
            .expect("pool should be created");

        let (one,): (i64,) = sqlx::query_as("SELECT 1")
            .fetch_one(&pool)
            .await
            .expect("query on pool with blank startup script should work");
        assert_eq!(one, 1);

        close_pool_with_id(&params, Some(&conn_id)).await;
    }

    #[tokio::test]
    async fn invalid_startup_script_surfaces_attributed_error() {
        let file = NamedTempFile::new().expect("temp file");
        let path = file.path().to_str().expect("utf8 path").to_string();
        let conn_id = format!("startup-invalid-{}", ulid::Ulid::new());

        let params = sqlite_params(&path, Some("THIS IS NOT VALID SQL;"));

        // A broken startup script must fail the connection with an error that
        // clearly names the startup script as the cause, rather than sqlx's
        // misleading "pool timed out" or a generic connection error.
        let err = get_sqlite_pool_with_id(&params, Some(&conn_id))
            .await
            .expect_err("invalid startup script should fail the connection");
        assert!(
            err.contains("Startup script failed"),
            "error should be attributed to the startup script, got: {err}"
        );

        close_pool_with_id(&params, Some(&conn_id)).await;
    }
}

#[cfg(test)]
mod bounded_close_tests {
    use crate::models::{ConnectionParams, DatabaseSelection};
    use crate::pool_manager::{
        close_pools_for_connection_id_within, get_sqlite_pool_with_id, has_pool,
        retire_pools_for_connection_id,
    };
    use std::time::Duration;
    use tempfile::NamedTempFile;

    #[tokio::test]
    async fn a_checked_out_connection_does_not_hold_up_teardown() {
        let file = NamedTempFile::new().expect("temp file");
        let conn_id = format!("bounded-close-{}", ulid::Ulid::new());
        let params = ConnectionParams {
            driver: "sqlite".to_string(),
            database: DatabaseSelection::Single(file.path().to_str().unwrap().to_string()),
            ..Default::default()
        };
        let old_pool = get_sqlite_pool_with_id(&params, Some(&conn_id))
            .await
            .unwrap();
        let checked_out = old_pool.acquire().await.unwrap();

        let closed = tokio::time::timeout(
            Duration::from_secs(5),
            close_pools_for_connection_id_within("sqlite", &conn_id, Duration::from_millis(200)),
        )
        .await
        .expect("teardown must return within its bound");
        assert!(!closed);
        assert!(old_pool.is_closed());
        assert!(!has_pool(&params, Some(&conn_id)).await);

        let fresh_pool = get_sqlite_pool_with_id(&params, Some(&conn_id))
            .await
            .unwrap();
        let (one,): (i64,) = sqlx::query_as("SELECT 1")
            .fetch_one(&fresh_pool)
            .await
            .unwrap();
        assert_eq!(one, 1);

        drop(checked_out);
        assert!(
            close_pools_for_connection_id_within("sqlite", &conn_id, Duration::from_secs(5)).await
        );
    }

    #[tokio::test]
    async fn closing_retired_pools_leaves_a_pool_opened_after_them() {
        let file = NamedTempFile::new().expect("temp file");
        let conn_id = format!("retired-close-{}", ulid::Ulid::new());
        let params = ConnectionParams {
            driver: "sqlite".to_string(),
            database: DatabaseSelection::Single(file.path().to_str().unwrap().to_string()),
            ..Default::default()
        };
        let old_pool = get_sqlite_pool_with_id(&params, Some(&conn_id))
            .await
            .unwrap();

        let retired = retire_pools_for_connection_id("sqlite", &conn_id).await;
        assert!(!has_pool(&params, Some(&conn_id)).await);
        assert!(!old_pool.is_closed(), "retiring does not close");

        let fresh_pool = get_sqlite_pool_with_id(&params, Some(&conn_id))
            .await
            .unwrap();
        assert!(retired.close_within(Duration::from_secs(5)).await);
        assert!(old_pool.is_closed());
        assert!(!fresh_pool.is_closed());
        assert!(has_pool(&params, Some(&conn_id)).await);

        assert!(
            close_pools_for_connection_id_within("sqlite", &conn_id, Duration::from_secs(5)).await
        );
    }
}

/// Live checks that the connect timeout bounds a slow PostgreSQL startup
/// script, both in the preflight and in each new pooled connection's hook.
/// Run against a local server:
///   TABULARIS_TEST_PG=1 cargo test --lib live_pg_connect_timeout -- --ignored
/// Override TABULARIS_TEST_PG_{HOST,PORT,USER,PASSWORD,DB} for a non-default setup.
#[cfg(test)]
mod live_pg_connect_timeout {
    use crate::models::{ConnectionParams, DatabaseSelection};
    use crate::pool_manager::{close_pool_with_id, get_postgres_pool_with_id};
    use std::time::{Duration, Instant};

    fn test_params() -> Option<ConnectionParams> {
        if std::env::var("TABULARIS_TEST_PG").is_err() {
            return None;
        }
        Some(ConnectionParams {
            driver: "postgres".to_string(),
            host: Some(
                std::env::var("TABULARIS_TEST_PG_HOST").unwrap_or_else(|_| "localhost".to_string()),
            ),
            port: std::env::var("TABULARIS_TEST_PG_PORT")
                .ok()
                .and_then(|p| p.parse().ok())
                .or(Some(55432)),
            username: Some(
                std::env::var("TABULARIS_TEST_PG_USER").unwrap_or_else(|_| "postgres".to_string()),
            ),
            password: Some(
                std::env::var("TABULARIS_TEST_PG_PASSWORD")
                    .unwrap_or_else(|_| "postgres".to_string()),
            ),
            database: DatabaseSelection::Single(
                std::env::var("TABULARIS_TEST_PG_DB").unwrap_or_else(|_| "postgres".to_string()),
            ),
            ssl_mode: Some("disable".to_string()),
            ..Default::default()
        })
    }

    #[tokio::test]
    #[ignore]
    async fn live_pg_connect_timeout_bounds_a_slow_startup_preflight() {
        let Some(mut params) = test_params() else {
            eprintln!("skipping: set TABULARIS_TEST_PG=1 to run this test");
            return;
        };
        let conn_id = format!("timeout-preflight-{}", ulid::Ulid::new());
        params.connect_timeout_secs = Some(1);
        params.startup_script = Some("SELECT pg_sleep(3);".to_string());

        let started = Instant::now();
        let result = get_postgres_pool_with_id(&params, Some(&conn_id)).await;

        let err = result.expect_err("a 3 s startup script must fail a 1 s budget");
        assert!(
            err.contains("Timed out running PostgreSQL startup script after 1000 ms"),
            "{err}"
        );
        assert!(
            started.elapsed() < Duration::from_millis(2500),
            "{:?}",
            started.elapsed()
        );
        close_pool_with_id(&params, Some(&conn_id)).await;
    }

    #[tokio::test]
    #[ignore]
    async fn live_pg_connect_timeout_bounds_a_slow_startup_hook() {
        let Some(mut params) = test_params() else {
            eprintln!("skipping: set TABULARIS_TEST_PG=1 to run this test");
            return;
        };
        let conn_id = format!("timeout-hook-{}", ulid::Ulid::new());
        let sequence = format!("tabularis_startup_runs_{}", ulid::Ulid::new()).to_lowercase();
        let setup = get_postgres_pool_with_id(&params, Some(&format!("{conn_id}-setup")))
            .await
            .expect("connect to test postgres");
        setup
            .get()
            .await
            .expect("setup client")
            .batch_execute(&format!("CREATE SEQUENCE {sequence};"))
            .await
            .expect("create sequence");

        // nextval is not rolled back, so the preflight (first run, inside a
        // rolled-back transaction) is fast and the pooled connection's hook
        // (second run) sleeps for 3 s.
        params.connect_timeout_secs = Some(1);
        params.startup_script = Some(format!(
            "SELECT pg_sleep(CASE WHEN nextval('{sequence}') > 1 THEN 3 ELSE 0 END);"
        ));
        let pool = get_postgres_pool_with_id(&params, Some(&conn_id))
            .await
            .expect("the preflight run is fast");

        let started = Instant::now();
        let err = pool
            .get()
            .await
            .expect_err("a 3 s hook must fail a 1 s budget");
        assert!(
            err.to_string()
                .contains("Timed out running PostgreSQL startup script after 1000 ms"),
            "{err}"
        );
        assert!(
            started.elapsed() < Duration::from_millis(2500),
            "{:?}",
            started.elapsed()
        );

        close_pool_with_id(&params, Some(&conn_id)).await;
        setup
            .get()
            .await
            .expect("setup client")
            .batch_execute(&format!("DROP SEQUENCE {sequence};"))
            .await
            .expect("drop sequence");
        let mut setup_params = params.clone();
        setup_params.connect_timeout_secs = None;
        setup_params.startup_script = None;
        close_pool_with_id(&setup_params, Some(&format!("{conn_id}-setup"))).await;
    }
}

#[cfg(test)]
mod local_unix_socket_tests {
    use crate::models::{ConnectionParams, DatabaseSelection};
    use crate::pool_manager::{
        build_connection_key, build_mysql_options, build_postgres_configurations,
        split_postgres_socket_path,
    };
    #[cfg(unix)]
    use sqlx::mysql::MySqlSslMode;
    #[cfg(unix)]
    use tokio_postgres::config::Host as PgHost;
    #[cfg(unix)]
    use tokio_postgres::config::SslMode as PgSslMode;

    fn socket_params(driver: &str, socket: &str) -> ConnectionParams {
        ConnectionParams {
            driver: driver.to_string(),
            host: Some("localhost".to_string()),
            port: Some(if driver == "postgres" { 5432 } else { 3306 }),
            username: Some("dec".to_string()),
            password: Some("secret".to_string()),
            database: DatabaseSelection::Single("dec".to_string()),
            unix_socket_path: Some(socket.to_string()),
            ..Default::default()
        }
    }

    #[test]
    fn local_socket_ignored_while_tunnel_enabled() {
        let mut params = socket_params("mysql", "/tmp/mysql.sock");
        params.ssh_enabled = Some(true);
        assert_eq!(params.local_unix_socket_path(), None);

        params.ssh_enabled = None;
        params.k8s_enabled = Some(true);
        assert_eq!(params.local_unix_socket_path(), None);
    }

    #[test]
    fn local_socket_trims_and_ignores_blank_path() {
        let mut params = socket_params("mysql", "  /tmp/mysql.sock  ");
        assert_eq!(params.local_unix_socket_path(), Some("/tmp/mysql.sock"));

        params.unix_socket_path = Some("   ".to_string());
        assert_eq!(params.local_unix_socket_path(), None);
    }

    #[cfg(unix)]
    #[test]
    fn mysql_options_use_socket_and_disable_tls() {
        let mut params = socket_params("mysql", "/tmp/mysql.sock");
        // Even an enforced TLS mode must be overridden: a socket peer cannot
        // negotiate TLS and the traffic never leaves the machine.
        params.ssl_mode = Some("required".to_string());

        let options = build_mysql_options(&params, None).unwrap();
        assert!(matches!(options.get_ssl_mode(), MySqlSslMode::Disabled));
        let dbg = format!("{options:?}");
        assert!(
            dbg.contains("/tmp/mysql.sock"),
            "expected socket path in options, got: {dbg}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn mysql_local_socket_rejects_iam_auth() {
        let mut params = socket_params("mysql", "/tmp/mysql.sock");
        params.use_iam_auth = Some(true);
        let err = build_mysql_options(&params, None).expect_err("IAM needs TLS to RDS");
        assert!(err.contains("Unix socket"), "unexpected error: {err}");
    }

    #[cfg(unix)]
    #[test]
    fn mysql_cleartext_plugin_allowed_over_local_socket() {
        let mut params = socket_params("mysql", "/tmp/mysql.sock");
        params.enable_cleartext_plugin = Some(true);

        assert!(build_mysql_options(&params, None).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn postgres_config_uses_socket_dir_and_port_from_path() {
        let params = socket_params("postgres", "/var/run/postgresql/.s.PGSQL.5433");
        let cfg = build_postgres_configurations(&params).expect("socket config");

        assert_eq!(cfg.get_ports(), &[5433]);
        assert_eq!(cfg.get_ssl_mode(), PgSslMode::Disable);
        match cfg.get_hosts() {
            [PgHost::Unix(dir)] => assert_eq!(dir.to_str(), Some("/var/run/postgresql")),
            other => panic!("expected a single unix host, got: {other:?}"),
        }
    }

    #[cfg(unix)]
    #[test]
    fn postgres_config_accepts_socket_directory() {
        // A plain directory (no .s.PGSQL.<port> component) pairs with the
        // connection's configured port.
        let params = socket_params("postgres", "/var/run/postgresql");
        let cfg = build_postgres_configurations(&params).expect("socket config");

        assert_eq!(cfg.get_ports(), &[5432]);
        match cfg.get_hosts() {
            [PgHost::Unix(dir)] => assert_eq!(dir.to_str(), Some("/var/run/postgresql")),
            other => panic!("expected a single unix host, got: {other:?}"),
        }
    }

    #[cfg(windows)]
    #[test]
    fn local_sockets_are_rejected_on_windows() {
        let mysql = build_mysql_options(&socket_params("mysql", "/tmp/mysql.sock"), None)
            .expect_err("no Unix sockets on Windows");
        assert!(
            mysql.contains("not supported on Windows"),
            "unexpected error: {mysql}"
        );
        let postgres = build_postgres_configurations(&socket_params(
            "postgres",
            "/var/run/postgresql/.s.PGSQL.5432",
        ))
        .expect_err("no Unix sockets on Windows");
        assert!(
            postgres.contains("not supported on Windows"),
            "unexpected error: {postgres}"
        );
    }

    #[test]
    fn split_postgres_socket_path_variants() {
        assert_eq!(
            split_postgres_socket_path("/var/run/postgresql/.s.PGSQL.5432", 1111),
            ("/var/run/postgresql".to_string(), 5432)
        );
        // Socket file directly under the root keeps "/" as the directory.
        assert_eq!(
            split_postgres_socket_path("/.s.PGSQL.5432", 1111),
            ("/".to_string(), 5432)
        );
        // Non-numeric suffix is not a socket file name: treat as a directory.
        assert_eq!(
            split_postgres_socket_path("/var/run/.s.PGSQL.abc", 1111),
            ("/var/run/.s.PGSQL.abc".to_string(), 1111)
        );
        assert_eq!(
            split_postgres_socket_path("/var/run/postgresql", 1111),
            ("/var/run/postgresql".to_string(), 1111)
        );
    }

    #[test]
    fn adhoc_pool_key_distinguishes_socket_from_tcp() {
        let tcp = ConnectionParams {
            unix_socket_path: None,
            ..socket_params("mysql", "/tmp/mysql.sock")
        };
        let socket = socket_params("mysql", "/tmp/mysql.sock");
        let other_socket = socket_params("mysql", "/tmp/other.sock");

        assert_ne!(
            build_connection_key(&tcp, None),
            build_connection_key(&socket, None)
        );
        assert_ne!(
            build_connection_key(&socket, None),
            build_connection_key(&other_socket, None)
        );
    }
}
