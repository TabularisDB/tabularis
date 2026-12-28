use super::*;

#[test]
fn mysql_unknown_database_is_not_a_generic_error() {
    let message = "error returned from database: 1049 (42000): Unknown database 'app'";
    assert_eq!(
        classify_message("mysql", message),
        DbErrorClass::DatabaseNotFound {
            database: Some("app".into()),
        }
    );
    assert_eq!(
        database_from_message("mysql", message, Some("other")),
        Some("app".into())
    );
}

#[test]
fn mysql_unknown_database_with_backticks_keeps_the_name() {
    let message = "1049 (42000): Unknown database `my db`";
    assert_eq!(
        classify_message("mysql", message),
        DbErrorClass::DatabaseNotFound {
            database: Some("my db".into()),
        }
    );
}

#[test]
fn mysql_no_database_selected_has_no_name() {
    let message = "1046 (3D000): No database selected";
    assert_eq!(
        classify_message("mysql", message),
        DbErrorClass::DatabaseNotFound { database: None }
    );
    assert_eq!(
        database_from_message("mysql", message, Some("app")),
        Some("app".into())
    );
}

#[test]
fn a_missing_table_whose_name_contains_1049_is_not_a_missing_database() {
    let message = "no such table: invoices_1049";
    assert_eq!(classify_message("sqlite", message), DbErrorClass::Other);
    assert_eq!(
        database_from_message("sqlite", message, Some("orders.db")),
        None
    );
    assert_eq!(
        database_from_message(
            "sqlite",
            "error returned from database: (code: 1) no such table: invoices_1049",
            Some("orders.db"),
        ),
        None
    );
    assert_eq!(
        database_from_message("sqlite", "no such table: invoices_1046", Some("orders.db")),
        None
    );
}

#[test]
fn a_sqlite_table_named_invalid_catalog_name_is_not_a_missing_database() {
    let message = "no such table: invalid_catalog_name";
    assert_eq!(classify_message("sqlite", message), DbErrorClass::Other);
    assert_eq!(
        database_from_message("sqlite", message, Some("orders.db")),
        None
    );
    assert_eq!(
        database_from_message("sqlite", "no such table: SQLSTATE 3D000", Some("orders.db")),
        None
    );
}

#[test]
fn a_duplicate_key_value_of_1049_is_not_a_missing_database() {
    assert_eq!(
        classify_message(
            "mysql",
            "1062 (23000): Duplicate entry '1049' for key 'PRIMARY'"
        ),
        DbErrorClass::Other
    );
    assert_eq!(
        database_from_message(
            "mysql",
            "Duplicate entry '1049' for key 'PRIMARY'",
            Some("orders.db"),
        ),
        None
    );
}

#[test]
fn mysql_unknown_database_without_an_errno_still_names_the_database() {
    let message = "Unknown database 'x'";
    assert_eq!(
        classify_message("mysql", message),
        DbErrorClass::DatabaseNotFound {
            database: Some("x".into()),
        }
    );
    assert_eq!(
        database_from_message("mysql", message, Some("shop")),
        Some("x".into())
    );
    assert_eq!(
        classify_message("mysql", "No database selected"),
        DbErrorClass::DatabaseNotFound { database: None }
    );
}

#[test]
fn a_phrase_inside_another_mysql_errno_is_not_a_missing_database() {
    let duplicate = "error returned from database: 1062 (23000): Duplicate entry 'no database selected' for key 'users.note'";
    assert_eq!(classify_message("mysql", duplicate), DbErrorClass::Other);
    assert_eq!(
        database_from_message("mysql", duplicate, Some("shop")),
        None
    );
    let missing_table =
        "error returned from database: 1146 (42S02): Table 'shop.no database selected' doesn't exist";
    assert_eq!(
        classify_message("mysql", missing_table),
        DbErrorClass::Other
    );
    assert_eq!(
        database_from_message("mysql", missing_table, Some("shop")),
        None
    );
}

#[test]
fn a_quoted_postgres_value_that_mentions_a_database_is_not_a_missing_database() {
    let message = "error returned from database: invalid input syntax for type integer: \"database orders does not exist\"";
    assert_eq!(classify_message("postgresql", message), DbErrorClass::Other);
    assert_eq!(
        database_from_message("postgresql", message, Some("orders.db")),
        None
    );
    assert_eq!(
        classify_message("postgresql", "FATAL: database `analytics` does not exist"),
        DbErrorClass::DatabaseNotFound {
            database: Some("analytics".into()),
        }
    );
}

#[test]
fn a_nearby_errno_is_not_1049() {
    assert_eq!(
        classify_message("mysql", "1146 (42S02): Table 'app.missing' doesn't exist"),
        DbErrorClass::Other
    );
    assert_eq!(
        classify_message("mysql", "1044 (42000): Access denied for user"),
        DbErrorClass::Other
    );
    assert_eq!(
        classify_message("mysql", "10490: not a database error"),
        DbErrorClass::Other
    );
}

#[test]
fn postgres_sqlstate_3d000_names_the_catalog_when_the_message_does() {
    let message = "error: database \"analytics\" does not exist (SQLSTATE 3D000)";
    assert_eq!(
        classify_message("postgresql", message),
        DbErrorClass::DatabaseNotFound {
            database: Some("analytics".into()),
        }
    );
    assert_eq!(
        database_from_message("postgresql", message, Some("orders.db")),
        Some("analytics".into())
    );
}

#[test]
fn postgres_sqlstate_without_a_name_uses_the_fallback() {
    let message = "FATAL: invalid_catalog_name SQLSTATE 3D000";
    assert_eq!(
        classify_message("postgresql", message),
        DbErrorClass::DatabaseNotFound { database: None }
    );
    assert_eq!(
        database_from_message("postgresql", message, Some("orders.db")),
        Some("orders.db".into())
    );
    assert_eq!(classify_message("sqlite", message), DbErrorClass::Other);
}

#[test]
fn a_sqlite_table_named_unable_to_open_database_file_is_not_a_missing_database() {
    assert_eq!(
        classify_message("sqlite", "no such table: unable to open database file"),
        DbErrorClass::Other
    );
    assert_eq!(
        database_from_message(
            "sqlite",
            "no such table: unable to open database file",
            Some("orders.db"),
        ),
        None
    );
    assert_eq!(
        database_from_message(
            "sqlite",
            "error returned from database: (code: 1) no such table: unable to open database file",
            Some("orders.db"),
        ),
        None
    );
    assert_eq!(
        database_from_message("sqlite", "unable to open database file", Some("orders.db")),
        Some("orders.db".into())
    );
}

#[test]
fn a_postgres_missing_relation_named_invalid_catalog_name_is_not_a_missing_database() {
    let message =
        "error returned from database: ERROR: relation \"invalid_catalog_name\" does not exist";
    assert_eq!(classify_message("postgresql", message), DbErrorClass::Other);
    assert_eq!(
        database_from_message("postgresql", message, Some("orders.db")),
        None
    );
    assert_eq!(
        database_from_message(
            "postgres",
            "ERROR: relation \"SQLSTATE 3D000\" does not exist",
            Some("orders.db"),
        ),
        None
    );
    assert_eq!(
        classify_message("postgresql", "invalid_catalog_name"),
        DbErrorClass::Other
    );
}

#[test]
fn sqlite_unable_to_open_is_a_missing_database() {
    let message = "error returned from database: (code: 14) unable to open database file";
    assert_eq!(
        classify_message("sqlite", message),
        DbErrorClass::DatabaseNotFound { database: None }
    );
    assert_eq!(
        database_from_message("sqlite", message, Some("/data/app.db")),
        Some("/data/app.db".into())
    );
}

#[test]
fn a_refused_connection_stays_unclassified() {
    assert_eq!(
        classify_message("mysql", "connection refused"),
        DbErrorClass::Other
    );
    assert_eq!(
        classify_message(
            "sqlite",
            "pool timed out while waiting for an open connection"
        ),
        DbErrorClass::Other
    );
    assert_eq!(
        database_from_message("postgresql", "syntax error", Some("app")),
        None
    );
}

#[test]
fn sqlite_memory_and_file_uris_are_not_stat_targets() {
    assert_eq!(sqlite_on_disk_path(":memory:"), None);
    assert_eq!(sqlite_on_disk_path("file:mem?mode=memory"), None);
    assert_eq!(sqlite_on_disk_path("file:/tmp/app.db"), None);
    assert_eq!(sqlite_on_disk_path("  "), None);
    assert_eq!(sqlite_on_disk_path("/tmp/app.db"), Some("/tmp/app.db"));
}

#[test]
fn a_home_prefix_expands_before_the_sqlite_file_is_checked() {
    let home = std::path::PathBuf::from("/home/dev");
    let expand = |database| {
        crate::sqlite_database::expand_sqlite_filename_with_home(
            sqlite_on_disk_path(database).unwrap(),
            Some(&home),
        )
    };
    assert_eq!(expand("~/db.sqlite"), home.join("db.sqlite"));
    assert_eq!(expand("~\\db.sqlite"), home.join("db.sqlite"));
    assert_eq!(
        crate::sqlite_database::expand_sqlite_filename_with_home(
            sqlite_on_disk_path("/tmp/app.db").unwrap(),
            None,
        ),
        std::path::PathBuf::from("/tmp/app.db")
    );
    assert!(sqlite_ping_path(":memory:").is_none());
}
