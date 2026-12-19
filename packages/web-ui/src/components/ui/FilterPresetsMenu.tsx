import {useCallback, useEffect, useId, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {useTranslation} from 'react-i18next';
import {Bookmark, BookmarkPlus, Pencil, Trash2} from 'lucide-react';
import clsx from 'clsx';
import {calculateContextMenuPosition} from '@/utils/contextMenu';
import {getVisibleViewportRect} from '@/utils/responsive';
import {MAX_FILTER_PRESETS_PER_TABLE, type FilterPreset} from '@/utils/filterPresets';

interface FilterPresetsMenuProps {
    presets: readonly FilterPreset[];
    /** The current filters have a complete condition to save. */
    canSave: boolean;
    limitReached: boolean;
    /**
     * Why presets cannot be changed yet (still loading, or the load failed). Saving,
     * renaming and deleting are blocked while it is set; applying still works.
     */
    blockedReason?: {message: string; failed: boolean};
    onApply: (preset: FilterPreset) => void;
    onSave: () => void;
    onRename: (preset: FilterPreset) => void;
    onDelete: (preset: FilterPreset) => void;
    /** Also receives the trigger button, for focus that must outlive this menu. */
    triggerRef?: React.RefObject<HTMLButtonElement | null>;
}

const MENU_WIDTH = 288;
const ROW_HEIGHT = 32;

/**
 * Saved filter presets of the table (#1708): apply, rename or delete one, or
 * save the current filters. A `menu` of `menuitem` buttons: arrow keys,
 * Home and End move, Escape closes and returns focus to the trigger.
 */
export function FilterPresetsMenu({
    presets,
    canSave,
    limitReached,
    blockedReason,
    onApply,
    onSave,
    onRename,
    onDelete,
    triggerRef,
}: FilterPresetsMenuProps) {
    const {t} = useTranslation();
    const [position, setPosition] = useState<{top: number; left: number}>();
    const trigger = useRef<HTMLButtonElement>(null);
    const menu = useRef<HTMLDivElement>(null);
    const id = useId();
    const hintId = useId();
    const label = t('toolbar.filterPresets.menu');

    const close = useCallback((restoreFocus = false) => {
        setPosition(undefined);
        if (restoreFocus) trigger.current?.focus();
    }, []);

    const open = () => {
        if (!trigger.current) return;
        const rect = trigger.current.getBoundingClientRect();
        const vp = getVisibleViewportRect();
        const width = Math.min(MENU_WIDTH, vp.width - 16);
        setPosition(
            calculateContextMenuPosition({
                clickX: rect.left,
                clickY: rect.bottom + 4,
                menuWidth: width,
                menuHeight: Math.min(
                    (Math.max(presets.length, 1) + 1) * ROW_HEIGHT + 16,
                    vp.height - 16,
                ),
                viewportWidth: vp.width,
                viewportHeight: vp.height,
                viewportTop: vp.offsetTop,
                viewportLeft: vp.offsetLeft,
                margin: 8,
            }),
        );
    };

    const setTrigger = useCallback(
        (node: HTMLButtonElement | null) => {
            trigger.current = node;
            if (triggerRef) triggerRef.current = node;
        },
        [triggerRef],
    );

    useEffect(() => {
        if (!position) return;
        const first = menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)');
        (first ?? menu.current)?.focus();
        const outside = (event: MouseEvent) => {
            if (
                event.target instanceof Node &&
                !menu.current?.contains(event.target) &&
                !trigger.current?.contains(event.target)
            )
                close();
        };
        const escape = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                close(true);
            }
        };
        const reposition = () => close();
        const scroll = (event: Event) => {
            if (!(event.target instanceof Node) || !menu.current?.contains(event.target)) close();
        };
        document.addEventListener('mousedown', outside);
        document.addEventListener('keydown', escape);
        window.addEventListener('resize', reposition);
        window.addEventListener('scroll', scroll, true);
        return () => {
            document.removeEventListener('mousedown', outside);
            document.removeEventListener('keydown', escape);
            window.removeEventListener('resize', reposition);
            window.removeEventListener('scroll', scroll, true);
        };
    }, [position, close]);

    const select = (action: () => void) => {
        close(true);
        action();
    };

    const handleMenuKeyDown = (event: React.KeyboardEvent) => {
        if (event.key === 'Tab') {
            close(true);
            return;
        }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const buttons = [
            ...(menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []),
        ];
        if (!buttons.length) return;
        const index = buttons.findIndex((button) => button === document.activeElement);
        const next =
            event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? buttons.length - 1
                  : (index + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length;
        buttons[next]?.focus();
    };

    const focusOnHover = (event: React.PointerEvent<HTMLButtonElement>) => {
        if (!event.currentTarget.disabled && event.pointerType !== 'touch')
            event.currentTarget.focus({preventScroll: true});
    };

    const saveBlocked = !!blockedReason || !canSave || limitReached;
    const saveHint = blockedReason
        ? blockedReason.message
        : limitReached
          ? t('toolbar.filterPresets.limitReached', {max: MAX_FILTER_PRESETS_PER_TABLE})
          : canSave
            ? t('toolbar.filterPresets.save')
            : t('toolbar.filterPresets.saveDisabled');

    const itemClass =
        'flex h-8 items-center gap-2 rounded-md px-2 text-left text-xs transition-colors focus:bg-surface-secondary focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:opacity-40 disabled:cursor-not-allowed';

    return (
        <>
            <button
                ref={setTrigger}
                type="button"
                aria-label={label}
                title={label}
                aria-haspopup="menu"
                aria-expanded={!!position}
                aria-controls={position ? id : undefined}
                onClick={() => (position ? close() : open())}
                onKeyDown={(event) => {
                    if (event.key === 'ArrowDown') {
                        event.preventDefault();
                        open();
                    }
                }}
                className={clsx(
                    'flex items-center gap-1.5 px-2 py-1 rounded text-xs border transition-all shrink-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus',
                    position
                        ? 'bg-accent-primary/20 border-accent-primary/50 text-accent'
                        : 'text-muted border-default hover:text-accent hover:border-accent-primary/40',
                )}
            >
                <Bookmark size={12} />
                {presets.length > 0 && (
                    <span className="px-1 min-w-[16px] h-4 flex items-center justify-center rounded-full text-[10px] font-semibold bg-surface-secondary text-secondary leading-none">
                        {presets.length}
                    </span>
                )}
            </button>
            {position &&
                createPortal(
                    <div
                        ref={menu}
                        id={id}
                        role="menu"
                        tabIndex={-1}
                        aria-label={label}
                        style={position}
                        onKeyDown={handleMenuKeyDown}
                        className="fixed z-[200] w-72 max-w-[calc(100vw-16px)] max-h-[calc(100vh-16px)] overflow-y-auto rounded-xl border border-strong bg-elevated p-1 shadow-xl"
                    >
                        {presets.length === 0 && !blockedReason ? (
                            <div role="none" className="px-2 py-2 text-xs text-muted">
                                {t('toolbar.filterPresets.empty')}
                            </div>
                        ) : (
                            presets.map((preset) => (
                                <div key={preset.id} role="none" className="flex items-center">
                                    <button
                                        type="button"
                                        role="menuitem"
                                        tabIndex={-1}
                                        aria-label={t('toolbar.filterPresets.apply', {
                                            name: preset.name,
                                        })}
                                        title={preset.name}
                                        onPointerMove={focusOnHover}
                                        onClick={() => select(() => onApply(preset))}
                                        className={clsx(itemClass, 'min-w-0 flex-1 text-primary')}
                                    >
                                        <Bookmark size={14} className="shrink-0 text-accent" />
                                        <span className="truncate">{preset.name}</span>
                                        <span className="ml-auto shrink-0 text-[10px] text-muted font-mono">
                                            {preset.combinator}
                                        </span>
                                    </button>
                                    {!blockedReason && (
                                        <>
                                            <button
                                                type="button"
                                                role="menuitem"
                                                tabIndex={-1}
                                                aria-label={t('toolbar.filterPresets.renameLabel', {
                                                    name: preset.name,
                                                })}
                                                title={t('toolbar.filterPresets.rename')}
                                                onPointerMove={focusOnHover}
                                                onClick={() => select(() => onRename(preset))}
                                                className={clsx(
                                                    itemClass,
                                                    'text-muted hover:text-primary',
                                                )}
                                            >
                                                <Pencil size={13} />
                                            </button>
                                            <button
                                                type="button"
                                                role="menuitem"
                                                tabIndex={-1}
                                                aria-label={t('toolbar.filterPresets.deleteLabel', {
                                                    name: preset.name,
                                                })}
                                                title={t('toolbar.filterPresets.delete')}
                                                onPointerMove={focusOnHover}
                                                onClick={() => select(() => onDelete(preset))}
                                                className={clsx(itemClass, 'text-accent-error')}
                                            >
                                                <Trash2 size={13} />
                                            </button>
                                        </>
                                    )}
                                </div>
                            ))
                        )}
                        <div role="none" className="mt-1 border-t border-default pt-1">
                            <button
                                type="button"
                                role="menuitem"
                                tabIndex={-1}
                                // aria-disabled keeps it focusable, so keyboard users reach the hint.
                                aria-disabled={saveBlocked || undefined}
                                aria-describedby={saveBlocked ? hintId : undefined}
                                title={saveHint}
                                onPointerMove={focusOnHover}
                                onClick={() => {
                                    if (!saveBlocked) select(onSave);
                                }}
                                className={clsx(
                                    itemClass,
                                    'w-full',
                                    saveBlocked ? 'text-muted cursor-not-allowed' : 'text-primary',
                                )}
                            >
                                <BookmarkPlus size={14} className="shrink-0" />
                                <span className="truncate">{t('toolbar.filterPresets.save')}</span>
                            </button>
                            {saveBlocked && (
                                <div
                                    id={hintId}
                                    role="none"
                                    className={clsx(
                                        'px-2 pb-1 text-[10px]',
                                        blockedReason?.failed ? 'text-accent-error' : 'text-muted',
                                    )}
                                >
                                    {saveHint}
                                </div>
                            )}
                        </div>
                    </div>,
                    document.body,
                )}
        </>
    );
}
