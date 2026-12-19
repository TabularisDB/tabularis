import {fireEvent, render, screen} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import {SqlStatementOutline} from '@/components/ui/SqlStatementOutline';
import type {StatementOutlineEntry} from '@/utils/sqlStatementOutline';

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, options?: Record<string, unknown>) =>
            options?.line === undefined ? key : `${key} ${options.line}`,
    }),
}));
vi.mock('lucide-react', async (importOriginal) => await importOriginal());
const scrollToIndex = vi.hoisted(() => vi.fn());
// jsdom has no layout, so the virtualiser would render nothing: show every row.
vi.mock('@tanstack/react-virtual', () => ({
    useVirtualizer: ({count}: {count: number}) => ({
        getVirtualItems: () =>
            Array.from({length: count}, (_, index) => ({index, start: index * 28})),
        getTotalSize: () => count * 28,
        measureElement: () => undefined,
        scrollToIndex,
    }),
}));

const entry = (line: number, preview: string): StatementOutlineEntry => ({
    id: `statement-${line * 10}`,
    offset: line * 10,
    start: line * 10,
    line,
    preview,
    text: preview,
});
const ENTRIES = [
    entry(1, 'SELECT 1;'),
    entry(3, 'ALTER TABLE invoices ADD COLUMN paid_at timestamp;'),
    entry(7, 'SELECT 1;'),
];

const setup = (entries = ENTRIES, currentIndex = 1) => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    scrollToIndex.mockClear();
    render(
        <SqlStatementOutline
            entries={entries}
            currentIndex={currentIndex}
            onSelect={onSelect}
            onClose={onClose}
        />,
    );
    return {onSelect, onClose, input: screen.getByRole('combobox')};
};

describe('SqlStatementOutline', () => {
    it('lists every statement, repeated previews included, and marks the current one', () => {
        setup();
        const options = screen.getAllByRole('option');

        expect(options).toHaveLength(3);
        expect(options.map((option) => option.getAttribute('aria-current'))).toEqual([
            null,
            'true',
            null,
        ]);
        // The current statement is also the keyboard's starting point.
        expect(options[1]).toHaveAttribute('aria-selected', 'true');
    });

    it('filters locally and tells "nothing matches" apart from "no statements"', () => {
        const {input} = setup();
        fireEvent.change(input, {target: {value: 'alter invoices'}});
        expect(screen.getAllByRole('option')).toHaveLength(1);

        fireEvent.change(input, {target: {value: 'zzz'}});
        expect(screen.queryAllByRole('option')).toHaveLength(0);
        expect(screen.getByRole('status')).toHaveTextContent('editor.statementOutline.noMatches');
    });

    it('shows the empty state for a script without statements', () => {
        setup([], -1);
        expect(screen.getByRole('status')).toHaveTextContent('editor.statementOutline.empty');
    });

    it('moves with the arrow keys and picks the active entry with Enter', () => {
        const {input, onSelect} = setup(ENTRIES, 0);
        fireEvent.keyDown(input, {key: 'ArrowDown'});
        fireEvent.keyDown(input, {key: 'ArrowDown'});
        fireEvent.keyDown(input, {key: 'ArrowDown'});
        expect(input).toHaveAttribute('aria-activedescendant', expect.stringMatching(/-2$/));

        fireEvent.keyDown(input, {key: 'Enter'});
        expect(onSelect).toHaveBeenCalledExactlyOnceWith(ENTRIES[2]);
    });

    it('picks an entry on click and does nothing else', () => {
        const {onSelect, onClose} = setup();
        fireEvent.click(screen.getAllByRole('option')[2]);
        expect(onSelect).toHaveBeenCalledExactlyOnceWith(ENTRIES[2]);
        expect(onClose).not.toHaveBeenCalled();
    });

    it('clears the filter on the first Escape and closes on the second', () => {
        const {input, onClose} = setup();
        fireEvent.change(input, {target: {value: 'alter'}});
        fireEvent.keyDown(input, {key: 'Escape'});
        expect(input).toHaveValue('');
        expect(onClose).not.toHaveBeenCalled();

        fireEvent.keyDown(input, {key: 'Escape'});
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('brings the first match into view after every filter change, clearing included', () => {
        const {input} = setup();
        expect(scrollToIndex).not.toHaveBeenCalledWith(0);
        const active = () => input.getAttribute('aria-activedescendant');

        fireEvent.change(input, {target: {value: 'select'}});
        expect(scrollToIndex).toHaveBeenLastCalledWith(0);
        fireEvent.keyDown(input, {key: 'ArrowDown'});
        expect(active()).toMatch(/-1$/);

        // Escape clears the filter: the active option goes back to the first one.
        scrollToIndex.mockClear();
        fireEvent.keyDown(input, {key: 'Escape'});
        expect(active()).toMatch(/-0$/);
        expect(scrollToIndex).toHaveBeenLastCalledWith(0);

        fireEvent.change(input, {target: {value: 'select'}});
        fireEvent.keyDown(input, {key: 'ArrowDown'});
        scrollToIndex.mockClear();
        fireEvent.click(screen.getByRole('button', {name: 'editor.statementOutline.clearFilter'}));
        expect(active()).toMatch(/-0$/);
        expect(scrollToIndex).toHaveBeenLastCalledWith(0);
    });

    it('closes from the close button', () => {
        const {onClose} = setup();
        fireEvent.click(screen.getByRole('button', {name: 'common.close'}));
        expect(onClose).toHaveBeenCalledOnce();
    });
});
