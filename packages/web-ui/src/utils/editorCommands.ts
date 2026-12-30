import type {EditorCommands} from '@/types/commands';
import type {Tab} from '@/types/editor';

interface CreateActiveEditorCommandsOptions {
    tabType: Tab['type'];
    hasConnection: boolean;
    hasRunnableQuery: boolean;
    isReadOnly: boolean;
    isLoading: boolean;
    canSaveSqlFile: boolean;
    statementCount: number;
    aiEnabled: boolean;
    /** The tab's editor has line bookmarks (#1868); they work in read-only tabs too. */
    hasBookmarks?: boolean;
    /** The tab's editor has the SQL actions (#1777): expand `*`, `;`, qualify, rename alias. */
    hasSqlActions?: boolean;
    labels: {
        run: string;
        runStatementAndAdvance: string;
        runAll: string;
        saveSqlFile: string;
        closeTab: string;
        aiGenerate: string;
        aiExplain: string;
        toggleBookmark?: string;
        nextBookmark?: string;
        previousBookmark?: string;
        clearBookmarks?: string;
        expandWildcards?: string;
        insertSemicolons?: string;
        qualifyObjectNames?: string;
        renameAlias?: string;
    };
    actions: {
        run: () => void | Promise<void>;
        runStatementAndAdvance: () => void | Promise<void>;
        runAll: () => void | Promise<void>;
        saveSqlFile: () => void | Promise<void>;
        closeTab: () => void | Promise<void>;
        aiGenerate: () => void;
        aiExplain: () => void;
        toggleBookmark?: () => void;
        nextBookmark?: () => void;
        previousBookmark?: () => void;
        clearBookmarks?: () => void;
        expandWildcards?: () => void;
        insertSemicolons?: () => void;
        qualifyObjectNames?: () => void;
        renameAlias?: () => void;
    };
}

export function createActiveEditorCommands({
    tabType,
    hasConnection,
    hasRunnableQuery,
    isReadOnly,
    isLoading,
    canSaveSqlFile,
    statementCount,
    aiEnabled,
    hasBookmarks = false,
    hasSqlActions = false,
    labels,
    actions,
}: CreateActiveEditorCommandsOptions): EditorCommands {
    const closeTabCommand: EditorCommands = {
        closeTab: {label: labels.closeTab, execute: actions.closeTab},
    };
    const saveSqlFileCommand: EditorCommands =
        tabType === 'console' && canSaveSqlFile
            ? {
                  saveSqlFile: {
                      label: labels.saveSqlFile,
                      execute: actions.saveSqlFile,
                  },
              }
            : {};
    const aiCommands: EditorCommands =
        aiEnabled && hasConnection && tabType === 'console'
            ? {
                  aiGenerate: {label: labels.aiGenerate, execute: actions.aiGenerate},
                  ...(hasRunnableQuery
                      ? {aiExplain: {label: labels.aiExplain, execute: actions.aiExplain}}
                      : {}),
              }
            : {};
    const bookmarkCommands: EditorCommands = {};
    if (hasBookmarks && tabType === 'console') {
        for (const key of [
            'toggleBookmark',
            'nextBookmark',
            'previousBookmark',
            'clearBookmarks',
        ] as const) {
            const label = labels[key];
            const execute = actions[key];
            if (label && execute) bookmarkCommands[key] = {label, execute};
        }
    }

    // They rewrite the SQL text, so only an editable console with text gets them.
    const sqlActionCommands: EditorCommands = {};
    if (hasSqlActions && tabType === 'console' && !isReadOnly && hasRunnableQuery) {
        const keys = [
            'expandWildcards',
            'insertSemicolons',
            'qualifyObjectNames',
            'renameAlias',
        ] as const;
        for (const key of keys) {
            const label = labels[key];
            const execute = actions[key];
            if (label && execute) sqlActionCommands[key] = {label, execute};
        }
    }

    const canRun =
        hasConnection &&
        hasRunnableQuery &&
        !isReadOnly &&
        !isLoading &&
        tabType !== 'notebook' &&
        tabType !== 'users' &&
        tabType !== 'sessions' &&
        tabType !== 'compare' &&
        tabType !== 'plugin-workspace';

    if (!canRun) {
        return {
            ...closeTabCommand,
            ...saveSqlFileCommand,
            ...aiCommands,
            ...bookmarkCommands,
            ...sqlActionCommands,
        };
    }

    return {
        ...closeTabCommand,
        ...saveSqlFileCommand,
        ...aiCommands,
        ...bookmarkCommands,
        ...sqlActionCommands,
        run: {label: labels.run, execute: actions.run},
        // Statement-based, so only SQL consoles; offered for any statement count
        // to keep its shortcut discoverable (on one statement it just runs it).
        ...(tabType === 'console'
            ? {
                  runStatementAndAdvance: {
                      label: labels.runStatementAndAdvance,
                      execute: actions.runStatementAndAdvance,
                  },
              }
            : {}),
        ...(tabType === 'console' && statementCount > 1
            ? {runAll: {label: labels.runAll, execute: actions.runAll}}
            : {}),
    };
}
