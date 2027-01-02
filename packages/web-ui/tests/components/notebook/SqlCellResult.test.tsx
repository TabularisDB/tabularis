import type {ComponentProps} from 'react';
import {fireEvent, render, screen} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import {SqlCellResult} from '@/components/notebook/SqlCellResult';
import type {QueryResult} from '@/types/editor';
import type {RowCountCheck} from '@/types/notebook';
import {chooseOption} from '../../support/select';

vi.mock('react-i18next', () => {
    const t = (key: string, options?: Record<string, unknown>) =>
        options ? `${key} ${JSON.stringify(options)}` : key;
    return {useTranslation: () => ({t, i18n: {language: 'en-US'}})};
});
vi.mock('@/components/ui/DataGrid', () => ({
    DataGrid: () => <div data-testid="data-grid" />,
}));
vi.mock('@/components/ui/ErrorDisplay', () => ({
    ErrorDisplay: ({error}: {error: string}) => <div data-testid="error">{error}</div>,
}));
vi.mock('@/components/notebook/CellChart', () => ({
    CellChart: () => <div data-testid="chart" />,
}));
vi.mock('@/components/notebook/ResultToolbar', () => ({
    ResultToolbar: () => null,
}));

const oneRow: QueryResult = {columns: ['active_users'], rows: [[1240]], affected_rows: 0};

function makeProps(
    overrides: Partial<ComponentProps<typeof SqlCellResult>> = {},
): ComponentProps<typeof SqlCellResult> {
    return {
        result: oneRow,
        onToggleResultCollapse: vi.fn(),
        onToggleChartVisible: vi.fn(),
        onKpiConfigChange: vi.fn(),
        onToggleKpiVisible: vi.fn(),
        ...overrides,
    };
}

describe('SqlCellResult KPI', () => {
    it('shows the configured value as a large number next to the table', () => {
        render(
            <SqlCellResult
                {...makeProps({kpiConfig: {column: 'active_users', label: 'Active users'}})}
            />,
        );
        expect(screen.getByTestId('data-grid')).toBeInTheDocument();
        const card = screen.getByRole('region', {name: 'Active users'});
        expect(card).toHaveTextContent('1,240');
    });

    it('creates a default configuration when the KPI is first opened', () => {
        const props = makeProps();
        render(<SqlCellResult {...props} />);
        fireEvent.click(screen.getByText('editor.notebook.sectionKpi'));
        expect(props.onKpiConfigChange).toHaveBeenCalledWith({
            column: 'active_users',
            label: 'active_users',
        });
        expect(props.onToggleKpiVisible).toHaveBeenCalledWith(true);
    });

    it('updates only the configuration when settings change', () => {
        const props = makeProps({kpiConfig: {column: 'active_users'}});
        const {rerender} = render(<SqlCellResult {...props} />);
        fireEvent.change(screen.getByLabelText('editor.notebook.kpiDecimals'), {
            target: {value: '2'},
        });
        expect(props.onKpiConfigChange).toHaveBeenLastCalledWith({
            column: 'active_users',
            decimals: 2,
        });
        rerender(<SqlCellResult {...props} kpiConfig={{column: 'active_users', decimals: 2}} />);
        fireEvent.change(screen.getByLabelText('editor.notebook.kpiDecimals'), {
            target: {value: ''},
        });
        expect(props.onKpiConfigChange).toHaveBeenLastCalledWith({
            column: 'active_users',
            decimals: null,
        });
        fireEvent.change(screen.getByLabelText('editor.notebook.kpiPrefix'), {
            target: {value: '$'},
        });
        expect(props.onKpiConfigChange).toHaveBeenLastCalledWith({
            column: 'active_users',
            decimals: 2,
            prefix: '$',
        });
    });

    it('explains a multi-row result instead of showing its first row', () => {
        render(
            <SqlCellResult
                {...makeProps({
                    result: {columns: ['n'], rows: [[1], [2]], affected_rows: 0},
                    kpiConfig: {column: 'n'},
                })}
            />,
        );
        expect(screen.getByRole('status')).toHaveTextContent(
            'editor.notebook.kpiState.multipleRows {"count":2}',
        );
        expect(screen.getByRole('region', {name: 'n'})).not.toHaveTextContent(/^n1$/);
    });

    it('keeps a missing column selectable and explains it', () => {
        render(<SqlCellResult {...makeProps({kpiConfig: {column: 'gone', label: 'Gone'}})} />);
        expect(screen.getByLabelText('editor.notebook.kpiColumn')).toHaveTextContent(
            'editor.notebook.kpiMissingColumnOption',
        );
        expect(screen.getByRole('status')).toHaveTextContent(
            'editor.notebook.kpiState.missingColumn',
        );
    });

    it('shows the error state under the query error', () => {
        render(
            <SqlCellResult
                {...makeProps({result: null, error: 'syntax error', kpiConfig: {column: 'n'}})}
            />,
        );
        expect(screen.getByTestId('error')).toHaveTextContent('syntax error');
        expect(screen.getByRole('status')).toHaveTextContent('editor.notebook.kpiState.error');
    });

    it('shows the absent-output state before the cell has run', () => {
        render(<SqlCellResult {...makeProps({result: null, kpiConfig: {column: 'n'}})} />);
        expect(screen.getByRole('status')).toHaveTextContent('editor.notebook.kpiState.noOutput');
    });

    it('renders nothing new for cells without a KPI that have not run', () => {
        const {container} = render(<SqlCellResult {...makeProps({result: null})} />);
        expect(container).toBeEmptyDOMElement();
    });

    it('hides the KPI when it is toggled off', () => {
        render(
            <SqlCellResult
                {...makeProps({kpiConfig: {column: 'active_users'}, isKpiVisible: false})}
            />,
        );
        expect(screen.queryByRole('region')).not.toBeInTheDocument();
        expect(screen.getByText('editor.notebook.sectionKpi')).toBeInTheDocument();
    });
});

describe('SqlCellResult row count check', () => {
    const C = 'editor.notebook.rowCountCheck';
    const twoRows: QueryResult = {columns: ['id'], rows: [[1], [2]], affected_rows: 0};
    const header = () => screen.getByRole('button', {name: `${C}.section`});
    const badge = () => screen.getByRole('status');

    function renderCheck(overrides: Partial<ComponentProps<typeof SqlCellResult>> = {}) {
        const onRowCountCheckChange = vi.fn();
        const view = render(
            <SqlCellResult
                {...makeProps({
                    result: twoRows,
                    rowCountCheck: {kind: 'zero'},
                    onRowCountCheckChange,
                    ...overrides,
                })}
            />,
        );
        return {onRowCountCheckChange, ...view};
    }

    it('fails with the expected and observed counts and keeps the rows to inspect', () => {
        renderCheck();
        expect(badge()).toHaveTextContent(`${C}.failed {"observed":2,"expected":"0"}`);
        expect(screen.getByTestId('data-grid')).toBeInTheDocument();
    });

    it('reports an SQL error as an error, not as a failed check', () => {
        renderCheck({result: twoRows, error: 'no such table'});
        expect(screen.getByTestId('error')).toHaveTextContent('no such table');
        expect(badge()).toHaveTextContent(`${C}.error`);
        expect(badge()).not.toHaveTextContent(`${C}.failed`);
    });

    it.each([
        ['outdated', {isOutdated: true}],
        ['disabled', {isDisabled: true}],
        ['notRun', {result: null}],
        ['partialInput', {isInputPartial: true}],
    ] as const)('gives no verdict when the output is %s', (state, overrides) => {
        renderCheck(overrides);
        expect(badge()).toHaveTextContent(`${C}.${state}`);
        expect(badge()).not.toHaveTextContent(`${C}.failed`);
    });

    it('updates the badge when a current result returns', () => {
        const {rerender, onRowCountCheckChange} = renderCheck({isOutdated: true});
        expect(badge()).toHaveTextContent(`${C}.outdated`);
        rerender(
            <SqlCellResult
                {...makeProps({
                    result: {...twoRows, rows: []},
                    rowCountCheck: {kind: 'zero'},
                    onRowCountCheckChange,
                })}
            />,
        );
        expect(badge()).toHaveTextContent(`${C}.passed {"observed":0,"expected":"0"}`);
    });

    it('uses the cell dialect for nested block-comment row count verdicts and stays conservative without one', () => {
        const sql = "/* outer /* inner */ don't */ SELECT * FROM t WHERE false";
        const empty: QueryResult = {columns: [], rows: [], affected_rows: 0};

        const {rerender, onRowCountCheckChange} = renderCheck({
            result: empty,
            sql,
            dialect: 'postgres',
        });
        expect(badge()).toHaveTextContent(`${C}.passed {"observed":0,"expected":"0"}`);

        rerender(
            <SqlCellResult
                {...makeProps({
                    result: empty,
                    sql,
                    rowCountCheck: {kind: 'zero'},
                    onRowCountCheckChange,
                })}
            />,
        );
        expect(badge()).toHaveTextContent(`${C}.noResultSet`);
    });

    it('offers the check on a result that has none yet, and shows no badge', () => {
        renderCheck({rowCountCheck: null});
        expect(header()).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
    });

    it('edits only the expectation from the keyboard-reachable section', () => {
        const {onRowCountCheckChange} = renderCheck({rowCountCheck: null});
        fireEvent.click(header());
        expect(header()).toHaveAttribute('aria-expanded', 'true');
        chooseOption(screen.getByLabelText(`${C}.expectation`), `${C}.exactly`);
        expect(onRowCountCheckChange).toHaveBeenLastCalledWith({kind: 'exactly', count: 1});
    });

    it('stays open while the cell runs again', () => {
        const {rerender, onRowCountCheckChange} = renderCheck();
        fireEvent.click(header());
        const props = {
            result: twoRows,
            rowCountCheck: {kind: 'zero'} as const,
            onRowCountCheckChange,
        };
        rerender(<SqlCellResult {...makeProps({...props, isLoading: true})} />);
        rerender(<SqlCellResult {...makeProps(props)} />);
        expect(header()).toHaveAttribute('aria-expanded', 'true');
    });

    describe('when the stored expectation changes', () => {
        function renderControlled(rowCountCheck: RowCountCheck) {
            const onRowCountCheckChange = vi.fn();
            const props = {result: twoRows, onRowCountCheckChange};
            const view = render(<SqlCellResult {...makeProps({...props, rowCountCheck})} />);
            fireEvent.click(header());
            const show = (next: RowCountCheck) =>
                view.rerender(<SqlCellResult {...makeProps({...props, rowCountCheck: next})} />);
            return {onRowCountCheckChange, show};
        }

        it('shows the restored count after an undo', () => {
            const {onRowCountCheckChange, show} = renderControlled({kind: 'exactly', count: 2});
            fireEvent.change(screen.getByLabelText(`${C}.count`), {target: {value: '3'}});
            expect(onRowCountCheckChange).toHaveBeenLastCalledWith({kind: 'exactly', count: 3});
            show({kind: 'exactly', count: 3});
            show({kind: 'exactly', count: 2});
            const count = screen.getByLabelText(`${C}.count`);
            expect(count).toHaveValue(2);
            expect(count).not.toHaveAttribute('aria-invalid', 'true');
        });

        it('drops text typed for an earlier expectation', () => {
            const {onRowCountCheckChange, show} = renderControlled({kind: 'exactly', count: 1});
            fireEvent.change(screen.getByLabelText(`${C}.count`), {target: {value: ''}});
            expect(screen.getByLabelText(`${C}.count`)).toHaveAttribute('aria-invalid', 'true');
            chooseOption(screen.getByLabelText(`${C}.expectation`), `${C}.zero`);
            show({kind: 'zero'});
            chooseOption(screen.getByLabelText(`${C}.expectation`), `${C}.exactly`);
            expect(onRowCountCheckChange).toHaveBeenLastCalledWith({kind: 'exactly', count: 1});
            show({kind: 'exactly', count: 1});
            const count = screen.getByLabelText(`${C}.count`);
            expect(count).toHaveValue(1);
            expect(count).not.toHaveAttribute('aria-invalid', 'true');
        });
    });

    it('stores only a whole count of 0 or more and says when the field is not one', () => {
        const {onRowCountCheckChange} = renderCheck({rowCountCheck: {kind: 'exactly', count: 2}});
        fireEvent.click(header());
        const count = screen.getByLabelText(`${C}.count`);
        fireEvent.change(count, {target: {value: '0'}});
        expect(onRowCountCheckChange).toHaveBeenLastCalledWith({kind: 'exactly', count: 0});
        onRowCountCheckChange.mockClear();
        for (const value of ['', '-1', '1.5']) {
            fireEvent.change(count, {target: {value}});
        }
        expect(onRowCountCheckChange).not.toHaveBeenCalled();
        expect(count).toHaveAttribute('aria-invalid', 'true');
        expect(count).toHaveAccessibleDescription(`${C}.countInvalid {"expected":2}`);
    });
});
