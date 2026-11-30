import {describe, expect, it} from 'vitest';
import {
    coerceTypedValue,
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
            });
        });

        it('reports the columns whose type the text does not fit', () => {
            const valueAt = grid([[0, 'x']]);
            expect(
                planTypedEdit('abc', all(1, 2), valueAt, (colIndex) =>
                    colIndex === 0 ? {colType: 'integer'} : {colType: 'text'},
                ),
            ).toEqual({writes: [{rowIndex: 0, colIndex: 1, value: 'abc'}], invalidCols: [0]});
        });

        it('refuses a boolean column that the text does not fit', () => {
            const valueAt = grid([[true]]);
            expect(planTypedEdit('maybe', all(1, 1), valueAt, () => ({isBoolean: true}))).toEqual({
                writes: [],
                invalidCols: [0],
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
            });
        });
    });
});
