import {useCallback, useLayoutEffect, useRef, useState} from 'react';
import {getKeyboardColumnWidth, isColumnResizeKey} from '@/utils/columnResize';
import {clamp} from '@/utils/number';

interface LockedColumnResizeOptions {
    /** The `<table>` whose `<colgroup>` holds one `<col>` per width. */
    tableRef: React.RefObject<HTMLTableElement | null>;
    /** Current widths, indexed like the `<col>` elements; null while unlocked. */
    widths: readonly number[] | null;
    minWidth: number;
    maxWidth: number;
    /** Render drag widths alongside the frozen geometry rather than painting just the table. */
    previewStickyLayout: boolean;
    /** Commits a new width for the column at `index`. */
    onResize: (index: number, width: number) => void;
}

/**
 * Mouse and keyboard resizing for a table whose column widths live in the
 * caller's state (the DataGrid's locked widths, #844), driving the shared
 * `ColumnResizeHandle`.
 *
 * Mouse moves are coalesced into animation frames. Without a frozen prefix
 * the frame paints the width and handle directly, without rendering the grid.
 * With a freeze requested, the preview lets the caller render the widths,
 * sticky cells and scroll padding together, even if the freeze is clamped out.
 * Mouse up commits once; Escape discards the preview. The handle's keys
 * (arrows, Shift for larger steps, Home/End for the limits) commit straight away.
 */
export function useLockedColumnResize({
    tableRef,
    widths,
    minWidth,
    maxWidth,
    previewStickyLayout,
    onResize,
}: LockedColumnResizeOptions) {
    const [preview, setPreview] = useState<{
        baseWidths: readonly number[];
        index: number;
        width: number;
    } | null>(null);
    // A drag belongs to the captured column layout. Cancel its frame and
    // listeners when columns change or the table is removed.
    const endDragRef = useRef<(() => void) | null>(null);
    useLayoutEffect(() => () => endDragRef.current?.(), [widths, previewStickyLayout]);

    const startResize = useCallback(
        (index: number, e: React.MouseEvent) => {
            if (e.button !== 0) return;
            // Keep the press away from the header: no column selection, no sort,
            // no text selection, no focus change.
            e.preventDefault();
            e.stopPropagation();
            const table = tableRef.current;
            const col = table?.querySelectorAll('col')[index];
            const startWidth = widths?.[index];
            if (!table || !col || !widths || startWidth === undefined) return;
            endDragRef.current?.();

            const handle = e.currentTarget as HTMLElement;
            const startX = e.clientX;
            const otherColumnsWidth = widths.reduce((sum, w) => sum + w, 0) - startWidth;
            const initialTableWidth = table.style.width;
            let width = startWidth;
            let frame = 0;

            const paint = (next: number, tableWidth: string) => {
                col.style.width = `${next}px`;
                table.style.width = tableWidth;
                handle.setAttribute('aria-valuenow', String(Math.round(next)));
            };
            const onFrame = () => {
                frame = 0;
                if (previewStickyLayout) {
                    setPreview({baseWidths: widths, index, width});
                } else {
                    paint(width, `${otherColumnsWidth + width}px`);
                }
            };
            const onMove = (ev: MouseEvent) => {
                const next = Math.round(
                    clamp(startWidth + ev.clientX - startX, minWidth, maxWidth),
                );
                if (next === width) return;
                width = next;
                if (!frame) frame = requestAnimationFrame(onFrame);
            };
            const end = () => {
                if (frame) cancelAnimationFrame(frame);
                frame = 0;
                endDragRef.current = null;
                document.body.style.cursor = '';
                document.body.style.userSelect = '';
                window.removeEventListener('mousemove', onMove);
                window.removeEventListener('mouseup', onUp);
                window.removeEventListener('keydown', onKey, true);
            };
            const cancel = () => {
                end();
                if (previewStickyLayout) setPreview(null);
            };
            const onUp = () => {
                cancel();
                if (!previewStickyLayout) {
                    // Paint the final width if a frame is still pending.
                    paint(
                        width,
                        width === startWidth ? initialTableWidth : `${otherColumnsWidth + width}px`,
                    );
                }
                if (width !== startWidth) onResize(index, width);
            };
            const onKey = (ev: KeyboardEvent) => {
                if (ev.key !== 'Escape') return;
                ev.preventDefault();
                ev.stopPropagation();
                cancel();
                if (!previewStickyLayout) paint(startWidth, initialTableWidth);
            };

            document.body.style.cursor = 'col-resize';
            document.body.style.userSelect = 'none';
            window.addEventListener('mousemove', onMove);
            window.addEventListener('mouseup', onUp);
            window.addEventListener('keydown', onKey, true);
            endDragRef.current = cancel;
        },
        [tableRef, widths, minWidth, maxWidth, previewStickyLayout, onResize],
    );

    const onResizeKeyDown = useCallback(
        (index: number, e: React.KeyboardEvent) => {
            const width = widths?.[index];
            if (width === undefined || !isColumnResizeKey(e.key)) return;
            // Handled here, so the grid's own arrow-key navigation stays put.
            e.preventDefault();
            e.stopPropagation();
            const next = getKeyboardColumnWidth(e.key, e.shiftKey, width, minWidth, maxWidth);
            if (next !== null && next !== width) onResize(index, next);
        },
        [widths, minWidth, maxWidth, onResize],
    );

    const resizePreview = previewStickyLayout && preview?.baseWidths === widths ? preview : null;
    return {startResize, onResizeKeyDown, resizePreview};
}
