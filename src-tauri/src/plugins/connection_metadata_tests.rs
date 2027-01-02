use super::*;
use crate::drivers::driver_trait::DatabaseDriver;
use crate::models::RoutineCallArg;
use crate::plugins::driver::RpcDriver;
use crate::plugins::manager::ConfigManifest;
use serde_json::json;

fn manifest() -> PluginManifest {
    serde_json::from_value(json!({
        "id": "jdbc-test", "name": "JDBC test", "version": "1.0.0",
        "description": "", "default_port": null,
        "capabilities": {
            "schemas": true, "views": true, "routines": false,
            "file_based": false, "identifier_quote": "\"", "alter_primary_key": false
        },
        "type_mappings": { "JSON": "TEXT" }
    }))
    .unwrap()
}

fn types() -> Vec<DataTypeInfo> {
    serde_json::from_value(json!([{
        "name": "TEXT", "category": "string", "requires_length": false,
        "requires_precision": false
    }]))
    .unwrap()
}

fn params(uri: &str) -> ConnectionParams {
    ConnectionParams {
        driver: "jdbc-test".into(),
        connection_id: Some("connection-one".into()),
        connection_uri: Some(uri.into()),
        ..Default::default()
    }
}

#[test]
fn omitted_fields_preserve_static_metadata() {
    let base = manifest();
    let resolved = ConnectionMetadataOverrides::default()
        .resolve(&base, &types())
        .unwrap();
    assert_eq!(
        serde_json::to_value(&resolved.capabilities).unwrap(),
        serde_json::to_value(&base.capabilities).unwrap()
    );
    assert_eq!(resolved.data_types[0].name, "TEXT");
    assert_eq!(resolved.type_mappings["JSON"], "TEXT");
}

#[tokio::test]
async fn discovery_can_disable_the_manifest_debugger_for_one_connection() {
    let mut base = manifest();
    base.capabilities.routine_debug = Some(1);
    let driver = crate::plugins::driver::test_driver_with_manifest(base, |request| {
        assert_eq!(request.method, "get_connection_metadata");
        assert_eq!(
            request.params["supported_capability_overrides"],
            json!(["routine_debug"])
        );
        Ok(json!({ "capabilities": { "routine_debug": false } }))
    })
    .with_connection_metadata(true);

    let snapshot = driver
        .for_connection(&params("jdbc:example"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(snapshot.manifest().capabilities.routine_debug, None);
    assert_eq!(driver.manifest().capabilities.routine_debug, Some(1));

    let overrides: ConnectionMetadataOverrides =
        serde_json::from_value(json!({ "capabilities": { "routine_debug": true } })).unwrap();
    assert_eq!(
        overrides
            .resolve(&manifest(), &[])
            .unwrap()
            .capabilities
            .routine_debug,
        None
    );
}

#[test]
fn explicit_false_and_empty_collections_replace_defaults() {
    let overrides: ConnectionMetadataOverrides = serde_json::from_value(json!({
        "capabilities": { "schemas": false, "views": false, "manage_tables": false },
        "data_types": [], "type_mappings": {}
    }))
    .unwrap();
    let base = manifest();
    let resolved = overrides.resolve(&base, &types()).unwrap();
    assert!(!resolved.capabilities.schemas);
    assert!(!resolved.capabilities.views);
    assert!(!resolved.capabilities.manage_tables);
    assert!(resolved.data_types.is_empty());
    assert!(resolved.type_mappings.is_empty());
    assert!(base.capabilities.schemas);
}

#[test]
fn metadata_cannot_change_connection_setup_or_lift_readonly() {
    for field in [
        "file_based",
        "in_memory",
        "connection_uri",
        "supports_ssl",
        "ssl_modes",
        "no_connection_required",
    ] {
        let mut capabilities = serde_json::Map::new();
        capabilities.insert(field.into(), json!(true));
        assert!(serde_json::from_value::<ConnectionMetadataOverrides>(
            json!({"capabilities": capabilities})
        )
        .is_err());
    }
    let mut base = manifest();
    base.capabilities.readonly = true;
    let overrides: ConnectionMetadataOverrides =
        serde_json::from_value(json!({"capabilities": {"readonly": false}})).unwrap();
    assert!(
        overrides
            .resolve(&base, &types())
            .unwrap()
            .capabilities
            .readonly
    );
}

#[test]
fn metadata_cannot_enable_server_session_cancel_beyond_manifest() {
    let mut base = manifest().capabilities;
    for (manifest_cancel, override_cancel, expected) in [
        (false, Some(true), false),
        (true, Some(false), false),
        (true, Some(true), true),
        (true, None, true),
        (false, None, false),
    ] {
        base.server_session_cancel = manifest_cancel;
        let overrides = ConnectionCapabilityOverrides {
            server_session_cancel: override_cancel,
            ..Default::default()
        };
        assert_eq!(
            overrides.apply(&base).unwrap().server_session_cancel,
            expected,
            "manifest={manifest_cancel}, override={override_cancel:?}"
        );
    }
}

#[test]
fn invalid_types_quotes_and_dialects_are_rejected() {
    for payload in [
        json!({"capabilities": {"schemas": "yes"}}),
        json!({"capabilities": {"sql_dialect": 42}}),
        json!({"data_types": [{}]}),
        json!(null),
    ] {
        assert!(serde_json::from_value::<ConnectionMetadataOverrides>(payload).is_err());
    }
    for payload in [
        json!({"capabilities": {"identifier_quote": " "}}),
        json!({"capabilities": {"identifier_quote": "]"}}),
        json!({"capabilities": {"identifier_quote": "[]"}}),
        json!({"data_types": [{"name": "", "category": "string", "requires_length": false, "requires_precision": false}]}),
    ] {
        let overrides: ConnectionMetadataOverrides = serde_json::from_value(payload).unwrap();
        assert!(overrides.resolve(&manifest(), &types()).is_err());
    }
}

#[test]
fn metadata_accepts_the_identifier_quotes_of_the_manifest_schema() {
    let schema: serde_json::Value =
        serde_json::from_str(include_str!("../../../plugins/manifest.schema.json")).unwrap();
    let quotes = schema["properties"]["capabilities"]["properties"]["identifier_quote"]["enum"]
        .as_array()
        .unwrap();
    assert!(quotes.contains(&json!("[")));
    for quote in quotes {
        let overrides: ConnectionMetadataOverrides =
            serde_json::from_value(json!({"capabilities": {"identifier_quote": quote}})).unwrap();
        let resolved = overrides.resolve(&manifest(), &types()).unwrap();
        assert_eq!(json!(resolved.capabilities.identifier_quote), *quote);
    }
}

#[test]
fn unknown_metadata_dialect_keeps_the_manifest_dialect() {
    let mut base = manifest();
    base.capabilities.sql_dialect = Some(SqlDialect::Mysql);
    let overrides: ConnectionMetadataOverrides =
        serde_json::from_value(json!({"capabilities": {"sql_dialect": "future-dialect"}})).unwrap();
    assert_eq!(overrides.capabilities.sql_dialect, None);
    let resolved = overrides.resolve(&base, &types()).unwrap();
    // Not generic: the manifest's dialect stays.
    assert_eq!(resolved.capabilities.sql_dialect, Some(SqlDialect::Mysql));

    // Without a manifest dialect it stays unset.
    let resolved = overrides.resolve(&manifest(), &types()).unwrap();
    assert_eq!(resolved.capabilities.sql_dialect, None);
}

#[test]
fn known_and_null_metadata_dialects() {
    let mut base = manifest();
    base.capabilities.sql_dialect = Some(SqlDialect::Mysql);
    let overrides: ConnectionMetadataOverrides =
        serde_json::from_value(json!({"capabilities": {"sql_dialect": "postgres"}})).unwrap();
    assert_eq!(
        overrides
            .resolve(&base, &types())
            .unwrap()
            .capabilities
            .sql_dialect,
        Some(SqlDialect::Postgres)
    );
    let overrides: ConnectionMetadataOverrides =
        serde_json::from_value(json!({"capabilities": {"sql_dialect": null}})).unwrap();
    assert_eq!(
        overrides
            .resolve(&base, &types())
            .unwrap()
            .capabilities
            .sql_dialect,
        Some(SqlDialect::Mysql)
    );
}

#[test]
fn static_manifest_wire_shape_and_opt_in_default_are_unchanged() {
    let base = manifest();
    let details = DriverManifestDetails {
        manifest: base.clone(),
        connection_metadata: None,
    };
    assert_eq!(
        serde_json::to_value(details).unwrap(),
        serde_json::to_value(base).unwrap()
    );
    let config: ConfigManifest = serde_json::from_value(json!({
        "name": "old-plugin", "version": "1.0.0", "description": "", "executable": "driver"
    }))
    .unwrap();
    assert!(!config.connection_metadata);
}

#[tokio::test]
async fn cache_distinguishes_connection_parameters_and_canonicalizes_extras() {
    let cache = ConnectionMetadataCache::default();
    let original = params("jdbc:postgresql://localhost/one");
    let first = cache.entry(&original).await.unwrap();
    assert!(Arc::ptr_eq(&first, &cache.entry(&original).await.unwrap()));
    let mut changed = original.clone();
    changed.password = Some("changed".into());
    assert!(!Arc::ptr_eq(&first, &cache.entry(&changed).await.unwrap()));
    changed = original.clone();
    changed.connection_id = Some("another-connection".into());
    let other_connection = cache.entry(&changed).await.unwrap();
    assert!(!Arc::ptr_eq(&first, &other_connection));
    let mut a = original.clone();
    a.extra.insert("a".into(), "1".into());
    a.extra.insert("b".into(), "2".into());
    let mut b = original.clone();
    b.extra.insert("b".into(), "2".into());
    b.extra.insert("a".into(), "1".into());
    assert!(Arc::ptr_eq(
        &cache.entry(&a).await.unwrap(),
        &cache.entry(&b).await.unwrap()
    ));
    cache.invalidate(Some("connection-one")).await;
    assert!(!Arc::ptr_eq(&first, &cache.entry(&original).await.unwrap()));
    assert!(Arc::ptr_eq(
        &other_connection,
        &cache.entry(&changed).await.unwrap()
    ));
}

#[tokio::test]
async fn clearing_cache_detaches_inflight_results_and_bounds_temporary_connections() {
    let cache = ConnectionMetadataCache::default();
    let params = params("jdbc:postgresql://localhost/one");
    let old = cache.entry(&params).await.unwrap();
    cache.invalidate(Some("connection-one")).await;
    let current = cache.entry(&params).await.unwrap();
    old.set(
        ConnectionMetadataOverrides::default()
            .resolve(&manifest(), &types())
            .unwrap(),
    )
    .unwrap();
    assert!(current.get().is_none());
    for i in 0..200 {
        let mut next = params.clone();
        next.connection_id = Some(i.to_string());
        cache.entry(&next).await.unwrap();
    }
    assert!(cache.len().await <= 128);
}

async fn rpc_driver(enabled: bool) -> RpcDriver {
    RpcDriver::new(
        manifest(),
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/connection_metadata_plugin.py"),
        Some(if cfg!(windows) { "python" } else { "python3" }.into()),
        types(),
        HashMap::new(),
    )
    .await
    .unwrap()
    .with_connection_metadata(enabled)
}

#[tokio::test]
async fn static_plugin_receives_no_discovery_rpc() {
    let driver = rpc_driver(false).await;
    let params = params("jdbc:postgresql://localhost/one");
    assert!(driver.for_connection(&params).await.unwrap().is_none());
    assert_eq!(driver.get_databases(&params).await.unwrap(), ["0"]);
    assert_eq!(
        driver
            .get_create_table_sql("example", Vec::new(), None)
            .await
            .unwrap(),
        ["no-connection-params"]
    );
    driver.shutdown().await;
}

#[tokio::test]
async fn rpc_snapshots_isolate_types_dialect_and_sql_fallbacks() {
    let driver = rpc_driver(true).await;
    let pg = params("jdbc:postgresql://localhost/one");
    let mysql = params("jdbc:mysql://localhost/two");
    let (one, two) = tokio::join!(driver.for_connection(&pg), driver.for_connection(&mysql));
    let one = one.unwrap().unwrap();
    let two = two.unwrap().unwrap();
    assert!(one.manifest().capabilities.schemas);
    assert!(!two.manifest().capabilities.schemas);
    assert_eq!(
        one.manifest().capabilities.sql_dialect,
        Some(SqlDialect::Postgres)
    );
    assert_eq!(
        two.manifest().capabilities.sql_dialect,
        Some(SqlDialect::Mysql)
    );
    assert_eq!(one.get_data_types()[0].name, "JSONB");
    assert_eq!(two.get_data_types()[0].name, "JSON");
    assert_eq!(one.map_inferred_type("json"), "JSONB");
    assert_eq!(driver.get_data_types()[0].name, "TEXT");
    assert_eq!(
        one.get_create_table_sql("example", Vec::new(), None)
            .await
            .unwrap(),
        [pg.connection_uri.clone().unwrap()]
    );
    assert_eq!(
        two.get_create_table_sql("example", Vec::new(), None)
            .await
            .unwrap(),
        [mysql.connection_uri.clone().unwrap()]
    );
    // The command supplies saved parameters; discovery resolved the runtime URI.
    let unresolved = ConnectionParams::default();
    assert_eq!(
        one.get_create_foreign_key_sql(
            &unresolved,
            "example",
            "fk",
            "parent_id",
            "parent",
            "id",
            None,
            None,
            None,
        )
        .await
        .unwrap(),
        [pg.connection_uri.clone().unwrap()]
    );
    let args: Vec<RoutineCallArg> = Vec::new();
    let sql = two
        .build_routine_call_sql(&mysql, "example", "PROCEDURE", &args, None, None)
        .await
        .unwrap();
    assert!(sql.contains("`example`"), "{sql}");
    for signature in ["x numeric", ""] {
        let sql = one
            .build_routine_call_sql(
                &pg,
                "example",
                "FUNCTION",
                &args,
                Some("public"),
                Some(signature),
            )
            .await
            .unwrap();
        assert_eq!(sql, format!("fixture signature: {signature}"));
    }
    driver.shutdown().await;
}

#[tokio::test]
async fn concurrent_discovery_is_shared_and_reconnect_refreshes() {
    let driver = rpc_driver(true).await;
    let params = params("jdbc:postgresql://localhost/one");
    let (a, b) = tokio::join!(
        driver.for_connection(&params),
        driver.for_connection(&params)
    );
    a.unwrap();
    b.unwrap();
    assert_eq!(driver.get_databases(&params).await.unwrap(), ["1"]);
    driver
        .invalidate_connection_metadata(params.connection_id.as_deref())
        .await;
    driver.for_connection(&params).await.unwrap();
    assert_eq!(driver.get_databases(&params).await.unwrap(), ["2"]);
    driver.shutdown().await;
}

#[tokio::test]
async fn only_remote_method_not_found_falls_back() {
    let driver = rpc_driver(true).await;
    let mut params = params("jdbc:postgresql://localhost/one");
    params.extra.insert("case".into(), "missing".into());
    let snapshot = driver.for_connection(&params).await.unwrap().unwrap();
    assert_eq!(snapshot.get_data_types()[0].name, "TEXT");
    for case in ["failure", "malformed", "null"] {
        params.extra.insert("case".into(), case.into());
        assert!(driver.for_connection(&params).await.is_err(), "{case}");
    }
    // Failures are retried, rather than poisoning the cache with defaults.
    driver.for_connection(&params).await.err().unwrap();
    assert_eq!(driver.get_databases(&params).await.unwrap(), ["5"]);
    driver.shutdown().await;
}

#[tokio::test]
async fn metadata_cache_isolates_tenants_and_prevents_cross_tenant_eviction() {
    use crate::application::access_control::scope_tenant_cache;

    let cache = ConnectionMetadataCache::default();
    let shared_params = params("jdbc:postgresql://localhost/shared");

    // Two tenants get distinct OnceCells for identical connection parameters.
    let cell_a = scope_tenant_cache(Some("tenant-a".into()), async {
        cache.entry(&shared_params).await.unwrap()
    })
    .await;
    let cell_b = scope_tenant_cache(Some("tenant-b".into()), async {
        cache.entry(&shared_params).await.unwrap()
    })
    .await;
    let cell_instance = cache.entry(&shared_params).await.unwrap();

    assert!(!Arc::ptr_eq(&cell_a, &cell_b));
    assert!(!Arc::ptr_eq(&cell_a, &cell_instance));
    assert!(!Arc::ptr_eq(&cell_b, &cell_instance));

    // Invalidating tenant-a does not touch tenant-b or instance entries.
    cache
        .invalidate_for_tenant("tenant-a", shared_params.connection_id.as_deref())
        .await;
    let cell_a_after = scope_tenant_cache(Some("tenant-a".into()), async {
        cache.entry(&shared_params).await.unwrap()
    })
    .await;
    let cell_b_after = scope_tenant_cache(Some("tenant-b".into()), async {
        cache.entry(&shared_params).await.unwrap()
    })
    .await;
    assert!(!Arc::ptr_eq(&cell_a, &cell_a_after));
    assert!(Arc::ptr_eq(&cell_b, &cell_b_after));

    // Tenant-a filling up its own per-tenant quota does not evict tenant-b's warm entry.
    scope_tenant_cache(Some("tenant-a".into()), async {
        for i in 0..100 {
            let mut next = shared_params.clone();
            next.connection_id = Some(format!("tenant-a-conn-{i}"));
            cache.entry(&next).await.unwrap();
        }
    })
    .await;
    let cell_b_still_warm = scope_tenant_cache(Some("tenant-b".into()), async {
        cache.entry(&shared_params).await.unwrap()
    })
    .await;
    assert!(Arc::ptr_eq(&cell_b, &cell_b_still_warm));
    assert!(cache.len().await <= MAX_TOTAL_TENANT_METADATA_ENTRIES + MAX_INSTANCE_METADATA_ENTRIES);
}
