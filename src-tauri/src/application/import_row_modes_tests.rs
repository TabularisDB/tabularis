use super::*;

fn columns() -> Vec<String> {
    ["\"org\"", "\"code\"", "\"name\""]
        .map(String::from)
        .to_vec()
}

fn rows() -> Vec<Vec<String>> {
    vec![
        ["1", "'a'", "'Alpha'"].map(String::from).to_vec(),
        ["1", "'b'", "'Beta'"].map(String::from).to_vec(),
    ]
}

/// A composite key (org, code) over the first two columns.
fn statements(mode: RowMode, strategy: Strategy, dialect: Option<SqlDialect>) -> Vec<String> {
    let (columns, rows) = (columns(), rows());
    let batch = Batch {
        table: "\"t\"",
        columns: &columns,
        key: &[0, 1],
        rows: &rows,
    };
    write_statements(mode, strategy, dialect, &batch)
}

#[test]
fn strategy_follows_the_declared_dialect() {
    assert_eq!(
        strategy(Some(SqlDialect::Postgres), false, false),
        Strategy::OnConflict
    );
    assert_eq!(
        strategy(Some(SqlDialect::Sqlite), false, false),
        Strategy::OnConflict
    );
    assert_eq!(
        strategy(Some(SqlDialect::Mysql), true, false),
        Strategy::OnDuplicateKey
    );
    assert_eq!(
        strategy(Some(SqlDialect::Mysql), false, false),
        Strategy::UpdateThenInsert
    );
    assert_eq!(
        strategy(Some(SqlDialect::Mssql), false, false),
        Strategy::Merge
    );
    assert_eq!(
        strategy(Some(SqlDialect::Oracle), true, false),
        Strategy::UpdateThenInsert
    );
    assert_eq!(
        strategy(Some(SqlDialect::Generic), true, false),
        Strategy::UpdateThenInsert
    );
    assert_eq!(strategy(None, true, false), Strategy::UpdateThenInsert);
}

#[test]
fn strategy_writes_row_by_row_when_a_required_column_is_left_out() {
    for dialect in [SqlDialect::Postgres, SqlDialect::Sqlite, SqlDialect::Mysql] {
        assert_eq!(
            strategy(Some(dialect), true, true),
            Strategy::UpdateThenInsert,
            "{dialect:?}"
        );
    }
    // MERGE only checks the rows it inserts.
    assert_eq!(
        strategy(Some(SqlDialect::Mssql), true, true),
        Strategy::Merge
    );
}

#[test]
fn a_left_out_column_is_required_only_when_nothing_else_fills_it() {
    let required = || TableColumn {
        is_nullable: false,
        ..column("name", false)
    };
    let left_out = |name: TableColumn| {
        leaves_required_column_out(&["id".to_string()], &[column("id", true), name])
    };
    assert!(left_out(required()));
    assert!(!leaves_required_column_out(
        &["id".to_string(), "name".to_string()],
        &[column("id", true), required()]
    ));
    for filled in [
        TableColumn {
            is_nullable: true,
            ..required()
        },
        TableColumn {
            is_auto_increment: true,
            ..required()
        },
        TableColumn {
            is_generated: true,
            is_invisible: false,
            ..required()
        },
        TableColumn {
            default_value: Some("x".into()),
            ..required()
        },
        // MySQL reports `DEFAULT ''` only here.
        TableColumn {
            default_sql: Some("''".into()),
            ..required()
        },
    ] {
        assert!(!left_out(filled));
    }
}

#[test]
fn on_conflict_upserts_and_skips_on_a_composite_key() {
    let values = "INSERT INTO \"t\" (\"org\", \"code\", \"name\") VALUES (1, 'a', 'Alpha'), (1, 'b', 'Beta')";
    assert_eq!(
        statements(
            RowMode::Upsert,
            Strategy::OnConflict,
            Some(SqlDialect::Postgres)
        ),
        vec![format!(
            "{values} ON CONFLICT (\"org\", \"code\") DO UPDATE SET \"name\" = excluded.\"name\""
        )]
    );
    assert_eq!(
        statements(
            RowMode::Skip,
            Strategy::OnConflict,
            Some(SqlDialect::Sqlite)
        ),
        vec![format!(
            "{values} ON CONFLICT (\"org\", \"code\") DO NOTHING"
        )]
    );
}

#[test]
fn on_duplicate_key_upserts_and_skip_inserts_only_missing_rows() {
    let values = "INSERT INTO \"t\" (\"org\", \"code\", \"name\") VALUES (1, 'a', 'Alpha'), (1, 'b', 'Beta')";
    assert_eq!(
        statements(
            RowMode::Upsert,
            Strategy::OnDuplicateKey,
            Some(SqlDialect::Mysql)
        ),
        vec![format!(
            "{values} ON DUPLICATE KEY UPDATE \"name\" = VALUES(\"name\")"
        )]
    );
    assert_eq!(
        statements(
            RowMode::Skip,
            Strategy::OnDuplicateKey,
            Some(SqlDialect::Mysql)
        ),
        vec![
            "INSERT INTO \"t\" (\"org\", \"code\", \"name\") SELECT 1, 'a', 'Alpha' FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM \"t\" WHERE \"org\" = 1 AND \"code\" = 'a')".to_string(),
            "INSERT INTO \"t\" (\"org\", \"code\", \"name\") SELECT 1, 'b', 'Beta' FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM \"t\" WHERE \"org\" = 1 AND \"code\" = 'b')".to_string(),
        ],
        "Skip must not touch an existing row: ON DUPLICATE KEY UPDATE runs its UPDATE triggers"
    );
}

#[test]
fn merge_upserts_and_skips() {
    let head = "MERGE INTO \"t\" AS t USING (VALUES (1, 'a', 'Alpha'), (1, 'b', 'Beta')) AS s (\"org\", \"code\", \"name\") ON t.\"org\" = s.\"org\" AND t.\"code\" = s.\"code\"";
    let tail = " WHEN NOT MATCHED THEN INSERT (\"org\", \"code\", \"name\") VALUES (s.\"org\", s.\"code\", s.\"name\");";
    assert_eq!(
        statements(RowMode::Upsert, Strategy::Merge, Some(SqlDialect::Mssql)),
        vec![format!(
            "{head} WHEN MATCHED THEN UPDATE SET t.\"name\" = s.\"name\"{tail}"
        )]
    );
    assert_eq!(
        statements(RowMode::Skip, Strategy::Merge, Some(SqlDialect::Mssql)),
        vec![format!("{head}{tail}")]
    );
}

#[test]
fn update_mode_updates_each_row_by_its_key_on_every_strategy() {
    let want = vec![
        "UPDATE \"t\" SET \"name\" = 'Alpha' WHERE \"org\" = 1 AND \"code\" = 'a'".to_string(),
        "UPDATE \"t\" SET \"name\" = 'Beta' WHERE \"org\" = 1 AND \"code\" = 'b'".to_string(),
    ];
    for strategy in [
        Strategy::OnConflict,
        Strategy::OnDuplicateKey,
        Strategy::Merge,
        Strategy::UpdateThenInsert,
    ] {
        assert_eq!(statements(RowMode::Update, strategy, None), want);
    }
}

#[test]
fn the_fallback_updates_then_inserts_what_is_missing() {
    let insert = |code: &str, name: &str, from: &str| {
        format!(
            "INSERT INTO \"t\" (\"org\", \"code\", \"name\") SELECT 1, '{code}', '{name}'{from} WHERE NOT EXISTS (SELECT 1 FROM \"t\" WHERE \"org\" = 1 AND \"code\" = '{code}')"
        )
    };
    assert_eq!(
        statements(RowMode::Upsert, Strategy::UpdateThenInsert, None),
        vec![
            "UPDATE \"t\" SET \"name\" = 'Alpha' WHERE \"org\" = 1 AND \"code\" = 'a'".to_string(),
            insert("a", "Alpha", ""),
            "UPDATE \"t\" SET \"name\" = 'Beta' WHERE \"org\" = 1 AND \"code\" = 'b'".to_string(),
            insert("b", "Beta", ""),
        ]
    );
    assert_eq!(
        statements(
            RowMode::Skip,
            Strategy::UpdateThenInsert,
            Some(SqlDialect::Mysql)
        ),
        vec![
            insert("a", "Alpha", " FROM DUAL"),
            insert("b", "Beta", " FROM DUAL")
        ]
    );
}

#[test]
fn count_existing_matches_each_row_by_its_key() {
    let (columns, rows) = (columns(), rows());
    let batch = Batch {
        table: "\"t\"",
        columns: &columns,
        key: &[0, 1],
        rows: &rows,
    };
    assert_eq!(
        count_existing(&batch),
        "SELECT COUNT(*) FROM \"t\" WHERE (\"org\" = 1 AND \"code\" = 'a') OR (\"org\" = 1 AND \"code\" = 'b')"
    );
}

#[test]
fn counts_split_the_batch_by_mode() {
    assert_eq!(counts(RowMode::Insert, 5, 0), (5, 0, 0));
    assert_eq!(counts(RowMode::Update, 5, 2), (0, 2, 3));
    assert_eq!(counts(RowMode::Upsert, 5, 2), (3, 2, 0));
    assert_eq!(counts(RowMode::Skip, 5, 2), (3, 0, 2));
}

fn column(name: &str, is_pk: bool) -> TableColumn {
    serde_json::from_value(serde_json::json!({
        "name": name,
        "data_type": "text",
        "is_pk": is_pk,
        "is_nullable": !is_pk,
        "is_auto_increment": false,
    }))
    .unwrap()
}

fn index(name: &str, column: &str, seq: i32, unique: bool, expression: bool) -> Index {
    Index {
        name: name.to_string(),
        column_name: column.to_string(),
        is_unique: unique,
        is_primary: false,
        seq_in_index: seq,
        is_expression: expression,
        is_partial: false,
        is_deferrable: false,
        prefix_length: None,
    }
}

#[test]
fn unique_keys_are_the_primary_key_and_column_unique_indexes() {
    let columns = [
        column("id", true),
        column("org", false),
        column("code", false),
        column("name", false),
    ];
    let indexes = [
        index("pk", "id", 1, true, false),
        index("org_code", "code", 2, true, false),
        index("org_code", "org", 1, true, false),
        index("lower_code", "lower(code)", 1, true, true),
        index("by_org", "org", 1, false, false),
        Index {
            is_partial: true,
            ..index("active_name", "name", 1, true, false)
        },
        Index {
            is_deferrable: true,
            ..index("deferrable_name", "name", 1, true, false)
        },
        Index {
            prefix_length: Some(3),
            ..index("code_prefix", "code", 1, true, false)
        },
    ];
    assert_eq!(
        unique_keys(&columns, &indexes),
        vec![
            vec!["id".to_string()],
            vec!["org".to_string(), "code".to_string()]
        ]
    );
}

#[test]
fn unique_keys_excludes_prefix_primary_keys() {
    let columns = [column("code", true), column("name", false)];
    let indexes = [Index {
        is_primary: true,
        prefix_length: Some(3),
        ..index("PRIMARY", "code", 1, true, false)
    }];
    assert!(unique_keys(&columns, &indexes).is_empty());
}

#[test]
fn unique_keys_excludes_deferrable_primary_keys() {
    let columns = [column("id", true), column("name", false)];
    let indexes = [Index {
        is_primary: true,
        is_deferrable: true,
        ..index("pk_deferrable", "id", 1, true, false)
    }];
    assert!(unique_keys(&columns, &indexes).is_empty());
}

#[test]
fn check_accepts_a_mapped_unique_key_in_any_order() {
    let keys = vec![vec!["org".to_string(), "code".to_string()]];
    let columns = ["code", "org", "name"].map(String::from).to_vec();
    let rows = vec![
        vec![Some("a".into()), Some("1".into()), Some("Alpha".into())],
        vec![Some("a".into()), Some("2".into()), None],
    ];
    let key = ["ORG", "code"].map(String::from).to_vec();
    assert_eq!(
        check(RowMode::Upsert, &key, &columns, &keys, &[], &rows),
        Ok(vec![1, 0])
    );
}

#[test]
fn check_refuses_what_would_write_the_wrong_rows() {
    let keys = vec![vec!["id".to_string()]];
    let columns = ["id", "name"].map(String::from).to_vec();
    let id = vec!["id".to_string()];
    let row = |id: Option<&str>| vec![id.map(String::from), Some("x".to_string())];

    let not_a_key = check(
        RowMode::Upsert,
        &["name".to_string()],
        &columns,
        &keys,
        &[],
        &[],
    );
    assert!(not_a_key
        .unwrap_err()
        .contains("not a primary or unique key"));
    let unmapped = check(RowMode::Skip, &id, &["name".to_string()], &keys, &[], &[]);
    assert!(unmapped.unwrap_err().contains("not mapped"));
    let only_key = check(RowMode::Update, &id, &["id".to_string()], &keys, &[], &[]);
    assert!(only_key.unwrap_err().contains("besides the key"));
    assert!(check(RowMode::Skip, &id, &["id".to_string()], &keys, &[], &[]).is_ok());
    for empty in [None, Some("")] {
        let missing = check(
            RowMode::Upsert,
            &id,
            &columns,
            &keys,
            &[],
            &[row(Some("1")), row(empty)],
        );
        assert_eq!(
            missing.unwrap_err(),
            "Row 2 has no value for the key column 'id'"
        );
    }
    let repeated = check(
        RowMode::Upsert,
        &id,
        &columns,
        &keys,
        &[],
        &[row(Some("1")), row(Some("1"))],
    );
    assert_eq!(repeated.unwrap_err(), "Row 2 repeats the key of row 1");
}

#[test]
fn one_unique_index_counts_the_expression_and_partial_ones() {
    let columns = [column("id", true), column("email", false)];
    let primary = || Index {
        is_primary: true,
        ..index("PRIMARY", "id", 1, true, false)
    };
    let functional = || index("uq_lower_email", "lower(email)", 1, true, true);
    let partial = || Index {
        is_partial: true,
        ..index("uq_active_email", "email", 1, true, false)
    };
    let deferrable = || Index {
        is_deferrable: true,
        ..index("uq_deferrable_email", "email", 1, true, false)
    };
    let prefix = || Index {
        prefix_length: Some(3),
        ..index("uq_email_prefix", "email", 1, true, false)
    };
    let plain = || index("ix_email", "email", 1, false, false);

    assert!(has_one_unique_index(&columns, &[primary(), plain()]));
    assert!(!has_one_unique_index(&columns, &[primary(), functional()]));
    assert!(!has_one_unique_index(&columns, &[primary(), partial()]));
    assert!(!has_one_unique_index(&columns, &[primary(), deferrable()]));
    assert!(!has_one_unique_index(&columns, &[primary(), prefix()]));
    // A primary key known from the columns only still counts.
    assert!(!has_one_unique_index(&columns, &[functional()]));
    assert!(!has_one_unique_index(&columns, &[prefix()]));
    assert!(has_one_unique_index(&columns, &[plain()]));
}

#[test]
fn unique_keys_keep_keys_whose_columns_differ_only_in_case() {
    let columns = [column("id", true), column("ID", false)];
    let indexes = [index("uq_upper", "ID", 1, true, false)];
    assert_eq!(
        unique_keys(&columns, &indexes),
        vec![vec!["id".to_string()], vec!["ID".to_string()]]
    );
}

#[test]
fn check_matches_case_distinct_key_columns_by_exact_name() {
    let columns = ["id", "ID", "name"].map(String::from).to_vec();
    let keys = vec![vec!["ID".to_string()]];
    let key = vec!["ID".to_string()];
    assert_eq!(
        check(RowMode::Update, &key, &columns, &keys, &[], &[]),
        Ok(vec![1])
    );

    // Only the other column is mapped: it must not stand in for the key.
    let twin_only = ["id", "name"].map(String::from).to_vec();
    assert!(check(RowMode::Update, &key, &twin_only, &keys, &[], &[])
        .unwrap_err()
        .contains("not mapped"));

    // A name that fits two keys once case is ignored is ambiguous.
    let both = vec![vec!["id".to_string()], vec!["ID".to_string()]];
    assert!(check(
        RowMode::Update,
        &["Id".to_string()],
        &columns,
        &both,
        &[],
        &[]
    )
    .unwrap_err()
    .contains("not a primary or unique key"));
}

fn typed_column(name: &str, data_type: &str, is_pk: bool) -> TableColumn {
    TableColumn {
        data_type: data_type.to_string(),
        ..column(name, is_pk)
    }
}

#[test]
fn check_finds_integer_keys_that_differ_only_in_text() {
    let keys = vec![vec!["id".to_string()]];
    let columns = ["id", "name"].map(String::from).to_vec();
    let table = [typed_column("id", "integer", true), column("name", false)];
    let id = vec!["id".to_string()];
    let row = |id: &str| vec![Some(id.to_string()), Some("x".to_string())];

    for twin in ["01", "+1", "001"] {
        let repeated = check(
            RowMode::Upsert,
            &id,
            &columns,
            &keys,
            &table,
            &[row("1"), row(twin)],
        );
        assert_eq!(
            repeated.unwrap_err(),
            "Row 2 repeats the key of row 1",
            "1 and {twin} are one integer key"
        );
    }
    assert!(check(
        RowMode::Upsert,
        &id,
        &columns,
        &keys,
        &table,
        &[row("1"), row("10")]
    )
    .is_ok());

    // Text keys stay compared as text: '1' and '01' are two values.
    let text_table = [column("id", true), column("name", false)];
    assert!(check(
        RowMode::Upsert,
        &id,
        &columns,
        &keys,
        &text_table,
        &[row("1"), row("01")]
    )
    .is_ok());
}

#[test]
fn check_compares_each_column_of_a_composite_key_by_its_own_type() {
    let keys = vec![vec!["org".to_string(), "code".to_string()]];
    let columns = ["org", "code"].map(String::from).to_vec();
    let table = [typed_column("org", "bigint", false), column("code", false)];
    let key = keys[0].clone();
    let row = |org: &str, code: &str| vec![Some(org.to_string()), Some(code.to_string())];

    let repeated = check(
        RowMode::Skip,
        &key,
        &columns,
        &keys,
        &table,
        &[row("7", "a"), row("07", "a")],
    );
    assert_eq!(repeated.unwrap_err(), "Row 2 repeats the key of row 1");
    // The text column keeps its case and zeros.
    assert!(check(
        RowMode::Skip,
        &key,
        &columns,
        &keys,
        &table,
        &[row("7", "a"), row("7", "A")]
    )
    .is_ok());
    assert!(check(
        RowMode::Skip,
        &key,
        &columns,
        &keys,
        &table,
        &[row("7", "0a"), row("7", "a")]
    )
    .is_ok());
}

#[test]
fn integer_types_are_recognised_by_their_type_name() {
    for integer in [
        "integer",
        "INTEGER",
        "int",
        "int4",
        "int8",
        "bigint",
        "smallint",
        "tinyint(1)",
        "mediumint",
        "bigint unsigned",
        "int(11) unsigned",
        "serial",
        "bigserial",
        "UNSIGNED BIG INT",
    ] {
        assert!(is_integer_type(integer), "{integer}");
    }
    for other in [
        "text",
        "varchar(20)",
        "interval",
        "point",
        "numeric(10,0)",
        "decimal",
        "real",
        "double precision",
        "uuid",
        "character varying",
        "",
    ] {
        assert!(!is_integer_type(other), "{other}");
    }
}

#[test]
fn key_values_are_normalised_only_when_they_parse_as_integers() {
    assert_eq!(key_value("01", true), "1");
    assert_eq!(key_value("+1", true), "1");
    assert_eq!(key_value("-0", true), "0");
    assert_eq!(key_value("-007", true), "-7");
    // Not an integer literal: left for the database to judge.
    assert_eq!(key_value(" 1", true), " 1");
    assert_eq!(key_value("1.0", true), "1.0");
    assert_eq!(key_value("abc", true), "abc");
    assert_eq!(key_value("01", false), "01");
}
