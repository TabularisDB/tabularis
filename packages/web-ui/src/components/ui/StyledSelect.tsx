import {useMemo} from 'react';
import {Select} from '@/components/ui/Select';

export interface StyledSelectProps {
    value: string;
    onChange: (value: string) => void;
    options: string[];
    /** Optional display label for each option value (falls back to the value). */
    getOptionLabel?: (value: string) => string;
    ariaLabel?: string;
    active?: boolean;
    className?: string;
}

/** Compact monospace select for toolbars, on top of the themed `Select`. */
export const StyledSelect = ({
    value,
    onChange,
    options,
    getOptionLabel,
    ariaLabel,
    active = false,
    className = '',
}: StyledSelectProps) => {
    const labels = useMemo(
        () =>
            getOptionLabel
                ? Object.fromEntries(options.map((option) => [option, getOptionLabel(option)]))
                : undefined,
        [options, getOptionLabel],
    );
    return (
        <Select
            variant="toolbar"
            mono
            active={active}
            ariaLabel={ariaLabel}
            value={value}
            options={options}
            labels={labels}
            onChange={onChange}
            searchable={false}
            className={`shrink-0 ${className}`}
        />
    );
};
