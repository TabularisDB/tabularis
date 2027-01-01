import {describe, it, expect, vi} from 'vitest';
import type {DriverCapabilities} from '@/types/plugins';
import {
    formatCellValue,
    getColumnSortState,
    getColumnSortPriority,
    getColumnSortInfo,
    updateSortClause,
    calculateSelectionRange,
    toggleSetValue,
    EPOCH_MILLISECONDS_THRESHOLD,
    formatEpochDateTime,
    hasOnlyIntegerValues,
    isIntegerColumnType,
    toSafeInteger,
    isZebraStripedRow,
    getDataGridRowHeight,
    getDataGridCellDensityClass,
    USE_DEFAULT_SENTINEL,
    resolveInsertionCellDisplay,
    resolveExistingCellDisplay,
    getCellStateClass,
    rowToRecord,
    buildPkMap,
    serializePkKey,
    estimateIdentityValueLength,
    parsePasteMatrix,
    stripHeaderRow,
    computePasteTargets,
    getRangeCursor,
    buildCellRange,
    getNearestRevealDelta,
    getSnappedRevealDelta,
    extendCellRange,
    moveCellPosition,
    type ColumnDisplayInfo,
    type CellClassParams,
    createDataGridResultCommands,
    getColumnLayoutKey,
    resolveLockedColumnWidths,
    resizeLockedColumn,
    getResizedTableWidth,
    getFrozenFieldLayout,
    getFrozenCellBackdropClass,
    isUuidColumnType,
    canSelectEditorText,
    focusEditorInput,
    isOriginalCellValue,
    navigateCell,
    toLogicalArrowKey,
    summarizeSelection,
    countSelectionSummaryCandidateCells,
    MAX_SELECTION_SUMMARY_CELLS,
    MAX_SELECTION_SUMMARY_VALUE_LENGTH,
    MAX_SELECTION_SUMMARY_PARSE_CHARACTERS,
} from '@/utils/dataGrid';
import {rowsToCSV, rowsToCSVWithHeaders} from '@/utils/clipboard';

describe('createDataGridResultCommands', () => {
    const callbacks = () => ({
        copyCellRange: vi.fn(),
        copyCellValue: vi.fn(),
        copySelectedRows: vi.fn(),
        copySelectedColumns: vi.fn(),
        copyColumnValuesAsSqlIn: vi.fn(),
        copyAllLoadedRows: vi.fn(),
    });

    it('builds commands from the current range, row, and column selections', async () => {
        const actions = callbacks();
        const commands = createDataGridResultCommands({
            cellRange: {minRow: 1, maxRow: 2, minCol: 0, maxCol: 1},
            focusedCell: {rowIndex: 1, colIndex: 0},
            selectedRowIndices: new Set([1, 2]),
            selectedColIndices: new Set([1]),
            columns: ['id', 'name'],
            dataLength: 4,
            totalRows: 4,
            hasRowsBeyondLoadedPage: false,
            ...actions,
        });

        expect(commands.copySelectedCells?.count).toBe(4);
        expect(commands.copySelectedRows?.count).toBe(2);
        expect(commands.copySelectedColumns?.count).toBe(1);
        expect(commands.copyColumnValuesAsSqlIn).toEqual({
            columnName: 'name',
            execute: expect.any(Function),
        });
        expect(commands.copyAllRows?.count).toBe(4);

        await commands.copyColumnValuesAsSqlIn?.execute();
        expect(actions.copyColumnValuesAsSqlIn).toHaveBeenCalledWith(1);
    });

    it('counts only the visible columns of a cell range (#1299)', () => {
        const commands = createDataGridResultCommands({
            cellRange: {minRow: 0, maxRow: 1, minCol: 0, maxCol: 3},
            focusedCell: {rowIndex: 0, colIndex: 0},
            selectedRowIndices: new Set(),
            selectedColIndices: new Set(),
            columns: ['id', 'name', 'email', 'city'],
            dataLength: 2,
            totalRows: 2,
            hasRowsBeyondLoadedPage: false,
            hiddenColIndices: new Set([1, 2]),
            ...callbacks(),
        });

        expect(commands.copySelectedCells?.count).toBe(4);
    });

    it('uses the full-fetch action only when rows exist beyond the loaded page', async () => {
        const actions = callbacks();
        const copyAllRows = vi.fn();
        const commands = createDataGridResultCommands({
            cellRange: null,
            focusedCell: null,
            selectedRowIndices: new Set(),
            selectedColIndices: new Set(),
            columns: ['id'],
            dataLength: 2,
            totalRows: null,
            hasRowsBeyondLoadedPage: true,
            onCopyAllRows: copyAllRows,
            ...actions,
        });

        expect(commands.copyAllRows?.count).toBeUndefined();
        await commands.copyAllRows?.execute();
        expect(copyAllRows).toHaveBeenCalledOnce();
        expect(actions.copyAllLoadedRows).not.toHaveBeenCalled();
    });

    it('counts pending rows when copying only loaded rows', async () => {
        const actions = callbacks();
        const commands = createDataGridResultCommands({
            cellRange: null,
            focusedCell: null,
            selectedRowIndices: new Set(),
            selectedColIndices: new Set(),
            columns: ['id'],
            dataLength: 2,
            totalRows: 1,
            hasRowsBeyondLoadedPage: false,
            ...actions,
        });

        expect(commands.copyAllRows?.count).toBe(2);
        await commands.copyAllRows?.execute();
        expect(actions.copyAllLoadedRows).toHaveBeenCalledOnce();
    });
});

describe('dataGrid utils', () => {
    describe('isUuidColumnType', () => {
        it.each(['uuid', 'UUID', 'uniqueidentifier', 'UniqueIdentifier'])(
            'recognizes %s as a UUID column type',
            (dataType) => {
                expect(isUuidColumnType(dataType)).toBe(true);
            },
        );

        it.each(['varchar', 'uuid[]', 'binary(16)', ''])(
            'rejects %s as a UUID column type',
            (dataType) => {
                expect(isUuidColumnType(dataType)).toBe(false);
            },
        );
    });

    describe('formatCellValue', () => {
        it('should return nullLabel for null values', () => {
            expect(formatCellValue(null)).toBe('NULL');
            expect(formatCellValue(null, 'N/A')).toBe('N/A');
        });

        it('should return nullLabel for undefined values', () => {
            expect(formatCellValue(undefined)).toBe('NULL');
            expect(formatCellValue(undefined, 'Empty')).toBe('Empty');
        });

        it('should format boolean true as "true"', () => {
            expect(formatCellValue(true)).toBe('true');
        });

        it('should format boolean false as "false"', () => {
            expect(formatCellValue(false)).toBe('false');
        });

        it('should stringify objects as JSON', () => {
            expect(formatCellValue({name: 'John', age: 30})).toBe('{"name":"John","age":30}');
            expect(formatCellValue([1, 2, 3])).toBe('[1,2,3]');
        });

        it('should convert numbers to strings', () => {
            expect(formatCellValue(42)).toBe('42');
            expect(formatCellValue(3.14)).toBe('3.14');
            expect(formatCellValue(-100)).toBe('-100');
            expect(formatCellValue(0)).toBe('0');
        });

        it('should return strings as-is', () => {
            expect(formatCellValue('hello')).toBe('hello');
            expect(formatCellValue('')).toBe('');
            expect(formatCellValue('  spaced  ')).toBe('  spaced  ');
        });

        it('should handle special number values', () => {
            expect(formatCellValue(Infinity)).toBe('Infinity');
            expect(formatCellValue(-Infinity)).toBe('-Infinity');
            expect(formatCellValue(NaN)).toBe('NaN');
        });

        it('should handle nested objects', () => {
            const nested = {user: {name: 'John', address: {city: 'NYC'}}};
            expect(formatCellValue(nested)).toBe(
                '{"user":{"name":"John","address":{"city":"NYC"}}}',
            );
        });

        it('should JSON-encode scalar strings in jsonb columns', () => {
            expect(formatCellValue('🦊', 'NULL', 'jsonb')).toBe('"🦊"');
            expect(formatCellValue('hello', 'NULL', 'json')).toBe('"hello"');
        });

        it('shows JSON sent as text to keep its digits without escaped quotes', () => {
            const text = '{"id":9007199254740993,"name":"a"}';
            expect(formatCellValue(text, 'NULL', 'json')).toBe(text);
            // The driver sends these as text and as a value, by the same rule.
            expect(formatCellValue('{"id":1152921504606846976}', 'NULL', 'json')).toBe(
                '{"id":1152921504606846976}',
            );
            expect(formatCellValue({id: 9007199254740994}, 'NULL', 'json')).toBe(
                '{"id":9007199254740994}',
            );
        });

        it('should JSON-encode scalar numbers in jsonb columns', () => {
            expect(formatCellValue(42, 'NULL', 'jsonb')).toBe('42');
            expect(formatCellValue(3.14, 'NULL', 'json')).toBe('3.14');
        });

        it('should JSON-encode scalar booleans in jsonb columns', () => {
            expect(formatCellValue(true, 'NULL', 'jsonb')).toBe('true');
            expect(formatCellValue(false, 'NULL', 'json')).toBe('false');
        });

        it('should keep null label for null values in jsonb columns', () => {
            expect(formatCellValue(null, 'NULL', 'jsonb')).toBe('NULL');
        });

        it('should handle empty objects and arrays', () => {
            expect(formatCellValue({})).toBe('{}');
            expect(formatCellValue([])).toBe('[]');
        });

        describe('with columnType parameter', () => {
            it('should format geometric WKB hex values as WKT when columnType is POINT', () => {
                // MySQL format with SRID prefix (4 bytes) + standard WKB
                const wkbPoint = '0x000000000101000000000000000000F03F0000000000000040';
                const result = formatCellValue(wkbPoint, 'NULL', 'POINT');
                expect(result).toContain('POINT');
                expect(result).not.toContain('0x');
            });

            it('should format geometric WKT values as-is when columnType is GEOMETRY', () => {
                const wkt = 'POINT(1 2)';
                const result = formatCellValue(wkt, 'NULL', 'GEOMETRY');
                expect(result).toBe(wkt);
            });

            it('should format geometric NULL as NULL', () => {
                const result = formatCellValue(null, 'NULL', 'POINT');
                expect(result).toBe('NULL');
            });

            it('should not affect non-geometric types', () => {
                expect(formatCellValue('hello', 'NULL', 'VARCHAR')).toBe('hello');
                expect(formatCellValue(42, 'NULL', 'INT')).toBe('42');
                expect(formatCellValue(true, 'NULL', 'BOOLEAN')).toBe('true');
            });

            it('should display a BINARY(16) wire value as complete hex', () => {
                const bytes = Array.from({length: 16}, (_, index) => index);
                const wire = `BLOB:16:application/octet-stream:${btoa(String.fromCharCode(...bytes))}`;

                expect(formatCellValue(wire, 'NULL', 'BINARY', 16)).toBe(
                    '0x000102030405060708090a0b0c0d0e0f',
                );
            });

            it('should retain download metadata for generic binary values over 10 KiB', () => {
                const preview = btoa('binary preview');
                const wire = `BLOB:10241:application/octet-stream:${preview}`;

                expect(formatCellValue(wire, 'NULL', 'BLOB')).toBe(
                    'application/octet-stream (10.00 KB)',
                );
            });

            it('should handle case-insensitive geometric types', () => {
                const wkt = 'LINESTRING(0 0, 1 1)';
                expect(formatCellValue(wkt, 'NULL', 'linestring')).toBe(wkt);
                expect(formatCellValue(wkt, 'NULL', 'LINESTRING')).toBe(wkt);
                expect(formatCellValue(wkt, 'NULL', 'LineString')).toBe(wkt);
            });

            it('should handle all geometric types (POLYGON, MULTIPOINT, etc.)', () => {
                const polygon = 'POLYGON((0 0, 10 0, 10 10, 0 10, 0 0))';
                expect(formatCellValue(polygon, 'NULL', 'POLYGON')).toBe(polygon);

                const multipoint = 'MULTIPOINT((1 2), (3 4))';
                expect(formatCellValue(multipoint, 'NULL', 'MULTIPOINT')).toBe(multipoint);
            });

            it('should work without columnType parameter (backward compatibility)', () => {
                expect(formatCellValue('hello')).toBe('hello');
                expect(formatCellValue(null)).toBe('NULL');
                expect(formatCellValue(42)).toBe('42');
            });

            it('should handle undefined columnType gracefully', () => {
                expect(formatCellValue('test', 'NULL', undefined)).toBe('test');
                expect(formatCellValue(null, 'NULL', undefined)).toBe('NULL');
            });
        });
    });

    describe('getColumnSortState', () => {
        it('should return null for empty sort clause', () => {
            expect(getColumnSortState('name', '')).toBeNull();
            expect(getColumnSortState('name', undefined)).toBeNull();
        });

        it('should detect ASC sort', () => {
            expect(getColumnSortState('name', 'name ASC')).toBe('asc');
            expect(getColumnSortState('name', 'name asc')).toBe('asc');
        });

        it('should detect DESC sort', () => {
            expect(getColumnSortState('name', 'name DESC')).toBe('desc');
            expect(getColumnSortState('name', 'name desc')).toBe('desc');
        });

        it('should default to ASC when no direction specified', () => {
            expect(getColumnSortState('name', 'name')).toBe('asc');
        });

        it('should be case-insensitive for column names', () => {
            expect(getColumnSortState('NAME', 'name ASC')).toBe('asc');
            expect(getColumnSortState('Name', 'NAME desc')).toBe('desc');
        });

        it('treats result-column names as literals when sorting qualified SQL identifiers', () => {
            expect(getColumnSortState('users.name', 'users.name ASC')).toBeNull();
            expect(getColumnSortState('name', 'users.name DESC')).toBe('desc');
        });

        it('matches only the final component of qualified column names', () => {
            expect(getColumnSortState('id', 'users.id ASC')).toBe('asc');
            expect(getColumnSortState('users', 'users.id ASC')).toBeNull();
            expect(getColumnSortState('id', 'public.users.id DESC')).toBe('desc');
            expect(getColumnSortState('public', 'public.users.id DESC')).toBeNull();
            expect(getColumnSortState('users', 'public.users.id DESC')).toBeNull();
        });

        it('should handle multiple sort columns', () => {
            expect(getColumnSortState('name', 'name ASC, id DESC')).toBe('asc');
            expect(getColumnSortState('id', 'name ASC, id DESC')).toBe('desc');
            expect(getColumnSortState('age', 'name ASC, id DESC')).toBeNull();
        });

        it('should return null when column not in sort clause', () => {
            expect(getColumnSortState('email', 'name ASC')).toBeNull();
            expect(getColumnSortState('id', 'name, email')).toBeNull();
        });

        it('should handle column names with special regex characters', () => {
            expect(getColumnSortState('col.name', 'col.name ASC')).toBeNull();
            expect(getColumnSortState('col.name', '"col.name" ASC')).toBe('asc');
            expect(getColumnSortState('col[name]', '"col[name]" DESC')).toBe('desc');
        });

        it('should handle sort clause with whitespace variations', () => {
            expect(getColumnSortState('name', 'name   ASC')).toBe('asc');
            expect(getColumnSortState('name', 'name  desc')).toBe('desc');
        });

        it('should detect sort for quoted postgres column names', () => {
            expect(getColumnSortState('Status', '"Status" DESC')).toBe('desc');
            expect(getColumnSortState('Status', '"Status" ASC')).toBe('asc');
            expect(getColumnSortState('UserName', '"Status" ASC, "UserName" DESC')).toBe('desc');
        });

        it('should parse quoted identifiers containing spaces and commas', () => {
            expect(getColumnSortState('first, last', '"first, last" DESC, id ASC')).toBe('desc');
            expect(getColumnSortState('Full Name', '`Full Name` ASC', ['Full Name'], 'mysql')).toBe(
                'asc',
            );
        });

        it.each([
            ['PostgreSQL', 'postgres', '"last, first"'],
            ['MySQL', 'mysql', '`last, first`'],
            ['SQL Server', 'mssql', '[last, first]'],
        ])('keeps comma-containing %s identifiers as one sort term', (_, dialect, identifier) => {
            const clause = `${identifier} ASC, id DESC`;
            const columns = ['last, first', 'id', 'age'];
            const info = getColumnSortInfo(columns, clause, dialect);

            expect(info.termCount).toBe(2);
            expect(info.byColumn).toEqual(
                new Map([
                    ['last, first', {direction: 'asc', priority: 1}],
                    ['id', {direction: 'desc', priority: 2}],
                ]),
            );
            expect(updateSortClause(clause, 'last, first', true, 'asc', dialect, columns)).toBe(
                `${identifier} DESC, id DESC`,
            );
            expect(updateSortClause(clause, 'id', true, 'desc', dialect, columns)).toBe(
                `${identifier} ASC, id ASC`,
            );
            expect(updateSortClause(clause, 'age', true, 'asc', dialect, columns)).toBe(
                `${clause}, age ASC`,
            );
        });

        it('should parse escaped quote characters in quoted identifiers', () => {
            expect(getColumnSortState('say "hi"', '"say ""hi""" DESC')).toBe('desc');
            expect(getColumnSortState('say `hi`', '`say ``hi``` ASC', ['say `hi`'], 'mysql')).toBe(
                'asc',
            );
        });

        it('should parse SQL Server bracket identifiers with escaped closing brackets', () => {
            expect(getColumnSortState('col]name', '[col]]name] DESC', ['col]name'], 'mssql')).toBe(
                'desc',
            );
            expect(
                getColumnSortState('col, name', '[col, name] DESC, id ASC', ['col, name'], 'mssql'),
            ).toBe('desc');
        });

        it('matches quoted qualified identifiers against their final component', () => {
            expect(getColumnSortState('users.name', '"users"."name" DESC')).toBeNull();
            expect(getColumnSortState('name', '"users"."name" DESC')).toBe('desc');
        });

        it('matches qualified identifiers with PostgreSQL, MySQL, and SQL Server quoting', () => {
            expect(getColumnSortState('id', '"public"."users"."id" ASC')).toBe('asc');
            expect(getColumnSortState('users', '"public"."users"."id" ASC')).toBeNull();
            expect(getColumnSortState('id', '`public`.`users`.`id` DESC', ['id'], 'mysql')).toBe(
                'desc',
            );
            expect(
                getColumnSortState('public', '`public`.`users`.`id` DESC', ['public'], 'mysql'),
            ).toBeNull();
            expect(getColumnSortState('id', '[public].[users].[id] ASC', ['id'], 'mssql')).toBe(
                'asc',
            );
            expect(
                getColumnSortState('users', '[public].[users].[id] ASC', ['users'], 'mssql'),
            ).toBeNull();
        });

        it('preserves escaped quotes and dots inside qualified identifiers', () => {
            expect(
                getColumnSortState('id"quoted', '"schema.with.dot"."users"."id""quoted" DESC'),
            ).toBe('desc');
            expect(
                getColumnSortState(
                    'id`quoted',
                    '`schema.with.dot`.`users`.`id``quoted` ASC',
                    ['id`quoted'],
                    'mysql',
                ),
            ).toBe('asc');
            expect(
                getColumnSortState(
                    'id]quoted',
                    '[schema.with.dot].[users].[id]]quoted] DESC',
                    ['id]quoted'],
                    'mssql',
                ),
            ).toBe('desc');
            expect(
                getColumnSortState('users', '"schema.with.dot"."users"."id""quoted" DESC'),
            ).toBeNull();
        });

        it('prefers exact header matches and rejects ambiguous case-insensitive fallback', () => {
            const columns = ['Name', 'name'];
            const exact = getColumnSortInfo(columns, '"Name" ASC');

            expect(exact.byColumn).toEqual(new Map([['Name', {direction: 'asc', priority: 1}]]));
            expect(getColumnSortState('Name', '"Name" ASC', columns)).toBe('asc');
            expect(getColumnSortState('name', '"Name" ASC', columns)).toBeNull();
            expect(getColumnSortPriority('Name', '"Name" ASC', columns)).toBe(1);
            expect(getColumnSortPriority('name', '"Name" ASC', columns)).toBeNull();
            expect(getColumnSortInfo(columns, 'NAME ASC').byColumn.size).toBe(0);
        });

        it('treats dotted headers literally while matching qualified SQL by its final part', () => {
            const columns = ['a.b', 'b', 'users.id', 'id'];

            expect(getColumnSortInfo(['a.b', 'b'], 'b ASC').byColumn).toEqual(
                new Map([['b', {direction: 'asc', priority: 1}]]),
            );
            expect(getColumnSortInfo(columns, 'users.id ASC').byColumn).toEqual(
                new Map([['id', {direction: 'asc', priority: 1}]]),
            );
            expect(getColumnSortInfo(columns, '"users.id" ASC').byColumn).toEqual(
                new Map([['users.id', {direction: 'asc', priority: 1}]]),
            );
            expect(getColumnSortInfo(columns, '"users"."id" ASC').byColumn).toEqual(
                new Map([['id', {direction: 'asc', priority: 1}]]),
            );
            expect(getColumnSortPriority('users.id', 'users.id ASC', columns)).toBeNull();
            expect(getColumnSortPriority('users.id', '"users.id" ASC', columns)).toBe(1);
            expect(getColumnSortPriority('id', '"users"."id" ASC', columns)).toBe(1);
        });

        it('does not recognize columns inside unsupported SQL expressions', () => {
            expect(getColumnSortState('name', "COALESCE(name, '') ASC")).toBeNull();
            expect(getColumnSortState('id', "CASE WHEN status = 'a,b' THEN id END ASC")).toBeNull();
        });

        it('recognizes simple columns with COLLATE and NULLS ordering modifiers', () => {
            expect(getColumnSortState('created_at', 'created_at DESC NULLS LAST')).toBe('desc');
            expect(getColumnSortState('name', 'name COLLATE NOCASE ASC')).toBe('asc');
        });

        it('recognizes combined modifiers and omitted direction', () => {
            expect(getColumnSortState('name', 'name COLLATE NOCASE ASC NULLS FIRST')).toBe('asc');
            expect(getColumnSortState('name', 'name COLLATE NOCASE NULLS LAST')).toBe('asc');
        });
    });

    describe('getColumnSortPriority', () => {
        it('returns a 1-based position or null when the column is not sorted', () => {
            const clause = 'name ASC, id DESC, "Full Name" ASC';

            expect(getColumnSortPriority('name', clause)).toBe(1);
            expect(getColumnSortPriority('ID', clause)).toBe(2);
            expect(getColumnSortPriority('Full Name', clause)).toBe(3);
            expect(getColumnSortPriority('age', clause)).toBeNull();
            expect(getColumnSortPriority('name', '')).toBeNull();
        });

        it('supports qualified columns and quoted commas', () => {
            expect(getColumnSortPriority('name', 'users.name ASC, "last, first" DESC')).toBe(1);
            expect(getColumnSortPriority('last, first', 'users.name ASC, "last, first" DESC')).toBe(
                2,
            );
        });

        it('assigns priority only to the final component of qualified columns', () => {
            const clause = 'users.id ASC, public.users.name DESC';

            expect(getColumnSortPriority('id', clause)).toBe(1);
            expect(getColumnSortPriority('users', clause)).toBeNull();
            expect(getColumnSortPriority('public', clause)).toBeNull();
            expect(getColumnSortPriority('name', clause)).toBe(2);
        });

        it('counts opaque SQL terms in the actual ORDER BY positions', () => {
            expect(getColumnSortPriority('id', "COALESCE(name, '') ASC, id DESC")).toBe(2);
            expect(
                getColumnSortPriority('id', "CASE WHEN status = 'a,b' THEN id END ASC, id DESC"),
            ).toBe(2);
        });

        it('uses the first duplicate term deterministically', () => {
            const clause = 'id DESC, id ASC, name ASC';

            expect(getColumnSortState('id', clause)).toBe('desc');
            expect(getColumnSortPriority('id', clause)).toBe(1);
        });

        it('returns actual positions for both COLLATE and NULLS-modified terms', () => {
            const clause = 'created_at DESC NULLS LAST, name COLLATE NOCASE ASC';

            expect(getColumnSortPriority('created_at', clause)).toBe(1);
            expect(getColumnSortPriority('name', clause)).toBe(2);
        });
    });

    describe('getColumnSortInfo', () => {
        it('parses once into state and priority for the requested columns', () => {
            expect(
                getColumnSortInfo(
                    ['name', 'id', 'missing'],
                    'COALESCE(first_name, last_name) ASC, id DESC, name ASC',
                ),
            ).toEqual({
                byColumn: new Map([
                    ['name', {direction: 'asc', priority: 3}],
                    ['id', {direction: 'desc', priority: 2}],
                ]),
                termCount: 3,
            });
        });

        it('reports state and priority for qualified columns without matching qualifiers', () => {
            expect(
                getColumnSortInfo(
                    ['id', 'users', 'name', 'public'],
                    'users.id ASC, public.users.name DESC',
                ),
            ).toEqual({
                byColumn: new Map([
                    ['id', {direction: 'asc', priority: 1}],
                    ['name', {direction: 'desc', priority: 2}],
                ]),
                termCount: 2,
            });
        });

        it('resolves case-insensitive fallback only when a header match is unambiguous', () => {
            expect(getColumnSortInfo(['name', 'age'], 'NAME DESC').byColumn).toEqual(
                new Map([['name', {direction: 'desc', priority: 1}]]),
            );
            expect(getColumnSortInfo(['Name', 'name'], 'NAME DESC').byColumn.size).toBe(0);
        });

        it('prepares the column lookup once for many headers and sort terms', () => {
            const columns = Array.from({length: 1_000}, (_, index) => `Column${index}`);
            const clause = Array.from({length: 5}, (_, index) => `column${index} DESC`).join(', ');
            const lowerCaseSpy = vi.spyOn(String.prototype, 'toLowerCase');
            let lowerCaseCalls = 0;
            let info: ReturnType<typeof getColumnSortInfo> | null = null;

            try {
                info = getColumnSortInfo(columns, clause);
                lowerCaseCalls = lowerCaseSpy.mock.calls.length;
            } finally {
                lowerCaseSpy.mockRestore();
            }

            expect(lowerCaseCalls).toBeLessThan(2_000);
            expect(info?.byColumn.size).toBe(5);
            expect(info?.byColumn.get('Column0')).toEqual({direction: 'desc', priority: 1});
            expect(info?.byColumn.get('Column4')).toEqual({direction: 'desc', priority: 5});
        });

        it('ignores line comments when resolving headers and counting priorities', () => {
            const info = getColumnSortInfo(
                ['name', 'id', 'age'],
                'name ASC -- fake, id DESC\n, age ASC',
            );

            expect(info.byColumn).toEqual(
                new Map([
                    ['name', {direction: 'asc', priority: 1}],
                    ['age', {direction: 'asc', priority: 2}],
                ]),
            );
            expect(info.termCount).toBe(2);
        });

        it.each([
            ['"odd--name"', 'postgres'],
            ['`odd--name`', 'mysql'],
            ['[odd--name]', 'mssql'],
        ])(
            'does not treat comment markers inside %s as comments for %s',
            (quotedIdentifier, dialect) => {
                const info = getColumnSortInfo(
                    ['odd--name', 'id'],
                    `COALESCE('--, id DESC', value) ASC, ${quotedIdentifier} DESC, id ASC`,
                    dialect,
                );

                expect(info.byColumn).toEqual(
                    new Map([
                        ['odd--name', {direction: 'desc', priority: 2}],
                        ['id', {direction: 'asc', priority: 3}],
                    ]),
                );
                expect(info.termCount).toBe(3);
            },
        );

        it('does not treat commas or identifiers inside block comments as sort terms', () => {
            const info = getColumnSortInfo(['name', 'id'], 'name /* fake, id DESC */ ASC, id DESC');

            expect(info.byColumn).toEqual(
                new Map([
                    ['name', {direction: 'asc', priority: 1}],
                    ['id', {direction: 'desc', priority: 2}],
                ]),
            );
            expect(info.termCount).toBe(2);
        });

        it.each(['/*!M!, */', '/*M!M!, */'])(
            'keeps %s opaque while editing MySQL sort terms',
            (comment) => {
                const caps = {sql_dialect: 'mysql', identifier_quote: '`'} as DriverCapabilities;
                const clause = `name DESC ${comment} id ASC, age DESC`;
                const columns = ['name', 'id', 'age'];
                expect(getColumnSortInfo(columns, clause, caps).termCount).toBe(2);
                expect(updateSortClause(clause, 'age', true, 'desc', caps, columns)).toBe(
                    `name DESC ${comment} id ASC, age ASC`,
                );
                expect(updateSortClause(clause, 'age', true, 'asc', caps, columns)).toBe(
                    `name DESC ${comment} id ASC`,
                );
                expect(updateSortClause(clause, 'name', true, 'asc', caps, columns)).toBe(clause);
            },
        );

        it('leaves a conditional comment attached to visible SQL uncut and unchanged', () => {
            const caps = {sql_dialect: 'mysql', identifier_quote: '`'} as DriverCapabilities;
            const columns = ['name', 'id'];
            const clause = 'name ASC /*!M!, */ , id DESC';

            // The comment is attached to the visible `name ASC`, so neither
            // cycling nor removing a key may reshape the effective clause.
            expect(updateSortClause(clause, 'name', true, 'asc', caps, columns)).toBe(clause);
            expect(updateSortClause(clause, 'id', true, 'desc', caps, columns)).toBe(clause);
            expect(updateSortClause(clause, 'id', true, 'asc', caps, columns)).toBe(clause);
            expect(updateSortClause(clause, 'name', false, 'asc', caps, columns)).toBe(clause);
        });

        it.each([
            ['name ASC /*!80000 , age DESC */', 'age'],
            ['name ASC /*M!80000 , age DESC */', 'age'],
        ])(
            'preserves an attached executable duplicate on an age Shift-click: %s',
            (clause, column) => {
                const columns = ['name', 'id', 'age'];

                expect(updateSortClause(clause, column, true, 'asc', 'mysql', columns)).toBe(
                    clause,
                );
            },
        );

        it.each([
            ['name ASC /*!80000 , id DESC */', 'id'],
            ['name ASC /*M!80000 , id DESC */', 'id'],
        ])(
            'preserves an unknown attached executable expression on an id Shift-click: %s',
            (clause, column) => {
                const columns = ['name', 'id', 'age'];

                expect(updateSortClause(clause, column, true, 'asc', 'mysql', columns)).toBe(
                    clause,
                );
            },
        );

        it.each([
            ['name ASC /*!80000 , age DESC */', 'name'],
            ['name ASC /*M!80000 , age DESC */', 'name'],
        ])(
            'preserves an attached executable comment on a name Shift-click: %s',
            (clause, column) => {
                const columns = ['name', 'id', 'age'];

                expect(updateSortClause(clause, column, true, 'asc', 'mysql', columns)).toBe(
                    clause,
                );
            },
        );

        it.each([
            ['name /*! DESC */', 'age'],
            ['name /*M! DESC */', 'age'],
        ])(
            'preserves an attached executable direction on an unrelated Shift-click: %s',
            (clause, column) => {
                const columns = ['name', 'id', 'age'];

                expect(updateSortClause(clause, column, true, 'asc', 'mysql', columns)).toBe(
                    clause,
                );
            },
        );

        it.each(['/*! DESC */', '/*M! DESC */'])(
            'does not append a second direction to name %s on Shift-click',
            (comment) => {
                const clause = `name ${comment}`;
                const columns = ['name'];

                expect(updateSortClause(clause, 'name', true, 'asc', 'mysql', columns)).toBe(
                    clause,
                );
                expect(getColumnSortState('name', clause, columns, 'mysql')).toBeNull();
            },
        );

        it.each(['\n', '\r\n'])(
            'preserves every duplicate and executable comment with %s whitespace',
            (lineEnding) => {
                const clause = `name DESC,${lineEnding}  name ASC /*! , id DESC */  , age ASC`;
                const columns = ['name', 'id', 'age'];

                // A normal age header click previously replaced the whole clause.
                const normalClick = updateSortClause(clause, 'age', false, 'asc', 'mysql', columns);
                expect(normalClick).toBe(clause);
                expect(normalClick).toContain('/*! , id DESC */');
                // Shift-clicking the first name previously removed both matches.
                expect(updateSortClause(clause, 'name', true, 'asc', 'mysql', columns)).toBe(
                    clause,
                );
            },
        );

        it('preserves the exact duplicate reproduction for normal and Shift-clicks', () => {
            const clause = 'name DESC, name ASC /*! , id DESC */';
            const columns = ['name', 'id', 'age'];

            expect(updateSortClause(clause, 'age', false, 'asc', 'mysql', columns)).toBe(clause);
            expect(updateSortClause(clause, 'name', true, 'asc', 'mysql', columns)).toBe(clause);
            expect(updateSortClause(clause, 'name', false, 'asc', 'mysql', columns)).toBe(clause);
        });

        it.each([
            'name DESC, /*! name ASC */',
            '/*! name ASC */, name DESC',
            'name DESC, /*! name ASC, id DESC */',
            'name ASC, /*! name DESC */',
        ])('preserves an unparsed executable term on a name Shift-click: %s', (clause) => {
            expect(updateSortClause(clause, 'name', true, 'asc', 'mysql', ['name', 'id'])).toBe(
                clause,
            );
        });

        it('preserves an unparsed MariaDB executable term on a name Shift-click', () => {
            const capabilities = {
                sql_dialect: 'mysql',
                identifier_quote: '`',
            } as DriverCapabilities;
            const clause = 'name DESC, /*M! name ASC */';

            expect(updateSortClause(clause, 'name', true, 'asc', capabilities, ['name'])).toBe(
                clause,
            );
        });

        it.each([
            ['name ASC, /*!80000 id DESC */', 'name ASC, /*!80000 id DESC */, age ASC'],
            ['/*!80000 id DESC */, name ASC', '/*!80000 id DESC */, name ASC, age ASC'],
        ])('adds an unrelated key after a simple executable term: %s', (clause, expected) => {
            expect(
                updateSortClause(clause, 'age', true, 'asc', 'mysql', ['name', 'id', 'age']),
            ).toBe(expected);
        });

        it.each([
            ['name ASC, /*!80000 id DESC */', 'name DESC, /*!80000 id DESC */'],
            ['/*!80000 id DESC */, name ASC', '/*!80000 id DESC */, name DESC'],
        ])('cycles a visible key beside a simple executable term: %s', (clause, expected) => {
            expect(updateSortClause(clause, 'name', true, 'asc', 'mysql', ['name', 'id'])).toBe(
                expected,
            );
        });

        it('preserves a versioned MariaDB executable term when adding an unrelated key', () => {
            const capabilities = {
                sql_dialect: 'mysql',
                identifier_quote: '`',
            } as DriverCapabilities;
            const clause = 'name ASC,\r\n  /*M!80000 id DESC */  ';

            expect(
                updateSortClause(clause, 'age', true, 'asc', capabilities, ['name', 'id', 'age']),
            ).toBe(`${clause}, age ASC`);
        });

        it.each([
            'name ASC, /*!80000 age DESC */',
            '/*!80000 age DESC */, name ASC',
            'name ASC, /*!80000 id DESC, age DESC */',
        ])('keeps a possible opaque age duplicate unchanged: %s', (clause) => {
            expect(
                updateSortClause(clause, 'age', true, 'asc', 'mysql', ['name', 'id', 'age']),
            ).toBe(clause);
        });

        it.each(['name DESC, /*!80000 id DESC */', '/*!80000 id DESC */, name DESC'])(
            'does not trim a standalone executable term while removing %s',
            (clause) => {
                expect(updateSortClause(clause, 'name', true, 'asc', 'mysql', ['name', 'id'])).toBe(
                    clause,
                );
            },
        );

        it('does not assume an executable identifier is unrelated when it is not a known column', () => {
            const clause = 'name ASC, /*!80000 id DESC */';
            expect(updateSortClause(clause, 'age', true, 'asc', 'mysql', ['name', 'age'])).toBe(
                clause,
            );
        });

        it('keeps ordinary duplicate removal and ordinary block comments editable', () => {
            const columns = ['name', 'age'];
            expect(
                updateSortClause(
                    'name DESC, name ASC, age ASC',
                    'name',
                    true,
                    'asc',
                    'mysql',
                    columns,
                ),
            ).toBe('age ASC');
            expect(
                updateSortClause('name /* ordinary comment */', 'name', true, 'asc', 'mysql'),
            ).toBe('name DESC /* ordinary comment */');
        });

        it('ignores sort-like text inside nested PostgreSQL block comments', () => {
            const clause = `name ASC /* outer, id DESC
    /* inner, age ASC */
    still outer
*/, id DESC`;
            const info = getColumnSortInfo(['name', 'id', 'age'], clause, 'postgres');

            expect(info.byColumn).toEqual(
                new Map([
                    ['name', {direction: 'asc', priority: 1}],
                    ['id', {direction: 'desc', priority: 2}],
                ]),
            );
            expect(info.termCount).toBe(2);
            expect(getColumnSortPriority('id', clause, ['name', 'id', 'age'], 'postgres')).toBe(2);
            expect(getColumnSortState('age', clause, ['name', 'id', 'age'], 'postgres')).toBeNull();
        });

        it('parses line comments with CRLF endings', () => {
            const info = getColumnSortInfo(['name', 'id'], 'name ASC -- comment\r\n, id DESC');

            expect(info.byColumn).toEqual(
                new Map([
                    ['name', {direction: 'asc', priority: 1}],
                    ['id', {direction: 'desc', priority: 2}],
                ]),
            );
            expect(info.termCount).toBe(2);
        });

        it.each(['\n', '\r\n'])(
            'keeps a bare MySQL comment marker and %j ending when removing a secondary sort',
            (ending) => {
                const caps = {sql_dialect: 'mysql', identifier_quote: '`'} as DriverCapabilities;
                expect(
                    updateSortClause(`name ASC --${ending}, id DESC`, 'id', true, 'asc', caps, [
                        'name',
                        'id',
                    ]),
                ).toBe(`name ASC --${ending}`);
            },
        );

        it('parses a line comment followed by another sort key with standalone CR', () => {
            const info = getColumnSortInfo(['name', 'id'], 'name ASC -- comment\r, id DESC');

            expect(info.byColumn).toEqual(
                new Map([
                    ['name', {direction: 'asc', priority: 1}],
                    ['id', {direction: 'desc', priority: 2}],
                ]),
            );
            expect(info.termCount).toBe(2);
        });

        it('uses MySQL/MariaDB comment rules from driver capabilities', () => {
            const capabilities: DriverCapabilities = {
                schemas: false,
                views: false,
                routines: false,
                file_based: false,
                folder_based: false,
                identifier_quote: '`',
                alter_primary_key: false,
                sql_dialect: 'mysql',
            };
            const clause = 'balance--1 ASC, id DESC';
            const info = getColumnSortInfo(['balance', 'id'], clause, capabilities);

            expect(info.byColumn).toEqual(new Map([['id', {direction: 'desc', priority: 2}]]));
            expect(info.termCount).toBe(2);
            expect(getColumnSortState('id', clause, ['balance', 'id'], capabilities)).toBe('desc');
            expect(getColumnSortPriority('id', clause, ['balance', 'id'], capabilities)).toBe(2);
            expect(
                updateSortClause(clause, 'id', true, 'desc', capabilities, ['balance', 'id']),
            ).toBe('balance--1 ASC, id ASC');

            const opaqueSubtraction = getColumnSortInfo(
                ['id'],
                'balance - (1) ASC, id DESC',
                capabilities,
            );
            expect(opaqueSubtraction.byColumn.get('id')).toEqual({
                direction: 'desc',
                priority: 2,
            });
            expect(opaqueSubtraction.termCount).toBe(2);

            const quotedSubtractionName = getColumnSortInfo(
                ['balance--1', 'id'],
                '`balance--1` DESC, id ASC',
                capabilities,
            );
            expect(quotedSubtractionName.byColumn).toEqual(
                new Map([
                    ['balance--1', {direction: 'desc', priority: 1}],
                    ['id', {direction: 'asc', priority: 2}],
                ]),
            );

            const commented = getColumnSortInfo(
                ['name', 'id'],
                'name DESC -- ignore, id DESC\n, id ASC',
                capabilities,
            );
            expect(commented.byColumn).toEqual(
                new Map([
                    ['name', {direction: 'desc', priority: 1}],
                    ['id', {direction: 'asc', priority: 2}],
                ]),
            );
            expect(commented.termCount).toBe(2);
        });

        it.each([
            ['mysql', 'mysql'],
            [
                'MariaDB capabilities',
                {sql_dialect: 'mysql', identifier_quote: '`'} as DriverCapabilities,
            ],
        ])(
            'preserves %s subtraction and recognizes -- comments only with required whitespace',
            (_, dialect) => {
                const subtraction = getColumnSortInfo(
                    ['balance--1', 'id'],
                    'balance--1 ASC, id DESC',
                    dialect,
                );
                expect(subtraction.byColumn).toEqual(
                    new Map([['id', {direction: 'desc', priority: 2}]]),
                );
                expect(subtraction.termCount).toBe(2);
                expect(
                    updateSortClause('balance--1 ASC, id DESC', 'id', true, 'desc', dialect, [
                        'balance',
                        'id',
                    ]),
                ).toBe('balance--1 ASC, id ASC');

                const comment = getColumnSortInfo(
                    ['name', 'id'],
                    'name ASC -- , id DESC\n, id ASC',
                    dialect,
                );
                expect(comment.byColumn).toEqual(
                    new Map([
                        ['name', {direction: 'asc', priority: 1}],
                        ['id', {direction: 'asc', priority: 2}],
                    ]),
                );

                const bareMarker = getColumnSortInfo(['name', 'id'], 'name ASC --', dialect);
                expect(bareMarker.byColumn).toEqual(new Map());
                expect(bareMarker.termCount).toBe(1);
            },
        );

        it.each(['postgres', 'sqlite', 'mssql'])(
            'keeps unconditional -- comment semantics for %s',
            (dialect) => {
                const info = getColumnSortInfo(
                    ['name', 'id'],
                    'name-- ignore, id DESC\n, id ASC',
                    dialect,
                );

                expect(info.byColumn).toEqual(
                    new Map([
                        ['name', {direction: 'asc', priority: 1}],
                        ['id', {direction: 'asc', priority: 2}],
                    ]),
                );
                expect(info.termCount).toBe(2);
            },
        );

        it('does not split PostgreSQL array expressions at bracket commas', () => {
            const info = getColumnSortInfo(
                ['id', 'name'],
                'ARRAY[1, 2, 3] DESC, id DESC, name ASC',
                'postgres',
            );

            expect(info.byColumn).toEqual(
                new Map([
                    ['id', {direction: 'desc', priority: 2}],
                    ['name', {direction: 'asc', priority: 3}],
                ]),
            );
            expect(info.termCount).toBe(3);
        });

        it('keeps SQL Server bracket-quoted commas inside one identifier', () => {
            const info = getColumnSortInfo(
                ['id, other', 'id'],
                '[id, other] DESC, id ASC',
                'mssql',
            );

            expect(info.byColumn).toEqual(
                new Map([
                    ['id, other', {direction: 'desc', priority: 1}],
                    ['id', {direction: 'asc', priority: 2}],
                ]),
            );
            expect(info.termCount).toBe(2);
        });

        it('keeps tagged and untagged PostgreSQL dollar-quoted expressions opaque', () => {
            for (const literal of ['$tag$hello, id ASC$tag$', '$$hello, id ASC$$']) {
                const info = getColumnSortInfo(
                    ['id', 'name'],
                    `some_function(${literal}) DESC, name ASC`,
                    'postgres',
                );

                expect(info.byColumn).toEqual(new Map([['name', {direction: 'asc', priority: 2}]]));
                expect(info.termCount).toBe(2);
                expect(info.byColumn.has('id')).toBe(false);
            }
        });
    });

    describe('updateSortClause', () => {
        it('starts sorting an unsorted column in the configured default direction', () => {
            expect(updateSortClause('', 'name', false, 'asc')).toBe('name ASC');
            expect(updateSortClause(undefined, 'name', true, 'desc')).toBe('name DESC');
        });

        it('appends a Shift-clicked column without changing existing terms', () => {
            expect(updateSortClause('name ASC', 'id', true, 'asc')).toBe('name ASC, id ASC');
            expect(updateSortClause('name ASC, id DESC', 'age', true, 'desc')).toBe(
                'name ASC, id DESC, age DESC',
            );
        });

        it('appends outside a trailing line comment without a final newline', () => {
            const clause = '"name" ASC -- preserve this comment';
            const updated = updateSortClause(clause, 'id', true, 'asc');

            expect(updated).toBe(`${clause}\n, id ASC`);
            expect(getColumnSortInfo(['name', 'id'], updated)).toEqual({
                byColumn: new Map([
                    ['name', {direction: 'asc', priority: 1}],
                    ['id', {direction: 'asc', priority: 2}],
                ]),
                termCount: 2,
            });
        });

        it('appends outside a bare trailing MySQL -- instead of inside its new comment', () => {
            // `name ASC --` is subtraction alone (MySQL needs whitespace after
            // `--`), but the appended `, id ASC` starts with the space that
            // would turn it into a comment and hide the new key. Break the line.
            const caps = {sql_dialect: 'mysql', identifier_quote: '`'} as DriverCapabilities;
            const updated = updateSortClause('name ASC --', 'id', true, 'asc', caps, [
                'name',
                'id',
            ]);

            expect(updated).toBe('name ASC --\n, id ASC');
            // Both keys survive: the newline ends any comment the bare `--`
            // would otherwise start, so the appended key is not swallowed.
            const byColumn = getColumnSortInfo(['name', 'id'], updated, caps).byColumn;
            expect(byColumn.get('name')).toEqual({direction: 'asc', priority: 1});
            expect(byColumn.get('id')).toEqual({direction: 'asc', priority: 2});
        });

        it('appends after an existing line-comment newline', () => {
            const clause = '"name" ASC -- preserve this comment\n';
            const updated = updateSortClause(clause, 'id', true, 'asc');

            expect(updated).toBe(`${clause}, id ASC`);
            expect(getColumnSortInfo(['name', 'id'], updated).byColumn).toEqual(
                new Map([
                    ['name', {direction: 'asc', priority: 1}],
                    ['id', {direction: 'asc', priority: 2}],
                ]),
            );
        });

        it('cycles a sort direction without consuming its trailing comment', () => {
            const clause = '"name" ASC -- preserve, id DESC\n, id DESC';
            const updated = updateSortClause(clause, 'name', true, 'asc');

            expect(updated).toBe('"name" DESC -- preserve, id DESC\n, id DESC');
            expect(getColumnSortInfo(['name', 'id'], updated).byColumn).toEqual(
                new Map([
                    ['name', {direction: 'desc', priority: 1}],
                    ['id', {direction: 'desc', priority: 2}],
                ]),
            );
        });

        it.each(['\n', '\r\n'])(
            'preserves %s when a normal click cycles a term with a trailing line comment',
            (lineEnding) => {
                const clause = `"name" ASC -- preserve this comment${lineEnding}`;
                const updated = updateSortClause(clause, 'name', false, 'asc');
                const followingSql = `${updated}SELECT 1`;

                expect(updated).toBe(`"name" DESC -- preserve this comment${lineEnding}`);
                expect(followingSql).toContain(`${lineEnding}SELECT 1`);
                expect(getColumnSortInfo(['name'], updated)).toEqual({
                    byColumn: new Map([['name', {direction: 'desc', priority: 1}]]),
                    termCount: 1,
                });
            },
        );

        it('adds a newline when the updated line comment previously reached end-of-input', () => {
            const clause = '"name" ASC -- preserve this comment';
            const updated = updateSortClause(clause, 'name', false, 'asc');
            const followingSql = `${updated}SELECT 1`;

            expect(updated).toBe('"name" DESC -- preserve this comment\n');
            expect(followingSql).toContain('\nSELECT 1');
            expect(getColumnSortInfo(['name'], updated).byColumn).toEqual(
                new Map([['name', {direction: 'desc', priority: 1}]]),
            );
        });

        it('keeps identifiers in comments out of the sort state and priority map', () => {
            const clause = 'name ASC -- id DESC, age NULLS LAST\n, age ASC';
            const info = getColumnSortInfo(['name', 'id', 'age'], clause);

            expect(info.byColumn).toEqual(
                new Map([
                    ['name', {direction: 'asc', priority: 1}],
                    ['age', {direction: 'asc', priority: 2}],
                ]),
            );
            expect(info.termCount).toBe(2);
        });

        it('preserves CRLF line endings when appending after the final term', () => {
            const clause = 'name ASC -- comment\r\n, id DESC';
            const updated = updateSortClause(clause, 'age', true, 'asc');

            expect(updated).toBe(`${clause}, age ASC`);
            expect(getColumnSortInfo(['name', 'id', 'age'], updated).byColumn).toEqual(
                new Map([
                    ['name', {direction: 'asc', priority: 1}],
                    ['id', {direction: 'desc', priority: 2}],
                    ['age', {direction: 'asc', priority: 3}],
                ]),
            );
        });

        it('preserves opaque terms and their order when adding or changing sort keys', () => {
            const nullsLast = 'created_at DESC NULLS LAST';
            const nullsFirst = 'created_at ASC NULLS FIRST';
            const collate = 'name COLLATE NOCASE ASC';
            const nested = 'COALESCE(first_name, last_name) ASC';
            const nestedFunctions = "COALESCE(first_name, CONCAT(last_name, ', suffix')) ASC";
            const caseExpression = "CASE WHEN status = 'a,''b,c' THEN id END ASC";

            expect(updateSortClause(nullsLast, 'id', true, 'asc')).toBe(`${nullsLast}, id ASC`);
            expect(updateSortClause(nullsFirst, 'id', true, 'asc')).toBe(`${nullsFirst}, id ASC`);
            expect(updateSortClause(collate, 'id', true, 'asc')).toBe(`${collate}, id ASC`);
            expect(updateSortClause(`${nested}, id DESC`, 'age', true, 'asc')).toBe(
                `${nested}, id DESC, age ASC`,
            );
            expect(updateSortClause(nestedFunctions, 'id', true, 'asc')).toBe(
                `${nestedFunctions}, id ASC`,
            );
            expect(updateSortClause(`${caseExpression}, id DESC`, 'id', true, 'asc')).toBe(
                caseExpression,
            );
            expect(updateSortClause(`${nested}, id DESC`, 'age', false, 'asc')).toBe('age ASC');
        });

        it('changes only the direction for NULLS and COLLATE-modified columns', () => {
            expect(
                updateSortClause('created_at ASC NULLS LAST, id DESC', 'created_at', true, 'asc'),
            ).toBe('created_at DESC NULLS LAST, id DESC');
            expect(updateSortClause('name COLLATE NOCASE DESC, id ASC', 'name', true, 'desc')).toBe(
                'name COLLATE NOCASE ASC, id ASC',
            );
        });

        it('inserts a missing direction before NULLS ordering and preserves COLLATE', () => {
            expect(
                updateSortClause('name COLLATE NOCASE NULLS LAST, id ASC', 'name', true, 'asc'),
            ).toBe('name COLLATE NOCASE DESC NULLS LAST, id ASC');
        });

        it('removes the complete modified term after its sort cycle', () => {
            expect(
                updateSortClause('created_at DESC NULLS LAST, id ASC', 'created_at', true, 'asc'),
            ).toBe('id ASC');
            expect(
                updateSortClause(
                    'name COLLATE NOCASE DESC NULLS FIRST, id DESC',
                    'name',
                    true,
                    'asc',
                ),
            ).toBe('id DESC');
        });

        it('preserves clicked modifiers on a normal click while replacing other keys', () => {
            expect(updateSortClause('name COLLATE NOCASE ASC, id DESC', 'name', false, 'asc')).toBe(
                'name COLLATE NOCASE DESC',
            );
        });

        it('keeps priorities for multiple modified terms', () => {
            const clause = 'created_at DESC NULLS LAST, name COLLATE NOCASE ASC';
            const sortInfo = getColumnSortInfo(['name', 'created_at'], clause);

            expect(sortInfo.byColumn.get('created_at')).toEqual({
                direction: 'desc',
                priority: 1,
            });
            expect(sortInfo.byColumn.get('name')).toEqual({direction: 'asc', priority: 2});
            expect(sortInfo.termCount).toBe(2);
        });

        it('replaces all other sort keys on a normal click', () => {
            expect(updateSortClause('name ASC, id DESC', 'age', false, 'asc')).toBe('age ASC');
        });

        it('cycles normal clicks and clears all keys after the second direction', () => {
            expect(updateSortClause('name ASC, id DESC', 'name', false, 'asc')).toBe('name DESC');
            expect(updateSortClause('name DESC, id DESC', 'name', false, 'asc')).toBe('');
            expect(updateSortClause('name DESC, id ASC', 'name', false, 'desc')).toBe('name ASC');
            expect(updateSortClause('name ASC, id DESC', 'name', false, 'desc')).toBe('');
        });

        it('cycles ASC to DESC and then removes the key', () => {
            expect(updateSortClause('name ASC, id DESC', 'name', true, 'asc')).toBe(
                'name DESC, id DESC',
            );
            expect(updateSortClause('name DESC, id DESC', 'name', true, 'asc')).toBe('id DESC');
        });

        it('cycles DESC to ASC and then removes the key when the default is DESC', () => {
            expect(updateSortClause('name DESC, id ASC', 'name', true, 'desc')).toBe(
                'name ASC, id ASC',
            );
            expect(updateSortClause('name ASC, id DESC', 'name', true, 'desc')).toBe('id DESC');
        });

        it('cycles an active secondary key while preserving the priority of other keys', () => {
            const updated = updateSortClause('name ASC, id ASC, age DESC', 'id', true, 'asc');

            expect(updated).toBe('name ASC, id DESC, age DESC');
            expect(getColumnSortPriority('name', updated)).toBe(1);
            expect(getColumnSortPriority('id', updated)).toBe(2);
            expect(getColumnSortPriority('age', updated)).toBe(3);
        });

        it('removes a key without disturbing remaining order or directions', () => {
            const updated = updateSortClause('name ASC, id DESC, age ASC', 'id', true, 'asc');

            expect(updated).toBe('name ASC, age ASC');
            expect(getColumnSortPriority('name', updated)).toBe(1);
            expect(getColumnSortPriority('age', updated)).toBe(2);
        });

        it.each(['\n', '\r\n'])(
            'preserves the final %s after removing a secondary key with a commented primary',
            (lineEnding) => {
                const primary = `"name" ASC -- preserve this comment${lineEnding}`;
                const clause = `${primary}, id DESC`;
                const updated = updateSortClause(clause, 'id', true, 'asc');
                const followingSql = `${updated}SELECT 1`;

                expect(updated).toBe(primary);
                expect(updated.endsWith(lineEnding)).toBe(true);
                expect(updated).not.toContain(', id DESC');
                expect(followingSql).toContain(`${lineEnding}SELECT 1`);
                expect(getColumnSortInfo(['name', 'id'], updated)).toEqual({
                    byColumn: new Map([['name', {direction: 'asc', priority: 1}]]),
                    termCount: 1,
                });
            },
        );

        it('recalculates priority after removing a secondary key following an opaque term', () => {
            const clause = "COALESCE(name, '') ASC, id ASC, age DESC";
            const cycled = updateSortClause(clause, 'id', true, 'asc');

            expect(cycled).toBe("COALESCE(name, '') ASC, id DESC, age DESC");
            expect(getColumnSortPriority('id', cycled)).toBe(2);

            const removed = updateSortClause(cycled, 'id', true, 'asc');
            expect(removed).toBe("COALESCE(name, '') ASC, age DESC");
            expect(getColumnSortPriority('age', removed)).toBe(2);
        });

        it('removes every duplicate occurrence of the clicked key deterministically', () => {
            expect(updateSortClause('id DESC, id ASC, name ASC', 'id', true, 'asc')).toBe(
                'name ASC',
            );
        });

        it('preserves PostgreSQL- and backtick-quoted identifiers while updating them', () => {
            expect(updateSortClause('"First, Last" ASC, id DESC', 'first, last', true, 'asc')).toBe(
                '"First, Last" DESC, id DESC',
            );
            expect(
                updateSortClause('`say ``hi``` ASC, id DESC', 'say `hi`', true, 'asc', 'mysql'),
            ).toBe('`say ``hi``` DESC, id DESC');
        });

        it('preserves dollar-quoted expressions while adding, cycling, and removing sort keys', () => {
            const expression = 'some_function($tag$hello, id ASC$tag$) DESC';
            const source = `${expression}, id ASC, name DESC`;
            const columnNames = ['id', 'name', 'age'];

            const added = updateSortClause(
                `${expression}, name ASC`,
                'age',
                true,
                'asc',
                'postgres',
                columnNames,
            );
            expect(added).toBe(`${expression}, name ASC, age ASC`);
            expect(getColumnSortPriority('age', added, columnNames, 'postgres')).toBe(3);

            const cycled = updateSortClause(
                `${expression}, name ASC`,
                'name',
                true,
                'asc',
                'postgres',
                columnNames,
            );
            expect(cycled).toBe(`${expression}, name DESC`);

            const changed = updateSortClause(source, 'id', true, 'asc', 'postgres', columnNames);
            expect(changed).toBe(`${expression}, id DESC, name DESC`);
            const removed = updateSortClause(changed, 'id', true, 'asc', 'postgres', columnNames);
            expect(removed).toBe(`${expression}, name DESC`);
            expect(getColumnSortPriority('name', removed, columnNames, 'postgres')).toBe(2);
        });

        it('matches unambiguous case-insensitive names and qualified SQL identifiers', () => {
            expect(updateSortClause('users.name ASC, id DESC', 'NAME', true, 'asc')).toBe(
                'users.name DESC, id DESC',
            );
            expect(
                updateSortClause('users.name ASC, id DESC', 'users.name', true, 'asc', 'postgres'),
            ).toBe('users.name ASC, id DESC, "users.name" ASC');
        });

        it('does not toggle a case-colliding column and sorts each exact header independently', () => {
            const columnNames = ['Name', 'name'];
            const lowerClick = updateSortClause(
                '"Name" ASC',
                'name',
                false,
                'asc',
                'postgres',
                columnNames,
            );
            expect(lowerClick).toBe('name ASC');

            const bothSorted = updateSortClause(
                '"Name" ASC',
                'name',
                true,
                'asc',
                'postgres',
                columnNames,
            );
            expect(bothSorted).toBe('"Name" ASC, name ASC');
            expect(updateSortClause(bothSorted, 'Name', true, 'asc', 'postgres', columnNames)).toBe(
                '"Name" DESC, name ASC',
            );
        });

        it('updates qualified and literal dotted headers according to their exact identity', () => {
            const columns = ['users.id', 'id'];
            expect(
                updateSortClause('users.id ASC', 'users.id', true, 'asc', 'postgres', columns),
            ).toBe('users.id ASC, "users.id" ASC');
            expect(
                updateSortClause('"users.id" ASC', 'users.id', true, 'asc', 'postgres', columns),
            ).toBe('"users.id" DESC');
            expect(
                updateSortClause('"users"."id" ASC', 'users.id', true, 'asc', 'postgres', columns),
            ).toBe('"users"."id" ASC, "users.id" ASC');
            expect(
                updateSortClause('"users"."id" ASC', 'id', true, 'asc', 'postgres', columns),
            ).toBe('"users"."id" DESC');
        });

        it('formats newly added identifiers with the active driver', () => {
            expect(updateSortClause('', 'First Name', false, 'asc', 'postgres')).toBe(
                '"First Name" ASC',
            );
            expect(updateSortClause('', 'First Name', false, 'asc', 'mysql')).toBe(
                '`First Name` ASC',
            );
            expect(
                updateSortClause('', 'First Name', false, 'asc', {
                    sql_dialect: 'mysql',
                    identifier_quote: '`',
                } as DriverCapabilities),
            ).toBe('`First Name` ASC');
            expect(updateSortClause('', 'First Name', false, 'asc', 'sqlite')).toBe(
                '"First Name" ASC',
            );
            expect(updateSortClause('', 'First Name', false, 'asc', 'mssql')).toBe(
                '"First Name" ASC',
            );
        });

        it('uses configured identifier quoting from driver capabilities', () => {
            const capabilities = {
                identifier_quote: '[',
                sql_dialect: 'mssql',
            } as DriverCapabilities;

            expect(updateSortClause('', 'First Name', false, 'asc', capabilities)).toBe(
                '[First Name] ASC',
            );
        });
    });

    describe('calculateSelectionRange', () => {
        it('should calculate range from lower to higher index', () => {
            expect(calculateSelectionRange(2, 5)).toEqual([2, 3, 4, 5]);
        });

        it('should calculate range from higher to lower index', () => {
            expect(calculateSelectionRange(5, 2)).toEqual([2, 3, 4, 5]);
        });

        it('should return single index when start equals end', () => {
            expect(calculateSelectionRange(3, 3)).toEqual([3]);
        });

        it('should handle zero as start index', () => {
            expect(calculateSelectionRange(0, 3)).toEqual([0, 1, 2, 3]);
            expect(calculateSelectionRange(3, 0)).toEqual([0, 1, 2, 3]);
        });

        it('should handle negative indices', () => {
            expect(calculateSelectionRange(-2, 2)).toEqual([-2, -1, 0, 1, 2]);
            expect(calculateSelectionRange(2, -2)).toEqual([-2, -1, 0, 1, 2]);
        });

        it('should handle large ranges', () => {
            const range = calculateSelectionRange(0, 99);
            expect(range).toHaveLength(100);
            expect(range[0]).toBe(0);
            expect(range[99]).toBe(99);
        });

        it('should handle consecutive indices', () => {
            expect(calculateSelectionRange(5, 6)).toEqual([5, 6]);
            expect(calculateSelectionRange(6, 5)).toEqual([5, 6]);
        });
    });

    describe('toggleSetValue', () => {
        it('should add value to empty set', () => {
            const set = new Set<number>();
            const result = toggleSetValue(set, 1);
            expect(result.has(1)).toBe(true);
            expect(result.size).toBe(1);
        });

        it('should add value to existing set', () => {
            const set = new Set([1, 2, 3]);
            const result = toggleSetValue(set, 4);
            expect(result.has(4)).toBe(true);
            expect(result.size).toBe(4);
        });

        it('should remove value if already present', () => {
            const set = new Set([1, 2, 3]);
            const result = toggleSetValue(set, 2);
            expect(result.has(2)).toBe(false);
            expect(result.size).toBe(2);
        });

        it('should not modify original set', () => {
            const set = new Set([1, 2, 3]);
            const result = toggleSetValue(set, 4);
            expect(set.has(4)).toBe(false);
            expect(set.size).toBe(3);
        });

        it('should handle string values', () => {
            const set = new Set<string>(['a', 'b']);
            const result = toggleSetValue(set, 'c');
            expect(result.has('c')).toBe(true);

            const removed = toggleSetValue(result, 'a');
            expect(removed.has('a')).toBe(false);
        });

        it('should handle object references', () => {
            const obj1 = {id: 1};
            const obj2 = {id: 2};
            const set = new Set([obj1]);

            const added = toggleSetValue(set, obj2);
            expect(added.has(obj2)).toBe(true);

            const removed = toggleSetValue(added, obj1);
            expect(removed.has(obj1)).toBe(false);
        });

        it('should handle mixed types (with union types)', () => {
            const set = new Set<string | number>(['a', 1]);
            const result = toggleSetValue(set, 2);
            expect(result.has(2)).toBe(true);
        });

        it('should toggle value back and forth', () => {
            let set = new Set<number>([1, 2]);
            set = toggleSetValue(set, 3);
            expect(set.has(3)).toBe(true);

            set = toggleSetValue(set, 3);
            expect(set.has(3)).toBe(false);

            set = toggleSetValue(set, 3);
            expect(set.has(3)).toBe(true);
        });

        it('should handle empty set removal', () => {
            const set = new Set<number>();
            const result = toggleSetValue(set, 1);
            const removed = toggleSetValue(result, 1);
            expect(removed.size).toBe(0);
        });
    });

    describe('USE_DEFAULT_SENTINEL', () => {
        it('should be a non-empty string constant', () => {
            expect(typeof USE_DEFAULT_SENTINEL).toBe('string');
            expect(USE_DEFAULT_SENTINEL.length).toBeGreaterThan(0);
        });

        it('should have a recognizable sentinel pattern', () => {
            expect(USE_DEFAULT_SENTINEL).toBe('__USE_DEFAULT__');
        });
    });

    describe('resolveInsertionCellDisplay', () => {
        const baseColumnInfo: ColumnDisplayInfo = {
            colName: 'name',
            autoIncrementColumns: [],
            defaultValueColumns: [],
            nullableColumns: [],
        };

        it('should return the cell value as-is for a regular column with data', () => {
            const result = resolveInsertionCellDisplay('John', baseColumnInfo);
            expect(result.displayValue).toBe('John');
            expect(result.hasPendingChange).toBe(true);
            expect(result.isModified).toBe(true);
            expect(result.isAutoIncrementPlaceholder).toBe(false);
            expect(result.isDefaultValuePlaceholder).toBe(false);
        });

        it('should mark isModified false when value is null', () => {
            const result = resolveInsertionCellDisplay(null, baseColumnInfo);
            expect(result.isModified).toBe(false);
        });

        it('should mark isModified false when value is empty string', () => {
            const result = resolveInsertionCellDisplay('', baseColumnInfo);
            expect(result.isModified).toBe(false);
        });

        it('should show <generated> placeholder for auto-increment column with null value', () => {
            const columnInfo: ColumnDisplayInfo = {
                colName: 'id',
                autoIncrementColumns: ['id'],
                defaultValueColumns: [],
                nullableColumns: [],
            };
            const result = resolveInsertionCellDisplay(null, columnInfo);
            expect(result.displayValue).toBe('<generated>');
            expect(result.isAutoIncrementPlaceholder).toBe(true);
            expect(result.isDefaultValuePlaceholder).toBe(false);
        });

        it('should show <generated> placeholder for auto-increment column with empty string', () => {
            const columnInfo: ColumnDisplayInfo = {
                colName: 'id',
                autoIncrementColumns: ['id'],
                defaultValueColumns: [],
                nullableColumns: [],
            };
            const result = resolveInsertionCellDisplay('', columnInfo);
            expect(result.displayValue).toBe('<generated>');
            expect(result.isAutoIncrementPlaceholder).toBe(true);
        });

        it('should not show <generated> for auto-increment column with a user-provided value', () => {
            const columnInfo: ColumnDisplayInfo = {
                colName: 'id',
                autoIncrementColumns: ['id'],
                defaultValueColumns: [],
                nullableColumns: [],
            };
            const result = resolveInsertionCellDisplay(42, columnInfo);
            expect(result.displayValue).toBe(42);
            expect(result.isAutoIncrementPlaceholder).toBe(false);
        });

        it('should show <default> placeholder for non-nullable default-value column with null', () => {
            const columnInfo: ColumnDisplayInfo = {
                colName: 'status',
                autoIncrementColumns: [],
                defaultValueColumns: ['status'],
                nullableColumns: [],
            };
            const result = resolveInsertionCellDisplay(null, columnInfo);
            expect(result.displayValue).toBe('<default>');
            expect(result.isDefaultValuePlaceholder).toBe(true);
            expect(result.isAutoIncrementPlaceholder).toBe(false);
        });

        it('should not show <default> for nullable default-value column with null', () => {
            const columnInfo: ColumnDisplayInfo = {
                colName: 'status',
                autoIncrementColumns: [],
                defaultValueColumns: ['status'],
                nullableColumns: ['status'],
            };
            const result = resolveInsertionCellDisplay(null, columnInfo);
            expect(result.displayValue).toBeNull();
            expect(result.isDefaultValuePlaceholder).toBe(false);
        });

        it('should prioritize auto-increment over default-value when column is in both lists', () => {
            const columnInfo: ColumnDisplayInfo = {
                colName: 'id',
                autoIncrementColumns: ['id'],
                defaultValueColumns: ['id'],
                nullableColumns: [],
            };
            const result = resolveInsertionCellDisplay(null, columnInfo);
            expect(result.displayValue).toBe('<generated>');
            expect(result.isAutoIncrementPlaceholder).toBe(true);
            expect(result.isDefaultValuePlaceholder).toBe(false);
        });

        it('should always set hasPendingChange to true for insertion rows', () => {
            const result = resolveInsertionCellDisplay(null, baseColumnInfo);
            expect(result.hasPendingChange).toBe(true);
        });
    });

    describe('resolveExistingCellDisplay', () => {
        const baseColumnInfo: ColumnDisplayInfo = {
            colName: 'name',
            autoIncrementColumns: [],
            defaultValueColumns: [],
            nullableColumns: [],
        };

        it('should return the original cell value when no pending changes exist', () => {
            const result = resolveExistingCellDisplay('John', '1', 'id', undefined, baseColumnInfo);
            expect(result.displayValue).toBe('John');
            expect(result.hasPendingChange).toBe(false);
            expect(result.isModified).toBe(false);
        });

        it('should return the pending value when a change exists for the column', () => {
            const pending = {'1': {pkOriginalValue: 1, changes: {name: 'Jane'}}};
            const result = resolveExistingCellDisplay('John', '1', 'id', pending, baseColumnInfo);
            expect(result.displayValue).toBe('Jane');
            expect(result.hasPendingChange).toBe(true);
            expect(result.isModified).toBe(true);
        });

        it('should not flag as modified when pending value equals original', () => {
            const pending = {'1': {pkOriginalValue: 1, changes: {name: 'John'}}};
            const result = resolveExistingCellDisplay('John', '1', 'id', pending, baseColumnInfo);
            expect(result.hasPendingChange).toBe(true);
            expect(result.isModified).toBe(false);
        });

        it('should resolve USE_DEFAULT_SENTINEL to <default> placeholder', () => {
            const pending = {'1': {pkOriginalValue: 1, changes: {name: USE_DEFAULT_SENTINEL}}};
            const result = resolveExistingCellDisplay('John', '1', 'id', pending, baseColumnInfo);
            expect(result.displayValue).toBe('<default>');
            expect(result.isDefaultValuePlaceholder).toBe(true);
        });

        it('should show <generated> for auto-increment column with null pending value', () => {
            const columnInfo: ColumnDisplayInfo = {
                colName: 'id',
                autoIncrementColumns: ['id'],
                defaultValueColumns: [],
                nullableColumns: [],
            };
            const pending = {'1': {pkOriginalValue: 1, changes: {id: null}}};
            const result = resolveExistingCellDisplay(1, '1', 'id', pending, columnInfo);
            expect(result.displayValue).toBe('<generated>');
            expect(result.isAutoIncrementPlaceholder).toBe(true);
        });

        it('should show <default> for non-nullable default-value column with empty pending value', () => {
            const columnInfo: ColumnDisplayInfo = {
                colName: 'status',
                autoIncrementColumns: [],
                defaultValueColumns: ['status'],
                nullableColumns: [],
            };
            const pending = {'1': {pkOriginalValue: 1, changes: {status: ''}}};
            const result = resolveExistingCellDisplay('active', '1', 'id', pending, columnInfo);
            expect(result.displayValue).toBe('<default>');
            expect(result.isDefaultValuePlaceholder).toBe(true);
        });

        it('should not show placeholder for nullable default-value column with null pending value', () => {
            const columnInfo: ColumnDisplayInfo = {
                colName: 'status',
                autoIncrementColumns: [],
                defaultValueColumns: ['status'],
                nullableColumns: ['status'],
            };
            const pending = {'1': {pkOriginalValue: 1, changes: {status: null}}};
            const result = resolveExistingCellDisplay('active', '1', 'id', pending, columnInfo);
            expect(result.displayValue).toBeNull();
            expect(result.isDefaultValuePlaceholder).toBe(false);
        });

        it('should return no pending change when pkColumn is null', () => {
            const pending = {'1': {pkOriginalValue: 1, changes: {name: 'Jane'}}};
            const result = resolveExistingCellDisplay('John', '1', null, pending, baseColumnInfo);
            expect(result.hasPendingChange).toBe(false);
            expect(result.displayValue).toBe('John');
        });

        it('should return no pending change when pkVal is null', () => {
            const pending = {'1': {pkOriginalValue: 1, changes: {name: 'Jane'}}};
            const result = resolveExistingCellDisplay('John', null, 'id', pending, baseColumnInfo);
            expect(result.hasPendingChange).toBe(false);
            expect(result.displayValue).toBe('John');
        });

        it('should return no pending change when row has no pending entry', () => {
            const pending = {'2': {pkOriginalValue: 2, changes: {name: 'Jane'}}};
            const result = resolveExistingCellDisplay('John', '1', 'id', pending, baseColumnInfo);
            expect(result.hasPendingChange).toBe(false);
            expect(result.displayValue).toBe('John');
        });
    });

    describe('getCellStateClass', () => {
        const baseParams: CellClassParams = {
            isPendingDelete: false,
            isSelected: false,
            isInsertion: false,
            isAutoIncrementPlaceholder: false,
            isDefaultValuePlaceholder: false,
            isModified: false,
        };

        it('should return default text class for unmodified existing row', () => {
            expect(getCellStateClass(baseParams)).toBe('text-secondary');
        });

        it('should return delete styling for pending-delete rows', () => {
            const result = getCellStateClass({...baseParams, isPendingDelete: true});
            expect(result).toContain('line-through');
            expect(result).toContain('text-semantic-deleted');
        });

        it('should prioritize pending-delete over all other states', () => {
            const result = getCellStateClass({
                ...baseParams,
                isPendingDelete: true,
                isSelected: true,
                isInsertion: true,
                isModified: true,
            });
            expect(result).toContain('line-through');
        });

        it('should return placeholder class for selected insertion with auto-increment', () => {
            const result = getCellStateClass({
                ...baseParams,
                isSelected: true,
                isInsertion: true,
                isAutoIncrementPlaceholder: true,
            });
            expect(result).toContain('text-muted');
            expect(result).toContain('italic');
        });

        it('should return placeholder class for selected insertion with default-value', () => {
            const result = getCellStateClass({
                ...baseParams,
                isSelected: true,
                isInsertion: true,
                isDefaultValuePlaceholder: true,
            });
            expect(result).toContain('text-muted');
            expect(result).toContain('italic');
        });

        it('should return modified class for selected insertion with user data', () => {
            const result = getCellStateClass({
                ...baseParams,
                isSelected: true,
                isInsertion: true,
                isModified: true,
            });
            expect(result).toContain('bg-semantic-modified');
            expect(result).toContain('italic');
        });

        it('should return unmodified insertion class for selected insertion without changes', () => {
            const result = getCellStateClass({
                ...baseParams,
                isSelected: true,
                isInsertion: true,
            });
            expect(result).toContain('italic');
            expect(result).toContain('text-secondary');
        });

        it('should return placeholder class for unselected insertion with auto-increment', () => {
            const result = getCellStateClass({
                ...baseParams,
                isInsertion: true,
                isAutoIncrementPlaceholder: true,
            });
            expect(result).toContain('text-muted');
            expect(result).toContain('italic');
        });

        it('should return modified insertion class for unselected insertion with user data', () => {
            const result = getCellStateClass({
                ...baseParams,
                isInsertion: true,
                isModified: true,
            });
            expect(result).toContain('bg-semantic-new');
            expect(result).toContain('italic');
        });

        it('should return unmodified insertion class for unselected insertion without changes', () => {
            const result = getCellStateClass({
                ...baseParams,
                isInsertion: true,
            });
            expect(result).toContain('bg-semantic-new');
            expect(result).toContain('text-secondary');
            expect(result).toContain('italic');
        });

        it('should return modified existing-row class for non-insertion modified cell', () => {
            const result = getCellStateClass({
                ...baseParams,
                isModified: true,
            });
            expect(result).toContain('bg-semantic-modified');
            expect(result).toContain('italic');
            expect(result).toContain('font-medium');
        });

        // #826: a semantic color on its own tint fails WCAG AA in most themes
        // (#17843f on the light theme's new-row green is ~3.5:1).
        it.each([
            {name: 'new row', isInsertion: true, isSelected: false},
            {name: 'selected new row', isInsertion: true, isSelected: true},
            {name: 'existing row', isInsertion: false, isSelected: false},
        ])('renders edited values in the primary text color ($name)', (params) => {
            const result = getCellStateClass({
                ...baseParams,
                ...params,
                isModified: true,
            });
            expect(result).toContain('text-primary');
            expect(result).not.toMatch(/text-semantic-/);
        });
    });

    describe('rowToRecord', () => {
        it('keeps SQL column names as own fields in editor snapshots', () => {
            expect(rowToRecord(['__proto__', 'name'], [5, 'Before'])).toStrictEqual({
                ['__proto__']: 5,
                name: 'Before',
            });
        });
    });

    describe('buildPkMap', () => {
        it('maps a single PK column to its value', () => {
            expect(buildPkMap(['id'], [10, 'Alice'], [0])).toEqual({id: 10});
        });

        it('maps composite PK columns to their values', () => {
            expect(buildPkMap(['org_id', 'user_id'], [1, 2, 'extra'], [0, 1])).toEqual({
                org_id: 1,
                user_id: 2,
            });
        });

        it('retains prototype-named columns in the serialized composite identity', () => {
            const pk = buildPkMap(['tenant', '__proto__'], [5, 'item', 1], [2, 0]);
            expect(JSON.parse(serializePkKey(pk))).toStrictEqual({tenant: 1, ['__proto__']: 5});
        });

        it('uses pkIndices to pick non-zero positions from the row', () => {
            expect(buildPkMap(['id'], ['name', 'email', 99], [2])).toEqual({id: 99});
        });

        it('handles null and string values', () => {
            expect(buildPkMap(['a', 'b'], [null, 'hello'], [0, 1])).toEqual({a: null, b: 'hello'});
        });
    });

    describe('serializePkKey', () => {
        it('serializes a single-key map as JSON', () => {
            expect(serializePkKey({id: 42})).toBe('{"id":42}');
        });

        it('sorts composite keys alphabetically regardless of insertion order', () => {
            const pkMap: Record<string, unknown> = {z_col: 1, a_col: 2};
            expect(serializePkKey(pkMap)).toBe('{"a_col":2,"z_col":1}');
        });

        it('produces the same key regardless of insertion order', () => {
            expect(serializePkKey({a: 1, b: 2})).toBe(serializePkKey({b: 2, a: 1}));
        });

        it('handles null pk values', () => {
            expect(serializePkKey({id: null})).toBe('{"id":null}');
        });

        it('handles string pk values', () => {
            expect(serializePkKey({slug: 'hello-world'})).toBe('{"slug":"hello-world"}');
        });

        it('rejects BigInt values because JSON.stringify cannot serialize them', () => {
            expect(() => serializePkKey({id: BigInt(42)})).toThrow(TypeError);
        });
    });

    describe('estimateIdentityValueLength', () => {
        it('estimates scalar values within the available character budget', () => {
            expect(estimateIdentityValueLength(null, 4)).toBe(4);
            expect(estimateIdentityValueLength('x', 8)).toBe(8);
            expect(estimateIdentityValueLength('x', 7)).toBeNull();
            expect(estimateIdentityValueLength(42, 2)).toBe(2);
            expect(estimateIdentityValueLength(true, 4)).toBe(4);
            expect(estimateIdentityValueLength(undefined, 4)).toBe(4);
        });

        it('rejects strings beyond the per-value bound before estimating them', () => {
            expect(estimateIdentityValueLength('x'.repeat(4_096), 30_000)).not.toBeNull();
            expect(estimateIdentityValueLength('x'.repeat(4_097), 30_000)).toBeNull();
        });

        it('accounts for valid and invalid dates and rejects custom date serialization', () => {
            expect(estimateIdentityValueLength(new Date(0), 26)).toBe(26);
            expect(estimateIdentityValueLength(new Date(Number.NaN), 4)).toBe(4);

            const dateWithOwnHook = new Date(0);
            dateWithOwnHook.toJSON = () => 'custom';
            expect(estimateIdentityValueLength(dateWithOwnHook, 100)).toBeNull();
        });

        it('estimates arrays and nested plain objects within the remaining budget', () => {
            expect(estimateIdentityValueLength([1, 'x'], 12)).toBe(12);
            expect(estimateIdentityValueLength({a: 1}, 12)).toBe(12);
            expect(estimateIdentityValueLength({a: {b: 1}}, 23)).toBe(23);
            expect(estimateIdentityValueLength(new Array(10_001), 100_000)).toBeNull();
        });

        it('rejects values whose shape cannot be safely preflighted', () => {
            const cyclic: Record<string, unknown> = {};
            cyclic.self = cyclic;

            const accessor = Object.defineProperty({}, 'value', {
                enumerable: true,
                get: () => {
                    throw new Error('must not invoke accessors');
                },
            });
            const withHook = {toJSON: () => ({})};
            const customPrototype = Object.create({inherited: true}) as {value: number};
            customPrototype.value = 1;
            const arrayWithHook: unknown[] = [];
            Object.defineProperty(arrayWithHook, 'toJSON', {value: () => []});

            expect(estimateIdentityValueLength(cyclic, 1_000)).toBeNull();
            expect(estimateIdentityValueLength(accessor, 1_000)).toBeNull();
            expect(estimateIdentityValueLength(withHook, 1_000)).toBeNull();
            expect(estimateIdentityValueLength(customPrototype, 1_000)).toBeNull();
            expect(estimateIdentityValueLength(arrayWithHook, 1_000)).toBeNull();
            expect(estimateIdentityValueLength(42n, 100)).toBeNull();
        });

        it('respects the maximum nesting depth', () => {
            const nested = (depth: number): unknown => {
                let value: unknown = 1;
                for (let index = 0; index < depth; index++) value = [value];
                return value;
            };

            expect(estimateIdentityValueLength(nested(64), 1_000)).not.toBeNull();
            expect(estimateIdentityValueLength(nested(65), 1_000)).toBeNull();
        });
    });

    describe('parsePasteMatrix', () => {
        it('parses tab-separated cells and newline-separated rows', () => {
            expect(parsePasteMatrix('a\tb\nc\td')).toEqual([
                ['a', 'b'],
                ['c', 'd'],
            ]);
        });

        it('normalizes CRLF line endings', () => {
            expect(parsePasteMatrix('a\tb\r\nc\td')).toEqual([
                ['a', 'b'],
                ['c', 'd'],
            ]);
        });

        it('ignores the single trailing newline Excel appends', () => {
            expect(parsePasteMatrix('a\tb\n')).toEqual([['a', 'b']]);
        });

        it('keeps interior empty rows and empty cells', () => {
            expect(parsePasteMatrix('a\t\n\nb')).toEqual([['a', ''], [''], ['b']]);
        });

        it('unquotes a tab-delimited field that the CSV copy quoted', () => {
            // A cell `say "hi"` copied as CSV and pasted back with a tab delimiter.
            expect(parsePasteMatrix('"say ""hi"""\tplain')).toEqual([['say "hi"', 'plain']]);
        });

        it('keeps a tab inside a quoted field', () => {
            expect(parsePasteMatrix('"a\tb"\tc')).toEqual([['a\tb', 'c']]);
        });

        it('leaves a field that only starts with a quote as written', () => {
            expect(parsePasteMatrix('He said "x"\tb')).toEqual([['He said "x"', 'b']]);
        });

        it('returns an empty matrix for empty or whitespace-only text', () => {
            expect(parsePasteMatrix('')).toEqual([]);
            expect(parsePasteMatrix('\n')).toEqual([]);
        });

        it('parses a single value as a 1x1 matrix', () => {
            expect(parsePasteMatrix('hello')).toEqual([['hello']]);
        });

        it('keeps a single line with commas as one value', () => {
            expect(parsePasteMatrix('hello, world')).toEqual([['hello, world']]);
        });

        it('parses multi-line comma-separated text as CSV', () => {
            expect(parsePasteMatrix('320,12,2025-02-11\n321,13,2025-02-12')).toEqual([
                ['320', '12', '2025-02-11'],
                ['321', '13', '2025-02-12'],
            ]);
        });

        it('honors double-quote escaping in CSV', () => {
            expect(parsePasteMatrix('"a,b",c\n"say ""hi""",d')).toEqual([
                ['a,b', 'c'],
                ['say "hi"', 'd'],
            ]);
        });

        it('detects semicolons when they dominate the first line', () => {
            expect(parsePasteMatrix('a;b\nc;d')).toEqual([
                ['a', 'b'],
                ['c', 'd'],
            ]);
        });

        it('prefers the delimiter hint over detection', () => {
            expect(parsePasteMatrix('a|b,c\nd|e', '|')).toEqual([
                ['a', 'b,c'],
                ['d', 'e'],
            ]);
        });

        it('keeps multi-line text without any delimiter as one column', () => {
            expect(parsePasteMatrix('alpha\nbeta')).toEqual([['alpha'], ['beta']]);
        });

        it('unquotes a one-column copy of a single quoted value', () => {
            expect(parsePasteMatrix('"say ""hi"""')).toEqual([['say "hi"']]);
        });

        it('unquotes a one-column copy of a single value that contains the delimiter', () => {
            expect(parsePasteMatrix('"Rome, Italy"')).toEqual([['Rome, Italy']]);
            expect(parsePasteMatrix('"Rome, Italy"', ',')).toEqual([['Rome, Italy']]);
        });

        it('unquotes each line of a one-column copy with no delimiter', () => {
            expect(parsePasteMatrix('"say ""hi"""\nplain')).toEqual([['say "hi"'], ['plain']]);
        });

        it('unquotes a one-column copy that starts with a header line', () => {
            expect(parsePasteMatrix('note\n"say ""hi"""\n"Rome, Italy"', ',')).toEqual([
                ['note'],
                ['say "hi"'],
                ['Rome, Italy'],
            ]);
        });

        it('lets tabs win over commas', () => {
            expect(parsePasteMatrix('a,b\tc\nd\te')).toEqual([
                ['a,b', 'c'],
                ['d', 'e'],
            ]);
        });

        it('unquotes a line that is just "" to an empty string', () => {
            expect(parsePasteMatrix('""')).toEqual([['']]);
            expect(parsePasteMatrix('""\tb')).toEqual([['', 'b']]);
        });

        describe('JSON columns', () => {
            const json = () => true;

            it('keeps the quotes of a pasted JSON string', () => {
                expect(parsePasteMatrix('"abc"', ',', json)).toEqual([['"abc"']]);
                expect(parsePasteMatrix('""', ',', json)).toEqual([['""']]);
            });

            it('unquotes a JSON value the grid copied as CSV', () => {
                // `{"a":"x,y"}` and the JSON string `"abc"`, as csvField quotes them.
                expect(parsePasteMatrix('"{""a"":""x,y""}"', ',', json)).toEqual([['{"a":"x,y"}']]);
                expect(parsePasteMatrix('"""abc"""', ',', json)).toEqual([['"abc"']]);
            });

            it('keeps quotes around a field that is not valid JSON', () => {
                expect(parsePasteMatrix('"say ""hi"""', ',', json)).toEqual([['"say ""hi"""']]);
            });

            it('only keeps the quotes of cells that land in a JSON column', () => {
                const secondIsJson = (colIndex: number) => colIndex === 1;
                expect(parsePasteMatrix('"abc"\t"abc"\n"x"\t"[1]"', ',', secondIsJson)).toEqual([
                    ['abc', '"abc"'],
                    ['x', '"[1]"'],
                ]);
            });

            it('applies to each line of a one-column copy', () => {
                expect(parsePasteMatrix('"abc"\n"{""a"":1}"', ',', json)).toEqual([
                    ['"abc"'],
                    ['{"a":1}'],
                ]);
            });
        });
    });

    describe('parsePasteMatrix round-trip of a CSV copy', () => {
        const rows = [
            ['Rome, Italy', 'say "hi"', 'a;b|c', 'plain'],
            ['', '"quoted"', 'x', 'end'],
        ];
        const columns = ['city', 'note', 'mixed', 'other'];

        for (const delimiter of [',', ';', '|', '\t']) {
            for (const withHeaders of [false, true]) {
                it(`round-trips text columns with ${JSON.stringify(delimiter)}${withHeaders ? ' and the header line' : ''}`, () => {
                    const copied = withHeaders
                        ? rowsToCSVWithHeaders(rows, columns, 'null', delimiter)
                        : rowsToCSV(rows, 'null', delimiter);
                    const pasted = stripHeaderRow(
                        parsePasteMatrix(copied, delimiter, () => false),
                        columns,
                        0,
                    );
                    expect(pasted).toEqual(rows);
                });
            }
        }
    });

    describe('stripHeaderRow', () => {
        const columns = ['service_id', 'content_id', 'publish_date'];

        it('drops a first row matching the columns at the anchor, in order', () => {
            expect(
                stripHeaderRow(
                    [
                        ['service_id', 'content_id'],
                        ['320', '12'],
                    ],
                    columns,
                    0,
                ),
            ).toEqual([['320', '12']]);
        });

        it('matches against the columns starting at the anchor offset', () => {
            expect(
                stripHeaderRow(
                    [
                        ['content_id', 'publish_date'],
                        ['12', '2025-02-11'],
                    ],
                    columns,
                    1,
                ),
            ).toEqual([['12', '2025-02-11']]);
        });

        it('keeps a first row of column names in the wrong order', () => {
            const matrix = [
                ['content_id', 'service_id'],
                ['12', '320'],
            ];
            expect(stripHeaderRow(matrix, columns, 0)).toEqual(matrix);
        });

        it('keeps a first row not aligned with the anchor', () => {
            const matrix = [
                ['service_id', 'content_id'],
                ['320', '12'],
            ];
            expect(stripHeaderRow(matrix, columns, 1)).toEqual(matrix);
        });

        it('keeps a first row containing non-column values', () => {
            const matrix = [
                ['service_id', 'oops'],
                ['320', '12'],
            ];
            expect(stripHeaderRow(matrix, columns, 0)).toEqual(matrix);
        });

        it('never strips a single-row matrix', () => {
            const matrix = [['service_id', 'content_id']];
            expect(stripHeaderRow(matrix, columns, 0)).toEqual(matrix);
        });
    });

    describe('computePasteTargets', () => {
        it('anchors a matrix at the given cell', () => {
            const targets = computePasteTargets(
                [
                    ['a', 'b'],
                    ['c', 'd'],
                ],
                {rowIndex: 1, colIndex: 2},
                10,
                10,
            );
            expect(targets).toEqual([
                {rowIndex: 1, colIndex: 2, value: 'a'},
                {rowIndex: 1, colIndex: 3, value: 'b'},
                {rowIndex: 2, colIndex: 2, value: 'c'},
                {rowIndex: 2, colIndex: 3, value: 'd'},
            ]);
        });

        it('clips the matrix at the grid edges', () => {
            const targets = computePasteTargets(
                [
                    ['a', 'b'],
                    ['c', 'd'],
                ],
                {rowIndex: 1, colIndex: 1},
                2,
                2,
            );
            expect(targets).toEqual([{rowIndex: 1, colIndex: 1, value: 'a'}]);
        });

        it('fills the whole range with a single value', () => {
            const targets = computePasteTargets([['x']], {rowIndex: 0, colIndex: 0}, 10, 10, {
                minRow: 1,
                maxRow: 2,
                minCol: 3,
                maxCol: 4,
            });
            expect(targets).toEqual([
                {rowIndex: 1, colIndex: 3, value: 'x'},
                {rowIndex: 1, colIndex: 4, value: 'x'},
                {rowIndex: 2, colIndex: 3, value: 'x'},
                {rowIndex: 2, colIndex: 4, value: 'x'},
            ]);
        });

        it('anchors a multi-cell matrix at the range top-left', () => {
            const targets = computePasteTargets([['a', 'b']], {rowIndex: 5, colIndex: 5}, 10, 10, {
                minRow: 2,
                maxRow: 3,
                minCol: 1,
                maxCol: 1,
            });
            expect(targets).toEqual([
                {rowIndex: 2, colIndex: 1, value: 'a'},
                {rowIndex: 2, colIndex: 2, value: 'b'},
            ]);
        });

        it('returns no targets for an empty matrix', () => {
            expect(computePasteTargets([], {rowIndex: 0, colIndex: 0}, 10, 10)).toEqual([]);
        });
    });

    describe('getRangeCursor', () => {
        it('should return the anchor when there is no range', () => {
            expect(getRangeCursor({rowIndex: 2, colIndex: 3}, null)).toEqual({
                rowIndex: 2,
                colIndex: 3,
            });
        });

        it('should return the corner opposite to the anchor', () => {
            const range = {minRow: 1, maxRow: 4, minCol: 2, maxCol: 5};
            expect(getRangeCursor({rowIndex: 1, colIndex: 2}, range)).toEqual({
                rowIndex: 4,
                colIndex: 5,
            });
            expect(getRangeCursor({rowIndex: 4, colIndex: 5}, range)).toEqual({
                rowIndex: 1,
                colIndex: 2,
            });
            expect(getRangeCursor({rowIndex: 1, colIndex: 5}, range)).toEqual({
                rowIndex: 4,
                colIndex: 2,
            });
            expect(getRangeCursor({rowIndex: 4, colIndex: 2}, range)).toEqual({
                rowIndex: 1,
                colIndex: 5,
            });
        });

        it('should return the anchor for a single-cell range', () => {
            const range = {minRow: 3, maxRow: 3, minCol: 3, maxCol: 3};
            expect(getRangeCursor({rowIndex: 3, colIndex: 3}, range)).toEqual({
                rowIndex: 3,
                colIndex: 3,
            });
        });
    });

    describe('getSnappedRevealDelta', () => {
        it.each([
            [120, 270, 225],
            [342.1, 492.1, 0],
            [219.75, 369.75, 90],
        ])(
            'keeps both edges visible from %s..%s at device offset %s',
            (start, end, deviceOffset) => {
                const ratio = 0.9;
                const offset = Math.floor(deviceOffset / ratio);
                const delta = getSnappedRevealDelta(start, end, 220, 371, ratio, offset);
                const snapped = Math.floor((offset + delta) * ratio);
                const movement = (snapped - deviceOffset) / ratio;
                expect(start - movement).toBeGreaterThanOrEqual(220);
                expect(end - movement).toBeLessThanOrEqual(371);
            },
        );

        it.each([
            [119.983, 269.967, 225],
            [339.99, 489.98, 27],
        ])('minimizes clipping when no physical offset fits %s..%s', (start, end, deviceOffset) => {
            const ratio = 0.9;
            const offset = Math.floor(deviceOffset / ratio);
            const delta = getSnappedRevealDelta(start, end, 220, 371, ratio, offset);
            const snapped = Math.floor((offset + delta) * ratio);
            const overflow = (target: number) => {
                const movement = (target - deviceOffset) / ratio;
                return Math.max(0, 220 - (start - movement), end - movement - 371);
            };
            expect(overflow(snapped)).toBeLessThan(0.02);
            expect(overflow(snapped)).toBeLessThan(overflow(snapped - 1));
            expect(overflow(snapped)).toBeLessThan(overflow(snapped + 1));
        });

        it('preserves fractional offsets and avoids unnecessary writes', () => {
            expect(getSnappedRevealDelta(342.1, 492.1, 220, 371, 0.9, 10 / 0.9)).toBeCloseTo(
                109 / 0.9,
            );
            expect(getSnappedRevealDelta(220.5, 370.5, 220, 371, 0.9, 250)).toBe(0);
            expect(getSnappedRevealDelta(219.9, 370.9, 220, 371, 0.9, 250)).toBe(0);
        });

        it('caps the rounding allowance at the free space on the opposite edge', () => {
            expect(getSnappedRevealDelta(70.5, 170, 50, 150)).toBe(20.5);
            expect(getSnappedRevealDelta(29.5, 129, 50, 150)).toBe(-21);
        });

        it('aligns the start exactly for oversized cells and leaves visible cells alone', () => {
            expect(getSnappedRevealDelta(70.5, 175, 50, 150)).toBe(20.5);
            expect(getSnappedRevealDelta(50, 150, 50, 150)).toBe(0);
            expect(getSnappedRevealDelta(60, 120, 50, 150)).toBe(0);
        });
    });

    describe('getNearestRevealDelta', () => {
        it('is zero when the element already fits', () => {
            expect(getNearestRevealDelta(10, 30, 0, 100)).toBe(0);
        });

        it('scrolls just enough for an element clipped at the end', () => {
            expect(getNearestRevealDelta(80, 120, 0, 100)).toBe(20);
        });

        it('scrolls just enough for an element clipped at the start', () => {
            expect(getNearestRevealDelta(-5, 20, 0, 100)).toBe(-5);
        });

        it('aligns the start of an element larger than the viewport', () => {
            expect(getNearestRevealDelta(40, 160, 0, 100)).toBe(40);
        });
    });

    describe('buildCellRange', () => {
        it('should normalize the two corners regardless of order', () => {
            const expected = {minRow: 1, maxRow: 5, minCol: 0, maxCol: 2};
            expect(buildCellRange({rowIndex: 1, colIndex: 2}, {rowIndex: 5, colIndex: 0})).toEqual(
                expected,
            );
            expect(buildCellRange({rowIndex: 5, colIndex: 0}, {rowIndex: 1, colIndex: 2})).toEqual(
                expected,
            );
        });

        it('should build a single-cell range when both corners match', () => {
            expect(buildCellRange({rowIndex: 2, colIndex: 2}, {rowIndex: 2, colIndex: 2})).toEqual({
                minRow: 2,
                maxRow: 2,
                minCol: 2,
                maxCol: 2,
            });
        });
    });

    describe('extendCellRange', () => {
        const anchor = {rowIndex: 2, colIndex: 2};

        it('should start a range from the anchor when none exists', () => {
            expect(extendCellRange(anchor, null, 'ArrowDown', 10, 10)).toEqual({
                range: {minRow: 2, maxRow: 3, minCol: 2, maxCol: 2},
                cursor: {rowIndex: 3, colIndex: 2},
            });
            expect(extendCellRange(anchor, null, 'ArrowLeft', 10, 10)).toEqual({
                range: {minRow: 2, maxRow: 2, minCol: 1, maxCol: 2},
                cursor: {rowIndex: 2, colIndex: 1},
            });
        });

        it('should grow an existing range from its moving corner and keep the anchor fixed', () => {
            const range = {minRow: 2, maxRow: 3, minCol: 2, maxCol: 2};
            const result = extendCellRange(anchor, range, 'ArrowRight', 10, 10);
            expect(result).toEqual({
                range: {minRow: 2, maxRow: 3, minCol: 2, maxCol: 3},
                cursor: {rowIndex: 3, colIndex: 3},
            });
        });

        it('should shrink the range when moving back towards the anchor', () => {
            const range = {minRow: 2, maxRow: 4, minCol: 2, maxCol: 2};
            expect(extendCellRange(anchor, range, 'ArrowUp', 10, 10)).toEqual({
                range: {minRow: 2, maxRow: 3, minCol: 2, maxCol: 2},
                cursor: {rowIndex: 3, colIndex: 2},
            });
        });

        it('should cross over the anchor to the other side', () => {
            const range = {minRow: 2, maxRow: 3, minCol: 2, maxCol: 2};
            const step1 = extendCellRange(anchor, range, 'ArrowUp', 10, 10);
            expect(step1?.range).toEqual({minRow: 2, maxRow: 2, minCol: 2, maxCol: 2});
            const step2 = extendCellRange(anchor, step1!.range, 'ArrowUp', 10, 10);
            expect(step2?.range).toEqual({minRow: 1, maxRow: 2, minCol: 2, maxCol: 2});
        });

        it('should return null at the grid edges', () => {
            expect(extendCellRange({rowIndex: 0, colIndex: 0}, null, 'ArrowUp', 10, 10)).toBeNull();
            expect(
                extendCellRange({rowIndex: 0, colIndex: 0}, null, 'ArrowLeft', 10, 10),
            ).toBeNull();
            expect(
                extendCellRange({rowIndex: 9, colIndex: 9}, null, 'ArrowDown', 10, 10),
            ).toBeNull();
            expect(
                extendCellRange({rowIndex: 9, colIndex: 9}, null, 'ArrowRight', 10, 10),
            ).toBeNull();
        });

        it('should clamp when the cursor is at the edge but the anchor is not', () => {
            const range = {minRow: 2, maxRow: 9, minCol: 2, maxCol: 2};
            expect(extendCellRange(anchor, range, 'ArrowDown', 10, 10)).toBeNull();
        });

        it('should extend straight to the grid edge with toEdge', () => {
            expect(extendCellRange(anchor, null, 'ArrowDown', 10, 10, true)).toEqual({
                range: {minRow: 2, maxRow: 9, minCol: 2, maxCol: 2},
                cursor: {rowIndex: 9, colIndex: 2},
            });
            expect(extendCellRange(anchor, null, 'ArrowLeft', 10, 10, true)).toEqual({
                range: {minRow: 2, maxRow: 2, minCol: 0, maxCol: 2},
                cursor: {rowIndex: 2, colIndex: 0},
            });
        });
    });

    describe('moveCellPosition', () => {
        const pos = {rowIndex: 3, colIndex: 3};

        it('should move one step and clamp at the edges', () => {
            expect(moveCellPosition(pos, 'ArrowUp', 10, 10)).toEqual({rowIndex: 2, colIndex: 3});
            expect(moveCellPosition(pos, 'ArrowRight', 10, 10)).toEqual({rowIndex: 3, colIndex: 4});
            expect(moveCellPosition({rowIndex: 0, colIndex: 0}, 'ArrowUp', 10, 10)).toEqual({
                rowIndex: 0,
                colIndex: 0,
            });
            expect(moveCellPosition({rowIndex: 9, colIndex: 9}, 'ArrowDown', 10, 10)).toEqual({
                rowIndex: 9,
                colIndex: 9,
            });
        });

        it('should jump to the edge with toEdge', () => {
            expect(moveCellPosition(pos, 'ArrowUp', 10, 10, true)).toEqual({
                rowIndex: 0,
                colIndex: 3,
            });
            expect(moveCellPosition(pos, 'ArrowDown', 10, 10, true)).toEqual({
                rowIndex: 9,
                colIndex: 3,
            });
            expect(moveCellPosition(pos, 'ArrowLeft', 10, 10, true)).toEqual({
                rowIndex: 3,
                colIndex: 0,
            });
            expect(moveCellPosition(pos, 'ArrowRight', 10, 10, true)).toEqual({
                rowIndex: 3,
                colIndex: 9,
            });
        });
    });

    describe('isZebraStripedRow', () => {
        it('should stripe odd row indices only', () => {
            expect(isZebraStripedRow(0, true)).toBe(false);
            expect(isZebraStripedRow(1, true)).toBe(true);
            expect(isZebraStripedRow(2, true)).toBe(false);
            expect(isZebraStripedRow(3, true)).toBe(true);
        });

        it('should never stripe when disabled', () => {
            expect(isZebraStripedRow(1, false)).toBe(false);
            expect(isZebraStripedRow(3, false)).toBe(false);
        });
    });

    describe('getDataGridRowHeight (#339)', () => {
        it('keeps 35 px comfortable rows at every font size', () => {
            for (const fontSize of [10, 14, 20]) {
                expect(getDataGridRowHeight('comfortable', fontSize)).toBe(35);
            }
        });

        it('scales compact rows with the font size, 1.75rem rounded to whole px', () => {
            expect(getDataGridRowHeight('compact', 10)).toBe(18);
            expect(getDataGridRowHeight('compact', 14)).toBe(25);
            expect(getDataGridRowHeight('compact', 20)).toBe(35);
        });

        it('uses the default 14 px font size when none is set', () => {
            expect(getDataGridRowHeight('compact', undefined)).toBe(25);
            expect(getDataGridRowHeight('compact', 0)).toBe(25);
        });

        it('treats a missing or unknown density as comfortable', () => {
            expect(getDataGridRowHeight(undefined, 14)).toBe(35);
            expect(getDataGridRowHeight('spacious' as unknown as 'comfortable', 14)).toBe(35);
        });
    });

    describe('getDataGridCellDensityClass (#339)', () => {
        it('tightens the vertical padding and top-aligns inline content only for compact rows', () => {
            expect(getDataGridCellDensityClass('compact')).toBe(
                'py-0.5 [&_.inline-flex]:align-top',
            );
            expect(getDataGridCellDensityClass('comfortable')).toBe('py-1.5');
            expect(getDataGridCellDensityClass(undefined)).toBe('py-1.5');
        });
    });
});

describe('getColumnLayoutKey', () => {
    it('should be stable for the same columns', () => {
        expect(getColumnLayoutKey(['id', 'name'], true)).toBe(
            getColumnLayoutKey(['id', 'name'], true),
        );
    });

    it('should change when the columns change', () => {
        expect(getColumnLayoutKey(['id', 'name'], true)).not.toBe(
            getColumnLayoutKey(['id', 'email'], true),
        );
    });

    it('should change when the column order changes', () => {
        expect(getColumnLayoutKey(['id', 'name'], true)).not.toBe(
            getColumnLayoutKey(['name', 'id'], true),
        );
    });

    it('should change when rows arrive in an empty result', () => {
        expect(getColumnLayoutKey(['id'], false)).not.toBe(getColumnLayoutKey(['id'], true));
    });

    it('should not confuse column names that join to the same string', () => {
        expect(getColumnLayoutKey(['a,b'], true)).not.toBe(getColumnLayoutKey(['a', 'b'], true));
    });

    it('should handle no columns', () => {
        expect(getColumnLayoutKey([], false)).toBe('0:');
    });
});

describe('resolveLockedColumnWidths', () => {
    const key = getColumnLayoutKey(['id', 'name'], true);

    it('should return null when nothing was measured yet', () => {
        expect(resolveLockedColumnWidths(null, key, 3)).toBeNull();
    });

    it('should return the widths measured for the same layout', () => {
        expect(resolveLockedColumnWidths({key, widths: [50, 80, 200]}, key, 3)).toEqual([
            50, 80, 200,
        ]);
    });

    it('should return null for a different layout', () => {
        const other = getColumnLayoutKey(['id', 'email'], true);
        expect(resolveLockedColumnWidths({key, widths: [50, 80, 200]}, other, 3)).toBeNull();
    });

    it('should return null when the column count does not match', () => {
        expect(resolveLockedColumnWidths({key, widths: [50, 80]}, key, 3)).toBeNull();
    });
});

describe('getFrozenFieldLayout', () => {
    const options = {
        visibleColIndices: [0, 2, 5],
        frozenThrough: 2,
        columnWidths: [58, 120, 90, 200],
        transposed: false,
        stickyColumnHeaders: true,
        rowHeight: 25,
        viewportSize: 0,
    };

    it.each([{frozenThrough: null}, {visibleColIndices: []}, {visibleColIndices: [3, 5]}])(
        'leaves no boundary or offsets without visible frozen columns (%o)',
        (overrides) => {
            expect(getFrozenFieldLayout({...options, ...overrides})).toEqual({
                offsets: new Map(),
                boundaryColIndex: null,
                scrollPadding: 58,
            });
        },
    );

    it('anchors the first field under the shared 1px border before measurement', () => {
        expect(getFrozenFieldLayout({...options, frozenThrough: 0, columnWidths: null})).toEqual({
            offsets: new Map([[0, 49]]),
            boundaryColIndex: 0,
            scrollPadding: 98,
        });
    });

    it('accumulates rendered widths, skipping hidden logical columns', () => {
        expect(getFrozenFieldLayout(options)).toEqual({
            offsets: new Map([
                [0, 57],
                [2, 177],
            ]),
            boundaryColIndex: 2,
            scrollPadding: 268,
        });
    });

    it('clamps the prefix to the last visible column and preserves space on a narrow viewport', () => {
        expect(getFrozenFieldLayout({...options, frozenThrough: 30})).toEqual({
            offsets: new Map([
                [0, 57],
                [2, 177],
                [5, 267],
            ]),
            boundaryColIndex: 5,
            scrollPadding: 468,
        });
        expect(getFrozenFieldLayout({...options, viewportSize: 300})).toEqual({
            offsets: new Map([[0, 57]]),
            boundaryColIndex: 0,
            scrollPadding: 178,
        });
    });

    const narrowOptions = {
        ...options,
        visibleColIndices: [0, 1],
        frozenThrough: 0,
        columnWidths: [50, 150, 40],
        viewportSize: 242,
    };

    it.each([
        {visibleColIndices: [0, 1], columnWidths: [50, 150, 40]},
        {visibleColIndices: [0, 1, 2], columnWidths: [50, 150, 20, 20]},
    ])('freezes when all the remaining columns fit (%o)', (overrides) => {
        expect(getFrozenFieldLayout({...narrowOptions, ...overrides})).toEqual({
            offsets: new Map([[0, 49]]),
            boundaryColIndex: 0,
            scrollPadding: 200,
        });
    });

    it.each([
        {columnWidths: [50, 150, 40], viewportSize: 239},
        {columnWidths: [50, 150, 100], viewportSize: 242},
    ])('does not freeze without room for the required scrollable area (%o)', (overrides) => {
        expect(getFrozenFieldLayout({...narrowOptions, ...overrides})).toEqual({
            offsets: new Map(),
            boundaryColIndex: null,
            scrollPadding: 50,
        });
    });

    it('freezes the entire requested prefix when it exactly fits the viewport', () => {
        expect(
            getFrozenFieldLayout({...narrowOptions, frozenThrough: 1, viewportSize: 240}),
        ).toEqual({
            offsets: new Map([
                [0, 49],
                [1, 199],
            ]),
            boundaryColIndex: 1,
            scrollPadding: 240,
        });
    });

    it('freezes a transposed field when the shorter measured remaining row fits', () => {
        expect(
            getFrozenFieldLayout({
                ...narrowOptions,
                transposed: true,
                transposedHeights: {
                    header: 40,
                    fields: new Map([
                        [0, 32],
                        [1, 20],
                    ]),
                },
                viewportSize: 93,
            }),
        ).toEqual({
            offsets: new Map([[0, 40]]),
            boundaryColIndex: 0,
            scrollPadding: 72,
        });
    });

    it('uses measured field heights and optional record header height in transposed mode', () => {
        const transposed = {
            ...options,
            transposed: true,
            transposedHeights: {header: 40, fields: new Map([[0, 32]])},
        };
        expect(getFrozenFieldLayout(transposed)).toEqual({
            offsets: new Map([
                [0, 40],
                [2, 72],
            ]),
            boundaryColIndex: 2,
            scrollPadding: 97,
        });
        expect(getFrozenFieldLayout({...transposed, stickyColumnHeaders: false})).toEqual({
            offsets: new Map([
                [0, 0],
                [2, 32],
            ]),
            boundaryColIndex: 2,
            scrollPadding: 57,
        });
        expect(getFrozenFieldLayout({...transposed, viewportSize: 100}).offsets).toEqual(
            new Map([[0, 40]]),
        );
    });
});

describe('getFrozenCellBackdropClass', () => {
    const row = {
        isSelected: false,
        isInsertion: false,
        isPendingDelete: false,
        isZebra: false,
    };

    it('should paint an opaque elevated backdrop with the default row hover', () => {
        const cls = getFrozenCellBackdropClass(row);
        expect(cls).toContain('before:bg-elevated');
        expect(cls).toContain(
            'group-hover:before:bg-[color-mix(in_srgb,var(--surface-secondary)_50%,var(--bg-elevated))]',
        );
    });

    it('should repaint the cell tint above the backdrop', () => {
        expect(getFrozenCellBackdropClass(row)).toContain('after:bg-inherit');
    });

    it('should match the zebra stripe and its hover', () => {
        const cls = getFrozenCellBackdropClass({...row, isZebra: true});
        expect(cls).toContain(
            'before:bg-[color-mix(in_srgb,var(--surface-secondary)_40%,var(--bg-elevated))]',
        );
        expect(cls).toContain(
            'group-hover:before:bg-[color-mix(in_srgb,var(--surface-secondary)_90%,var(--bg-elevated))]',
        );
    });

    it('should follow the row state precedence: selected, insertion, pending delete', () => {
        expect(
            getFrozenCellBackdropClass({
                ...row,
                isSelected: true,
                isInsertion: true,
                isPendingDelete: true,
                isZebra: true,
            }),
        ).toContain('before:bg-[color-mix(in_srgb,var(--accent-primary)_10%,var(--bg-elevated))]');
        expect(getFrozenCellBackdropClass({...row, isInsertion: true, isZebra: true})).toContain(
            'before:bg-[color-mix(in_srgb,var(--semantic-new)_8%,var(--bg-elevated))]',
        );
        expect(
            getFrozenCellBackdropClass({...row, isPendingDelete: true, isZebra: true}),
        ).toContain(
            'before:bg-[color-mix(in_srgb,var(--semantic-deleted)_10%,var(--bg-elevated))]',
        );
    });

    it('should paint the tone of a conditional formatting row rule (#991)', () => {
        const cls = getFrozenCellBackdropClass({...row, isZebra: true, formatTone: 'warning'});
        expect(cls).toContain(
            'before:bg-[color-mix(in_srgb,var(--accent-warning)_15%,var(--bg-elevated))]',
        );
        expect(cls).toContain(
            'group-hover:before:bg-[color-mix(in_srgb,var(--accent-warning)_25%,var(--bg-elevated))]',
        );
        expect(cls).not.toContain('var(--surface-secondary)_40%');
    });

    it('should keep the plain backdrop for a muted row rule', () => {
        expect(getFrozenCellBackdropClass({...row, isZebra: true, formatTone: 'muted'})).toContain(
            'before:bg-elevated',
        );
    });

    it('should let the edit states win over a row rule', () => {
        for (const state of [{isSelected: true}, {isInsertion: true}, {isPendingDelete: true}]) {
            expect(
                getFrozenCellBackdropClass({...row, ...state, formatTone: 'danger'}),
            ).not.toContain('var(--accent-error)');
        }
    });

    it('should not add a hover tint to selected, inserted or deleted rows', () => {
        for (const state of [{isSelected: true}, {isInsertion: true}, {isPendingDelete: true}]) {
            expect(getFrozenCellBackdropClass({...row, ...state})).not.toContain('group-hover:');
        }
    });
});

describe('isOriginalCellValue', () => {
    it('matches pasted text against the stored value by its text', () => {
        expect(isOriginalCellValue('5', 5)).toBe(true);
        expect(isOriginalCellValue('true', true)).toBe(true);
        expect(isOriginalCellValue('Rome', 'Rome')).toBe(true);
        expect(isOriginalCellValue('Rome ', 'Rome')).toBe(false);
    });

    it('matches a written NULL only with NULL', () => {
        expect(isOriginalCellValue(null, 'null')).toBe(false);
        expect(isOriginalCellValue(null, '')).toBe(false);
        expect(isOriginalCellValue(null, null)).toBe(true);
        expect(isOriginalCellValue(null, undefined)).toBe(true);
    });

    it('still matches pasted "null" text over NULL, as a copied NULL reads', () => {
        expect(isOriginalCellValue('null', null)).toBe(true);
    });

    it('matches structured values only when they are the same value', () => {
        const settings = {theme: 'dark'};
        expect(isOriginalCellValue(settings, settings)).toBe(true);
        expect(isOriginalCellValue({theme: 'light'}, settings)).toBe(false);
        expect(isOriginalCellValue('[object Object]', settings)).toBe(false);
    });
});

describe('resizeLockedColumn', () => {
    const locked = {key: 'k', widths: [50, 80.4, 200]};

    it('should change only the target column and mark the layout resized', () => {
        expect(resizeLockedColumn(locked, 2, 260)).toEqual({
            key: 'k',
            widths: [50, 80.4, 260],
            resized: true,
        });
    });

    it('should round the new width to whole pixels', () => {
        expect(resizeLockedColumn(locked, 1, 120.6).widths).toEqual([50, 121, 200]);
    });

    it('should not mutate the previous widths', () => {
        resizeLockedColumn(locked, 0, 90);
        expect(locked.widths).toEqual([50, 80.4, 200]);
    });

    it('should ignore an index outside the layout', () => {
        expect(resizeLockedColumn(locked, 3, 90)).toBe(locked);
        expect(resizeLockedColumn(locked, -1, 90)).toBe(locked);
    });
});

describe('getResizedTableWidth', () => {
    it('should be undefined until a column was resized', () => {
        expect(getResizedTableWidth({key: 'k', widths: [50, 100]}, [50, 100])).toBeUndefined();
        expect(getResizedTableWidth(null, null)).toBeUndefined();
    });

    it('should be the sum of the column widths once resized', () => {
        expect(
            getResizedTableWidth({key: 'k', widths: [50, 100, 75], resized: true}, [50, 100, 75]),
        ).toBe(225);
    });

    it('should be undefined when the widths belong to another layout', () => {
        expect(getResizedTableWidth({key: 'k', widths: [50], resized: true}, null)).toBeUndefined();
    });
});

describe('toLogicalArrowKey', () => {
    it('passes keys through in the normal layout', () => {
        expect(toLogicalArrowKey('ArrowDown', false)).toBe('ArrowDown');
        expect(toLogicalArrowKey('ArrowLeft', false)).toBe('ArrowLeft');
    });

    it('swaps the axes when transposed', () => {
        expect(toLogicalArrowKey('ArrowUp', true)).toBe('ArrowLeft');
        expect(toLogicalArrowKey('ArrowDown', true)).toBe('ArrowRight');
        expect(toLogicalArrowKey('ArrowLeft', true)).toBe('ArrowUp');
        expect(toLogicalArrowKey('ArrowRight', true)).toBe('ArrowDown');
    });
});

describe('navigateCell', () => {
    const from = {rowIndex: 5, colIndex: 2};
    const nav = (key: string, transposed = false, pos = from) =>
        navigateCell(key, pos, 10, 4, 3, transposed);

    it('moves one cell with the arrows', () => {
        expect(nav('ArrowDown')).toEqual({rowIndex: 6, colIndex: 2});
        expect(nav('ArrowRight')).toEqual({rowIndex: 5, colIndex: 3});
        expect(nav('ArrowDown', true)).toEqual({rowIndex: 5, colIndex: 3});
        expect(nav('ArrowRight', true)).toEqual({rowIndex: 6, colIndex: 2});
    });

    it('jumps along the visual row with Home/End', () => {
        expect(nav('Home')).toEqual({rowIndex: 5, colIndex: 0});
        expect(nav('End')).toEqual({rowIndex: 5, colIndex: 3});
        // Transposed, a visual row is one field across all records.
        expect(nav('Home', true)).toEqual({rowIndex: 0, colIndex: 2});
        expect(nav('End', true)).toEqual({rowIndex: 9, colIndex: 2});
    });

    it('pages along the visual column, clamped', () => {
        expect(nav('PageDown')).toEqual({rowIndex: 8, colIndex: 2});
        expect(nav('PageUp')).toEqual({rowIndex: 2, colIndex: 2});
        expect(nav('PageDown', false, {rowIndex: 8, colIndex: 2})).toEqual({
            rowIndex: 9,
            colIndex: 2,
        });
        expect(nav('PageDown', true)).toEqual({rowIndex: 5, colIndex: 3});
        expect(nav('PageUp', true)).toEqual({rowIndex: 5, colIndex: 0});
    });

    it('clamps at the grid edges', () => {
        expect(nav('ArrowUp', false, {rowIndex: 0, colIndex: 0})).toEqual({
            rowIndex: 0,
            colIndex: 0,
        });
        expect(nav('ArrowRight', true, {rowIndex: 9, colIndex: 0})).toEqual({
            rowIndex: 9,
            colIndex: 0,
        });
    });

    it('ignores keys that do not navigate', () => {
        expect(nav('Enter')).toBeNull();
        expect(nav('a', true)).toBeNull();
    });
});

describe('canSelectEditorText', () => {
    it('accepts a textarea and a text input', () => {
        expect(canSelectEditorText(document.createElement('textarea'))).toBe(true);
        expect(canSelectEditorText(document.createElement('input'))).toBe(true);
        const password = document.createElement('input');
        password.type = 'password';
        expect(canSelectEditorText(password)).toBe(true);
    });

    it('refuses the inputs that have no selectable text', () => {
        const number = document.createElement('input');
        number.type = 'number';
        expect(canSelectEditorText(number)).toBe(false);
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        expect(canSelectEditorText(checkbox)).toBe(false);
        expect(canSelectEditorText(document.createElement('div'))).toBe(false);
        expect(canSelectEditorText(null)).toBe(false);
    });
});

describe('focusEditorInput', () => {
    const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve(null)));

    it('focuses an input that is already mounted', () => {
        const input = document.createElement('input');
        document.body.appendChild(input);
        focusEditorInput(() => input);
        expect(document.activeElement).toBe(input);
        input.remove();
    });

    it('waits for a virtualized input that mounts later', async () => {
        const input = document.createElement('input');
        document.body.appendChild(input);
        let mounted = false;
        focusEditorInput(() => (mounted ? input : null));
        expect(document.activeElement).not.toBe(input);

        mounted = true;
        await nextFrame();
        await nextFrame();
        expect(document.activeElement).toBe(input);
        input.remove();
    });

    it('stops waiting when the editor is closed', async () => {
        const input = document.createElement('input');
        document.body.appendChild(input);
        const cancel = focusEditorInput(() => null);
        cancel();
        await nextFrame();
        await nextFrame();
        expect(document.activeElement).not.toBe(input);
        input.remove();
    });

    it('gives up after the frame budget', async () => {
        const onGiveUp = vi.fn();
        focusEditorInput(() => null, {maxFrames: 2, maxWaitMs: 60_000, onGiveUp});
        await nextFrame();
        await nextFrame();
        await nextFrame();
        expect(onGiveUp).toHaveBeenCalledTimes(1);
    });

    it('gives up when the input does not mount in time', async () => {
        const onGiveUp = vi.fn();
        // The frames are plentiful, but the wait is over: a backgrounded tab
        // must not leave the editor open without a focused input.
        focusEditorInput(() => null, {maxFrames: 100, maxWaitMs: 10, onGiveUp});
        await nextFrame();
        await nextFrame();
        expect(onGiveUp).toHaveBeenCalledTimes(1);
    });

    it('selects the whole value when the editor asks for it', () => {
        const input = document.createElement('textarea');
        input.value = 'Alice';
        document.body.appendChild(input);
        focusEditorInput(() => input, {selection: 'all'});
        expect(input.selectionStart).toBe(0);
        expect(input.selectionEnd).toBe('Alice'.length);
        input.remove();
    });

    it('puts the caret behind the value when the editor asks for it', () => {
        const input = document.createElement('input');
        input.value = 'Alice';
        document.body.appendChild(input);
        focusEditorInput(() => input, {selection: 'end'});
        expect(input.selectionStart).toBe('Alice'.length);
        expect(input.selectionEnd).toBe('Alice'.length);
        input.remove();
    });

    it('leaves the text alone when the editor asks for it', () => {
        const input = document.createElement('textarea');
        input.value = 'Alice';
        document.body.appendChild(input);
        focusEditorInput(() => input, {selection: 'none'});
        // The value is not selected, so typing appends to it instead of
        // replacing it — the behaviour Enter and F2 keep.
        expect(input.selectionStart === 0 && input.selectionEnd === 'Alice'.length).toBe(false);
        input.remove();
    });

    it('does not select an input that has no selectable text', () => {
        const input = document.createElement('input');
        input.type = 'number';
        input.value = '42';
        document.body.appendChild(input);
        expect(() => focusEditorInput(() => input, {selection: 'all'})).not.toThrow();
        expect(document.activeElement).toBe(input);
        input.remove();
    });
});

describe('summarizeSelection', () => {
    it('returns the count for an empty selection', () => {
        expect(summarizeSelection([])).toEqual({
            count: 0,
            nullCount: 0,
            sum: null,
            average: null,
            minimum: null,
            maximum: null,
        });
    });

    it('summarizes one numeric cell', () => {
        expect(summarizeSelection([42])).toEqual({
            count: 1,
            nullCount: 0,
            sum: '42',
            average: '42',
            minimum: '42',
            maximum: '42',
        });
    });

    it('handles integers, decimals, negative values, and numeric strings', () => {
        expect(summarizeSelection([1, 2, 3])).toMatchObject({
            sum: '6',
            average: '2',
            minimum: '1',
            maximum: '3',
        });
        expect(summarizeSelection([1.25, 2.75])).toMatchObject({
            sum: '4',
            average: '2',
            minimum: '1.25',
            maximum: '2.75',
        });
        expect(summarizeSelection([-10, -2, 5])).toMatchObject({
            sum: '-7',
            average: '-2.333333333333',
            minimum: '-10',
            maximum: '5',
        });
        expect(summarizeSelection(['10', '20.5'])).toMatchObject({
            sum: '30.5',
            average: '15.25',
            minimum: '10',
            maximum: '20.5',
        });
    });

    it('uses text metadata to exclude numeric-looking strings without losing DECIMAL precision', () => {
        expect(
            summarizeSelection(
                ['00123', '90210', '9007199254740993.25', '0.75', 2n],
                ['TEXT', 'VARCHAR(10)', 'DECIMAL(30,2)', 'NUMERIC', 'BIGINT'],
            ),
        ).toEqual({
            count: 5,
            nullCount: 0,
            sum: '9007199254740996',
            average: '3002399751580332',
            minimum: '0.75',
            maximum: '9007199254740993.25',
        });
        expect(summarizeSelection(['00123', '90210'])?.sum).toBe('90333');
    });

    it('excludes null, undefined, blank, text, boolean, and unsupported values', () => {
        expect(
            summarizeSelection([null, undefined, '', '   ', 'abc', true, false, {}, 4]),
        ).toMatchObject({
            count: 9,
            nullCount: 1,
            sum: '4',
            average: '4',
            minimum: '4',
            maximum: '4',
        });
        expect(summarizeSelection([null, undefined, 'text', true])).toEqual({
            count: 4,
            nullCount: 1,
            sum: null,
            average: null,
            minimum: null,
            maximum: null,
        });
    });

    it('counts only actual null values', () => {
        expect(summarizeSelection([null, '', 'NULL', 0])).toEqual({
            count: 4,
            nullCount: 1,
            sum: '0',
            average: '0',
            minimum: '0',
            maximum: '0',
        });
    });

    it('excludes placeholder cells from the null count without changing other aggregates', () => {
        expect(summarizeSelection([null, null, 4], undefined, new Set([0]))).toEqual({
            count: 3,
            nullCount: 1,
            sum: '4',
            average: '4',
            minimum: '4',
            maximum: '4',
        });
        expect(summarizeSelection([null, null], undefined, new Set([0, 1]))).toEqual({
            count: 2,
            nullCount: 0,
            sum: null,
            average: null,
            minimum: null,
            maximum: null,
        });
    });

    it('keeps the null count for text columns and all-null selections', () => {
        expect(summarizeSelection(['abc', 'NULL', null], ['TEXT', 'TEXT', 'TEXT'])).toEqual({
            count: 3,
            nullCount: 1,
            sum: null,
            average: null,
            minimum: null,
            maximum: null,
        });
        expect(summarizeSelection([null, null])).toEqual({
            count: 2,
            nullCount: 2,
            sum: null,
            average: null,
            minimum: null,
            maximum: null,
        });
    });

    it('supports BigInt and integers beyond Number.MAX_SAFE_INTEGER exactly', () => {
        expect(summarizeSelection([9007199254740992n, 9007199254740993n])).toMatchObject({
            sum: '18014398509481985',
            average: '9007199254740992.5',
            minimum: '9007199254740992',
            maximum: '9007199254740993',
        });
        expect(summarizeSelection(['9007199254740992', '9007199254740994'])?.sum).toBe(
            '18014398509481986',
        );
    });

    it('suppresses overlong numeric strings with missing or numeric metadata', () => {
        const overlong = '9'.repeat(MAX_SELECTION_SUMMARY_VALUE_LENGTH + 1);
        expect(summarizeSelection([overlong, '1'])).toBeNull();
        expect(summarizeSelection([overlong, '1'], ['NUMERIC', 'INTEGER'])).toBeNull();
    });

    it('suppresses a BigInt whose decimal representation exceeds the per-value limit', () => {
        const overlong = 10n ** BigInt(MAX_SELECTION_SUMMARY_VALUE_LENGTH);
        expect(summarizeSelection([overlong, 1])).toBeNull();
    });

    it('preserves exact aggregation for a large numeric string within the per-value limit', () => {
        const large = '9'.repeat(MAX_SELECTION_SUMMARY_VALUE_LENGTH);
        const summary = summarizeSelection([large, '1']);
        expect(summary?.sum).toBe((BigInt(large) + 1n).toString());
    });

    it('suppresses the entire summary when cumulative numeric input exceeds its budget', () => {
        const supportedValue = '7'.repeat(MAX_SELECTION_SUMMARY_VALUE_LENGTH);
        const values = Array.from(
            {
                length:
                    Math.floor(MAX_SELECTION_SUMMARY_PARSE_CHARACTERS / supportedValue.length) + 1,
            },
            () => supportedValue,
        );

        expect(values.every((value) => value.length <= MAX_SELECTION_SUMMARY_VALUE_LENGTH)).toBe(
            true,
        );
        expect(summarizeSelection(values)).toBeNull();
    });

    it('does not charge known text columns against the numeric parsing budget', () => {
        const longText = 'x'.repeat(MAX_SELECTION_SUMMARY_PARSE_CHARACTERS + 1);
        expect(summarizeSelection([longText, '2'], ['TEXT', 'INTEGER'])).toMatchObject({
            count: 2,
            sum: '2',
            average: '2',
            minimum: '2',
            maximum: '2',
        });
    });

    it('mixes BigInt, decimal, and exponent values without precision loss', () => {
        expect(summarizeSelection([9007199254740993n, 0.125, '1.25e2', '1e-2'])).toEqual({
            count: 4,
            nullCount: 0,
            sum: '9007199254741118.135',
            average: '2251799813685279.53375',
            minimum: '0.01',
            maximum: '9007199254740993',
        });
    });

    it('handles large negative integers and decimal scaling', () => {
        expect(summarizeSelection([-9007199254740993n, '-9007199254740994', 1.5])).toEqual({
            count: 3,
            nullCount: 0,
            sum: '-18014398509481985.5',
            average: '-6004799503160661.833333333333',
            minimum: '-9007199254740994',
            maximum: '1.5',
        });
    });

    it('rounds negative averages away from zero and normalizes negative zero', () => {
        expect(summarizeSelection([-0.0000000000005])).toMatchObject({
            average: '-0.000000000001',
        });
        expect(summarizeSelection([-0.0000000000004])).toMatchObject({
            average: '0',
        });
    });

    it('supports common exponent notation and rejects impractical exponents', () => {
        expect(summarizeSelection(['1.25e2', '5e-1', '2e3'])).toMatchObject({
            sum: '2125.5',
            average: '708.5',
            minimum: '0.5',
            maximum: '2000',
        });
        expect(summarizeSelection(['1e10001', 1])).toMatchObject({
            count: 2,
            sum: '1',
            average: '1',
            minimum: '1',
            maximum: '1',
        });
    });

    it('bounds exponent and ordinary fractional scales at 1000 places', () => {
        const smallest = `0.${'0'.repeat(999)}1`;
        const tooSmall = `0.${'0'.repeat(1000)}1`;
        expect(summarizeSelection(['1e-1000', 0])).toMatchObject({
            count: 2,
            sum: smallest,
            minimum: '0',
            maximum: smallest,
        });
        expect(summarizeSelection([smallest, 0])?.sum).toBe(smallest);
        expect(summarizeSelection(['1e-1001', tooSmall, 2])).toMatchObject({
            count: 3,
            sum: '2',
            average: '2',
            minimum: '2',
            maximum: '2',
        });
        expect(summarizeSelection(['1e1000'])?.sum).toBe(`1${'0'.repeat(1000)}`);
        expect(summarizeSelection(['1e1001', 3])?.sum).toBe('3');
    });

    it('rejects NaN and infinite numbers', () => {
        expect(summarizeSelection([NaN, Infinity, -Infinity, 1])).toMatchObject({
            count: 4,
            sum: '1',
            average: '1',
            minimum: '1',
            maximum: '1',
        });
    });

    it('formats decimal averages consistently', () => {
        expect(summarizeSelection([1, 2])).toMatchObject({average: '1.5'});
        expect(summarizeSelection([1, 1, 1, 2])).toMatchObject({average: '1.25'});
        expect(summarizeSelection([1, 2, 3, 4, 5, 6])).toMatchObject({
            average: '3.5',
        });
    });

    it('does not mutate the input array', () => {
        const values: unknown[] = [3, 1, 2];
        const copy = [...values];
        summarizeSelection(values);
        expect(values).toEqual(copy);
    });
});

describe('countSelectionSummaryCandidateCells', () => {
    it('counts overlapping ranges, rows, and columns once', () => {
        expect(
            countSelectionSummaryCandidateCells({
                rowCount: 4,
                columnCount: 3,
                visibleColumnIndices: [0, 1, 2],
                hiddenColumnIndices: new Set(),
                selectedRowIndices: new Set([1, 3]),
                selectedColumnIndices: new Set([1, 2]),
                cellRange: {minRow: 1, maxRow: 2, minCol: 0, maxCol: 1},
            }),
        ).toBe(11);
    });

    it('excludes hidden columns and saturates at the summary work budget', () => {
        const hiddenColumnRangeCount = countSelectionSummaryCandidateCells({
            rowCount: 2,
            columnCount: 3,
            visibleColumnIndices: [0, 2],
            hiddenColumnIndices: new Set([1]),
            selectedRowIndices: new Set(),
            selectedColumnIndices: new Set([1]),
            cellRange: {minRow: 0, maxRow: 1, minCol: 0, maxCol: 2},
        });
        expect(hiddenColumnRangeCount).toBe(4);

        const underBudget = countSelectionSummaryCandidateCells({
            rowCount: MAX_SELECTION_SUMMARY_CELLS,
            columnCount: 1,
            visibleColumnIndices: [0],
            hiddenColumnIndices: new Set(),
            selectedRowIndices: new Set(),
            selectedColumnIndices: new Set([0]),
            cellRange: null,
        });
        const overBudget = countSelectionSummaryCandidateCells({
            rowCount: MAX_SELECTION_SUMMARY_CELLS + 1,
            columnCount: 1,
            visibleColumnIndices: [0],
            hiddenColumnIndices: new Set(),
            selectedRowIndices: new Set(),
            selectedColumnIndices: new Set([0]),
            cellRange: null,
        });

        expect(underBudget).toBe(MAX_SELECTION_SUMMARY_CELLS);
        expect(overBudget).toBe(MAX_SELECTION_SUMMARY_CELLS + 1);
    });
});

describe('integer date/time display (#693)', () => {
    // Expected text comes from local Date parts, so the tests pass in any time zone.
    const local = new Date(2024, 0, 15, 10, 30, 45);
    const ms = local.getTime();

    describe('formatEpochDateTime', () => {
        it('reads integers below the threshold as seconds', () => {
            expect(formatEpochDateTime(ms / 1000)).toBe('2024-01-15 10:30:45');
        });

        it('reads integers at or above the threshold as milliseconds', () => {
            expect(formatEpochDateTime(ms)).toBe('2024-01-15 10:30:45');
            const atThreshold = new Date(EPOCH_MILLISECONDS_THRESHOLD);
            expect(formatEpochDateTime(EPOCH_MILLISECONDS_THRESHOLD)).toBe(
                formatEpochDateTime(Math.floor(atThreshold.getTime() / 1000)),
            );
        });

        it('pads months, days and times to two digits', () => {
            const early = new Date(2001, 1, 3, 4, 5, 6).getTime();
            expect(formatEpochDateTime(early / 1000)).toBe('2001-02-03 04:05:06');
        });

        it('accepts integers sent as strings of digits', () => {
            expect(formatEpochDateTime(String(ms / 1000))).toBe('2024-01-15 10:30:45');
        });

        it('formats negative integers as times before 1970', () => {
            const before = new Date(1960, 5, 1, 12, 0, 0).getTime();
            expect(formatEpochDateTime(before / 1000)).toBe('1960-06-01 12:00:00');
            expect(formatEpochDateTime(-EPOCH_MILLISECONDS_THRESHOLD)).toMatch(
                /^1966-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/,
            );
        });

        it('puts the sign of a year before year 0 in front of the padded year', () => {
            const date = new Date(2000, 0, 15, 12, 0, 0);
            date.setFullYear(-1);
            expect(formatEpochDateTime(date.getTime())).toBe('-0001-01-15 12:00:00');
        });

        it('returns null for null and undefined', () => {
            expect(formatEpochDateTime(null)).toBeNull();
            expect(formatEpochDateTime(undefined)).toBeNull();
        });

        it('returns null for values that are not integers', () => {
            expect(formatEpochDateTime(1.5)).toBeNull();
            expect(formatEpochDateTime('1.5')).toBeNull();
            expect(formatEpochDateTime('2024-01-15')).toBeNull();
            expect(formatEpochDateTime('')).toBeNull();
            expect(formatEpochDateTime(true)).toBeNull();
            expect(formatEpochDateTime({})).toBeNull();
            expect(formatEpochDateTime(Number.NaN)).toBeNull();
            expect(formatEpochDateTime(Number.MAX_SAFE_INTEGER + 2)).toBeNull();
        });

        it('returns null outside the Date range', () => {
            expect(formatEpochDateTime(9e15)).toBeNull();
        });
    });

    describe('toSafeInteger', () => {
        it('returns safe integers from numbers and digit strings', () => {
            expect(toSafeInteger(42)).toBe(42);
            expect(toSafeInteger(-7)).toBe(-7);
            expect(toSafeInteger('123')).toBe(123);
            expect(toSafeInteger('-123')).toBe(-123);
        });

        it('returns null for other values', () => {
            expect(toSafeInteger(4.2)).toBeNull();
            expect(toSafeInteger(' 1')).toBeNull();
            expect(toSafeInteger('99999999999999999999')).toBeNull();
            expect(toSafeInteger(null)).toBeNull();
        });
    });

    describe('hasOnlyIntegerValues', () => {
        it('is true when every non-null value is an integer', () => {
            expect(hasOnlyIntegerValues([1, null, '2', undefined])).toBe(true);
        });

        it('is false with a non-integer value or no value', () => {
            expect(hasOnlyIntegerValues([1, 2.5])).toBe(false);
            expect(hasOnlyIntegerValues([1, 'abc'])).toBe(false);
            expect(hasOnlyIntegerValues([null, null])).toBe(false);
            expect(hasOnlyIntegerValues([])).toBe(false);
        });
    });

    describe('isIntegerColumnType', () => {
        it.each([
            'INTEGER',
            'int',
            'INT(11) UNSIGNED',
            'bigint',
            'smallint',
            'tinyint(1)',
            'mediumint',
            'int4',
            'int8',
            'serial',
            'bigserial',
            'UInt64',
            'BIG INT',
            'UNSIGNED BIG INT',
            'unsigned integer',
        ])('accepts %s', (type) => {
            expect(isIntegerColumnType(type)).toBe(true);
        });

        it.each(['interval', 'point', 'numeric(10,2)', 'real', 'text', 'timestamp', ''])(
            'rejects %s',
            (type) => {
                expect(isIntegerColumnType(type)).toBe(false);
            },
        );

        it('rejects a missing type', () => {
            expect(isIntegerColumnType(undefined)).toBe(false);
        });
    });
});
