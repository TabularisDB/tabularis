use serde_json::json;

use crate::drivers::driver_trait::DriverCapabilities;
use crate::drivers::ssl_modes::{apply_legacy_ssl_modes, legacy_ssl_modes, SslModes};

fn capabilities_with(ssl_modes: serde_json::Value) -> DriverCapabilities {
    let mut capabilities = serde_json::to_value(DriverCapabilities::default()).unwrap();
    capabilities["supports_ssl"] = json!(true);
    capabilities["ssl_modes"] = ssl_modes;
    serde_json::from_value(capabilities).unwrap()
}

fn https_declaration() -> serde_json::Value {
    json!({
        "modes": ["disable", "require"],
        "default": "disable",
        "url_params": [
            {"names": ["sslmode"]},
            {"names": ["Secure", "ssl"], "values": {"TRUE": "require", "false": "disable"}}
        ],
        "url_export": {"name": "secure", "values": {"disable": "false", "require": "true"}}
    })
}

#[test]
fn a_valid_declaration_loads_with_matched_parts_lower_cased() {
    let caps = capabilities_with(https_declaration());
    let modes = caps.ssl_modes.expect("declaration kept");
    assert_eq!(modes.modes, vec!["disable", "require"]);
    assert_eq!(modes.default, "disable");
    assert_eq!(modes.url_params[1].names, vec!["secure", "ssl"]);
    assert_eq!(
        modes.url_params[1].values.get("true").map(String::as_str),
        Some("require")
    );
}

#[test]
fn the_camel_case_alias_is_accepted() {
    let mut capabilities = serde_json::to_value(DriverCapabilities::default()).unwrap();
    capabilities["sslModes"] = json!({"modes": ["off", "on"], "default": "on"});
    let caps: DriverCapabilities = serde_json::from_value(capabilities).unwrap();
    assert_eq!(caps.ssl_modes.map(|m| m.default), Some("on".to_string()));
}

#[test]
fn read_url_value_matches_names_and_values_case_insensitively() {
    let modes = capabilities_with(https_declaration()).ssl_modes.unwrap();
    assert_eq!(modes.read_url_value("SECURE", " True "), Some("require"));
    assert_eq!(modes.read_url_value("ssl", "false"), Some("disable"));
    assert_eq!(modes.read_url_value("sslmode", "REQUIRE"), Some("require"));
    assert_eq!(modes.read_url_value("sslmode", "verify-full"), None);
    assert_eq!(modes.read_url_value("secure", "maybe"), None);
    assert_eq!(modes.read_url_value("tls", "true"), None);
}

#[test]
fn an_invalid_declaration_is_dropped_without_failing_the_manifest() {
    for invalid in [
        json!({"modes": [], "default": "x"}),
        json!({"modes": ["a", "A"], "default": "a"}),
        json!({"modes": ["a", " "], "default": "a"}),
        json!({"modes": ["a"], "default": "b"}),
        json!({"modes": ["a"], "default": "a", "verifying_modes": ["b"]}),
        json!({"modes": ["a"], "default": "a", "url_params": [{"names": []}]}),
        json!({"modes": ["a"], "default": "a", "url_params": [{"names": ["p"], "values": {"1": "b"}}]}),
        json!({"modes": ["a"], "default": "a", "url_export": {"name": "p"}}),
        json!({"modes": ["a"], "default": "a", "url_export": {"name": "p", "values": {"b": "1"}}}),
        json!("require"),
        json!({"modes": "a", "default": "a"}),
    ] {
        let caps = capabilities_with(invalid.clone());
        assert!(caps.ssl_modes.is_none(), "{invalid} should be dropped");
        assert!(caps.supports_ssl);
    }
}

#[test]
fn an_export_that_does_not_read_back_is_rejected() {
    let declaration: SslModes = serde_json::from_value(json!({
        "modes": ["disable", "require"],
        "default": "disable",
        "url_params": [{"names": ["secure"], "values": {"true": "require", "false": "disable"}}],
        "url_export": {"name": "secure", "values": {"disable": "false", "require": "on"}}
    }))
    .unwrap();
    let reason = declaration.validated().unwrap_err();
    assert!(reason.contains("secure=on"), "{reason}");
}

#[test]
fn an_overlong_mode_is_rejected() {
    let long = "x".repeat(65);
    let caps = capabilities_with(json!({"modes": [long.clone()], "default": long}));
    assert!(caps.ssl_modes.is_none());
}

#[test]
fn null_or_missing_declarations_stay_none() {
    assert!(capabilities_with(json!(null)).ssl_modes.is_none());
    let caps: DriverCapabilities =
        serde_json::from_value(serde_json::to_value(DriverCapabilities::default()).unwrap())
            .unwrap();
    assert!(caps.ssl_modes.is_none());
}

#[test]
fn a_declaration_survives_a_serialization_round_trip() {
    let caps = capabilities_with(https_declaration());
    let value = serde_json::to_value(&caps).unwrap();
    let back: DriverCapabilities = serde_json::from_value(value).unwrap();
    assert_eq!(back.ssl_modes, caps.ssl_modes);
}

#[test]
fn undeclared_capabilities_do_not_serialize_the_field() {
    let value = serde_json::to_value(DriverCapabilities::default()).unwrap();
    assert!(value.get("ssl_modes").is_none());
}

#[test]
fn the_legacy_clickhouse_declaration_is_valid_and_round_trips() {
    let legacy = legacy_ssl_modes("clickhouse").unwrap();
    assert_eq!(legacy.clone().validated(), Ok(legacy.clone()));
    for (name, value, mode) in [
        ("ssl", "true", "require"),
        ("secure", "true", "require"),
        ("sslmode", "require", "require"),
        ("ssl", "false", "disable"),
        ("secure", "0", "disable"),
        ("sslmode", "disable", "disable"),
    ] {
        assert_eq!(
            legacy.read_url_value(name, value),
            Some(mode),
            "{name}={value}"
        );
    }
    assert!(legacy.verifying_modes.is_empty());
    assert!(legacy_ssl_modes("postgres").is_none());
}

#[test]
fn the_legacy_declaration_fills_only_an_undeclared_ssl_driver() {
    let mut legacy_manifest = DriverCapabilities {
        supports_ssl: true,
        ..DriverCapabilities::default()
    };
    apply_legacy_ssl_modes("clickhouse", &mut legacy_manifest);
    assert_eq!(legacy_manifest.ssl_modes, legacy_ssl_modes("clickhouse"));

    let mut declared = capabilities_with(json!({"modes": ["off", "on"], "default": "on"}));
    apply_legacy_ssl_modes("clickhouse", &mut declared);
    assert_eq!(
        declared.ssl_modes.map(|m| m.modes),
        Some(vec!["off".into(), "on".into()])
    );

    let mut no_ssl = DriverCapabilities::default();
    apply_legacy_ssl_modes("clickhouse", &mut no_ssl);
    assert!(no_ssl.ssl_modes.is_none());
    let mut other = DriverCapabilities {
        supports_ssl: true,
        ..DriverCapabilities::default()
    };
    apply_legacy_ssl_modes("clickhouse-fork", &mut other);
    assert!(other.ssl_modes.is_none());
}
