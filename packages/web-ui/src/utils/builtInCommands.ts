import type {CommandScope} from '@/types/commands';
import type {TableTarget} from '@/types/databaseObjects';
import type {PaletteItem} from '@/types/palette';
import {requestOpenDataFiles} from './dataFiles';
import {createTableCountRequest, createTableConsoleRequest} from './databaseObjectActions';
import {PINNED_PALETTE_RELEVANCE} from './paletteItems';
import {requestShortcutsOverlay} from './shortcutsOverlay';
import type {TableTransferCommands} from './tableTransferCommands';

interface BuiltInCommandLabels {
    openSettings: string;
    openConnections: string;
    openDataFile: string;
    showShortcuts: string;
    newConsole: string;
    openTableInConsole: string;
    inspectTable: string;
    generateSql: string;
    countRows: string;
    exportTableToSql?: string;
    importTableFromSql?: string;
    compareData?: string;
    navigationCategory: string;
    connectionCategory: string;
    editorCategory: string;
    tableCategory: string;
    resultCategory: string;
    toggleWordWrapEnable: string;
    toggleWordWrapDisable: string;
    copySelectedCells: (count: number) => string;
    copySelectedRows: (count: number) => string;
    copySelectedColumns: (count: number) => string;
    copyColumnValuesAsSqlIn: string;
    copyAllRows: (count?: number) => string;
}

/** Commands that open a modal the palette itself owns, rather than navigating. */
interface BuiltInCommandModals {
    inspect: (target: TableTarget) => void;
    generateSql: (target: TableTarget) => void;
}

/** Editor-scoped commands that depend on live editor state. */
interface BuiltInCommandEditorActions {
    wordWrapEnabled: boolean;
    toggleWordWrap: () => void;
}

export function createBuiltInCommandItems(
    scope: CommandScope,
    labels: BuiltInCommandLabels,
    modals: BuiltInCommandModals,
    getShortcut: (shortcutId: string) => string | undefined,
    editorActions?: BuiltInCommandEditorActions,
    tableTransfer?: TableTransferCommands,
): PaletteItem[] {
    const items: PaletteItem[] = [
        {
            id: 'app.open-settings',
            shortcut: getShortcut('open_settings'),
            title: labels.openSettings,
            group: labels.navigationCategory,
            keywords: ['preferences', 'configuration'],
            icon: 'command',
            primaryAction: {
                id: 'app.open-settings',
                label: labels.openSettings,
                execute: () => scope.runtime.navigate('/settings'),
            },
        },
        {
            id: 'app.open-connections',
            shortcut: getShortcut('open_connections'),
            title: labels.openConnections,
            group: labels.navigationCategory,
            keywords: ['connection', 'manager', 'database'],
            icon: 'command',
            primaryAction: {
                id: 'app.open-connections',
                label: labels.openConnections,
                execute: () => scope.runtime.navigate('/connections'),
            },
        },
        {
            id: 'app.open-data-file',
            title: labels.openDataFile,
            group: labels.navigationCategory,
            keywords: ['csv', 'tsv', 'json', 'ndjson', 'parquet', 'file', 'import'],
            icon: 'command',
            primaryAction: {
                id: 'app.open-data-file',
                label: labels.openDataFile,
                execute: () => requestOpenDataFiles(),
            },
        },
        {
            id: 'app.show-shortcuts',
            shortcut: getShortcut('show_shortcuts'),
            title: labels.showShortcuts,
            group: labels.navigationCategory,
            keywords: ['keyboard', 'shortcuts', 'keybindings', 'hotkeys', 'help'],
            icon: 'command',
            primaryAction: {
                id: 'app.show-shortcuts',
                label: labels.showShortcuts,
                execute: () => requestShortcutsOverlay(),
            },
        },
    ];

    if (scope.connectionId) {
        const connectionId = scope.connectionId;
        items.push({
            id: 'connection.new-console',
            shortcut: scope.getEditorCommands ? getShortcut('new_tab') : undefined,
            title: labels.newConsole,
            group: labels.editorCategory,
            keywords: ['sql', 'query', 'console', 'editor'],
            icon: 'new-console',
            primaryAction: {
                id: 'connection.new-console',
                label: labels.newConsole,
                execute: () =>
                    scope.runtime.openEditor({
                        kind: 'console',
                        initialQuery: '',
                        preventAutoRun: true,
                        ...(scope.table?.schema ? {schema: scope.table.schema} : {}),
                        targetConnectionId: connectionId,
                    }),
            },
        });
    }

    if (editorActions) {
        const label = editorActions.wordWrapEnabled
            ? labels.toggleWordWrapDisable
            : labels.toggleWordWrapEnable;
        items.push({
            id: 'editor.toggle-word-wrap',
            title: label,
            group: labels.editorCategory,
            keywords: ['wrap', 'line', 'editor'],
            icon: 'command',
            primaryAction: {
                id: 'editor.toggle-word-wrap',
                label,
                execute: editorActions.toggleWordWrap,
            },
        });
    }

    if (scope.table) {
        const table = scope.table;

        items.push(
            {
                id: 'table.open-in-console',
                title: labels.openTableInConsole,
                description: table.tableName,
                group: labels.tableCategory,
                keywords: ['sql', 'query', 'console'],
                icon: 'command',
                relevance: PINNED_PALETTE_RELEVANCE,
                primaryAction: {
                    id: 'table.open-in-console',
                    label: labels.openTableInConsole,
                    execute: () =>
                        scope.runtime.openEditor(
                            createTableConsoleRequest(
                                {
                                    connectionId: table.connectionId,
                                    objectName: table.tableName,
                                    schema: table.schema,
                                },
                                scope.driver,
                            ),
                        ),
                },
            },
            {
                id: 'table.inspect',
                title: labels.inspectTable,
                description: table.tableName,
                group: labels.tableCategory,
                keywords: ['schema', 'structure', 'columns'],
                icon: 'inspect',
                relevance: PINNED_PALETTE_RELEVANCE,
                primaryAction: {
                    id: 'table.inspect',
                    label: labels.inspectTable,
                    execute: () => modals.inspect(table),
                },
            },
            {
                id: 'table.generate-sql',
                title: labels.generateSql,
                description: table.tableName,
                group: labels.tableCategory,
                keywords: ['ddl', 'insert', 'update', 'template'],
                icon: 'generate-sql',
                relevance: PINNED_PALETTE_RELEVANCE,
                primaryAction: {
                    id: 'table.generate-sql',
                    label: labels.generateSql,
                    execute: () => modals.generateSql(table),
                },
            },
            {
                id: 'table.count-rows',
                title: labels.countRows,
                description: table.tableName,
                group: labels.tableCategory,
                keywords: ['count', 'rows', 'total'],
                icon: 'count',
                relevance: PINNED_PALETTE_RELEVANCE,
                primaryAction: {
                    id: 'table.count-rows',
                    label: labels.countRows,
                    execute: () =>
                        scope.runtime.openEditor(
                            createTableCountRequest(
                                {
                                    connectionId: table.connectionId,
                                    objectName: table.tableName,
                                    schema: table.schema,
                                },
                                scope.driver,
                            ),
                        ),
                },
            },
        );
    }

    // Registered by the explorer sidebar for its selected node (#709).
    const exportTable = tableTransfer?.exportTable;
    if (exportTable && labels.exportTableToSql) {
        items.push({
            id: 'table.export-to-sql',
            title: labels.exportTableToSql,
            description: exportTable.description,
            group: labels.tableCategory,
            keywords: ['export', 'sql', 'dump', 'backup', 'table', 'file'],
            icon: 'command',
            primaryAction: {
                id: 'table.export-to-sql',
                label: labels.exportTableToSql,
                execute: exportTable.run,
            },
        });
    }
    const importTable = tableTransfer?.importTable;
    if (importTable && labels.importTableFromSql) {
        items.push({
            id: 'table.import-from-sql',
            title: labels.importTableFromSql,
            description: importTable.description,
            group: labels.tableCategory,
            keywords: ['import', 'sql', 'restore', 'table', 'file'],
            icon: 'command',
            primaryAction: {
                id: 'table.import-from-sql',
                label: labels.importTableFromSql,
                execute: importTable.run,
            },
        });
    }
    const compareData = tableTransfer?.compareData;
    if (compareData && labels.compareData) {
        items.push({
            id: 'table.compare-data',
            title: labels.compareData,
            description: compareData.description,
            group: labels.tableCategory,
            keywords: ['compare', 'data', 'diff', 'difference', 'sync', 'table', 'rows'],
            icon: 'command',
            primaryAction: {
                id: 'table.compare-data',
                label: labels.compareData,
                execute: compareData.run,
            },
        });
    }

    const editorCommands = scope.getEditorCommands?.();
    const addEditorCommand = (
        id: string,
        command: {label: string; execute: () => void | Promise<void>},
        keywords: string[],
        shortcutId?: string,
    ) => {
        items.push({
            id,
            title: command.label,
            shortcut: shortcutId ? getShortcut(shortcutId) : undefined,
            group: labels.editorCategory,
            keywords,
            icon: 'command',
            relevance: PINNED_PALETTE_RELEVANCE,
            primaryAction: {
                id,
                label: command.label,
                execute: command.execute,
            },
        });
    };

    if (editorCommands?.run) {
        addEditorCommand(
            'editor.run',
            editorCommands.run,
            ['run', 'execute', 'query', 'selection', 'statement'],
            'run_query_editor',
        );
    }
    if (editorCommands?.runStatementAndAdvance) {
        addEditorCommand(
            'editor.run-statement-and-advance',
            editorCommands.runStatementAndAdvance,
            ['run', 'execute', 'statement', 'next', 'step', 'advance'],
            'run_statement_and_advance',
        );
    }
    if (editorCommands?.runAll) {
        addEditorCommand(
            'editor.run-all',
            editorCommands.runAll,
            ['run', 'execute', 'query', 'all', 'statements'],
            'run_all_editor',
        );
    }
    if (editorCommands?.saveSqlFile) {
        addEditorCommand('editor.save-sql-file', editorCommands.saveSqlFile, [
            'save',
            'sql',
            'file',
        ]);
    }
    if (editorCommands?.closeTab) {
        addEditorCommand(
            'tab.close-active',
            editorCommands.closeTab,
            ['close', 'tab', 'editor'],
            'close_tab',
        );
    }

    if (editorCommands?.aiGenerate) {
        addEditorCommand('editor.ai-generate', editorCommands.aiGenerate, [
            'ai',
            'generate',
            'sql',
            'prompt',
        ]);
    }
    if (editorCommands?.aiExplain) {
        addEditorCommand('editor.ai-explain', editorCommands.aiExplain, ['ai', 'explain', 'query']);
    }
    const bookmarkCommands = [
        [
            'toggleBookmark',
            'editor.toggle-bookmark',
            ['toggle', 'add', 'remove'],
            'toggle_bookmark',
        ],
        ['nextBookmark', 'editor.next-bookmark', ['next', 'go', 'jump'], 'next_bookmark'],
        [
            'previousBookmark',
            'editor.previous-bookmark',
            ['previous', 'go', 'jump'],
            'previous_bookmark',
        ],
        ['clearBookmarks', 'editor.clear-bookmarks', ['clear', 'remove', 'all'], 'clear_bookmarks'],
    ] as const;
    for (const [key, id, keywords, shortcutId] of bookmarkCommands) {
        const command = editorCommands?.[key];
        if (command)
            addEditorCommand(id, command, ['bookmark', 'line', 'mark', ...keywords], shortcutId);
    }

    if (editorCommands?.expandWildcards) {
        addEditorCommand('editor.expand-wildcards', editorCommands.expandWildcards, [
            'expand',
            'wildcard',
            'star',
            'select',
            'columns',
        ]);
    }
    if (editorCommands?.insertSemicolons) {
        addEditorCommand('editor.insert-semicolons', editorCommands.insertSemicolons, [
            'insert',
            'semicolon',
            'statement',
            'terminator',
        ]);
    }
    if (editorCommands?.qualifyObjectNames) {
        addEditorCommand('editor.qualify-object-names', editorCommands.qualifyObjectNames, [
            'qualify',
            'column',
            'alias',
            'prefix',
            'table',
        ]);
    }
    if (editorCommands?.renameAlias) {
        addEditorCommand(
            'editor.rename-alias',
            editorCommands.renameAlias,
            ['rename', 'alias', 'cte', 'refactor'],
            'rename_alias',
        );
    }

    const resultCommands = scope.getResultCommands?.();
    const addResultCommand = (
        id: string,
        title: string,
        execute: () => void | Promise<void>,
        description?: string,
        shortcutId?: string,
    ) => {
        items.push({
            id,
            title,
            description,
            shortcut: shortcutId ? getShortcut(shortcutId) : undefined,
            group: labels.resultCategory,
            keywords: ['copy', 'clipboard', 'result', 'selection'],
            icon: 'copy',
            relevance: PINNED_PALETTE_RELEVANCE,
            primaryAction: {id, label: title, execute},
        });
    };

    if (resultCommands?.copySelectedCells) {
        const command = resultCommands.copySelectedCells;
        addResultCommand(
            'result.copy-selected-cells',
            labels.copySelectedCells(command.count),
            command.execute,
            undefined,
            'copy_selection',
        );
    }
    if (resultCommands?.copySelectedRows) {
        const command = resultCommands.copySelectedRows;
        addResultCommand(
            'result.copy-selected-rows',
            labels.copySelectedRows(command.count),
            command.execute,
        );
    }
    if (resultCommands?.copySelectedColumns) {
        const command = resultCommands.copySelectedColumns;
        addResultCommand(
            'result.copy-selected-columns',
            labels.copySelectedColumns(command.count),
            command.execute,
        );
    }
    if (resultCommands?.copyColumnValuesAsSqlIn) {
        const command = resultCommands.copyColumnValuesAsSqlIn;
        addResultCommand(
            'result.copy-column-values-as-sql-in',
            labels.copyColumnValuesAsSqlIn,
            command.execute,
            command.columnName,
        );
    }
    if (resultCommands?.copyAllRows) {
        const command = resultCommands.copyAllRows;
        addResultCommand(
            'result.copy-all-rows',
            labels.copyAllRows(command.count),
            command.execute,
        );
    }

    return items;
}
