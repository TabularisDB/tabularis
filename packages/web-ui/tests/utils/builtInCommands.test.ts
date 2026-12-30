import {describe, expect, it, vi} from 'vitest';

import {createBuiltInCommandItems} from '@/utils/builtInCommands';
import {OPEN_DATA_FILE_EVENT} from '@/utils/dataFiles';
import {SHORTCUTS_OVERLAY_EVENT} from '@/utils/shortcutsOverlay';
import shortcutDefs from '@/config/shortcuts.json';
import {formatShortcut, type ShortcutDef} from '@/utils/keybindings';
import type {CommandScope} from '@/types/commands';

const labels = {
    openSettings: 'Open settings',
    openConnections: 'Open connection manager',
    openDataFile: 'Open data file…',
    showShortcuts: 'Show keyboard shortcuts',
    newConsole: 'New console',
    openTableInConsole: 'Open table in console',
    inspectTable: 'Inspect structure',
    generateSql: 'Generate SQL templates',
    countRows: 'Count rows',
    exportTableToSql: 'Export table to SQL...',
    importTableFromSql: 'Import table from SQL...',
    compareData: 'Compare data…',
    navigationCategory: 'Navigation',
    connectionCategory: 'Connection',
    editorCategory: 'Editor',
    tableCategory: 'Table',
    resultCategory: 'Results',
    copySelectedCells: (count: number) => `Copy ${count} cells`,
    copySelectedRows: (count: number) => `Copy ${count} rows`,
    copySelectedColumns: (count: number) => `Copy ${count} columns`,
    copyColumnValuesAsSqlIn: 'Copy column values as SQL IN',
    copyAllRows: (count?: number) => `Copy all ${count ?? 'unknown'} rows`,
    toggleWordWrapEnable: 'Enable word wrap',
    toggleWordWrapDisable: 'Disable word wrap',
};

const getShortcut = (id: string) => `Shortcut for ${id}`;

const findItem = (items: ReturnType<typeof createBuiltInCommandItems>, id: string) => {
    const item = items.find((candidate) => candidate.id === id);
    if (!item) throw new Error(`Missing command: ${id}`);
    return item;
};

describe('createBuiltInCommandItems', () => {
    const createScope = (overrides: Partial<CommandScope> = {}): CommandScope => ({
        connectionId: 'connection-b',
        driver: 'postgres',
        table: {
            connectionId: 'connection-b',
            tableName: 'orders',
            schema: 'sales',
        },
        runtime: {
            navigate: vi.fn(),
            openEditor: vi.fn(),
        },
        ...overrides,
    });

    const modals = () => ({
        inspect: vi.fn(),
        generateSql: vi.fn(),
    });

    it('should return commands already bound to their scope', async () => {
        const scope = createScope();
        const items = createBuiltInCommandItems(scope, labels, modals(), getShortcut);

        const consoleCommand = findItem(items, 'table.open-in-console');
        expect(findItem(items, 'app.open-settings').shortcut).toBe('Shortcut for open_settings');
        expect(findItem(items, 'app.open-connections').shortcut).toBe(
            'Shortcut for open_connections',
        );
        expect(consoleCommand.shortcut).toBeUndefined();
        expect(consoleCommand.description).toBe('orders');
        await consoleCommand.primaryAction.execute();
        expect(scope.runtime.openEditor).toHaveBeenCalledWith({
            kind: 'console',
            initialQuery: 'SELECT * FROM "sales"."orders"',
            queryName: 'orders',
            preventAutoRun: true,
            schema: 'sales',
            targetConnectionId: 'connection-b',
        });
    });

    it('should navigate to the connection manager', async () => {
        const scope = createScope();
        const items = createBuiltInCommandItems(scope, labels, modals(), getShortcut);

        await findItem(items, 'app.open-connections').primaryAction.execute();
        expect(scope.runtime.navigate).toHaveBeenCalledWith('/connections');
    });

    it('should open an empty console on the schema the user is looking at', async () => {
        const scope = createScope();
        const items = createBuiltInCommandItems(scope, labels, modals(), getShortcut);
        const command = findItem(items, 'connection.new-console');

        expect(command.shortcut).toBeUndefined();
        expect(command.group).toBe('Editor');
        await command.primaryAction.execute();
        expect(scope.runtime.openEditor).toHaveBeenCalledWith({
            kind: 'console',
            initialQuery: '',
            preventAutoRun: true,
            schema: 'sales',
            targetConnectionId: 'connection-b',
        });
    });

    it('should count the rows of the current table', async () => {
        const scope = createScope();
        const items = createBuiltInCommandItems(scope, labels, modals(), getShortcut);

        await findItem(items, 'table.count-rows').primaryAction.execute();
        expect(scope.runtime.openEditor).toHaveBeenCalledWith({
            kind: 'console',
            initialQuery: 'SELECT COUNT(*) as count FROM "sales"."orders"',
            schema: 'sales',
            targetConnectionId: 'connection-b',
        });
    });

    it('should hand the current table to the palette modals', async () => {
        const scope = createScope();
        const paletteModals = modals();
        const items = createBuiltInCommandItems(scope, labels, paletteModals, getShortcut);

        await findItem(items, 'table.inspect').primaryAction.execute();
        await findItem(items, 'table.generate-sql').primaryAction.execute();

        expect(paletteModals.inspect).toHaveBeenCalledWith(scope.table);
        expect(paletteModals.generateSql).toHaveBeenCalledWith(scope.table);
    });

    it('should offer the sidebar table transfer commands and run them', async () => {
        const exportTable = vi.fn();
        const importTable = vi.fn();
        const items = createBuiltInCommandItems(
            createScope(),
            labels,
            modals(),
            getShortcut,
            undefined,
            {
                exportTable: {description: 'shop.public.orders', run: exportTable},
                importTable: {description: 'shop.public', run: importTable},
            },
        );

        const exportCommand = findItem(items, 'table.export-to-sql');
        const importCommand = findItem(items, 'table.import-from-sql');
        expect(exportCommand.title).toBe('Export table to SQL...');
        expect(exportCommand.description).toBe('shop.public.orders');
        expect(exportCommand.group).toBe('Table');
        expect(exportCommand.shortcut).toBeUndefined();
        expect(importCommand.title).toBe('Import table from SQL...');
        expect(importCommand.description).toBe('shop.public');
        await exportCommand.primaryAction.execute();
        await importCommand.primaryAction.execute();
        expect(exportTable).toHaveBeenCalledTimes(1);
        expect(importTable).toHaveBeenCalledTimes(1);
    });

    it('should omit table transfer commands the sidebar does not offer', () => {
        const ids = (tableTransfer?: Parameters<typeof createBuiltInCommandItems>[5]) =>
            createBuiltInCommandItems(
                createScope(),
                labels,
                modals(),
                getShortcut,
                undefined,
                tableTransfer,
            ).map((item) => item.id);

        expect(ids()).not.toContain('table.export-to-sql');
        expect(ids()).not.toContain('table.import-from-sql');
        expect(ids({importTable: {run: vi.fn()}})).toEqual(
            expect.arrayContaining(['table.import-from-sql']),
        );
        expect(ids({importTable: {run: vi.fn()}})).not.toContain('table.export-to-sql');
    });

    it('starts a data comparison from the selected table (compare data)', async () => {
        const run = vi.fn();
        const items = (command?: {description?: string; run: () => void}) =>
            createBuiltInCommandItems(createScope(), labels, modals(), getShortcut, undefined, {
                compareData: command,
            });
        expect(items().map((item) => item.id)).not.toContain('table.compare-data');
        const item = findItem(items({description: 'orders', run}), 'table.compare-data');
        expect(item).toMatchObject({title: 'Compare data…', description: 'orders'});
        await item.primaryAction.execute();
        expect(run).toHaveBeenCalledTimes(1);
    });

    it('should omit contextual commands outside their context', () => {
        const items = createBuiltInCommandItems(
            createScope({connectionId: null, driver: null, table: null}),
            labels,
            modals(),
            getShortcut,
        );

        expect(items.map((item) => item.id)).toEqual([
            'app.open-settings',
            'app.open-connections',
            'app.open-data-file',
            'app.show-shortcuts',
        ]);
    });

    it('should ask the app to open a data file from any scope', async () => {
        const requested = vi.fn();
        window.addEventListener(OPEN_DATA_FILE_EVENT, requested);
        const items = createBuiltInCommandItems(
            createScope({connectionId: null, driver: null, table: null}),
            labels,
            modals(),
            getShortcut,
        );

        const command = findItem(items, 'app.open-data-file');
        await command.primaryAction.execute();
        window.removeEventListener(OPEN_DATA_FILE_EVENT, requested);

        expect(command.title).toBe('Open data file…');
        expect(command.keywords).toEqual(expect.arrayContaining(['csv', 'parquet']));
        expect(requested).toHaveBeenCalledTimes(1);
    });

    it('should open the keyboard shortcut overlay from any scope', async () => {
        const requested = vi.fn();
        window.addEventListener(SHORTCUTS_OVERLAY_EVENT, requested);
        const items = createBuiltInCommandItems(
            createScope({connectionId: null, driver: null, table: null}),
            labels,
            modals(),
            getShortcut,
        );

        const command = findItem(items, 'app.show-shortcuts');
        await command.primaryAction.execute();
        window.removeEventListener(SHORTCUTS_OVERLAY_EVENT, requested);

        expect(command.title).toBe('Show keyboard shortcuts');
        expect(command.shortcut).toBe('Shortcut for show_shortcuts');
        expect(command.keywords).toEqual(expect.arrayContaining(['keyboard', 'shortcuts']));
        expect(requested).toHaveBeenCalledTimes(1);
    });

    it('should offer connection commands without a table in scope', () => {
        const items = createBuiltInCommandItems(
            createScope({table: null}),
            labels,
            modals(),
            getShortcut,
        );

        expect(items.map((item) => item.id)).toEqual([
            'app.open-settings',
            'app.open-connections',
            'app.open-data-file',
            'app.show-shortcuts',
            'connection.new-console',
        ]);
    });

    it('should add only the result actions available in the active grid', async () => {
        const copySelectedCells = vi.fn();
        const copySelectedRows = vi.fn();
        const copySelectedColumns = vi.fn();
        const copyColumnValuesAsSqlIn = vi.fn();
        const copyAllRows = vi.fn();
        const scope = createScope({
            getResultCommands: () => ({
                copySelectedCells: {count: 4, execute: copySelectedCells},
                copySelectedRows: {count: 2, execute: copySelectedRows},
                copySelectedColumns: {count: 1, execute: copySelectedColumns},
                copyColumnValuesAsSqlIn: {
                    count: 2,
                    columnName: 'status',
                    execute: copyColumnValuesAsSqlIn,
                },
                copyAllRows: {count: 12, execute: copyAllRows},
            }),
        });

        const items = createBuiltInCommandItems(scope, labels, modals(), getShortcut);
        expect(findItem(items, 'result.copy-selected-cells').shortcut).toBe(
            'Shortcut for copy_selection',
        );
        expect(findItem(items, 'result.copy-selected-rows').shortcut).toBeUndefined();
        const resultItems = items.filter((item) => item.group === 'Results');

        expect(resultItems.map((item) => [item.id, item.title])).toEqual([
            ['result.copy-selected-cells', 'Copy 4 cells'],
            ['result.copy-selected-rows', 'Copy 2 rows'],
            ['result.copy-selected-columns', 'Copy 1 columns'],
            ['result.copy-column-values-as-sql-in', 'Copy column values as SQL IN'],
            ['result.copy-all-rows', 'Copy all 12 rows'],
        ]);
        expect(findItem(items, 'result.copy-column-values-as-sql-in').description).toBe('status');
        await findItem(items, 'result.copy-selected-cells').primaryAction.execute();
        await findItem(items, 'result.copy-selected-rows').primaryAction.execute();
        await findItem(items, 'result.copy-selected-columns').primaryAction.execute();
        await findItem(items, 'result.copy-column-values-as-sql-in').primaryAction.execute();
        await findItem(items, 'result.copy-all-rows').primaryAction.execute();
        expect(copySelectedCells).toHaveBeenCalledOnce();
        expect(copySelectedRows).toHaveBeenCalledOnce();
        expect(copySelectedColumns).toHaveBeenCalledOnce();
        expect(copyColumnValuesAsSqlIn).toHaveBeenCalledOnce();
        expect(copyAllRows).toHaveBeenCalledOnce();
    });

    it('should resolve result actions when the palette opens', () => {
        const getResultCommands = vi.fn(() => null);
        const scope = createScope({getResultCommands});

        createBuiltInCommandItems(scope, labels, modals(), getShortcut);

        expect(getResultCommands).toHaveBeenCalledOnce();
    });

    it('should group available editor actions with new console', async () => {
        const run = vi.fn();
        const runStatementAndAdvance = vi.fn();
        const runAll = vi.fn();
        const saveSqlFile = vi.fn();
        const closeTab = vi.fn();
        const scope = createScope({
            getEditorCommands: () => ({
                run: {label: 'Run statement', execute: run},
                runStatementAndAdvance: {
                    label: 'Run statement and move to next',
                    execute: runStatementAndAdvance,
                },
                runAll: {label: 'Run all', execute: runAll},
                saveSqlFile: {label: 'Save SQL file', execute: saveSqlFile},
                closeTab: {label: 'Close tab', execute: closeTab},
            }),
        });

        const items = createBuiltInCommandItems(scope, labels, modals(), getShortcut);
        expect(findItem(items, 'connection.new-console').shortcut).toBe('Shortcut for new_tab');
        expect(findItem(items, 'editor.run').shortcut).toBe('Shortcut for run_query_editor');
        expect(findItem(items, 'editor.run-statement-and-advance').shortcut).toBe(
            'Shortcut for run_statement_and_advance',
        );
        expect(findItem(items, 'editor.run-all').shortcut).toBe('Shortcut for run_all_editor');
        expect(findItem(items, 'tab.close-active').shortcut).toBe('Shortcut for close_tab');
        expect(findItem(items, 'editor.save-sql-file').shortcut).toBeUndefined();
        const editorItems = items.filter((item) => item.group === 'Editor');

        expect(editorItems.map((item) => [item.id, item.title])).toEqual([
            ['connection.new-console', 'New console'],
            ['editor.run', 'Run statement'],
            ['editor.run-statement-and-advance', 'Run statement and move to next'],
            ['editor.run-all', 'Run all'],
            ['editor.save-sql-file', 'Save SQL file'],
            ['tab.close-active', 'Close tab'],
        ]);

        for (const item of editorItems) {
            await item.primaryAction.execute();
        }
        expect(run).toHaveBeenCalledOnce();
        expect(runStatementAndAdvance).toHaveBeenCalledOnce();
        expect(runAll).toHaveBeenCalledOnce();
        expect(saveSqlFile).toHaveBeenCalledOnce();
        expect(closeTab).toHaveBeenCalledOnce();
    });

    it('should list AI editor commands and execute them', async () => {
        const aiGenerate = vi.fn();
        const aiExplain = vi.fn();
        const scope = createScope({
            getEditorCommands: () => ({
                aiGenerate: {label: 'AI Assist: Generate SQL', execute: aiGenerate},
                aiExplain: {label: 'AI Assist: Explain', execute: aiExplain},
            }),
        });

        const items = createBuiltInCommandItems(scope, labels, modals(), getShortcut);
        const generate = findItem(items, 'editor.ai-generate');
        const explain = findItem(items, 'editor.ai-explain');

        expect(generate.group).toBe('Editor');
        expect(generate.title).toBe('AI Assist: Generate SQL');
        expect(explain.keywords).toContain('ai');
        await generate.primaryAction.execute();
        await explain.primaryAction.execute();
        expect(aiGenerate).toHaveBeenCalledOnce();
        expect(aiExplain).toHaveBeenCalledOnce();
    });

    it('should list the bookmark commands with their shortcuts', async () => {
        const nextBookmark = vi.fn();
        const scope = createScope({
            getEditorCommands: () => ({
                toggleBookmark: {label: 'Toggle Bookmark', execute: vi.fn()},
                nextBookmark: {label: 'Go to Next Bookmark', execute: nextBookmark},
                previousBookmark: {label: 'Go to Previous Bookmark', execute: vi.fn()},
                clearBookmarks: {label: 'Clear Bookmarks', execute: vi.fn()},
            }),
        });

        const items = createBuiltInCommandItems(scope, labels, modals(), getShortcut);

        expect(findItem(items, 'editor.toggle-bookmark').shortcut).toBe(
            'Shortcut for toggle_bookmark',
        );
        expect(findItem(items, 'editor.previous-bookmark').shortcut).toBe(
            'Shortcut for previous_bookmark',
        );
        expect(findItem(items, 'editor.clear-bookmarks').keywords).toContain('bookmark');
        const next = findItem(items, 'editor.next-bookmark');
        expect(next.group).toBe('Editor');
        expect(next.shortcut).toBe('Shortcut for next_bookmark');
        await next.primaryAction.execute();
        expect(nextBookmark).toHaveBeenCalledOnce();
    });

    it('should list the SQL actions in the editor group', async () => {
        const insertSemicolons = vi.fn();
        const scope = createScope({
            getEditorCommands: () => ({
                expandWildcards: {label: 'Expand SELECT *', execute: vi.fn()},
                insertSemicolons: {label: 'Insert missing semicolons', execute: insertSemicolons},
            }),
        });

        const items = createBuiltInCommandItems(scope, labels, modals(), getShortcut);

        expect(findItem(items, 'editor.expand-wildcards').keywords).toContain('wildcard');
        const insert = findItem(items, 'editor.insert-semicolons');
        expect(insert.group).toBe('Editor');
        expect(insert.title).toBe('Insert missing semicolons');
        await insert.primaryAction.execute();
        expect(insertSemicolons).toHaveBeenCalledOnce();
    });

    it('should list qualify and rename alias, with F2 on rename', async () => {
        const renameAlias = vi.fn();
        const scope = createScope({
            getEditorCommands: () => ({
                qualifyObjectNames: {label: 'Qualify object names', execute: vi.fn()},
                renameAlias: {label: 'Rename alias', execute: renameAlias},
            }),
        });

        const items = createBuiltInCommandItems(scope, labels, modals(), getShortcut);

        expect(findItem(items, 'editor.qualify-object-names').keywords).toContain('qualify');
        const rename = findItem(items, 'editor.rename-alias');
        expect(rename.group).toBe('Editor');
        expect(rename.shortcut).toBe(getShortcut('rename_alias'));
        await rename.primaryAction.execute();
        expect(renameAlias).toHaveBeenCalledOnce();
    });

    it('should expose a word wrap toggle in the editor group', () => {
        const toggleWordWrap = vi.fn();
        const scope = createScope();
        const items = createBuiltInCommandItems(scope, labels, modals(), getShortcut, {
            wordWrapEnabled: true,
            toggleWordWrap,
        });

        const item = findItem(items, 'editor.toggle-word-wrap');
        expect(item.group).toBe('Editor');
        expect(item.keywords).toEqual(expect.arrayContaining(['wrap', 'line', 'editor']));
    });

    it('should label the word wrap toggle with the opposite of the current state', async () => {
        const toggleWordWrap = vi.fn();
        const scope = createScope();

        const enabled = createBuiltInCommandItems(scope, labels, modals(), getShortcut, {
            wordWrapEnabled: true,
            toggleWordWrap,
        });
        expect(findItem(enabled, 'editor.toggle-word-wrap').title).toBe('Disable word wrap');

        const disabled = createBuiltInCommandItems(scope, labels, modals(), getShortcut, {
            wordWrapEnabled: false,
            toggleWordWrap,
        });
        expect(findItem(disabled, 'editor.toggle-word-wrap').title).toBe('Enable word wrap');
    });

    it('should run the word wrap toggle action', async () => {
        const toggleWordWrap = vi.fn();
        const scope = createScope();
        const items = createBuiltInCommandItems(scope, labels, modals(), getShortcut, {
            wordWrapEnabled: false,
            toggleWordWrap,
        });

        await findItem(items, 'editor.toggle-word-wrap').primaryAction.execute();
        expect(toggleWordWrap).toHaveBeenCalledOnce();
    });

    it('should omit the word wrap toggle when editor actions are not provided', () => {
        const scope = createScope();
        const items = createBuiltInCommandItems(scope, labels, modals(), getShortcut);

        expect(items.find((item) => item.id === 'editor.toggle-word-wrap')).toBeUndefined();
    });

    it('resolves all seven mapped shortcuts from the real definitions', () => {
        const execute = vi.fn();
        const scope = createScope({
            getEditorCommands: () => ({
                run: {label: 'Run statement', execute},
                runAll: {label: 'Run all', execute},
                closeTab: {label: 'Close tab', execute},
            }),
            getResultCommands: () => ({
                copySelectedCells: {count: 1, execute},
            }),
        });
        const getConfiguredShortcut = (id: string) => {
            const def = (shortcutDefs as ShortcutDef[]).find((shortcut) => shortcut.id === id);
            return def ? formatShortcut(def, {}, true) : undefined;
        };
        const items = createBuiltInCommandItems(scope, labels, modals(), getConfiguredShortcut);

        for (const id of [
            'app.open-settings',
            'app.open-connections',
            'tab.close-active',
            'connection.new-console',
            'editor.run',
            'editor.run-all',
            'result.copy-selected-cells',
        ]) {
            expect(findItem(items, id).shortcut, id).toEqual(expect.stringMatching(/\S/));
        }
    });
});
