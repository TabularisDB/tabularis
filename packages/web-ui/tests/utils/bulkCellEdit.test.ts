import {describe, expect, it} from 'vitest';
import {
    canStageRows,
    coerceTypedValue,
    isTypedEditUnsupportedColumn,
    planBulkEdit,
    planTypedEdit,
    resolveEditSelection,
    resolveTypeEditTarget,
    type EditSelection,
    type GridSelectionState,
    type TypeEditSelectionState,
} from '@/utils/bulkCellEdit';
import {USE_DEFAULT_SENTINEL} from '@/utils/dataGrid';

const grid = (rows: unknown[][]) => (rowIndex: number, colIndex: number) =>
    rows[rowIndex][colIndex];

describe('bulkCellEdit', () => {
    describe('resolveEditSelection', () => {
        const base = {
            cellRange: null,
            selectedColIndices: new Set<number>(),
            selectedRowIndices: new Set<number>(),
            rowCount: 4,
            columnCount: 3,
            excludedRowSelectionCols: new Set<number>(),
        };

        it('uses the cell range when the clicked cell is inside it', () => {
            expect(
                resolveEditSelection(
                    {rowIndex: 2, colIndex: 1},
                    {...base, cellRange: {minRow: 1, maxRow: 3, minCol: 1, maxCol: 2}},
                ),
            ).toEqual({rows: [1, 2, 3], cols: [1, 2]});
        });

        it('ignores a cell range that does not contain the clicked cell', () => {
            expect(
                resolveEditSelection(
                    {rowIndex: 0, colIndex: 0},
                    {...base, cellRange: {minRow: 1, maxRow: 3, minCol: 1, maxCol: 2}},
                ),
            ).toEqual({rows: [0], cols: [0]});
        });

        it('uses every row of the selected columns, in column order', () => {
            expect(
                resolveEditSelection(
                    {rowIndex: 1, colIndex: 2},
                    {...base, selectedColIndices: new Set([2, 0])},
                ),
            ).toEqual({rows: [0, 1, 2, 3], cols: [0, 2]});
        });

        it('uses the selected rows without the excluded (key) columns', () => {
            expect(
                resolveEditSelection(
                    {rowIndex: 3, colIndex: 1},
                    {
                        ...base,
                        selectedRowIndices: new Set([3, 1]),
                        excludedRowSelectionCols: new Set([0]),
                    },
                ),
            ).toEqual({rows: [1, 3], cols: [1, 2]});
        });

        it('falls back to the clicked cell', () => {
            expect(
                resolveEditSelection(
                    {rowIndex: 1, colIndex: 1},
                    {...base, selectedRowIndices: new Set([0])},
                ),
            ).toEqual({rows: [1], cols: [1]});
        });
    });

    describe('planBulkEdit', () => {
        const all = (rows: number, cols: number): EditSelection => ({
            rows: Array.from({length: rows}, (_, i) => i),
            cols: Array.from({length: cols}, (_, i) => i),
        });

        it('fill down copies the first selected cell of each column below it', () => {
            const valueAt = grid([
                ['a', 1],
                [null, 2],
                ['a', null],
                ['c', 4],
            ]);
            expect(planBulkEdit({kind: 'fillDown'}, all(4, 2), valueAt)).toEqual([
                {rowIndex: 1, colIndex: 0, value: 'a'},
                {rowIndex: 3, colIndex: 0, value: 'a'},
                {rowIndex: 1, colIndex: 1, value: 1},
                {rowIndex: 2, colIndex: 1, value: 1},
                {rowIndex: 3, colIndex: 1, value: 1},
            ]);
        });

        it('fill down starts from the first row of the selection, not of the grid', () => {
            const valueAt = grid([['x'], ['y'], ['z']]);
            expect(planBulkEdit({kind: 'fillDown'}, {rows: [1, 2], cols: [0]}, valueAt)).toEqual([
                {rowIndex: 2, colIndex: 0, value: 'y'},
            ]);
        });

        it('fill down copies a NULL first cell as NULL', () => {
            const valueAt = grid([[null], ['b']]);
            expect(planBulkEdit({kind: 'fillDown'}, all(2, 1), valueAt)).toEqual([
                {rowIndex: 1, colIndex: 0, value: null},
            ]);
        });

        it('set value writes every cell that does not already hold it', () => {
            const valueAt = grid([
                ['n/a', 5],
                ['x', 'n/a'],
            ]);
            expect(planBulkEdit({kind: 'setValue', value: 'n/a'}, all(2, 2), valueAt)).toEqual([
                {rowIndex: 1, colIndex: 0, value: 'n/a'},
                {rowIndex: 0, colIndex: 1, value: 'n/a'},
            ]);
        });

        it('set NULL skips cells that are already NULL', () => {
            const valueAt = grid([[null], [0], ['']]);
            expect(planBulkEdit({kind: 'setValue', value: null}, all(3, 1), valueAt)).toEqual([
                {rowIndex: 1, colIndex: 0, value: null},
                {rowIndex: 2, colIndex: 0, value: null},
            ]);
        });

        it('trim removes surrounding whitespace from text only', () => {
            const valueAt = grid([
                ['  Rome ', 42],
                ['\tMilan\n', true],
                ['Turin', null],
                [' ', {a: ' b '}],
            ]);
            expect(planBulkEdit({kind: 'trim'}, all(4, 2), valueAt)).toEqual([
                {rowIndex: 0, colIndex: 0, value: 'Rome'},
                {rowIndex: 1, colIndex: 0, value: 'Milan'},
                {rowIndex: 3, colIndex: 0, value: ''},
            ]);
        });

        it('upper and lower case change text and leave numbers and NULL alone', () => {
            const valueAt = grid([
                ['Rome', 7, null],
                ['ROME', 8.5, 'ok'],
            ]);
            expect(planBulkEdit({kind: 'changeCase', mode: 'upper'}, all(2, 3), valueAt)).toEqual([
                {rowIndex: 0, colIndex: 0, value: 'ROME'},
                {rowIndex: 1, colIndex: 2, value: 'OK'},
            ]);
            expect(planBulkEdit({kind: 'changeCase', mode: 'lower'}, all(2, 3), valueAt)).toEqual([
                {rowIndex: 0, colIndex: 0, value: 'rome'},
                {rowIndex: 1, colIndex: 0, value: 'rome'},
            ]);
        });

        it('title case capitalizes the first letter of each word and lowers the rest', () => {
            const valueAt = grid([
                ['new YORK city'],
                ['élan   vital'],
                ['Already Title'],
                ["o'neil-smith"],
            ]);
            expect(planBulkEdit({kind: 'changeCase', mode: 'title'}, all(4, 1), valueAt)).toEqual([
                {rowIndex: 0, colIndex: 0, value: 'New York City'},
                {rowIndex: 1, colIndex: 0, value: 'Élan   Vital'},
                {rowIndex: 3, colIndex: 0, value: "O'neil-smith"},
            ]);
        });

        it('text transforms leave BLOB wire values and the DEFAULT marker alone', () => {
            const valueAt = grid([['BLOB:3:image/png:AAEC '], [USE_DEFAULT_SENTINEL]]);
            expect(planBulkEdit({kind: 'trim'}, all(2, 1), valueAt)).toEqual([]);
            expect(planBulkEdit({kind: 'changeCase', mode: 'lower'}, all(2, 1), valueAt)).toEqual(
                [],
            );
        });
    });

    describe('resolveTypeEditTarget', () => {
        // The typed scope never needs the row-selection exclusion: a selected
        // row is not a scope for a typed value.
        const base: TypeEditSelectionState = {
            cellRange: null,
            selectedColIndices: new Set<number>(),
            selectedRowIndices: new Set<number>(),
            rowCount: 4,
            columnCount: 3,
        };

        it('needs a cell or a selection to anchor the editor in', () => {
            expect(resolveTypeEditTarget(null, base)).toBeNull();
        });

        it('edits the cell range that holds the focused cell', () => {
            expect(
                resolveTypeEditTarget(
                    {rowIndex: 1, colIndex: 1},
                    {...base, cellRange: {minRow: 1, maxRow: 3, minCol: 1, maxCol: 2}},
                ),
            ).toEqual({
                selection: {rows: [1, 2, 3], cols: [1, 2]},
                anchor: {rowIndex: 1, colIndex: 1},
            });
        });

        it('ignores a cell range that does not hold the focused cell', () => {
            expect(
                resolveTypeEditTarget(
                    {rowIndex: 0, colIndex: 0},
                    {...base, cellRange: {minRow: 1, maxRow: 3, minCol: 1, maxCol: 2}},
                ),
            ).toEqual({
                selection: {rows: [0], cols: [0]},
                anchor: {rowIndex: 0, colIndex: 0},
            });
        });

        it('edits the selected column that holds the focused cell', () => {
            expect(
                resolveTypeEditTarget(
                    {rowIndex: 2, colIndex: 1},
                    {...base, selectedColIndices: new Set([1])},
                ),
            ).toEqual({
                selection: {rows: [0, 1, 2, 3], cols: [1]},
                anchor: {rowIndex: 2, colIndex: 1},
            });
        });

        it('ignores a column selection that does not hold the focused cell', () => {
            expect(
                resolveTypeEditTarget(
                    {rowIndex: 2, colIndex: 0},
                    {...base, selectedColIndices: new Set([1])},
                ),
            ).toEqual({
                selection: {rows: [2], cols: [0]},
                anchor: {rowIndex: 2, colIndex: 0},
            });
        });

        it('never fans a typed value out over the columns of a selected row', () => {
            expect(
                resolveTypeEditTarget(
                    {rowIndex: 2, colIndex: 1},
                    {...base, selectedRowIndices: new Set([1, 2])},
                ),
            ).toEqual({
                selection: {rows: [2], cols: [1]},
                anchor: {rowIndex: 2, colIndex: 1},
            });
        });

        it('edits the focused cell alone when nothing is selected', () => {
            expect(resolveTypeEditTarget({rowIndex: 1, colIndex: 2}, base)).toEqual({
                selection: {rows: [1], cols: [2]},
                anchor: {rowIndex: 1, colIndex: 2},
            });
        });

        it('takes the column selection as the scope when no cell has the focus', () => {
            expect(
                resolveTypeEditTarget(
                    null,
                    {...base, selectedColIndices: new Set([1])},
                    {fallbackRowIndex: 2},
                ),
            ).toEqual({
                selection: {rows: [0, 1, 2, 3], cols: [1]},
                anchor: {rowIndex: 2, colIndex: 1},
            });
        });

        it('never writes into a hidden column', () => {
            expect(
                resolveTypeEditTarget(
                    {rowIndex: 1, colIndex: 0},
                    {...base, cellRange: {minRow: 0, maxRow: 2, minCol: 0, maxCol: 2}},
                    {hiddenCols: new Set([0])},
                ),
            ).toEqual({
                selection: {rows: [0, 1, 2], cols: [1, 2]},
                anchor: {rowIndex: 1, colIndex: 1},
            });
        });

        it('gives up when every target column is hidden', () => {
            expect(
                resolveTypeEditTarget(
                    {rowIndex: 1, colIndex: 0},
                    {...base, selectedColIndices: new Set([0])},
                    {hiddenCols: new Set([0])},
                ),
            ).toBeNull();
        });
    });

    describe('coerceTypedValue', () => {
        it('reads a boolean column and keeps the wire form of the cell', () => {
            expect(coerceTypedValue('1', {isBoolean: true}, true)).toEqual({
                ok: true,
                value: true,
            });
            expect(coerceTypedValue('0', {isBoolean: true}, false)).toEqual({
                ok: true,
                value: false,
            });
            expect(coerceTypedValue('true', {isBoolean: true}, 'true')).toEqual({
                ok: true,
                value: 'true',
            });
            expect(coerceTypedValue('1', {isBoolean: true}, 1)).toEqual({ok: true, value: 1});
        });

        it('refuses a text that is not a boolean', () => {
            expect(coerceTypedValue('maybe', {isBoolean: true}, true)).toEqual({ok: false});
            expect(coerceTypedValue('', {isBoolean: true}, true)).toEqual({ok: false});
        });

        it('reads an integer column as a number', () => {
            expect(coerceTypedValue('42', {colType: 'integer'}, 0)).toEqual({
                ok: true,
                value: 42,
            });
            expect(coerceTypedValue('-7', {colType: 'bigint'}, 0)).toEqual({
                ok: true,
                value: -7,
            });
        });

        it('refuses a text that is not an integer', () => {
            expect(coerceTypedValue('4.5', {colType: 'integer'}, 0)).toEqual({ok: false});
            expect(coerceTypedValue('abc', {colType: 'integer'}, 0)).toEqual({ok: false});
            expect(coerceTypedValue('', {colType: 'integer'}, 0)).toEqual({ok: false});
        });

        it('keeps an integer beyond the safe range as text', () => {
            expect(coerceTypedValue('9007199254740993', {colType: 'bigint'}, 0)).toEqual({
                ok: true,
                value: '9007199254740993',
            });
        });

        it('reads a numeric column and keeps a value that would lose precision as text', () => {
            expect(coerceTypedValue('1.5', {colType: 'numeric(10,2)'}, 0)).toEqual({
                ok: true,
                value: 1.5,
            });
            expect(coerceTypedValue('1.50', {colType: 'numeric(10,2)'}, 0)).toEqual({
                ok: true,
                value: '1.50',
            });
            expect(coerceTypedValue('abc', {colType: 'double precision'}, 0)).toEqual({
                ok: false,
            });
        });

        it('takes the text as typed for every other column', () => {
            expect(coerceTypedValue('42', {colType: 'character varying(255)'}, 'x')).toEqual({
                ok: true,
                value: '42',
            });
            expect(coerceTypedValue('42', {}, undefined)).toEqual({ok: true, value: '42'});
        });

        it('accepts only a valid JSON document in a JSON column', () => {
            expect(coerceTypedValue('{"a": 1}', {colType: 'json'}, null)).toEqual({
                ok: true,
                value: '{"a": 1}',
            });
            expect(coerceTypedValue('[1, 2]', {colType: 'jsonb'}, null)).toEqual({
                ok: true,
                value: '[1, 2]',
            });
            expect(coerceTypedValue('{"a": ', {colType: 'json'}, null)).toEqual({ok: false});
            expect(coerceTypedValue('not json', {colType: 'json'}, null)).toEqual({ok: false});
        });

        it('accepts only an allowed value in an ENUM column', () => {
            const colType = "enum('pending','approved')";
            expect(coerceTypedValue('approved', {colType}, null)).toEqual({
                ok: true,
                value: 'approved',
            });
            expect(coerceTypedValue('rejected', {colType}, null)).toEqual({ok: false});
        });

        it('accepts only allowed members in a SET column', () => {
            const colType = "set('news','sport','tech')";
            expect(coerceTypedValue('news,sport', {colType}, null)).toEqual({
                ok: true,
                value: 'news,sport',
            });
            expect(coerceTypedValue('news,unknown', {colType}, null)).toEqual({ok: false});
        });

        it('matches the ENUM member as it was typed, spaces included', () => {
            // A member may carry spaces of its own, so the text is matched
            // before it is trimmed: trimming it first would match a
            // different member, or none at all.
            const colType = "enum(' pending','pending')";
            expect(coerceTypedValue(' pending', {colType}, null)).toEqual({
                ok: true,
                value: ' pending',
            });
            expect(coerceTypedValue('pending', {colType}, null)).toEqual({
                ok: true,
                value: 'pending',
            });
        });

        it('accepts an ENUM member that carries spaces of its own', () => {
            const colType = "enum(' pending')";
            expect(coerceTypedValue(' pending', {colType}, null)).toEqual({
                ok: true,
                value: ' pending',
            });
        });

        it('keeps trimming the text of an ENUM without a member with spaces', () => {
            const colType = "enum('pending')";
            expect(coerceTypedValue(' pending', {colType}, null)).toEqual({
                ok: true,
                value: 'pending',
            });
        });

        it('keeps the SET members as they were typed, spaces included', () => {
            const colType = "set(' pending','done')";
            expect(coerceTypedValue(' pending', {colType}, null)).toEqual({
                ok: true,
                value: ' pending',
            });
            expect(coerceTypedValue(' pending,done', {colType}, null)).toEqual({
                ok: true,
                value: ' pending,done',
            });
        });

        it('reads a geometry column as a WKT value', () => {
            expect(coerceTypedValue('POINT(1 2)', {colType: 'geometry'}, null)).toEqual({
                ok: true,
                value: 'POINT(1 2)',
            });
            expect(
                coerceTypedValue('POLYGON((0 0,1 0,1 1,0 0))', {colType: 'geometry'}, null),
            ).toEqual({
                ok: true,
                value: 'POLYGON((0 0,1 0,1 1,0 0))',
            });
        });

        it('gives a geometry value the form the drivers write', () => {
            expect(coerceTypedValue('point( 1 2 )', {colType: 'point'}, null)).toEqual({
                ok: true,
                value: 'POINT(1 2)',
            });
        });

        it.each([
            ['a text that is not a geometry', 'hello'],
            ['a malformed value', 'POINT(1 2'],
            ['an empty geometry', 'POINT EMPTY'],
            ['a dimension', 'POINT Z (1 2 3)'],
            ['an SRID', 'SRID=4326;POINT(1 2)'],
            ['a SQL function', "ST_GeomFromText('POINT(1 2)')"],
        ])('refuses %s in a geometry column', (_label, text) => {
            expect(coerceTypedValue(text, {colType: 'geometry'}, null)).toEqual({ok: false});
        });

        it('refuses a geometry type the column does not declare', () => {
            expect(coerceTypedValue('LINESTRING(0 0,1 1)', {colType: 'point'}, null)).toEqual({
                ok: false,
            });
            expect(
                coerceTypedValue(
                    'LINESTRING(0 0,1 1)',
                    {
                        colType: 'geometry',
                        fullType: 'geometry(Point,4326)',
                    },
                    null,
                ),
            ).toEqual({ok: false});
            expect(
                coerceTypedValue(
                    'POINT(1 2)',
                    {
                        colType: 'geometry',
                        fullType: 'geometry(Point,4326)',
                    },
                    null,
                ),
            ).toEqual({ok: false});
        });

        it('refuses every value in a column with an unknown geometry subtype', () => {
            expect(
                coerceTypedValue(
                    'POINT(1 2)',
                    {
                        colType: 'geometry',
                        fullType: 'geometry(CircularString,4326)',
                    },
                    null,
                ),
            ).toEqual({ok: false});
            expect(
                coerceTypedValue(
                    'POINT(1 2)',
                    {colType: 'geometry', fullType: 'geometry(PointZ)'},
                    null,
                ),
            ).toEqual({ok: false});
        });

        it('refuses a column that declares a coordinate system', () => {
            // The write path builds the value without a reference system, so
            // the database would refuse it: the edit never reaches it.
            expect(
                coerceTypedValue(
                    'POINT(1 2)',
                    {colType: 'geometry', fullType: 'geometry(Point,4326)'},
                    null,
                ),
            ).toEqual({ok: false});
            expect(
                coerceTypedValue(
                    'POINT(1 2)',
                    {colType: 'USER-DEFINED', fullType: 'geometry(Point,4326)'},
                    null,
                ),
            ).toEqual({ok: false});
        });

        it('refuses a geography column, which always has a coordinate system', () => {
            expect(coerceTypedValue('POINT(1 2)', {colType: 'geography'}, null)).toEqual({
                ok: false,
            });
            expect(
                coerceTypedValue(
                    'POINT(1 2)',
                    {colType: 'geography', fullType: 'geography(Point,4326)'},
                    null,
                ),
            ).toEqual({ok: false});
        });

        it('accepts a column with SRID 0', () => {
            expect(
                coerceTypedValue(
                    'POINT(1 2)',
                    {colType: 'geometry', fullType: 'geometry(Point,0)'},
                    null,
                ),
            ).toEqual({ok: true, value: 'POINT(1 2)'});
        });

        it('accepts a shape-only column, the way MySQL reports it', () => {
            expect(coerceTypedValue('POINT(1 2)', {colType: 'point'}, null)).toEqual({
                ok: true,
                value: 'POINT(1 2)',
            });
        });

        it('accepts an ENUM member that names a reference system', () => {
            // The ENUM declaration reaches the spatial check, and a member
            // that says "SRID" must not turn the column into a spatial one.
            const colType = "enum('uses SRID','none')";
            expect(coerceTypedValue('none', {colType}, null)).toEqual({ok: true, value: 'none'});
        });

        it('refuses a MySQL spatial column that declares a reference system', () => {
            // The write path builds the value without the reference system, so
            // the database would refuse it.
            expect(
                coerceTypedValue(
                    'POINT(1 2)',
                    {colType: 'point', fullType: 'point SRID 4326'},
                    null,
                ),
            ).toEqual({ok: false});
            expect(
                coerceTypedValue('POINT(1 2)', {colType: 'point', fullType: 'point SRID 0'}, null),
            ).toEqual({ok: true, value: 'POINT(1 2)'});
        });

        it('refuses a spatial column whose reference system could not be read', () => {
            expect(
                coerceTypedValue(
                    'POINT(1 2)',
                    {colType: 'point', fullType: 'point SRID unknown'},
                    null,
                ),
            ).toEqual({ok: false});
        });

        it('refuses a native PostgreSQL type that is not a geometry', () => {
            // PostgreSQL's native `point` column takes `(1,2)`, not WKT.
            expect(
                coerceTypedValue('POINT(1 2)', {colType: 'point', postgresDialect: true}, null),
            ).toEqual({ok: false});
        });
    });

    describe('canStageRows', () => {
        const capability = (canStageExistingRows: boolean, insertions: number[]) => ({
            canStageExistingRows,
            isInsertionRow: (rowIndex: number) => insertions.includes(rowIndex),
        });

        it('stages every row when the grid can identify the existing ones', () => {
            expect(canStageRows([0, 1], capability(true, []))).toBe(true);
        });

        it('stages the pending insertions of a keyless result', () => {
            expect(canStageRows([2], capability(false, [2]))).toBe(true);
        });

        it('refuses the existing rows of a keyless result', () => {
            expect(canStageRows([0], capability(false, [2]))).toBe(false);
        });

        it('refuses a selection that mixes an existing row and a pending insertion', () => {
            expect(canStageRows([0, 2], capability(false, [2]))).toBe(false);
        });
    });

    describe('isTypedEditUnsupportedColumn', () => {
        it('refuses a blob column, whose value is a wire format of its own', () => {
            expect(isTypedEditUnsupportedColumn('blob')).toBe(true);
            expect(isTypedEditUnsupportedColumn('longblob')).toBe(true);
            expect(isTypedEditUnsupportedColumn('bytea')).toBe(true);
        });

        it('accepts a geometry column, whose value is a WKT value', () => {
            expect(isTypedEditUnsupportedColumn('geometry')).toBe(false);
            expect(isTypedEditUnsupportedColumn('point')).toBe(false);
            expect(isTypedEditUnsupportedColumn('multipolygon')).toBe(false);
        });

        it('accepts the columns a text is a value for', () => {
            expect(isTypedEditUnsupportedColumn('integer')).toBe(false);
            expect(isTypedEditUnsupportedColumn('character varying(255)')).toBe(false);
            expect(isTypedEditUnsupportedColumn('json')).toBe(false);
            expect(isTypedEditUnsupportedColumn("enum('a','b')")).toBe(false);
            expect(isTypedEditUnsupportedColumn(undefined)).toBe(false);
        });

        it('accepts a short binary column, which the grid edits as text', () => {
            expect(isTypedEditUnsupportedColumn('varbinary(16)', 16)).toBe(false);
            expect(isTypedEditUnsupportedColumn('varbinary(16)', 65536)).toBe(true);
        });
    });

    describe('planTypedEdit', () => {
        const all = (rows: number, cols: number): EditSelection => ({
            rows: Array.from({length: rows}, (_, i) => i),
            cols: Array.from({length: cols}, (_, i) => i),
        });

        it('writes the typed value in every cell that does not hold it yet', () => {
            const valueAt = grid([
                [0, 'a'],
                [1, 'b'],
            ]);
            expect(planTypedEdit('1', all(2, 1), valueAt, () => ({colType: 'integer'}))).toEqual({
                writes: [{rowIndex: 0, colIndex: 0, value: 1}],
                invalidCols: [],
                unsupportedCols: [],
            });
        });

        it('gives every column the value its own type accepts', () => {
            const valueAt = grid([[0, 'x']]);
            expect(
                planTypedEdit('1', all(1, 2), valueAt, (colIndex) =>
                    colIndex === 0 ? {colType: 'integer'} : {colType: 'text'},
                ),
            ).toEqual({
                writes: [
                    {rowIndex: 0, colIndex: 0, value: 1},
                    {rowIndex: 0, colIndex: 1, value: '1'},
                ],
                invalidCols: [],
                unsupportedCols: [],
            });
        });

        it('reports the columns whose type the text does not fit', () => {
            const valueAt = grid([[0, 'x']]);
            expect(
                planTypedEdit('abc', all(1, 2), valueAt, (colIndex) =>
                    colIndex === 0 ? {colType: 'integer'} : {colType: 'text'},
                ),
            ).toEqual({
                writes: [{rowIndex: 0, colIndex: 1, value: 'abc'}],
                invalidCols: [0],
                unsupportedCols: [],
            });
        });

        it('refuses a boolean column that the text does not fit', () => {
            const valueAt = grid([[true]]);
            expect(planTypedEdit('maybe', all(1, 1), valueAt, () => ({isBoolean: true}))).toEqual({
                writes: [],
                invalidCols: [0],
                unsupportedCols: [],
            });
        });

        it('reports every column that refuses the text, so one refusal names them all', () => {
            const valueAt = grid([[0, 'x', 'y']]);
            expect(
                planTypedEdit('abc', all(1, 3), valueAt, (colIndex) =>
                    colIndex === 1 ? {colType: 'integer'} : {colType: 'text'},
                ),
            ).toEqual({
                writes: [
                    {rowIndex: 0, colIndex: 0, value: 'abc'},
                    {rowIndex: 0, colIndex: 2, value: 'abc'},
                ],
                invalidCols: [1],
                unsupportedCols: [],
            });
        });

        it('refuses the whole edit when a JSON column does not accept the text', () => {
            const valueAt = grid([['x', 'y']]);
            expect(
                planTypedEdit('{oops', all(1, 2), valueAt, (colIndex) =>
                    colIndex === 1 ? {colType: 'json'} : {colType: 'text'},
                ),
            ).toEqual({
                writes: [{rowIndex: 0, colIndex: 0, value: '{oops'}],
                invalidCols: [1],
                unsupportedCols: [],
            });
        });

        it('reports the columns that cannot take a typed value at all', () => {
            const valueAt = grid([[0, 'x']]);
            const plan = planTypedEdit('POINT(1 2)', all(1, 2), valueAt, (colIndex) =>
                colIndex === 1
                    ? {colType: 'geometry', fullType: 'geometry(Point,4326)'}
                    : {colType: 'text'},
            );
            expect(plan.unsupportedCols).toEqual([1]);
            expect(plan.invalidCols).toEqual([]);
        });

        it('reports a column with a reference system as unsupported', () => {
            const valueAt = grid([[0, 'x']]);
            const plan = planTypedEdit('POINT(1 2)', all(1, 1), valueAt, () => ({
                colType: 'point',
                fullType: 'point SRID 4326',
            }));
            expect(plan.unsupportedCols).toEqual([0]);
            expect(plan.invalidCols).toEqual([]);
        });

        it('reports a native type as a column the value does not fit', () => {
            const valueAt = grid([[0, 'x']]);
            const plan = planTypedEdit('POINT(1 2)', all(1, 1), valueAt, () => ({
                colType: 'point',
                postgresDialect: true,
            }));
            expect(plan.invalidCols).toEqual([0]);
            expect(plan.unsupportedCols).toEqual([]);
        });

        it('refuses the whole edit when a geography column is part of it', () => {
            const valueAt = grid([[0, 'x']]);
            const plan = planTypedEdit('POINT(1 2)', all(1, 2), valueAt, (colIndex) =>
                colIndex === 1 ? {colType: 'geography'} : {colType: 'text'},
            );
            expect(plan.unsupportedCols).toEqual([1]);
            expect(plan.invalidCols).toEqual([]);
        });
    });
});
