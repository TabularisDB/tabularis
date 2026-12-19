import {useState, useEffect, useCallback, useRef} from 'react';
import {useTranslation} from 'react-i18next';
import {X, Loader2, Eye, AlertCircle, Play, Sparkles} from 'lucide-react';
import type {OnMount} from '@monaco-editor/react';
import {confirmPlatformDialog} from '@/platform/dialogs';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {useAlert} from '@/hooks/useAlert';
import {extractEditableViewDefinition} from '@/utils/sql';
import {formatSql} from '@/utils/sqlFormat';
import {resolveSqlSyntax} from '@/utils/sqlSyntax';
import {SqlEditorWrapper} from '@/components/ui/SqlEditorWrapper';
import {useDatabase} from '@/hooks/useDatabase';
import {Modal} from '@/components/ui/Modal';
import {useTabularisClient} from '@/hooks/useTabularisClient';

interface ViewEditorModalProps {
    isOpen: boolean;
    onClose: () => void;
    connectionId: string;
    viewName?: string;
    isNewView?: boolean;
    onSuccess?: () => void;
    schema?: string;
    database?: string;
}

export const ViewEditorModal = ({
    isOpen,
    onClose,
    connectionId,
    viewName,
    isNewView = false,
    onSuccess,
    schema: schemaProp,
    database,
}: ViewEditorModalProps) => {
    const client = useTabularisClient();
    const {t} = useTranslation();
    const platform = usePlatformCapabilities();
    const {activeSchema: connectionActiveSchema, activeCapabilities} = useDatabase();
    const activeSchema = schemaProp ?? connectionActiveSchema;
    const {showAlert} = useAlert();
    const [name, setName] = useState('');
    const [definition, setDefinition] = useState('');
    const [originalDefinition, setOriginalDefinition] = useState('');
    const [loading, setLoading] = useState(false);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [previewResult, setPreviewResult] = useState<{
        columns: string[];
        rows: unknown[][];
    } | null>(null);
    const [previewLoading, setPreviewLoading] = useState(false);
    const editorRef = useRef<Parameters<OnMount>[0] | null>(null);

    const loadViewDefinition = useCallback(
        async (vName: string) => {
            setLoading(true);
            setError(null);
            try {
                const def = await client.call('get_view_definition', {
                    connectionId,
                    viewName: vName,
                    ...(activeSchema ? {schema: activeSchema} : {}),
                    ...(database ? {database} : {}),
                });
                const selectPart = extractEditableViewDefinition(def);
                setDefinition(selectPart);
                setOriginalDefinition(selectPart);
            } catch (e) {
                setError(t('views.failLoadDefinition') + String(e));
            } finally {
                setLoading(false);
            }
        },
        [client, connectionId, t, activeSchema, database],
    );

    useEffect(() => {
        if (isOpen) {
            if (isNewView) {
                setName('');
                setDefinition('SELECT * FROM ');
                setOriginalDefinition('');
                setError(null);
                setPreviewResult(null);
            } else if (viewName) {
                setName(viewName);
                loadViewDefinition(viewName);
            }
        }
    }, [isOpen, viewName, isNewView, loadViewDefinition]);

    const handleFormat = () => {
        // Read the editor's live value rather than `definition`, which lags
        // behind by the wrapper's 300ms onChange debounce — otherwise edits
        // typed within that window would be discarded by the format.
        const current = editorRef.current?.getValue() ?? definition;
        if (!current.trim()) return;
        setDefinition(formatSql(current, resolveSqlSyntax(activeCapabilities)));
    };

    const handlePreview = async () => {
        if (!definition.trim()) return;

        setPreviewLoading(true);
        setError(null);
        try {
            const result = await client.call('execute_query', {
                connectionId,
                query: definition,
                limit: 10,
                page: 1,
                ...(activeSchema ? {schema: activeSchema} : {}),
                ...(database ? {database} : {}),
            });
            setPreviewResult({
                columns: result.columns,
                rows: result.rows,
            });
        } catch (e) {
            setError(t('views.previewError') + String(e));
            setPreviewResult(null);
        } finally {
            setPreviewLoading(false);
        }
    };

    const handleSave = async () => {
        if (!name.trim()) {
            showAlert(t('views.nameRequired'), {kind: 'error'});
            return;
        }

        if (!definition.trim()) {
            showAlert(t('views.definitionRequired'), {kind: 'error'});
            return;
        }

        setSaving(true);
        setError(null);

        try {
            if (isNewView) {
                await client.call('create_view', {
                    connectionId,
                    viewName: name,
                    definition,
                    ...(activeSchema ? {schema: activeSchema} : {}),
                    ...(database ? {database} : {}),
                });
                showAlert(t('views.createSuccess'), {kind: 'info'});
            } else {
                // Check if definition changed
                if (definition !== originalDefinition) {
                    const confirmed = await confirmPlatformDialog(
                        platform,
                        t('views.confirmAlter', {view: name}),
                        {title: t('views.alterView'), kind: 'warning'},
                    );
                    if (!confirmed) {
                        setSaving(false);
                        return;
                    }
                }

                await client.call('alter_view', {
                    connectionId,
                    viewName: name,
                    definition,
                    ...(activeSchema ? {schema: activeSchema} : {}),
                    ...(database ? {database} : {}),
                });
                showAlert(t('views.alterSuccess'), {kind: 'info'});
            }

            onSuccess?.();
            onClose();
        } catch (e) {
            setError(t('views.saveError') + String(e));
        } finally {
            setSaving(false);
        }
    };

    return (
        <Modal fullScreenOnCompact isOpen={isOpen} onClose={onClose}>
            <div className="bg-elevated border border-strong rounded-xl shadow-2xl w-[800px] max-h-[90vh] overflow-hidden flex flex-col">
                {/* Header */}
                <div className="flex items-center justify-between p-4 border-b border-default bg-base">
                    <div className="flex items-center gap-3">
                        <div className="p-2 bg-accent-secondary/15 rounded-lg">
                            <Eye size={20} className="text-accent-secondary" />
                        </div>
                        <div>
                            <h2 className="text-lg font-semibold text-primary">
                                {isNewView ? t('views.createView') : t('views.editView')}
                            </h2>
                            <p className="text-xs text-secondary">
                                {isNewView
                                    ? t('views.createSubtitle')
                                    : t('views.editSubtitle', {name})}
                            </p>
                        </div>
                    </div>
                    <button
                        onClick={onClose}
                        className="text-secondary hover:text-primary transition-colors"
                    >
                        <X size={20} />
                    </button>
                </div>

                {/* Content */}
                <div className="p-6 space-y-4 overflow-y-auto flex-1">
                    {error && (
                        <div className="bg-accent-error/10 border border-accent-error/25 text-accent-error px-4 py-3 rounded-lg flex items-start gap-2">
                            <AlertCircle size={16} className="shrink-0 mt-0.5" />
                            <div className="text-sm">{error}</div>
                        </div>
                    )}

                    {/* View Name */}
                    <div>
                        <label
                            htmlFor="view-name"
                            className="text-xs uppercase font-bold text-muted mb-1 block"
                        >
                            {t('views.viewName')}
                        </label>
                        <input
                            autoCorrect="off"
                            autoCapitalize="off"
                            autoComplete="off"
                            spellCheck={false}
                            id="view-name"
                            type="text"
                            value={name}
                            onChange={(e) => setName(e.target.value)}
                            disabled={!isNewView || loading}
                            className="w-full px-3 py-2 bg-base border border-strong rounded-lg text-primary focus:border-focus focus:outline-none disabled:opacity-50"
                            placeholder={t('views.viewNamePlaceholder')}
                            autoFocus={isNewView}
                        />
                    </div>

                    {/* View Definition */}
                    <div>
                        <div className="flex items-center justify-between mb-1">
                            <label className="text-xs uppercase font-bold text-muted block">
                                {t('views.viewDefinition')}
                            </label>
                            <button
                                type="button"
                                onClick={handleFormat}
                                disabled={loading || !definition.trim()}
                                title={t('views.formatSql')}
                                className="flex items-center gap-1.5 px-2 py-1 text-xs text-secondary hover:text-primary disabled:opacity-50 transition-colors"
                            >
                                <Sparkles size={14} />
                                {t('views.formatSql')}
                            </button>
                        </div>
                        <div className="border border-strong rounded-lg overflow-hidden h-48">
                            <SqlEditorWrapper
                                initialValue={definition}
                                onChange={setDefinition}
                                onRun={handlePreview}
                                onMount={(editor) => {
                                    editorRef.current = editor;
                                }}
                                height="100%"
                                options={{
                                    readOnly: loading,
                                }}
                            />
                        </div>
                    </div>

                    {/* Preview Section */}
                    <div className="border border-default rounded-lg overflow-hidden">
                        <div className="flex items-center justify-between p-3 bg-base border-b border-default">
                            <span className="text-sm font-medium text-primary">
                                {t('views.preview')}
                            </span>
                            <button
                                onClick={handlePreview}
                                disabled={previewLoading || !definition.trim()}
                                className="px-3 py-1.5 text-sm bg-accent-primary hover:bg-accent-primary/90 disabled:opacity-50 text-inverse rounded-lg transition-colors flex items-center gap-2"
                            >
                                {previewLoading ? (
                                    <Loader2 size={14} className="animate-spin" />
                                ) : (
                                    <Play size={14} />
                                )}
                                {t('views.runPreview')}
                            </button>
                        </div>

                        {previewResult && (
                            <div className="max-h-48 overflow-auto">
                                <table className="w-full text-sm">
                                    <thead className="bg-surface-secondary sticky top-0">
                                        <tr>
                                            {previewResult.columns.map((col) => (
                                                <th
                                                    key={col}
                                                    className="px-3 py-2 text-left text-muted font-medium border-b border-default"
                                                >
                                                    {col}
                                                </th>
                                            ))}
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {previewResult.rows.slice(0, 5).map((row, idx) => (
                                            <tr
                                                key={idx}
                                                className="border-b border-default/50 hover:bg-surface-secondary/50"
                                            >
                                                {row.map((cell, cellIdx) => (
                                                    <td
                                                        key={cellIdx}
                                                        className="px-3 py-2 text-secondary truncate max-w-[150px]"
                                                    >
                                                        {cell === null
                                                            ? 'NULL'
                                                            : String(cell).substring(0, 50)}
                                                    </td>
                                                ))}
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                                {previewResult.rows.length > 5 && (
                                    <div className="p-2 text-center text-xs text-muted">
                                        {t('views.moreRows', {
                                            count: previewResult.rows.length - 5,
                                        })}
                                    </div>
                                )}
                            </div>
                        )}

                        {!previewResult && !previewLoading && (
                            <div className="p-8 text-center text-muted text-sm">
                                {t('views.previewEmpty')}
                            </div>
                        )}
                    </div>
                </div>

                {/* Footer */}
                <div className="p-4 border-t border-default bg-base/50 flex justify-end gap-3">
                    <button
                        onClick={onClose}
                        className="px-4 py-2 text-secondary hover:text-primary transition-colors text-sm"
                    >
                        {t('common.cancel')}
                    </button>
                    <button
                        onClick={handleSave}
                        disabled={saving || loading || !name.trim() || !definition.trim()}
                        className="px-4 py-2 bg-accent-primary hover:bg-accent-primary/90 disabled:opacity-50 text-inverse rounded-lg text-sm font-medium transition-colors flex items-center gap-2"
                    >
                        {saving && <Loader2 size={16} className="animate-spin" />}
                        {isNewView ? t('views.create') : t('views.save')}
                    </button>
                </div>
            </div>
        </Modal>
    );
};
