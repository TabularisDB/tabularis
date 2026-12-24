import React, {useCallback, useEffect, useLayoutEffect, useRef, useState, useMemo} from 'react';
import {ChevronRight} from 'lucide-react';
import {createPortal} from 'react-dom';
import {
    calculateContextMenuPosition,
    calculateSubmenuOffsetY,
    type ViewportConstraints,
} from '@/utils/contextMenu';
import {useViewportLayout} from '@/hooks/useMediaQuery';
import {getVisibleViewportRect, type VisibleViewportRect} from '@/utils/responsive';

export interface ContextMenuItem {
    label?: string;
    icon?: React.ElementType;
    action?: () => void;
    danger?: boolean;
    disabled?: boolean;
    separator?: boolean;
    /** Renders a non-interactive section label instead of a clickable item. */
    header?: boolean;
    /** Header only: keep the label's case and use the mono font (identifiers). */
    mono?: boolean;
    /** Header only: secondary text shown after the label, truncated (full text on hover). */
    hint?: string;
    /** Short monospace tag (e.g. a SQL operator) shown in a chip before the label. */
    badge?: string;
    /** Nesting depth for tree-style menus; adds left indentation per level. */
    indent?: number;
    /** When set, the item opens a flyout submenu to the side on hover. */
    submenu?: ContextMenuItem[];
}

interface ContextMenuProps {
    x: number;
    y: number;
    items: ContextMenuItem[];
    onClose: () => void;
    /** Optional additional content rendered after the menu items (e.g. plugin slot anchors) */
    children?: React.ReactNode;
    /** Optional right boundary in px. Menu won't extend past this x coordinate. */
    boundaryRight?: number;
    /**
     * Inline submenus in a bounded sheet, for narrow/touch viewports.
     * Defaults to `true` on compact viewports (`<48rem`).
     */
    compact?: boolean;
    /** In a compact sheet, restore focus to the opener after keyboard dismissal. */
    onEscape?: () => void;
    /** Disable when the owner already routes Escape outside the menu by pane. */
    listenForDocumentEscape?: boolean;
}

/** Renders a single interactive/label/separator row (no submenu handling). */
const MenuRow = ({
    item,
    onClose,
    onKeyDown,
}: {
    item: ContextMenuItem;
    onClose: () => void;
    onKeyDown?: React.KeyboardEventHandler<HTMLButtonElement>;
}) => {
    if (item.separator) {
        return <div className="h-px bg-default my-1" />;
    }

    if (item.header) {
        return (
            <div
                className={`px-3 pt-1.5 pb-1 text-muted flex items-center gap-1.5 select-none ${
                    item.mono
                        ? 'text-xs font-mono'
                        : 'text-[10px] font-semibold uppercase tracking-wider'
                }`}
            >
                {item.icon && <item.icon size={11} className="shrink-0 text-muted" />}
                <span
                    className={
                        item.hint !== undefined ? 'shrink-0 max-w-[50%] truncate' : 'truncate'
                    }
                >
                    {item.label}
                </span>
                {item.hint !== undefined && (
                    <>
                        <span aria-hidden="true">·</span>
                        <span
                            title={item.hint}
                            className="min-w-0 max-w-[16rem] truncate text-primary"
                        >
                            {item.hint}
                        </span>
                    </>
                )}
            </div>
        );
    }

    const Icon = item.icon;
    const depth = item.indent ?? 0;
    return (
        <button
            onKeyDown={onKeyDown}
            onClick={() => {
                if (!item.disabled && item.action) {
                    item.action();
                    onClose();
                }
            }}
            disabled={item.disabled}
            className={`
        w-full text-left pr-3 py-2 text-sm flex items-center gap-2
        ${depth === 0 ? 'pl-3' : 'pl-0'}
        ${
            item.disabled
                ? 'text-muted/50 cursor-not-allowed'
                : `hover:bg-surface-tertiary ${item.danger ? 'text-accent-error' : 'text-primary'}`
        }
      `}
        >
            {/* Tree guides — one rail per nesting level */}
            {depth > 0 && (
                <span className="self-stretch shrink-0 flex pl-3">
                    {Array.from({length: depth}).map((_, level) => (
                        <span
                            key={level}
                            className="relative self-stretch shrink-0"
                            style={{width: '0.85rem'}}
                        >
                            <span className="absolute inset-y-0 left-1/2 w-px bg-default/70" />
                            {level === depth - 1 && (
                                <span className="absolute left-1/2 top-1/2 h-px w-1/2 bg-default/70" />
                            )}
                        </span>
                    ))}
                </span>
            )}
            {item.badge !== undefined ? (
                <span className="shrink-0 min-w-[3.25rem] px-1 py-px rounded border border-default bg-surface-tertiary text-center font-mono text-[11px] font-semibold leading-4 text-accent [font-variant-ligatures:none]">
                    {item.badge}
                </span>
            ) : (
                Icon && (
                    <Icon
                        size={14}
                        className={`shrink-0 ${item.disabled ? 'text-muted/50' : item.danger ? 'text-accent-error' : 'text-secondary'}`}
                    />
                )
            )}
            <span className="truncate">{item.label}</span>
        </button>
    );
};

/** An item that opens a flyout submenu on hover, flipping side to stay on-screen. */
const SubmenuRow = ({
    item,
    onClose,
    openLeft,
    compact,
}: {
    item: ContextMenuItem;
    onClose: () => void;
    openLeft: boolean;
    compact: boolean;
}) => {
    const [open, setOpen] = useState(false);
    // Vertical shift keeping the flyout inside the viewport when the row is
    // near the bottom edge (measured right after the flyout mounts).
    const [offsetY, setOffsetY] = useState(0);
    const rootRef = useRef<HTMLDivElement>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const submenuRef = useRef<HTMLDivElement>(null);
    const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const focusFirstOnOpen = useRef(false);
    const suppressFocusOpen = useRef(false);
    const pointerFocus = useRef(false);

    const cancelClose = () => {
        if (closeTimer.current) {
            clearTimeout(closeTimer.current);
            closeTimer.current = null;
        }
    };
    const scheduleClose = () => {
        cancelClose();
        closeTimer.current = setTimeout(() => {
            if (pointerFocus.current || !rootRef.current?.contains(document.activeElement)) {
                setOpen(false);
                setOffsetY(0);
            }
        }, 120);
    };
    const closeSubmenu = () => {
        cancelClose();
        setOpen(false);
        setOffsetY(0);
    };
    const focusFirstItem = () => {
        submenuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    };
    const handleSubmenuKeyDown: React.KeyboardEventHandler<HTMLButtonElement> = (event) => {
        pointerFocus.current = false;
        if (event.key === 'ArrowLeft' || event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            suppressFocusOpen.current = true;
            closeSubmenu();
            triggerRef.current?.focus();
        }
    };

    useEffect(() => () => cancelClose(), []);

    useLayoutEffect(() => {
        if (!open) return;
        const el = submenuRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        if (!compact) {
            const vp = getVisibleViewportRect();
            setOffsetY(calculateSubmenuOffsetY(rect.top, rect.height, vp.height, 10, vp.offsetTop));
        }
        if (focusFirstOnOpen.current) {
            focusFirstOnOpen.current = false;
            focusFirstItem();
        }
    }, [open, compact]);

    const Icon = item.icon;
    return (
        <div
            ref={rootRef}
            className="relative"
            onMouseEnter={
                compact
                    ? undefined
                    : () => {
                          cancelClose();
                          setOpen(true);
                      }
            }
            onMouseLeave={compact ? undefined : scheduleClose}
            onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node)) {
                    pointerFocus.current = false;
                    closeSubmenu();
                }
            }}
        >
            {/* A click also opens the flyout (focus and the arrow keys do too),
          so its items are reachable without a pointer hover. */}
            <button
                ref={triggerRef}
                type="button"
                onPointerDown={() => {
                    pointerFocus.current = true;
                }}
                disabled={item.disabled}
                aria-haspopup="menu"
                aria-expanded={open}
                onClick={() => {
                    cancelClose();
                    setOpen(compact ? !open : true);
                }}
                onFocus={() => {
                    if (compact) return;
                    if (suppressFocusOpen.current) {
                        suppressFocusOpen.current = false;
                        return;
                    }
                    cancelClose();
                    setOpen(true);
                }}
                onKeyDown={(event) => {
                    pointerFocus.current = false;
                    if (event.key === 'ArrowRight') {
                        event.preventDefault();
                        if (open) focusFirstItem();
                        else {
                            focusFirstOnOpen.current = true;
                            setOpen(true);
                        }
                    } else if ((event.key === 'ArrowLeft' || event.key === 'Escape') && open) {
                        event.preventDefault();
                        event.stopPropagation();
                        closeSubmenu();
                    }
                }}
                className={`
          w-full text-left pl-3 pr-2 py-2 text-sm flex items-center gap-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus
          ${
              item.disabled
                  ? 'text-muted/50 cursor-not-allowed'
                  : `text-primary ${open ? 'bg-surface-tertiary' : 'hover:bg-surface-tertiary'}`
          }
        `}
            >
                {Icon && (
                    <Icon
                        size={14}
                        className={`shrink-0 ${item.disabled ? 'text-muted/50' : 'text-secondary'}`}
                    />
                )}
                <span className="truncate flex-1">{item.label}</span>
                <ChevronRight
                    size={14}
                    className={`shrink-0 text-muted ${compact && open ? 'rotate-90' : ''}`}
                />
            </button>

            {open && !item.disabled && item.submenu && item.submenu.length > 0 && (
                <div
                    ref={submenuRef}
                    style={{top: offsetY}}
                    className={
                        compact
                            ? 'border-l border-default ml-4'
                            : `
            absolute z-50 min-w-[180px] max-h-[60dvh] overflow-y-auto
            bg-surface-secondary border border-strong rounded-lg shadow-xl py-1
            animate-in fade-in zoom-in-95 duration-100
            ${openLeft ? 'right-full mr-1 origin-top-right' : 'left-full ml-1 origin-top-left'}
          `
                    }
                >
                    {item.submenu.map((sub, i) => {
                        const subKey = sub.separator
                            ? `sub-sep-${i}`
                            : sub.label
                              ? `${sub.label}-${i}`
                              : `sub-${i}`;
                        return (
                            <MenuRow
                                key={subKey}
                                item={sub}
                                onClose={onClose}
                                onKeyDown={handleSubmenuKeyDown}
                            />
                        );
                    })}
                </div>
            )}
        </div>
    );
};

export const ContextMenu = ({
    x,
    y,
    items,
    onClose,
    children,
    boundaryRight,
    compact: compactProp,
    onEscape,
    listenForDocumentEscape = true,
}: ContextMenuProps) => {
    const viewportLayout = useViewportLayout();
    const compact = compactProp ?? viewportLayout === 'compact';
    const menuRef = useRef<HTMLDivElement>(null);
    const ownedMouseDown = useRef<MouseEvent | null>(null);
    const [viewport, setViewport] = useState<VisibleViewportRect>(() => getVisibleViewportRect());
    const [menuSize, setMenuSize] = useState<{
        width: number;
        height: number;
        maxHeight?: number;
        maxWidth?: number;
    } | null>(null);
    const hasChildren = Boolean(children);

    useEffect(() => {
        // The initial rect comes from the useState initializer; only track later changes.
        const updateViewport = () => setViewport(getVisibleViewportRect());
        window.addEventListener('resize', updateViewport);
        const vv = window.visualViewport;
        vv?.addEventListener('resize', updateViewport);
        vv?.addEventListener('scroll', updateViewport);
        return () => {
            window.removeEventListener('resize', updateViewport);
            vv?.removeEventListener('resize', updateViewport);
            vv?.removeEventListener('scroll', updateViewport);
        };
    }, []);

    useEffect(() => {
        if (compact) {
            menuRef.current?.focus({preventScroll: true});
            return;
        }
        const menu = menuRef.current;
        if (!menu) return;
        const measure = () => {
            const vp = getVisibleViewportRect();
            const availableHeight = Math.max(vp.height - 20, 0);
            const availableWidth = Math.max(vp.width - 20, 0);
            if (!hasChildren || !menu.querySelector('[data-slot]')) {
                const {width, height} = menu.getBoundingClientRect();
                setMenuSize({
                    width,
                    height,
                    maxHeight:
                        availableHeight > 0 && height >= availableHeight
                            ? availableHeight
                            : undefined,
                    maxWidth:
                        availableWidth > 0 && width >= availableWidth ? availableWidth : undefined,
                });
                return;
            }
            // Layout dimensions exclude the opening animation's scale transform.
            const {offsetWidth: width, offsetHeight: height} = menu;
            setMenuSize({
                width,
                height,
                maxHeight:
                    availableHeight > 0 && height >= availableHeight ? availableHeight : undefined,
                maxWidth:
                    availableWidth > 0 && width >= availableWidth ? availableWidth : undefined,
            });
        };
        measure();
        if (!hasChildren) return;
        // Sandboxed plugin frames report their height after the menu opens.
        const observer = new ResizeObserver(measure);
        observer.observe(menu);
        window.addEventListener('resize', measure);
        return () => {
            observer.disconnect();
            window.removeEventListener('resize', measure);
        };
    }, [compact, hasChildren, viewport.width, viewport.height]);

    const position = useMemo(() => {
        if (!menuSize) {
            return {top: y, left: x};
        }

        const constraints: ViewportConstraints = {
            viewportWidth: viewport.width,
            viewportHeight: viewport.height,
            viewportTop: viewport.offsetTop,
            viewportLeft: viewport.offsetLeft,
            menuWidth: menuSize.width,
            menuHeight: menuSize.height,
            clickX: x,
            clickY: y,
            margin: 10,
            boundaryRight,
        };

        return calculateContextMenuPosition(constraints);
    }, [x, y, menuSize, boundaryRight, viewport]);

    // Flyout submenus open to the right by default, flipping left when there
    // isn't enough room (estimated 200px submenu width).
    const openSubmenuLeft = useMemo(() => {
        const width = menuSize?.width ?? 180;
        return position.left + width + 200 > viewport.offsetLeft + viewport.width;
    }, [position.left, menuSize, viewport]);

    const handleEscape = useCallback(
        (event: KeyboardEvent | React.KeyboardEvent) => {
            if (event.key !== 'Escape' || event.defaultPrevented) return;
            if (compact) {
                event.preventDefault();
                event.stopPropagation();
            }
            onClose();
            if (compact) onEscape?.();
        },
        [compact, onClose, onEscape],
    );

    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            const inside =
                ownedMouseDown.current === event || menuRef.current?.contains(event.target as Node);
            ownedMouseDown.current = null;
            if (menuRef.current && !inside) {
                onClose();
            }
        };

        document.addEventListener('mousedown', handleClickOutside);
        if (listenForDocumentEscape) document.addEventListener('keydown', handleEscape);

        return () => {
            document.removeEventListener('mousedown', handleClickOutside);
            document.removeEventListener('keydown', handleEscape);
        };
    }, [handleEscape, listenForDocumentEscape, onClose]);

    // Adjust position to keep within viewport
    const desktopStyle: React.CSSProperties = {
        top: position.top,
        left: position.left,
        ...(menuSize?.maxHeight !== undefined && {
            maxHeight: menuSize.maxHeight,
            overflowY: 'auto',
        }),
        ...(menuSize?.maxWidth !== undefined && {
            maxWidth: menuSize.maxWidth,
        }),
    };

    // In compact mode, keep the sheet above the software keyboard if visualViewport shrinks.
    const compactStyle: React.CSSProperties | undefined =
        typeof window !== 'undefined' &&
        window.visualViewport &&
        window.visualViewport.scale === 1 &&
        window.visualViewport.height < window.innerHeight
            ? {
                  bottom: `${Math.max(8, window.innerHeight - (viewport.offsetTop + viewport.height) + 8)}px`,
                  maxHeight: `${Math.max(120, Math.floor(viewport.height * 0.65))}px`,
              }
            : undefined;

    const menu = (
        <div
            ref={menuRef}
            onMouseDownCapture={(event) => {
                // React capture also reaches menu-owned dialogs portaled outside the menu DOM.
                ownedMouseDown.current = event.nativeEvent;
            }}
            tabIndex={compact ? -1 : undefined}
            // Inline submenus are part of the sheet. Handle Escape before it
            // can reach the grid or global handlers.
            onKeyDownCapture={compact ? handleEscape : undefined}
            style={compact ? compactStyle : desktopStyle}
            className={`fixed bg-surface-secondary border border-strong rounded-lg shadow-xl py-1 ${compact ? 'z-[110] inset-x-2 bottom-[max(0.5rem,env(safe-area-inset-bottom))] mx-auto max-w-lg max-h-[65dvh] overflow-y-auto overscroll-contain [&_button]:min-h-touch' : 'z-50 min-w-[160px] animate-in fade-in zoom-in-95 duration-100'}`}
        >
            {items.map((item, index) => {
                const key = item.separator
                    ? `sep-${index}`
                    : item.label
                      ? `${item.label}-${index}`
                      : `item-${index}`;
                return item.submenu ? (
                    <SubmenuRow
                        key={key}
                        item={item}
                        onClose={onClose}
                        openLeft={openSubmenuLeft}
                        compact={compact || menuSize?.maxHeight !== undefined}
                    />
                ) : (
                    <MenuRow key={key} item={item} onClose={onClose} />
                );
            })}
            {children}
        </div>
    );
    return compact ? createPortal(menu, document.body) : menu;
};
