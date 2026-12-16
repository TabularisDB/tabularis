import {describe, it, expect, vi} from 'vitest';
import {cloneElement, type ReactElement} from 'react';
import {fireEvent, render, screen, within} from '@testing-library/react';
import {ResultChartPlot} from '@/components/ui/ResultChartPlot';
import type {ChartPalette} from '@/hooks/useChartPalette';
import {AREA_FILL_OPACITY, type ResultChartPoint} from '@/utils/resultChart';

// jsdom has no layout, so give the chart a real size instead of measuring.
vi.mock('recharts', async (importOriginal) => {
    const actual = await importOriginal<typeof import('recharts')>();
    return {
        ...actual,
        ResponsiveContainer: ({children}: {children: ReactElement}) =>
            cloneElement(children as ReactElement<{width: number; height: number}>, {
                width: 600,
                height: 300,
            }),
    };
});

const palette: ChartPalette = {
    series: [],
    categorical: ['#111111', '#222222'],
    grid: '#333333',
    tick: '#444444',
    axis: '#555555',
    surface: '#000000',
    cursor: '#666666',
    tooltipBackground: '#777777',
    tooltipBorder: '#888888',
    tooltipText: '#999999',
    radius: '4px',
    barRadius: 4,
};

const data = [
    {label: 'North', revenue: 100, cost: 40},
    {label: 'South', revenue: 200, cost: 80},
];

describe('ResultChartPlot', () => {
    it('draws one bar per point and series with a horizontal-only hairline grid', () => {
        const {container} = render(
            <ResultChartPlot
                type="bar"
                data={data}
                series={[
                    {key: 'revenue', name: 'revenue', color: '#111111'},
                    {key: 'cost', name: 'cost', color: '#222222'},
                ]}
                palette={palette}
                locale="en"
                labelFormat={null}
                animate={false}
            />,
        );
        expect(container.querySelectorAll('.recharts-bar-rectangle')).toHaveLength(4);
        expect(container.querySelectorAll('.recharts-cartesian-grid-vertical line')).toHaveLength(
            0,
        );
        expect(
            container.querySelector('.recharts-cartesian-grid-horizontal line'),
        ).not.toHaveAttribute('stroke-dasharray');
    });

    it('draws histogram intervals as wide bars with a hairline between them', () => {
        const {container} = render(
            <ResultChartPlot
                type="histogram"
                data={[
                    {label: '[0, 10)', c0: 1},
                    {label: '[10, 20)', c0: 1},
                    {label: '[20, 30]', c0: 1},
                ]}
                series={[{key: 'c0', name: 'Rows', color: '#111111'}]}
                palette={palette}
                locale="en"
                labelFormat={null}
                animate={false}
            />,
        );
        const bars = [...container.querySelectorAll('.recharts-bar-rectangle path')].map((p) => ({
            x: Number(p.getAttribute('x')),
            width: Number(p.getAttribute('width')),
        }));
        expect(bars).toHaveLength(3);
        // Wider than a bar chart's capped bars, with only a hairline between them.
        for (const bar of bars) expect(bar.width).toBeGreaterThan(24);
        expect(bars[1].x - (bars[0].x + bars[0].width)).toBeLessThan(3);
        // Counts are whole numbers, so the axis never offers 0.25 of a row.
        const ticks = [
            ...container.querySelectorAll(
                '.recharts-yAxis-tick-labels .recharts-cartesian-axis-tick-value',
            ),
        ].map((t) => t.textContent);
        expect(ticks.length).toBeGreaterThan(1);
        for (const tick of ticks) expect(tick).toMatch(/^\d+$/);
    });

    it('reads histogram intervals from the keyboard', () => {
        const {container} = render(
            <ResultChartPlot
                type="histogram"
                data={[
                    {label: '[0, 10)', c0: 1},
                    {label: '[10, 20)', c0: 3},
                    {label: '[20, 30]', c0: 2},
                ]}
                series={[{key: 'c0', name: 'Rows', color: '#111111'}]}
                palette={palette}
                locale="en"
                labelFormat={{
                    tick: (label) => label.slice(1, label.indexOf(',')),
                    full: (label) => label,
                }}
                animate={false}
            />,
        );
        const svg = container.querySelector('svg.recharts-surface')!;
        expect(svg).toHaveAttribute('tabindex', '0');
        fireEvent.focus(svg);
        fireEvent.keyDown(svg, {key: 'ArrowRight'});
        expect(screen.getByText('[10, 20)')).toBeInTheDocument();
        expect(screen.getByText('Rows')).toBeInTheDocument();
    });

    it('draws a dashed second line', () => {
        const {container} = render(
            <ResultChartPlot
                type="line"
                data={[
                    {label: 'a', revenue: 1200, cost: 4000},
                    {label: 'b', revenue: 2500, cost: 8000},
                ]}
                series={[
                    {key: 'revenue', name: 'revenue', color: '#111111'},
                    {key: 'cost', name: 'cost', color: '#222222', dash: '6 3'},
                ]}
                palette={palette}
                locale="en"
                labelFormat={null}
                animate={false}
            />,
        );
        const curves = container.querySelectorAll('.recharts-line-curve');
        expect(curves).toHaveLength(2);
        expect(curves[1]).toHaveAttribute('stroke-dasharray', '6 3');
    });

    it('stacks area series and fills each one under its outline', () => {
        const {container} = render(
            <ResultChartPlot
                type="area"
                data={data}
                series={[
                    {key: 'revenue', name: 'revenue', color: '#111111'},
                    {key: 'cost', name: 'cost', color: '#222222', dash: '6 3'},
                ]}
                palette={palette}
                locale="en"
                labelFormat={null}
                animate={false}
            />,
        );
        const fills = container.querySelectorAll('.recharts-area-area');
        expect(fills).toHaveLength(2);
        expect(fills[0]).toHaveAttribute('fill', '#111111');
        expect(fills[0]).toHaveAttribute('fill-opacity', String(AREA_FILL_OPACITY));
        const curves = container.querySelectorAll('.recharts-area-curve');
        expect(curves[1]).toHaveAttribute('stroke-dasharray', '6 3');
        // Stacked: the second series starts where the first one ends, so its top
        // edge sits higher (a smaller y) than the first one's at every point.
        const firstY = (path: Element) =>
            Number(/^M[^,]+,([\d.]+)/.exec(path.getAttribute('d')!)![1]);
        expect(firstY(curves[1])).toBeLessThan(firstY(curves[0]));
    });

    it('shows each stacked area value as returned, not the running total', async () => {
        const {container} = render(
            <ResultChartPlot
                type="area"
                data={[
                    {label: 'North', revenue: 1200, cost: 400},
                    {label: 'South', revenue: 2500, cost: 800},
                ]}
                series={[
                    {key: 'revenue', name: 'revenue', color: '#111111'},
                    {key: 'cost', name: 'cost', color: '#222222', dash: '6 3'},
                ]}
                palette={palette}
                locale="en"
                labelFormat={null}
                animate={false}
            />,
        );
        // North is the first point, at the left edge of the plot.
        fireEvent.mouseMove(container.querySelector('.recharts-wrapper')!, {
            clientX: 60,
            clientY: 150,
        });
        await screen.findByText('1,200');
        const tooltip = container.querySelector('.recharts-tooltip-wrapper') as HTMLElement;
        expect(within(tooltip).getByText('400')).toBeInTheDocument();
        expect(within(tooltip).queryByText('1,600')).not.toBeInTheDocument();
    });

    it('plots scatter points against a numeric X axis', () => {
        const {container} = render(
            <ResultChartPlot
                type="scatter"
                data={[
                    {label: '10', c1: 4, c2: 1},
                    {label: '20', c1: null, c2: 2},
                    {label: '', c1: 5, c2: 3},
                    {label: '40', c1: 8, c2: 4},
                ]}
                series={[
                    {key: 'c1', name: 'revenue', color: '#111111', shape: 'circle'},
                    {key: 'c2', name: 'cost', color: '#222222', shape: 'square'},
                ]}
                palette={palette}
                locale="en"
                labelFormat={null}
                animate={false}
                xName="price"
            />,
        );
        const groups = container.querySelectorAll('.recharts-scatter');
        expect(groups).toHaveLength(2);
        // A NULL on either axis has no position: no point at 0.
        expect(groups[0].querySelectorAll('.recharts-symbols')).toHaveLength(2);
        expect(groups[1].querySelectorAll('.recharts-symbols')).toHaveLength(3);
        expect(groups[0].querySelector('.recharts-symbols')).toHaveAttribute('fill', '#111111');
        // The X axis is a number scale with even steps, not one category per row.
        const xTicks = Array.from(
            container.querySelectorAll('.recharts-xAxis-tick-labels text'),
        ).map((tick) => Number(tick.textContent));
        expect(xTicks.length).toBeGreaterThan(2);
        const steps = xTicks.slice(1).map((tick, i) => tick - xTicks[i]);
        expect(new Set(steps).size).toBe(1);
        expect(steps[0]).toBeGreaterThan(0);
    });

    it('draws one pie slice per positive value, coloured from the palette', () => {
        const {container} = render(
            <ResultChartPlot
                type="pie"
                data={[
                    {label: 'North', c1: 30},
                    {label: 'South', c1: null},
                    {label: 'East', c1: 10},
                ]}
                series={[{key: 'c1', name: 'revenue', color: '#111111'}]}
                palette={palette}
                locale="en"
                labelFormat={null}
                animate={false}
            />,
        );
        const sectors = container.querySelectorAll('.recharts-pie-sector path');
        expect(sectors).toHaveLength(2);
        expect(sectors[0]).toHaveAttribute('fill', '#111111');
        expect(sectors[1]).toHaveAttribute('fill', '#222222');
        // The legend names each slice with its share; colour alone can't.
        const legend = within(container.querySelector('ul')!);
        expect(legend.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
            'North75%',
            'East25%',
        ]);
    });

    it('shows the X column and the hovered series in a scatter tooltip', async () => {
        const {container} = render(
            <ResultChartPlot
                type="scatter"
                data={[
                    {label: '10', c1: 1200, c2: 1},
                    {label: '40', c1: 8, c2: 4},
                ]}
                series={[
                    {key: 'c1', name: 'revenue', color: '#111111', shape: 'circle'},
                    {key: 'c2', name: 'cost', color: '#222222', shape: 'square'},
                ]}
                palette={palette}
                locale="en"
                labelFormat={null}
                animate={false}
                xName="price"
            />,
        );
        const point = container.querySelector('.recharts-scatter .recharts-symbols');
        fireEvent.mouseEnter(point!);
        const value = await screen.findByText('1,200');
        const tooltip = container.querySelector('.recharts-tooltip-wrapper') as HTMLElement;
        expect(within(tooltip).getByText('price')).toBeInTheDocument();
        expect(within(tooltip).getByText('10')).toBeInTheDocument();
        expect(within(tooltip).getByText('revenue')).toBeInTheDocument();
        expect(within(tooltip).queryByText('cost')).not.toBeInTheDocument();
        expect(value).toHaveClass('font-semibold');
    });

    it('shows a pie slice value and share in its tooltip', async () => {
        const {container} = render(
            <ResultChartPlot
                type="pie"
                data={[
                    {label: 'North', c1: 3000},
                    {label: 'East', c1: 1000},
                ]}
                series={[{key: 'c1', name: 'revenue', color: '#111111'}]}
                palette={palette}
                locale="en"
                labelFormat={null}
                animate={false}
            />,
        );
        fireEvent.mouseEnter(container.querySelector('.recharts-pie-sector')!);
        await screen.findByText('3,000');
        const tooltip = container.querySelector('.recharts-tooltip-wrapper') as HTMLElement;
        expect(within(tooltip).getByText('North')).toBeInTheDocument();
        expect(within(tooltip).getByText('75%')).toBeInTheDocument();
        expect(within(tooltip).getByText('revenue')).toBeInTheDocument();
    });

    describe('missing values', () => {
        // Points are keyed by column index; the series carries the name to show.
        const sparse: ResultChartPoint[] = [
            {label: 'Jan', c1: 4},
            {label: 'Feb', c1: 6},
            {label: 'Mar', c1: null},
            {label: 'Apr', c1: 5},
            {label: 'May', c1: 8},
        ];
        const renderPlot = (type: 'bar' | 'line', data: ResultChartPoint[]) =>
            render(
                <ResultChartPlot
                    type={type}
                    data={data}
                    series={[{key: 'c1', name: 'signups', color: '#111111'}]}
                    palette={palette}
                    locale="en"
                    labelFormat={null}
                    animate={false}
                />,
            );

        it('breaks the line at a NULL instead of dipping to 0', () => {
            const {container} = renderPlot('line', sparse);
            const path = container.querySelector('.recharts-line-curve')?.getAttribute('d') ?? '';
            // Two separate segments: Jan-Feb and Apr-May.
            expect(path.match(/M/g)).toHaveLength(2);
            expect(container.querySelectorAll('.recharts-line-dot')).toHaveLength(4);
        });

        it('leaves the bar slot of a NULL empty', () => {
            const {container} = renderPlot('bar', sparse);
            expect(container.querySelectorAll('.recharts-bar-rectangle path')).toHaveLength(4);
        });

        it('marks a value isolated between NULLs when line markers are off', () => {
            const many: ResultChartPoint[] = Array.from({length: 60}, (_, i) => ({
                label: `p${i}`,
                c1: i === 30 ? 7 : i > 30 && i < 33 ? null : i === 29 ? null : i,
            }));
            const {container} = renderPlot('line', many);
            expect(container.querySelectorAll('.recharts-dot')).toHaveLength(1);
        });

        it('shows a NULL as a dash in the tooltip', async () => {
            const {container} = renderPlot('line', sparse);
            const surface = container.querySelector('.recharts-wrapper');
            expect(surface).not.toBeNull();
            // The Mar point sits in the middle of the plot.
            fireEvent.mouseMove(surface!, {clientX: 316, clientY: 150});
            const value = await screen.findByText('—');
            const tooltip = container.querySelector('.recharts-tooltip-wrapper') as HTMLElement;
            expect(within(tooltip).getByText('Mar')).toBeInTheDocument();
            expect(within(tooltip).getByText('signups')).toBeInTheDocument();
            expect(value).toHaveClass('text-muted');
        });
    });
});
