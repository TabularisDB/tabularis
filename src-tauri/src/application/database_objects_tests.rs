use super::*;
use crate::runtime::events::NoopRuntimeEvents;
use crate::runtime::paths::FixedRuntimePaths;
use crate::runtime::secrets::RuntimeSecrets;

struct UnavailableSecrets;

impl RuntimeSecrets for UnavailableSecrets {
    fn get(&self, _: &str) -> Result<Option<String>, String> {
        panic!("offline SQL preview must not read credentials");
    }
    fn set(&self, _: &str, _: &str) -> Result<(), String> {
        panic!("offline SQL preview must not write credentials");
    }
    fn delete(&self, _: &str) -> Result<(), String> {
        panic!("offline SQL preview must not delete credentials");
    }
}

#[tokio::test]
async fn mysql_column_previews_without_comment_text_stay_offline() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            temp.path().into(),
            temp.path().into(),
        )),
        Arc::new(NoopRuntimeEvents),
        Arc::new(UnavailableSecrets),
    );
    crate::drivers::registry::register_driver(crate::drivers::mysql::MysqlDriver::new()).await;
    let params = ConnectionParams {
        driver: "mysql".into(),
        host: Some("unreachable.invalid".into()),
        ssh_enabled: Some(true),
        ..Default::default()
    };
    std::fs::write(
        runtime.paths.connections_file(),
        serde_json::to_vec(&serde_json::json!([
            {"id": "offline", "name": "Offline MySQL", "params": params}
        ]))
        .unwrap(),
    )
    .unwrap();
    let column = ColumnDefinition {
        name: "label".into(),
        data_type: "VARCHAR(20)".into(),
        is_nullable: false,
        is_pk: false,
        is_auto_increment: false,
        default_value: Some("'new'".into()),
        comment: None,
        on_update: None,
    };
    let added = get_add_column_sql(&runtime, "offline", "t".into(), column.clone(), None, None)
        .await
        .unwrap();
    assert_eq!(
        added,
        ["ALTER TABLE `t` ADD COLUMN `label` VARCHAR(20) NOT NULL DEFAULT 'new'"]
    );
    let mut old = column.clone();
    old.comment = Some("old comment".into());
    let changed = get_alter_column_sql(&runtime, "offline", "t".into(), old, column, None, None)
        .await
        .unwrap();
    assert!(changed[0].ends_with(" COMMENT ''"));
}

/// The marker that says the reference system of a spatial column could not be
/// read must never reach a statement.
mod unknown_srid_statements {
    use super::*;

    /// A runtime with one offline connection to the given driver.
    ///
    /// The temporary directory is returned with it: it holds the connections
    /// file, so it has to outlive the runtime.
    async fn runtime_with(
        driver: &str,
        register: impl std::future::Future<Output = ()>,
    ) -> (RuntimeContext, tempfile::TempDir) {
        let temp = tempfile::tempdir().unwrap();
        let runtime = RuntimeContext::new(
            Arc::new(FixedRuntimePaths::new(
                temp.path().into(),
                temp.path().into(),
            )),
            Arc::new(NoopRuntimeEvents),
            Arc::new(UnavailableSecrets),
        );
        register.await;
        let params = ConnectionParams {
            driver: driver.into(),
            host: Some("unreachable.invalid".into()),
            ..Default::default()
        };
        std::fs::write(
            runtime.paths.connections_file(),
            serde_json::to_vec(&serde_json::json!([
                {"id": "offline", "name": "Offline", "params": params}
            ]))
            .unwrap(),
        )
        .unwrap();
        (runtime, temp)
    }

    /// A column whose type carries the marker.
    fn marked(name: &str, data_type: &str) -> ColumnDefinition {
        ColumnDefinition {
            name: name.into(),
            data_type: data_type.into(),
            is_nullable: true,
            is_pk: false,
            is_auto_increment: false,
            default_value: None,
            comment: None,
            on_update: None,
        }
    }

    /// A driver that puts the declared type of a column into its statement,
    /// like a driver that writes the type back verbatim would.
    fn echo_type_driver(id: &str) -> crate::plugins::driver::RpcDriver {
        let mut manifest = crate::drivers::mysql::MysqlDriver::new().manifest().clone();
        manifest.id = id.to_string();
        manifest.is_builtin = false;
        crate::plugins::driver::test_driver_with_manifest(manifest, |request| {
            let params = &request.params;
            match request.method.as_str() {
                "get_alter_column_sql" => Ok(serde_json::json!([format!(
                    "ALTER TABLE \"t\" ALTER COLUMN \"{}\" TYPE {}",
                    params["new_column"]["name"].as_str().unwrap_or_default(),
                    params["new_column"]["data_type"]
                        .as_str()
                        .unwrap_or_default(),
                )])),
                "get_add_column_sql" => Ok(serde_json::json!([format!(
                    "ALTER TABLE \"t\" ADD COLUMN \"{}\" {}",
                    params["column"]["name"].as_str().unwrap_or_default(),
                    params["column"]["data_type"].as_str().unwrap_or_default(),
                )])),
                method => panic!("The marker test must not fall through to {method}"),
            }
        })
    }

    #[tokio::test]
    async fn an_alter_that_would_carry_the_marker_into_a_statement_is_refused() {
        // A driver that puts the type of the column into the statement would
        // write the marker to the database, so the statement is refused.
        let (runtime, _temp) = runtime_with(
            "echo-alter-driver",
            crate::drivers::registry::register_driver(echo_type_driver("echo-alter-driver")),
        )
        .await;
        let error = get_alter_column_sql(
            &runtime,
            "offline",
            "t".into(),
            marked("p", "point"),
            marked("p", "point SRID unknown"),
            None,
            None,
        )
        .await
        .unwrap_err();
        assert!(error.starts_with(crate::drivers::common::UNKNOWN_SRID_ERROR_CODE));
        crate::drivers::registry::unregister_driver("echo-alter-driver").await;
    }

    #[tokio::test]
    async fn an_add_that_would_carry_the_marker_into_a_statement_is_refused() {
        // The same holds for a column that is added: no driver may write the
        // marker as a declaration.
        let (runtime, _temp) = runtime_with(
            "echo-add-driver",
            crate::drivers::registry::register_driver(echo_type_driver("echo-add-driver")),
        )
        .await;
        let error = get_add_column_sql(
            &runtime,
            "offline",
            "t".into(),
            marked("p", "point SRID unknown"),
            None,
            None,
        )
        .await
        .unwrap_err();
        assert!(error.starts_with(crate::drivers::common::UNKNOWN_SRID_ERROR_CODE));
        crate::drivers::registry::unregister_driver("echo-add-driver").await;
    }

    #[tokio::test]
    async fn an_alter_with_a_known_reference_system_is_not_refused() {
        // The attribute of a spatial column whose reference system is known
        // is a declaration, so it belongs in the statement.
        let (runtime, _temp) = runtime_with(
            "mysql",
            crate::drivers::registry::register_driver(crate::drivers::mysql::MysqlDriver::new()),
        )
        .await;
        let statements = get_alter_column_sql(
            &runtime,
            "offline",
            "t".into(),
            marked("p", "point SRID 4326"),
            marked("q", "point SRID 4326"),
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            statements,
            ["ALTER TABLE `t` CHANGE `p` `q` point SRID 4326 NULL"]
        );
    }
}
