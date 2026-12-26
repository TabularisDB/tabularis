use super::*;

#[test]
fn classifies_anonymous_blocks_and_stored_units_separately() {
    let rules = SqlScanRules::from_syntax(&SqlSyntax::preset(Some(SqlDialect::Oracle)), None);
    assert!(statement_kind(&rules, "<<label>>\n", "BEGIN NULL") == StatementKind::Anonymous);
    assert!(
        statement_kind(&rules, "CREATE OR REPLACE\n", "PACKAGE BODY p AS") == StatementKind::PlSql
    );
    assert!(
        statement_kind(&rules, "", "WITH FUNCTION f RETURN NUMBER")
            == StatementKind::SqlWithRoutine
    );
    assert!(
        statement_kind(&rules, "", "WITH function AS (SELECT 1 FROM dual)") == StatementKind::Sql
    );
}

#[test]
fn line_comments_end_at_cr_even_in_a_single_input_buffer() {
    let rules = SqlScanRules::from_syntax(&SqlSyntax::preset(Some(SqlDialect::Oracle)), None);
    let mut lexer = Lexer::default();
    let mut offset = 0;
    let sql = "-- note;\rSELECT 1 FROM dual";
    assert_eq!(
        lexer.next_token(&rules, sql, &mut offset),
        Some((9, "SELECT"))
    );
}
