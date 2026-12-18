import {useMemo} from 'react';
import {Select} from '@/components/ui/Select';

export interface CompactSelectOption {
    value: string;
    label: string;
    disabled?: boolean;
}

interface CompactSelectProps {
    id?: string;
    value: string;
    onChange: (value: string) => void;
    options: readonly CompactSelectOption[];
    ariaLabel?: string;
    ariaDescribedBy?: string;
    /** Marks the value as invalid (red border). */
    invalid?: boolean;
    disabled?: boolean;
    mono?: boolean;
    className?: string;
}

/**
 * Small select for notebook result toolbars (chart, KPI and parameter
 * settings), on top of the themed `Select` so the menu follows the theme
 * instead of the OS popup.
 */
export function CompactSelect({
    id,
    value,
    onChange,
    options,
    ariaLabel,
    ariaDescribedBy,
    invalid,
    disabled,
    mono,
    className = '',
}: CompactSelectProps) {
    const values = useMemo(() => options.map((option) => option.value), [options]);
    const labels = useMemo(
        () => Object.fromEntries(options.map((option) => [option.value, option.label])),
        [options],
    );
    const disabledOptions = useMemo(
        () => options.filter((option) => option.disabled).map((option) => option.value),
        [options],
    );
    return (
        <Select
            id={id}
            variant="nano"
            ariaLabel={ariaLabel}
            ariaDescribedBy={ariaDescribedBy}
            hasError={invalid}
            disabled={disabled}
            mono={mono}
            value={value}
            options={values}
            labels={labels}
            disabledOptions={disabledOptions}
            onChange={onChange}
            searchable={false}
            className={`inline-flex shrink-0 ${className}`}
        />
    );
}
