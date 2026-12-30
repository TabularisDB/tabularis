import {describe, expect, it} from 'vitest';
import type {SavedConnection} from '@/contexts/DatabaseContext';
import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import {
    buildCompareRequest,
    columnOrder,
    columnWidths,
    comparableConnections,
    compareIssueKey,
    compareRef,
    compareTabTitle,
    createCompareConfig,
    defaultSelection,
    differenceCount,
    hiddenChange,
    isCompareBlocked,
    isCompareReady,
    isRowSelected,
    matchingTable,
    normalizeCompareConfig,
    rowKey,
    sameComparison,
    selectionState,
    selectKinds,
    sideFromTable,
    stepRow,
    swapSides,
    toggleIgnoredColumn,
    toggleKeyColumn,
    toggleRow,
    browsedDatabases,
    chosenColumns,
    freezeKey,
    withSide,
    withSourceTable,
} from '@/utils/dataCompare';
import {column, COLUMNS, plan, result, ROWS} from '../support/dataCompare';

const config = {
    ...createCompareConfig({connectionId: 'a', table: 'customers'}),
    target: {connectionId: 'b', database: 'shop', schema: 'public', table: 'customers', filter: ''},
};

describe('compare config', () => {
    it('is ready once both sides name a table, and a database where there are several', () => {
        const one = {source: {required: false}, target: {required: false}};
        const half = createCompareConfig({connectionId: 'a', table: 't'});
        expect(isCompareReady(half, one)).toBe(false);
        expect(isCompareReady(config, one)).toBe(true);
        expect(isCompareReady(config, {...one, target: {required: true}})).toBe(true);
        expect(isCompareReady(config, {...one, source: {required: true}})).toBe(false);
    });

    it('forgets the columns of a table that is no longer compared', () => {
        const chosen = {...config, keyColumns: ['email'], ignoredColumns: ['note']};
        expect(withSide(chosen, 'target', {filter: 'id > 1'})).toMatchObject({
            keyColumns: ['email'],
            ignoredColumns: ['note'],
            target: {filter: 'id > 1'},
        });
        expect(withSide(chosen, 'target', {table: 'orders'})).toMatchObject({
            keyColumns: [],
            ignoredColumns: [],
        });
    });

    it('lets the target follow the source while they have the same name', () => {
        const tables = ['Orders', 'products'];
        expect(withSourceTable(config, 'orders', tables).target.table).toBe('Orders');
        expect(withSourceTable(config, 'invoices', tables).target.table).toBe('customers');
        const other = withSide(config, 'target', {table: 'products'});
        expect(withSourceTable(other, 'orders', tables).target.table).toBe('products');
    });

    it('prefers the table with the same case', () => {
        expect(matchingTable(['Users', 'users'], 'users')).toBe('users');
        expect(matchingTable(['Users'], 'users')).toBe('Users');
        expect(matchingTable(['orders'], 'users')).toBeUndefined();
    });

    it('swaps the sides and names the columns after the new source', () => {
        const chosen = {...config, keyColumns: ['id'], ignoredColumns: ['note', 'gone']};
        const columns = [column('id', {targetName: 'ID'}), column('note', {targetName: 'Note'})];
        expect(swapSides(chosen, columns)).toMatchObject({
            source: config.target,
            target: config.source,
            keyColumns: ['ID'],
            ignoredColumns: ['Note', 'gone'],
        });
    });

    it('sends only what is set', () => {
        expect(buildCompareRequest(config)).toEqual({
            sourceConnectionId: 'a',
            sourceTable: 'customers',
            targetConnectionId: 'b',
            targetDatabase: 'shop',
            targetSchema: 'public',
            targetTable: 'customers',
            options: {ignoreCase: false, trimWhitespace: false, emptyEqualsNull: false},
        });
        expect(compareRef(config, 'run')).toEqual({
            compareId: 'run',
            sourceConnectionId: 'a',
            targetConnectionId: 'b',
            targetDatabase: 'shop',
            targetSchema: 'public',
        });
    });

    it('tells whether a result still answers the current settings', () => {
        expect(sameComparison(config, structuredClone(config))).toBe(true);
        expect(sameComparison(config, withSide(config, 'source', {filter: 'id > 1'}))).toBe(false);
        // Blanks around no filter change nothing.
        expect(sameComparison(config, withSide(config, 'source', {filter: '  '}))).toBe(true);
    });

    it('repairs what storage returns', () => {
        expect(normalizeCompareConfig(null)).toEqual(createCompareConfig());
        expect(
            normalizeCompareConfig({
                source: {connectionId: 'a', table: 5},
                keyColumns: ['id', 1],
                options: {ignoreCase: true, trimWhitespace: 'yes'},
            }),
        ).toMatchObject({
            source: {connectionId: 'a', table: ''},
            keyColumns: ['id'],
            options: {ignoreCase: true, trimWhitespace: false},
        });
        expect(normalizeCompareConfig(JSON.parse(JSON.stringify(config)))).toEqual(config);
    });

    it('titles the tab after the tables', () => {
        expect(compareTabTitle(createCompareConfig(), 'Data compare')).toBe('Data compare');
        expect(compareTabTitle(config, '')).toBe('customers ⇄');
        expect(compareTabTitle(withSide(config, 'target', {table: 'old'}), '')).toBe(
            'customers ⇄ old',
        );
    });
});

describe('key and compared columns', () => {
    it('starts a change of the key from the suggested one', () => {
        expect(toggleKeyColumn(plan(), config, 'name')).toEqual(['id', 'name']);
        expect(toggleKeyColumn(plan(), config, 'id')).toEqual([]);
    });

    it('keeps every quick click, before the plan has followed the first', () => {
        const first = {...config, keyColumns: toggleKeyColumn(plan(), config, 'note')};
        expect(toggleKeyColumn(plan(), first, 'name')).toEqual(['id', 'name', 'note']);
        expect(chosenColumns(plan(), first).map(({isKey}) => isKey)).toEqual([true, false, true]);
    });

    it('drops a key column the tables no longer have', () => {
        const old = {...config, keyColumns: ['gone', 'id']};
        expect(toggleKeyColumn(plan(), old, 'name')).toEqual(['id', 'name']);
    });

    it('compares the key columns even when they were ignored before', () => {
        const chosen = {...config, keyColumns: ['name'], ignoredColumns: ['name', 'note']};
        expect(chosenColumns(plan(), chosen).map(({ignored}) => ignored)).toEqual([
            false,
            false,
            true,
        ]);
    });

    it('toggles ignored columns', () => {
        expect(toggleIgnoredColumn(config, 'note')).toEqual(['note']);
        expect(toggleIgnoredColumn({...config, ignoredColumns: ['note']}, 'note')).toEqual([]);
    });

    it('is blocked by an issue, not by a warning', () => {
        expect(isCompareBlocked(null)).toBe(true);
        expect(isCompareBlocked(plan({issues: [{code: 'noKey'}]}))).toBe(true);
        expect(isCompareBlocked(plan({warnings: [{code: 'partialValues'}]}))).toBe(false);
    });

    it('has a message for every issue, also one from a newer backend', () => {
        expect(compareIssueKey({code: 'noKey'})).toBe('dataCompare.issue.noKey');
        expect(compareIssueKey({code: 'somethingNew'})).toBe('dataCompare.issue.unknown');
    });
});

describe('selection for the script', () => {
    const {counts} = result();

    it('leaves deletes out until they are asked for', () => {
        const selection = defaultSelection();
        expect(ROWS.map((row) => isRowSelected(selection, row.kind, row.id))).toEqual([
            true,
            true,
            false,
        ]);
    });

    it('toggles single rows against the choice for their kind', () => {
        let selection = toggleRow(defaultSelection(), 'delete', 3);
        expect(isRowSelected(selection, 'delete', 3)).toBe(true);
        expect(isRowSelected(selection, 'delete', 4)).toBe(false);
        selection = toggleRow(selection, 'delete', 3);
        expect(selection.delete).toEqual({all: false, except: []});
        selection = toggleRow(selection, 'insert', 1);
        expect(isRowSelected(selection, 'insert', 1)).toBe(false);
    });

    it('sums up a checkbox for several kinds', () => {
        const many = {...counts, insert: 2, update: 0, delete: 2};
        const selection = defaultSelection();
        expect(selectionState(selection, ['insert'], many)).toBe('all');
        expect(selectionState(selection, ['insert', 'delete'], many)).toBe('some');
        // Without updates, their choice doesn't count.
        expect(selectionState(selection, ['update', 'delete'], many)).toBe('none');
        const one = toggleRow(selection, 'delete', 3);
        expect(selectionState(one, ['delete'], many)).toBe('some');
        expect(selectionState(toggleRow(one, 'delete', 4), ['delete'], many)).toBe('all');
        expect(selectionState(selectKinds(one, ['delete'], false), ['delete'], many)).toBe('none');
    });

    it('counts the differences of the kinds asked for', () => {
        expect(differenceCount(counts)).toBe(3);
        expect(differenceCount(counts, ['update'])).toBe(1);
    });
});

describe('grid helpers', () => {
    it('steps through the rows and stops at the ends', () => {
        expect(stepRow(null, 1, 3)).toBe(0);
        expect(stepRow(null, -1, 3)).toBe(2);
        expect(stepRow(2, 1, 3)).toBe(2);
        expect(stepRow(0, -1, 3)).toBe(0);
        expect(stepRow(null, 1, 0)).toBeNull();
    });

    it('puts the key first and can hide columns', () => {
        const columns = [column('note'), column('id', {isKey: true}), column('name')];
        expect(columnOrder(columns)).toEqual([1, 0, 2]);
        expect(columnOrder(columns, new Set([0]))).toEqual([1, 2]);
    });

    it('sizes a column for its values, within limits', () => {
        const long = {...ROWS[1], source: [{text: 'x'.repeat(500)}, {text: 'a'}, null]};
        const [id, name] = columnWidths(COLUMNS, [long], new Set());
        expect(id).toBe(320);
        expect(name).toBe(80);
        // The width of a hidden value would tell how long it is.
        expect(columnWidths(COLUMNS, [long], new Set([0]))[0]).toBe(80);
    });

    it('scrolls sideways only to a difference that is out of sight', () => {
        const row = {...ROWS[1], changed: [2]};
        const widths = [100, 100, 100];
        expect(hiddenChange(row, [0, 1, 2], widths, 0, 200)).toBe(200);
        expect(hiddenChange(row, [0, 1, 2], widths, 100, 200)).toBeNull();
        expect(hiddenChange({...row, changed: []}, [0, 1, 2], widths, 0, 200)).toBeNull();
    });

    it('names a row by its key, from the side that has it', () => {
        const columns = [column('a', {isKey: true}), column('b', {isKey: true}), column('c')];
        const values = [{text: '1'}, null, {text: 'x'}];
        const row = {id: 1, kind: 'insert' as const, source: values, target: null, changed: []};
        expect(rowKey(columns, row, new Set())).toBe('1, NULL');
        expect(rowKey(columns, row, new Set([0]))).toBe('••••••, NULL');
        expect(rowKey(COLUMNS, ROWS[2], new Set())).toBe('3');
    });

    it('keeps the key in sight while it leaves room for the rest', () => {
        const columns = [
            column('a', {isKey: true}),
            column('b', {isKey: true}),
            column('c', {isKey: true}),
            column('d'),
        ];
        const order = [0, 1, 2, 3];
        expect(freezeKey(columns, order, [100, 100, 100, 100], 1000)).toEqual({
            frozen: [0, 1, 2],
            scrolling: [3],
            widths: [100, 100, 100, 100],
        });
        // What doesn't fit scrolls with the others, so it can still be reached.
        expect(freezeKey(columns, order, [100, 100, 60, 100], 180)).toEqual({
            frozen: [0],
            scrolling: [1, 2, 3],
            widths: [100, 100, 60, 100],
        });
        expect(freezeKey(columns, order, [300, 100, 60, 100], 180)).toMatchObject({
            frozen: [0],
            widths: [180, 100, 60, 100],
        });
        expect(freezeKey([column('d')], [0], [100], 180).frozen).toEqual([]);
    });
});

describe('sides to choose from', () => {
    const connection = (driver: string, database: string | string[]) =>
        ({id: driver, name: driver, params: {driver, database}}) as unknown as SavedConnection;
    const manifest = (id: string, capabilities: Partial<DriverCapabilities>) =>
        ({id, capabilities}) as unknown as PluginManifest;

    it('offers the connections of installed drivers that can be read by SELECT', () => {
        const connections = [
            connection('mysql', 'a'),
            connection('no-sql', 'a'),
            connection('gone', 'a'),
        ];
        const drivers = [manifest('mysql', {}), manifest('no-sql', {table_export: false})];
        expect(comparableConnections(connections, drivers).map(({id}) => id)).toEqual(['mysql']);
    });

    it('asks for the database only where there are several', () => {
        const flat = {file_based: false, folder_based: false, schemas: false} as DriverCapabilities;
        expect(browsedDatabases(connection('mysql', ['a', 'b']), flat)).toEqual(['a', 'b']);
        expect(browsedDatabases(connection('mysql', ['a']), flat)).toBeNull();
        expect(browsedDatabases(connection('mysql', 'a'), flat)).toBeNull();
        // Saved with "all databases".
        expect(browsedDatabases(connection('mysql', ''), flat)).toEqual([]);
        expect(browsedDatabases(connection('pg', ''), {...flat, schemas: true})).toEqual([]);
        expect(browsedDatabases(connection('sqlite', ''), {...flat, file_based: true})).toBeNull();
        expect(browsedDatabases(undefined, flat)).toBeNull();
    });

    it('reads the schema of a flat multi-database tree as its database', () => {
        const flat = {file_based: false, folder_based: false, schemas: false};
        const table = {connectionId: 'a', table: 'customers', schema: 'shop'};
        expect(sideFromTable(table, flat as DriverCapabilities)).toEqual({
            connectionId: 'a',
            table: 'customers',
            database: 'shop',
            schema: '',
        });
        expect(sideFromTable(table, {...flat, schemas: true} as DriverCapabilities)).toEqual({
            connectionId: 'a',
            table: 'customers',
            database: '',
            schema: 'shop',
        });
        expect(sideFromTable({connectionId: 'a'}, null)).toMatchObject({table: '', schema: ''});
    });
});
