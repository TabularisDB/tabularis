import {findWildcardEdits, findWildcardTables} from '@/utils/sqlActions/expandWildcards';
import {loadTableColumns} from '@/utils/sqlActions/tableColumns';
import type {SqlTextEdit, TextRange} from '@/utils/sqlActions/textEdits';
import type {SqlActionMetadata} from '@/utils/sqlEditorActions';
import type {DialectInput} from '@/utils/sqlSplitter';
import {readSmellStatements, type SqlSmell} from './analyze';

// One select list rarely reads more tables; the cap bounds metadata requests per fix.
const MAX_FIX_TABLES = 25;

/** The `;` that ends the statement a `missingSemicolon` smell marks. */
export function semicolonFix(smell: SqlSmell): SqlTextEdit[] {
    return [{start: smell.end, end: smell.end, text: ';'}];
}

// The `WHERE` quick-fix inserts this text. The placeholder is a syntax error until the user
// types over it, so running the unedited fix fails instead of passing the missing-WHERE check.
const WHERE_PREFIX = ' WHERE ';
const WHERE_PLACEHOLDER = '<condition>';

/** Text to select once a fix is applied, where it should then be. */
export interface FixSelection extends TextRange {
    text: string;
}

/**
 * Inserts ` WHERE <condition>` where a `deleteUpdateWithoutWhere` smell's clause
 * belongs, plus a space when a word follows (`(1)RETURNING`). `select` is the
 * placeholder after the edit, selected for typing.
 */
export function whereFix(
    smell: SqlSmell,
    sql: string,
): {edits: SqlTextEdit[]; select: FixSelection} | null {
    const at = smell.insertAt;
    if (at === undefined) return null;
    const start = at + WHERE_PREFIX.length;
    const suffix = /\w/.test(sql.charAt(at)) ? ' ' : '';
    return {
        edits: [{start: at, end: at, text: WHERE_PREFIX + WHERE_PLACEHOLDER + suffix}],
        select: {start, end: start + WHERE_PLACEHOLDER.length, text: WHERE_PLACEHOLDER},
    };
}

/**
 * Replaces the `*` a `selectStar` smell marks with its column list, using the
 * expand action's rules. Empty when the columns are not known or the item is
 * one that action leaves alone (CTEs, derived tables, unknown tables).
 */
export async function selectStarFix(
    sql: string,
    smell: SqlSmell,
    dialect: DialectInput,
    metadata: SqlActionMetadata,
): Promise<SqlTextEdit[]> {
    const capabilities = metadata.capabilities ?? null;
    // The statements the analyzer marked, so a `*` expands only from its own statement.
    const script = readSmellStatements(sql, dialect, capabilities);
    const tables = findWildcardTables(sql, dialect, capabilities, smell, script);
    if (tables.length === 0) return [];
    const tableColumns = await loadTableColumns(
        metadata.resolveRelation,
        tables.slice(0, MAX_FIX_TABLES),
        {starColumns: true},
    );
    return findWildcardEdits(sql, {tableColumns, capabilities}, dialect, {range: smell, script});
}
