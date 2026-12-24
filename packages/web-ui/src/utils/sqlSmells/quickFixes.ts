import {findWildcardEdits, findWildcardTables} from '@/utils/sqlActions/expandWildcards';
import {loadTableColumns} from '@/utils/sqlActions/tableColumns';
import type {SqlTextEdit, TextRange} from '@/utils/sqlActions/textEdits';
import type {SqlActionMetadata} from '@/utils/sqlEditorActions';
import type {DialectInput} from '@/utils/sqlSplitter';
import type {SqlSmell} from './analyze';

// One select list rarely reads more tables; the cap bounds metadata requests per fix.
const MAX_FIX_TABLES = 25;

/** The `;` that ends the statement a `missingSemicolon` smell marks. */
export function semicolonFix(smell: SqlSmell): SqlTextEdit[] {
    return [{start: smell.end, end: smell.end, text: ';'}];
}

// The `WHERE` quick-fix inserts this text; the user overwrites the placeholder.
const WHERE_PREFIX = ' WHERE ';
const WHERE_PLACEHOLDER = 'condition';

/** Text to select once a fix is applied, where it should then be. */
export interface FixSelection extends TextRange {
    text: string;
}

/**
 * Inserts ` WHERE condition` where a `deleteUpdateWithoutWhere` smell's clause
 * belongs. `select` is the placeholder after the edit, selected for typing.
 */
export function whereFix(smell: SqlSmell): {edits: SqlTextEdit[]; select: FixSelection} | null {
    if (smell.insertAt === undefined) return null;
    const start = smell.insertAt + WHERE_PREFIX.length;
    return {
        edits: [
            {start: smell.insertAt, end: smell.insertAt, text: WHERE_PREFIX + WHERE_PLACEHOLDER},
        ],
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
    const tables = findWildcardTables(sql, dialect, capabilities, smell);
    if (tables.length === 0) return [];
    const tableColumns = await loadTableColumns(
        metadata.resolveRelation,
        tables.slice(0, MAX_FIX_TABLES),
        {starColumns: true},
    );
    return findWildcardEdits(sql, {tableColumns, capabilities}, dialect, {range: smell});
}
