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
    toggleBookmark: 'Toggle Bookmark',
    nextBookmark: 'Go to Next Bookmark',
    previousBookmark: 'Go to Previous Bookmark',
    clearBookmarks: 'Clear Bookmarks',
    expandWildcards: 'Expand SELECT *',
    insertSemicolons: 'Insert missing semicolons',
    qualifyObjectNames: 'Qualify object names',
    renameAlias: 'Rename alias',
};

const actions = () => ({
    run: vi.fn(),
    runStatementAndAdvance: vi.fn(),
    runAll: vi.fn(),
    saveSqlFile: vi.fn(),
    closeTab: vi.fn(),
    aiGenerate: vi.fn(),
    aiExplain: vi.fn(),
    toggleBookmark: vi.fn(),
    nextBookmark: vi.fn(),
    previousBookmark: vi.fn(),
    clearBookmarks: vi.fn(),
    expandWildcards: vi.fn(),
    insertSemicolons: vi.fn(),
    qualifyObjectNames: vi.fn(),
    renameAlias: vi.fn(),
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

        expect(Object.keys(commands)).toEqual(['closeTab', 'run', 'runStatementAndAdvance']);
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

    it('offers the bookmark commands when the editor has bookmarks, even read-only', () => {
        const bookmarkKeys = [
            'toggleBookmark',
            'nextBookmark',
            'previousBookmark',
            'clearBookmarks',
        ];
        const create = (hasBookmarks: boolean) =>
            createActiveEditorCommands({
                tabType: 'console',
                hasConnection: true,
                hasRunnableQuery: true,
                isReadOnly: true,
                isLoading: false,
                canSaveSqlFile: false,
                statementCount: 1,
                aiEnabled: false,
                hasBookmarks,
                labels,
                actions: actions(),
            });

        expect(Object.keys(create(true))).toEqual(['closeTab', ...bookmarkKeys]);
        expect(create(true).nextBookmark?.label).toBe('Go to Next Bookmark');
        expect(Object.keys(create(false))).toEqual(['closeTab']);
    });

    it('leaves the bookmark commands out on a table tab, whose editor is hidden', () => {
        const commands = createActiveEditorCommands({
            tabType: 'table',
            hasConnection: true,
            hasRunnableQuery: true,
            isReadOnly: false,
            isLoading: false,
            canSaveSqlFile: false,
            statementCount: 0,
            aiEnabled: false,
            hasBookmarks: true,
            labels,
            actions: actions(),
        });

        expect(commands.toggleBookmark).toBeUndefined();
        expect(commands.nextBookmark).toBeUndefined();
        expect(commands.clearBookmarks).toBeUndefined();
    });

    it('offers the SQL actions in an editable console with text', () => {
        const create = (overrides: {
            hasSqlActions?: boolean;
            isReadOnly?: boolean;
            hasRunnableQuery?: boolean;
        }) =>
            createActiveEditorCommands({
                tabType: 'console',
                hasConnection: false,
                hasRunnableQuery: overrides.hasRunnableQuery ?? true,
                isReadOnly: overrides.isReadOnly ?? false,
                isLoading: false,
                canSaveSqlFile: false,
                statementCount: 1,
                aiEnabled: false,
                hasSqlActions: overrides.hasSqlActions ?? true,
                labels,
                actions: actions(),
            });

        expect(Object.keys(create({}))).toEqual([
            'closeTab',
            'expandWildcards',
            'insertSemicolons',
            'qualifyObjectNames',
            'renameAlias',
        ]);
        expect(create({}).expandWildcards?.label).toBe('Expand SELECT *');
        expect(create({}).renameAlias?.label).toBe('Rename alias');
        expect(Object.keys(create({hasSqlActions: false}))).toEqual(['closeTab']);
        expect(Object.keys(create({isReadOnly: true}))).toEqual(['closeTab']);
        expect(Object.keys(create({hasRunnableQuery: false}))).toEqual(['closeTab']);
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

        expect(Object.keys(commands)).toEqual(['closeTab']);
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
    it.each(['compare', 'plugin-workspace'] as const)(
        'disables SQL, AI and save commands for a %s tab even with stale SQL state',
        (tabType) => {
            const commands = createActiveEditorCommands({
                tabType,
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
        },
    );
});
