use super::*;
use crate::drivers::driver_trait::DriverCapabilities;

#[test]
fn import_identifiers_use_the_connection_quote_and_escape_delimiters() {
    assert_eq!(quote_identifier("some\"table", "\""), "\"some\"\"table\"");
    assert_eq!(quote_identifier("some`table", "`"), "`some``table`");
    assert_eq!(table_ref("table", Some("schema"), "`"), "`schema`.`table`");
    assert_eq!(table_ref("table", None, "\""), "\"table\"");
    assert_eq!(table_ref("a]b", Some("dbo"), "["), "[dbo].[a]]b]");
}

#[test]
fn import_uses_the_identifier_quote_each_builtin_driver_declares() {
    // Built-in drivers have no per-connection metadata; MySQL still needs backticks (#904).
    let mysql = crate::drivers::mysql::MysqlDriver::new();
    assert_eq!(import_identifier_quote(&mysql), "`");
    assert_eq!(
        table_ref(
            "new_arrivals",
            Some("tabularis_demo"),
            import_identifier_quote(&mysql)
        ),
        "`tabularis_demo`.`new_arrivals`"
    );
    assert_eq!(
        import_identifier_quote(&crate::drivers::sqlite::SqliteDriver::new()),
        "\""
    );
}

fn column(name: &str, data_type: &str) -> ColumnDefinition {
    ColumnDefinition {
        name: name.into(),
        data_type: data_type.into(),
        is_nullable: false,
        is_pk: false,
        is_auto_increment: false,
        default_value: None,
        comment: None,
        on_update: None,
    }
}

/// The columns the clipboard parser infers for the #904 sample.
fn new_arrivals_import(add_columns: Vec<ColumnDefinition>) -> ClipboardImportRequest {
    ClipboardImportRequest {
        connection_id: "c1".into(),
        table_name: "new_arrivals".into(),
        schema: Some("tabularis_demo".into()),
        columns: vec![
            column("sku", "TEXT"),
            column("name", "TEXT"),
            column("price", "REAL"),
            column("in_stock", "BOOLEAN"),
            column("added_on", "DATE"),
        ],
        rows: Vec::new(),
        create_table: true,
        if_exists: IfExistsStrategy::Fail,
        add_columns,
        row_mode: RowMode::Insert,
        key_columns: Vec::new(),
    }
}

fn booleans(flags: &[bool]) -> LiteralColumns {
    LiteralColumns {
        boolean: flags.to_vec(),
        bit: Vec::new(),
    }
}

#[test]
fn mysql_import_sends_booleans_in_created_columns_as_literals() {
    // MySQL creates `in_stock` as TINYINT(1) and, in strict mode, rejects 'true' (#904).
    let boolean_columns = boolean_literal_columns(
        &new_arrivals_import(Vec::new()),
        "mysql",
        true,
        &HashSet::new(),
    );
    assert_eq!(boolean_columns, [false, false, false, true, false]);
    let row = [
        "KB-101",
        "Mechanical Keyboard",
        "89.90",
        "true",
        "2026-09-02",
    ]
    .map(|v| Some(v.to_string()));
    assert_eq!(
        row_to_values_clause(
            &row,
            &booleans(&boolean_columns),
            BooleanLiterals::Keywords,
            LiteralStyle::Standard
        ),
        "('KB-101', 'Mechanical Keyboard', '89.90', TRUE, '2026-09-02')"
    );
}

#[test]
fn boolean_literals_cover_the_values_the_parser_accepts() {
    let row = [
        Some("No"),
        Some("YES"),
        Some("False"),
        Some(""),
        None,
        Some("maybe"),
    ]
    .map(|v| v.map(String::from));
    assert_eq!(
        row_to_values_clause(
            &row,
            &booleans(&[true; 6]),
            BooleanLiterals::Keywords,
            LiteralStyle::Standard
        ),
        "(FALSE, TRUE, FALSE, NULL, NULL, 'maybe')"
    );
}

#[test]
fn import_keeps_quoted_values_for_columns_it_did_not_create() {
    // Appending into existing columns that aren't TINYINT: 'true' stays a string.
    let existing = boolean_literal_columns(
        &new_arrivals_import(Vec::new()),
        "mysql",
        false,
        &HashSet::new(),
    );
    assert_eq!(existing, [false; 5]);
    // A BOOLEAN column this import adds gets literals, like one in a new table.
    let added = boolean_literal_columns(
        &new_arrivals_import(vec![column("in_stock", "BOOLEAN")]),
        "mysql",
        false,
        &HashSet::new(),
    );
    assert_eq!(added, [false, false, false, true, false]);
    // Other drivers keep today's quoted values (PostgreSQL casts them to boolean).
    for driver in ["postgresql", "sqlite"] {
        assert_eq!(
            boolean_literal_columns(
                &new_arrivals_import(Vec::new()),
                driver,
                true,
                &HashSet::new()
            ),
            [false; 5]
        );
    }
}

fn table_column(name: &str, data_type: &str) -> TableColumn {
    TableColumn {
        name: name.into(),
        data_type: data_type.into(),
        is_pk: false,
        is_nullable: true,
        is_auto_increment: false,
        is_generated: false,
        is_invisible: false,
        default_value: None,
        character_maximum_length: None,
        numeric_precision: None,
        numeric_scale: None,
        comment: None,
        full_type: None,
        default_sql: None,
        on_update: None,
    }
}

#[test]
fn mysql_appends_send_booleans_into_existing_tinyint_columns_as_literals() {
    // Appending the #904 sample to an existing table whose `in_stock` is TINYINT(1).
    let existing = HashSet::from(["in_stock".to_string()]);
    assert_eq!(
        boolean_literal_columns(&new_arrivals_import(Vec::new()), "mysql", false, &existing),
        [false, false, false, true, false]
    );
    // Only MySQL needs this; other drivers keep quoted values.
    assert_eq!(
        boolean_literal_columns(
            &new_arrivals_import(Vec::new()),
            "postgresql",
            false,
            &existing
        ),
        [false; 5]
    );
}

#[test]
fn existing_tinyint_columns_are_found_by_type() {
    let columns = [
        table_column("in_stock", "tinyint"),
        table_column("name", "varchar"),
        table_column("quantity", "int"),
        table_column("archived", "TINYINT"),
    ];
    assert_eq!(
        tinyint_column_names(&columns),
        HashSet::from(["in_stock".to_string(), "archived".to_string()])
    );
}

#[test]
fn mysql_appends_send_numbers_into_existing_bit_columns_unquoted() {
    // MySQL stores '1' in a BIT(1) column as the byte 0x31: "Data too long".
    let existing_bit = HashSet::from(["in_stock".to_string()]);
    let columns = LiteralColumns {
        boolean: vec![false; 5],
        bit: bit_number_columns(&new_arrivals_import(Vec::new()), &existing_bit),
    };
    assert_eq!(columns.bit, [false, false, false, true, false]);
    let literal = |value: &str| {
        let row = vec![None, None, None, Some(value.to_string()), None];
        row_literals(
            &row,
            &columns,
            BooleanLiterals::Keywords,
            LiteralStyle::Standard,
        )[3]
        .clone()
    };
    assert_eq!(literal("1"), "1");
    assert_eq!(literal("0"), "0");
    assert_eq!(literal("12"), "12");
    assert_eq!(literal("true"), "TRUE");
    assert_eq!(literal("b'1'"), "'b''1'''");
    assert_eq!(literal("-1"), "'-1'");
    assert_eq!(literal("+1"), "'+1'");
    assert_eq!(literal("184467440737095516160"), "'184467440737095516160'");
}

#[test]
fn existing_bit_columns_are_found_by_type() {
    let columns = [
        table_column("in_stock", "bit"),
        table_column("Flags", "BIT"),
        table_column("quantity", "int"),
    ];
    assert_eq!(
        column_names_of_type(&columns, "bit"),
        HashSet::from(["in_stock".to_string(), "flags".to_string()])
    );
}

#[test]
fn existing_columns_match_import_headers_in_any_case() {
    // The parser lowercases headers; the table may spell them In_Stock.
    let req = new_arrivals_import(Vec::new());
    let bit = column_names_of_type(&[table_column("In_Stock", "bit")], "bit");
    assert_eq!(
        bit_number_columns(&req, &bit),
        [false, false, false, true, false]
    );
    let tinyint = tinyint_column_names(&[table_column("In_Stock", "TINYINT")]);
    assert_eq!(
        boolean_literal_columns(&req, "mysql", false, &tinyint),
        [false, false, false, true, false]
    );
}

#[test]
fn string_literals_follow_the_resolved_literal_style() {
    let value = "O'Brien \\ a\nb";
    let style_of = |caps: &DriverCapabilities| SqlSyntax::resolve(caps).string_escape;
    let sqlite = crate::drivers::sqlite::SqliteDriver::new();
    for caps in [
        DriverCapabilities::default(),
        sqlite.manifest().capabilities.clone(),
    ] {
        assert_eq!(
            escape_sql_string(value, style_of(&caps)),
            "'O''Brien \\ a\nb'"
        );
    }
    let googlesql = crate::drivers::sql_syntax_tests::googlesql_capabilities();
    assert_eq!(style_of(&googlesql), LiteralStyle::Backslash);
    assert_eq!(
        escape_sql_string(value, style_of(&googlesql)),
        "'O\\'Brien \\\\ a\\nb'"
    );
    let row = vec![Some("it's".to_string()), None];
    assert_eq!(
        row_to_values_clause(
            &row,
            &booleans(&[false, false]),
            BooleanLiterals::Keywords,
            LiteralStyle::Backslash
        ),
        "('it\\'s', NULL)"
    );
}

#[test]
fn mysql_text_with_a_backslash_or_nul_is_sent_as_hex() {
    let mysql = crate::drivers::mysql::MysqlDriver::new();
    let style = SqlSyntax::resolve(&mysql.manifest().capabilities).string_escape;
    for (value, literal) in [
        ("C:\\", "_utf8mb4 X'433a5c'"),
        ("a\0b", "_utf8mb4 X'610062'"),
        ("\\'é", "_utf8mb4 X'5c27c3a9'"),
        ("O'Brien\nb", "'O''Brien\nb'"),
        ("", "''"),
    ] {
        assert_eq!(escape_sql_string(value, style), literal, "{value:?}");
    }
}

#[test]
fn declared_boolean_literals_cover_columns_the_import_created() {
    let googlesql = crate::drivers::sql_syntax_tests::googlesql_capabilities();
    assert_eq!(
        SqlSyntax::resolve(&googlesql).boolean_literals,
        Some(BooleanLiterals::Keywords)
    );
    // A new table: its BOOLEAN column gets literals.
    let created = declared_boolean_columns(&new_arrivals_import(Vec::new()), true);
    assert_eq!(created, [false, false, false, true, false]);
    // An added BOOLEAN column too; existing columns keep quoted values.
    assert_eq!(
        declared_boolean_columns(
            &new_arrivals_import(vec![column("in_stock", "BOOLEAN")]),
            false
        ),
        [false, false, false, true, false]
    );
    assert_eq!(
        declared_boolean_columns(&new_arrivals_import(Vec::new()), false),
        [false; 5]
    );
    let row = ["KB-101", "Keyboard", "89.90", "yes", "2026-09-02"].map(|v| Some(v.to_string()));
    assert_eq!(
        row_to_values_clause(
            &row,
            &booleans(&created),
            BooleanLiterals::Keywords,
            LiteralStyle::Backslash
        ),
        "('KB-101', 'Keyboard', '89.90', TRUE, '2026-09-02')"
    );
    assert_eq!(
        row_to_values_clause(
            &row,
            &booleans(&created),
            BooleanLiterals::Numeric,
            LiteralStyle::Standard
        ),
        "('KB-101', 'Keyboard', '89.90', 1, '2026-09-02')"
    );
}

mod row_modes {
    use super::*;
    use crate::drivers::sqlite::SqliteDriver;
    use crate::models::{ConnectionParams, DatabaseSelection};

    /// A SQLite file with `items` keyed by (org, code), holding (1, a) and (1, c).
    async fn items() -> (ConnectionParams, tempfile::NamedTempFile) {
        let file = tempfile::NamedTempFile::new().unwrap();
        let params = ConnectionParams {
            driver: "sqlite".to_string(),
            database: DatabaseSelection::Single(file.path().to_str().unwrap().to_string()),
            ..Default::default()
        };
        crate::drivers::sqlite::execute_in_transaction(
            &params,
            &[
                "CREATE TABLE items (org INTEGER, code TEXT, name TEXT NOT NULL, PRIMARY KEY (org, code))".into(),
                "INSERT INTO items VALUES (1, 'a', 'Old A'), (1, 'c', 'Old C')".into(),
            ],
        )
        .await
        .unwrap();
        (params, file)
    }

    fn import(mode: RowMode, rows: Vec<[Option<&str>; 3]>) -> ClipboardImportRequest {
        ClipboardImportRequest {
            connection_id: "c1".into(),
            table_name: "items".into(),
            schema: None,
            columns: vec![
                column("org", "INTEGER"),
                column("code", "TEXT"),
                column("name", "TEXT"),
            ],
            rows: rows
                .into_iter()
                .map(|row| row.map(|cell| cell.map(String::from)).to_vec())
                .collect(),
            create_table: false,
            if_exists: IfExistsStrategy::Fail,
            add_columns: Vec::new(),
            row_mode: mode,
            key_columns: vec!["org".into(), "code".into()],
        }
    }

    async fn run(
        params: &ConnectionParams,
        req: &ClipboardImportRequest,
    ) -> Result<ClipboardImportResult, String> {
        insert_rows(
            &SqliteDriver::new(),
            params,
            req,
            None,
            "\"items\"",
            "\"",
            false,
        )
        .await
    }

    async fn table(params: &ConnectionParams) -> Vec<(String, String)> {
        let result = crate::drivers::sqlite::execute_query(
            params,
            "SELECT code, name FROM items ORDER BY code",
            None,
            1,
        )
        .await
        .unwrap();
        result
            .rows
            .iter()
            .map(|r| {
                (
                    r[0].as_str().unwrap().to_string(),
                    r[1].as_str().unwrap().to_string(),
                )
            })
            .collect()
    }

    fn pairs(rows: &[(&str, &str)]) -> Vec<(String, String)> {
        rows.iter()
            .map(|(a, b)| (a.to_string(), b.to_string()))
            .collect()
    }

    fn new_a_and_b(mode: RowMode) -> ClipboardImportRequest {
        import(
            mode,
            vec![
                [Some("1"), Some("a"), Some("New A")],
                [Some("1"), Some("b"), Some("New B")],
            ],
        )
    }

    fn counts(result: &ClipboardImportResult) -> (usize, usize, usize) {
        (
            result.rows_inserted,
            result.rows_updated,
            result.rows_skipped,
        )
    }

    #[tokio::test]
    async fn update_changes_only_the_rows_whose_composite_key_exists() {
        let (params, _file) = items().await;
        let result = run(&params, &new_a_and_b(RowMode::Update)).await.unwrap();
        assert_eq!(counts(&result), (0, 1, 1));
        assert_eq!(
            table(&params).await,
            pairs(&[("a", "New A"), ("c", "Old C")])
        );
    }

    #[tokio::test]
    async fn upsert_updates_existing_rows_and_inserts_the_rest() {
        let (params, _file) = items().await;
        let result = run(&params, &new_a_and_b(RowMode::Upsert)).await.unwrap();
        assert_eq!(counts(&result), (1, 1, 0));
        assert_eq!(
            table(&params).await,
            pairs(&[("a", "New A"), ("b", "New B"), ("c", "Old C")])
        );
    }

    #[tokio::test]
    async fn skip_inserts_only_the_rows_whose_key_is_new() {
        let (params, _file) = items().await;
        let result = run(&params, &new_a_and_b(RowMode::Skip)).await.unwrap();
        assert_eq!(counts(&result), (1, 0, 1));
        assert_eq!(
            table(&params).await,
            pairs(&[("a", "Old A"), ("b", "New B"), ("c", "Old C")])
        );
    }

    #[tokio::test]
    async fn a_failed_row_leaves_its_whole_batch_unwritten() {
        let (params, _file) = items().await;
        let req = import(
            RowMode::Update,
            vec![
                [Some("1"), Some("a"), Some("New A")],
                [Some("1"), Some("c"), None],
            ],
        );
        let error = run(&params, &req).await.unwrap_err();
        assert!(error.contains("NOT NULL"), "{error}");
        assert_eq!(
            table(&params).await,
            pairs(&[("a", "Old A"), ("c", "Old C")])
        );
    }

    #[tokio::test]
    async fn a_key_that_is_not_a_table_key_is_refused_before_writing() {
        let (params, _file) = items().await;
        let mut req = new_a_and_b(RowMode::Upsert);
        req.key_columns = vec!["code".into()];
        let error = run(&params, &req).await.unwrap_err();
        assert!(error.contains("not a primary or unique key"), "{error}");
        assert_eq!(
            table(&params).await,
            pairs(&[("a", "Old A"), ("c", "Old C")])
        );
    }

    /// `items` with a nullable `price`, and an import of (org, code, price)
    /// that leaves out `name`, which is NOT NULL without a default (#1916).
    async fn import_without_name(
        mode: RowMode,
        codes: [&str; 2],
    ) -> (
        Result<ClipboardImportResult, String>,
        Vec<(String, String)>,
        i64,
    ) {
        let (params, _file) = items().await;
        crate::drivers::sqlite::execute_in_transaction(
            &params,
            &["ALTER TABLE items ADD COLUMN price INTEGER".into()],
        )
        .await
        .unwrap();
        let rows = codes.map(|code| [Some("1"), Some(code), Some("5")]);
        let mut req = import(mode, rows.to_vec());
        req.columns[2] = column("price", "INTEGER");
        let result = run(&params, &req).await;
        let priced = crate::drivers::sqlite::execute_query(
            &params,
            "SELECT COUNT(*) FROM items WHERE price = 5",
            None,
            1,
        )
        .await
        .unwrap();
        let priced = priced.rows[0][0].as_i64().unwrap();
        (result, table(&params).await, priced)
    }

    #[tokio::test]
    async fn existing_rows_are_written_without_a_value_for_a_required_column() {
        let old = pairs(&[("a", "Old A"), ("c", "Old C")]);

        let (result, rows, priced) = import_without_name(RowMode::Skip, ["a", "c"]).await;
        assert_eq!(counts(&result.unwrap()), (0, 0, 2));
        assert_eq!((rows, priced), (old.clone(), 0));

        let (result, rows, priced) = import_without_name(RowMode::Upsert, ["a", "c"]).await;
        assert_eq!(counts(&result.unwrap()), (0, 2, 0));
        assert_eq!((rows, priced), (old, 2));
    }

    #[tokio::test]
    async fn a_new_row_without_a_required_column_fails_the_whole_batch() {
        for mode in [RowMode::Skip, RowMode::Upsert] {
            let (result, rows, priced) = import_without_name(mode, ["a", "b"]).await;
            let error = result.unwrap_err();
            assert!(error.contains("NOT NULL"), "{mode:?}: {error}");
            assert_eq!(rows, pairs(&[("a", "Old A"), ("c", "Old C")]), "{mode:?}");
            assert_eq!(priced, 0, "{mode:?}");
        }
    }

    /// The update-then-insert statements that drivers without a native upsert
    /// get, run on SQLite: the same rows come out as with ON CONFLICT.
    #[tokio::test]
    async fn a_row_whose_width_differs_from_the_columns_is_refused_before_writing() {
        for rows in [
            vec![vec![Some("1".to_string()), Some("a".to_string())]],
            vec![vec![
                Some("1".to_string()),
                Some("a".to_string()),
                Some("New A".to_string()),
                Some("extra".to_string()),
            ]],
        ] {
            let (params, _file) = items().await;
            let mut req = import(RowMode::Update, vec![]);
            let width = rows[0].len();
            req.rows = rows;
            let error = run(&params, &req).await.unwrap_err();
            assert_eq!(error, format!("Row 1 has {width} values for 3 columns"),);
            assert_eq!(
                table(&params).await,
                pairs(&[("a", "Old A"), ("c", "Old C")])
            );
        }
    }

    #[tokio::test]
    async fn the_fallback_statements_upsert_and_skip_like_on_conflict() {
        for (mode, want) in [
            (
                RowMode::Upsert,
                [("a", "New A"), ("b", "New B"), ("c", "Old C")],
            ),
            (
                RowMode::Skip,
                [("a", "Old A"), ("b", "New B"), ("c", "Old C")],
            ),
        ] {
            let (params, _file) = items().await;
            let columns = ["\"org\"", "\"code\"", "\"name\""]
                .map(String::from)
                .to_vec();
            let rows = vec![
                ["1", "'a'", "'New A'"].map(String::from).to_vec(),
                ["1", "'b'", "'New B'"].map(String::from).to_vec(),
            ];
            let batch = Batch {
                table: "\"items\"",
                columns: &columns,
                key: &[0, 1],
                rows: &rows,
            };
            let statements = import_row_modes::write_statements(
                mode,
                import_row_modes::Strategy::UpdateThenInsert,
                None,
                &batch,
            );
            crate::drivers::sqlite::execute_in_transaction(&params, &statements)
                .await
                .unwrap();
            assert_eq!(table(&params).await, pairs(&want), "{mode:?}");
        }
    }
}

mod new_tables {
    use super::*;
    use crate::drivers::driver_trait::DatabaseDriver;
    use crate::drivers::sqlite::SqliteDriver;
    use crate::models::{ConnectionParams, DatabaseSelection};

    /// An import that creates `prices (sku TEXT NOT NULL, price REAL NOT NULL)`.
    fn prices_import(rows: Vec<[Option<&str>; 2]>) -> ClipboardImportRequest {
        ClipboardImportRequest {
            connection_id: "c1".into(),
            table_name: "prices".into(),
            schema: None,
            columns: vec![column("sku", "TEXT"), column("price", "REAL")],
            rows: rows
                .into_iter()
                .map(|row| row.map(|cell| cell.map(String::from)).to_vec())
                .collect(),
            create_table: true,
            if_exists: IfExistsStrategy::Fail,
            add_columns: Vec::new(),
            row_mode: RowMode::Insert,
            key_columns: Vec::new(),
        }
    }

    /// An empty SQLite file with the table `req` creates, made by the driver's own SQL.
    async fn database_with_new_table(
        req: &ClipboardImportRequest,
    ) -> (ConnectionParams, tempfile::NamedTempFile) {
        let file = tempfile::NamedTempFile::new().unwrap();
        let params = ConnectionParams {
            driver: "sqlite".to_string(),
            database: DatabaseSelection::Single(file.path().to_str().unwrap().to_string()),
            ..Default::default()
        };
        let create = SqliteDriver::new()
            .get_create_table_sql(&req.table_name, req.columns.clone(), None)
            .await
            .unwrap();
        crate::drivers::sqlite::execute_in_transaction(&params, &create)
            .await
            .unwrap();
        (params, file)
    }

    async fn fill(
        params: &ConnectionParams,
        req: &ClipboardImportRequest,
    ) -> Result<ClipboardImportResult, String> {
        fill_new_table(&SqliteDriver::new(), params, req, None, "\"prices\"", "\"").await
    }

    async fn tables(params: &ConnectionParams) -> Vec<String> {
        let result = crate::drivers::sqlite::execute_query(
            params,
            "SELECT name FROM sqlite_master WHERE type = 'table'",
            None,
            1,
        )
        .await
        .unwrap();
        result
            .rows
            .iter()
            .map(|r| r[0].as_str().unwrap().to_string())
            .collect()
    }

    #[tokio::test]
    async fn a_failed_insert_drops_the_table_the_import_created() {
        let req = prices_import(vec![
            [Some("KB-101"), Some("89.90")],
            [Some("KB-102"), None],
        ]);
        let (params, _file) = database_with_new_table(&req).await;
        let error = fill(&params, &req).await.unwrap_err();
        assert!(error.contains("NOT NULL"), "{error}");
        assert!(tables(&params).await.is_empty());
    }

    struct NoSecrets;

    impl crate::runtime::secrets::RuntimeSecrets for NoSecrets {
        fn get(&self, _: &str) -> Result<Option<String>, String> {
            Ok(None)
        }
        fn set(&self, _: &str, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn delete(&self, _: &str) -> Result<(), String> {
            Ok(())
        }
    }

    /// Runs `req` through the import entry point, on `params` saved as connection `c1`.
    async fn import_on_saved_connection(
        params: &ConnectionParams,
        req: ClipboardImportRequest,
    ) -> Result<ClipboardImportResult, String> {
        crate::drivers::registry::register_driver(SqliteDriver::new()).await;
        let dir = tempfile::tempdir().unwrap();
        let runtime = crate::runtime::RuntimeContext::new(
            std::sync::Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
                dir.path().into(),
                dir.path().into(),
            )),
            std::sync::Arc::new(crate::runtime::events::NoopRuntimeEvents),
            std::sync::Arc::new(NoSecrets),
        );
        std::fs::write(
            runtime.paths.connections_file(),
            serde_json::to_vec(&serde_json::json!([
                {"id": "c1", "name": "Prices", "params": params}
            ]))
            .unwrap(),
        )
        .unwrap();
        import_with_runtime(&runtime, None, req).await
    }

    fn empty_database() -> (ConnectionParams, tempfile::NamedTempFile) {
        let file = tempfile::NamedTempFile::new().unwrap();
        let params = ConnectionParams {
            driver: "sqlite".to_string(),
            database: DatabaseSelection::Single(file.path().to_str().unwrap().to_string()),
            ..Default::default()
        };
        (params, file)
    }

    #[tokio::test]
    async fn an_import_that_creates_a_table_and_fails_leaves_no_table() {
        let (params, _file) = empty_database();
        let req = prices_import(vec![
            [Some("KB-101"), Some("89.90")],
            [Some("KB-102"), None],
        ]);
        let error = import_on_saved_connection(&params, req).await.unwrap_err();
        assert!(error.ends_with("; the new table was dropped"), "{error}");
        assert!(tables(&params).await.is_empty());
    }

    #[tokio::test]
    async fn an_import_into_an_existing_table_that_fails_keeps_the_table() {
        let mut req = prices_import(vec![[Some("KB-102"), None]]);
        let (params, _file) = database_with_new_table(&req).await;
        req.create_table = false;
        let error = import_on_saved_connection(&params, req).await.unwrap_err();
        assert!(error.contains("NOT NULL"), "{error}");
        assert!(!error.contains("dropped"), "{error}");
        assert_eq!(tables(&params).await, ["prices"]);
    }

    #[tokio::test]
    async fn a_successful_insert_keeps_the_new_table_and_its_rows() {
        let req = prices_import(vec![[Some("KB-101"), Some("89.90")]]);
        let (params, _file) = database_with_new_table(&req).await;
        let result = fill(&params, &req).await.unwrap();
        assert_eq!(result.rows_inserted, 1);
        assert!(result.table_created);
        assert_eq!(tables(&params).await, ["prices"]);
    }

    async fn prices(params: &ConnectionParams) -> Vec<String> {
        let query = "SELECT sku FROM prices ORDER BY sku";
        let result = crate::drivers::sqlite::execute_query(params, query, None, 1)
            .await
            .unwrap();
        result
            .rows
            .iter()
            .map(|r| r[0].as_str().unwrap().to_string())
            .collect()
    }

    /// A database whose `prices` holds KB-101, and an import of `rows` that replaces it.
    async fn replace(
        rows: Vec<[Option<&str>; 2]>,
    ) -> (
        Result<ClipboardImportResult, String>,
        ConnectionParams,
        tempfile::NamedTempFile,
    ) {
        let old = prices_import(vec![[Some("KB-101"), Some("89.90")]]);
        let (params, file) = database_with_new_table(&old).await;
        fill(&params, &old).await.unwrap();
        let mut req = prices_import(rows);
        req.if_exists = IfExistsStrategy::Replace;
        let result = import_on_saved_connection(&params, req).await;
        (result, params, file)
    }

    #[tokio::test]
    async fn a_failed_replace_keeps_the_existing_table_and_its_rows() {
        // The bad row is in the second batch, so a whole batch went in before it.
        let mut rows = vec![[Some("KB-200"), Some("1")]; 500];
        rows.push([Some("KB-102"), None]);
        let (result, params, _file) = replace(rows).await;
        let error = result.unwrap_err();
        assert!(error.contains("NOT NULL"), "{error}");
        assert!(error.ends_with("the existing table was kept"), "{error}");
        assert_eq!(tables(&params).await, ["prices"]);
        assert_eq!(prices(&params).await, ["KB-101"]);
    }

    #[tokio::test]
    async fn a_replace_leaves_only_the_imported_rows() {
        let (result, params, _file) = replace(vec![
            [Some("KB-201"), Some("1")],
            [Some("KB-202"), Some("2")],
        ])
        .await;
        let result = result.unwrap();
        assert_eq!((result.rows_inserted, result.table_created), (2, true));
        assert_eq!(tables(&params).await, ["prices"]);
        assert_eq!(prices(&params).await, ["KB-201", "KB-202"]);
    }
}
