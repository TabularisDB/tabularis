import {describe, expect, it, vi} from 'vitest';
import {applyTextEdits} from '@/utils/sqlActions/textEdits';
import type {RelationResolver} from '@/utils/sqlDiagnostics';
import {analyzeSqlSmells, type SqlSmell, type SqlSmellRule} from '@/utils/sqlSmells/analyze';
import {selectStarFix, semicolonFix, whereFix} from '@/utils/sqlSmells/quickFixes';

const COLUMNS: Record<string, string[]> = {
    users: ['id', 'email'],
    orders: ['id', 'total'],
    details: ['id'],
};

const resolver = (): RelationResolver =>
    vi.fn(async ({name}) =>
        COLUMNS[name]
            ? {status: 'found' as const, columns: COLUMNS[name]}
            : {status: 'missing' as const},
    );

function smellsOf(sql: string, rule: SqlSmellRule, dialect = 'postgres'): SqlSmell[] {
    return analyzeSqlSmells(sql, dialect).filter((smell) => smell.rule === rule);
}

async function fixStar(sql: string, index = 0, dialect = 'postgres') {
    const smell = smellsOf(sql, 'selectStar', dialect)[index];
    const edits = await selectStarFix(sql, smell, dialect, {
        contextKey: 'ctx',
        resolveRelation: resolver(),
    });
    return applyTextEdits(sql, edits);
}

describe('semicolonFix', () => {
    it.each(['postgres', 'mysql', 'mssql', 'sqlite'])('ends the marked statement (%s)', (d) => {
        const sql = 'SELECT 1;\nSELECT id FROM users -- all\n';
        const [smell] = smellsOf(sql, 'missingSemicolon', d);
        expect(applyTextEdits(sql, semicolonFix(smell))).toBe(
            'SELECT 1;\nSELECT id FROM users; -- all\n',
        );
    });

    it('fixes every statement of a GO batch script (mssql)', () => {
        const sql = 'SELECT 1\nGO\nSELECT 2';
        const edits = smellsOf(sql, 'missingSemicolon', 'mssql').flatMap(semicolonFix);
        expect(applyTextEdits(sql, edits)).toBe('SELECT 1;\nGO\nSELECT 2;');
    });
});

describe('selectStarFix', () => {
    it('leaves out columns that SELECT * does not return', async () => {
        const sql = 'SELECT * FROM users';
        const [smell] = smellsOf(sql, 'selectStar', 'mysql');
        const edits = await selectStarFix(sql, smell, 'mysql', {
            contextKey: 'ctx',
            resolveRelation: async () => ({
                status: 'found',
                columns: ['id', 'secret'],
                invisible: ['secret'],
            }),
        });
        expect(applyTextEdits(sql, edits)).toBe('SELECT id FROM users');
    });

    it('expands only the marked *', async () => {
        const sql = 'SELECT * FROM users;\nSELECT * FROM orders;';
        expect(await fixStar(sql, 1)).toBe('SELECT * FROM users;\nSELECT id, total FROM orders;');
    });

    it('expands a qualified * with its qualifier', async () => {
        const sql = 'SELECT u.*, o.total FROM users u JOIN orders o ON o.id = u.id';
        expect(await fixStar(sql)).toBe(
            'SELECT u.id, u.email, o.total FROM users u JOIN orders o ON o.id = u.id',
        );
    });

    it('uses the dialect quote rules (mysql)', async () => {
        expect(await fixStar('SELECT * FROM `users`', 0, 'mysql')).toBe(
            'SELECT id, email FROM `users`',
        );
    });

    it('expands * after TOP (mssql)', async () => {
        expect(await fixStar('SELECT TOP 5 * FROM users', 0, 'mssql')).toBe(
            'SELECT TOP 5 id, email FROM users',
        );
    });

    it('expands * only from its own statement of a T-SQL batch without ;', async () => {
        const sql =
            'DELETE FROM archive\nSELECT * FROM users u\n' +
            'SELECT o.id FROM orders o JOIN details d ON d.id = o.id';
        expect(await fixStar(sql, 0, 'mssql')).toBe(sql.replace('*', 'id, email'));
    });

    it('offers nothing for unknown tables; CTEs and derived tables are not marked', async () => {
        expect(await fixStar('SELECT * FROM missing')).toBe('SELECT * FROM missing');
        const cte = 'WITH x AS (SELECT id FROM users) SELECT * FROM x';
        expect(smellsOf(cte, 'selectStar')).toEqual([]);
        expect(smellsOf('SELECT * FROM (SELECT id FROM users) d', 'selectStar')).toEqual([]);
    });
});

describe('whereFix', () => {
    const fixWhere = (sql: string, dialect = 'postgres') => {
        const [smell] = smellsOf(sql, 'deleteUpdateWithoutWhere', dialect);
        const fix = whereFix(smell, sql);
        if (!fix) return null;
        const fixed = applyTextEdits(sql, fix.edits);
        return {fixed, selected: fixed.slice(fix.select.start, fix.select.end)};
    };

    it('inserts a WHERE placeholder before the semicolon and selects it', () => {
        expect(fixWhere('DELETE FROM t;')).toEqual({
            fixed: 'DELETE FROM t WHERE <condition>;',
            selected: '<condition>',
        });
        expect(fixWhere('UPDATE t SET a = 1')?.fixed).toBe('UPDATE t SET a = 1 WHERE <condition>');
    });

    it('inserts it before RETURNING, ORDER BY and LIMIT', () => {
        expect(fixWhere('DELETE FROM t RETURNING id;')?.fixed).toBe(
            'DELETE FROM t WHERE <condition> RETURNING id;',
        );
        expect(fixWhere('DELETE FROM t ORDER BY id LIMIT 10', 'mysql')).toEqual({
            fixed: 'DELETE FROM t WHERE <condition> ORDER BY id LIMIT 10',
            selected: '<condition>',
        });
    });

    it('keeps a space before a clause written right after the last token', () => {
        expect(fixWhere('UPDATE t SET x=(1)RETURNING x')).toEqual({
            fixed: 'UPDATE t SET x=(1) WHERE <condition> RETURNING x',
            selected: '<condition>',
        });
    });

    it('offers nothing without an insert position', () => {
        expect(
            whereFix({rule: 'deleteUpdateWithoutWhere', start: 0, end: 6}, 'DELETE FROM t'),
        ).toBeNull();
    });
});
