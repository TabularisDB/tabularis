import {useEffect} from 'react';
import {useTranslation} from 'react-i18next';
import type {TFunction} from 'i18next';
import type * as Monaco from 'monaco-editor';
import type {DriverCapabilities} from '@/types/plugins';
import type {SqlTextEdit, TextRange} from '@/utils/sqlActions/textEdits';
import type {SqlActionMetadata} from '@/utils/sqlEditorActions';
import type {DialectInput} from '@/utils/sqlSplitter';
import {
    analyzeSqlSmells,
    SQL_SMELL_RULES,
    type SqlSmell,
    type SqlSmellRule,
} from '@/utils/sqlSmells/analyze';
import {
    selectStarFix,
    semicolonFix,
    whereFix,
    type FixSelection,
} from '@/utils/sqlSmells/quickFixes';
import type {SqlDiagnosticsTarget} from './useSqlDiagnostics';

/** Marker owner, apart from `tabularis-sql-diagnostics`. */
export const SQL_SMELLS_OWNER = 'tabularis-sql-smells';
export const SQL_SMELLS_DEBOUNCE_MS = 500;

export interface SqlSmellsOptions {
    dialect: DialectInput;
    capabilities?: DriverCapabilities | null;
    disabledRules: readonly SqlSmellRule[];
    /** Column metadata for the `*` quick-fix, read when a fix is asked for. */
    getMetadata: () => SqlActionMetadata | undefined;
}

type Model = Monaco.editor.ITextModel;

/**
 * A quick-fix: its title, its edits (or `loadEdits`, run only when it is picked)
 * and a range to select once they are applied.
 */
interface SmellFix {
    title: string;
    edits?: SqlTextEdit[];
    loadEdits?: () => Promise<SqlTextEdit[]>;
    select?: FixSelection;
}

interface LazyEdits {
    versionId: number;
    load: () => Promise<SqlTextEdit[]>;
}

/** What the code-action provider of one editor needs. */
interface FixContext {
    model: Model;
    options: SqlSmellsOptions;
    readSmells: SmellReader;
    selectCommand: string;
    /** Offered actions whose edits are built when picked, with the text version they are for. */
    lazyEdits: WeakMap<Monaco.languages.CodeAction, LazyEdits>;
    t: TFunction;
}

const NO_ACTIONS: Monaco.languages.CodeActionList = {actions: [], dispose: () => {}};
// Makes each hook's select command id unique.
let commandCount = 0;
const RULES = new Set<unknown>(SQL_SMELL_RULES);

/** The editor range of a text range of `model`. */
function toRange(model: Model, {start, end}: TextRange): Monaco.IRange {
    const from = model.getPositionAt(start);
    const to = model.getPositionAt(end);
    return {
        startLineNumber: from.lineNumber,
        startColumn: from.column,
        endLineNumber: to.lineNumber,
        endColumn: to.column,
    };
}

function toMarker(
    model: Model,
    monaco: typeof Monaco,
    smell: SqlSmell,
    t: TFunction,
): Monaco.editor.IMarkerData {
    return {
        severity: monaco.MarkerSeverity.Warning,
        message: t(`editor.smells.${smell.rule}`),
        code: smell.rule,
        source: 'Tabularis',
        ...toRange(model, smell),
    };
}

/**
 * The quick-fix for `smell`, or null when it has none. The `*` fix loads
 * columns, so they are loaded only when it is picked (a hover lists it too),
 * and it does nothing when the connection, database or schema changed meanwhile.
 */
function findFix(
    sql: string,
    smell: SqlSmell,
    options: SqlSmellsOptions,
    t: TFunction,
): SmellFix | null {
    if (smell.rule === 'missingSemicolon')
        return {title: t('editor.smells.fixInsertSemicolon'), edits: semicolonFix(smell)};
    if (smell.rule === 'deleteUpdateWithoutWhere') {
        const fix = whereFix(smell, sql);
        return fix && {title: t('editor.smells.fixAddWhere'), ...fix};
    }
    const metadata = options.getMetadata();
    if (smell.rule !== 'selectStar' || !metadata) return null;
    const loadEdits = async () => {
        const edits = await selectStarFix(sql, smell, options.dialect, metadata);
        return options.getMetadata()?.contextKey === metadata.contextKey ? edits : [];
    };
    return {title: t('editor.expandWildcards'), loadEdits};
}

function toWorkspaceEdit(
    model: Model,
    edits: readonly SqlTextEdit[],
    versionId: number,
): Monaco.languages.WorkspaceEdit {
    return {
        edits: edits.map((edit) => ({
            resource: model.uri,
            versionId,
            textEdit: {range: toRange(model, edit), text: edit.text},
        })),
    };
}

/** The smells of the current text: analyzed once per model version. */
type SmellReader = () => readonly SqlSmell[];

function createSmellReader(model: Model, options: SqlSmellsOptions): SmellReader {
    let cache: {versionId: number; smells: SqlSmell[]} | null = null;
    return () => {
        const versionId = model.getVersionId();
        if (cache?.versionId !== versionId) {
            const smells = analyzeSqlSmells(model.getValue(), options.dialect, options);
            cache = {versionId, smells};
        }
        return cache.smells;
    };
}

/**
 * Quick-fixes for the smells in `range` of this editor's model, read from the
 * current text; nothing is offered unless a smell marker is there.
 */
function provideQuickFixes(
    range: Monaco.Range,
    context: Monaco.languages.CodeActionContext,
    fixContext: FixContext,
): Monaco.languages.CodeAction[] {
    const {model, options, readSmells, selectCommand, lazyEdits, t} = fixContext;
    const markers = context.markers.filter((marker) => RULES.has(marker.code));
    if (markers.length === 0) return [];
    const sql = model.getValue();
    const versionId = model.getVersionId();
    const from = model.getOffsetAt(range.getStartPosition());
    const to = model.getOffsetAt(range.getEndPosition());
    const smells = readSmells().filter((smell) => smell.start <= to && smell.end >= from);
    return smells.flatMap((smell) => {
        const fix = findFix(sql, smell, options, t);
        if (!fix || fix.edits?.length === 0) return [];
        const action: Monaco.languages.CodeAction = {
            title: fix.title,
            kind: 'quickfix',
            isPreferred: true,
            diagnostics: markers.filter((marker) => marker.code === smell.rule),
            edit: fix.edits && toWorkspaceEdit(model, fix.edits, versionId),
            command: fix.select && {
                id: selectCommand,
                title: fix.title,
                arguments: [fix.select.start, fix.select.end, fix.select.text],
            },
        };
        if (fix.loadEdits) lazyEdits.set(action, {versionId, load: fix.loadEdits});
        return [action];
    });
}

/**
 * Builds the edit of an action offered without one, versioned to the text it
 * was offered for: Monaco refuses it if the text changed since.
 */
async function resolveQuickFix(
    action: Monaco.languages.CodeAction,
    {model, lazyEdits}: FixContext,
): Promise<Monaco.languages.CodeAction> {
    const lazy = lazyEdits.get(action);
    if (!lazy) return action;
    const edits = await lazy.load();
    if (edits.length > 0 && !model.isDisposed()) {
        action.edit = toWorkspaceEdit(model, edits, lazy.versionId);
    }
    return action;
}

/**
 * Publishes advisory SQL smells as warning markers on the editor's model and
 * offers quick-fixes for them. Analysis runs at once when the options change
 * and is debounced while typing. Disabled, with markers removed, while
 * `options` is undefined.
 */
export function useSqlSmells(
    target: SqlDiagnosticsTarget | null,
    options: SqlSmellsOptions | undefined,
) {
    const {t} = useTranslation();
    const editor = target?.editor;
    const monaco = target?.monaco;

    useEffect(() => {
        const model = editor?.getModel();
        if (!editor || !monaco || !model || !options) return;

        const fixContext: FixContext = {
            model,
            options,
            readSmells: createSmellReader(model, options),
            selectCommand: `tabularis.sqlSmells.select.${(commandCount += 1)}`,
            lazyEdits: new WeakMap(),
            t,
        };
        const {readSmells, selectCommand} = fixContext;
        // Code-action edits cannot set the selection: this command selects a fix's placeholder.
        // It runs after the edit, so a refused edit leaves the expected text elsewhere: select nothing.
        const command = monaco.editor.registerCommand(
            selectCommand,
            (_accessor, start, end, text) => {
                if (typeof start !== 'number' || typeof end !== 'number') return;
                if (model.getValue().slice(start, end) !== text) return;
                editor.setSelection(toRange(model, {start, end}));
                editor.focus();
            },
        );
        const publish = () => {
            if (model.isDisposed()) return;
            monaco.editor.setModelMarkers(
                model,
                SQL_SMELLS_OWNER,
                readSmells().map((smell) => toMarker(model, monaco, smell, t)),
            );
        };
        let timer: ReturnType<typeof setTimeout> | null = null;
        const subscription = model.onDidChangeContent(() => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(publish, SQL_SMELLS_DEBOUNCE_MS);
        });
        // Every editor shares the `sql` language: answer for this model only.
        const provider = monaco.languages.registerCodeActionProvider(model.getLanguageId(), {
            provideCodeActions: (codeModel, range, context) =>
                codeModel === model
                    ? {actions: provideQuickFixes(range, context, fixContext), dispose: () => {}}
                    : NO_ACTIONS,
            resolveCodeAction: (action) => resolveQuickFix(action, fixContext),
        });
        publish();

        return () => {
            subscription.dispose();
            provider.dispose();
            command.dispose();
            if (timer) clearTimeout(timer);
            if (!model.isDisposed()) monaco.editor.setModelMarkers(model, SQL_SMELLS_OWNER, []);
        };
    }, [editor, monaco, options, t]);
}
