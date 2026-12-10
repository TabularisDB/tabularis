import {describe, it, expect} from 'vitest';
import {
    MYSQL_FUNCTIONS,
    dialectFunctions,
    functionCompletions,
    functionInsertText,
    type SqlFunctionInfo,
} from '@/utils/sqlFunctions';
import type {DriverCapabilities} from '@/types/plugins';

const caps = (overrides: Partial<DriverCapabilities>): DriverCapabilities =>
    overrides as DriverCapabilities;

describe('sqlFunctions', () => {
    describe('MYSQL_FUNCTIONS', () => {
        it('has unique uppercase single-word names', () => {
            const names = MYSQL_FUNCTIONS.map((f) => f.name);
            expect(new Set(names).size).toBe(names.length);
            for (const name of names) {
                expect(name).toMatch(/^[A-Z][A-Z0-9_]*$/);
            }
        });

        it('documents every entry with a signature that starts with its name', () => {
            for (const f of MYSQL_FUNCTIONS) {
                expect(f.signature.startsWith(f.name)).toBe(true);
                expect(f.description.length).toBeGreaterThan(0);
            }
        });

        it('includes the commonly used MySQL-specific functions', () => {
            const names = new Set(MYSQL_FUNCTIONS.map((f) => f.name));
            for (const name of [
                'GROUP_CONCAT',
                'JSON_EXTRACT',
                'DATE_FORMAT',
                'IFNULL',
                'STR_TO_DATE',
            ]) {
                expect(names.has(name)).toBe(true);
            }
        });
    });

    describe('dialectFunctions', () => {
        it('returns the MySQL catalogue for the builtin mysql driver id', () => {
            expect(dialectFunctions('mysql')).toBe(MYSQL_FUNCTIONS);
        });

        it('returns the MySQL catalogue for a plugin that declares the mysql dialect', () => {
            // Plugin path: a custom driver id speaking MySQL is matched by sql_dialect.
            expect(dialectFunctions(caps({sql_dialect: 'mysql', identifier_quote: '`'}))).toBe(
                MYSQL_FUNCTIONS,
            );
        });

        it('returns nothing for other dialects and unknown drivers', () => {
            expect(dialectFunctions(caps({sql_dialect: 'postgres'}))).toEqual([]);
            expect(dialectFunctions(caps({sql_dialect: 'sqlite'}))).toEqual([]);
            expect(dialectFunctions(caps({}))).toEqual([]);
            expect(dialectFunctions('postgres')).toEqual([]);
            expect(dialectFunctions('mysql-plus')).toEqual([]);
            expect(dialectFunctions(null)).toEqual([]);
            expect(dialectFunctions(undefined)).toEqual([]);
        });
    });

    describe('functionCompletions', () => {
        const catalogue: readonly SqlFunctionInfo[] = [
            {name: 'IF', signature: 'IF(a, b, c)', description: 'd'},
            {name: 'GROUP_CONCAT', signature: 'GROUP_CONCAT(expr)', description: 'd'},
            {name: 'COUNT', signature: 'COUNT(expr)', description: 'd'},
        ];

        it('skips names that are already keywords', () => {
            const result = functionCompletions(catalogue, ['SELECT', 'COUNT', 'IF']);
            expect([...result.keys()]).toEqual(['GROUP_CONCAT']);
        });

        it('keeps every entry when no word collides', () => {
            expect(functionCompletions(catalogue, []).size).toBe(3);
        });

        it('returns an empty map for an empty catalogue', () => {
            expect(functionCompletions([], ['SELECT']).size).toBe(0);
        });
    });

    describe('functionInsertText', () => {
        it('inserts a call snippet with the cursor between the parentheses', () => {
            const info: SqlFunctionInfo = {
                name: 'GROUP_CONCAT',
                signature: 'GROUP_CONCAT(expr)',
                description: 'd',
            };
            expect(functionInsertText(info, 'GROUP_CONCAT')).toEqual({
                insertText: 'GROUP_CONCAT($0)',
                asSnippet: true,
            });
        });

        it('uses the re-cased display text', () => {
            const info: SqlFunctionInfo = {name: 'NOW', signature: 'NOW([fsp])', description: 'd'};
            expect(functionInsertText(info, 'now').insertText).toBe('now($0)');
        });

        it('inserts the bare name when the signature has no call parentheses', () => {
            const info: SqlFunctionInfo = {
                name: 'CURRENT_USER',
                signature: 'CURRENT_USER',
                description: 'd',
            };
            expect(functionInsertText(info, 'CURRENT_USER')).toEqual({
                insertText: 'CURRENT_USER',
                asSnippet: false,
            });
        });
    });
});
