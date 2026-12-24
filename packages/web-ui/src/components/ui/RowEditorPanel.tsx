import {Pin, PinOff, X} from 'lucide-react';
import {useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {useRowEditor} from '@/hooks/useRowEditor';
import {useDatabase} from '@/hooks/useDatabase';
import {useSettings} from '@/hooks/useSettings';
import {getNullDisplayLabel} from '@/utils/nullDisplay';
import {FieldEditor} from './FieldEditor';
import {SlotAnchor} from './SlotAnchor';

interface RowEditorPanelProps {
    onClose: () => void;
    rowData: Record<string, unknown>;
    originalRowData?: Record<string, unknown>;
    compact?: boolean;
    readOnly?: boolean;
    extensionsEnabled?: boolean;
    rowIndex: number;
    isInsertion: boolean;
    columns: Array<{
        name: string;
        type?: string;
        booleanType?: string;
        characterMaximumLength?: number;
        isGenerated?: boolean;
    }>;
    autoIncrementColumns?: string[];
    defaultValueColumns?: string[];
    nullableColumns?: string[];
    onChange: (colName: string, value: unknown) => boolean;
    onDraftChange?: (hasDraft: boolean) => void;
    focusField?: string;
    /** Incremented to re-trigger focus even when focusField value is the same */
    focusTrigger?: number;
    detectJsonInTextColumns?: boolean;
    connectionId?: string | null;
    tableName?: string | null;
    pkColumns?: string[] | null;
    schema?: string | null;
    database?: string | null;
    isPinned?: boolean;
    onTogglePin?: () => void;
}

export const RowEditorPanel = ({
    onClose,
    rowData,
    originalRowData,
    compact = false,
    readOnly = false,
    extensionsEnabled = false,
    rowIndex,
    isInsertion,
    columns,
    autoIncrementColumns,
    defaultValueColumns,
    nullableColumns,
    onChange,
    onDraftChange,
    focusField,
    focusTrigger,
    detectJsonInTextColumns = false,
    connectionId,
    tableName,
    pkColumns,
    schema,
    database,
    isPinned = false,
    onTogglePin,
}: RowEditorPanelProps) => {
    const {t} = useTranslation();
    const {settings} = useSettings();
    const {connectionDataMap} = useDatabase();
    const nullLabel = getNullDisplayLabel(settings.nullDisplay, t('dataGrid.null'));
    // The sidebar is outside the pane provider. Its row can belong to a
    // different connection than the globally active one.
    const rowDriver = connectionId ? (connectionDataMap[connectionId]?.driver ?? null) : null;
    const {editedData, updateField} = useRowEditor({initialData: rowData});
    const showExtensions = extensionsEnabled && !readOnly;
    // Compact editing has an explicit apply/cancel step; applying stages changes
    // in the grid. The result toolbar still owns writing them to the database.
    const [draft, setDraft] = useState<{
        base: Record<string, unknown>;
        values: Record<string, unknown>;
        stageRejected?: boolean;
    } | null>(null);
    const currentDraft = draft?.base === rowData ? draft : null;
    const useDraft = compact || !!currentDraft;
    const displayedData = currentDraft ? {...editedData, ...currentDraft.values} : editedData;
    const changeField = (name: string, value: unknown) => {
        if (readOnly || columns.find((column) => column.name === name)?.isGenerated) return;
        if (useDraft) {
            setDraft((previous) => {
                const current = previous?.base === rowData ? previous : null;
                const differences = Object.entries({...current?.values, [name]: value}).filter(
                    ([field, draftValue]) => !Object.is(draftValue, editedData[field]),
                );
                return differences.length
                    ? {...current, base: rowData, values: Object.fromEntries(differences)}
                    : null;
            });
        } else if (onChange(name, value)) {
            updateField(name, value);
        }
    };
    const changedFields = Object.entries(currentDraft?.values ?? {}).filter(
        ([name, value]) => !Object.is(value, editedData[name]),
    );
    const hasDraft = changedFields.length > 0;
    useLayoutEffect(() => {
        onDraftChange?.(hasDraft);
    }, [hasDraft, onDraftChange]);
    useLayoutEffect(() => () => onDraftChange?.(false), [onDraftChange]);

    const applyDraft = () => {
        const rejected: [string, unknown][] = [];
        for (const [name, value] of changedFields) {
            const column = columns.find((field) => field.name === name);
            if (!readOnly && column && !column.isGenerated && onChange(name, value)) {
                updateField(name, value);
            } else {
                rejected.push([name, value]);
            }
        }
        if (rejected.length > 0) {
            setDraft({base: rowData, values: Object.fromEntries(rejected), stageRejected: true});
            return;
        }
        setDraft(null);
        onClose();
    };

    const pkMap = useMemo(() => {
        const storedRow = originalRowData ?? rowData;
        if (isInsertion || !pkColumns?.length || pkColumns.some((col) => storedRow[col] == null)) {
            return undefined;
        }
        return Object.fromEntries(pkColumns.map((col) => [col, storedRow[col]]));
    }, [isInsertion, originalRowData, pkColumns, rowData]);

    const panelRef = useRef<HTMLDivElement>(null);
    // Refs to track field containers for scrolling
    const fieldRefs = useRef(new Map<string, HTMLDivElement>());

    // Scroll to and focus the specified field when focusField/focusTrigger changes
    useEffect(() => {
        if (focusField !== undefined && fieldRefs.current.has(focusField)) {
            // Wait for any animation to complete
            const timer = setTimeout(() => {
                const fieldElement = fieldRefs.current.get(focusField);
                if (fieldElement) {
                    // Scroll the field into view
                    fieldElement.scrollIntoView({behavior: 'smooth', block: 'center'});

                    // The user may have already moved focus outside while the panel opened.
                    const active = document.activeElement;
                    const panel = panelRef.current?.closest('aside') ?? panelRef.current;
                    if (
                        !active ||
                        active === document.body ||
                        active === document.documentElement ||
                        panel?.contains(active)
                    ) {
                        fieldElement
                            .querySelector<HTMLElement>('input:enabled, textarea:enabled')
                            ?.focus({preventScroll: true});
                    }
                }
            }, 150);
            return () => clearTimeout(timer);
        }
    }, [focusField, focusTrigger]);

    return (
        <div ref={panelRef} className="flex flex-col h-full min-h-0 min-w-0">
            {/* Header */}
            <div
                className={`flex shrink-0 items-center justify-between border-b border-default bg-base ${compact ? 'px-3 py-1' : 'p-4'}`}
            >
                <div>
                    <h2 className="text-lg font-semibold text-primary">{t('rowEditor.title')}</h2>
                    <p className="text-xs text-secondary mt-0.5">
                        {t('rowEditor.subtitle', {row: rowIndex + 1})}
                    </p>
                </div>
                <div className="flex items-center gap-2">
                    {showExtensions && (
                        <SlotAnchor
                            name="row-editor-sidebar.header.actions"
                            context={{
                                connectionId: connectionId ?? null,
                                tableName: tableName ?? null,
                                schema: schema ?? null,
                                database: database ?? null,
                                driver: rowDriver,
                                rowData,
                                rowIndex,
                                isInsertion,
                            }}
                            className="flex items-center gap-1"
                        />
                    )}
                    {onTogglePin && (
                        <button
                            type="button"
                            onClick={onTogglePin}
                            aria-pressed={isPinned}
                            className={`transition-colors ${compact ? 'flex min-h-10 min-w-10 items-center justify-center' : ''} ${isPinned ? 'text-accent' : 'text-secondary hover:text-primary'}`}
                            title={t(isPinned ? 'rowEditor.unpin' : 'rowEditor.pin', {
                                defaultValue: isPinned ? 'Unpin from row' : 'Pin to row',
                            })}
                        >
                            {isPinned ? <Pin size={16} /> : <PinOff size={16} />}
                        </button>
                    )}
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label={t('common.close')}
                        className={`text-secondary hover:text-primary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${compact ? 'flex min-h-10 min-w-10 items-center justify-center' : ''}`}
                    >
                        <X size={20} />
                    </button>
                </div>
            </div>

            {/* Content */}
            <div
                className={`flex-1 min-h-0 overflow-y-auto overscroll-contain ${compact ? 'p-3 space-y-4' : 'p-6 space-y-6'}`}
            >
                {columns.map((column) => {
                    const value = displayedData[column.name];
                    const disabled = readOnly || !!column.isGenerated;

                    return (
                        <div
                            key={column.name}
                            className="space-y-2 min-w-0"
                            ref={(el) => {
                                if (el) fieldRefs.current.set(column.name, el);
                                else fieldRefs.current.delete(column.name);
                            }}
                        >
                            <fieldset className="min-w-0 space-y-2">
                                <legend className="block text-xs font-bold text-muted wrap-anywhere">
                                    {column.name}
                                    {column.type && (
                                        <span className="inline-block ms-2 normal-case font-normal">
                                            ({column.type})
                                        </span>
                                    )}
                                </legend>

                                <FieldEditor
                                    name={column.name}
                                    disabled={disabled}
                                    type={column.type}
                                    booleanType={column.booleanType}
                                    booleanDriver={
                                        connectionId
                                            ? (connectionDataMap[connectionId]?.capabilities ??
                                              rowDriver)
                                            : rowDriver
                                    }
                                    characterMaximumLength={column.characterMaximumLength}
                                    value={value}
                                    originalValue={originalRowData?.[column.name]}
                                    detectJsonInTextColumns={detectJsonInTextColumns}
                                    onChange={(newValue) => changeField(column.name, newValue)}
                                    placeholder={t('rowEditor.enterValue')}
                                    isInsertion={isInsertion}
                                    isAutoIncrement={autoIncrementColumns?.includes(column.name)}
                                    hasDefault={defaultValueColumns?.includes(column.name)}
                                    isNullable={nullableColumns?.includes(column.name)}
                                    nullLabel={nullLabel}
                                    connectionId={connectionId}
                                    tableName={tableName}
                                    pkMap={pkMap}
                                    schema={schema}
                                    database={database}
                                />
                            </fieldset>
                            {showExtensions && !disabled && (
                                <SlotAnchor
                                    name="row-editor-sidebar.field.after"
                                    context={{
                                        connectionId: connectionId ?? null,
                                        tableName: tableName ?? null,
                                        schema: schema ?? null,
                                        database: database ?? null,
                                        driver: rowDriver,
                                        columnName: column.name,
                                        // Unstaged drafts stay in the form, not the guest context.
                                        rowData: editedData,
                                        rowIndex,
                                        isInsertion,
                                        onFieldChange: (value: unknown) =>
                                            changeField(column.name, value),
                                    }}
                                />
                            )}
                        </div>
                    );
                })}
            </div>
            {useDraft && (!readOnly || changedFields.length > 0) && (
                <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-default bg-base px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
                    {currentDraft?.stageRejected && changedFields.length > 0 && (
                        <p role="alert" className="w-full text-sm text-accent-error">
                            {t('dataGrid.pasteNotEditable')}
                        </p>
                    )}
                    <button
                        type="button"
                        className="min-h-10 rounded px-2 text-sm text-secondary hover:text-primary disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                        disabled={!changedFields.length}
                        onClick={() => setDraft(null)}
                    >
                        {t('rowEditor.resetDraft')}
                    </button>
                    <button
                        type="button"
                        className="min-h-10 rounded px-2 text-sm text-secondary hover:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                        onClick={onClose}
                    >
                        {t('rowEditor.cancel')}
                    </button>
                    <button
                        type="button"
                        className="min-h-10 rounded bg-accent-primary px-3 text-sm text-inverse disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                        disabled={!changedFields.length}
                        onClick={applyDraft}
                    >
                        {t('rowEditor.stageChanges')}
                    </button>
                </div>
            )}
        </div>
    );
};
