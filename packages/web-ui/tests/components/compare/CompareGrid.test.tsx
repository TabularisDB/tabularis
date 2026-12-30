import {act, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {CompareRow} from '@/api/contract';
import {CompareGrid} from '@/components/compare/CompareGrid';
import {columnOrder} from '@/utils/dataCompare';
import {column} from '../../support/dataCompare';

vi.mock('react-i18next', () => ({useTranslation: () => ({t: (key: string) => key})}));
vi.mock('@tanstack/react-virtual', () => ({
    useVirtualizer: ({count}: {count: number}) => ({
        getTotalSize: () => count * 28,
        getVirtualItems: () =>
            Array.from({length: count}, (_, index) => ({index, key: index, start: index * 28})),
        scrollToIndex: () => {},
    }),
}));

/** The grid is 1000 px wide with a scroll bar of 10 px: 461 px for each half. */
const WIDTH = 1000;
const HALF = 461;
const COLUMN = 150;
const COLUMNS = [
    column('id', {isKey: true}),
    ...['b', 'c', 'd', 'e', 'f'].map((name) => column(name)),
];

const row = (changed: number[]): CompareRow => {
    const values = COLUMNS.map((_, index) => ({text: `v${index}`}));
    return {id: changed[0], kind: 'update', source: values, target: values, changed};
};
const ROWS = [row([1]), row([5]), row([4, 5])];

const ensureRows = vi.fn();

function show(current: number | null, columns = COLUMNS) {
    const grid = (index: number | null) => (
        <CompareGrid
            columns={columns}
            order={columnOrder(columns)}
            widths={columns.map(() => COLUMN)}
            total={ROWS.length}
            rowAt={(at) => ROWS[at]}
            ensureRows={ensureRows}
            titles={{source: 'Live', target: 'Staging'}}
            nullLabel="NULL"
            masked={new Set()}
            hidden={new Set()}
            onToggleHidden={() => {}}
            current={index}
            onCurrent={() => {}}
            onOpen={() => {}}
        />
    );
    const view = render(grid(current));
    return (index: number | null) => view.rerender(grid(index));
}

describe('CompareGrid', () => {
    let resize: (() => void)[] = [];
    const bar = () => document.querySelector<HTMLElement>('.overflow-x-auto')!;
    const reach = () => parseFloat((bar().firstElementChild as HTMLElement).style.width);

    beforeEach(() => {
        resize = [];
        vi.stubGlobal(
            'ResizeObserver',
            class {
                constructor(callback: () => void) {
                    resize.push(callback);
                }
                observe() {}
                disconnect() {}
            },
        );
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
            this: HTMLElement,
        ) {
            return this.classList.contains('overflow-y-auto') ? WIDTH - 10 : WIDTH - 64;
        });
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });
    const measure = () => act(() => resize.forEach((callback) => callback()));

    it('asks for the rows in view', () => {
        show(null);
        expect(ensureRows).toHaveBeenCalledWith(0, ROWS.length - 1);
    });

    it('scrolls exactly as far as the last column needs', () => {
        show(null);
        measure();
        const visible = HALF - COLUMN;
        expect(reach() - bar().clientWidth).toBe(5 * COLUMN - visible);
    });

    it('shows what differs in the current row', () => {
        const select = show(null);
        measure();
        select(0);
        expect(bar().scrollLeft).toBe(0);
        select(1);
        expect(bar().scrollLeft).toBe(4 * COLUMN);
        // One of its two changes is in sight already.
        select(2);
        expect(bar().scrollLeft).toBe(4 * COLUMN);
        select(0);
        expect(bar().scrollLeft).toBe(0);
    });

    it('scrolls the part of a wide key that leaves no room', () => {
        show(
            null,
            [0, 1, 2, 3].map((index) => column(`k${index}`, {isKey: true})),
        );
        measure();
        // One of 150 px stays in half of 461 px, the other three scroll.
        expect(reach() - bar().clientWidth).toBe(3 * COLUMN - (HALF - COLUMN));
    });

    it('scrolls sideways with the arrow keys', () => {
        show(null);
        measure();
        fireEvent.keyDown(screen.getByRole('grid'), {key: 'ArrowRight'});
        expect(bar().scrollLeft).toBe(120);
        fireEvent.scroll(bar());
        expect(screen.getByRole('grid').style.getPropertyValue('--compare-x')).toBe('-120px');
    });
});
