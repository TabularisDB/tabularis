import {
    useCallback,
    useEffect,
    useEffectEvent,
    useId,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';
import {useTranslation} from 'react-i18next';
import DOMPurify from 'dompurify';
import clsx from 'clsx';
import {ArrowUp, Copy, Loader2, Plus, Replace, Sparkles, Square, TextSelect, X} from 'lucide-react';
import {createRequestId} from '@/api/errors';
import {AiMarkdown} from './AiMarkdown';
import {AiChatModelPicker} from './AiChatModelPicker';
import {useSettings} from '@/hooks/useSettings';
import {useAiChatModels} from '@/hooks/useAiChatModels';
import {Select} from '@/components/ui/Select';
import {useEscapeKey} from '@/hooks/useEscapeKey';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {useToast} from '@/hooks/useToast';
import {ToastProvider} from '@/contexts/ToastProvider';
import {SqlDiff} from '@/components/ui/SqlDiff';
import {
    isCurrentSqlSelection,
    replaceSqlSelection,
    sqlEditProposal,
    schemaReferences,
    selectedStatementContext,
    trackSqlSelection,
    type SqlEditProposal,
    type SqlSelection,
} from '@/utils/aiSqlEdit';
import type {SqlSyntax} from '@/utils/sqlSyntax';
import {toErrorMessage} from '@/utils/errors';
import {isTextCompositionKeyEvent} from '@/utils/keyboardEvents';
import {useColorizedSql} from '@/utils/sqlHighlight';
import type {QueryResult} from '@/types/editor';
import {getChartUnavailableReason, type ResultChartConfig} from '@/utils/resultChart';
import {chartColumns, parseChartReply} from '@/utils/aiResultChart';
import {parseSelectionReply} from '@/utils/aiSelectionReply';

interface AiSqlEditPanelProps {
    selection: SqlSelection;
    docked: boolean;
    connectionId: string;
    database?: string;
    schema?: string;
    syntax: SqlSyntax;
    result?: QueryResult | null;
    onShowChart?: (config: ResultChartConfig) => void;
    onClose: () => void;
}

type Turn = (
    | ({mode: 'edit'; answer: string; rawSql: string} & SqlEditProposal)
    | {mode: 'question' | 'chart'; answer: string}
) & {
    instruction: string;
    provider: string;
    source: string;
};

function SqlBlock({sql}: {sql: string}) {
    // Monaco renders spaces as non-breaking. The pre already preserves indentation.
    const html = useColorizedSql(sql)?.replaceAll('\u00a0', ' ');
    return (
        <pre className="whitespace-pre-wrap [overflow-wrap:anywhere] bg-base p-3 font-mono text-xs leading-5 text-primary">
            {html ? <code dangerouslySetInnerHTML={{__html: DOMPurify.sanitize(html)}} /> : sql}
        </pre>
    );
}

function CopySqlButton({sql}: {sql: string}) {
    const {t} = useTranslation();
    const platform = usePlatformCapabilities();
    const {showToast} = useToast();

    const copySql = async () => {
        try {
            await platform.writeClipboard(sql);
            showToast(t('ai.copiedSql'), {kind: 'success'});
        } catch {
            showToast(t('ai.copySqlFailed'), {kind: 'error'});
        }
    };

    return (
        <button
            type="button"
            onClick={copySql}
            className="flex items-center gap-1.5 rounded-md border border-default px-3 py-1.5 text-xs font-medium text-secondary hover:bg-surface-secondary hover:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus pointer-coarse:min-h-touch"
        >
            <Copy size={14} />
            {t('ai.copySql')}
        </button>
    );
}

export function AiSqlEditPanel({
    selection,
    docked,
    connectionId,
    database,
    schema,
    syntax,
    result,
    onShowChart,
    onClose,
}: AiSqlEditPanelProps) {
    const {t} = useTranslation();
    const client = useTabularisClient();
    const {settings} = useSettings();
    const models = useAiChatModels();
    const model = models.selected;
    const [revisions, setRevisions] = useState<Turn[]>([]);
    const currentResult = useRef(result);
    useLayoutEffect(() => {
        currentResult.current = result;
    }, [result]);
    const [prompt, setPrompt] = useState('');
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const [stale, setStale] = useState(false);
    const [focused, setFocused] = useState(false);
    const titleId = useId();
    const [dialog, setDialog] = useState<HTMLDialogElement | null>(null);
    const input = useRef<HTMLTextAreaElement>(null);
    const transcript = useRef<HTMLDivElement>(null);
    const active = useRef<{cancel?: () => void} | null>(null);
    const latest = revisions.filter((turn) => turn.mode === 'edit').at(-1);
    const chartAvailable = !!result && !!onShowChart && !getChartUnavailableReason(result);
    const inputLabel = t('ai.assistantPrompt');
    const proposal = latest?.options[latest.choice];
    const disabled = pending || !model;
    const changedProvider =
        model && model.provider !== (revisions.at(-1)?.provider ?? settings.aiProvider);
    const cancelRequest = useCallback(() => {
        const request = active.current;
        // Invalidate immediately, even when Stop races a response or precedes generation.
        active.current = null;
        request?.cancel?.();
    }, []);

    useLayoutEffect(() => {
        const node = input.current;
        if (!node) return;
        node.style.height = 'auto';
        if (prompt) node.style.height = `${node.scrollHeight}px`;
    }, [prompt, docked, dialog]);

    useLayoutEffect(() => {
        if (!dialog) return;
        dialog.showModal();
        input.current?.focus();
        return () => dialog.close();
    }, [dialog]);

    const check = useEffectEvent(() => {
        const current = isCurrentSqlSelection(selection);
        setStale(!current);
        if (!current || !latest) return;
        // Typing after the tracked range can add or remove a statement terminator.
        const next = sqlEditProposal(selection, latest.rawSql, syntax);
        if (next && next.options.some((sql, index) => sql !== latest.options[index])) {
            setRevisions((turns) =>
                turns.map((turn) => (turn === latest ? {...latest, options: next.options} : turn)),
            );
        }
    });

    useEffect(() => {
        const untrack = trackSqlSelection(selection);
        const content = selection.editor.onDidChangeModelContent(check);
        const model = selection.editor.onDidChangeModel(check);
        return () => {
            cancelRequest();
            content.dispose();
            model.dispose();
            untrack();
        };
    }, [selection, cancelRequest]);

    useEffect(() => {
        const node = transcript.current;
        if (node) node.scrollTop = node.scrollHeight;
    }, [revisions, pending, error, docked, dialog]);

    const close = () => {
        dialog?.close();
        onClose();
        selection.editor.focus();
    };
    useEscapeKey(!docked || focused, close);

    const fillPrompt = (text: string) => {
        setPrompt(text);
        input.current?.focus();
        // Wait for React to update the controlled textarea before placing the caret.
        queueMicrotask(() => input.current?.setSelectionRange(text.length, text.length));
    };

    const submit = async () => {
        const instruction = prompt.trim();
        if (disabled || !instruction || !model || active.current) return;
        input.current?.focus();
        const request: {cancel?: () => void} = {};
        active.current = request;
        setPending(true);
        setError('');
        try {
            const sql = proposal ?? selection.sql;
            const statement = isCurrentSqlSelection(selection)
                ? selectedStatementContext(selection, syntax)
                : selection.sql;
            const context = await client.call('get_ai_schema_context', {
                connectionId,
                ...(database ? {database} : {}),
                ...(schema ? {schema} : {}),
                references: schemaReferences([statement, sql, instruction]),
            });
            if (active.current !== request) return;
            const requestId = createRequestId();
            request.cancel = () => {
                void client.call('cancel_ai_generation', {requestId}).catch(() => {
                    // Closing a disconnected session can also close its transport.
                });
            };
            const history = revisions
                .filter((turn) => turn.provider === model.provider)
                .slice(-12)
                .map((turn) => ({
                    request: turn.instruction.slice(0, 2000),
                    ...(turn.mode === 'edit' &&
                        turn.answer && {explanation: turn.answer.slice(0, 2000)}),
                    reply: (turn.mode === 'edit' ? turn.options[turn.choice] : turn.answer).slice(
                        0,
                        4000,
                    ),
                }));
            const requestPrompt = JSON.stringify({
                history,
                dialect: syntax.dialect ?? 'generic',
                statement,
                selectedSql: selection.sql,
                proposedSql: proposal,
                columns: chartAvailable && result ? chartColumns(result) : [],
                request: instruction,
            });
            const response = await client.call('generate_ai_query', {
                requestId,
                req: {
                    provider: model.provider,
                    model: model.model,
                    ...(models.reasoningEffort && {reasoningEffort: models.reasoningEffort}),
                    purpose: 'assistant',
                    prompt: requestPrompt,
                    schema: context,
                },
            });
            if (active.current !== request) return;
            const base = {
                instruction,
                provider: model.provider,
                source: models.source ?? model.label,
            };
            let turn: Turn;
            const reply = parseSelectionReply(response);
            if (reply.action === 'chart') {
                if (!chartAvailable || !result || !onShowChart) {
                    setError(t('ai.chartNeedsResult'));
                    return;
                }
                if (currentResult.current !== result) {
                    setError(t('ai.resultChanged'));
                    return;
                }
                const config = parseChartReply(reply.spec, result);
                if (!config || typeof config === 'string') {
                    setError(config || t('ai.invalidChart'));
                    return;
                }
                onShowChart(config);
                const x =
                    config.labelIndex === -1
                        ? t('editor.resultChart.rowNumber')
                        : result.columns[config.labelIndex];
                const series = config.valueIndices.map((index) => result.columns[index]).join(', ');
                const chartType = t(
                    `editor.resultChart.type${config.type[0].toUpperCase()}${config.type.slice(1)}`,
                );
                turn = {
                    ...base,
                    mode: 'chart',
                    answer: reply.markdown || `${chartType} · ${x} / ${series}`,
                };
            } else if (reply.action === 'answer') {
                if (!reply.markdown.trim()) {
                    setError(t('ai.emptyAnswer'));
                    return;
                }
                turn = {...base, mode: 'question', answer: reply.markdown};
            } else {
                if (!isCurrentSqlSelection(selection)) {
                    setStale(true);
                    return;
                }
                const next = sqlEditProposal(selection, reply.sql, syntax);
                if (!next) {
                    setError(t('ai.emptyResponse'));
                    return;
                }
                turn = {...base, ...next, mode: 'edit', rawSql: reply.sql, answer: reply.markdown};
            }
            setRevisions([...revisions, turn]);
            setPrompt((draft) => (draft.trim() === instruction ? '' : draft));
        } catch (err) {
            if (active.current === request) setError(toErrorMessage(err));
        } finally {
            if (active.current === request) {
                active.current = null;
                setPending(false);
            }
        }
    };

    const content = (
        <>
            <header className="flex items-center gap-2 border-b border-default px-4 py-2">
                <Sparkles size={16} className="text-accent" />
                <h2 id={titleId} className="flex-1 text-sm font-semibold">
                    {t('ai.editSelection')}
                </h2>
                <button
                    type="button"
                    aria-label={t('common.close')}
                    onClick={close}
                    className="rounded p-1.5 text-secondary hover:bg-surface-secondary hover:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus pointer-coarse:min-h-touch pointer-coarse:min-w-touch"
                >
                    <X size={16} />
                </button>
            </header>
            <div
                ref={transcript}
                role="log"
                aria-label={t('ai.assist')}
                // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- keyboard users scroll long SQL with the arrow and page keys.
                tabIndex={0}
                className="min-h-0 flex-1 space-y-4 overflow-auto p-4 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
            >
                <div className="overflow-hidden rounded-lg border border-default">
                    <div className="flex items-center gap-2 border-b border-default px-3 py-2 text-xs font-medium text-secondary">
                        <TextSelect size={14} />
                        {t('ai.selectedSql')}
                    </div>
                    <SqlBlock sql={selection.sql} />
                </div>
                {revisions.map((revision, index) => (
                    <div key={index} className="space-y-3">
                        <div className="space-y-1">
                            <p className="ml-auto w-fit max-w-[90%] whitespace-pre-wrap break-words rounded-lg bg-accent-primary/10 px-3 py-2">
                                {revision.instruction}
                            </p>
                            <button
                                type="button"
                                aria-label={t('ai.reuseInstructionLabel', {number: index + 1})}
                                disabled={pending || prompt.length > 0}
                                onClick={() => fillPrompt(revision.instruction)}
                                className="ml-auto block rounded px-2 py-1 text-xs text-secondary enabled:hover:bg-surface-secondary enabled:hover:text-primary disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus pointer-coarse:min-h-touch"
                            >
                                {t('ai.reuseInstruction')}
                            </button>
                        </div>
                        {revision.mode !== 'edit' ? (
                            <div className="min-w-0 break-words text-primary">
                                <span className="text-xs text-secondary">{revision.source}</span>
                                <AiMarkdown text={revision.answer} />
                            </div>
                        ) : (
                            <div className="overflow-hidden rounded-lg border border-default">
                                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-default px-3 py-2 text-xs font-medium text-secondary">
                                    <span className="flex items-center gap-2">
                                        <Sparkles size={14} className="shrink-0 text-accent" />
                                        {t('ai.suggestion')}
                                    </span>
                                    <span className="ml-auto min-w-0 text-right [overflow-wrap:anywhere]">
                                        {revision.source}
                                    </span>
                                </div>
                                {revision.answer && (
                                    <div className="px-3 py-2">
                                        <AiMarkdown text={revision.answer} />
                                    </div>
                                )}
                                {revision === latest ? (
                                    <SqlDiff
                                        key={revision.choice}
                                        before={selection.sql.trim()}
                                        after={revision.options[revision.choice]}
                                    />
                                ) : (
                                    <SqlBlock sql={revision.options[revision.choice]} />
                                )}
                                {revision === latest && (
                                    <div className="flex flex-wrap items-center justify-end gap-2 border-t border-default p-2">
                                        {revision.options.length > 1 && (
                                            <Select
                                                portalTarget={dialog}
                                                variant="micro"
                                                className="mr-auto"
                                                ariaLabel={t('ai.chooseSql')}
                                                value={String(revision.choice)}
                                                options={revision.options.map((_, choice) =>
                                                    String(choice),
                                                )}
                                                labels={Object.fromEntries(
                                                    revision.options.map((_, choice) => [
                                                        choice,
                                                        choice === revision.options.length - 1
                                                            ? t('ai.allSqlBlocks')
                                                            : t('ai.sqlBlock', {
                                                                  number: choice + 1,
                                                              }),
                                                    ]),
                                                )}
                                                disabled={pending || stale}
                                                onChange={(choice) =>
                                                    setRevisions(
                                                        revisions.map((turn) =>
                                                            turn === revision
                                                                ? {
                                                                      ...revision,
                                                                      choice: Number(choice),
                                                                  }
                                                                : turn,
                                                        ),
                                                    )
                                                }
                                            />
                                        )}
                                        <div className="flex flex-wrap items-center justify-end gap-2">
                                            <CopySqlButton
                                                sql={revision.options[revision.choice]}
                                            />
                                            <button
                                                type="button"
                                                disabled={pending || stale}
                                                onClick={() => {
                                                    if (
                                                        replaceSqlSelection(
                                                            selection,
                                                            revision.options[revision.choice],
                                                            syntax,
                                                        )
                                                    )
                                                        close();
                                                    else setStale(true);
                                                }}
                                                className="flex items-center gap-1.5 rounded-md bg-accent-primary px-3 py-1.5 text-xs font-medium text-inverse hover:bg-accent-primary/90 disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus pointer-coarse:min-h-touch"
                                            >
                                                <Replace size={14} />
                                                {t('ai.replaceSelection')}
                                            </button>
                                        </div>
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                ))}
                {pending && (
                    <div role="status" className="flex items-center gap-2 text-xs text-secondary">
                        <Loader2 size={14} className="animate-spin" />
                        {t('ai.generating')}
                    </div>
                )}
            </div>
            <form
                className="space-y-2 p-3"
                onSubmit={(event) => {
                    event.preventDefault();
                    void submit();
                }}
            >
                {stale || error || (!model && !models.loading) ? (
                    <p
                        role="alert"
                        className="max-h-24 overflow-auto break-words text-xs text-accent-error"
                    >
                        {error ||
                            (stale
                                ? t('ai.staleSelection')
                                : models.options.length
                                  ? t('settings.ai.modelPlaceholder')
                                  : t('ai.configRequired'))}
                    </p>
                ) : (
                    <div className="flex items-center justify-between gap-2 px-1 text-xs text-secondary">
                        <button
                            type="button"
                            disabled={pending || !!prompt.trim()}
                            onClick={() => fillPrompt(t('ai.optimizePrompt'))}
                            className="flex shrink-0 items-center gap-1 rounded-full border border-default px-2 py-1 enabled:hover:bg-surface-secondary enabled:hover:text-primary disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus pointer-coarse:min-h-touch"
                        >
                            <Plus size={14} />
                            {t('ai.optimize')}
                        </button>
                        <span className="truncate" title={models.source}>
                            {models.source}
                        </span>
                    </div>
                )}
                {changedProvider && (
                    <p role="status" className="break-words text-xs text-secondary">
                        {t('ai.shareSql', {provider: model.name})}
                    </p>
                )}
                <div className="flex items-end gap-1 rounded-3xl border border-strong bg-base py-1.5 pl-3.5 pr-1.5 shadow-sm focus-within:border-focus has-[textarea:focus-visible]:outline has-[textarea:focus-visible]:outline-2 has-[textarea:focus-visible]:outline-offset-2 has-[textarea:focus-visible]:outline-focus">
                    <textarea
                        ref={input}
                        autoFocus
                        autoComplete="off"
                        rows={1}
                        aria-label={inputLabel}
                        aria-keyshortcuts="Shift+Enter"
                        placeholder={inputLabel}
                        value={prompt}
                        onChange={(event) => setPrompt(event.target.value)}
                        onKeyDown={(event) => {
                            if (
                                event.key === 'Enter' &&
                                !event.shiftKey &&
                                !isTextCompositionKeyEvent(event.nativeEvent)
                            ) {
                                event.preventDefault();
                                event.stopPropagation();
                                void submit();
                            }
                        }}
                        className="my-auto block max-h-32 min-w-0 flex-1 resize-none rounded bg-transparent px-1 py-1.5 text-sm leading-5 text-primary placeholder:truncate placeholder:text-muted focus-visible:outline-none"
                    />
                    <AiChatModelPicker
                        models={models}
                        portalTarget={dialog}
                        disabled={pending}
                        onChange={() => setError('')}
                    />
                    <button
                        type={pending ? 'button' : 'submit'}
                        aria-label={pending ? t('ai.stopGeneration') : t('ai.send')}
                        title={pending ? t('ai.stopGeneration') : t('ai.send')}
                        onClick={
                            pending
                                ? (event) => {
                                      event.preventDefault();
                                      cancelRequest();
                                      setPending(false);
                                      input.current?.focus();
                                  }
                                : undefined
                        }
                        disabled={!pending && (disabled || !prompt.trim())}
                        className={clsx(
                            'flex size-9 shrink-0 items-center justify-center rounded-full transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus pointer-coarse:min-h-touch pointer-coarse:min-w-touch',
                            pending
                                ? 'bg-accent-error/10 text-accent-error hover:bg-accent-error/15'
                                : 'bg-accent-primary text-inverse enabled:hover:bg-accent-primary/90 disabled:bg-surface-tertiary disabled:text-muted',
                        )}
                    >
                        {pending ? (
                            <Square size={15} fill="currentColor" />
                        ) : (
                            <ArrowUp size={20} strokeWidth={2.5} />
                        )}
                    </button>
                </div>
            </form>
        </>
    );

    if (!docked) {
        return (
            <dialog
                ref={setDialog}
                aria-modal="true"
                aria-labelledby={titleId}
                onCancel={close}
                className="fixed inset-y-0 right-0 ml-auto mr-0 h-dvh max-h-dvh w-96 max-w-full border-l border-strong bg-elevated p-0 text-primary shadow-lg open:flex open:flex-col backdrop:bg-base/50"
            >
                {/* A modal dialog makes the app's toast container behind it inert. */}
                <ToastProvider>{content}</ToastProvider>
            </dialog>
        );
    }

    return (
        <aside
            aria-labelledby={titleId}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            className="absolute inset-y-0 right-0 z-40 flex w-96 flex-col border-l border-strong bg-elevated text-primary shadow-lg"
        >
            {content}
        </aside>
    );
}
