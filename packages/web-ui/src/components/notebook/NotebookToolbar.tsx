import {useContext, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {
    Plus,
    Play,
    Download,
    Upload,
    Loader2,
    OctagonX,
    FileCode,
    FileText,
    FileDown,
    FileJson,
    Database,
    ChevronsDownUp,
    ChevronsUpDown,
    ChevronDown,
    Undo2,
    Redo2,
    History,
    Eraser,
    Pencil,
    Presentation,
    MoreHorizontal,
    List,
    Variable,
    Save,
} from 'lucide-react';
import {useContainerWidth} from '@/hooks/useContainerWidth';
import {startEdge} from '@/utils/direction';
import {useGridTouch} from '@/hooks/useGridTouch';
import {NotebookKeyScope, useNotebookPanelEscape} from '@/hooks/useNotebookPanelEscape';
import type {NotebookViewMode} from '@/types/notebook';
import {ContextMenu, type ContextMenuItem} from '@/components/ui/ContextMenu';

interface NotebookToolbarProps {
    onAddSqlCell: () => void;
    onAddMarkdownCell: () => void;
    onRunAll: () => void;
    onSave?: () => void;
    compact?: boolean;
    panelTrigger?: React.Ref<HTMLButtonElement>;
    panels?: {
        active: 'params' | 'outline' | 'history' | null;
        toggle: (name: 'params' | 'outline') => void;
    };
    onExport: () => void;
    onExportHtml: () => void;
    onExportSql: () => void;
    onExportMarkdown: () => void;
    onExportIpynb: () => void;
    onImport: () => void;
    isRunning: boolean;
    runDisabled?: boolean;
    stopOnError: boolean;
    onToggleStopOnError: () => void;
    onCollapseAll: () => void;
    onExpandAll: () => void;
    onClearOutputs: () => void;
    canClearOutputs: boolean;
    onUndo: () => void;
    onRedo: () => void;
    canUndo: boolean;
    canRedo: boolean;
    onToggleHistory: () => void;
    historyOpen: boolean;
    viewMode?: NotebookViewMode;
    onViewModeChange?: (mode: NotebookViewMode) => void;
}

function ToolbarButton({
    ref,
    onClick,
    disabled,
    title,
    label = title,
    expanded,
    children,
}: {
    ref?: React.Ref<HTMLButtonElement>;
    onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
    disabled?: boolean;
    label?: string;
    expanded?: boolean;
    title: string;
    children: React.ReactNode;
}) {
    return (
        <button
            type="button"
            ref={ref}
            onClick={onClick}
            disabled={disabled}
            title={title}
            aria-label={label}
            aria-expanded={expanded}
            className="flex items-center gap-1.5 px-2 py-1 text-xs text-secondary hover:text-primary hover:bg-surface-secondary rounded transition-colors disabled:opacity-40 disabled:cursor-not-allowed shrink-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        >
            {children}
        </button>
    );
}

function Separator() {
    return <div className="w-px h-5 bg-default mx-1 shrink-0" />;
}

function ToolbarGroup({children}: {children: React.ReactNode}) {
    return <div className="flex items-center gap-0.5 shrink-0">{children}</div>;
}

export function NotebookToolbar({
    onAddSqlCell,
    onAddMarkdownCell,
    onRunAll,
    onSave,
    compact,
    panelTrigger,
    panels,
    onExport,
    onExportHtml,
    onExportSql,
    onExportMarkdown,
    onExportIpynb,
    onImport,
    isRunning,
    runDisabled,
    stopOnError,
    onToggleStopOnError,
    onCollapseAll,
    onExpandAll,
    onClearOutputs,
    canClearOutputs,
    onUndo,
    onRedo,
    canUndo,
    canRedo,
    onToggleHistory,
    historyOpen,
    viewMode = 'edit',
    onViewModeChange,
}: NotebookToolbarProps) {
    const {t} = useTranslation();
    const isReportMode = viewMode === 'report';
    const {ref, width} = useContainerWidth<HTMLDivElement>();
    const touch = useGridTouch(width);
    const condensed = compact || touch.compact;
    const [menu, setMenu] = useState<{
        x: number;
        y: number;
        trigger: HTMLButtonElement;
        kind: 'add' | 'export' | 'more';
    } | null>(null);
    const ownsKey = useContext(NotebookKeyScope);
    useNotebookPanelEscape(menu?.kind ?? false, () => {
        setMenu(null);
        menu?.trigger.focus();
    });

    const openMenu = (e: React.MouseEvent<HTMLButtonElement>, kind: 'add' | 'export' | 'more') => {
        const trigger = e.currentTarget;
        const rect = trigger.getBoundingClientRect();
        setMenu((prev) =>
            prev?.kind === kind ? null : {x: startEdge(rect), y: rect.bottom, trigger, kind},
        );
    };

    const addItems: ContextMenuItem[] = [
        {label: t('editor.notebook.sqlCell'), icon: Database, action: onAddSqlCell},
        {
            label: t('editor.notebook.markdownCell'),
            icon: FileText,
            action: onAddMarkdownCell,
        },
    ];

    const exportItems: ContextMenuItem[] = [
        {label: t('editor.notebook.export'), icon: Download, action: onExport},
        {
            label: t('editor.notebook.exportHtml'),
            icon: FileCode,
            action: onExportHtml,
        },
        {
            label: t('editor.notebook.exportSql'),
            icon: FileDown,
            action: onExportSql,
        },
        {
            label: t('editor.notebook.exportMarkdown'),
            icon: FileText,
            action: onExportMarkdown,
        },
        {
            label: t('editor.notebook.exportIpynb'),
            icon: FileJson,
            action: onExportIpynb,
        },
    ];

    const moreItems: ContextMenuItem[] = [
        ...(onSave ? [{label: t('common.save'), icon: Save, action: onSave}] : []),
        {label: t('editor.notebook.undo'), icon: Undo2, action: onUndo, disabled: !canUndo},
        {label: t('editor.notebook.redo'), icon: Redo2, action: onRedo, disabled: !canRedo},
        {label: t('editor.notebook.collapseAll'), icon: ChevronsDownUp, action: onCollapseAll},
        {label: t('editor.notebook.expandAll'), icon: ChevronsUpDown, action: onExpandAll},
        {
            label: t('editor.notebook.clearOutputs'),
            icon: Eraser,
            action: () => {
                // The menu item unmounts. Give the dialog a stable return target.
                menu?.trigger.focus();
                onClearOutputs();
            },
            disabled: !canClearOutputs,
        },
        {label: t('editor.notebook.import'), icon: Upload, action: onImport},
        ...(onViewModeChange
            ? [
                  {
                      label: t('editor.notebook.reportMode'),
                      icon: Presentation,
                      action: () => onViewModeChange('report'),
                  },
              ]
            : []),
    ];

    const toolbar = (
        <div
            {...touch.handlers}
            onClickCapture={(event) => {
                // Ignore mouse clicks in the sheet to keep More mounted, but still
                // suppress touch and compatibility clicks after a swipe.
                if (event.currentTarget.contains(event.target as Node) || touch.isTouchClick(event))
                    touch.handlers.onClickCapture(event);
            }}
            data-compact={condensed}
            className="notebook-toolbar @container min-w-0 max-w-full bg-elevated border-b border-default flex items-center px-2 gap-0.5 flex-wrap"
        >
            {!isReportMode && (
                <>
                    <button
                        type="button"
                        onClick={(e) => openMenu(e, 'add')}
                        title={t('editor.notebook.addCell')}
                        aria-label={t('editor.notebook.addCell')}
                        aria-expanded={menu?.kind === 'add'}
                        className="flex items-center gap-1 px-2 py-1 text-xs font-semibold text-primary hover:bg-surface-secondary rounded transition-colors shrink-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    >
                        <Plus size={14} />
                        <span className="hidden @[440px]:inline">
                            {t('editor.notebook.addCell')}
                        </span>
                        {!condensed && <ChevronDown size={12} className="text-muted" />}
                    </button>

                    {!condensed && <Separator />}

                    <ToolbarGroup>
                        {!condensed && (
                            <>
                                <ToolbarButton
                                    onClick={onUndo}
                                    disabled={!canUndo}
                                    title={t('editor.notebook.undo')}
                                >
                                    <Undo2 size={14} />
                                </ToolbarButton>
                                <ToolbarButton
                                    onClick={onRedo}
                                    disabled={!canRedo}
                                    title={t('editor.notebook.redo')}
                                >
                                    <Redo2 size={14} />
                                </ToolbarButton>
                            </>
                        )}
                        {panels && (
                            <>
                                <ToolbarButton
                                    title={t('editor.notebook.outline')}
                                    expanded={panels.active === 'outline'}
                                    ref={panels.active === 'outline' ? panelTrigger : undefined}
                                    onClick={() => panels.toggle('outline')}
                                >
                                    <List size={14} />
                                </ToolbarButton>
                                <ToolbarButton
                                    title={t('editor.notebook.parameters')}
                                    expanded={panels.active === 'params'}
                                    ref={panels.active === 'params' ? panelTrigger : undefined}
                                    onClick={() => panels.toggle('params')}
                                >
                                    <Variable size={14} />
                                </ToolbarButton>
                            </>
                        )}
                        <button
                            type="button"
                            ref={historyOpen ? panelTrigger : undefined}
                            onClick={onToggleHistory}
                            title={t('editor.notebook.history.title')}
                            aria-label={t('editor.notebook.history.title')}
                            aria-expanded={historyOpen}
                            className={`flex items-center gap-1.5 px-2 py-1 text-xs rounded transition-colors shrink-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${
                                historyOpen
                                    ? 'bg-surface-secondary text-primary'
                                    : 'text-secondary hover:text-primary hover:bg-surface-secondary'
                            }`}
                        >
                            <History size={14} />
                        </button>
                    </ToolbarGroup>

                    {!condensed && <Separator />}
                </>
            )}

            <ToolbarGroup>
                <ToolbarButton
                    onClick={onRunAll}
                    disabled={isRunning || runDisabled}
                    title={t('editor.notebook.runAllTooltip')}
                    label={t('editor.notebook.runAll')}
                >
                    {isRunning ? (
                        <Loader2 size={14} className="animate-spin" />
                    ) : (
                        <Play size={14} className="text-accent-success" />
                    )}
                    <span className="hidden @[440px]:inline">{t('editor.notebook.runAll')}</span>
                </ToolbarButton>

                {!isReportMode && !condensed && (
                    <button
                        type="button"
                        onClick={onToggleStopOnError}
                        aria-label={t('editor.notebook.stopOnError')}
                        aria-pressed={stopOnError}
                        title={t('editor.notebook.stopOnErrorTooltip')}
                        className={`flex items-center gap-1 px-1.5 py-1 text-[10px] rounded transition-colors shrink-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${
                            stopOnError
                                ? 'bg-accent-error/15 text-accent-error font-semibold'
                                : 'text-muted hover:text-secondary hover:bg-surface-secondary'
                        }`}
                    >
                        <OctagonX size={12} />
                        <span className="hidden @[540px]:inline">
                            {t('editor.notebook.stopOnError')}
                        </span>
                    </button>
                )}
            </ToolbarGroup>

            {!isReportMode && !condensed && (
                <>
                    <Separator />

                    <ToolbarGroup>
                        <ToolbarButton
                            onClick={onCollapseAll}
                            title={t('editor.notebook.collapseAll')}
                        >
                            <ChevronsDownUp size={14} />
                            <span className="hidden @[720px]:inline">
                                {t('editor.notebook.collapseAll')}
                            </span>
                        </ToolbarButton>
                        <ToolbarButton onClick={onExpandAll} title={t('editor.notebook.expandAll')}>
                            <ChevronsUpDown size={14} />
                            <span className="hidden @[720px]:inline">
                                {t('editor.notebook.expandAll')}
                            </span>
                        </ToolbarButton>
                        <ToolbarButton
                            onClick={onClearOutputs}
                            disabled={!canClearOutputs}
                            title={t('editor.notebook.clearOutputs')}
                        >
                            <Eraser size={14} />
                            <span className="hidden @[720px]:inline">
                                {t('editor.notebook.clearOutputs')}
                            </span>
                        </ToolbarButton>
                    </ToolbarGroup>
                </>
            )}

            {!condensed && <div className="flex-1 min-w-2" />}

            {onViewModeChange && condensed && isReportMode && (
                <ToolbarButton
                    title={t('editor.notebook.editMode')}
                    onClick={() => onViewModeChange('edit')}
                >
                    <Pencil size={14} />
                </ToolbarButton>
            )}
            {onViewModeChange && !condensed && (
                <>
                    <div
                        role="group"
                        aria-label={t('editor.notebook.viewMode')}
                        className="flex items-center bg-base border border-default rounded p-0.5 gap-0.5 shrink-0"
                    >
                        <button
                            type="button"
                            onClick={() => onViewModeChange('edit')}
                            aria-pressed={viewMode === 'edit'}
                            className={`flex items-center gap-1 px-2 py-0.5 text-xs rounded transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${
                                viewMode === 'edit'
                                    ? 'bg-surface-secondary text-primary font-semibold'
                                    : 'text-muted hover:text-secondary'
                            }`}
                        >
                            <Pencil size={12} />
                            <span>{t('editor.notebook.editMode')}</span>
                        </button>
                        <button
                            type="button"
                            onClick={() => onViewModeChange('report')}
                            aria-pressed={viewMode === 'report'}
                            className={`flex items-center gap-1 px-2 py-0.5 text-xs rounded transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${
                                viewMode === 'report'
                                    ? 'bg-accent-primary text-inverse font-semibold'
                                    : 'text-muted hover:text-secondary'
                            }`}
                        >
                            <Presentation size={12} />
                            <span>{t('editor.notebook.reportMode')}</span>
                        </button>
                    </div>
                    <Separator />
                </>
            )}

            <ToolbarGroup>
                <ToolbarButton
                    onClick={(e) => openMenu(e, 'export')}
                    expanded={menu?.kind === 'export'}
                    title={t('editor.notebook.export')}
                >
                    <Download size={14} />
                    <span className="hidden @[560px]:inline">{t('editor.notebook.export')}</span>
                    {!condensed && <ChevronDown size={12} className="text-muted" />}
                </ToolbarButton>

                {!isReportMode && condensed && (
                    <ToolbarButton
                        title={t('editor.notebook.moreActions')}
                        expanded={menu?.kind === 'more'}
                        onClick={(e) => openMenu(e, 'more')}
                    >
                        <MoreHorizontal size={14} />
                    </ToolbarButton>
                )}
                {!isReportMode && !condensed && (
                    <ToolbarButton onClick={onImport} title={t('editor.notebook.import')}>
                        <Upload size={14} />
                        <span className="hidden @[640px]:inline">
                            {t('editor.notebook.import')}
                        </span>
                    </ToolbarButton>
                )}
            </ToolbarGroup>

            {menu && (
                <ContextMenu
                    x={menu.x}
                    y={menu.y}
                    compact={condensed || menu.kind === 'more'}
                    listenForDocumentEscape={false}
                    items={
                        menu.kind === 'more'
                            ? moreItems
                            : menu.kind === 'add'
                              ? addItems
                              : exportItems
                    }
                    onClose={() => setMenu(null)}
                    onEscape={() => {
                        if (ownsKey()) menu.trigger.focus();
                    }}
                >
                    {menu.kind === 'more' && (
                        <button
                            type="button"
                            aria-pressed={stopOnError}
                            onClick={onToggleStopOnError}
                            className={`flex items-center gap-2 w-full text-sm px-3 py-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${stopOnError ? 'text-accent-error bg-accent-error/15' : 'text-secondary hover:bg-surface-tertiary'}`}
                        >
                            <OctagonX size={14} />
                            {t('editor.notebook.stopOnError')}
                        </button>
                    )}
                </ContextMenu>
            )}
        </div>
    );

    // Observe the pane, not the toolbar: compact mode changes its inline padding.
    return (
        <div ref={ref} className="min-w-0 max-w-full shrink-0">
            {toolbar}
        </div>
    );
}
