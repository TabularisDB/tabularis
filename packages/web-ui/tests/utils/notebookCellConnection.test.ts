import {describe, expect, it} from 'vitest';
import type {ConnectionData, SavedConnection} from '@/contexts/DatabaseContext';
import type {DriverCapabilities} from '@/types/plugins';
import {
    cellConnectionId,
    createConnectionTarget,
    otherConnectionTarget,
    wasReadWithOldSettings,
    withoutOutputFromOtherConnections,
    connectionSettings,
    type ResultOrigin,
} from '@/utils/notebookCellConnection';
import type {NotebookCell} from '@/types/notebook';

const mysqlCaps = {
    sql_dialect: 'mysql',
    identifier_quote: '`',
    schemas: false,
    file_based: false,
} as DriverCapabilities;

function saved(id: string, readOnly = false): SavedConnection {
    return {
        id,
        name: id.toUpperCase(),
        params: {driver: 'mysql', database: 'db', read_only: readOnly},
    };
}

function data(partial: Partial<ConnectionData>): ConnectionData {
    return {
        driver: 'mysql',
        capabilities: mysqlCaps,
        isConnected: true,
        selectedDatabases: [],
        activeSchema: null,
        ...partial,
    } as ConnectionData;
}

describe('notebookCellConnection', () => {
    describe('cellConnectionId', () => {
        it('uses the SQL cell override, else the notebook connection', () => {
            expect(cellConnectionId({type: 'sql', connectionId: 'w'}, 'home')).toBe('w');
            expect(cellConnectionId({type: 'sql'}, 'home')).toBe('home');
            expect(cellConnectionId({type: 'sql', connectionId: ''}, 'home')).toBe('home');
        });

        it('ignores an override on a Markdown cell', () => {
            expect(cellConnectionId({type: 'markdown', connectionId: 'w'}, 'home')).toBe('home');
        });
    });

    describe('createConnectionTarget', () => {
        it('reads syntax and literal rules from the connection capabilities', () => {
            const target = createConnectionTarget({
                connectionId: 'w',
                driver: 'mysql',
                capabilities: mysqlCaps,
            });
            expect(target.syntax.dialect).toBe('mysql');
            expect(target.variableOptions).toMatchObject({
                identifierQuote: '`',
                escapeBackslashes: true,
                dialect: target.syntax,
            });
            expect(target.schemaIsDatabase).toBe(false);
            expect(target.problem).toBeUndefined();
        });

        it('honours a plugin identifier quote and gives it its own fingerprint', () => {
            const plugin = createConnectionTarget({
                connectionId: 'p',
                driver: 'duck-plugin',
                capabilities: {sql_dialect: 'generic', identifier_quote: '['} as DriverCapabilities,
            });
            const postgres = createConnectionTarget({
                connectionId: 'pg',
                driver: 'postgres',
                capabilities: {
                    sql_dialect: 'postgres',
                    identifier_quote: '"',
                } as DriverCapabilities,
            });
            expect(plugin.variableOptions.identifierQuote).toBe('[');
            expect(plugin.dialectFingerprint).not.toBe(postgres.dialectFingerprint);
        });

        it('uses database lanes only for a multi-database layout', () => {
            const target = createConnectionTarget({
                connectionId: 'w',
                driver: 'mysql',
                capabilities: mysqlCaps,
                selectedDatabases: ['a', 'b'],
                fallbackSchema: 'a',
            });
            expect(target).toMatchObject({schemaIsDatabase: true, fallbackSchema: 'a'});
        });
    });

    describe('otherConnectionTarget', () => {
        it('reports a deleted connection as missing', () => {
            expect(otherConnectionTarget('gone', [saved('w')], undefined)).toMatchObject({
                connectionId: 'gone',
                problem: 'missing',
            });
        });

        it('reports a saved connection that is not open as closed', () => {
            expect(otherConnectionTarget('w', [saved('w')], undefined).problem).toBe('closed');
            expect(
                otherConnectionTarget('w', [saved('w')], data({isConnected: false})).problem,
            ).toBe('closed');
        });

        it('reads an open connection, its default database and its read-only policy', () => {
            const target = otherConnectionTarget(
                'w',
                [saved('w', true)],
                data({selectedDatabases: ['sales', 'hr']}),
            );
            expect(target.problem).toBeUndefined();
            expect(target).toMatchObject({
                connectionId: 'w',
                driver: 'mysql',
                fallbackSchema: 'sales',
                schemaIsDatabase: true,
                selectedDatabases: ['sales', 'hr'],
            });
            expect(target.capabilities?.readonly).toBe(true);
        });

        it('prefers the active schema of the connection', () => {
            const target = otherConnectionTarget(
                'w',
                [saved('w')],
                data({activeSchema: 'public', selectedDatabases: ['sales']}),
            );
            expect(target.fallbackSchema).toBe('public');
        });
    });

    it('compares the settings that decide which data a connection reads', () => {
        const params = {driver: 'mysql', database: 'w', host: 'a'};
        const settings = connectionSettings(params);
        expect(connectionSettings({...params, read_only: true, password: 'x'})).toBe(settings);
        expect(connectionSettings({...params, host: 'b'})).not.toBe(settings);
        expect(connectionSettings({...params, database: 'v'})).not.toBe(settings);
    });

    describe('withoutOutputFromOtherConnections', () => {
        const result = {columns: ['id'], rows: [[111]], affected_rows: 0};
        const ran = (connectionId?: string) => [
            {query: 'SELECT id FROM t', result, executionTime: 1, timestamp: 1, connectionId},
        ];
        const sql = (id: string, extra: Partial<NotebookCell> = {}): NotebookCell => ({
            id,
            type: 'sql',
            content: 'SELECT id FROM t',
            result,
            ...extra,
        });
        const connectionFor = (cell: NotebookCell) => cell.connectionId ?? 'home';

        it('drops the result of a cell that last ran on another connection', () => {
            const cells = [
                sql('moved', {connectionId: 'warehouse', history: ran('home')}),
                sql('same', {connectionId: 'warehouse', history: ran('warehouse')}),
                sql('old', {history: ran(undefined)}),
            ];
            const out = withoutOutputFromOtherConnections(cells, connectionFor);
            expect(out.map((cell) => cell.result)).toEqual([null, result, result]);
            // The input stays as it was.
            expect(cells[0].result).toBe(result);
            expect(out[1]).toBe(cells[1]);
        });

        it('drops a result that was built from another connection at any level', () => {
            const rows = (id: number) => ({columns: ['id'], rows: [[id]], affected_rows: 0});
            const [oldSource, newSource, middle, last] = [1, 2, 3, 4].map(rows);
            const origins = new Map([
                [oldSource, {connectionId: 'home', prerequisites: []}],
                [newSource, {connectionId: 'warehouse', prerequisites: []}],
                [
                    middle,
                    {connectionId: 'home', prerequisites: [{id: 'source', result: oldSource}]},
                ],
                [last, {connectionId: 'home', prerequisites: [{id: 'middle', result: middle}]}],
            ]);
            // The source moved to Warehouse and ran again there. The others did not.
            const cells = [
                sql('source', {connectionId: 'warehouse', result: newSource}),
                sql('middle', {result: middle}),
                sql('last', {result: last}),
            ];
            const out = withoutOutputFromOtherConnections(cells, connectionFor, (result) =>
                origins.get(result),
            );
            expect(out.map((cell) => cell.result)).toEqual([newSource, null, null]);
        });

        const rows = (id: number) => ({columns: ['id'], rows: [[id]], affected_rows: 0});

        it.each([
            ['another connection', 'warehouse', null],
            ['the same connection', 'home', 'kept'],
        ])('checks the rows of a deleted cell that ran on %s', (_, sourceRanOn, kept) => {
            const [source, middle] = [1, 2].map(rows);
            const origins = new Map<unknown, ResultOrigin>([
                [source, {connectionId: sourceRanOn, prerequisites: []}],
                [middle, {connectionId: 'home', prerequisites: [{id: 'gone', result: source}]}],
            ]);
            const out = withoutOutputFromOtherConnections(
                [sql('middle', {result: middle})],
                connectionFor,
                (result) => origins.get(result),
            );
            expect(out[0].result).toBe(kept && middle);
        });

        it('drops a result built from a restored result after its source moved', () => {
            const [restored, newSource, middle] = [1, 2, 3].map(rows);
            // A result restored from a file has no origin: only the reader knows its connection.
            const originOf = (result: unknown): ResultOrigin | undefined =>
                result === middle
                    ? {
                          connectionId: 'home',
                          prerequisites: [{id: 'source', result: restored, connectionId: 'home'}],
                      }
                    : undefined;
            const run = (connectionId?: string) =>
                withoutOutputFromOtherConnections(
                    [
                        sql('source', {connectionId, result: newSource}),
                        sql('middle', {result: middle}),
                    ],
                    connectionFor,
                    originOf,
                ).map((cell) => cell.result);
            expect(run('warehouse')).toEqual([newSource, null]);
            expect(run()).toEqual([newSource, middle]);
        });

        it('drops rows read before the settings of their connection changed', () => {
            const [source, middle] = [1, 2].map(rows);
            const origins = new Map<unknown, ResultOrigin>([
                [source, {connectionId: 'warehouse', settings: 'old', prerequisites: []}],
                [
                    middle,
                    {
                        connectionId: 'home',
                        settings: 'home',
                        prerequisites: [{id: 'source', result: source}],
                    },
                ],
            ]);
            const cells = [
                sql('source', {connectionId: 'warehouse', result: source}),
                sql('middle', {result: middle}),
            ];
            const run = (warehouse: string) =>
                withoutOutputFromOtherConnections(
                    cells,
                    connectionFor,
                    (result) => origins.get(result),
                    (id) => (id === 'warehouse' ? warehouse : id),
                ).map((cell) => cell.result);
            expect(run('old')).toEqual([source, middle]);
            expect(run('new')).toEqual([null, null]);
            const isOld = (result: typeof source, warehouse: string) =>
                wasReadWithOldSettings(
                    result,
                    (read) => origins.get(read),
                    (id) => (id === 'warehouse' ? warehouse : id),
                );
            expect([source, middle].map((result) => isOld(result, 'old'))).toEqual([false, false]);
            expect([source, middle].map((result) => isOld(result, 'new'))).toEqual([true, true]);
            expect(isOld(rows(3), 'new')).toBe(false);
        });

        it('keeps markdown cells and cells without a result', () => {
            const cells: NotebookCell[] = [
                {id: 'md', type: 'markdown', content: '# x'},
                sql('none', {result: null, connectionId: 'warehouse', history: ran('home')}),
            ];
            expect(withoutOutputFromOtherConnections(cells, connectionFor)).toEqual(cells);
        });
    });

    it('allows named references only on a connection with a declared dialect', () => {
        expect(
            createConnectionTarget({
                connectionId: 'w',
                driver: 'mysql',
                capabilities: mysqlCaps as DriverCapabilities,
            }).namedReferences,
        ).toBe(true);
        expect(
            createConnectionTarget({
                connectionId: 'p',
                driver: 'plugin',
                capabilities: {} as DriverCapabilities,
            }).namedReferences,
        ).toBe(false);
    });
});
