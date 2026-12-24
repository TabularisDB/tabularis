use super::*;

#[test]
fn classifies_anonymous_blocks_and_stored_units_separately() {
    assert!(statement_kind("<<label>>\n", "BEGIN NULL") == StatementKind::Anonymous);
    assert!(statement_kind("CREATE OR REPLACE\n", "PACKAGE BODY p AS") == StatementKind::PlSql);
    assert!(statement_kind("", "WITH FUNCTION f RETURN NUMBER") == StatementKind::SqlWithRoutine);
    assert!(statement_kind("", "WITH function AS (SELECT 1 FROM dual)") == StatementKind::Sql);
}

#[test]
fn line_comments_end_at_cr_even_in_a_single_input_buffer() {
    let mut lexer = Lexer::default();
    let mut offset = 0;
    let sql = "-- note;\rSELECT 1 FROM dual";
    assert_eq!(lexer.next_token(sql, &mut offset), Some((9, "SELECT")));
}
