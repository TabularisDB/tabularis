import {describe, expect, it} from 'vitest';
import type {QueryResult} from '@/types/editor';
import type {RowCountCheck} from '@/types/notebook';
import {
    describeRowCountCheck,
    evaluateRowCountCheck,
    getRowCountCheckState,
    sanitizeRowCountCheck,
} from '@/utils/notebookRowCountCheck';

function rows(count: number, partial: 'truncated' | 'hasMore' | false = false): QueryResult {
    return {
        columns: ['id'],
        rows: Array.from({length: count}, (_, i) => [i]),
        affected_rows: 0,
        ...(partial === 'truncated' ? {truncated: true} : {}),
        ...(partial === 'hasMore'
            ? {pagination: {page: 1, page_size: count, total_rows: null, has_more: true}}
            : {}),
    };
}

const zero: RowCountCheck = {kind: 'zero'};
const atLeastOne: RowCountCheck = {kind: 'atLeastOne'};
const exactly = (count: number): RowCountCheck => ({kind: 'exactly', count});

describe('evaluateRowCountCheck', () => {
    it.each([
        [zero, 0, 'passed'],
        [zero, 2, 'failed'],
        [atLeastOne, 0, 'failed'],
        [atLeastOne, 3, 'passed'],
        [exactly(2), 2, 'passed'],
        [exactly(2), 1, 'failed'],
        [exactly(2), 3, 'failed'],
        [exactly(0), 0, 'passed'],
    ] as const)('judges a complete result: %j with %i rows is %s', (check, count, status) => {
        expect(evaluateRowCountCheck(check, rows(count), 'SELECT id FROM t')).toEqual({
            status,
            observed: count,
        });
    });

    it('is inconclusive when a referenced cell loaded only part of its rows', () => {
        for (const check of [zero, atLeastOne, exactly(0)]) {
            expect(evaluateRowCountCheck(check, rows(0), 'SELECT id FROM t', true)).toEqual({
                status: 'inconclusive',
                reason: 'partialInput',
            });
        }
        expect(
            getRowCountCheckState(zero, {
                sql: 'SELECT id FROM t',
                result: rows(0),
                partialInput: true,
            }),
        ).toEqual({status: 'inconclusive', reason: 'partialInput'});
    });

    describe.each(['truncated', 'hasMore'] as const)('a partial result (%s)', (partial) => {
        it('fails when the loaded rows already prove too many', () => {
            expect(evaluateRowCountCheck(zero, rows(100, partial), 'SELECT id FROM t')).toEqual({
                status: 'failed',
                observed: 100,
                partial: true,
            });
            expect(
                evaluateRowCountCheck(exactly(5), rows(100, partial), 'SELECT id FROM t').status,
            ).toBe('failed');
        });

        it('passes at least one row once one row is loaded', () => {
            expect(
                evaluateRowCountCheck(atLeastOne, rows(100, partial), 'SELECT id FROM t').status,
            ).toBe('passed');
        });

        it('is inconclusive when the missing rows could change the answer', () => {
            expect(
                evaluateRowCountCheck(exactly(100), rows(100, partial), 'SELECT id FROM t'),
            ).toEqual({
                status: 'inconclusive',
                reason: 'partial',
                observed: 100,
            });
            expect(
                evaluateRowCountCheck(exactly(150), rows(100, partial), 'SELECT id FROM t').status,
            ).toBe('inconclusive');
            // An empty page that says more exists does not prove zero rows.
            expect(evaluateRowCountCheck(zero, rows(0, partial), 'SELECT id FROM t').status).toBe(
                'inconclusive',
            );
            expect(
                evaluateRowCountCheck(atLeastOne, rows(0, partial), 'SELECT id FROM t').status,
            ).toBe('inconclusive');
        });
    });

    it('never reads a statement without a result set as zero rows', () => {
        const noRows: QueryResult = {columns: [], rows: [], affected_rows: 0};
        const changed: QueryResult = {...noRows, affected_rows: 4};
        const cases: Array<[QueryResult, string]> = [
            [changed, 'UPDATE t SET x = 1'],
            [noRows, 'UPDATE t SET x = 1 WHERE false'],
            [noRows, 'CREATE TABLE t (id int)'],
            // A CTE write starts like a query but reports changed rows.
            [changed, 'WITH old AS (SELECT 1) DELETE FROM t'],
            [noRows, 'WITH old AS (SELECT 1) DELETE FROM t WHERE false'],
            [noRows, 'SELECT * INTO backup FROM t WHERE false'],
            // SQLite: setting a pragma returns nothing.
            [noRows, 'PRAGMA user_version = 1'],
            [noRows, '-- bump\nPRAGMA main.user_version=2;'],
            // MySQL: a `#` comment before a write.
            [noRows, '# archive\nUPDATE t SET x = 1 WHERE false'],
            // PostgreSQL / MSSQL: a nested block comment before a write.
            [noRows, '/* outer /* inner */ still outer */ UPDATE t SET x = 1 WHERE false'],
            [noRows, "# don't\nWITH c AS (SELECT 1) /* a /* b ' c */ d ' e */ DELETE FROM t"],
            // Flat-comment statements whose string literal contains `*/ SELECT 1`
            // must not be misread as zero-row queries via nested comment parsing.
            [noRows, "/* /* */ PRAGMA user_version = '*/ SELECT 1'"],
            [noRows, "/* /* */ SET x = '*/ SELECT 1'"],
            [noRows, '/* /* */ SET @x = "*/ SELECT 1"'],
            [noRows, "/* /* */ SET x = q'[*/ SELECT 1]'"],
        ];
        for (const [result, sql] of cases) {
            for (const check of [zero, atLeastOne, exactly(0)]) {
                expect(evaluateRowCountCheck(check, result, sql)).toEqual({
                    status: 'inconclusive',
                    reason: 'noResultSet',
                });
            }
        }
        expect(
            evaluateRowCountCheck(
                zero,
                noRows,
                "/* /* */ PRAGMA user_version = '*/ SELECT 1'",
                false,
                'sqlite',
            ),
        ).toEqual({
            status: 'inconclusive',
            reason: 'noResultSet',
        });
        expect(
            evaluateRowCountCheck(
                zero,
                noRows,
                '/* outer /* inner */ still outer */ SELECT * FROM t WHERE false',
                false,
                'postgres',
            ),
        ).toEqual({
            status: 'passed',
            observed: 0,
        });
    });

    it('counts an empty read as zero rows after a MySQL comment or as a pragma query', () => {
        const empty: QueryResult = {columns: [], rows: [], affected_rows: 0};
        for (const sql of [
            '# orphans\nSELECT * FROM t WHERE false',
            '/* outer /* inner */ still outer */ SELECT * FROM t WHERE false',
            'PRAGMA foreign_key_check',
            "PRAGMA index_list('t')",
        ]) {
            expect(evaluateRowCountCheck(zero, empty, sql)).toEqual({
                status: 'passed',
                observed: 0,
            });
        }
    });

    it('counts an empty SELECT as zero rows although drivers send no column names for it', () => {
        // SQLite and MySQL name the columns from the first row.
        const empty: QueryResult = {columns: [], rows: [], affected_rows: 0};
        const sql = '-- orphans\nSELECT * FROM {{cell_1}} WHERE customer_id IS NULL';
        expect(evaluateRowCountCheck(zero, empty, sql)).toEqual({status: 'passed', observed: 0});
        expect(
            evaluateRowCountCheck(atLeastOne, empty, 'WITH x AS (SELECT 1) SELECT * FROM x'),
        ).toEqual({
            status: 'failed',
            observed: 0,
        });
    });
});

describe('getRowCountCheckState', () => {
    it('separates an SQL error from a failed check, even when the old result is kept', () => {
        expect(
            getRowCountCheckState(zero, {sql: 'SELECT 1', result: rows(2), error: 'syntax error'}),
        ).toEqual({
            status: 'error',
        });
        expect(getRowCountCheckState(zero, {sql: 'SELECT 1', result: rows(2)}).status).toBe(
            'failed',
        );
    });

    it('gives no verdict for a cell that has not run, is outdated or is disabled', () => {
        expect(getRowCountCheckState(zero, {sql: 'SELECT 1', result: null}).status).toBe('notRun');
        expect(
            getRowCountCheckState(zero, {sql: 'SELECT 1', result: rows(0), outdated: true}).status,
        ).toBe('outdated');
        expect(
            getRowCountCheckState(zero, {sql: 'SELECT 1', result: rows(0), isDisabled: true})
                .status,
        ).toBe('disabled');
    });
});

describe('sanitizeRowCountCheck', () => {
    it('keeps the three kinds of check', () => {
        expect(sanitizeRowCountCheck({kind: 'zero'})).toEqual(zero);
        expect(sanitizeRowCountCheck({kind: 'atLeastOne', count: 4})).toEqual(atLeastOne);
        expect(sanitizeRowCountCheck({kind: 'exactly', count: 0})).toEqual(exactly(0));
    });

    it.each([
        [undefined],
        [null],
        [{kind: 'exactly', count: -1}],
        [{kind: 'exactly', count: 2.5}],
        [{kind: 'exactly', count: Number.MAX_SAFE_INTEGER + 1}],
        [{kind: 'other'}],
    ])('reads %j as no check', (raw) => {
        expect(sanitizeRowCountCheck(raw)).toBeNull();
    });
});

describe('describeRowCountCheck', () => {
    const t = (key: string, options?: Record<string, unknown>) =>
        options ? `${key} ${JSON.stringify(options)}` : key;

    it('states the expectation and the rows seen', () => {
        expect(describeRowCountCheck(t, atLeastOne, {status: 'failed', observed: 0})).toBe(
            'editor.notebook.rowCountCheck.failed {"observed":0,"expected":"editor.notebook.rowCountCheck.expectedAtLeastOne"}',
        );
        expect(
            describeRowCountCheck(t, zero, {status: 'inconclusive', reason: 'partialInput'}),
        ).toBe('editor.notebook.rowCountCheck.partialInput');
        // A count from a partial result is a lower bound.
        expect(
            describeRowCountCheck(t, zero, {status: 'failed', observed: 500, partial: true}),
        ).toBe('editor.notebook.rowCountCheck.failed {"observed":"500+","expected":"0"}');
        expect(describeRowCountCheck(t, exactly(3), {status: 'outdated'})).toBe(
            'editor.notebook.rowCountCheck.outdated',
        );
    });
});
