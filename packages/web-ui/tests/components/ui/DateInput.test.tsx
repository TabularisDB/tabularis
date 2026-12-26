import {useState} from 'react';
import {describe, it, expect, vi, beforeEach, afterEach} from 'vitest';
import {render, screen, fireEvent} from '@testing-library/react';
import {DateInput} from '@/components/ui/DateInput';
import type {DateInputMode} from '@/utils/dateInput';

/** Renders the editor under a parent that stores each change, as the grid does. */
function renderControlled(initial: string, mode: DateInputMode) {
    const onChange = vi.fn();
    const Parent = () => {
        const [value, setValue] = useState(initial);
        return (
            <DateInput
                value={value}
                mode={mode}
                onChange={(next) => {
                    onChange(next);
                    setValue(next);
                }}
            />
        );
    };
    render(<Parent />);
    return onChange;
}

/** Types into a spinner: year, hours, minutes, seconds (time mode has no year). */
function typeInto(index: number, value: string) {
    fireEvent.change(screen.getAllByRole('spinbutton')[index], {target: {value}});
}

function pick(name: string, option: string) {
    fireEvent.click(screen.getByRole('button', {name}));
    fireEvent.click(screen.getByRole('option', {name: option}));
}

describe('DateInput', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date(2026, 8, 27, 15, 30, 0));
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('commits the prefilled date of an empty value via onCommitValue', () => {
        const onChange = vi.fn();
        const onCommitValue = vi.fn();
        render(
            <DateInput value="" mode="date" onChange={onChange} onCommitValue={onCommitValue} />,
        );

        fireEvent.click(screen.getByText('dateInput.useShownValue'));
        expect(onCommitValue).toHaveBeenCalledWith('2026-09-27');
        expect(onChange).not.toHaveBeenCalled();
    });

    it('falls back to onChange when no commit handler is given', () => {
        const onChange = vi.fn();
        render(<DateInput value="" mode="datetime" onChange={onChange} />);

        fireEvent.click(screen.getByText('dateInput.useShownValue'));
        expect(onChange).toHaveBeenCalledWith('2026-09-27 00:00:00');
    });

    it('commits the prefilled date on Enter and still forwards the key', () => {
        const onCommitValue = vi.fn();
        const onKeyDown = vi.fn();
        render(
            <DateInput
                value=""
                mode="date"
                onChange={vi.fn()}
                onCommitValue={onCommitValue}
                onKeyDown={onKeyDown}
            />,
        );

        fireEvent.keyDown(screen.getAllByRole('button', {expanded: false})[0], {key: 'Enter'});
        expect(onCommitValue).toHaveBeenCalledWith('2026-09-27');
        expect(onKeyDown).toHaveBeenCalledTimes(1);
    });

    it('ignores the wheel on a spinner in a disabled fieldset', () => {
        const onChange = vi.fn();
        const {rerender} = render(
            <fieldset disabled>
                <DateInput value="2000-01-01" mode="date" onChange={onChange} />
            </fieldset>,
        );
        const spinner = screen.getByRole('spinbutton');
        fireEvent.wheel(spinner, {deltaY: -1});
        expect(onChange).not.toHaveBeenCalled();

        rerender(
            <fieldset>
                <DateInput value="2000-01-01" mode="date" onChange={onChange} />
            </fieldset>,
        );
        fireEvent.wheel(spinner, {deltaY: -1});
        expect(onChange).toHaveBeenCalledExactlyOnceWith('2001-01-01');
    });

    it('does not offer or auto-commit the shown value once a value is set', () => {
        const onCommitValue = vi.fn();
        const onKeyDown = vi.fn();
        render(
            <DateInput
                value="2020-01-15"
                mode="date"
                onChange={vi.fn()}
                onCommitValue={onCommitValue}
                onKeyDown={onKeyDown}
            />,
        );

        expect(screen.queryByText('dateInput.useShownValue')).toBeNull();
        fireEvent.keyDown(screen.getAllByRole('button', {expanded: false})[0], {key: 'Enter'});
        expect(onCommitValue).not.toHaveBeenCalled();
        expect(onKeyDown).toHaveBeenCalledTimes(1);
    });

    describe('keeps the parts it has no field for', () => {
        it.each<[string, DateInputMode, number, string, string]>([
            ['2026-03-01 10:00:00.123456', 'datetime', 1, '11', '2026-03-01 11:00:00.123456'],
            ['2026-03-01 10:00:00.123456', 'datetime', 3, '30', '2026-03-01 10:00:30.123456'],
            ['2026-03-01T10:00:00Z', 'datetime', 1, '11', '2026-03-01T11:00:00Z'],
            ['2026-03-01T10:00Z', 'datetime', 1, '11', '2026-03-01T11:00:00Z'],
            ['2026-03-01 10:00:00+05:30', 'datetime', 1, '11', '2026-03-01 11:00:00+05:30'],
            ['10:30:15.123456', 'time', 1, '31', '10:31:15.123456'],
        ])('%s (%s), field %i set to %s', (value, mode, index, typed, expected) => {
            const onChange = renderControlled(value, mode);
            typeInto(index, typed);
            expect(onChange).toHaveBeenLastCalledWith(expected);
        });

        it('when a month is picked and the day is clamped', () => {
            const onChange = renderControlled('2026-01-31T10:00:00.5Z', 'datetime');
            pick('dateInput.month', 'February');
            expect(onChange).toHaveBeenLastCalledWith('2026-02-28T10:00:00.5Z');
        });

        it('while a year is typed digit by digit', () => {
            const onChange = renderControlled('2026-03-01 10:00:00.123456', 'datetime');
            for (const typed of ['2', '20', '202', '2027']) typeInto(0, typed);
            expect(onChange).toHaveBeenLastCalledWith('2027-03-01 10:00:00.123456');
        });

        it.each([
            ['2028', '2028-02-29 10:00:00.5'],
            ['2023', '2023-02-28 10:00:00.5'],
        ])('29 February while the year %s is typed', (year, expected) => {
            const onChange = renderControlled('2024-02-29 10:00:00.5', 'datetime');
            for (let digits = 1; digits <= 4; digits++) typeInto(0, year.slice(0, digits));
            expect(onChange).toHaveBeenLastCalledWith(expected);
        });

        it('so changing a field back restores the original value', () => {
            const onChange = renderControlled('2026-03-01T10:00:00.123+02:00', 'datetime');
            typeInto(1, '11');
            typeInto(1, '10');
            expect(onChange).toHaveBeenLastCalledWith('2026-03-01T10:00:00.123+02:00');
        });
    });

    it('does not report a change when it opens and closes without an edit', () => {
        const onChange = vi.fn();
        const onBlur = vi.fn();
        render(
            <DateInput
                value="2026-03-01T10:00:00.123456Z"
                mode="datetime"
                onChange={onChange}
                onBlur={onBlur}
            />,
        );
        const [year] = screen.getAllByRole('spinbutton');
        fireEvent.focus(year);
        fireEvent.blur(year);
        expect(onBlur).toHaveBeenCalledTimes(1);
        expect(onChange).not.toHaveBeenCalled();
    });
});
