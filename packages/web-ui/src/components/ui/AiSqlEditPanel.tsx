import {useEffect, useId, useLayoutEffect, useRef, useState} from 'react';
import {useTranslation} from 'react-i18next';
import DOMPurify from 'dompurify';
import {ArrowUp, Gauge, Loader2, Replace, Sparkles, TextSelect, X} from 'lucide-react';
import {useSettings} from '@/hooks/useSettings';
import {useEscapeKey} from '@/hooks/useEscapeKey';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {
    buildSqlEditPrompt,
    isCurrentSqlSelection,
    replaceSqlSelection,
    sqlEditResponse,
    type SqlSelection,
} from '@/utils/aiSqlEdit';
import {toErrorMessage} from '@/utils/errors';
import {isTextCompositionKeyEvent} from '@/utils/keyboardEvents';
import {useColorizedSql} from '@/utils/sqlHighlight';

interface AiSqlEditPanelProps {
    selection: SqlSelection;
    docked: boolean;
    connectionId: string;
    database?: string;
    schema?: string;
    dialect: string;
    onClose: () => void;
}

interface Revision {
    instruction: string;
    sql: string;
}

function SqlBlock({sql}: {sql: string}) {
    const html = useColorizedSql(sql);
    return (
        <pre className="whitespace-pre-wrap [overflow-wrap:anywhere] bg-base p-3 font-mono text-xs leading-5 text-primary">
            {html ? <code dangerouslySetInnerHTML={{__html: DOMPurify.sanitize(html)}} /> : sql}
        </pre>
    );
}

export function AiSqlEditPanel({
    selection,
    docked,
    connectionId,
    database,
    schema,
    dialect,
    onClose,
}: AiSqlEditPanelProps) {
    const {t} = useTranslation();
    const client = useTabularisClient();
    const {settings} = useSettings();
    const [revisions, setRevisions] = useState<Revision[]>([]);
    const [prompt, setPrompt] = useState('');
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const [stale, setStale] = useState(false);
    const [focused, setFocused] = useState(false);
    const titleId = useId();
    const dialog = useRef<HTMLDialogElement>(null);
    const input = useRef<HTMLTextAreaElement>(null);
    const transcript = useRef<HTMLDivElement>(null);
    const active = useRef(true);
    const latest = revisions.at(-1);
    const disabled = pending || stale || !settings.aiProvider;

    useLayoutEffect(() => {
        const overlay = dialog.current;
        if (!overlay) return;
        overlay.showModal();
        input.current?.focus();
        return () => overlay.close();
    }, [docked]);

    useEffect(() => {
        active.current = true;
        const invalidate = () => setStale(true);
        const content = selection.editor.onDidChangeModelContent(invalidate);
        const model = selection.editor.onDidChangeModel(invalidate);
        return () => {
            active.current = false;
            content.dispose();
            model.dispose();
        };
    }, [selection]);

    useEffect(() => {
        const node = transcript.current;
        if (node) node.scrollTop = node.scrollHeight;
    }, [revisions, pending, error, docked]);

    const close = () => {
        dialog.current?.close();
        onClose();
        selection.editor.focus();
    };
    useEscapeKey(!docked || focused, close);

    const submit = async () => {
        const instruction = prompt.trim();
        if (disabled || !instruction || !settings.aiProvider) return;
        if (!isCurrentSqlSelection(selection)) {
            setStale(true);
            return;
        }
        input.current?.focus();
        setPending(true);
        setError('');
        try {
            const context = await client.call('get_ai_schema_context', {
                connectionId,
                ...(database ? {database} : {}),
                ...(schema ? {schema} : {}),
            });
            if (!active.current || !isCurrentSqlSelection(selection)) return;
            // Each follow-up refines the last proposed SQL. Only the original
            // selection is ever a target for applying a revision.
            const response = await client.call('generate_ai_query', {
                req: {
                    provider: settings.aiProvider,
                    model: settings.aiModel ?? '',
                    prompt: buildSqlEditPrompt(latest?.sql ?? selection.sql, instruction, dialect),
                    schema: context,
                },
            });
            if (!active.current || !isCurrentSqlSelection(selection)) return;
            const sql = sqlEditResponse(response);
            if (!sql) {
                setError(t('ai.emptyResponse'));
                return;
            }
            setRevisions([...revisions, {instruction, sql}]);
            setPrompt('');
        } catch (err) {
            setError(toErrorMessage(err));
        } finally {
            setPending(false);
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
                        <p className="ml-auto w-fit max-w-[90%] whitespace-pre-wrap break-words rounded-lg bg-accent-primary/10 px-3 py-2">
                            {revision.instruction}
                        </p>
                        <div className="overflow-hidden rounded-lg border border-default">
                            <div className="flex items-center gap-2 border-b border-default px-3 py-2 text-xs font-medium text-secondary">
                                <Sparkles size={14} className="text-accent" />
                                {t('ai.suggestion')}
                            </div>
                            <SqlBlock sql={revision.sql} />
                            {revision === latest && (
                                <div className="flex justify-end border-t border-default p-2">
                                    <button
                                        type="button"
                                        disabled={disabled}
                                        onClick={() => {
                                            if (replaceSqlSelection(selection, revision.sql))
                                                close();
                                            else setStale(true);
                                        }}
                                        className="flex items-center gap-1.5 rounded-md bg-accent-primary px-3 py-1.5 text-xs font-medium text-inverse hover:bg-accent-primary/90 disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus pointer-coarse:min-h-touch"
                                    >
                                        <Replace size={14} />
                                        {t('ai.replaceSelection')}
                                    </button>
                                </div>
                            )}
                        </div>
                    </div>
                ))}
                {pending && !stale && (
                    <div role="status" className="flex items-center gap-2 text-xs text-secondary">
                        <Loader2 size={14} className="animate-spin" />
                        {t('ai.generating')}
                    </div>
                )}
            </div>
            <form
                className="space-y-2 border-t border-default p-3"
                onSubmit={(event) => {
                    event.preventDefault();
                    void submit();
                }}
            >
                {stale || error || !settings.aiProvider ? (
                    <p
                        role="alert"
                        className="max-h-24 overflow-auto break-words text-xs text-accent-error"
                    >
                        {stale ? t('ai.staleSelection') : error || t('ai.configRequired')}
                    </p>
                ) : (
                    <button
                        type="button"
                        disabled={pending || !!prompt.trim()}
                        onClick={() => {
                            setPrompt(t('ai.optimizePrompt'));
                            input.current?.focus();
                        }}
                        className="flex items-center gap-1.5 rounded-md border border-default px-2 py-1 text-xs text-secondary enabled:hover:bg-surface-secondary enabled:hover:text-primary disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus pointer-coarse:min-h-touch"
                    >
                        <Gauge size={14} />
                        {t('ai.optimize')}
                    </button>
                )}
                <div className="rounded-lg border border-strong bg-base p-2">
                    <textarea
                        ref={input}
                        autoFocus
                        autoComplete="off"
                        rows={3}
                        readOnly={disabled}
                        aria-label={latest ? t('ai.refinePrompt') : t('ai.editPrompt')}
                        aria-keyshortcuts="Enter"
                        placeholder={latest ? t('ai.refinePrompt') : t('ai.editPrompt')}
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
                        className="block w-full resize-none rounded bg-transparent p-1 text-sm text-primary placeholder:text-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    />
                    <div className="mt-2 flex items-center justify-between gap-2">
                        <span className="truncate px-1 text-xs text-secondary">
                            {settings.aiModel || settings.aiProvider}
                        </span>
                        <button
                            type="submit"
                            aria-label={t('ai.send')}
                            title={t('ai.send')}
                            disabled={disabled || !prompt.trim()}
                            className="flex items-center justify-center rounded-md bg-accent-primary p-1.5 text-inverse disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus pointer-coarse:min-h-touch pointer-coarse:min-w-touch"
                        >
                            <ArrowUp size={16} />
                        </button>
                    </div>
                </div>
            </form>
        </>
    );

    if (!docked) {
        return (
            <dialog
                ref={dialog}
                aria-modal="true"
                aria-labelledby={titleId}
                onCancel={close}
                className="fixed inset-y-0 right-0 ml-auto mr-0 h-dvh max-h-dvh w-96 max-w-full border-l border-strong bg-elevated p-0 text-primary shadow-lg open:flex open:flex-col backdrop:bg-base/50"
            >
                {content}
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
