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
    labels: {
        run: string;
        runStatementAndAdvance: string;
        runAll: string;
        saveSqlFile: string;
        closeTab: string;
        aiGenerate: string;
        aiExplain: string;
        compactSql: string;
    };
    actions: {
        run: () => void | Promise<void>;
        runStatementAndAdvance: () => void | Promise<void>;
        runAll: () => void | Promise<void>;
        saveSqlFile: () => void | Promise<void>;
        closeTab: () => void | Promise<void>;
        aiGenerate: () => void;
        aiExplain: () => void;
        compactSql: () => void | Promise<void>;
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
    // Rewrites the console's own text, so it needs SQL but no connection.
    const compactSqlCommand: EditorCommands =
        tabType === 'console' && hasRunnableQuery && !isReadOnly
            ? {compactSql: {label: labels.compactSql, execute: actions.compactSql}}
            : {};

    const canRun =
        hasConnection &&
        hasRunnableQuery &&
        !isReadOnly &&
        !isLoading &&
        tabType !== 'notebook' &&
        tabType !== 'users' &&
        tabType !== 'sessions' &&
        tabType !== 'plugin-workspace';

    if (!canRun) {
        return {...closeTabCommand, ...saveSqlFileCommand, ...compactSqlCommand, ...aiCommands};
    }

    return {
        ...closeTabCommand,
        ...saveSqlFileCommand,
        ...compactSqlCommand,
        ...aiCommands,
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
