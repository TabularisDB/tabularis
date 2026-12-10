import {registerActivePlatformCapabilities} from '../../../src/platform/activeCapabilities';
import type {PlatformCapabilities} from '../../../src/platform/capabilities';
import {describe, it, expect, vi, beforeEach, afterEach} from 'vitest';
import {render, screen, fireEvent, waitFor, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {filterHistoryKey, recordFilterHistory} from '@/utils/filterHistory';
import {TableToolbar} from '../../../src/components/ui/TableToolbar';
import {useDatabase} from '../../../src/hooks/useDatabase';
import {renderWithSlotProbe} from '../../fixtures/pluginSlotProbe';
import {chooseOption, openSelect, selectTriggers} from '../../support/select';
import {AUTO_REFRESH_INTERVALS} from '../../../src/utils/autoRefresh';
import {
    getPluginProbeFrames,
    getPluginProbeFrameModules,
    pluginSlotProbeContexts,
    resetPluginSlotProbe,
} from '../../fixtures/pluginSlotProbeTransport';

vi.mock('../../../src/plugins/sandbox/connectFrame', async () => {
    const actual = await vi.importActual<
        typeof import('../../../src/plugins/sandbox/connectFrame')
    >('../../../src/plugins/sandbox/connectFrame');
    const transport = await import('../../fixtures/pluginSlotProbeTransport');
    return {
        ...actual,
        connectFrame: transport.connectFrameMock,
        pluginFrameUrl: transport.pluginFrameUrlMock,
    };
});

registerActivePlatformCapabilities({
    pluginFrameBaseUrl: () => '/api/v1/sandbox/plugins/',
} as unknown as PlatformCapabilities);

vi.mock('../../../src/hooks/useDatabase', () => ({
    useDatabase: vi.fn(),
}));

describe('TableToolbar', () => {
    const mockOnUpdate = vi.fn();
    const defaultProps = {
        placeholderColumn: 'id',
        placeholderSort: 'created_at',
        defaultLimit: 100,
        onUpdate: mockOnUpdate,
    };

    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(useDatabase).mockReturnValue({
            activeDriver: null,
        } as ReturnType<typeof useDatabase>);
    });

    afterEach(() => localStorage.clear());

    it('renders with default state', () => {
        render(<TableToolbar {...defaultProps} />);

        expect(screen.getByText('WHERE')).toBeInTheDocument();
        expect(screen.getByText('ORDER BY')).toBeInTheDocument();
        expect(screen.getByText('LIMIT')).toBeInTheDocument();
    });

    it('searches and recalls a WHERE clause without applying it until Enter', async () => {
        const user = userEvent.setup();
        const scope = filterHistoryKey('test', null, null, 'orders');
        render(<TableToolbar {...defaultProps} filterHistoryScope={scope} />);
        const trigger = screen.getByRole('button', {name: 'toolbar.history.where'});
        await user.click(trigger);
        expect(screen.getByRole('status')).toHaveTextContent('toolbar.history.whereEmpty');
        await user.keyboard('{Escape}');

        recordFilterHistory(scope, 'where', 'id > 5');
        recordFilterHistory(scope, 'where', "status = 'active'");
        await user.click(trigger);
        const list = within(screen.getByRole('listbox', {name: 'toolbar.history.where'}));
        const search = screen.getByRole('combobox', {name: 'toolbar.history.search'});
        expect(search).toHaveFocus();
        expect(fireEvent.keyDown(search, {key: 'Enter', isComposing: true})).toBe(true);
        expect(search).toHaveFocus();
        await user.type(search, 'xyz');
        expect(screen.getByRole('status')).toHaveTextContent('toolbar.history.whereNoMatches');
        await user.clear(search);
        await user.type(search, 'ID');
        expect(list.queryByRole('option', {name: "status = 'active'"})).toBeNull();
        await user.click(list.getByRole('option', {name: 'id > 5'}));

        const input = screen.getByPlaceholderText("id > 5 AND status = 'active'");
        expect(input).toHaveValue('id > 5');
        expect(input).toHaveFocus();
        expect(mockOnUpdate).not.toHaveBeenCalled();
        await user.keyboard('{Enter}');
        expect(mockOnUpdate).toHaveBeenCalledWith('id > 5', '', undefined);
    });

    it('clears ORDER BY history without clearing the current input', async () => {
        const user = userEvent.setup();
        const scope = filterHistoryKey('test', null, null, 'customers');
        recordFilterHistory(scope, 'sort', 'name ASC');
        render(<TableToolbar {...defaultProps} initialSort="id DESC" filterHistoryScope={scope} />);

        const trigger = screen.getByRole('button', {name: 'toolbar.history.sort'});
        await user.click(trigger);
        const listbox = screen.getByRole('listbox', {name: 'toolbar.history.sort'});
        expect(within(listbox).getByRole('option', {name: 'name ASC'})).toBeInTheDocument();
        const search = () => screen.getByRole('combobox', {name: 'toolbar.history.search'});
        await user.type(search(), 'xyz');
        expect(screen.getByRole('status')).toHaveTextContent('toolbar.history.sortNoMatches');
        expect(fireEvent.keyDown(search(), {key: 'Escape', isComposing: true})).toBe(true);
        expect(search()).toHaveFocus();
        expect(search()).toHaveValue('xyz');
        await user.keyboard('{Escape}');
        expect(trigger).toHaveFocus();
        expect(
            screen.queryByRole('listbox', {name: 'toolbar.history.sort'}),
        ).not.toBeInTheDocument();
        await user.keyboard('{Enter}');
        await user.tab();
        expect(screen.getByRole('listbox', {name: 'toolbar.history.sort'})).toHaveFocus();
        await user.tab({shift: true});
        expect(search()).toHaveFocus();
        await user.tab();
        await user.tab();
        expect(screen.getByRole('button', {name: 'toolbar.history.clear'})).toHaveFocus();
        await user.keyboard('{Enter}');
        expect(screen.getByRole('status')).toHaveTextContent('toolbar.history.sortEmpty');
        expect(search()).toHaveFocus();
        await user.tab();
        const sortInput = screen.getByPlaceholderText('created_at DESC');
        expect(sortInput).toHaveFocus();
        expect(sortInput).toHaveValue('id DESC');
        expect(mockOnUpdate).not.toHaveBeenCalled();
    });

    it('navigates the history list with arrows, Home, End, and typeahead before picking a draft', async () => {
        const user = userEvent.setup();
        const scope = filterHistoryKey('test', null, null, 'products');
        recordFilterHistory(scope, 'sort', 'id ASC');
        recordFilterHistory(scope, 'sort', 'price DESC');
        recordFilterHistory(scope, 'sort', 'name ASC');
        render(<TableToolbar {...defaultProps} filterHistoryScope={scope} />);

        await user.click(screen.getByRole('button', {name: 'toolbar.history.sort'}));
        const listbox = screen.getByRole('listbox', {name: 'toolbar.history.sort'});
        await user.keyboard('{ArrowDown}');
        await user.tab();
        const activeOption = () =>
            document.getElementById(listbox.getAttribute('aria-activedescendant') ?? '');
        expect(listbox).toHaveFocus();
        expect(listbox).toHaveClass(
            'm-1',
            'focus-visible:outline',
            'focus-visible:outline-2',
            'focus-visible:outline-offset-2',
            'focus-visible:outline-focus',
        );
        expect(activeOption()).toHaveTextContent('price DESC');
        await user.keyboard('{End}');
        expect(activeOption()).toHaveTextContent('id ASC');
        await user.keyboard('{Home}');
        expect(activeOption()).toHaveTextContent('name ASC');
        await user.keyboard('p');
        expect(activeOption()).toHaveTextContent('price DESC');
        await user.keyboard('{Enter}');
        expect(screen.getByPlaceholderText('created_at DESC')).toHaveValue('price DESC');
        expect(mockOnUpdate).not.toHaveBeenCalled();
    });

    it('starts with a fresh typeahead buffer when history is reopened', () => {
        vi.useFakeTimers();
        try {
            const scope = filterHistoryKey('test', null, null, 'invoices');
            recordFilterHistory(scope, 'sort', 'price DESC');
            recordFilterHistory(scope, 'sort', 'id ASC');
            render(<TableToolbar {...defaultProps} filterHistoryScope={scope} />);

            const trigger = screen.getByRole('button', {name: 'toolbar.history.sort'});
            fireEvent.click(trigger);
            const listbox = () => screen.getByRole('listbox', {name: 'toolbar.history.sort'});
            listbox().focus();
            fireEvent.keyDown(listbox(), {key: 'p'});
            expect(
                document.getElementById(listbox().getAttribute('aria-activedescendant') ?? ''),
            ).toHaveTextContent('price DESC');
            fireEvent.keyDown(listbox(), {key: 'Escape'});
            expect(trigger).toHaveFocus();

            fireEvent.click(trigger);
            listbox().focus();
            fireEvent.keyDown(listbox(), {key: ' '});
            expect(screen.getByPlaceholderText('created_at DESC')).toHaveValue('id ASC');
            expect(mockOnUpdate).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it('displays full history clauses that differ only at the end', async () => {
        const user = userEvent.setup();
        const scope = filterHistoryKey('test', null, null, 'accounts');
        const prefix = "account_status = 'active' AND last_login_at IS NOT NULL AND region = ";
        const clauses = [`${prefix}'North America'`, `${prefix}'South America'`];
        for (const clause of clauses) {
            recordFilterHistory(scope, 'where', clause);
        }
        render(<TableToolbar {...defaultProps} filterHistoryScope={scope} />);

        await user.click(screen.getByRole('button', {name: 'toolbar.history.where'}));
        const listbox = within(screen.getByRole('listbox', {name: 'toolbar.history.where'}));
        for (const clause of clauses) {
            const option = listbox.getByRole('option', {name: clause});
            const label = within(option).getByText(clause);
            expect(label).toHaveClass('whitespace-pre-wrap', 'wrap-anywhere');
            expect(label).not.toHaveClass('line-clamp-2');
        }
    });

    it('exposes a controlled, labeled refresh interval beside manual refresh', () => {
        const onChange = vi.fn();
        const onRefresh = vi.fn();
        const {rerender} = render(
            <TableToolbar
                {...defaultProps}
                autoRefreshIntervalMs={10000}
                onAutoRefreshChange={onChange}
                onRefresh={onRefresh}
            />,
        );
        const select = screen.getByRole('button', {name: 'toolbar.autoRefresh.label'});
        const selectedInterval = () => {
            openSelect(select);
            const options = screen.getAllByRole('option');
            const index = options.findIndex(
                (option) => option.getAttribute('aria-selected') === 'true',
            );
            fireEvent.keyDown(screen.getByRole('listbox'), {key: 'Escape'});
            return {count: options.length, interval: AUTO_REFRESH_INTERVALS[index]};
        };
        expect(selectedInterval()).toEqual({count: 5, interval: 10000});
        openSelect(select);
        fireEvent.click(screen.getAllByRole('option')[AUTO_REFRESH_INTERVALS.indexOf(5000)]);
        expect(onChange).toHaveBeenCalledWith(5000);
        // Controlled: the value only moves when the parent passes a new interval.
        expect(selectedInterval().interval).toBe(10000);
        fireEvent.click(screen.getByRole('button', {name: 'toolbar.autoRefresh.refresh'}));
        expect(onRefresh).toHaveBeenCalledOnce();
        rerender(
            <TableToolbar
                {...defaultProps}
                autoRefreshIntervalMs={5000}
                onAutoRefreshChange={onChange}
                onRefresh={onRefresh}
                autoRefreshPaused
                refreshDisabled
            />,
        );
        expect(selectedInterval().interval).toBe(5000);
        expect(screen.getByRole('status')).toHaveTextContent('toolbar.autoRefresh.paused');
        expect(screen.getByRole('button', {name: 'toolbar.autoRefresh.refresh'})).toBeDisabled();
    });

    it('keeps the auto-refresh live region mounted and names the pause reason', () => {
        const props = {
            ...defaultProps,
            onAutoRefreshChange: vi.fn(),
            onRefresh: vi.fn(),
            autoRefreshIntervalMs: 5000 as const,
        };
        const {rerender} = render(<TableToolbar {...props} />);
        const status = screen.getByRole('status');
        expect(status).toHaveTextContent('');
        rerender(<TableToolbar {...props} autoRefreshPaused autoRefreshPausedReason="selection" />);
        expect(screen.getByRole('status')).toBe(status);
        expect(status).toHaveTextContent('toolbar.autoRefresh.pausedSelection');
        rerender(<TableToolbar {...props} autoRefreshPaused autoRefreshPausedReason="editing" />);
        expect(status).toHaveTextContent('toolbar.autoRefresh.paused');
    });

    it('renders a single refresh button and marks a non-Off interval as active', () => {
        const props = {...defaultProps, onAutoRefreshChange: vi.fn(), onRefresh: vi.fn()};
        const {rerender} = render(<TableToolbar {...props} autoRefreshIntervalMs={0} />);
        expect(screen.getAllByRole('button', {name: 'toolbar.autoRefresh.refresh'})).toHaveLength(
            1,
        );
        const select = screen.getByRole('button', {name: 'toolbar.autoRefresh.label'});
        expect(select).not.toHaveAttribute('data-active');
        expect(select).toHaveClass('border-default', 'text-secondary');

        rerender(<TableToolbar {...props} autoRefreshIntervalMs={30000} />);
        expect(select).toHaveAttribute('data-active', 'true');
        expect(select).toHaveClass('border-accent-primary/50', 'text-accent');
        expect(select).not.toHaveClass('border-default');
        expect(screen.getByRole('button', {name: 'toolbar.autoRefresh.refresh'})).toHaveClass(
            'text-accent',
        );

        rerender(<TableToolbar {...props} autoRefreshIntervalMs={0} />);
        expect(select).not.toHaveAttribute('data-active');
        expect(screen.getByRole('button', {name: 'toolbar.autoRefresh.refresh'})).toHaveClass(
            'text-muted',
        );
    });

    it('omits the refresh controls when auto-refresh is not wired', () => {
        render(<TableToolbar {...defaultProps} />);
        expect(screen.queryByRole('button', {name: 'toolbar.autoRefresh.refresh'})).toBeNull();
        expect(screen.queryByRole('button', {name: 'toolbar.autoRefresh.label'})).toBeNull();
    });

    it('renders with initial values', () => {
        render(
            <TableToolbar
                {...defaultProps}
                initialFilter="id > 5"
                initialSort="name ASC"
                initialLimit={50}
            />,
        );

        expect(screen.getByDisplayValue('id > 5')).toBeInTheDocument();
        expect(screen.getByDisplayValue('name ASC')).toBeInTheDocument();
        expect(screen.getByDisplayValue('50')).toBeInTheDocument();
    });

    it('shows placeholders correctly', () => {
        render(<TableToolbar {...defaultProps} />);

        const whereInput = screen.getByPlaceholderText("id > 5 AND status = 'active'");
        const orderInput = screen.getByPlaceholderText('created_at DESC');

        expect(whereInput).toBeInTheDocument();
        expect(orderInput).toBeInTheDocument();
    });

    it('updates filter input on change', () => {
        render(<TableToolbar {...defaultProps} />);

        const filterInput = screen.getByPlaceholderText("id > 5 AND status = 'active'");
        fireEvent.change(filterInput, {target: {value: "status = 'active'"}});

        expect(filterInput).toHaveValue("status = 'active'");
    });

    it('updates sort input on change', () => {
        render(<TableToolbar {...defaultProps} />);

        const sortInput = screen.getByPlaceholderText('created_at DESC');
        fireEvent.change(sortInput, {target: {value: 'name ASC'}});

        expect(sortInput).toHaveValue('name ASC');
    });

    it('updates limit input on change', () => {
        render(<TableToolbar {...defaultProps} />);

        const limitInput = screen.getByPlaceholderText('100');
        fireEvent.change(limitInput, {target: {value: '50'}});

        expect(limitInput).toHaveValue(50);
    });

    it('calls onUpdate when pressing Enter in filter input', () => {
        render(<TableToolbar {...defaultProps} />);

        const filterInput = screen.getByPlaceholderText("id > 5 AND status = 'active'");
        fireEvent.change(filterInput, {target: {value: 'id > 10'}});
        fireEvent.keyDown(filterInput, {key: 'Enter'});

        expect(mockOnUpdate).toHaveBeenCalledWith('id > 10', '', undefined);
    });

    it('calls onUpdate when pressing Enter in sort input', () => {
        render(<TableToolbar {...defaultProps} />);

        const sortInput = screen.getByPlaceholderText('created_at DESC');
        fireEvent.change(sortInput, {target: {value: 'name DESC'}});
        fireEvent.keyDown(sortInput, {key: 'Enter'});

        expect(mockOnUpdate).toHaveBeenCalledWith('', 'name DESC', undefined);
    });

    it('quotes sort column on commit for postgres driver', () => {
        vi.mocked(useDatabase).mockReturnValue({
            activeDriver: 'postgres',
        } as ReturnType<typeof useDatabase>);

        render(<TableToolbar {...defaultProps} />);

        const sortInput = screen.getByPlaceholderText('created_at DESC');
        fireEvent.change(sortInput, {target: {value: 'Status DESC'}});
        fireEvent.keyDown(sortInput, {key: 'Enter'});

        expect(mockOnUpdate).toHaveBeenCalledWith('', '"Status" DESC', undefined);
    });

    it('calls onUpdate when pressing Enter in limit input', () => {
        render(<TableToolbar {...defaultProps} />);

        const limitInput = screen.getByPlaceholderText('100');
        fireEvent.change(limitInput, {target: {value: '25'}});
        fireEvent.keyDown(limitInput, {key: 'Enter'});

        expect(mockOnUpdate).toHaveBeenCalledWith('', '', 25);
    });

    it('calls onUpdate on blur', () => {
        render(<TableToolbar {...defaultProps} />);

        const filterInput = screen.getByPlaceholderText("id > 5 AND status = 'active'");
        fireEvent.change(filterInput, {target: {value: 'status = 1'}});
        fireEvent.blur(filterInput);

        expect(mockOnUpdate).toHaveBeenCalledWith('status = 1', '', undefined);
    });

    it('does not call onUpdate when values have not changed', () => {
        render(<TableToolbar {...defaultProps} initialFilter="existing filter" />);

        const filterInput = screen.getByDisplayValue('existing filter');
        fireEvent.blur(filterInput);

        expect(mockOnUpdate).not.toHaveBeenCalled();
    });

    it('does not call onUpdate on sort blur when clause only differs by postgres quoting', () => {
        vi.mocked(useDatabase).mockReturnValue({
            activeDriver: 'postgres',
        } as ReturnType<typeof useDatabase>);

        render(<TableToolbar {...defaultProps} initialSort="Status DESC" />);

        const sortInput = screen.getByDisplayValue('Status DESC');
        fireEvent.blur(sortInput);

        expect(mockOnUpdate).not.toHaveBeenCalled();
    });

    it('resets component when key changes', () => {
        const {rerender} = render(
            <TableToolbar
                {...defaultProps}
                initialFilter="filter1"
                initialSort="sort1"
                initialLimit={50}
            />,
        );

        expect(screen.getByDisplayValue('filter1')).toBeInTheDocument();

        // Rerender with different key (simulated by changing initial values)
        rerender(
            <TableToolbar
                {...defaultProps}
                initialFilter="filter2"
                initialSort="sort2"
                initialLimit={100}
            />,
        );

        expect(screen.getByDisplayValue('filter2')).toBeInTheDocument();
        expect(screen.getByDisplayValue('sort2')).toBeInTheDocument();
        expect(screen.getByDisplayValue('100')).toBeInTheDocument();
    });

    it('handles limit input clearing', () => {
        render(<TableToolbar {...defaultProps} initialLimit={50} />);

        // Clear the limit input
        const limitInput = screen.getByDisplayValue('50');
        fireEvent.change(limitInput, {target: {value: ''}});
        fireEvent.keyDown(limitInput, {key: 'Enter'});

        // When cleared, onUpdate should be called with undefined
        expect(mockOnUpdate).toHaveBeenCalledWith('', '', undefined);
    });

    it('has correct CSS classes on container', () => {
        const {container} = render(<TableToolbar {...defaultProps} />);

        // The outer wrapper is relative-positioned; the actual toolbar bar is the first child of it
        const wrapper = container.firstChild as HTMLElement;
        const toolbar = wrapper.firstChild as HTMLElement;
        expect(toolbar).toHaveClass('h-10');
        expect(toolbar).toHaveClass('bg-elevated');
        expect(toolbar).toHaveClass('border-y');
        expect(toolbar).toHaveClass('border-default');
    });

    it('renders three input sections', () => {
        render(<TableToolbar {...defaultProps} />);

        const sections = screen.getAllByText(/WHERE|ORDER BY|LIMIT/);
        expect(sections).toHaveLength(3);
    });

    it('limit input accepts only numbers', () => {
        render(<TableToolbar {...defaultProps} />);

        const limitInput = screen.getByPlaceholderText('100');
        expect(limitInput).toHaveAttribute('type', 'number');
    });

    it('handles initialLimit of 0 correctly', () => {
        render(<TableToolbar {...defaultProps} initialLimit={0} />);

        const limitInput = screen.getByPlaceholderText('100');
        // When initialLimit is 0 or undefined, the input shows empty string
        expect(limitInput).toHaveValue(null); // Empty number input has null value
    });

    it('updates all fields and commits on Enter in any field', () => {
        render(<TableToolbar {...defaultProps} />);

        const filterInput = screen.getByPlaceholderText("id > 5 AND status = 'active'");
        const sortInput = screen.getByPlaceholderText('created_at DESC');
        const limitInput = screen.getByPlaceholderText('100');

        fireEvent.change(filterInput, {target: {value: 'id = 1'}});
        fireEvent.change(sortInput, {target: {value: 'id ASC'}});
        fireEvent.change(limitInput, {target: {value: '10'}});

        fireEvent.keyDown(filterInput, {key: 'Enter'});

        expect(mockOnUpdate).toHaveBeenCalledWith('id = 1', 'id ASC', 10);
    });

    describe('filter panel', () => {
        const panelProps = {
            ...defaultProps,
            columnMetadata: [
                {
                    name: 'id',
                    data_type: 'int',
                    is_pk: true,
                    is_nullable: false,
                    is_auto_increment: true,
                },
            ],
        };
        const openPanel = () => {
            fireEvent.click(screen.getByTitle('toolbar.toggleFilterPanel'));
            // the WHERE input is hidden while the panel is open
            expect(screen.queryByText('WHERE')).not.toBeInTheDocument();
        };

        it('stays open when clicking outside of it', () => {
            render(
                <div>
                    <TableToolbar {...panelProps} />
                    <div data-testid="grid">grid</div>
                </div>,
            );
            openPanel();

            fireEvent.mouseDown(screen.getByTestId('grid'));
            fireEvent.click(screen.getByTestId('grid'));

            expect(screen.queryByText('WHERE')).not.toBeInTheDocument();
        });

        describe('value picker', () => {
            const pickerProps = {
                ...defaultProps,
                columnMetadata: [
                    {
                        name: 'status',
                        data_type: 'varchar(20)',
                        is_pk: false,
                        is_nullable: true,
                        is_auto_increment: false,
                    },
                    {
                        name: 'qty',
                        data_type: 'integer',
                        is_pk: false,
                        is_nullable: true,
                        is_auto_increment: false,
                    },
                ],
                tableName: 'orders',
                tableSchema: 'public',
            };

            beforeEach(() => {
                vi.mocked(useDatabase).mockReturnValue({
                    activeDriver: 'postgres',
                    activeCapabilities: null,
                } as unknown as ReturnType<typeof useDatabase>);
            });

            it('is not offered without a query runner', () => {
                render(<TableToolbar {...pickerProps} />);
                openPanel();
                expect(
                    screen.queryByRole('button', {name: 'toolbar.valuePicker.open'}),
                ).not.toBeInTheDocument();
            });

            it('counts values for the row column, narrowed by the other rows when matching all', async () => {
                const onRunQuery = vi
                    .fn()
                    .mockResolvedValue({columns: ['status', 'count'], rows: [['open', 3]]});
                render(<TableToolbar {...pickerProps} onRunQuery={onRunQuery} />);
                openPanel();
                // second row: qty > 5
                fireEvent.click(screen.getByText('toolbar.addFilter'));
                const selects = selectTriggers();
                chooseOption(selects[selects.length - 2], 'qty');
                chooseOption(selects[selects.length - 1], '>');
                const valueInputs = screen.getAllByPlaceholderText('toolbar.valuePlaceholder');
                fireEvent.change(valueInputs[1], {target: {value: '5'}});

                fireEvent.click(
                    screen.getAllByRole('button', {name: 'toolbar.valuePicker.open'})[0],
                );
                expect(await screen.findByRole('checkbox', {name: /open/})).toBeInTheDocument();
                expect(onRunQuery).toHaveBeenCalledWith(
                    'SELECT "status", COUNT(*) FROM "public"."orders" WHERE "status" IS NOT NULL AND ("qty" > 5) ' +
                        'GROUP BY "status" ORDER BY 2 DESC, 1 LIMIT 100',
                );

                fireEvent.click(screen.getByRole('checkbox', {name: /open/}));
                fireEvent.click(screen.getByRole('button', {name: /toolbar.valuePicker.use/}));
                expect(valueInputs[0]).toHaveValue('open');
                // Picking fills the row but does not run the table query by itself.
                expect(mockOnUpdate).not.toHaveBeenCalled();
            });
        });

        it('is closed when remounted with another key (table tab switch)', () => {
            const {rerender} = render(<TableToolbar key="customers" {...panelProps} />);
            openPanel();

            rerender(<TableToolbar key="orders" {...panelProps} />);

            expect(screen.getByText('WHERE')).toBeInTheDocument();
        });

        it('does not apply an incomplete filter from its own Apply button', () => {
            render(<TableToolbar {...panelProps} />);
            openPanel();
            mockOnUpdate.mockClear();

            fireEvent.click(screen.getByText('toolbar.apply'));

            expect(mockOnUpdate).toHaveBeenCalledTimes(1);
            expect(mockOnUpdate.mock.calls[0][0]).toBe('');
        });

        it('does not show the applied feedback for an incomplete row', () => {
            render(<TableToolbar {...panelProps} />);
            openPanel();

            fireEvent.click(screen.getByText('toolbar.apply'));

            expect(screen.queryByText('toolbar.applied')).not.toBeInTheDocument();
            expect(screen.getByText('toolbar.apply')).toBeInTheDocument();
        });

        it('shows the applied feedback for a complete row', () => {
            render(<TableToolbar {...panelProps} />);
            openPanel();
            fireEvent.change(screen.getByPlaceholderText('toolbar.valuePlaceholder'), {
                target: {value: '5'},
            });

            fireEvent.click(screen.getByText('toolbar.apply'));

            expect(screen.getByText('toolbar.applied')).toBeInTheDocument();
        });

        it('does not show the applied feedback after Apply All on an incomplete row', () => {
            render(<TableToolbar {...panelProps} />);
            openPanel();

            fireEvent.click(screen.getByText('toolbar.applyAll'));

            expect(screen.queryByText('toolbar.applied')).not.toBeInTheDocument();
        });

        it('resets the applied state when Match case is toggled, but not when only enabled changes', () => {
            vi.mocked(useDatabase).mockReturnValue({
                activeDriver: 'postgres',
            } as ReturnType<typeof useDatabase>);
            render(
                <TableToolbar
                    {...defaultProps}
                    columnMetadata={[
                        {
                            name: 'name',
                            data_type: 'varchar(20)',
                            is_pk: false,
                            is_nullable: true,
                            is_auto_increment: false,
                        },
                    ]}
                />,
            );
            openPanel();
            chooseOption(
                selectTriggers().find((trigger) => trigger.textContent === '=')!,
                'toolbar.opContains',
            );
            fireEvent.change(screen.getByPlaceholderText('toolbar.valuePlaceholder'), {
                target: {value: 'ab'},
            });
            fireEvent.click(screen.getByText('toolbar.apply'));
            expect(screen.getByText('toolbar.applied')).toBeInTheDocument();

            // Selecting/deselecting for Apply All keeps the applied feedback.
            fireEvent.click(screen.getByTitle('toolbar.deselectFromApplyAll'));
            expect(screen.getByText('toolbar.applied')).toBeInTheDocument();

            fireEvent.click(screen.getByRole('checkbox', {name: 'toolbar.matchCase'}));
            expect(screen.queryByText('toolbar.applied')).not.toBeInTheDocument();
            expect(screen.getByText('toolbar.apply')).toBeInTheDocument();
        });

        it('applies a complete filter from its own Apply button', () => {
            render(<TableToolbar {...panelProps} />);
            openPanel();
            fireEvent.change(screen.getByPlaceholderText('toolbar.valuePlaceholder'), {
                target: {value: '5'},
            });
            mockOnUpdate.mockClear();

            fireEvent.click(screen.getByText('toolbar.apply'));

            expect(mockOnUpdate.mock.calls[0][0]).toBe('id = 5');
        });
    });
});

describe('TableToolbar plugin context', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        resetPluginSlotProbe();
        vi.mocked(useDatabase).mockReturnValue({
            activeDriver: 'postgres',
            activeCapabilities: null,
            activeConnectionId: 'pg-pane',
            activeSchema: 'public',
        } as ReturnType<typeof useDatabase>);
    });

    const postgresContexts = () =>
        pluginSlotProbeContexts.filter((context) => context.driver === 'postgres');

    const props = {
        placeholderColumn: 'id',
        placeholderSort: 'id',
        defaultLimit: 100,
        onUpdate: vi.fn(),
        tableName: 'users',
    };

    it('passes the table schema through the real plugin driver filter', async () => {
        await renderWithSlotProbe(<TableToolbar {...props} tableSchema="tenant" />, [
            'data-grid.toolbar.actions',
        ]);
        await waitFor(() => expect(postgresContexts().length).toBeGreaterThan(0));
        expect(postgresContexts()[0]).toMatchObject({
            driver: 'postgres',
            connectionId: 'pg-pane',
            tableName: 'users',
            schema: 'tenant',
        });
        expect(pluginSlotProbeContexts.some((context) => context.driver === 'mysql')).toBe(false);
        expect(getPluginProbeFrameModules()).toEqual(
            expect.arrayContaining(['postgres.js', 'unfiltered.js']),
        );
        expect(
            getPluginProbeFrames().every(
                (frame) => frame.getAttribute('sandbox') === 'allow-scripts',
            ),
        ).toBe(true);
    });

    it('preserves an explicit schema-less table rather than borrowing the active schema', async () => {
        await renderWithSlotProbe(<TableToolbar {...props} tableSchema={null} />, [
            'data-grid.toolbar.actions',
        ]);
        await waitFor(() => expect(postgresContexts().length).toBeGreaterThan(0));
        expect(postgresContexts()[0].schema).toBeNull();
    });

    it('falls back to the active schema when no table schema is supplied', async () => {
        await renderWithSlotProbe(<TableToolbar {...props} />, ['data-grid.toolbar.actions']);
        await waitFor(() => expect(postgresContexts().length).toBeGreaterThan(0));
        expect(postgresContexts()[0].schema).toBe('public');
    });
});
