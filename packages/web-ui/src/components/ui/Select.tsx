import {
    useState,
    useRef,
    useEffect,
    useCallback,
    useId,
    useLayoutEffect,
    useMemo,
    type KeyboardEvent as ReactKeyboardEvent,
    type ReactNode,
} from 'react';
import {createPortal} from 'react-dom';
import {Check, Search, ChevronDown, X} from 'lucide-react';
import clsx from 'clsx';
import {useTranslation} from 'react-i18next';
import {useEscapeKey} from '@/hooks/useEscapeKey';
import {isTextCompositionKeyEvent} from '@/utils/keyboardEvents';
import {
    DROPDOWN_MAX_HEIGHT,
    clampMenuLeft,
    computeDropdownPosition,
    dropdownPositionStyle,
} from '@/utils/dropdownPosition';
import {
    findTypeaheadIndex,
    firstEnabledIndex,
    lastEnabledIndex,
    nextEnabledIndex,
    SELECT_MENU_ATTRIBUTE,
} from '@/utils/selectNavigation';

/**
 * Look of the trigger. Each variant reproduces the box of a native `<select>`
 * that used to live at that spot, so swapping it for the themed dropdown keeps
 * the surrounding layout.
 *
 * - `field`: form control (default), `form`: the same with larger corners
 * - `surface`: roomy control on a secondary surface (query builder)
 * - `compact`: toolbar control, `toolbar`: monospace-friendly toolbar control
 * - `micro` / `nano`: dense sidebar and result-toolbar controls
 * - `inline`: borderless text that sits in a line of toolbar buttons
 */
export type SelectVariant =
    'field' | 'form' | 'surface' | 'compact' | 'toolbar' | 'micro' | 'nano' | 'inline';

interface VariantStyle {
    box: string;
    /** Text color of the value; an `active` select swaps it for the accent. */
    text: string;
    border: string;
    hover: string;
    chevron: number;
    /** Dense variants use smaller option rows and a minimum menu width. */
    dense: boolean;
}

const HOVER_ACCENT = 'hover:border-accent-primary';

const VARIANTS: Record<SelectVariant, VariantStyle> = {
    field: {
        box: 'bg-base rounded px-3 py-2 text-sm',
        text: 'text-primary',
        border: 'border-strong',
        hover: HOVER_ACCENT,
        chevron: 16,
        dense: false,
    },
    form: {
        box: 'bg-base rounded-lg px-3 py-2 text-sm',
        text: 'text-primary',
        border: 'border-strong',
        hover: HOVER_ACCENT,
        chevron: 16,
        dense: false,
    },
    surface: {
        box: 'bg-surface-secondary rounded-md px-3 py-2.5 text-sm',
        text: 'text-primary',
        border: 'border-strong',
        hover: HOVER_ACCENT,
        chevron: 16,
        dense: false,
    },
    compact: {
        box: 'bg-surface-secondary rounded px-2 py-1 text-sm',
        text: 'text-primary',
        border: 'border-strong',
        hover: HOVER_ACCENT,
        chevron: 14,
        dense: false,
    },
    toolbar: {
        box: 'bg-base rounded px-2 py-1 text-xs',
        text: 'text-secondary',
        border: 'border-default',
        hover: 'hover:border-strong',
        chevron: 10,
        dense: true,
    },
    micro: {
        box: 'bg-surface-secondary rounded px-1.5 py-1 text-[11px]',
        text: 'text-primary',
        border: 'border-default',
        hover: 'hover:border-strong',
        chevron: 10,
        dense: true,
    },
    nano: {
        box: 'bg-surface-secondary rounded px-1.5 py-0.5 text-[10px]',
        text: 'text-secondary',
        border: 'border-strong',
        hover: 'hover:border-accent-primary',
        chevron: 10,
        dense: true,
    },
    inline: {
        box: 'bg-transparent rounded px-0 py-0 text-[11px] font-medium',
        text: 'text-secondary hover:text-primary',
        border: 'border-transparent',
        hover: '',
        chevron: 10,
        dense: true,
    },
};

/** Minimum width of the menu of a dense variant, so a narrow trigger still
 * shows readable options. */
const DENSE_MENU_MIN_WIDTH = 128;

/** Without an explicit `searchable`, lists longer than this get a search box. */
const AUTO_SEARCH_THRESHOLD = 8;

const TYPEAHEAD_RESET_MS = 600;

const FOCUS_RING =
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

interface SelectActionMenu {
    icon: ReactNode;
    loadOptions: () => string[];
    emptyLabel: string;
    clearLabel: string;
    onClear: () => void;
}

/** Optional controls surrounding a searchable list, inside the same focus/escape layer. */
interface SelectPanel {
    width: number;
    render: (menu: {content: ReactNode; resetSearch: () => void}) => ReactNode;
    renderOption: (value: string, index: number) => ReactNode;
    keepOpen: (value: string) => boolean;
    onClose: () => void;
}

interface SelectCommonProps {
    panel?: SelectPanel;
    id?: string;
    /** A native modal dialog makes portals outside the dialog inert. */
    portalTarget?: HTMLElement | null;
    /** A compact trigger can show the selected item's icon. Keep its full name in ariaLabel. */
    triggerIcon?: ReactNode;
    optionIcon?: (value: string) => ReactNode;
    ariaLabel?: string;
    value: string | null;
    onChange: (value: string) => void;
    placeholder?: string;
    searchPlaceholder?: string;
    noResultsLabel?: string;
    disabled?: boolean;
    className?: string;
    hasError?: boolean;
    /** Display text per option value (numbers and ids go in as strings). */
    labels?: Record<string, string>;
    /** Per-option nesting depth; indents matching options to show a tree. */
    indents?: Record<string, number>;
    /** Id of extra text that describes the control, such as a field hint. */
    ariaDescribedBy?: string;
    variant?: SelectVariant;
    /** Monospace trigger and options. */
    mono?: boolean;
    /** Accent look for a control that currently filters or overrides. */
    active?: boolean;
    /** Options that stay visible but cannot be picked. */
    disabledOptions?: readonly string[];
    /** Extra classes for the trigger (width, truncation, casing). */
    triggerClassName?: string;
    /** Runs before the built-in trigger keys; `preventDefault()` skips them. */
    onTriggerKeyDown?: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
}

type SelectProps = SelectCommonProps &
    (
        | {options: string[]; searchable?: boolean; actionMenu?: never}
        | {options?: never; searchable?: never; actionMenu: SelectActionMenu}
    );

export const Select = ({
    id,
    portalTarget,
    panel,
    triggerIcon,
    optionIcon,
    ariaLabel,
    value,
    options,
    actionMenu,
    onChange,
    placeholder = 'Select option',
    searchPlaceholder,
    noResultsLabel,
    disabled = false,
    className,
    hasError = false,
    searchable,
    labels,
    indents,
    ariaDescribedBy,
    variant = 'field',
    mono = false,
    active = false,
    disabledOptions,
    triggerClassName,
    onTriggerKeyDown,
}: SelectProps) => {
    const {t} = useTranslation();
    const searchLabel = searchPlaceholder ?? t('common.search');
    const emptyLabel = noResultsLabel ?? t('common.noResults');
    const style = VARIANTS[variant];
    const baseId = useId();
    const listboxId = `${baseId}-listbox`;
    const optionId = (index: number) => `${baseId}-option-${index}`;

    const [isOpen, setIsOpen] = useState(false);
    const [loadedOptions, setLoadedOptions] = useState<string[]>([]);
    const menuOptions = options ?? loadedOptions;
    // Action menus always have a search field to receive focus after clearing.
    const showSearch = actionMenu
        ? true
        : (searchable ?? menuOptions.length > AUTO_SEARCH_THRESHOLD);
    const [searchQuery, setSearchQuery] = useState('');
    const [activeIndex, setActiveIndex] = useState(-1);
    // Keyboard navigation shows a focus ring on the active option; the pointer
    // only highlights it.
    const [keyboardNav, setKeyboardNav] = useState(false);
    // Name for the opened listbox when the caller gave no `ariaLabel`: the text
    // of the `<label>` that names the trigger.
    const [triggerLabel, setTriggerLabel] = useState<string | undefined>(undefined);
    // Real width of the open menu (it is as wide as its longest label), so the
    // right edge can be kept inside the viewport.
    const [renderedWidth, setRenderedWidth] = useState(0);
    const [dropdownPosition, setDropdownPosition] = useState({
        top: 0,
        left: 0,
        width: 0,
        maxHeight: DROPDOWN_MAX_HEIGHT,
        openUp: false,
    });
    const containerRef = useRef<HTMLDivElement>(null);
    const buttonRef = useRef<HTMLButtonElement>(null);
    const searchInputRef = useRef<HTMLInputElement>(null);
    const listboxRef = useRef<HTMLDivElement>(null);
    const dropdownRef = useRef<HTMLDivElement>(null);
    const clearButtonRef = useRef<HTMLButtonElement>(null);
    const typeaheadRef = useRef({buffer: '', timer: 0});

    // Own properties only: a value named `__proto__` or `constructor` must not
    // resolve to something inherited from Object.prototype.
    const getLabel = useCallback(
        (val: string) => (labels && Object.hasOwn(labels, val) ? labels[val] : val),
        [labels],
    );

    const filteredOptions = useMemo(
        () =>
            showSearch && searchQuery !== ''
                ? menuOptions.filter((option) =>
                      getLabel(option).toLowerCase().includes(searchQuery.toLowerCase()),
                  )
                : menuOptions,
        [menuOptions, showSearch, searchQuery, getLabel],
    );
    const optionDisabled = useMemo(
        () => filteredOptions.map((option) => disabledOptions?.includes(option) ?? false),
        [filteredOptions, disabledOptions],
    );

    const panelHeight = panel ? 360 : undefined;
    const updatePosition = useCallback(() => {
        if (buttonRef.current) {
            const rect = buttonRef.current.getBoundingClientRect();
            setDropdownPosition(computeDropdownPosition(rect, window.innerHeight, panelHeight));
        }
    }, [panelHeight]);

    const close = useCallback(
        (restoreFocus: boolean) => {
            const typeahead = typeaheadRef.current;
            window.clearTimeout(typeahead.timer);
            typeahead.buffer = '';
            setIsOpen(false);
            setSearchQuery('');
            panel?.onClose();
            if (restoreFocus) buttonRef.current?.focus();
        },
        [panel],
    );

    const openMenu = useCallback(
        (fromKeyboard: boolean) => {
            if (disabled) return;
            setKeyboardNav(fromKeyboard);
            const nextOptions = actionMenu?.loadOptions() ?? menuOptions;
            if (actionMenu) setLoadedOptions(nextOptions);
            const flags = nextOptions.map((option) => disabledOptions?.includes(option) ?? false);
            const selectedIndex = value === null ? -1 : nextOptions.indexOf(value);
            if (selectedIndex >= 0 && !flags[selectedIndex]) {
                setActiveIndex(selectedIndex);
            } else {
                setActiveIndex(firstEnabledIndex(flags));
            }
            setSearchQuery('');
            const labelText = Array.from(buttonRef.current?.labels ?? [])
                .map((label) => label.textContent?.trim() ?? '')
                .filter(Boolean)
                .join(' ');
            setTriggerLabel(labelText || undefined);
            updatePosition();
            setIsOpen(true);
        },
        [disabled, actionMenu, menuOptions, disabledOptions, value, updatePosition],
    );

    useEffect(() => {
        if (!isOpen) return;
        const handleClickOutside = (event: MouseEvent) => {
            const target = event.target as Node;
            if (
                containerRef.current &&
                !containerRef.current.contains(target) &&
                dropdownRef.current &&
                !dropdownRef.current.contains(target)
            ) {
                close(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, [isOpen, close]);

    // Escape closes only this menu: it sits on top of the Escape stack, so a
    // surrounding modal (`useEscapeKey`) leaves its own handler idle.
    const handleEscape = useCallback(() => close(true), [close]);
    useEscapeKey(isOpen, handleEscape);

    useEffect(() => {
        if (!isOpen) return;
        const handleScroll = () => updatePosition();
        window.addEventListener('scroll', handleScroll, true);
        window.addEventListener('resize', handleScroll);
        return () => {
            window.removeEventListener('scroll', handleScroll, true);
            window.removeEventListener('resize', handleScroll);
        };
    }, [isOpen, updatePosition]);

    // The menu takes focus while it is open (the search box when there is one)
    // and gives it back to the trigger on close.
    useEffect(() => {
        if (!isOpen) return;
        const target = showSearch ? searchInputRef.current : listboxRef.current;
        target?.focus({preventScroll: true});
    }, [isOpen, showSearch]);

    useLayoutEffect(() => {
        if (!isOpen || !dropdownRef.current) return;
        const width = dropdownRef.current.getBoundingClientRect().width;
        setRenderedWidth((current) => (current === width ? current : width));
        // Width follows the visible options and the variant's text size.
    }, [isOpen, filteredOptions, getLabel, mono, style, searchQuery]);

    useEffect(() => {
        if (!isOpen || activeIndex < 0) return;
        document.getElementById(optionId(activeIndex))?.scrollIntoView?.({block: 'nearest'});
        // optionId is derived from baseId, which never changes.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen, activeIndex]);

    useEffect(() => {
        const typeahead = typeaheadRef.current;
        return () => window.clearTimeout(typeahead.timer);
    }, []);

    // The option under the cursor, only when it exists and can be picked: a
    // search without matches leaves the index behind with nothing to select.
    const pickableActiveOption = (): string | undefined =>
        activeIndex >= 0 && activeIndex < filteredOptions.length && !optionDisabled[activeIndex]
            ? filteredOptions[activeIndex]
            : undefined;

    const handleSelect = (option: string) => {
        if (option !== value) onChange(option);
        if (option !== value && panel?.keepOpen(option)) {
            // The new option can remove the panel control that had focus.
            (searchInputRef.current ?? listboxRef.current)?.focus({preventScroll: true});
            return;
        }
        // Action-menu callers move focus to the control that receives the choice.
        close(!actionMenu);
    };

    const handleToggle = () => {
        if (disabled) return;
        if (isOpen) close(true);
        else openMenu(false);
    };

    const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
        onTriggerKeyDown?.(event);
        if (event.defaultPrevented || disabled || isOpen) return;
        if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
            // The key opened the menu; it is not also an Enter for the form,
            // grid or editor around the select.
            event.preventDefault();
            event.stopPropagation();
            openMenu(true);
        }
    };

    const runTypeahead = (char: string) => {
        const typeahead = typeaheadRef.current;
        window.clearTimeout(typeahead.timer);
        typeahead.buffer += char;
        typeahead.timer = window.setTimeout(() => {
            typeahead.buffer = '';
        }, TYPEAHEAD_RESET_MS);
        const match = findTypeaheadIndex(
            filteredOptions.map(getLabel),
            optionDisabled,
            typeahead.buffer,
            activeIndex,
        );
        if (match >= 0) {
            setKeyboardNav(true);
            setActiveIndex(match);
        }
    };

    const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (isTextCompositionKeyEvent(event.nativeEvent)) return;
        const inSearch = event.target === searchInputRef.current;
        if (panel) {
            if (
                (event.ctrlKey || event.metaKey) &&
                !event.altKey &&
                !event.shiftKey &&
                /^[1-9]$/.test(event.key)
            ) {
                const index = Number(event.key) - 1;
                if (filteredOptions[index] !== undefined && !optionDisabled[index]) {
                    event.preventDefault();
                    event.stopPropagation();
                    handleSelect(filteredOptions[index]);
                }
                return;
            }
            // Let Tab and the side controls use their native keyboard behaviour.
            if (event.key === 'Tab' || (!inSearch && event.key !== 'Escape')) return;
        }
        const onClear = event.target === clearButtonRef.current;
        const useListboxKeys =
            !showSearch || Boolean(actionMenu && event.target === listboxRef.current);
        if (onClear && event.key !== 'Tab' && event.key !== 'Escape') return;
        // Keys the menu acts on stay in the menu: Enter picks an option, it does
        // not also submit or commit whatever contains the select.
        const handled =
            ['Escape', 'ArrowDown', 'ArrowUp', 'Enter'].includes(event.key) ||
            (useListboxKeys &&
                (['Home', 'End', ' '].includes(event.key) ||
                    (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey)));
        if (handled) event.stopPropagation();
        switch (event.key) {
            case 'Escape':
                event.preventDefault();
                close(true);
                return;
            case 'ArrowDown':
                event.preventDefault();
                setKeyboardNav(true);
                setActiveIndex((current) =>
                    current < 0
                        ? firstEnabledIndex(optionDisabled)
                        : nextEnabledIndex(optionDisabled, current, 1),
                );
                return;
            case 'ArrowUp':
                event.preventDefault();
                setKeyboardNav(true);
                setActiveIndex((current) =>
                    current < 0
                        ? lastEnabledIndex(optionDisabled)
                        : nextEnabledIndex(optionDisabled, current, -1),
                );
                return;
            case 'Home':
                if (!useListboxKeys) return;
                event.preventDefault();
                setKeyboardNav(true);
                setActiveIndex(firstEnabledIndex(optionDisabled));
                return;
            case 'End':
                if (!useListboxKeys) return;
                event.preventDefault();
                setKeyboardNav(true);
                setActiveIndex(lastEnabledIndex(optionDisabled));
                return;
            case 'Enter':
                event.preventDefault();
                {
                    const option = pickableActiveOption();
                    if (option !== undefined) handleSelect(option);
                }
                return;
            case 'Tab':
                // Let Tab reach the history list and footer before leaving the portal.
                if (
                    !actionMenu ||
                    (event.shiftKey && inSearch) ||
                    (!event.shiftKey && (onClear || menuOptions.length === 0))
                ) {
                    close(true);
                }
                return;
            default:
                break;
        }
        if (!useListboxKeys) return;
        if (event.key === ' ') {
            event.preventDefault();
            if (typeaheadRef.current.buffer !== '') {
                runTypeahead(' ');
            } else {
                const option = pickableActiveOption();
                if (option !== undefined) handleSelect(option);
            }
            return;
        }
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
            event.preventDefault();
            runTypeahead(event.key);
        }
    };

    const hasValue = value !== null && (value !== '' || menuOptions.includes(''));
    const menuMinWidth = style.dense ? DENSE_MENU_MIN_WIDTH : 0;
    const menuWidth = Math.max(
        dropdownPosition.width,
        actionMenu ? Math.min(256, window.innerWidth - 16) : menuMinWidth,
    );
    const menuStyle = {
        ...dropdownPositionStyle(dropdownPosition),
        // At least as wide as the trigger, wider for long labels (there is no
        // tooltip to read a truncated one).
        width: panel?.width ?? 'max-content',
        height: panelHeight,
        minWidth: menuWidth,
        maxWidth: panel ? 'calc(100vw - 16px)' : 'min(28rem, calc(100vw - 16px))',
        left: clampMenuLeft(
            dropdownPosition.left,
            Math.max(menuWidth, panel?.width ?? renderedWidth),
        ),
    };

    const content = isOpen && !disabled && (
        <>
            {showSearch && (
                <div className="p-2 border-b border-default bg-elevated">
                    <div className="flex items-center gap-2 bg-base border border-strong rounded px-2 py-1.5 focus-within:border-focus transition-colors">
                        <Search size={14} className="text-muted shrink-0" aria-hidden="true" />
                        <input
                            autoCorrect="off"
                            autoCapitalize="off"
                            autoComplete="off"
                            spellCheck={false}
                            ref={searchInputRef}
                            type="text"
                            role="combobox"
                            aria-label={searchLabel}
                            aria-expanded
                            aria-controls={listboxId}
                            aria-autocomplete="list"
                            aria-activedescendant={
                                activeIndex >= 0 && activeIndex < filteredOptions.length
                                    ? optionId(activeIndex)
                                    : undefined
                            }
                            placeholder={searchLabel}
                            value={searchQuery}
                            onChange={(e) => {
                                setSearchQuery(e.target.value);
                                setActiveIndex(0);
                            }}
                            className="w-full bg-transparent border-none text-sm text-primary focus:outline-none placeholder:text-muted"
                        />
                        {searchQuery && !actionMenu && (
                            <button
                                type="button"
                                onClick={() => {
                                    setSearchQuery('');
                                    searchInputRef.current?.focus();
                                }}
                                aria-label={t('common.clear')}
                                className="text-muted hover:text-primary"
                            >
                                <X size={14} />
                            </button>
                        )}
                    </div>
                </div>
            )}

            <div
                ref={listboxRef}
                id={listboxId}
                role="listbox"
                tabIndex={actionMenu && filteredOptions.length > 0 ? 0 : -1}
                aria-label={ariaLabel ?? triggerLabel}
                aria-activedescendant={
                    (!showSearch || actionMenu) &&
                    activeIndex >= 0 &&
                    activeIndex < filteredOptions.length
                        ? optionId(activeIndex)
                        : undefined
                }
                className={clsx(
                    'overflow-y-auto flex-1 p-1 scrollbar-thin scrollbar-thumb-surface-tertiary scrollbar-track-transparent',
                    actionMenu ? ['m-1', FOCUS_RING] : 'focus:outline-none',
                )}
            >
                {filteredOptions.length === 0
                    ? !actionMenu && (
                          <div className="p-3 text-sm text-muted text-center italic">
                              {emptyLabel}
                          </div>
                      )
                    : filteredOptions.map((option, index) => {
                          const depth =
                              indents && Object.hasOwn(indents, option) ? indents[option] : 0;
                          const isSelected = value === option;
                          const isActive = index === activeIndex;
                          const isDisabled = optionDisabled[index];
                          return (
                              <button
                                  key={option}
                                  id={optionId(index)}
                                  type="button"
                                  role="option"
                                  tabIndex={-1}
                                  aria-label={panel ? getLabel(option) : undefined}
                                  aria-selected={isSelected}
                                  aria-disabled={isDisabled || undefined}
                                  onClick={() => {
                                      if (!isDisabled) handleSelect(option);
                                  }}
                                  onMouseMove={() => {
                                      if (isDisabled) return;
                                      if (keyboardNav) setKeyboardNav(false);
                                      if (!isActive) setActiveIndex(index);
                                  }}
                                  className={clsx(
                                      'w-full text-left rounded transition-colors flex items-center gap-1',
                                      style.dense ? 'py-1.5 pr-2 text-xs' : 'py-2 pr-3 text-sm',
                                      depth === 0 ? (style.dense ? 'px-2' : 'px-3') : 'pl-0',
                                      mono && 'font-mono',
                                      isSelected && 'font-medium',
                                      isDisabled
                                          ? 'text-muted cursor-not-allowed'
                                          : isActive
                                            ? [
                                                  // The accent bar marks the row without relying on how
                                                  // far the surface sits from the menu in a theme; the
                                                  // outline sits on the menu padding, over bg-elevated.
                                                  'relative bg-surface-tertiary text-primary before:absolute before:inset-y-1 before:left-0 before:w-0.5 before:rounded before:bg-accent',
                                                  keyboardNav && 'outline outline-2 outline-focus',
                                              ]
                                            : isSelected
                                              ? 'bg-surface-secondary text-accent'
                                              : 'text-primary',
                                  )}
                              >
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
                                  {optionIcon?.(option)}
                                  <span
                                      className={clsx(
                                          'min-w-0 flex-1',
                                          actionMenu
                                              ? 'whitespace-pre-wrap wrap-anywhere'
                                              : 'break-words line-clamp-2',
                                      )}
                                  >
                                      {panel ? panel.renderOption(option, index) : getLabel(option)}
                                  </span>
                                  {isSelected && (
                                      <Check
                                          size={style.dense ? 12 : 14}
                                          aria-hidden="true"
                                          className="shrink-0 text-accent"
                                      />
                                  )}
                              </button>
                          );
                      })}
            </div>
            {actionMenu && filteredOptions.length === 0 && (
                <div role="status" className="px-3 pb-3 pt-2 text-sm text-muted text-center italic">
                    {menuOptions.length === 0 ? actionMenu.emptyLabel : emptyLabel}
                </div>
            )}
            {actionMenu && (
                <div className="flex justify-end border-t border-default p-2">
                    <button
                        ref={clearButtonRef}
                        type="button"
                        className={clsx(
                            'rounded px-2 py-1 text-xs text-secondary hover:bg-surface-tertiary hover:text-primary disabled:text-disabled disabled:hover:bg-transparent',
                            FOCUS_RING,
                        )}
                        disabled={menuOptions.length === 0}
                        onClick={() => {
                            actionMenu.onClear();
                            setLoadedOptions(actionMenu.loadOptions());
                            setActiveIndex(-1);
                            searchInputRef.current?.focus();
                        }}
                    >
                        {actionMenu.clearLabel}
                    </button>
                </div>
            )}
        </>
    );

    const dropdown = isOpen && !disabled && (
        <div
            ref={dropdownRef}
            role="presentation"
            {...{[SELECT_MENU_ATTRIBUTE]: ''}}
            onKeyDown={handleMenuKeyDown}
            onBlur={
                panel
                    ? (event) => {
                          if (
                              event.relatedTarget instanceof Node &&
                              !event.currentTarget.contains(event.relatedTarget)
                          )
                              close(false);
                      }
                    : undefined
            }
            onMouseDown={(event) => {
                // Clicking inside the menu must not pull focus out of it (and so
                // out of an editor that closes on blur); the search box is the
                // one place that needs a real mousedown.
                if (
                    !(event.target instanceof Element && event.target.closest('input')) &&
                    !clearButtonRef.current?.contains(event.target as Node)
                ) {
                    event.preventDefault();
                }
            }}
            className="fixed z-[300] bg-elevated border border-strong rounded-lg shadow-xl flex flex-col overflow-hidden animate-in fade-in zoom-in-95 duration-100"
            style={menuStyle}
        >
            {panel
                ? panel.render({
                      content,
                      resetSearch: () => {
                          setSearchQuery('');
                          setActiveIndex(0);
                          searchInputRef.current?.focus();
                      },
                  })
                : content}
        </div>
    );

    const isInline = variant === 'inline';

    return (
        <div className={clsx('relative', className)} ref={containerRef}>
            <button
                id={id}
                aria-label={ariaLabel}
                title={actionMenu || triggerIcon ? ariaLabel : undefined}
                aria-describedby={ariaDescribedBy}
                // Spread so the invalid state reaches assistive tech: the native
                // select this replaced exposed it, and jsx-a11y does not list
                // aria-invalid for a button role.
                {...(hasError && !disabled ? {'aria-invalid': true} : {})}
                data-active={active || undefined}
                aria-haspopup="listbox"
                aria-expanded={isOpen && !disabled}
                aria-controls={isOpen && !disabled ? listboxId : undefined}
                ref={buttonRef}
                type="button"
                onClick={handleToggle}
                onKeyDown={handleTriggerKeyDown}
                disabled={disabled}
                className={clsx(
                    'w-full border flex items-center justify-between transition-colors',
                    FOCUS_RING,
                    actionMenu ? 'rounded p-1' : style.box,
                    !active && style.text,
                    mono && 'font-mono',
                    disabled
                        ? 'opacity-50 cursor-not-allowed border-default'
                        : hasError
                          ? 'border-accent-error hover:border-accent-error'
                          : active
                            ? 'border-accent-primary/50 text-accent font-medium hover:border-accent-primary/70 cursor-pointer'
                            : [style.border, style.hover, 'cursor-pointer'],
                    isOpen && !disabled && !hasError && !isInline
                        ? 'border-accent-primary ring-1 ring-accent-primary'
                        : '',
                    triggerClassName,
                )}
            >
                {actionMenu ? (
                    actionMenu.icon
                ) : (
                    <>
                        {triggerIcon ?? (
                            <span
                                className={clsx(
                                    'truncate',
                                    !hasValue && 'text-muted',
                                    hasError && 'text-accent-error',
                                )}
                            >
                                {hasValue ? getLabel(value) : placeholder}
                            </span>
                        )}
                        <ChevronDown
                            size={triggerIcon ? 14 : style.chevron}
                            aria-hidden="true"
                            className={clsx(
                                'shrink-0',
                                isInline ? 'ml-0.5' : style.dense ? 'ml-1' : 'ml-2',
                                hasError
                                    ? 'text-accent-error'
                                    : style.dense
                                      ? 'text-muted'
                                      : 'text-secondary',
                            )}
                        />
                    </>
                )}
            </button>

            {dropdown && createPortal(dropdown, portalTarget ?? document.body)}
        </div>
    );
};
