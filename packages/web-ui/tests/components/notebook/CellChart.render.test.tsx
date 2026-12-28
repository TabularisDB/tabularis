import {cloneElement, isValidElement, type ReactNode} from 'react';
import {render} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import {CellChart} from '@/components/notebook/CellChart';
import type {QueryResult} from '@/types/editor';
import type {CellChartConfig} from '@/types/notebook';

vi.mock('@/hooks/useChartPalette', () => ({
    useChartPalette: () => ({
        grid: '#333',
        tick: '#999',
        series: ['#3b82f6', '#f97316'],
    }),
    chartTooltipStyle: () => ({}),
}));

// Real recharts, with a fixed size: jsdom has no layout, so the responsive
// container would otherwise measure 0×0 and draw nothing.
vi.mock('recharts', async (importOriginal) => {
    const actual = await importOriginal<typeof import('recharts')>();
    return {
        ...actual,
        ResponsiveContainer: ({children}: {children: ReactNode}) =>
            isValidElement<{width?: number; height?: number}>(children)
                ? cloneElement(children, {width: 400, height: 300})
                : null,
    };
});

const result: QueryResult = {
    columns: ['category', 'posts', 'views'],
    rows: [
        ['Design', 12, 3400],
        ['Music', 7, 1800],
        ['Food', 5, 900],
    ],
    affected_rows: 0,
};

function config(type: CellChartConfig['type']): CellChartConfig {
    return {type, labelColumn: 'category', valueColumns: ['posts', 'views']};
}

describe('CellChart with recharts', () => {
    it.each(['bar', 'line', 'pie'] as const)('draws a %s chart', (type) => {
        const {container} = render(<CellChart result={result} config={config(type)} readOnly />);

        expect(container.querySelector('svg.recharts-surface')).not.toBeNull();
    });

    it('draws one bar per row and series', () => {
        const {container} = render(<CellChart result={result} config={config('bar')} readOnly />);

        expect(container.querySelectorAll('.recharts-bar-rectangle')).toHaveLength(6);
    });
});
