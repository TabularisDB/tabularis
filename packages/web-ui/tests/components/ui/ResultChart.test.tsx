import {describe, it, expect, vi} from 'vitest';
import {chooseOption, openSelect, optionLabels} from '../../support/select';
import {fireEvent, render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {ResultChart} from '@/components/ui/ResultChart';
import type {QueryResult} from '@/types/editor';
import {ROW_NUMBER, type ResultChartConfig} from '@/utils/resultChart';

const translations = vi.hoisted(() => [] as {key: string; options?: Record<string, unknown>}[]);
vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, options?: Record<string, unknown>) => {
            translations.push({key, options});
            return key;
        },
        i18n: {language: 'de'},
    }),
}));

vi.mock('@/hooks/useChartPalette', () => ({
    useChartPalette: () => ({
        series: ['var(--a)', 'var(--b)'],
        categorical: ['c0', 'c1', 'c2', 'c3', 'c4', 'c5'],
        grid: 'var(--grid)',
        tick: 'var(--tick)',
        axis: 'var(--axis)',
        surface: 'var(--surface)',
        cursor: 'var(--cursor)',
        tooltipBackground: 'var(--tooltip)',
        tooltipBorder: 'var(--border)',
        tooltipText: 'var(--text)',
        radius: '4px',
        barRadius: 4,
    }),
    chartTooltipStyle: () => ({}),
}));

const settings = vi.hoisted(() => ({current: {} as Record<string, unknown>}));
vi.mock('@/hooks/useSettings', () => ({useSettings: () => ({settings: settings.current})}));

interface MockPlotProps {
    labelFormat?: {tick: (label: string) => string; full: (label: string) => string} | null;
    type: string;
    data: unknown[];
    series: {key: string; name: string; color: string; dash?: string; shape?: string}[];
    animate: boolean;
    xName?: string;
    showValues?: boolean;
}

vi.mock('@/components/ui/ResultChartPlot', () => ({
    ResultChartPlot: ({
        type,
        data,
        series,
        animate,
        xName,
        showValues,
        labelFormat,
    }: MockPlotProps) => (
        <div
            data-testid={`${type}-chart`}
            data-points={data.length}
            data-labels={data.map((d) => (d as {label: string}).label).join('|')}
            data-ticks={
                labelFormat
                    ? data.map((d) => labelFormat.tick((d as {label: string}).label)).join('|')
                    : undefined
            }
            data-counts={data
                .map((d) => series.map((s) => (d as Record<string, unknown>)[s.key]).join(','))
                .join('|')}
            data-series={series.map((s) => s.name).join(',')}
            data-colors={series.map((s) => s.color).join(',')}
            data-dashes={series.map((s) => s.dash ?? 'solid').join(',')}
            data-shapes={series.map((s) => s.shape ?? 'none').join(',')}
            data-x-name={xName}
            data-animate={String(animate)}
            data-show-values={String(!!showValues)}
        />
    ),
}));

const sales: QueryResult = {
    columns: ['id', 'region', 'revenue', 'cost'],
    rows: [
        [1, 'North', 100, 40],
        [2, 'South', 200, 80],
    ],
    affected_rows: 0,
};

describe('ResultChart', () => {
    it('renders a bar chart from the defaults when no config is stored', () => {
        render(<ResultChart result={sales} config={null} onConfigChange={vi.fn()} />);
        const chart = screen.getByTestId('bar-chart');
        expect(chart).toHaveAttribute('data-series', 'revenue');
        expect(chart).toHaveAttribute('data-points', '2');
        expect(chart).toHaveAttribute('data-colors', 'c0');
    });

    it('gives line series after the first a dash pattern', () => {
        const config: ResultChartConfig = {
            type: 'line',
            labelIndex: 1,
            valueIndices: [2, 3],
            columns: sales.columns,
        };
        render(<ResultChart result={sales} config={config} onConfigChange={vi.fn()} />);
        const chart = screen.getByTestId('line-chart');
        expect(chart).toHaveAttribute('data-series', 'revenue,cost');
        const dashes = chart.getAttribute('data-dashes')!.split(',');
        expect(dashes[0]).toBe('solid');
        expect(dashes[1]).not.toBe('solid');
    });

    it('keeps each series colour when another series is hidden', () => {
        const both: ResultChartConfig = {
            type: 'bar',
            labelIndex: 1,
            valueIndices: [2, 3],
            columns: sales.columns,
        };
        const {rerender} = render(
            <ResultChart result={sales} config={both} onConfigChange={vi.fn()} />,
        );
        expect(screen.getByTestId('bar-chart')).toHaveAttribute('data-colors', 'c0,c1');
        rerender(
            <ResultChart
                result={sales}
                config={{...both, valueIndices: [3]}}
                onConfigChange={vi.fn()}
            />,
        );
        expect(screen.getByTestId('bar-chart')).toHaveAttribute('data-colors', 'c1');
    });

    it('switches chart type through pressed-state buttons', () => {
        const onConfigChange = vi.fn();
        render(<ResultChart result={sales} config={null} onConfigChange={onConfigChange} />);
        expect(
            screen.getByRole('group', {name: 'editor.resultChart.chartType'}),
        ).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'editor.resultChart.typeBar'})).toHaveAttribute(
            'aria-pressed',
            'true',
        );
        fireEvent.click(screen.getByRole('button', {name: 'editor.resultChart.typeLine'}));
        expect(onConfigChange).toHaveBeenCalledWith({
            type: 'line',
            labelIndex: 1,
            valueIndices: [2],
            columns: sales.columns,
        });
    });

    it('reaches the value label toggle and flips it from the keyboard (#1866)', async () => {
        const user = userEvent.setup();
        const onConfigChange = vi.fn();
        render(<ResultChart result={sales} config={null} onConfigChange={onConfigChange} />);
        const toggle = screen.getByRole('button', {name: 'editor.resultChart.showValues'});
        expect(toggle.className).toContain('focus-visible:outline-focus');
        while (document.activeElement !== toggle) await user.tab();
        await user.keyboard('{Enter}');
        expect(onConfigChange).toHaveBeenLastCalledWith(
            expect.objectContaining({showValues: true}),
        );
        await user.keyboard(' ');
        expect(onConfigChange).toHaveBeenCalledTimes(2);
    });

    it('toggles bar value labels in the stored config (#1866)', () => {
        const onConfigChange = vi.fn();
        const {rerender} = render(
            <ResultChart result={sales} config={null} onConfigChange={onConfigChange} />,
        );
        const toggle = screen.getByRole('button', {name: 'editor.resultChart.showValues'});
        expect(toggle).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByTestId('bar-chart')).toHaveAttribute('data-show-values', 'false');
        fireEvent.click(toggle);
        const shown = {
            type: 'bar',
            labelIndex: 1,
            valueIndices: [2],
            columns: sales.columns,
            showValues: true,
        } satisfies ResultChartConfig;
        expect(onConfigChange).toHaveBeenLastCalledWith(shown);

        rerender(<ResultChart result={sales} config={shown} onConfigChange={onConfigChange} />);
        expect(screen.getByRole('button', {name: 'editor.resultChart.showValues'})).toHaveAttribute(
            'aria-pressed',
            'true',
        );
        expect(screen.getByTestId('bar-chart')).toHaveAttribute('data-show-values', 'true');

        // Other types hide the toggle and keep the Y columns.
        fireEvent.click(screen.getByRole('button', {name: 'editor.resultChart.typeLine'}));
        expect(onConfigChange).toHaveBeenLastCalledWith({...shown, type: 'line'});
        rerender(
            <ResultChart
                result={sales}
                config={{...shown, type: 'line'}}
                onConfigChange={onConfigChange}
            />,
        );
        expect(
            screen.queryByRole('button', {name: 'editor.resultChart.showValues'}),
        ).not.toBeInTheDocument();
    });

    it('picks the X column through a labelled select', () => {
        const onConfigChange = vi.fn();
        render(<ResultChart result={sales} config={null} onConfigChange={onConfigChange} />);
        const select = screen.getByLabelText('editor.resultChart.xAxis');
        expect(select).toHaveTextContent('region');
        chooseOption(select, sales.columns[0]);
        expect(onConfigChange).toHaveBeenCalledWith({
            type: 'bar',
            labelIndex: 0,
            valueIndices: [2],
            columns: sales.columns,
        });
    });

    it('offers numeric columns other than X as Y toggles, id columns last', () => {
        const onConfigChange = vi.fn();
        render(<ResultChart result={sales} config={null} onConfigChange={onConfigChange} />);
        const yGroup = screen.getByRole('group', {
            name: 'editor.resultChart.yAxis',
        });
        const names = Array.from(yGroup.querySelectorAll('button')).map((b) => b.textContent);
        expect(names).toEqual(['revenue', 'cost', 'id']);
        expect(screen.getByRole('button', {name: 'revenue'})).toHaveAttribute(
            'aria-pressed',
            'true',
        );
        fireEvent.click(screen.getByRole('button', {name: 'cost'}));
        expect(onConfigChange).toHaveBeenCalledWith({
            type: 'bar',
            labelIndex: 1,
            valueIndices: [2, 3],
            columns: sales.columns,
        });
    });

    it('disables further Y columns once the series limit is reached', () => {
        const columns = ['label', 'a', 'b', 'c', 'd', 'e', 'f', 'g'];
        const wide: QueryResult = {
            columns,
            rows: [['x', 1, 2, 3, 4, 5, 6, 7]],
            affected_rows: 0,
        };
        const config: ResultChartConfig = {
            type: 'bar',
            labelIndex: 0,
            valueIndices: [1, 2, 3, 4, 5],
            columns,
        };
        render(<ResultChart result={wide} config={config} onConfigChange={vi.fn()} />);
        const extra = screen.getByRole('button', {name: 'f'});
        expect(extra).toBeDisabled();
        expect(extra).toHaveAttribute('title', 'editor.resultChart.maxSeries');
        expect(screen.getByRole('button', {name: 'a'})).toBeEnabled();
    });

    it('describes the chart for screen readers in a figure caption', () => {
        render(<ResultChart result={sales} config={null} onConfigChange={vi.fn()} />);
        const figure = screen.getByRole('figure');
        expect(figure).toHaveAccessibleName('editor.resultChart.summary');
        expect(figure.querySelector('figcaption')).toHaveClass('sr-only');
    });

    it('shows how many loaded rows are plotted and flags unloaded rows', () => {
        render(
            <ResultChart
                result={{
                    ...sales,
                    pagination: {
                        page: 1,
                        page_size: 2,
                        total_rows: null,
                        has_more: true,
                    },
                }}
                config={null}
                onConfigChange={vi.fn()}
            />,
        );
        expect(screen.getByText(/editor\.resultChart\.scopeLoaded/)).toHaveTextContent(
            'editor.resultChart.scopeLoaded · editor.resultChart.scopeMore',
        );
    });

    it('formats the plotted row count for the locale', () => {
        const rows = Array.from({length: 1000}, (_, i) => [i, `r${i}`, i * 10, i]);
        translations.length = 0;
        render(<ResultChart result={{...sales, rows}} config={null} onConfigChange={vi.fn()} />);
        const options = (key: string) => translations.find((c) => c.key === key)?.options;
        expect(options('editor.resultChart.scopeLoaded')).toEqual({count: '1.000'});
        expect(options('editor.resultChart.summary')).toMatchObject({count: '1.000'});

        translations.length = 0;
        render(
            <ResultChart
                result={{...sales, rows: [...rows, ...rows.slice(0, 234)]}}
                config={null}
                onConfigChange={vi.fn()}
            />,
        );
        expect(options('editor.resultChart.scopeCapped')).toEqual({
            plotted: '1.000',
            loaded: '1.234',
        });
    });

    it('dims the chart and marks it busy while a refresh runs', () => {
        render(<ResultChart result={sales} config={null} onConfigChange={vi.fn()} isRefreshing />);
        const figure = screen.getByRole('figure');
        expect(figure).toHaveAttribute('aria-busy', 'true');
        expect(figure).toHaveClass('opacity-60');
    });

    it('animates the plot unless reduced motion is requested', () => {
        const original = window.matchMedia;
        window.matchMedia = vi.fn().mockReturnValue({
            matches: true,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        }) as unknown as typeof window.matchMedia;
        try {
            render(<ResultChart result={sales} config={null} onConfigChange={vi.fn()} />);
            expect(screen.getByTestId('bar-chart')).toHaveAttribute('data-animate', 'false');
        } finally {
            window.matchMedia = original;
        }
    });

    it('explains a result without numeric columns and offers the grid', () => {
        const onShowGrid = vi.fn();
        render(
            <ResultChart
                result={{columns: ['name'], rows: [['Ada']], affected_rows: 0}}
                config={null}
                onConfigChange={vi.fn()}
                onShowGrid={onShowGrid}
            />,
        );
        expect(screen.getByText('editor.resultChart.emptyNoNumericTitle')).toBeInTheDocument();
        expect(screen.queryByRole('figure')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'editor.resultChart.showGrid'}));
        expect(onShowGrid).toHaveBeenCalled();
    });

    it('explains when the result has no rows', () => {
        render(
            <ResultChart
                result={{columns: ['a', 'b'], rows: [], affected_rows: 0}}
                config={null}
                onConfigChange={vi.fn()}
            />,
        );
        expect(screen.getByText('editor.resultChart.emptyNoRowsTitle')).toBeInTheDocument();
    });

    it('recovers from a stored config whose columns changed', () => {
        const stale: ResultChartConfig = {
            type: 'line',
            labelIndex: 0,
            valueIndices: [1],
            columns: ['month', 'orders'],
        };
        render(<ResultChart result={sales} config={stale} onConfigChange={vi.fn()} />);
        expect(screen.getByTestId('line-chart')).toHaveAttribute('data-series', 'revenue');
        expect(screen.getByLabelText('editor.resultChart.xAxis')).toHaveTextContent('region');
    });

    describe('with a single numeric column', () => {
        // SELECT amount FROM orders ORDER BY created_at
        const amounts: QueryResult = {
            columns: ['amount'],
            rows: [[5], [8], [3]],
            affected_rows: 0,
        };

        it('plots it by row number', () => {
            translations.length = 0;
            render(<ResultChart result={amounts} config={null} onConfigChange={vi.fn()} />);
            expect(screen.getByTestId('bar-chart')).toHaveAttribute('data-series', 'amount');
            expect(screen.getByLabelText('editor.resultChart.xAxis')).toHaveTextContent(
                'editor.resultChart.rowNumber',
            );
            const summary = translations.find((c) => c.key === 'editor.resultChart.summary');
            expect(summary?.options).toMatchObject({label: 'editor.resultChart.rowNumber'});
        });

        it('keeps the only numeric column off the X axis', () => {
            const result: QueryResult = {
                columns: ['region', 'revenue'],
                rows: [['North', 1]],
                affected_rows: 0,
            };
            render(<ResultChart result={result} config={null} onConfigChange={vi.fn()} />);
            openSelect(screen.getByLabelText('editor.resultChart.xAxis'));
            expect(screen.getByRole('option', {name: 'revenue'})).toHaveAttribute(
                'aria-disabled',
                'true',
            );
            expect(screen.getByRole('option', {name: 'region'})).not.toHaveAttribute(
                'aria-disabled',
            );
            expect(
                screen.getByRole('option', {name: 'editor.resultChart.rowNumber'}),
            ).not.toHaveAttribute('aria-disabled');
        });

        it('offers the row number as X for any result', () => {
            const onConfigChange = vi.fn();
            render(<ResultChart result={sales} config={null} onConfigChange={onConfigChange} />);
            chooseOption(
                screen.getByLabelText('editor.resultChart.xAxis'),
                'editor.resultChart.rowNumber',
            );
            expect(onConfigChange).toHaveBeenCalledWith({
                type: 'bar',
                labelIndex: ROW_NUMBER,
                valueIndices: [2],
                columns: sales.columns,
            });
        });

        it('explains a single value instead of saying there is no numeric column', () => {
            // SELECT COUNT(*) AS n FROM t
            render(
                <ResultChart
                    result={{columns: ['n'], rows: [[42]], affected_rows: 0}}
                    config={null}
                    onConfigChange={vi.fn()}
                    onShowGrid={vi.fn()}
                />,
            );
            expect(
                screen.getByText('editor.resultChart.emptySingleValueTitle'),
            ).toBeInTheDocument();
            expect(screen.getByText('editor.resultChart.emptySingleValueHint')).toBeInTheDocument();
            expect(
                screen.queryByText('editor.resultChart.emptyNoNumericTitle'),
            ).not.toBeInTheDocument();
            expect(screen.queryByRole('figure')).not.toBeInTheDocument();
            expect(
                screen.getByRole('button', {name: 'editor.resultChart.showGrid'}),
            ).toBeInTheDocument();
        });
    });

    describe('area, scatter and pie charts', () => {
        const chartAs = (
            type: ResultChartConfig['type'],
            labelIndex: number,
            valueIndices: number[],
        ): ResultChartConfig => ({type, labelIndex, valueIndices, columns: sales.columns});

        it('offers every chart type in the picker', () => {
            render(<ResultChart result={sales} config={null} onConfigChange={vi.fn()} />);
            const group = screen.getByRole('group', {name: 'editor.resultChart.chartType'});
            expect(Array.from(group.querySelectorAll('button')).map((b) => b.textContent)).toEqual([
                'editor.resultChart.typeBar',
                'editor.resultChart.typeLine',
                'editor.resultChart.typeArea',
                'editor.resultChart.typeScatter',
                'editor.resultChart.typePie',
                'editor.resultChart.typeHistogram',
            ]);
        });

        it('draws area series with a dash for each one after the first', () => {
            render(
                <ResultChart
                    result={sales}
                    config={chartAs('area', 1, [2, 3])}
                    onConfigChange={vi.fn()}
                />,
            );
            const chart = screen.getByTestId('area-chart');
            expect(chart).toHaveAttribute('data-series', 'revenue,cost');
            const dashes = chart.getAttribute('data-dashes')!.split(',');
            expect(dashes[0]).toBe('solid');
            expect(dashes[1]).not.toBe('solid');
        });

        it('plots a scatter against a numeric X with its own marker per series', () => {
            render(
                <ResultChart
                    result={sales}
                    config={chartAs('scatter', 3, [2, 0])}
                    onConfigChange={vi.fn()}
                />,
            );
            const chart = screen.getByTestId('scatter-chart');
            expect(chart).toHaveAttribute('data-series', 'revenue,id');
            expect(chart).toHaveAttribute('data-shapes', 'circle,square');
            expect(chart).toHaveAttribute('data-x-name', 'cost');
            expect(chart).toHaveAttribute('data-colors', 'c0,c1');
        });

        it('explains why a scatter needs a numeric X instead of drawing it', () => {
            const onConfigChange = vi.fn();
            const {rerender} = render(
                <ResultChart result={sales} config={null} onConfigChange={onConfigChange} />,
            );
            // X is the text column "region": the picker says why before it is picked.
            const scatter = screen.getByRole('button', {name: 'editor.resultChart.typeScatter'});
            expect(scatter).toHaveAttribute(
                'title',
                'editor.resultChart.emptyScatterNoNumericXTitle',
            );
            expect(scatter).toBeEnabled();
            expect(
                screen.getByRole('button', {name: 'editor.resultChart.typeArea'}),
            ).not.toHaveAttribute('title');
            fireEvent.click(scatter);
            expect(onConfigChange).toHaveBeenCalledWith(chartAs('scatter', 1, [2]));

            rerender(
                <ResultChart
                    result={sales}
                    config={chartAs('scatter', 1, [2])}
                    onConfigChange={onConfigChange}
                />,
            );
            expect(
                screen.getByText('editor.resultChart.emptyScatterNoNumericXTitle'),
            ).toBeInTheDocument();
            expect(
                screen.getByText('editor.resultChart.emptyScatterNoNumericXHint'),
            ).toBeInTheDocument();
            expect(screen.queryByRole('figure')).not.toBeInTheDocument();
            // The axis pickers stay, so the X column can be changed right there.
            expect(screen.getByLabelText('editor.resultChart.xAxis')).toHaveTextContent('region');
        });

        it('explains why a pie shows one value column, and one Y click fixes it', () => {
            const onConfigChange = vi.fn();
            const several = chartAs('pie', 1, [2, 3]);
            render(<ResultChart result={sales} config={several} onConfigChange={onConfigChange} />);
            expect(
                screen.getByText('editor.resultChart.emptyPieSeveralValuesTitle'),
            ).toBeInTheDocument();
            expect(
                screen.getByText('editor.resultChart.emptyPieSeveralValuesHint'),
            ).toBeInTheDocument();
            expect(screen.queryByRole('figure')).not.toBeInTheDocument();
            fireEvent.click(screen.getByRole('button', {name: 'cost'}));
            expect(onConfigChange).toHaveBeenCalledWith({...several, valueIndices: [3]});
        });

        it('draws a pie of one column and swaps that column on a Y click', () => {
            const onConfigChange = vi.fn();
            const pie = chartAs('pie', 1, [2]);
            render(<ResultChart result={sales} config={pie} onConfigChange={onConfigChange} />);
            expect(screen.getByTestId('pie-chart')).toHaveAttribute('data-series', 'revenue');
            // Slices take their colours from the rows, so the column has no colour key.
            const revenue = screen.getByRole('button', {name: 'revenue'});
            expect(revenue).toHaveAttribute('aria-pressed', 'true');
            expect(revenue.querySelector('svg')).toBeNull();
            fireEvent.click(screen.getByRole('button', {name: 'cost'}));
            expect(onConfigChange).toHaveBeenCalledWith({...pie, valueIndices: [3]});
        });

        it('limits pie slices to the colours the theme can tell apart', () => {
            // The mocked theme has six series colours.
            const regions: QueryResult = {
                columns: ['region', 'revenue'],
                rows: Array.from({length: 7}, (_, i) => [`r${i}`, i + 1]),
                affected_rows: 0,
            };
            translations.length = 0;
            render(
                <ResultChart
                    result={regions}
                    config={{
                        type: 'pie',
                        labelIndex: 0,
                        valueIndices: [1],
                        columns: regions.columns,
                    }}
                    onConfigChange={vi.fn()}
                />,
            );
            expect(
                screen.getByText('editor.resultChart.emptyPieTooManySlicesTitle'),
            ).toBeInTheDocument();
            const hint = translations.find(
                (c) => c.key === 'editor.resultChart.emptyPieTooManySlicesHint',
            );
            expect(hint?.options).toEqual({max: 6});
        });

        it('explains why a pie cannot show negative values', () => {
            const balances: QueryResult = {
                columns: ['account', 'balance'],
                rows: [
                    ['a', 10],
                    ['b', -4],
                ],
                affected_rows: 0,
            };
            render(
                <ResultChart
                    result={balances}
                    config={{
                        type: 'pie',
                        labelIndex: 0,
                        valueIndices: [1],
                        columns: balances.columns,
                    }}
                    onConfigChange={vi.fn()}
                />,
            );
            expect(
                screen.getByText('editor.resultChart.emptyPieNotPositiveTitle'),
            ).toBeInTheDocument();
            expect(
                screen.getByRole('button', {name: 'editor.resultChart.typeBar'}),
            ).not.toHaveAttribute('title');
        });
    });

    describe('with repeated column names', () => {
        // SELECT o.id, c.id, c.name, o.total ...
        const joined: QueryResult = {
            columns: ['id', 'id', 'name', 'total'],
            rows: [
                [1, 10, 'Ada', 5],
                [2, 20, 'Lin', 6],
            ],
            affected_rows: 0,
        };

        it('gives every X option its own value and a distinct label', () => {
            const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
            try {
                render(<ResultChart result={joined} config={null} onConfigChange={vi.fn()} />);
                openSelect(screen.getByLabelText('editor.resultChart.xAxis'));
                // Every option has its own value (see the pick-by-position test below).
                expect(optionLabels()).toEqual([
                    'editor.resultChart.rowNumber',
                    'id',
                    'id (2)',
                    'name',
                    'total',
                ]);
                // No duplicate React keys.
                expect(errors).not.toHaveBeenCalled();
            } finally {
                errors.mockRestore();
            }
        });

        it('puts the second column on X when its option is picked', () => {
            const onConfigChange = vi.fn();
            render(<ResultChart result={joined} config={null} onConfigChange={onConfigChange} />);
            // Both columns share a name, so pick by position: row number, then 0 and 1.
            openSelect(screen.getByLabelText('editor.resultChart.xAxis'));
            fireEvent.click(screen.getAllByRole('option')[2]);
            expect(onConfigChange).toHaveBeenLastCalledWith(
                expect.objectContaining({labelIndex: 1}),
            );
        });

        it('offers both columns as separate Y series', () => {
            const config: ResultChartConfig = {
                type: 'bar',
                labelIndex: 2,
                valueIndices: [0, 1],
                columns: joined.columns,
            };
            render(<ResultChart result={joined} config={config} onConfigChange={vi.fn()} />);
            const chart = screen.getByTestId('bar-chart');
            expect(chart).toHaveAttribute('data-series', 'id,id (2)');
            expect(chart.getAttribute('data-colors')!.split(',')).toHaveLength(2);
            expect(screen.getByRole('button', {name: 'id (2)'})).toHaveAttribute(
                'aria-pressed',
                'true',
            );
        });
    });

    describe('histogram (#1862)', () => {
        const latency: QueryResult = {
            columns: ['id', 'path', 'latency_ms', 'user_email'],
            rows: [
                [1, '/a', 0, 5],
                [2, '/b', 10, 6],
                [3, '/c', 20, 7],
                [4, '/d', null, 8],
                [5, '/e', '1e999', 9],
                [6, '/f', 40, 10],
            ],
            affected_rows: 0,
        };
        const histogramOf = (index: number, bins?: number): ResultChartConfig => ({
            type: 'histogram',
            labelIndex: 1,
            valueIndices: [index],
            columns: latency.columns,
            bins,
        });

        it('plots interval counts with the maximum in the last interval', () => {
            render(
                <ResultChart
                    result={latency}
                    config={histogramOf(2, 4)}
                    onConfigChange={vi.fn()}
                />,
            );
            const chart = screen.getByTestId('histogram-chart');
            // 0..40 in 4 intervals of 10: 10 and 20 start an interval, 40 closes the last.
            // The locale is German (decimal comma), so the ends are split by a semicolon.
            expect(chart).toHaveAttribute('data-labels', '[0; 10)|[10; 20)|[20; 30)|[30; 40]');
            expect(chart).toHaveAttribute('data-counts', '1|1|1|1');
            // Axis ticks only show where each interval starts.
            expect(chart).toHaveAttribute('data-ticks', '0|10|20|30');
            expect(chart).toHaveAttribute('data-series', 'editor.resultChart.histogramCount');
        });

        it('says how many plotted rows were skipped', () => {
            render(
                <ResultChart
                    result={latency}
                    config={histogramOf(2, 4)}
                    onConfigChange={vi.fn()}
                />,
            );
            // The NULL and the 1e999.
            expect(
                translations.find((tr) => tr.key === 'editor.resultChart.histogramSkipped')
                    ?.options,
            ).toEqual({count: '2'});
        });

        it('lists the intervals and counts in a table for screen readers', () => {
            render(
                <ResultChart
                    result={latency}
                    config={histogramOf(2, 4)}
                    onConfigChange={vi.fn()}
                />,
            );
            const table = screen.getByRole('table');
            const rows = Array.from(table.querySelectorAll('tbody tr')).map((tr) =>
                Array.from(tr.children).map((cell) => cell.textContent),
            );
            expect(rows).toEqual([
                ['[0; 10)', '1'],
                ['[10; 20)', '1'],
                ['[20; 30)', '1'],
                ['[30; 40]', '1'],
            ]);
            expect(
                translations.findLast((tr) => tr.key === 'editor.resultChart.histogramSummary')
                    ?.options,
            ).toEqual({column: 'latency_ms', count: '4', bins: '4'});
        });

        it('sets the bin count from a labelled number input, kept in range', () => {
            const onConfigChange = vi.fn();
            render(
                <ResultChart
                    result={latency}
                    config={histogramOf(2)}
                    onConfigChange={onConfigChange}
                />,
            );
            const input = screen.getByLabelText('editor.resultChart.bins');
            expect(input).toHaveValue(10);
            // Keyboard focus shows the same ring as the other chart controls.
            expect(input).toHaveClass('focus-visible:outline-focus');
            input.focus();
            expect(input).toHaveFocus();
            expect(screen.queryByLabelText('editor.resultChart.xAxis')).not.toBeInTheDocument();
            fireEvent.change(input, {target: {value: '25'}});
            expect(onConfigChange).toHaveBeenLastCalledWith(histogramOf(2, 25));
            fireEvent.change(input, {target: {value: '500'}});
            expect(onConfigChange).toHaveBeenLastCalledWith(histogramOf(2, 50));
            fireEvent.change(input, {target: {value: ''}});
            expect(onConfigChange).toHaveBeenCalledTimes(2);
        });

        it('keeps the bin count and the columns when switching to another type', () => {
            const onConfigChange = vi.fn();
            render(
                <ResultChart
                    result={latency}
                    config={histogramOf(2, 7)}
                    onConfigChange={onConfigChange}
                />,
            );
            fireEvent.click(screen.getByRole('button', {name: 'editor.resultChart.typeBar'}));
            expect(onConfigChange).toHaveBeenLastCalledWith({...histogramOf(2, 7), type: 'bar'});
        });

        it('never counts a masked column', () => {
            render(
                <ResultChart result={latency} config={histogramOf(3)} onConfigChange={vi.fn()} />,
            );
            expect(screen.queryByTestId('histogram-chart')).not.toBeInTheDocument();
            expect(screen.queryByRole('table')).not.toBeInTheDocument();
            expect(screen.getByText('editor.resultChart.emptyHistogramMaskedTitle')).toBeVisible();
        });

        it('counts the column again once masking is off', () => {
            settings.current = {columnMaskingEnabled: false};
            try {
                render(
                    <ResultChart
                        result={latency}
                        config={histogramOf(3, 5)}
                        onConfigChange={vi.fn()}
                    />,
                );
                expect(screen.getByTestId('histogram-chart')).toHaveAttribute(
                    'data-counts',
                    // 5..10 in 5 intervals: 9 and the maximum 10 share the last one.
                    '1|1|1|1|2',
                );
            } finally {
                settings.current = {};
            }
        });

        it('asks for a single column when several are selected', () => {
            render(
                <ResultChart
                    result={latency}
                    config={{...histogramOf(2), valueIndices: [0, 2]}}
                    onConfigChange={vi.fn()}
                />,
            );
            expect(
                screen.getByText('editor.resultChart.emptyHistogramSeveralValuesTitle'),
            ).toBeVisible();
        });
    });
});
