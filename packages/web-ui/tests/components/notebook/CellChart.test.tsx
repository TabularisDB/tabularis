import {render, screen} from '@testing-library/react';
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

vi.mock('recharts', () => ({
    ResponsiveContainer: ({children}: {children: React.ReactNode}) => <div>{children}</div>,
    BarChart: ({children}: {children: React.ReactNode}) => <div>{children}</div>,
    Bar: ({name}: {name?: string}) => <span data-testid="bar-series">{name}</span>,
    LineChart: ({children}: {children: React.ReactNode}) => <div>{children}</div>,
    Line: ({name}: {name?: string}) => <span data-testid="line-series">{name}</span>,
    PieChart: ({children}: {children: React.ReactNode}) => <div>{children}</div>,
    Pie: () => null,
    Cell: () => null,
    XAxis: () => null,
    YAxis: () => null,
    CartesianGrid: () => null,
    Tooltip: () => null,
    Legend: () => null,
}));

const result: QueryResult = {
    columns: ['region', 'revenue', 'cost'],
    rows: [['West', 7, 3]],
    affected_rows: 0,
};

function config(type: CellChartConfig['type']): CellChartConfig {
    return {type, labelColumn: 'region', valueColumns: ['revenue', 'cost']};
}

describe('CellChart', () => {
    it('names bar series so legends and tooltips keep the column names', () => {
        render(<CellChart result={result} config={config('bar')} readOnly />);

        expect(screen.getAllByTestId('bar-series').map((node) => node.textContent)).toEqual([
            'revenue',
            'cost',
        ]);
    });

    it('names line series so legends and tooltips keep the column names', () => {
        render(<CellChart result={result} config={config('line')} readOnly />);

        expect(screen.getAllByTestId('line-series').map((node) => node.textContent)).toEqual([
            'revenue',
            'cost',
        ]);
    });
});
