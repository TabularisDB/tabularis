import {lazy, Suspense, useCallback, useEffect, useRef} from 'react';
import {useTranslation} from 'react-i18next';
import {useRightSidebar} from '@/hooks/useRightSidebar';
import {useRightSidebarResize} from '@/hooks/useRightSidebarResize';
import {useMediaQuery} from '@/hooks/useMediaQuery';
import {useEscapeKey} from '@/hooks/useEscapeKey';
import {LoadingState} from '@/components/ui/LoadingState';

const RowEditorPanel = lazy(() =>
    import('@/components/ui/RowEditorPanel').then((m) => ({default: m.RowEditorPanel})),
);

export const RightSidebar = () => {
    const {t} = useTranslation();
    const {
        isOpen,
        activePanel,
        rowEditorData,
        isPinned,
        close,
        togglePin,
        onChangeRef,
        setHasDraft,
    } = useRightSidebar();
    const returnFocusTo = rowEditorData?.returnFocusTo;
    const {width, startResize} = useRightSidebarResize();
    const narrowViewport = useMediaQuery('(max-width: 640px)');
    const compact = narrowViewport || rowEditorData?.touchMode === true;
    const panelRef = useRef<HTMLElement>(null);
    const focusSessionRef = useRef<{
        panel: HTMLElement;
        shouldRestoreFocus: boolean;
        previouslyFocused: HTMLElement | null;
        returnFocusTo: typeof returnFocusTo;
    } | null>(null);

    const restoreFocus = useCallback(() => {
        const session = focusSessionRef.current;
        focusSessionRef.current = null;
        if (!session?.shouldRestoreFocus) return;
        const active = document.activeElement;
        if (!session.panel.contains(active) && active !== document.body) return;
        const previous = session.previouslyFocused;
        const target =
            previous?.isConnected && previous !== document.body
                ? previous
                : session.returnFocusTo?.();
        if (target?.isConnected) target.focus({preventScroll: true});
    }, []);

    const handleClose = useCallback(() => {
        close();
        restoreFocus();
    }, [close, restoreFocus]);
    useEscapeKey(isOpen && compact, handleClose);

    useEffect(() => {
        if (!isOpen) {
            restoreFocus();
            return;
        }
        const panel = panelRef.current;
        if (!panel) return;
        const active = document.activeElement;
        const outsideFocus =
            active instanceof HTMLElement &&
            active !== document.body &&
            active !== document.documentElement &&
            !panel.contains(active)
                ? active
                : null;
        const session = focusSessionRef.current;
        if (session) {
            session.returnFocusTo = returnFocusTo;
            if (compact && !session.shouldRestoreFocus) {
                session.shouldRestoreFocus = true;
                session.previouslyFocused ??= outsideFocus;
            }
            return;
        }
        // Move focus only on opening, never while an open sidebar changes layout.
        const moveFocus = compact && !panel.contains(active);
        focusSessionRef.current = {
            panel,
            shouldRestoreFocus: compact,
            previouslyFocused: compact ? outsideFocus : null,
            returnFocusTo,
        };
        if (moveFocus) panel.focus({preventScroll: true});
    }, [compact, isOpen, restoreFocus, returnFocusTo]);

    useEffect(() => {
        if (!compact || !isOpen) return;
        const panel = panelRef.current;
        if (!panel) return;
        const viewport = window.visualViewport;
        const fitViewport = () => {
            if (!viewport) return;
            panel.style.setProperty('--row-editor-top', `${viewport.offsetTop}px`);
            panel.style.setProperty('--row-editor-height', `${viewport.height}px`);
        };
        fitViewport();
        viewport?.addEventListener('resize', fitViewport);
        viewport?.addEventListener('scroll', fitViewport);
        return () => {
            viewport?.removeEventListener('resize', fitViewport);
            viewport?.removeEventListener('scroll', fitViewport);
            panel.style.removeProperty('--row-editor-top');
            panel.style.removeProperty('--row-editor-height');
        };
    }, [compact, isOpen]);

    // Stable onChange that delegates to the ref (always calls the latest handler)
    const handleChange = useCallback(
        (colName: string, value: unknown) => onChangeRef.current?.(colName, value) ?? false,
        [onChangeRef],
    );

    if (!isOpen || !activePanel) return null;

    return (
        <aside
            ref={panelRef}
            aria-label={t('rowEditor.title')}
            tabIndex={compact ? -1 : undefined}
            className={`bg-elevated flex flex-col min-h-0 shrink-0 overflow-hidden ${
                compact
                    ? 'fixed inset-x-0 top-[var(--row-editor-top,0px)] h-[var(--row-editor-height,100dvh)] z-50'
                    : 'relative border-s border-strong animate-slide-in-right'
            }`}
            style={compact ? undefined : {width: `${width}px`}}
        >
            {/* Left-edge resize handle */}
            {!compact && (
                <button
                    type="button"
                    onMouseDown={startResize}
                    aria-label={t('rightSidebar.resize', {
                        defaultValue: 'Resize sidebar',
                    })}
                    title={t('rightSidebar.resize', {defaultValue: 'Resize sidebar'})}
                    className="absolute top-0 bottom-0 -start-1 w-2 cursor-col-resize group/resize z-10"
                >
                    <span
                        aria-hidden
                        className="absolute inset-y-0 left-1/2 -translate-x-1/2 w-px bg-default group-hover/resize:bg-accent-primary group-hover/resize:w-0.5 transition-all"
                    />
                </button>
            )}

            {/* Panel content */}
            {activePanel === 'row-editor' && rowEditorData && (
                <Suspense fallback={<LoadingState />}>
                    <RowEditorPanel
                        compact={compact}
                        readOnly={rowEditorData.readOnly}
                        extensionsEnabled={rowEditorData.extensionsEnabled}
                        rowData={rowEditorData.rowData}
                        originalRowData={rowEditorData.originalRowData}
                        rowIndex={rowEditorData.rowIndex}
                        isInsertion={rowEditorData.isInsertion}
                        columns={rowEditorData.columns}
                        autoIncrementColumns={rowEditorData.autoIncrementColumns}
                        defaultValueColumns={rowEditorData.defaultValueColumns}
                        nullableColumns={rowEditorData.nullableColumns}
                        onChange={handleChange}
                        onDraftChange={setHasDraft}
                        focusField={rowEditorData.focusField}
                        focusTrigger={rowEditorData.focusTrigger}
                        detectJsonInTextColumns={rowEditorData.detectJsonInTextColumns}
                        connectionId={rowEditorData.connectionId}
                        tableName={rowEditorData.tableName}
                        pkColumns={rowEditorData.pkColumns}
                        schema={rowEditorData.schema}
                        database={rowEditorData.database}
                        onClose={handleClose}
                        isPinned={isPinned}
                        onTogglePin={togglePin}
                    />
                </Suspense>
            )}
        </aside>
    );
};
