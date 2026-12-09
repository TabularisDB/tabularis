import React, {useCallback, useEffect, useRef} from 'react';
import {isInsideSelectMenu} from '@/utils/selectNavigation';
import {Select} from '@/components/ui/Select';
import {Check, ChevronDown, ChevronUp} from 'lucide-react';
import {useTranslation} from 'react-i18next';
import {
    daysInMonth,
    formatDateTime,
    getMonthNames,
    parseDateTime,
    type DateInputMode,
    type ParsedDateTime,
} from '@/utils/dateInput';
import {clamp} from '@/utils/number';

interface SpinnerProps {
    value: number;
    min: number;
    max: number;
    onChange: (v: number) => void;
    width?: string;
}

/** Numeric spinner with up/down arrows */
const Spinner = ({value, min, max, onChange, width = 'w-12'}: SpinnerProps) => {
    const inputRef = useRef<HTMLInputElement>(null);

    const increment = useCallback(() => {
        onChange(value >= max ? min : value + 1);
    }, [value, min, max, onChange]);

    const decrement = useCallback(() => {
        onChange(value <= min ? max : value - 1);
    }, [value, min, max, onChange]);

    const handleWheel = useCallback(
        (e: React.WheelEvent<HTMLInputElement>) => {
            // Wheel events can reach a disabled spinner inside a fieldset.
            if (e.currentTarget.matches(':disabled')) return;
            e.preventDefault();
            if (e.deltaY < 0) increment();
            else decrement();
        },
        [increment, decrement],
    );

    const handleKeyDown = useCallback(
        (e: React.KeyboardEvent) => {
            if (e.key === 'ArrowUp') {
                e.preventDefault();
                increment();
            } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                decrement();
            }
        },
        [increment, decrement],
    );

    const handleChange = useCallback(
        (e: React.ChangeEvent<HTMLInputElement>) => {
            const num = parseInt(e.target.value, 10);
            if (!isNaN(num)) onChange(clamp(num, min, max));
        },
        [min, max, onChange],
    );

    return (
        <div className={`flex items-center border border-strong rounded bg-base ${width}`}>
            <input
                autoCorrect="off"
                autoCapitalize="off"
                autoComplete="off"
                spellCheck={false}
                ref={inputRef}
                type="number"
                min={min}
                max={max}
                value={String(value).padStart(2, '0')}
                onChange={handleChange}
                onKeyDown={handleKeyDown}
                onWheel={handleWheel}
                className="flex-1 min-w-0 bg-transparent text-primary text-center text-sm font-mono outline-none px-1 py-0.5 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
            />
            <div className="flex flex-col border-l border-strong">
                <button
                    type="button"
                    tabIndex={-1}
                    onClick={increment}
                    className="px-0.5 py-0 text-muted hover:text-primary hover:bg-surface-secondary transition-colors leading-none"
                    style={{lineHeight: 1}}
                >
                    <ChevronUp size={10} />
                </button>
                <button
                    type="button"
                    tabIndex={-1}
                    onClick={decrement}
                    className="px-0.5 py-0 text-muted hover:text-primary hover:bg-surface-secondary transition-colors leading-none border-t border-strong"
                    style={{lineHeight: 1}}
                >
                    <ChevronDown size={10} />
                </button>
            </div>
        </div>
    );
};

interface SelectDropdownProps {
    ariaLabel: string;
    value: number; // 1-based for day/month, actual for year
    options: {label: string; value: number}[];
    onChange: (v: number) => void;
    width?: string;
}

/** Day and month picker: the themed select, sized to the date editor. */
const SelectDropdown = ({
    ariaLabel,
    value,
    options,
    onChange,
    width = 'w-28',
}: SelectDropdownProps) => {
    const labels = Object.fromEntries(options.map((opt) => [String(opt.value), opt.label]));
    return (
        <Select
            ariaLabel={ariaLabel}
            variant="compact"
            mono
            className={width}
            value={String(value)}
            options={options.map((opt) => String(opt.value))}
            labels={labels}
            onChange={(next) => onChange(parseInt(next, 10))}
            // Enter accepts the date (the editor handles it); Space or the arrow
            // keys open the list.
            onTriggerKeyDown={(event) => {
                if (event.key === 'Enter') event.preventDefault();
            }}
        />
    );
};

export interface DateInputProps {
    value: string;
    mode: DateInputMode;
    onChange: (value: string) => void;
    onBlur?: () => void;
    onKeyDown?: (e: React.KeyboardEvent) => void;
    inputRef?: React.RefObject<HTMLInputElement | null>;
    /**
     * Commits a value in the same event (see DataGrid's commitEditWithValue).
     * Used to accept the prefilled date of an empty value without the parent
     * reading a stale one. Without it, accepting falls back to `onChange`.
     */
    onCommitValue?: (value: string) => void;
    className?: string;
}

/**
 * Date/datetime editor with day/month dropdowns and numeric spinners for year, hours, minutes, seconds.
 * Matches the visual design: day and month dropdowns on top row, time spinners on bottom row.
 */
export const DateInput = ({
    value,
    mode,
    onChange,
    onBlur,
    onKeyDown,
    inputRef,
    onCommitValue,
    className = '',
}: DateInputProps) => {
    const {t} = useTranslation();
    const dt = parseDateTime(value);
    const containerRef = useRef<HTMLDivElement>(null);
    // An empty value shows today's date as a starting point, but that date is
    // only a suggestion until the user accepts it or changes a field (#826).
    const isEmpty = value.trim() === '';

    const acceptShown = useCallback(() => {
        const shown = formatDateTime(parseDateTime(value), mode);
        if (onCommitValue) onCommitValue(shown);
        else onChange(shown);
    }, [value, mode, onCommitValue, onChange]);

    const handleKeyDown = useCallback(
        (e: React.KeyboardEvent) => {
            // Enter on an empty value commits the date on screen. The parent's own
            // Enter handling still runs afterwards for the focus restore; the
            // commit above already closed the edit, so it does not commit again.
            if (e.key === 'Enter' && isEmpty && onCommitValue) acceptShown();
            onKeyDown?.(e);
        },
        [isEmpty, onCommitValue, acceptShown, onKeyDown],
    );

    // Propagate changes upward
    const update = useCallback(
        (partial: Partial<ParsedDateTime>) => {
            const current = parseDateTime(value);
            const next = {...current, ...partial};
            // Clamp day to valid range after month/year change
            const maxDay = daysInMonth(next.month, next.year);
            if (next.day > maxDay) next.day = maxDay;
            onChange(formatDateTime(next, mode));
        },
        [value, mode, onChange],
    );

    // Expose a focusable element via inputRef (first focusable child)
    useEffect(() => {
        if (inputRef && containerRef.current) {
            const firstInput = containerRef.current.querySelector<HTMLElement>(
                'input, button[aria-haspopup="listbox"]',
            );
            if (firstInput && inputRef) {
                // We can't assign to inputRef.current directly (read-only), but we can
                // trigger focus so the parent's autoFocus logic works.
                firstInput.focus();
            }
        }
    }, [inputRef]);

    const monthNames = getMonthNames();

    const dayOptions = Array.from({length: daysInMonth(dt.month, dt.year)}, (_, i) => ({
        label: String(i + 1).padStart(2, '0'),
        value: i + 1,
    }));

    const monthOptions = monthNames.map((name, i) => ({
        label: name,
        value: i + 1,
    }));

    const showDate = mode === 'date' || mode === 'datetime';
    const showTime = mode === 'time' || mode === 'datetime';

    return (
        // Layout wrapper: onKeyDown/onBlur only observe events bubbling from the
        // inner selects and inputs, which carry the semantics.
        <div
            ref={containerRef}
            role="presentation"
            className={`inline-flex flex-col gap-1.5 p-2 bg-base border border-strong rounded-lg shadow-lg ${className}`}
            onBlur={(e) => {
                // Only fire onBlur when focus leaves the entire component; the open
                // day/month menu lives in a portal but still belongs to it.
                if (
                    !containerRef.current?.contains(e.relatedTarget as Node) &&
                    !isInsideSelectMenu(e.relatedTarget)
                ) {
                    onBlur?.();
                }
            }}
            onKeyDown={handleKeyDown}
        >
            {showDate && (
                <div className="flex items-center gap-1.5">
                    {/* Day dropdown */}
                    <SelectDropdown
                        ariaLabel={t('dateInput.day')}
                        value={dt.day}
                        options={dayOptions}
                        onChange={(v) => update({day: v})}
                        width="w-16"
                    />

                    {/* Month dropdown */}
                    <SelectDropdown
                        ariaLabel={t('dateInput.month')}
                        value={dt.month}
                        options={monthOptions}
                        onChange={(v) => update({month: v})}
                        width="w-28"
                    />

                    {/* Year spinner */}
                    <Spinner
                        value={dt.year}
                        min={1}
                        max={9999}
                        onChange={(v) => update({year: v})}
                        width="w-16"
                    />
                </div>
            )}

            {showTime && (
                <div className="flex items-center gap-1">
                    {/* Hours */}
                    <Spinner
                        value={dt.hours}
                        min={0}
                        max={23}
                        onChange={(v) => update({hours: v})}
                    />
                    <span className="text-muted text-sm font-mono">:</span>
                    {/* Minutes */}
                    <Spinner
                        value={dt.minutes}
                        min={0}
                        max={59}
                        onChange={(v) => update({minutes: v})}
                    />
                    <span className="text-muted text-sm font-mono">:</span>
                    {/* Seconds */}
                    <Spinner
                        value={dt.seconds}
                        min={0}
                        max={59}
                        onChange={(v) => update({seconds: v})}
                    />
                </div>
            )}

            {isEmpty && (
                <button
                    type="button"
                    onClick={acceptShown}
                    className="flex items-center justify-center gap-1 px-2 py-0.5 text-xs text-primary bg-surface-secondary border border-strong rounded hover:bg-surface-tertiary transition-colors"
                >
                    <Check size={12} aria-hidden="true" />
                    {t('dateInput.useShownValue')}
                </button>
            )}
        </div>
    );
};
