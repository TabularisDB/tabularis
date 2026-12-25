import {describe, it, expect, vi, beforeEach} from 'vitest';
import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import type {VBIChartBuilder} from '@visactor/vbi';
import {ResultPivot} from '@/components/vbi/ResultPivot';
import {ResultEntryContent} from '@/components/ui/ResultEntryContent';
import {resetResultChartStates} from '@/hooks/useResultChartState';
import type {QueryResult, QueryResultEntry, TableColumn} from '@/types/editor';

let capturedBuilder: VBIChartBuilder | null = null;
const renderedBuilderDocs: {destroyed: boolean}[] = [];

vi.mock('@visactor/vbi-component/chart-editor', () => ({
    ChartEditor: ({
        builder,
        theme,
        chartTheme,
        locale,
        defaultMode,
    }: {
        builder?: VBIChartBuilder;
        theme?: string;
        chartTheme?: string;
        locale?: string;
        defaultMode?: string;
    }) => {
        capturedBuilder = builder ?? null;
        if (builder) {
            renderedBuilderDocs.push({destroyed: builder.doc.isDestroyed});
        }
        return (
            <div
                data-testid="mock-vbi-chart-editor"
                data-chart-type={builder?.chartType.getChartType() ?? ''}
                data-theme={theme}
                data-chart-theme={chartTheme}
                data-locale={locale}
                data-default-mode={defaultMode}
            >
                <button type="button" onClick={() => builder?.chartType.changeChartType('column')}>
                    switch-to-column
                </button>
            </div>
        );
    },
}));

vi.mock('@/components/ui/DataGrid', () => ({
    DataGrid: () => <div data-testid="mock-data-grid" />,
}));

vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({
        settings: {columnMaskingEnabled: true, columnMaskingPatterns: ['secret']},
    }),
}));

vi.mock('@/hooks/useTheme', () => ({
    useTheme: () => ({
        currentTheme: {
            id: 'tabularis-dark',
            name: 'Tabularis Dark',
            isPreset: true,
            isReadOnly: true,
            colors: {
                bg: {
                    base: '#0f172a',
                    elevated: '#1e293b',
                    overlay: '#020617',
                    input: '#0f172a',
                    tooltip: '#1e293b',
                },
                surface: {
                    primary: '#0f172a',
                    secondary: '#1e293b',
                    tertiary: '#334155',
                    hover: '#334155',
                    active: '#475569',
                    disabled: '#1e293b',
                },
                text: {
                    primary: '#f8fafc',
                    secondary: '#cbd5e1',
                    muted: '#94a3b8',
                    disabled: '#64748b',
                    accent: '#38bdf8',
                    inverse: '#0f172a',
                },
                accent: {
                    primary: '#38bdf8',
                    secondary: '#818cf8',
                    success: '#4ade80',
                    warning: '#fbbf24',
                    error: '#f87171',
                    info: '#38bdf8',
                },
                border: {
                    subtle: '#1e293b',
                    default: '#334155',
                    strong: '#475569',
                    focus: '#38bdf8',
                },
                semantic: {
                    string: '#4ade80',
                    number: '#38bdf8',
                    boolean: '#c084fc',
                    date: '#fbbf24',
                    null: '#64748b',
                    primaryKey: '#fbbf24',
                    foreignKey: '#38bdf8',
                    index: '#818cf8',
                    connectionActive: '#4ade80',
                    connectionInactive: '#64748b',
                    modified: '#fbbf24',
                    deleted: '#f87171',
                    new: '#4ade80',
                },
            },
            typography: {
                fontFamily: {base: 'Inter', mono: 'monospace'},
                fontSize: {xs: '11px', sm: '12px', base: '14px', lg: '16px', xl: '18px'},
            },
            layout: {
                borderRadius: {sm: '4px', base: '6px', lg: '8px', xl: '12px'},
                spacing: {xs: '4px', sm: '8px', base: '12px', lg: '16px', xl: '24px'},
            },
            monacoTheme: {base: 'vs-dark', inherit: true},
        },
    }),
}));

vi.mock('@/hooks/useChartPalette', () => ({
    useChartPalette: () => ({
        series: ['#38bdf8', '#4ade80', '#fbbf24', '#f87171'],
        categorical: ['#38bdf8', '#4ade80', '#fbbf24', '#f87171'],
        grid: '#1e293b',
        tick: '#94a3b8',
        axis: '#334155',
        surface: '#0f172a',
        cursor: '#334155',
        tooltipBackground: '#1e293b',
        tooltipBorder: '#334155',
        tooltipText: '#f8fafc',
        radius: '6px',
        barRadius: 4,
    }),
    chartTooltipStyle: () => ({}),
}));

const sampleResult: QueryResult = {
    columns: ['region', 'month', 'sales', 'secret_token'],
    rows: [
        ['North', '2026-01', 120, 'tok-1'],
        ['North', '2026-02', 180, 'tok-2'],
        ['South', '2026-01', 90, 'tok-3'],
    ],
    affected_rows: 0,
};

describe('ResultPivot', () => {
    beforeEach(() => {
        capturedBuilder = null;
        renderedBuilderDocs.length = 0;
        resetResultChartStates();
    });

    it('mounts ChartEditor with PivotTable builder, host theme tokens, masked exclusion, and snapshot sync', async () => {
        const onSnapshotChange = vi.fn();
        render(
            <ResultPivot
                result={sampleResult}
                snapshot={null}
                onSnapshotChange={onSnapshotChange}
            />,
        );

        const editor = await screen.findByTestId('mock-vbi-chart-editor');
        expect(editor).toHaveAttribute('data-chart-type', 'pivotTable');
        expect(editor).toHaveAttribute('data-theme', 'dark');
        expect(editor).toHaveAttribute('data-chart-theme', 'tabularis-tabularis-dark-dark');
        expect(editor).toHaveAttribute('data-locale', 'en-US');
        expect(editor).toHaveAttribute('data-default-mode', 'edit');

        expect(screen.getByText('editor.resultPivot.maskedExcluded')).toBeInTheDocument();

        expect(capturedBuilder).not.toBeNull();
        const schema = await capturedBuilder!.getSchema();
        expect(schema.map((col) => col.name)).toEqual(['region', 'month', 'sales']);

        fireEvent.click(screen.getByRole('button', {name: 'switch-to-column'}));
        expect(onSnapshotChange).toHaveBeenCalled();
        expect(capturedBuilder!.chartType.getChartType()).toBe('column');

        fireEvent.click(screen.getByRole('button', {name: 'editor.resultPivot.reset'}));
        expect(capturedBuilder!.chartType.getChartType()).toBe('pivotTable');
    });

    it('surfaces native Load all rows action when result has more pages and forwards SQL columnMetadata to builder schema', async () => {
        const paginatedResult: QueryResult = {
            columns: ['code', 'amount'],
            rows: [['42', null]],
            affected_rows: 0,
            pagination: {page: 1, page_size: 100, total_rows: 500, has_more: true},
        };
        const columnMetadata: TableColumn[] = [
            {
                name: 'code',
                data_type: 'varchar(16)',
                is_pk: false,
                is_nullable: false,
                is_auto_increment: false,
            },
            {
                name: 'amount',
                data_type: 'decimal(12,2)',
                is_pk: false,
                is_nullable: true,
                is_auto_increment: false,
            },
        ];
        const onLoadAllRows = vi.fn();

        render(
            <ResultPivot
                result={paginatedResult}
                snapshot={null}
                onSnapshotChange={vi.fn()}
                columnMetadata={columnMetadata}
                onLoadAllRows={onLoadAllRows}
            />,
        );

        await screen.findByTestId('mock-vbi-chart-editor');
        const schema = await capturedBuilder!.getSchema();
        // Native SQL schema keeps VARCHAR '42' as string and all-NULL DECIMAL as number
        expect(schema).toEqual([
            {name: 'code', type: 'string'},
            {name: 'amount', type: 'number'},
        ]);

        const loadAllBtn = screen.getByRole('button', {name: 'editor.resultPivot.loadAllRows'});
        fireEvent.click(loadAllBtn);
        expect(onLoadAllRows).toHaveBeenCalledTimes(1);
    });

    it('never passes a destroyed builder across valid -> unavailable -> valid transitions', async () => {
        const emptyResult: QueryResult = {columns: [], rows: [], affected_rows: 0};
        const secondResult: QueryResult = {
            columns: ['region', 'month', 'sales'],
            rows: [['East', '2026-03', 300]],
            affected_rows: 0,
        };

        const {rerender} = render(
            <ResultPivot result={sampleResult} snapshot={null} onSnapshotChange={vi.fn()} />,
        );
        await screen.findByTestId('mock-vbi-chart-editor');
        const firstBuilder = capturedBuilder!;
        expect(firstBuilder.doc.isDestroyed).toBe(false);

        // Transition to empty/unavailable tears down the first builder
        rerender(<ResultPivot result={emptyResult} snapshot={null} onSnapshotChange={vi.fn()} />);
        expect(screen.getByText('editor.resultPivot.emptyNoRowsTitle')).toBeInTheDocument();
        expect(firstBuilder.doc.isDestroyed).toBe(true);

        // Returning to a valid result must NEVER hand the destroyed firstBuilder to ChartEditor
        rerender(<ResultPivot result={secondResult} snapshot={null} onSnapshotChange={vi.fn()} />);
        await screen.findByTestId('mock-vbi-chart-editor');
        expect(capturedBuilder).not.toBe(firstBuilder);
        expect(renderedBuilderDocs.every((entry) => !entry.destroyed)).toBe(true);
    });

    it('falls back cleanly to default PivotTable when given a malformed snapshot', async () => {
        const malformedSnapshot = {
            dsl: {
                chartType: 12345,
                dimensions: [{id: 'd1', field: 'region', alias: 'region', encoding: 'invalid'}],
                measures: [],
            },
            columns: sampleResult.columns,
        } as unknown as Parameters<typeof ResultPivot>[0]['snapshot'];

        render(
            <ResultPivot
                result={sampleResult}
                snapshot={malformedSnapshot}
                onSnapshotChange={vi.fn()}
            />,
        );

        const editor = await screen.findByTestId('mock-vbi-chart-editor');
        expect(editor).toHaveAttribute('data-chart-type', 'pivotTable');
    });

    it('shows empty state when all columns are masked', () => {
        const allMaskedResult: QueryResult = {
            columns: ['secret_key'],
            rows: [['hidden']],
            affected_rows: 0,
        };
        const onShowGrid = vi.fn();
        render(
            <ResultPivot
                result={allMaskedResult}
                snapshot={null}
                onSnapshotChange={vi.fn()}
                onShowGrid={onShowGrid}
            />,
        );

        expect(screen.getByText('editor.resultPivot.emptyAllMaskedTitle')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'editor.resultChart.showGrid'}));
        expect(onShowGrid).toHaveBeenCalledTimes(1);
    });

    it('switches cleanly between Grid and Pivot in ResultEntryContent and preserves pivot state', async () => {
        const entry: QueryResultEntry = {
            id: 'entry-pivot-1',
            queryIndex: 0,
            query: 'SELECT region, month, sales FROM orders',
            isLoading: false,
            error: '',
            executionTime: 12,
            page: 1,
            activeTable: null,
            pkColumns: null,
            result: sampleResult,
        };

        render(
            <ResultEntryContent
                entry={entry}
                connectionId="conn-1"
                copyFormat="csv"
                csvDelimiter=","
                csvIncludeHeaders={true}
                onPageChange={vi.fn()}
                allowChart
            />,
        );

        expect(screen.getByTestId('mock-data-grid')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', {name: 'editor.resultPivot.viewPivot'}));
        await waitFor(() => {
            expect(screen.getByTestId('mock-vbi-chart-editor')).toBeInTheDocument();
        });
        expect(screen.queryByTestId('mock-data-grid')).not.toBeInTheDocument();

        // Mutate chart type inside Pivot, switch back to Grid, then return to Pivot
        fireEvent.click(screen.getByRole('button', {name: 'switch-to-column'}));
        expect(capturedBuilder!.chartType.getChartType()).toBe('column');

        fireEvent.click(screen.getByRole('button', {name: 'editor.resultChart.viewGrid'}));
        expect(screen.getByTestId('mock-data-grid')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', {name: 'editor.resultPivot.viewPivot'}));
        const restoredEditor = await screen.findByTestId('mock-vbi-chart-editor');
        expect(restoredEditor).toHaveAttribute('data-chart-type', 'column');
    });

    it('keeps Pivot snapshots and view choices isolated across multi-result entries', async () => {
        const resultA: QueryResult = {
            columns: ['region', 'month', 'sales'],
            rows: [['North', '2026-01', 120]],
            affected_rows: 0,
        };
        const resultB: QueryResult = {
            columns: ['team', 'quarter', 'revenue'],
            rows: [['Core', 'Q1', 500]],
            affected_rows: 0,
        };
        const makeEntry = (id: string, result: QueryResult): QueryResultEntry => ({
            id,
            queryIndex: 0,
            query: 'SELECT *',
            isLoading: false,
            error: '',
            executionTime: 10,
            page: 1,
            activeTable: null,
            pkColumns: null,
            result,
        });

        const {rerender} = render(
            <ResultEntryContent
                entry={makeEntry('multi-a', resultA)}
                connectionId="conn-1"
                copyFormat="csv"
                csvDelimiter=","
                csvIncludeHeaders={true}
                onPageChange={vi.fn()}
                allowChart
            />,
        );

        fireEvent.click(screen.getByRole('button', {name: 'editor.resultPivot.viewPivot'}));
        await screen.findByTestId('mock-vbi-chart-editor');
        fireEvent.click(screen.getByRole('button', {name: 'switch-to-column'}));

        // Switching to a second result entry starts on Grid, and switching it to Pivot starts on pivotTable
        rerender(
            <ResultEntryContent
                entry={makeEntry('multi-b', resultB)}
                connectionId="conn-1"
                copyFormat="csv"
                csvDelimiter=","
                csvIncludeHeaders={true}
                onPageChange={vi.fn()}
                allowChart
            />,
        );
        expect(screen.getByTestId('mock-data-grid')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'editor.resultPivot.viewPivot'}));
        expect(await screen.findByTestId('mock-vbi-chart-editor')).toHaveAttribute(
            'data-chart-type',
            'pivotTable',
        );

        // Returning to entry A restores its column snapshot without leaking entry B's state
        rerender(
            <ResultEntryContent
                entry={makeEntry('multi-a', resultA)}
                connectionId="conn-1"
                copyFormat="csv"
                csvDelimiter=","
                csvIncludeHeaders={true}
                onPageChange={vi.fn()}
                allowChart
            />,
        );
        await waitFor(() => {
            expect(screen.getByTestId('mock-vbi-chart-editor')).toHaveAttribute(
                'data-chart-type',
                'column',
            );
        });
    });

    it('marks the pivot surface aria-busy while refreshing', async () => {
        const {container} = render(
            <ResultPivot
                result={sampleResult}
                snapshot={null}
                onSnapshotChange={vi.fn()}
                isRefreshing
            />,
        );
        await screen.findByTestId('mock-vbi-chart-editor');
        expect(container.firstElementChild).toHaveAttribute('aria-busy', 'true');
    });
});
