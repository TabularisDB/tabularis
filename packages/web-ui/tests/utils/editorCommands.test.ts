import {describe, expect, it, vi} from 'vitest';

import {createActiveEditorCommands} from '@/utils/editorCommands';

const labels = {
    run: 'Run statement',
    runStatementAndAdvance: 'Run statement and move to next',
    runAll: 'Run all',
    saveSqlFile: 'Save SQL file',
    closeTab: 'Close tab',
    aiGenerate: 'AI Assist: Generate SQL',
    aiExplain: 'AI Assist: Explain',
    compactSql: 'Compact SQL',
};

const actions = () => ({
    run: vi.fn(),
    runStatementAndAdvance: vi.fn(),
    runAll: vi.fn(),
    saveSqlFile: vi.fn(),
    closeTab: vi.fn(),
    aiGenerate: vi.fn(),
    aiExplain: vi.fn(),
    compactSql: vi.fn(),
});

describe('createActiveEditorCommands', () => {
    it('should expose all applicable commands for a multi-statement console', () => {
        const commands = createActiveEditorCommands({
            tabType: 'console',
            hasConnection: true,
            hasRunnableQuery: true,
            isReadOnly: false,
            isLoading: false,
            canSaveSqlFile: true,
            statementCount: 2,
            aiEnabled: false,
            labels,
            actions: actions(),
        });

        expect(Object.keys(commands)).toEqual([
            'closeTab',
            'saveSqlFile',
            'compactSql',
            'run',
            'runStatementAndAdvance',
            'runAll',
        ]);
        expect(commands.run?.label).toBe('Run statement');
        expect(commands.runStatementAndAdvance?.label).toBe('Run statement and move to next');
    });

    it('should offer run statement and move to next in a single-statement console', () => {
        const commandActions = actions();
        const commands = createActiveEditorCommands({
            tabType: 'console',
            hasConnection: true,
            hasRunnableQuery: true,
            isReadOnly: false,
            isLoading: false,
            canSaveSqlFile: false,
            statementCount: 1,
            aiEnabled: false,
            labels,
            actions: commandActions,
        });

        expect(Object.keys(commands)).toEqual([
            'closeTab',
            'compactSql',
            'run',
            'runStatementAndAdvance',
        ]);
        commands.runStatementAndAdvance?.execute();
        expect(commandActions.runStatementAndAdvance).toHaveBeenCalledOnce();
    });

    it('should keep close tab available when the console cannot run', () => {
        const commands = createActiveEditorCommands({
            tabType: 'console',
            hasConnection: false,
            hasRunnableQuery: false,
            isReadOnly: false,
            isLoading: false,
            canSaveSqlFile: false,
            statementCount: 0,
            aiEnabled: false,
            labels,
            actions: actions(),
        });

        expect(Object.keys(commands)).toEqual(['closeTab']);
    });

    it('should run table tabs without SQL text but omit console-only commands', () => {
        const commands = createActiveEditorCommands({
            tabType: 'table',
            hasConnection: true,
            hasRunnableQuery: true,
            isReadOnly: false,
            isLoading: false,
            canSaveSqlFile: false,
            statementCount: 0,
            aiEnabled: false,
            labels,
            actions: actions(),
        });

        expect(Object.keys(commands)).toEqual(['closeTab', 'run']);
    });

    it('should not offer run commands while a query is loading', () => {
        const commands = createActiveEditorCommands({
            tabType: 'console',
            hasConnection: true,
            hasRunnableQuery: true,
            isReadOnly: false,
            isLoading: true,
            canSaveSqlFile: false,
            statementCount: 2,
            aiEnabled: false,
            labels,
            actions: actions(),
        });

        expect(Object.keys(commands)).toEqual(['closeTab', 'compactSql']);
    });

    it('should offer AI commands in a console when AI is enabled', () => {
        const commands = createActiveEditorCommands({
            tabType: 'console',
            hasConnection: true,
            hasRunnableQuery: true,
            isReadOnly: true,
            isLoading: false,
            canSaveSqlFile: false,
            statementCount: 1,
            aiEnabled: true,
            labels,
            actions: actions(),
        });

        expect(Object.keys(commands)).toEqual(['closeTab', 'aiGenerate', 'aiExplain']);
    });

    it('should offer only AI generate when the console is empty', () => {
        const commands = createActiveEditorCommands({
            tabType: 'console',
            hasConnection: true,
            hasRunnableQuery: false,
            isReadOnly: false,
            isLoading: false,
            canSaveSqlFile: false,
            statementCount: 0,
            aiEnabled: true,
            labels,
            actions: actions(),
        });

        expect(Object.keys(commands)).toEqual(['closeTab', 'aiGenerate']);
    });

    it('should not offer AI commands outside a console', () => {
        const commands = createActiveEditorCommands({
            tabType: 'table',
            hasConnection: true,
            hasRunnableQuery: true,
            isReadOnly: false,
            isLoading: false,
            canSaveSqlFile: false,
            statementCount: 0,
            aiEnabled: true,
            labels,
            actions: actions(),
        });

        expect(commands.aiGenerate).toBeUndefined();
        expect(commands.aiExplain).toBeUndefined();
    });
    it('disables SQL, AI and save commands for a plugin workspace even with stale SQL state', () => {
        const commands = createActiveEditorCommands({
            tabType: 'plugin-workspace',
            hasConnection: true,
            hasRunnableQuery: true,
            isReadOnly: false,
            isLoading: false,
            canSaveSqlFile: true,
            statementCount: 3,
            aiEnabled: true,
            labels,
            actions: actions(),
        });
        expect(Object.keys(commands)).toEqual(['closeTab']);
    });

    it('should offer Compact SQL for console text without a connection', async () => {
        const handlers = actions();
        const commands = createActiveEditorCommands({
            tabType: 'console',
            hasConnection: false,
            hasRunnableQuery: true,
            isReadOnly: false,
            isLoading: false,
            canSaveSqlFile: false,
            statementCount: 1,
            aiEnabled: false,
            labels,
            actions: handlers,
        });

        expect(Object.keys(commands)).toEqual(['closeTab', 'compactSql']);
        expect(commands.compactSql?.label).toBe('Compact SQL');
        await commands.compactSql?.execute();
        expect(handlers.compactSql).toHaveBeenCalledOnce();
    });

    it.each([
        ['an empty console', 'console', false, false],
        ['a read-only console', 'console', true, true],
        ['a table tab', 'table', true, false],
        ['a notebook', 'notebook', true, false],
    ] as const)(
        'should not offer Compact SQL in %s',
        (_name, tabType, hasRunnableQuery, isReadOnly) => {
            const commands = createActiveEditorCommands({
                tabType,
                hasConnection: true,
                hasRunnableQuery,
                isReadOnly,
                isLoading: false,
                canSaveSqlFile: false,
                statementCount: 1,
                aiEnabled: false,
                labels,
                actions: actions(),
            });

            expect(commands.compactSql).toBeUndefined();
        },
    );
});
