import {useCallback, useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {useTranslation} from 'react-i18next';
import {
    ChevronUp,
    ChevronDown,
    ChevronRight,
    ArrowUpToLine,
    ArrowDownToLine,
    Trash2,
    Play,
    ListStart,
    Eye,
    Pencil,
    Loader2,
    Database,
    GripVertical,
    Zap,
    History,
    Network,
    Copy,
    CopyPlus,
    Presentation,
    Power,
    PowerOff,
    MoreHorizontal,
} from 'lucide-react';
import type {NotebookCellType} from '@/types/notebook';
import type {AliasChangeCheck} from '@/utils/notebookAlias';
import type {CellConnectionProblem} from '@/utils/notebookCellConnection';
import {CellNameAiButton} from './CellNameAiButton';
import {CellAliasEditor} from './CellAliasEditor';
import {CellConnectionPicker} from './CellConnectionPicker';
import {aliasReference} from '@/utils/notebookAlias';
import {useEscapeKey} from '@/hooks/useEscapeKey';
import {useNotebookPanelEscape} from '@/hooks/useNotebookPanelEscape';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {useToast} from '@/hooks/useToast';

interface NotebookCellHeaderProps {
    cellType: NotebookCellType;
    index: number;
    totalCells: number;
    isPreview?: boolean;
    onMoveUp: () => void;
    onMoveDown: () => void;
    onDelete: () => void;
    onDuplicate?: () => void;
    canDuplicate?: boolean;
    onRun?: () => void;
    onRunAffected?: () => void;
    /** Run the enabled SQL cells before this one; disabled when `canRunAbove` is false. */
    onRunAbove?: () => void;
    canRunAbove?: boolean;
    /** Run the enabled SQL cells after this one; disabled when `canRunBelow` is false. */
    onRunBelow?: () => void;
    canRunBelow?: boolean;
    isRunBusy?: boolean;
    runDisabled?: boolean;
    onTogglePreview?: () => void;
    isLoading?: boolean;
    activeSchema?: string;
    selectedDatabases?: string[];
    onSchemaChange?: (schema: string) => void;
    /** SQL only: the cell's own connection, absent for the notebook connection. */
    cellConnectionId?: string;
    connectionOptions?: ReadonlyArray<{id: string; name: string}>;
    connectionProblem?: CellConnectionProblem;
    onConnectionChange?: (connectionId: string) => void;
    dragHandleProps?: {
        onDragStart: (e: React.DragEvent) => void;
        onDragEnd: (e: React.DragEvent) => void;
        draggable: boolean;
    };
    isParallel?: boolean;
    onToggleParallel?: () => void;
    isDisabled?: boolean;
    onToggleDisabled?: () => void;
    historyCount?: number;
    historyOpen?: boolean;
    historyTrigger?: React.Ref<HTMLButtonElement>;
    compactControls?: boolean;
    onToggleHistory?: () => void;
    isQueryPlanVisible?: boolean;
    onToggleQueryPlan?: () => void;
    isCollapsed?: boolean;
    onToggleCollapse: () => void;
    cellName?: string;
    onNameChange: (name: string) => void;
    /** SQL only: the result alias other cells reference as `{{alias}}`. */
    cellAlias?: string;
    onAliasCommit?: (alias: string) => AliasChangeCheck;
    cellContent?: string;
    includeInReport?: boolean;
    onToggleIncludeInReport?: () => void;
}

function CellTypeBadge({cellType}: {cellType: NotebookCellType}) {
    const {t} = useTranslation();

    if (cellType === 'sql') {
        return (
            <span className="text-[10px] font-semibold uppercase px-1.5 py-0.5 rounded bg-accent-success/15 text-accent-success">
                {t('editor.notebook.sqlCell')}
            </span>
        );
    }

    return (
        <span className="text-[10px] font-semibold uppercase px-1.5 py-0.5 rounded bg-accent-primary/15 text-accent">
            {t('editor.notebook.markdownCell')}
        </span>
    );
}

function ActionButton({
    onClick,
    disabled,
    title,
    ariaLabel,
    pressed,
    children,
}: {
    onClick: () => void;
    disabled?: boolean;
    title: string;
    ariaLabel?: string;
    pressed?: boolean;
    children: React.ReactNode;
}) {
    return (
        <button
            type="button"
            onClick={onClick}
            disabled={disabled}
            title={title}
            aria-label={ariaLabel ?? title}
            aria-pressed={pressed}
            className="p-1 text-muted hover:text-primary hover:bg-surface-secondary rounded transition-colors disabled:opacity-30 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
            {children}
        </button>
    );
}

export function NotebookCellHeader({
    cellType,
    index,
    totalCells,
    isPreview,
    onMoveUp,
    onMoveDown,
    onDelete,
    onDuplicate,
    canDuplicate = true,
    onRun,
    onRunAffected,
    onRunAbove,
    canRunAbove,
    onRunBelow,
    canRunBelow,
    isRunBusy,
    runDisabled,
    onTogglePreview,
    isLoading,
    activeSchema,
    selectedDatabases,
    onSchemaChange,
    cellConnectionId,
    connectionOptions,
    connectionProblem,
    onConnectionChange,
    dragHandleProps,
    isParallel,
    onToggleParallel,
    isDisabled,
    onToggleDisabled,
    historyCount,
    historyOpen,
    historyTrigger,
    compactControls,
    onToggleHistory,
    isQueryPlanVisible,
    onToggleQueryPlan,
    isCollapsed,
    onToggleCollapse,
    cellName,
    onNameChange,
    cellAlias,
    onAliasCommit,
    cellContent,
    includeInReport,
    onToggleIncludeInReport,
}: NotebookCellHeaderProps) {
    const {t} = useTranslation();
    const [isDbOpen, setIsDbOpen] = useState(false);
    const [more, setMore] = useState(false);
    const moreRef = useRef<HTMLButtonElement>(null);
    const showSecondary = !compactControls || more;
    useNotebookPanelEscape(!!compactControls && more, () => {
        setMore(false);
        moreRef.current?.focus();
    });
    const [isEditingName, setIsEditingName] = useState(false);
    const [nameInput, setNameInput] = useState(cellName ?? '');
    // Keyboard activation can start a rename above an open menu. Cancel before
    // the menu's capture listener can focus its trigger and submit via blur.
    useEscapeKey(isEditingName, () => setIsEditingName(false));
    const dbButtonRef = useRef<HTMLButtonElement>(null);
    const [dbDropdownPosition, setDbDropdownPosition] = useState({top: 0, left: 0});
    const closeDbDropdown = useCallback(() => setIsDbOpen(false), []);
    useEscapeKey(isDbOpen, closeDbDropdown);
    const showDbSelector =
        cellType === 'sql' &&
        selectedDatabases &&
        selectedDatabases.length >= 1 &&
        activeSchema &&
        onSchemaChange;
    const disableToggleLabel = t(
        isDisabled ? 'editor.notebook.enableCell' : 'editor.notebook.disableCell',
    );
    const runLabel = t(
        isDisabled ? 'editor.notebook.runDisabledReason' : 'editor.notebook.runCell',
    );
    const runDisabledReason = isDisabled
        ? t('editor.notebook.runDisabledReason')
        : isRunBusy
          ? t('editor.notebook.execution.busy')
          : undefined;
    const affectedLabel = t('editor.notebook.execution.runAffected');
    const ranges = [
        {
            key: 'above',
            onClick: onRunAbove,
            available: canRunAbove,
            label: t('editor.notebook.execution.runAbove'),
            none: t('editor.notebook.execution.noneAbove'),
            Icon: ArrowUpToLine,
        },
        {
            key: 'below',
            onClick: onRunBelow,
            available: canRunBelow,
            label: t('editor.notebook.execution.runBelow'),
            none: t('editor.notebook.execution.noneBelow'),
            Icon: ArrowDownToLine,
        },
    ];
    const queryPlanToggleLabel = t(
        isQueryPlanVisible ? 'editor.notebook.hideQueryPlan' : 'editor.notebook.toggleQueryPlan',
    );
    const platform = usePlatformCapabilities();
    const {showToast} = useToast();

    const copySource = useCallback(async () => {
        if (!cellContent) return;

        try {
            await platform.writeClipboard(cellContent);
            showToast(t('editor.notebook.copiedSource'), {kind: 'success'});
        } catch {
            showToast(t('editor.notebook.copySourceFailed'), {kind: 'error'});
        }
    }, [cellContent, platform, showToast, t]);

    const copyReference = useCallback(async () => {
        if (!cellAlias) return;

        try {
            await platform.writeClipboard(aliasReference(cellAlias));
            showToast(t('editor.notebook.alias.copiedReference'), {kind: 'success'});
        } catch {
            showToast(t('editor.notebook.alias.copyReferenceFailed'), {kind: 'error'});
        }
    }, [cellAlias, platform, showToast, t]);

    const updateDbDropdownPosition = useCallback(() => {
        if (dbButtonRef.current) {
            const rect = dbButtonRef.current.getBoundingClientRect();
            const height = Math.min(230, window.innerHeight / 2);
            setDbDropdownPosition({
                top: Math.max(0, Math.min(rect.bottom + 4, window.innerHeight - height)),
                left: Math.max(0, Math.min(rect.left, window.innerWidth - 240)),
            });
        }
    }, []);

    useEffect(() => {
        if (!isDbOpen) return;
        updateDbDropdownPosition();
        const handle = () => updateDbDropdownPosition();
        window.addEventListener('scroll', handle, true);
        window.addEventListener('resize', handle);
        return () => {
            window.removeEventListener('scroll', handle, true);
            window.removeEventListener('resize', handle);
        };
    }, [isDbOpen, updateDbDropdownPosition]);

    return (
        <div className="notebook-cell-header flex flex-wrap items-center justify-between px-3 py-1.5 bg-elevated border-b border-default relative z-10">
            <div className="flex flex-wrap min-w-0 max-w-full items-center gap-2">
                {dragHandleProps && (
                    <div
                        className="cursor-grab active:cursor-grabbing text-muted hover:text-secondary transition-colors"
                        draggable={dragHandleProps.draggable}
                        onDragStart={dragHandleProps.onDragStart}
                        onDragEnd={dragHandleProps.onDragEnd}
                    >
                        <GripVertical size={14} />
                    </div>
                )}
                <button
                    type="button"
                    onClick={onToggleCollapse}
                    aria-expanded={!isCollapsed}
                    aria-label={t(
                        isCollapsed ? 'editor.notebook.expandCell' : 'editor.notebook.collapseCell',
                    )}
                    className="p-0.5 text-muted hover:text-primary transition-colors rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    title={t(
                        isCollapsed ? 'editor.notebook.expandCell' : 'editor.notebook.collapseCell',
                    )}
                >
                    <ChevronRight
                        size={14}
                        className={`transition-transform ${isCollapsed ? '' : 'rotate-90'}`}
                    />
                </button>
                <CellTypeBadge cellType={cellType} />
                <span className="text-[10px] text-muted">#{index + 1}</span>
                {cellType === 'sql' && isDisabled && (
                    <span className="text-[10px] font-semibold uppercase px-1.5 py-0.5 rounded bg-accent-warning/15 text-accent-warning">
                        {t('editor.notebook.cellDisabled')}
                    </span>
                )}
                {isEditingName ? (
                    <input
                        autoCorrect="off"
                        autoCapitalize="off"
                        autoComplete="off"
                        spellCheck={false}
                        type="text"
                        value={nameInput}
                        onChange={(e) => setNameInput(e.target.value)}
                        onBlur={() => {
                            onNameChange(nameInput.trim());
                            setIsEditingName(false);
                        }}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                                onNameChange(nameInput.trim());
                                setIsEditingName(false);
                            }
                            if (e.key === 'Escape') e.stopPropagation();
                        }}
                        className="text-[10px] text-secondary bg-base border border-strong rounded px-1 py-0.5 outline-none focus:border-focus w-32"
                        aria-label={t('editor.notebook.editCellName')}
                        placeholder={t('editor.notebook.cellNamePlaceholder')}
                        autoFocus
                    />
                ) : (
                    <button
                        type="button"
                        onClick={() => {
                            setNameInput(cellName ?? '');
                            setIsEditingName(true);
                        }}
                        className="text-[10px] text-muted hover:text-secondary transition-colors truncate max-w-[200px]"
                        title={t('editor.notebook.editCellName')}
                    >
                        {cellName || t('editor.notebook.cellNamePlaceholder')}
                    </button>
                )}
                {cellType === 'sql' && onAliasCommit && (
                    <CellAliasEditor
                        alias={cellAlias}
                        onCommit={onAliasCommit}
                        onCopyReference={() => void copyReference()}
                    />
                )}
                {cellContent && (
                    <CellNameAiButton content={cellContent} onNameGenerated={onNameChange} />
                )}
                {cellType === 'sql' &&
                    onConnectionChange &&
                    (cellConnectionId || !!connectionOptions?.length) && (
                        <CellConnectionPicker
                            connectionId={cellConnectionId}
                            options={connectionOptions ?? []}
                            problem={connectionProblem}
                            onChange={onConnectionChange}
                        />
                    )}
                {showDbSelector && (
                    <div className="relative">
                        <button
                            ref={dbButtonRef}
                            type="button"
                            onClick={() => {
                                if (!isDbOpen) updateDbDropdownPosition();
                                setIsDbOpen((v) => !v);
                            }}
                            aria-expanded={isDbOpen}
                            className="flex items-center gap-1 px-1.5 py-0.5 bg-surface-secondary border border-strong rounded text-[10px] text-secondary hover:text-primary hover:bg-surface transition-colors"
                            title={t('editor.activeDatabase')}
                        >
                            <Database size={10} className="text-muted shrink-0" />
                            <span className="max-w-[100px] truncate">{activeSchema}</span>
                            <ChevronDown size={10} className="text-muted shrink-0" />
                        </button>
                        {isDbOpen &&
                            createPortal(
                                <>
                                    <div
                                        role="presentation"
                                        className="fixed inset-0 z-[150]"
                                        onClick={closeDbDropdown}
                                    />
                                    <div
                                        className="notebook-databases fixed min-w-[120px] max-h-[230px] overflow-y-auto bg-surface-secondary border border-strong rounded shadow-xl z-[200] flex flex-col py-1"
                                        style={{
                                            top: dbDropdownPosition.top,
                                            left: dbDropdownPosition.left,
                                        }}
                                    >
                                        {selectedDatabases.map((db) => (
                                            <button
                                                key={db}
                                                type="button"
                                                onClick={() => {
                                                    onSchemaChange(db);
                                                    setIsDbOpen(false);
                                                }}
                                                className={`text-left px-2.5 py-1 text-[11px] hover:bg-surface transition-colors flex items-center gap-1.5 ${
                                                    activeSchema === db
                                                        ? 'text-primary font-medium'
                                                        : 'text-secondary'
                                                }`}
                                            >
                                                <Database
                                                    size={10}
                                                    className="text-muted shrink-0"
                                                />
                                                {db}
                                            </button>
                                        ))}
                                    </div>
                                </>,
                                document.body,
                            )}
                    </div>
                )}
            </div>

            <div className="notebook-cell-actions flex flex-wrap min-w-0 max-w-full items-center gap-0.5">
                {cellType === 'sql' && onRun && (
                    <ActionButton
                        onClick={onRun}
                        title={runDisabledReason ?? runLabel}
                        ariaLabel={runLabel}
                        disabled={isLoading || isDisabled || isRunBusy || runDisabled}
                    >
                        {isLoading ? (
                            <Loader2 size={14} className="animate-spin" />
                        ) : (
                            <Play size={14} />
                        )}
                    </ActionButton>
                )}

                {showSecondary && cellType === 'sql' && onRunAffected && (
                    <ActionButton
                        onClick={onRunAffected}
                        title={runDisabledReason ?? affectedLabel}
                        ariaLabel={affectedLabel}
                        disabled={isLoading || isDisabled || isRunBusy || runDisabled}
                    >
                        <ListStart size={14} aria-hidden="true" />
                    </ActionButton>
                )}

                {showSecondary &&
                    ranges.map(
                        ({key, onClick, available, label, none, Icon}) =>
                            onClick && (
                                <ActionButton
                                    key={key}
                                    onClick={onClick}
                                    title={
                                        isRunBusy
                                            ? t('editor.notebook.execution.busy')
                                            : available
                                              ? label
                                              : none
                                    }
                                    ariaLabel={label}
                                    disabled={!available || isRunBusy || runDisabled}
                                >
                                    <Icon size={14} aria-hidden="true" />
                                </ActionButton>
                            ),
                    )}

                {showSecondary && cellType === 'sql' && onToggleParallel && (
                    <button
                        type="button"
                        onClick={onToggleParallel}
                        title={t('editor.notebook.parallelExecution')}
                        aria-label={t('editor.notebook.parallelExecution')}
                        aria-pressed={!!isParallel}
                        className={`p-1 rounded transition-colors ${
                            isParallel
                                ? 'text-accent-warning bg-accent-warning/15'
                                : 'text-muted hover:text-primary hover:bg-surface-secondary'
                        }`}
                    >
                        <Zap size={14} />
                    </button>
                )}

                {showSecondary && cellType === 'sql' && onToggleDisabled && (
                    <button
                        type="button"
                        onClick={onToggleDisabled}
                        title={disableToggleLabel}
                        aria-label={disableToggleLabel}
                        aria-pressed={!!isDisabled}
                        className={`p-1 rounded transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${
                            isDisabled
                                ? 'text-accent-warning bg-accent-warning/15'
                                : 'text-muted hover:text-primary hover:bg-surface-secondary'
                        }`}
                    >
                        {isDisabled ? <PowerOff size={14} /> : <Power size={14} />}
                    </button>
                )}

                {showSecondary && cellType === 'sql' && onToggleQueryPlan && (
                    <button
                        type="button"
                        onClick={onToggleQueryPlan}
                        // Kept in place so the header doesn't shift; a disabled cell sends no EXPLAIN.
                        disabled={isDisabled}
                        title={queryPlanToggleLabel}
                        aria-label={queryPlanToggleLabel}
                        aria-pressed={!!isQueryPlanVisible}
                        className={`p-1 rounded transition-colors disabled:opacity-30 disabled:cursor-not-allowed ${
                            isQueryPlanVisible
                                ? 'text-accent bg-accent-primary/15'
                                : 'text-muted hover:text-primary hover:bg-surface-secondary'
                        }`}
                    >
                        <Network size={14} />
                    </button>
                )}

                {cellType === 'sql' && onToggleHistory && (
                    <button
                        type="button"
                        ref={historyTrigger}
                        onClick={onToggleHistory}
                        aria-expanded={historyOpen}
                        aria-label={t('editor.notebook.executionHistory')}
                        title={t('editor.notebook.executionHistory')}
                        className="p-1 text-muted hover:text-primary hover:bg-surface-secondary rounded transition-colors relative"
                    >
                        <History size={14} />
                        {historyCount != null && historyCount > 0 && (
                            <span className="absolute -top-0.5 -right-0.5 text-[8px] bg-accent-primary text-inverse rounded-full w-3 h-3 flex items-center justify-center leading-none">
                                {historyCount > 9 ? '+' : historyCount}
                            </span>
                        )}
                    </button>
                )}

                {cellType === 'markdown' && onTogglePreview && (
                    <ActionButton
                        onClick={onTogglePreview}
                        pressed={!!isPreview}
                        title={t('editor.notebook.togglePreview')}
                    >
                        {isPreview ? <Pencil size={14} /> : <Eye size={14} />}
                    </ActionButton>
                )}

                {showSecondary && onToggleIncludeInReport && (
                    <button
                        type="button"
                        onClick={onToggleIncludeInReport}
                        title={t(
                            includeInReport !== false
                                ? 'editor.notebook.excludeFromReport'
                                : 'editor.notebook.includeInReport',
                        )}
                        aria-label={t('editor.notebook.includeInReport')}
                        aria-pressed={includeInReport !== false}
                        className={`p-1 rounded transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${
                            includeInReport !== false
                                ? 'text-muted hover:text-primary hover:bg-surface-secondary'
                                : 'text-accent-warning bg-accent-warning/15'
                        }`}
                    >
                        <Presentation size={14} />
                    </button>
                )}

                {showSecondary && (
                    <ActionButton
                        onClick={() => void copySource()}
                        disabled={!cellContent}
                        title={t('editor.notebook.copySource')}
                        ariaLabel={t('editor.notebook.copySource')}
                    >
                        <Copy size={14} />
                    </ActionButton>
                )}

                <ActionButton
                    onClick={onMoveUp}
                    disabled={index === 0}
                    title={t('editor.notebook.moveCellUp')}
                >
                    <ChevronUp size={14} />
                </ActionButton>

                <ActionButton
                    onClick={onMoveDown}
                    disabled={index === totalCells - 1}
                    title={t('editor.notebook.moveCellDown')}
                >
                    <ChevronDown size={14} />
                </ActionButton>

                {compactControls && (
                    <button
                        ref={moreRef}
                        type="button"
                        aria-label={t('editor.notebook.moreActions')}
                        aria-expanded={more}
                        onClick={() => setMore((open) => !open)}
                        className="p-1 text-muted hover:text-primary rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    >
                        <MoreHorizontal size={14} />
                    </button>
                )}
                {showSecondary && onDuplicate && (
                    <ActionButton
                        onClick={onDuplicate}
                        disabled={!canDuplicate}
                        title={t('editor.notebook.duplicateCellToEnd')}
                        ariaLabel={t('editor.notebook.duplicateCellToEnd')}
                    >
                        <CopyPlus size={14} />
                    </ActionButton>
                )}

                {showSecondary && (
                    <ActionButton
                        onClick={onDelete}
                        disabled={isLoading || isRunBusy}
                        title={t('editor.notebook.deleteCell')}
                    >
                        <Trash2 size={14} />
                    </ActionButton>
                )}
            </div>
        </div>
    );
}
