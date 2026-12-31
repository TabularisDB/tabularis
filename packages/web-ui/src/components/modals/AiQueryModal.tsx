import {useState, useEffect, useCallback, useRef, useId} from 'react';
import {useTranslation} from 'react-i18next';
import {X, Sparkles, Loader2} from 'lucide-react';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {useDatabase} from '@/hooks/useDatabase';
import {useSettings} from '@/hooks/useSettings';
import {Modal} from '@/components/ui/Modal';

interface AiQueryModalProps {
    isOpen: boolean;
    onClose: () => void;
    onInsert: (sql: string) => void;
    connectionId?: string;
    schema?: string;
    database?: string;
    initialPrompt?: string;
}

interface SchemaLoadState {
    key: string;
    context: string;
    failed: boolean;
}

export const AiQueryModal = ({
    isOpen,
    onClose,
    onInsert,
    connectionId,
    schema,
    database,
    initialPrompt,
}: AiQueryModalProps) => {
    const {t} = useTranslation();
    const {activeConnectionId, activeSchema, activeDatabaseName} = useDatabase();
    const {settings} = useSettings();
    const client = useTabularisClient();
    const resolvedConnectionId = connectionId ?? activeConnectionId;
    const resolvedSchema = schema ?? activeSchema ?? undefined;
    // Only fall back to the active connection's database when this modal is
    // actually serving that connection. If a caller passes an explicit
    // connectionId for a different connection, leave database unset so the
    // backend uses that connection's saved database rather than the active
    // connection's — see #1119.
    const resolvedDatabase =
        database ??
        (resolvedConnectionId === activeConnectionId ? activeDatabaseName : undefined) ??
        undefined;
    const schemaKey = `${resolvedConnectionId ?? ''}:${resolvedDatabase ?? ''}:${resolvedSchema ?? ''}`;

    const [prompt, setPrompt] = useState(initialPrompt ?? '');
    const [wasOpen, setWasOpen] = useState(isOpen);
    const [promptIsFixDraft, setPromptIsFixDraft] = useState(initialPrompt !== undefined);
    if (isOpen !== wasOpen) {
        setWasOpen(isOpen);
        if (isOpen && initialPrompt !== undefined) {
            setPrompt(initialPrompt);
            setPromptIsFixDraft(true);
        } else if (isOpen && promptIsFixDraft) {
            // A cancelled fix must not leak into an ordinary Generate draft.
            setPrompt('');
            setPromptIsFixDraft(false);
        }
    }
    const promptId = useId();
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [schemaLoad, setSchemaLoad] = useState<SchemaLoadState>({
        key: '',
        context: '',
        failed: false,
    });
    const inFlightSchemaLoad = useRef<{
        key: string;
        promise: Promise<string>;
    } | null>(null);
    const isSchemaLoading = Boolean(isOpen && resolvedConnectionId && schemaLoad.key !== schemaKey);

    const loadSchema = useCallback((): Promise<string> => {
        if (!resolvedConnectionId) {
            return Promise.resolve('');
        }

        if (inFlightSchemaLoad.current?.key === schemaKey) {
            return inFlightSchemaLoad.current.promise;
        }

        const promise = client.call('get_ai_schema_context', {
            connectionId: resolvedConnectionId,
            ...(resolvedSchema ? {schema: resolvedSchema} : {}),
            ...(resolvedDatabase ? {database: resolvedDatabase} : {}),
        });
        inFlightSchemaLoad.current = {key: schemaKey, promise};
        const clearInFlight = () => {
            if (inFlightSchemaLoad.current?.promise === promise) {
                inFlightSchemaLoad.current = null;
            }
        };
        void promise.then(clearInFlight, clearInFlight);
        return promise;
    }, [client, resolvedConnectionId, resolvedSchema, resolvedDatabase, schemaKey]);

    useEffect(() => {
        if (!isOpen || !resolvedConnectionId) {
            return;
        }

        let cancelled = false;
        void loadSchema()
            .then((context) => {
                if (!cancelled) {
                    setSchemaLoad({key: schemaKey, context, failed: false});
                }
            })
            .catch((loadError: unknown) => {
                console.error('Failed to load schema:', loadError);
                if (!cancelled) {
                    setSchemaLoad({
                        key: schemaKey,
                        context: '',
                        failed: true,
                    });
                }
            });

        return () => {
            cancelled = true;
        };
    }, [isOpen, resolvedConnectionId, schemaKey, loadSchema]);

    const handleGenerate = async () => {
        if (!prompt.trim() || !settings.aiProvider) {
            setError(t('ai.configError'));
            return;
        }

        setIsLoading(true);
        setError(null);

        try {
            const schemaContext =
                schemaLoad.key === schemaKey && !schemaLoad.failed
                    ? schemaLoad.context
                    : await loadSchema();
            const sql = await client.call('generate_ai_query', {
                req: {
                    provider: settings.aiProvider,
                    model: settings.aiModel || '', // Default fallback handled by backend (first model in list)
                    prompt,
                    schema: schemaContext,
                },
            });
            onInsert(sql);
            if (initialPrompt !== undefined) {
                setPrompt('');
                setPromptIsFixDraft(false);
            }
            onClose();
        } catch (err) {
            setError(String(err));
        } finally {
            setIsLoading(false);
        }
    };

    return (
        <Modal
            isOpen={isOpen}
            onClose={onClose}
            overlayClassName="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
        >
            <div className="bg-elevated border border-strong rounded-xl w-[600px] shadow-2xl flex flex-col max-h-[90vh] overflow-hidden">
                {/* Header */}
                <div className="flex items-center justify-between p-4 border-b border-default">
                    <div className="flex items-center gap-2 text-primary font-medium">
                        <Sparkles size={18} className="text-accent-warning" />
                        <span>{t('ai.queryAssist', {defaultValue: 'AI Query Assist'})}</span>
                    </div>
                    <button
                        onClick={onClose}
                        className="text-secondary hover:text-primary transition-colors"
                    >
                        <X size={18} />
                    </button>
                </div>

                {/* Content */}
                <div className="p-6 space-y-4">
                    {!settings.aiProvider && (
                        <div className="bg-warning-bg border border-warning-border text-warning-text px-4 py-3 rounded text-sm">
                            {t('ai.configRequired')}
                        </div>
                    )}

                    <div>
                        <label
                            htmlFor={promptId}
                            className="block text-sm font-medium text-secondary mb-2"
                        >
                            {t('ai.enterPrompt')}
                        </label>
                        {/* Prose field: natural-language input, so spellcheck/autocorrect stay ON; only the WebKit autofill pill is disabled. */}
                        <textarea
                            id={promptId}
                            autoComplete="off"
                            spellCheck={true}
                            value={prompt}
                            onChange={(e) => setPrompt(e.target.value)}
                            placeholder={t('ai.promptPlaceholder')}
                            className="w-full h-32 bg-base border border-strong rounded-lg p-3 text-primary focus:outline-none focus:border-focus transition-colors resize-none"
                            autoFocus
                            onKeyDown={(e) => {
                                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                                    handleGenerate();
                                }
                            }}
                        />
                    </div>

                    {(error || schemaLoad.failed) && (
                        <div className="text-error-text text-sm bg-error-bg p-2 rounded border border-error-border">
                            {error || t('ai.schemaError')}
                        </div>
                    )}

                    {isSchemaLoading && (
                        <div className="flex items-center gap-2 text-xs text-muted">
                            <Loader2 size={12} className="animate-spin" />
                            {t('ai.readingSchema')}
                        </div>
                    )}
                </div>

                {/* Footer */}
                <div className="flex items-center justify-end gap-2 p-4 border-t border-default bg-elevated/50 rounded-b-xl">
                    <button
                        onClick={onClose}
                        className="px-4 py-2 text-secondary hover:text-primary hover:bg-surface-secondary rounded-lg text-sm transition-colors"
                    >
                        {t('common.cancel')}
                    </button>
                    <button
                        onClick={handleGenerate}
                        disabled={isLoading || !prompt.trim() || !settings.aiProvider}
                        className="flex items-center gap-2 px-4 py-2 bg-accent-primary hover:bg-accent-primary/90 disabled:opacity-50 disabled:cursor-not-allowed text-inverse rounded-lg text-sm font-medium transition-colors"
                    >
                        {isLoading ? (
                            <>
                                <Loader2 size={16} className="animate-spin" />
                                {t('ai.generating')}
                            </>
                        ) : (
                            <>
                                <Sparkles size={16} />

                                {t('ai.generateSql')}
                            </>
                        )}
                    </button>
                </div>
            </div>
        </Modal>
    );
};
