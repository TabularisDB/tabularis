import {describe, expect, it} from 'vitest';
import {
    canShowPreviewAction,
    formatRowCount,
    previewableStatementKind,
    supportsDmlPreview,
} from '@/utils/dmlPreview';

describe('dmlPreview', () => {
    it('writes a count out in full, grouped for the language', () => {
        expect(formatRowCount(0, 'en')).toBe('0');
        expect(formatRowCount(1234567, 'en')).toBe('1,234,567');
        expect(formatRowCount(1234567, 'de')).toBe('1.234.567');
    });

    it('offers the action only for the PostgreSQL dialect', () => {
        expect(supportsDmlPreview({sql_dialect: 'postgres'})).toBe(true);
        expect(supportsDmlPreview({sql_dialect: 'mysql'})).toBe(false);
        expect(supportsDmlPreview({sql_dialect: 'sqlite'})).toBe(false);
        expect(supportsDmlPreview({})).toBe(false);
        expect(supportsDmlPreview(null)).toBe(false);
        expect(
            supportsDmlPreview({
                sql_dialect: 'mysql',
                sql_syntax: {extends: 'postgres'},
            }),
        ).toBe(false);
        expect(
            supportsDmlPreview({
                sql_dialect: 'postgres',
                sql_syntax: {extends: 'mysql'},
            }),
        ).toBe(true);
    });

    it('classifies a single UPDATE or DELETE and ignores leading comments', () => {
        expect(previewableStatementKind("UPDATE orders SET status = 'paid' WHERE id = 1")).toBe(
            'update',
        );
        expect(previewableStatementKind('DELETE FROM orders WHERE id = 1')).toBe('delete');
        expect(
            previewableStatementKind("-- repair\nUPDATE orders SET status = 'paid' WHERE id = 1"),
        ).toBe('update');
        expect(
            previewableStatementKind(
                "/* outer /* inner */ still outer */ UPDATE orders SET status = 'paid' WHERE id = 1",
            ),
        ).toBe('update');
        expect(
            previewableStatementKind(
                '/* outer /* inner */ still outer */ DELETE FROM orders WHERE id = 1',
            ),
        ).toBe('delete');
        expect(
            previewableStatementKind("/* outer /* inner */ UPDATE orders SET status = 'paid'"),
        ).toBe(null);
        expect(
            previewableStatementKind('WITH cte AS (SELECT 1) UPDATE orders SET status = 1'),
        ).toBe(null);
        expect(previewableStatementKind('SELECT * FROM orders')).toBe(null);
        expect(previewableStatementKind('INSERT INTO orders VALUES (1)')).toBe(null);
    });

    it('hides the action when the dialect or the statement is unsupported', () => {
        const sql = "UPDATE orders SET status = 'paid' WHERE id = 1";
        expect(canShowPreviewAction({sql_dialect: 'postgres'}, sql)).toBe(true);
        expect(canShowPreviewAction({sql_dialect: 'postgres'}, 'SELECT 1')).toBe(false);
        expect(canShowPreviewAction({sql_dialect: 'mysql'}, sql)).toBe(false);
    });
});
