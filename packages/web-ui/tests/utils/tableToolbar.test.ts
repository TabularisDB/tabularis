import {describe, it, expect, vi} from 'vitest';
import {
    haveToolbarValuesChanged,
    parseLimitInput,
    generateToolbarStateKey,
    isValidLimit,
    formatLimitInput,
    generateWherePlaceholder,
    generateOrderByPlaceholder,
    formatSortClause,
    getNextSortClause,
    getSortButtonAction,
    flattenFilterClause,
    flattenPastedFilter,
    insertIntoInput,
} from '@/utils/tableToolbar';
import type {DriverCapabilities} from '@/types/plugins';

describe('tableToolbar utils', () => {
    describe('haveToolbarValuesChanged', () => {
        it('should detect filter change', () => {
            const state = {filterInput: 'id > 5', sortInput: '', limitInput: ''};
            const props = {initialFilter: '', initialSort: '', initialLimit: undefined};

            const result = haveToolbarValuesChanged(state, props);

            expect(result.filterChanged).toBe(true);
            expect(result.sortChanged).toBe(false);
            expect(result.limitChanged).toBe(false);
            expect(result.hasChanges).toBe(true);
        });

        it('should detect sort change', () => {
            const state = {filterInput: '', sortInput: 'name ASC', limitInput: ''};
            const props = {initialFilter: '', initialSort: '', initialLimit: null};

            const result = haveToolbarValuesChanged(state, props);

            expect(result.filterChanged).toBe(false);
            expect(result.sortChanged).toBe(true);
            expect(result.hasChanges).toBe(true);
        });

        it('should detect limit change', () => {
            const state = {filterInput: '', sortInput: '', limitInput: '100'};
            const props = {initialFilter: '', initialSort: '', initialLimit: null};

            const result = haveToolbarValuesChanged(state, props);

            expect(result.limitChanged).toBe(true);
            expect(result.hasChanges).toBe(true);
        });

        it('should handle empty strings as equivalent to undefined', () => {
            const state = {filterInput: '', sortInput: '', limitInput: ''};
            const props = {
                initialFilter: undefined,
                initialSort: undefined,
                initialLimit: undefined,
            };

            const result = haveToolbarValuesChanged(state, props);

            expect(result.filterChanged).toBe(false);
            expect(result.sortChanged).toBe(false);
            expect(result.limitChanged).toBe(false); // Both undefined, so no change
        });

        it('should return hasChanges false when nothing changed', () => {
            const state = {filterInput: 'id = 1', sortInput: 'name', limitInput: '50'};
            const props = {initialFilter: 'id = 1', initialSort: 'name', initialLimit: 50};

            const result = haveToolbarValuesChanged(state, props);

            expect(result.hasChanges).toBe(false);
        });

        it('should detect multiple changes', () => {
            const state = {filterInput: 'active', sortInput: 'date', limitInput: '10'};
            const props = {initialFilter: '', initialSort: '', initialLimit: null};

            const result = haveToolbarValuesChanged(state, props);

            expect(result.filterChanged).toBe(true);
            expect(result.sortChanged).toBe(true);
            expect(result.limitChanged).toBe(true);
            expect(result.hasChanges).toBe(true);
        });

        it('should handle whitespace in filter input', () => {
            const state = {filterInput: '  ', sortInput: '', limitInput: ''};
            const props = {initialFilter: '', initialSort: '', initialLimit: null};

            const result = haveToolbarValuesChanged(state, props);

            expect(result.filterChanged).toBe(true);
        });
    });

    describe('parseLimitInput', () => {
        it('should parse valid number', () => {
            expect(parseLimitInput('100')).toBe(100);
            expect(parseLimitInput('0')).toBe(0);
            expect(parseLimitInput('999999')).toBe(999999);
        });

        it('should return undefined for empty string', () => {
            expect(parseLimitInput('')).toBeUndefined();
        });

        it('should return undefined for whitespace', () => {
            expect(parseLimitInput('   ')).toBeUndefined();
        });

        it('should return undefined for invalid number', () => {
            expect(parseLimitInput('abc')).toBeUndefined();
            expect(parseLimitInput('12.34')).toBe(12); // parseInt truncates
            expect(parseLimitInput('-5')).toBe(-5); // negative numbers are valid for parseInt
        });
    });

    describe('generateToolbarStateKey', () => {
        it('should generate key from values', () => {
            const props = {initialFilter: 'id=1', initialSort: 'name', initialLimit: 100};

            const key = generateToolbarStateKey(props);

            expect(key).toBe('id=1-name-100');
        });

        it('should handle undefined values', () => {
            const props = {
                initialFilter: undefined,
                initialSort: undefined,
                initialLimit: undefined,
            };

            const key = generateToolbarStateKey(props);

            expect(key).toBe('undefined-undefined-undefined');
        });

        it('should handle null values', () => {
            const props = {initialFilter: '', initialSort: '', initialLimit: null};

            const key = generateToolbarStateKey(props);

            expect(key).toBe('--null');
        });

        it('should generate different keys for different values', () => {
            const key1 = generateToolbarStateKey({
                initialFilter: 'a',
                initialSort: 'b',
                initialLimit: 1,
            });
            const key2 = generateToolbarStateKey({
                initialFilter: 'a',
                initialSort: 'b',
                initialLimit: 2,
            });

            expect(key1).not.toBe(key2);
        });
    });

    describe('isValidLimit', () => {
        it('should validate positive integers', () => {
            expect(isValidLimit('1')).toBe(true);
            expect(isValidLimit('100')).toBe(true);
            expect(isValidLimit('999999')).toBe(true);
        });

        it('should validate empty string', () => {
            expect(isValidLimit('')).toBe(true);
        });

        it('should validate whitespace-only string', () => {
            expect(isValidLimit('   ')).toBe(true);
        });

        it('should reject zero', () => {
            expect(isValidLimit('0')).toBe(false);
        });

        it('should reject negative numbers', () => {
            expect(isValidLimit('-1')).toBe(false);
            expect(isValidLimit('-100')).toBe(false);
        });

        it('should reject non-numeric strings', () => {
            expect(isValidLimit('abc')).toBe(false);
            expect(isValidLimit('12.34')).toBe(false);
            expect(isValidLimit('10px')).toBe(false);
        });
    });

    describe('formatLimitInput', () => {
        it('should remove non-numeric characters', () => {
            expect(formatLimitInput('abc')).toBe('');
            expect(formatLimitInput('100px')).toBe('100');
            expect(formatLimitInput('1,000')).toBe('1000');
        });

        it('should preserve numeric characters', () => {
            expect(formatLimitInput('123')).toBe('123');
            expect(formatLimitInput('0')).toBe('0');
        });

        it('should handle empty string', () => {
            expect(formatLimitInput('')).toBe('');
        });

        it('should handle mixed alphanumeric', () => {
            expect(formatLimitInput('a1b2c3')).toBe('123');
        });
    });

    describe('generateWherePlaceholder', () => {
        it('should generate placeholder with column name', () => {
            expect(generateWherePlaceholder('id')).toBe("id > 5 AND status = 'active'");
            expect(generateWherePlaceholder('user_id')).toBe("user_id > 5 AND status = 'active'");
        });
    });

    describe('generateOrderByPlaceholder', () => {
        it('should generate placeholder with column name', () => {
            expect(generateOrderByPlaceholder('id')).toBe('id DESC');
            expect(generateOrderByPlaceholder('created_at')).toBe('created_at DESC');
        });
    });

    describe('formatSortClause', () => {
        it('should quote column names for postgres', () => {
            expect(formatSortClause('Status DESC', 'postgres')).toBe('"Status" DESC');
        });

        it('should quote multiple comma-separated terms for postgres', () => {
            expect(formatSortClause('Status ASC, UserName DESC', 'postgres')).toBe(
                '"Status" ASC, "UserName" DESC',
            );
        });

        it('should leave already-quoted terms unchanged for postgres', () => {
            expect(formatSortClause('"Status" DESC', 'postgres')).toBe('"Status" DESC');
        });

        it('should leave clause unchanged for non-postgres drivers', () => {
            expect(formatSortClause('Status DESC', 'mysql')).toBe('Status DESC');
            expect(formatSortClause('Status DESC', null)).toBe('Status DESC');
        });

        it('should quote column names for a postgres-dialect plugin driver (issue #614) — previously had its own separate driver !== "postgres" check, bypassing shouldQuoteIdentifiers entirely', () => {
            const pluginCapabilities: DriverCapabilities = {
                schemas: true,
                views: true,
                routines: true,
                file_based: false,
                folder_based: false,
                identifier_quote: '"',
                alter_primary_key: true,
                sql_dialect: 'postgres',
            };
            expect(formatSortClause('Status DESC', pluginCapabilities)).toBe('"Status" DESC');
        });

        it('should return empty clause unchanged', () => {
            expect(formatSortClause('', 'postgres')).toBe('');
            expect(formatSortClause('   ', 'postgres')).toBe('   ');
        });
    });

    describe('getNextSortClause', () => {
        describe('with defaultSortDirection="asc" (default)', () => {
            it('cycles new column -> ASC', () => {
                expect(getNextSortClause('', 'created_at', 'asc')).toBe('created_at ASC');
                expect(getNextSortClause('other_col DESC', 'created_at', 'asc')).toBe(
                    'created_at ASC',
                );
            });

            it('cycles same column: ASC -> DESC', () => {
                expect(getNextSortClause('created_at ASC', 'created_at', 'asc')).toBe(
                    'created_at DESC',
                );
                expect(getNextSortClause('created_at', 'created_at', 'asc')).toBe(
                    'created_at DESC',
                );
            });

            it('cycles same column: DESC -> clear (empty)', () => {
                expect(getNextSortClause('created_at DESC', 'created_at', 'asc')).toBe('');
            });

            it('handles quoted column identifiers', () => {
                expect(getNextSortClause('`created_at` ASC', 'created_at', 'asc')).toBe(
                    'created_at DESC',
                );
                expect(getNextSortClause('"created_at" DESC', 'created_at', 'asc')).toBe('');
            });
        });

        describe('with defaultSortDirection="desc"', () => {
            it('cycles new column -> DESC', () => {
                expect(getNextSortClause('', 'created_at', 'desc')).toBe('created_at DESC');
                expect(getNextSortClause('other_col ASC', 'created_at', 'desc')).toBe(
                    'created_at DESC',
                );
            });

            it('cycles same column: DESC -> ASC', () => {
                expect(getNextSortClause('created_at DESC', 'created_at', 'desc')).toBe(
                    'created_at ASC',
                );
            });

            it('cycles same column: bare col (implicit ASC in SQL) -> clear (empty)', () => {
                expect(getNextSortClause('created_at', 'created_at', 'desc')).toBe('');
            });

            it('cycles same column: ASC -> clear (empty)', () => {
                expect(getNextSortClause('created_at ASC', 'created_at', 'desc')).toBe('');
            });
        });

        it('formats identifier according to driver capabilities', () => {
            expect(getNextSortClause('', 'Created At', 'desc', 'postgres')).toBe(
                '"Created At" DESC',
            );
            expect(getNextSortClause('', 'select', 'asc', 'postgres')).toBe('"select" ASC');
            expect(getNextSortClause('', 'created_at', 'asc', 'postgres')).toBe('created_at ASC');
            expect(getNextSortClause('', 'created_at', 'asc', 'mysql')).toBe('created_at ASC');
        });
    });

    describe('getSortButtonAction', () => {
        it('follows the ascending cycle by default', () => {
            expect(getSortButtonAction('none')).toBe('asc');
            expect(getSortButtonAction('asc')).toBe('desc');
            expect(getSortButtonAction('desc')).toBe('clear');
        });

        it('follows the descending cycle', () => {
            expect(getSortButtonAction('none', 'desc')).toBe('desc');
            expect(getSortButtonAction('desc', 'desc')).toBe('asc');
            expect(getSortButtonAction('asc', 'desc')).toBe('clear');
        });
    });

    describe('flattenPastedFilter', () => {
        it('drops a line comment that would hide the next lines', () => {
            expect(
                flattenPastedFilter("status = 'paid' -- settled only\nAND id > 5", 'mysql'),
            ).toBe("status = 'paid' AND id > 5");
            expect(
                flattenPastedFilter('id > 5 -- a\r\n  OR id < 2 -- b\n  OR id = 3', 'postgres'),
            ).toBe('id > 5   OR id < 2   OR id = 3');
        });

        it('drops a commented-out condition line', () => {
            expect(flattenPastedFilter('id > 5\n-- AND id < 9\nAND id < 20', 'sqlite')).toBe(
                'id > 5  AND id < 20',
            );
        });

        it('reads # as a comment on MySQL only', () => {
            expect(flattenPastedFilter('id > 5 # note\nAND id < 9', 'mysql')).toBe(
                'id > 5 AND id < 9',
            );
            expect(flattenPastedFilter('id > 5 # note\nAND id < 9', 'postgres')).toBeNull();
        });

        it('follows the dialect of driver capabilities', () => {
            const capabilities: DriverCapabilities = {
                schemas: false,
                views: true,
                routines: true,
                file_based: false,
                folder_based: false,
                identifier_quote: '`',
                alter_primary_key: true,
                sql_dialect: 'mysql',
            };
            expect(flattenPastedFilter('id > 5 # note\nAND id < 9', capabilities)).toBe(
                'id > 5 AND id < 9',
            );
        });

        it('leaves text the browser can paste as it is', () => {
            expect(flattenPastedFilter('id > 5\nAND id < 9', 'mysql')).toBeNull();
            expect(flattenPastedFilter('id > 5 -- note', 'mysql')).toBeNull();
            expect(flattenPastedFilter('id > 5 /* a\nb */ AND id < 9', 'mysql')).toBeNull();
        });

        it('turns each line break into one space and keeps the ends', () => {
            expect(flattenPastedFilter("\nOR name = 'ann' -- x\nOR id = 2", 'mysql')).toBe(
                " OR name = 'ann' OR id = 2",
            );
            expect(flattenPastedFilter('id > 5 -- x\r\n\r\n', 'mysql')).toBe('id > 5  ');
        });

        it('keeps the whitespace of a quoted value', () => {
            expect(flattenPastedFilter("name = 'a  \n  b' -- x\nAND id > 1", 'mysql')).toBe(
                "name = 'a     b' AND id > 1",
            );
        });

        it('keeps a long whitespace run between the lines', () => {
            const spaces = ' '.repeat(32_000);
            const text = `id > 5 -- x\n${spaces}\n${spaces}AND id < 9`;
            expect(flattenPastedFilter(text, 'mysql')).toBe(`id > 5 ${spaces} ${spaces}AND id < 9`);
        });

        it('leaves the paste as it is when it stays in the string or comment of the caret', () => {
            const clip = 'foo -- bar\nbaz';
            expect(flattenPastedFilter(clip, 'mysql', "name = '")).toBeNull();
            expect(flattenPastedFilter(clip, 'postgres', "name = 'it''s ")).toBeNull();
            expect(flattenPastedFilter(clip, 'mysql', 'id > 1 AND `col ')).toBeNull();
            expect(flattenPastedFilter(clip, 'postgres', 'id > 1 AND "col ')).toBeNull();
            expect(flattenPastedFilter(clip, 'mysql', 'id > 1 /* note ')).toBeNull();
        });

        it('leaves the paste as it is when it ends an opener split at the caret', () => {
            expect(flattenPastedFilter('$ x -- note\nAND id > 1', 'postgres', 'id = $')).toBeNull();
            expect(flattenPastedFilter('* x -- y\nAND id > 1', 'mysql', 'id > 1 /')).toBeNull();
            expect(flattenPastedFilter('* x -- y\nAND id > 1', 'postgres', 'id > 1 /')).toBeNull();
        });

        it('leaves a space for a line comment that ends the paste', () => {
            // The caret sits before `AND active = 1`, which the paste must not hide.
            expect(flattenPastedFilter('id > 5\nAND id < 9 -- note', 'mysql')).toBe(
                'id > 5 AND id < 9 ',
            );
            expect(flattenPastedFilter('id > 5\nAND id < 9--note', 'postgres')).toBe(
                'id > 5 AND id < 9 ',
            );
        });

        it('flattens the paste when the caret follows a closed string or comment', () => {
            const clip = ' -- bar\nAND id > 1';
            expect(flattenPastedFilter(clip, 'mysql', "name = 'a'")).toBe(' AND id > 1');
            expect(flattenPastedFilter(clip, 'mysql', 'id > 1 /* note */')).toBe(' AND id > 1');
        });

        it('drops a line comment after the paste closes the string or comment of the caret', () => {
            expect(
                flattenPastedFilter(
                    '* note */ AND active = 1 -- note\nAND deleted = 0',
                    'mysql',
                    'id > 1 /',
                ),
            ).toBe('* note */ AND active = 1 AND deleted = 0');
            expect(flattenPastedFilter("x' -- note\nAND id > 1", 'mysql', "name = '")).toBe(
                "x' AND id > 1",
            );
        });

        it('reads only -- and a space as a comment on an unknown dialect', () => {
            expect(flattenPastedFilter('id = 3--1 -- x\nAND id > 1', 'acme')).toBe(
                'id = 3--1 AND id > 1',
            );
            const noDialect: DriverCapabilities = {
                schemas: false,
                views: true,
                routines: true,
                file_based: false,
                folder_based: false,
                identifier_quote: '"',
                alter_primary_key: true,
            };
            expect(flattenPastedFilter('id = 3--1 -- x\nAND id > 1', noDialect)).toBe(
                'id = 3--1 AND id > 1',
            );
            expect(flattenPastedFilter('id = 3--1\nAND id > 1', 'acme')).toBeNull();
            expect(flattenPastedFilter('id = 3--1 -- x\nAND id > 1', 'postgres')).toBe(
                'id = 3 AND id > 1',
            );
        });

        it('keeps comment markers inside strings and MySQL --1', () => {
            expect(flattenPastedFilter("name = 'a -- b'\nAND id > 1", 'mysql')).toBeNull();
            expect(flattenPastedFilter('id = 3--1\nAND id > 1', 'mysql')).toBeNull();
        });
    });

    describe('flattenFilterClause', () => {
        it('drops a trailing # or -- comment on MySQL', () => {
            expect(flattenFilterClause('qty > 2 # big orders', 'mysql')).toBe('qty > 2');
            expect(flattenFilterClause('qty > 2 -- big orders', 'mysql')).toBe('qty > 2');
            expect(flattenFilterClause('qty > 2 #note', 'mysql')).toBe('qty > 2');
        });

        it('drops a trailing -- comment on SQLite and PostgreSQL', () => {
            expect(flattenFilterClause('qty > 2 -- big orders', 'sqlite')).toBe('qty > 2');
            expect(flattenFilterClause('qty > 2--note', 'postgres')).toBe('qty > 2');
        });

        it('drops a bare -- that ends the clause on MySQL', () => {
            expect(flattenFilterClause('qty > 2 --', 'mysql')).toBe('qty > 2');
            expect(flattenFilterClause('qty > 2 --\nAND id = 1 --', 'mysql')).toBe(
                'qty > 2 AND id = 1',
            );
            expect(flattenFilterClause('--', 'mysql')).toBe('');
        });

        it('reads # as code where it is not a comment', () => {
            expect(flattenFilterClause("tags ? 'a' # 'b'", 'postgres')).toBe("tags ? 'a' # 'b'");
        });

        it('keeps comment markers inside strings and quoted identifiers', () => {
            expect(flattenFilterClause("note = 'a -- b # c'", 'mysql')).toBe("note = 'a -- b # c'");
            expect(flattenFilterClause('"a--b" = 1 -- x', 'postgres')).toBe('"a--b" = 1');
            expect(flattenFilterClause('`a#b` = 1 # x', 'mysql')).toBe('`a#b` = 1');
        });

        it('drops every line comment of a multi-line clause and joins its lines', () => {
            expect(flattenFilterClause('id > 5 -- a\r\nAND id < 9 # b\nOR id = 1', 'mysql')).toBe(
                'id > 5 AND id < 9 OR id = 1',
            );
        });

        it('keeps a block comment and MySQL 3--1', () => {
            expect(flattenFilterClause('id > 5 /* note */', 'mysql')).toBe('id > 5 /* note */');
            expect(flattenFilterClause('id = 3--1', 'mysql')).toBe('id = 3--1');
        });

        it('is empty for a clause that is only a comment', () => {
            expect(flattenFilterClause('  -- nothing', 'sqlite')).toBe('');
        });

        it('keeps line breaks inside strings and quoted identifiers', () => {
            expect(flattenFilterClause("name = 'a\nb'", 'mysql')).toBe("name = 'a\nb'");
            expect(flattenFilterClause("name = 'a\r\nb' -- x\nAND id = 1", 'sqlite')).toBe(
                "name = 'a\r\nb' AND id = 1",
            );
            expect(flattenFilterClause('`a\nb` = 1 # x\nOR id = 2', 'mysql')).toBe(
                '`a\nb` = 1 OR id = 2',
            );
        });
    });

    describe('insertIntoInput', () => {
        const inputWith = (value: string, start: number, end = start) => {
            const input = document.createElement('input');
            input.value = value;
            input.setSelectionRange(start, end);
            return input;
        };

        it('inserts through the undoable insertText command', () => {
            vi.mocked(document.execCommand).mockReturnValueOnce(true);
            const input = inputWith('id > 5', 6);
            const select = vi.spyOn(input, 'setSelectionRange');
            insertIntoInput(input, ' OR id = 2');
            expect(document.execCommand).toHaveBeenCalledWith('insertText', false, ' OR id = 2');
            expect(input.value).toBe('id > 5');
            // The selection is set first so the paste gets its own undo step.
            expect(select).toHaveBeenCalledWith(6, 6);
            expect(select.mock.invocationCallOrder[0]).toBeLessThan(
                vi.mocked(document.execCommand).mock.invocationCallOrder.at(-1) ?? 0,
            );
        });

        it('replaces the selection and fires input when the command is not run', () => {
            vi.mocked(document.execCommand).mockReturnValueOnce(false);
            const input = inputWith('id > 5 AND x', 3, 4);
            const onInput = vi.fn();
            input.addEventListener('input', onInput);
            insertIntoInput(input, '>=');
            expect(input.value).toBe('id >= 5 AND x');
            expect(input.selectionStart).toBe(5);
            expect(input.selectionEnd).toBe(5);
            expect(onInput).toHaveBeenCalledTimes(1);
        });
    });
});
