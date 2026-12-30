import {registerActivePlatformCapabilities} from '../../../src/platform/activeCapabilities';
import type {PlatformCapabilities} from '../../../src/platform/capabilities';
import {useState} from 'react';
import {describe, it, expect, vi, beforeEach, afterEach} from 'vitest';
import {render, screen, fireEvent, waitFor, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {filterHistoryKey, recordFilterHistory} from '@/utils/filterHistory';
import {combineFilterClauses} from '@/utils/cellValueFilter';
import {TableToolbar} from '@/components/ui/TableToolbar';
import {useDatabase} from '../../../src/hooks/useDatabase';
import type {DriverCapabilities} from '../../../src/types/plugins';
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

const identifierAutocompleteCases: {
    name: string;
    activeDriver: string;
    activeCapabilities?: DriverCapabilities;
    columnName: string;
    prefix: string;
    quote: string;
    closingQuote: string;
}[] = [
    {
        name: 'MySQL reserved word',
        activeDriver: 'mysql',
        columnName: 'order',
        prefix: 'ord',
        quote: '`',
        closingQuote: '`',
    },
    {
        name: 'MySQL whitespace identifier',
        activeDriver: 'mysql',
        columnName: 'First Name',
        prefix: 'First',
        quote: '`',
        closingQuote: '`',
    },
    {
        name: 'SQLite reserved word',
        activeDriver: 'sqlite',
        columnName: 'order',
        prefix: 'ord',
        quote: '"',
        closingQuote: '"',
    },
    {
        name: 'SQLite whitespace identifier',
        activeDriver: 'sqlite',
        columnName: 'First Name',
        prefix: 'First',
        quote: '"',
        closingQuote: '"',
    },
    {
        name: 'SQL Server reserved word',
        activeDriver: 'mssql-plugin',
        activeCapabilities: {identifier_quote: '[', sql_dialect: 'mssql'} as DriverCapabilities,
        columnName: 'order',
        prefix: 'ord',
        quote: '[',
        closingQuote: ']',
    },
    {
        name: 'SQL Server whitespace identifier',
        activeDriver: 'mssql-plugin',
        activeCapabilities: {identifier_quote: '[', sql_dialect: 'mssql'} as DriverCapabilities,
        columnName: 'First Name',
        prefix: 'First',
        quote: '[',
        closingQuote: ']',
    },
];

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
        expect(mockOnUpdate).toHaveBeenCalledWith('id > 5', '', undefined, {
            filters: [],
            combinator: 'AND',
        });
    });

    it('applies filter, sort and limit from the compact button without requiring Enter', () => {
        render(<TableToolbar {...defaultProps} initialLimit={100} />);
        const filter = screen.getByRole('combobox', {name: 'toolbar.filters'});
        const sort = screen.getByRole('combobox', {name: 'ORDER BY'});
        const limit = screen.getByRole('spinbutton', {name: 'LIMIT'});
        fireEvent.change(filter, {target: {value: 'id > 7'}});
        fireEvent.change(sort, {target: {value: 'id DESC'}});
        fireEvent.change(limit, {target: {value: '25'}});

        const apply = screen.getByRole('button', {name: 'toolbar.apply'});
        fireEvent.blur(limit, {relatedTarget: apply});
        expect(mockOnUpdate).not.toHaveBeenCalled();
        fireEvent.click(apply);
        expect(mockOnUpdate).toHaveBeenCalledOnce();
        expect(mockOnUpdate).toHaveBeenCalledWith('id > 7', expect.stringMatching(/id.*DESC/), 25, {
            filters: [],
            combinator: 'AND',
        });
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

    it.each([false, true])(
        'dispatches one touch Apply when blur has no related target (immediate props: %s)',
        (immediate) => {
            function Toolbar() {
                const [limit, setLimit] = useState<number | undefined>(100);
                return (
                    <TableToolbar
                        {...defaultProps}
                        initialLimit={limit}
                        onUpdate={(filter, sort, next) => {
                            mockOnUpdate(filter, sort, next);
                            if (immediate) setLimit(next);
                        }}
                    />
                );
            }
            render(<Toolbar />);
            const limit = screen.getByRole('spinbutton', {name: 'LIMIT'});
            const apply = screen.getByRole('button', {name: 'toolbar.apply'});
            const touch = {pointerType: 'touch', pointerId: 1};
            limit.focus();
            fireEvent.change(limit, {target: {value: '25'}});
            fireEvent.pointerDown(apply, touch);
            fireEvent.pointerUp(apply, touch);
            fireEvent.mouseDown(apply);
            fireEvent.blur(limit, {relatedTarget: null});
            fireEvent.mouseUp(apply);
            fireEvent.click(apply, {detail: 1});
            expect(mockOnUpdate.mock.calls).toEqual([['', '', 25]]);

            // A later edit may return to the original value before props have caught up.
            fireEvent.change(screen.getByRole('spinbutton', {name: 'LIMIT'}), {
                target: {value: '100'},
            });
            fireEvent.click(screen.getByRole('button', {name: 'toolbar.apply'}));
            expect(mockOnUpdate.mock.calls).toEqual([
                ['', '', 25],
                ['', '', 100],
            ]);
        },
    );

    it('preserves layout callbacks and clears saved filters once on a compact WHERE edit', () => {
        const draft = vi.fn();
        const reset = vi.fn();
        render(
            <TableToolbar
                {...defaultProps}
                initialFilter="id > 7"
                initialLimit={100}
                initialCombinator="OR"
                onDraftEdit={draft}
                onResetLayout={reset}
                hasCustomLayout
            />,
        );
        const limit = screen.getByRole('spinbutton', {name: 'LIMIT'});
        const filter = screen.getByRole('combobox', {name: 'toolbar.filters'});
        const apply = screen.getByRole('button', {name: 'toolbar.apply'});
        fireEvent.change(limit, {target: {value: '25'}});
        fireEvent.click(apply);
        expect(draft).toHaveBeenCalledOnce();
        expect(mockOnUpdate).toHaveBeenLastCalledWith('id > 7', '', 25);

        fireEvent.change(filter, {target: {value: 'id > 8'}});
        fireEvent.blur(filter, {relatedTarget: null});
        fireEvent.click(apply);
        expect(draft).toHaveBeenCalledTimes(2);
        expect(mockOnUpdate.mock.calls).toEqual([
            ['id > 7', '', 25],
            ['id > 8', '', 25, {filters: [], combinator: 'OR'}],
        ]);
        fireEvent.click(screen.getByRole('button', {name: 'dataGrid.resetLayout'}));
        expect(reset).toHaveBeenCalledOnce();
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

        // A typed WHERE clause replaces the saved structured filters, so the caller
        // is told to, with the change, and not before it.
        expect(mockOnUpdate).toHaveBeenCalledWith('id > 10', '', undefined, {
            filters: [],
            combinator: 'AND',
        });
    });

    it('drops the line comments of a multi-line paste into the filter', async () => {
        vi.mocked(useDatabase).mockReturnValue({
            activeDriver: 'mysql',
        } as ReturnType<typeof useDatabase>);
        const user = userEvent.setup();
        render(<TableToolbar {...defaultProps} />);

        const filterInput = screen.getByRole('combobox', {name: 'toolbar.filters'});
        await user.click(filterInput);
        await user.paste("status = 'paid' -- settled only\nAND id > 5");
        expect(filterInput).toHaveValue("status = 'paid' AND id > 5");

        fireEvent.keyDown(filterInput, {key: 'Enter'});
        expect(mockOnUpdate).toHaveBeenCalledWith("status = 'paid' AND id > 5", '', undefined, {
            filters: [],
            combinator: 'AND',
        });
    });

    it.each([
        ['mysql', 'qty > 2 # big orders'],
        ['mysql', 'qty > 2 -- big orders'],
        ['sqlite', 'qty > 2 -- big orders'],
    ])(
        'keeps a %s "Filter by this value" clause through an edit of the box',
        async (driver, existing) => {
            vi.mocked(useDatabase).mockReturnValue({
                activeDriver: driver,
            } as ReturnType<typeof useDatabase>);
            const combined = combineFilterClauses(existing, 'status = 1', driver);
            const user = userEvent.setup();
            render(<TableToolbar {...defaultProps} initialFilter={combined} />);

            // The <input> drops line breaks, so its value must be the clause as it is.
            const filterInput = screen.getByRole('combobox', {name: 'toolbar.filters'});
            expect(filterInput).toHaveValue(combined);
            await user.type(filterInput, ' AND id > 0');
            fireEvent.keyDown(filterInput, {key: 'Enter'});
            expect(mockOnUpdate).toHaveBeenCalledWith(
                '(qty > 2) AND status = 1 AND id > 0',
                '',
                undefined,
                {filters: [], combinator: 'AND'},
            );
        },
    );

    describe('multi-line paste into the filter', () => {
        const pasteInto = async (driver: string, typed: string, caret: number, clip: string) => {
            vi.mocked(useDatabase).mockReturnValue({
                activeDriver: driver,
            } as ReturnType<typeof useDatabase>);
            const user = userEvent.setup();
            render(<TableToolbar {...defaultProps} />);
            const filterInput = screen.getByRole<HTMLInputElement>('combobox', {
                name: 'toolbar.filters',
            });
            if (typed) await user.type(filterInput, typed);
            await user.click(filterInput);
            filterInput.setSelectionRange(caret, caret);
            await user.paste(clip);
            return filterInput;
        };

        it('keeps a space between the paste and the text before it', async () => {
            const input = await pasteInto(
                'mysql',
                'id > 5',
                6,
                "\nOR name = 'ann' -- x\nOR id = 2",
            );
            expect(input).toHaveValue("id > 5 OR name = 'ann' OR id = 2");
        });

        it('keeps a space between the paste and the text after it', async () => {
            const input = await pasteInto('mysql', 'AND id < 9', 0, 'id > 5 -- x\n');
            expect(input).toHaveValue('id > 5 AND id < 9');
        });

        it('keeps a space after a paste that ends in a line comment', async () => {
            const input = await pasteInto(
                'mysql',
                'AND active = 1',
                0,
                'id > 5\nAND id < 9 -- note',
            );
            expect(input).toHaveValue('id > 5 AND id < 9 AND active = 1');
        });

        it('pastes into the middle of the filter and puts the caret after the paste', async () => {
            const input = await pasteInto('mysql', 'id > 5 AND id < 9', 7, 'OR id = 2 -- b\r\n');
            expect(input).toHaveValue('id > 5 OR id = 2 AND id < 9');
            expect(input.selectionStart).toBe(17);

            fireEvent.keyDown(input, {key: 'Enter'});
            expect(mockOnUpdate).toHaveBeenCalledWith(
                'id > 5 OR id = 2 AND id < 9',
                '',
                undefined,
                {
                    filters: [],
                    combinator: 'AND',
                },
            );
        });

        it('inserts the paste through the undoable insertText command', async () => {
            const execCommand = vi.mocked(document.execCommand);
            execCommand.mockReturnValueOnce(true);
            await pasteInto('mysql', '', 0, "status = 'paid' -- settled\nAND id > 5");
            expect(execCommand).toHaveBeenCalledWith(
                'insertText',
                false,
                "status = 'paid' AND id > 5",
            );
        });

        it('pastes as it is when the caret is inside a string', async () => {
            const input = await pasteInto('mysql', "name = ''", 8, 'foo -- bar\nbaz');
            expect(document.execCommand).not.toHaveBeenCalledWith(
                'insertText',
                false,
                expect.anything(),
            );
            // The test DOM drops the line break of a native paste; the comment stays.
            expect(input.value).toMatch(/^name = 'foo -- bar\s?baz'$/);
        });

        it('keeps 3--1 on a driver of unknown dialect', async () => {
            const input = await pasteInto('acme', '', 0, 'id = 3--1 -- x\nAND id > 1');
            expect(input).toHaveValue('id = 3--1 AND id > 1');
        });
    });

    it('leaves the structured filters out of a sort or limit change', () => {
        render(<TableToolbar {...defaultProps} />);

        const sortInput = screen.getByPlaceholderText('created_at DESC');
        fireEvent.change(sortInput, {target: {value: 'name DESC'}});
        fireEvent.keyDown(sortInput, {key: 'Enter'});

        expect(mockOnUpdate).toHaveBeenCalledTimes(1);
        expect(mockOnUpdate.mock.calls[0][3]).toBeUndefined();
    });

    it('does not hand the same change over again when a box is left while it is still being applied', () => {
        render(<TableToolbar {...defaultProps} />);
        const filterInput = screen.getByPlaceholderText("id > 5 AND status = 'active'");
        const sortInput = screen.getByPlaceholderText('created_at DESC');
        const limitInput = screen.getByPlaceholderText('100');

        // The caller is still on it (a confirmation or a parameters dialog is open), so
        // the boxes differ from what is applied, but leaving one is not a new change.
        fireEvent.change(filterInput, {target: {value: 'id > 5'}});
        fireEvent.keyDown(filterInput, {key: 'Enter'});
        fireEvent.blur(filterInput);
        fireEvent.blur(filterInput);
        expect(mockOnUpdate).toHaveBeenCalledTimes(1);

        fireEvent.change(sortInput, {target: {value: 'name DESC'}});
        fireEvent.keyDown(sortInput, {key: 'Enter'});
        fireEvent.blur(sortInput);
        expect(mockOnUpdate).toHaveBeenCalledTimes(2);

        fireEvent.change(limitInput, {target: {value: '50'}});
        fireEvent.keyDown(limitInput, {key: 'Enter'});
        fireEvent.blur(limitInput);
        expect(mockOnUpdate).toHaveBeenCalledTimes(3);
    });

    it('hands a different change over when a box is left, and Enter always hands it over again', () => {
        render(<TableToolbar {...defaultProps} />);
        const filterInput = screen.getByPlaceholderText("id > 5 AND status = 'active'");

        fireEvent.change(filterInput, {target: {value: 'id > 5'}});
        fireEvent.blur(filterInput);
        expect(mockOnUpdate).toHaveBeenCalledTimes(1);

        fireEvent.change(filterInput, {target: {value: 'id > 6'}});
        fireEvent.blur(filterInput);
        expect(mockOnUpdate).toHaveBeenCalledTimes(2);

        // The same text again, but asked for on purpose: the first attempt may have
        // been dropped without an answer.
        fireEvent.keyDown(filterInput, {key: 'Enter'});
        expect(mockOnUpdate).toHaveBeenCalledTimes(3);
        expect(mockOnUpdate.mock.calls[2][0]).toBe('id > 6');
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

    it.each(identifierAutocompleteCases)(
        'generates driver-quoted ORDER BY SQL for $name',
        ({activeDriver, activeCapabilities, columnName, prefix, quote, closingQuote}) => {
            vi.mocked(useDatabase).mockReturnValue({
                activeDriver,
                activeCapabilities,
            } as ReturnType<typeof useDatabase>);

            render(
                <TableToolbar
                    {...defaultProps}
                    columnMetadata={[
                        {
                            name: columnName,
                            data_type: 'varchar',
                            is_pk: false,
                            is_nullable: true,
                            is_auto_increment: false,
                        },
                    ]}
                />,
            );

            const sortInput = screen.getByPlaceholderText('created_at DESC');
            fireEvent.change(sortInput, {
                target: {
                    value: `${prefix} DESC`,
                    selectionStart: prefix.length,
                    selectionEnd: prefix.length,
                },
            });
            fireEvent.mouseDown(screen.getByRole('option'));

            const expectedSort = `${quote}${columnName}${closingQuote} DESC`;
            expect(sortInput).toHaveValue(expectedSort);

            fireEvent.keyDown(sortInput, {key: 'Enter'});
            expect(mockOnUpdate).toHaveBeenCalledWith('', expectedSort, undefined);
        },
    );

    describe('queryStyle="document"', () => {
        const columnMetadata = [
            {
                name: 'status',
                data_type: 'String',
                is_pk: false,
                is_nullable: true,
                is_auto_increment: false,
            },
        ];

        it('labels the fields Filter and Sort, with query documents as placeholders', () => {
            render(<TableToolbar {...defaultProps} queryStyle="document" />);

            expect(screen.getByText('FILTER')).toBeInTheDocument();
            expect(screen.getByText('SORT')).toBeInTheDocument();
            expect(screen.queryByText('WHERE')).not.toBeInTheDocument();
            expect(screen.queryByText('ORDER BY')).not.toBeInTheDocument();
            expect(screen.getByPlaceholderText("{ field: 'value' }")).toBeInTheDocument();
            expect(screen.getByPlaceholderText('{ created_at: -1 }')).toHaveAccessibleName('SORT');
        });

        it('sends the filter and the sort document exactly as typed', () => {
            render(<TableToolbar {...defaultProps} queryStyle="document" />);

            fireEvent.change(screen.getByPlaceholderText("{ field: 'value' }"), {
                target: {value: "{ status: 'active' }"},
            });
            fireEvent.change(screen.getByPlaceholderText('{ created_at: -1 }'), {
                target: {value: '{ _id: -1 }'},
            });
            fireEvent.keyDown(screen.getByPlaceholderText('{ created_at: -1 }'), {key: 'Enter'});

            expect(mockOnUpdate).toHaveBeenCalledWith(
                "{ status: 'active' }",
                '{ _id: -1 }',
                undefined,
                {filters: [], combinator: 'AND'},
            );
        });

        it('leaves a pasted document alone, even with text that reads as a SQL comment', () => {
            const clipboardData = {getData: () => "{ note: 'a' -- b\n}"};
            const {rerender} = render(<TableToolbar {...defaultProps} queryStyle="document" />);
            const pasteIsNative = (placeholder: string) =>
                fireEvent.paste(screen.getByPlaceholderText(placeholder), {clipboardData});
            expect(pasteIsNative("{ field: 'value' }")).toBe(true);

            rerender(<TableToolbar {...defaultProps} />);
            expect(pasteIsNative("id > 5 AND status = 'active'")).toBe(false);
        });

        it('does not offer the SQL filter builder or column autocomplete', () => {
            render(
                <TableToolbar
                    {...defaultProps}
                    queryStyle="document"
                    columnMetadata={columnMetadata}
                />,
            );

            expect(
                screen.queryByRole('button', {name: 'toolbar.toggleFilterPanel'}),
            ).not.toBeInTheDocument();
            fireEvent.change(screen.getByPlaceholderText("{ field: 'value' }"), {
                target: {value: 'sta'},
            });
            expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
        });

        it('keeps the SQL labels and the filter builder by default', () => {
            render(<TableToolbar {...defaultProps} columnMetadata={columnMetadata} />);

            expect(screen.getByText('WHERE')).toBeInTheDocument();
            expect(screen.getByText('ORDER BY')).toBeInTheDocument();
            expect(
                screen.getByRole('button', {name: 'toolbar.toggleFilterPanel'}),
            ).toBeInTheDocument();
        });
    });

    it('calls onUpdate when pressing Enter in limit input', () => {
        render(<TableToolbar {...defaultProps} />);

        const limitInput = screen.getByPlaceholderText('100');
        fireEvent.change(limitInput, {target: {value: '25'}});
        fireEvent.keyDown(limitInput, {key: 'Enter'});

        expect(mockOnUpdate).toHaveBeenCalledWith('', '', 25);
    });

    it.each([
        ['filter', "id > 5 AND status = 'active'"],
        ['sort', 'created_at DESC'],
        ['limit', '100'],
    ])(
        'does not leave the default action of the Enter that applies the %s to a button that opens meanwhile',
        (_field, placeholder) => {
            render(<TableToolbar {...defaultProps} />);

            // A caller may open a confirmation while handling the change and move
            // focus to it; the same keystroke must not then press its default button.
            const input = screen.getByPlaceholderText(placeholder);
            // fireEvent returns false when the handler called preventDefault.
            expect(fireEvent.keyDown(input, {key: 'Enter'})).toBe(false);
        },
    );

    it.each(['Enter', 'blur'])(
        'preserves an untouched multiline ORDER BY when LIMIT commits by %s',
        (action) => {
            vi.mocked(useDatabase).mockReturnValue({
                activeDriver: 'postgres',
            } as ReturnType<typeof useDatabase>);
            const initialSort = '"name" ASC -- keep\n, id ASC';
            render(<TableToolbar {...defaultProps} initialSort={initialSort} initialLimit={100} />);
            const limitInput = screen.getByDisplayValue('100');
            fireEvent.change(limitInput, {target: {value: '25'}});
            if (action === 'Enter') fireEvent.keyDown(limitInput, {key: 'Enter'});
            else fireEvent.blur(limitInput);
            expect(mockOnUpdate).toHaveBeenCalledWith('', initialSort, 25);
        },
    );

    it('preserves an untouched multiline ORDER BY when WHERE commits', () => {
        vi.mocked(useDatabase).mockReturnValue({
            activeDriver: 'postgres',
        } as ReturnType<typeof useDatabase>);
        const initialSort = '"name" ASC -- keep\n, id ASC';
        render(<TableToolbar {...defaultProps} initialSort={initialSort} />);
        const filterInput = screen.getByPlaceholderText("id > 5 AND status = 'active'");
        fireEvent.change(filterInput, {target: {value: 'id > 5'}});
        fireEvent.keyDown(filterInput, {key: 'Enter'});
        expect(mockOnUpdate).toHaveBeenCalledWith('id > 5', initialSort, undefined, {
            filters: [],
            combinator: 'AND',
        });
    });

    it('still formats ORDER BY after its input actually changes', () => {
        vi.mocked(useDatabase).mockReturnValue({
            activeDriver: 'postgres',
        } as ReturnType<typeof useDatabase>);
        render(<TableToolbar {...defaultProps} initialSort='"name" ASC -- keep\n, id ASC' />);
        const sortInput = screen.getByPlaceholderText('created_at DESC');
        fireEvent.change(sortInput, {target: {value: 'Status DESC'}});
        fireEvent.keyDown(sortInput, {key: 'Enter'});
        expect(mockOnUpdate).toHaveBeenCalledWith('', '"Status" DESC', undefined);
    });

    it('calls onUpdate on blur', () => {
        render(<TableToolbar {...defaultProps} />);

        const filterInput = screen.getByPlaceholderText("id > 5 AND status = 'active'");
        fireEvent.change(filterInput, {target: {value: 'status = 1'}});
        fireEvent.blur(filterInput);

        expect(mockOnUpdate).toHaveBeenCalledWith('status = 1', '', undefined, {
            filters: [],
            combinator: 'AND',
        });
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

    it('shows the applied clauses again when resetToken changes, dropping typed text', () => {
        const props = {
            ...defaultProps,
            initialFilter: 'id > 5',
            initialSort: 'name',
            initialLimit: 50,
        };
        const {rerender} = render(<TableToolbar {...props} resetToken={0} />);

        fireEvent.change(screen.getByDisplayValue('id > 5'), {target: {value: 'id > 490'}});
        fireEvent.change(screen.getByDisplayValue('name'), {target: {value: 'qty DESC'}});
        expect(screen.getByDisplayValue('id > 490')).toBeInTheDocument();

        // Same applied clauses, same token: what was typed stays.
        rerender(<TableToolbar {...props} resetToken={0} />);
        expect(screen.getByDisplayValue('id > 490')).toBeInTheDocument();

        rerender(<TableToolbar {...props} resetToken={1} />);
        expect(screen.getByDisplayValue('id > 5')).toBeInTheDocument();
        expect(screen.getByDisplayValue('name')).toBeInTheDocument();
        expect(screen.queryByDisplayValue('id > 490')).toBeNull();
        expect(screen.queryByDisplayValue('qty DESC')).toBeNull();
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

    it('allows toolbar controls to wrap instead of enforcing a fixed height', () => {
        const {container} = render(<TableToolbar {...defaultProps} />);

        // The outer wrapper is relative-positioned; the actual toolbar bar is the first child of it
        const wrapper = container.firstChild as HTMLElement;
        const toolbar = wrapper.firstChild as HTMLElement;
        expect(toolbar).toHaveClass('min-h-10', 'flex-wrap');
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

        expect(mockOnUpdate).toHaveBeenCalledWith('id = 1', 'id ASC', 10, {
            filters: [],
            combinator: 'AND',
        });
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

        it.each([
            ['Apply All', 'toolbar.applyAll'],
            ['Apply row', 'toolbar.apply'],
        ])('preserves untouched ORDER BY during structured-filter %s', (_, action) => {
            vi.mocked(useDatabase).mockReturnValue({
                activeDriver: 'postgres',
            } as ReturnType<typeof useDatabase>);
            const initialSort = '"name" ASC -- keep\n, id ASC';
            render(<TableToolbar {...panelProps} initialSort={initialSort} />);
            openPanel();
            fireEvent.change(screen.getByPlaceholderText('toolbar.valuePlaceholder'), {
                target: {value: '5'},
            });
            fireEvent.click(screen.getByText(action));
            expect(mockOnUpdate).toHaveBeenCalledWith('id = 5', initialSort, undefined, {
                filters: [
                    {
                        id: expect.any(String),
                        column: 'id',
                        operator: '=',
                        value: '5',
                        enabled: true,
                    },
                ],
                combinator: 'AND',
            });
        });

        it('preserves untouched ORDER BY when closing the panel', () => {
            const initialSort = '"name" ASC -- keep\n, id ASC';
            render(<TableToolbar {...panelProps} initialSort={initialSort} />);
            openPanel();
            fireEvent.click(screen.getByTitle('toolbar.toggleFilterPanel'));
            expect(mockOnUpdate).toHaveBeenCalledWith('', initialSort, undefined, {
                filters: [
                    {id: expect.any(String), column: 'id', operator: '=', value: '', enabled: true},
                ],
                combinator: 'AND',
            });
        });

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

        it('applies nothing when ORDER BY or LIMIT is left without a change', () => {
            render(<TableToolbar {...panelProps} />);
            openPanel();
            mockOnUpdate.mockClear();

            for (const box of [
                screen.getByPlaceholderText('created_at DESC'),
                screen.getByPlaceholderText('100'),
            ]) {
                fireEvent.focus(box);
                fireEvent.blur(box);
            }

            expect(mockOnUpdate).not.toHaveBeenCalled();
        });

        it('applies a changed ORDER BY once however often it is left, and again on Apply All', () => {
            render(<TableToolbar {...panelProps} />);
            openPanel();
            mockOnUpdate.mockClear();
            const sortInput = screen.getByPlaceholderText('created_at DESC');

            fireEvent.change(sortInput, {target: {value: 'name DESC'}});
            fireEvent.blur(sortInput);
            fireEvent.blur(sortInput);
            expect(mockOnUpdate).toHaveBeenCalledTimes(1);
            expect(mockOnUpdate).toHaveBeenCalledWith('', 'name DESC', undefined);

            fireEvent.click(screen.getByText('toolbar.applyAll'));
            expect(mockOnUpdate).toHaveBeenCalledTimes(2);
        });

        it('does not repeat a change Apply All just handed over when ORDER BY is left', () => {
            render(<TableToolbar {...panelProps} />);
            openPanel();
            const sortInput = screen.getByPlaceholderText('created_at DESC');
            fireEvent.change(sortInput, {target: {value: 'name DESC'}});
            mockOnUpdate.mockClear();

            fireEvent.click(screen.getByText('toolbar.applyAll'));
            fireEvent.blur(sortInput);

            expect(mockOnUpdate).toHaveBeenCalledTimes(1);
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

        it('hands the structured filters to onUpdate with Apply All, rather than saving them first', () => {
            render(<TableToolbar {...panelProps} />);
            openPanel();
            fireEvent.change(screen.getByPlaceholderText('toolbar.valuePlaceholder'), {
                target: {value: '5'},
            });
            mockOnUpdate.mockClear();

            fireEvent.click(screen.getByText('toolbar.applyAll'));

            expect(mockOnUpdate).toHaveBeenCalledTimes(1);
            const [clause, , , structured] = mockOnUpdate.mock.calls[0];
            expect(clause).toBe('id = 5');
            expect(structured.combinator).toBe('AND');
            expect(structured.filters).toHaveLength(1);
            expect(structured.filters[0]).toMatchObject({column: 'id', value: '5'});
        });

        it('resubmits the same structured WHERE after a cancelled reload', () => {
            const {rerender} = render(<TableToolbar {...panelProps} resetToken={0} />);
            openPanel();
            const submit = () => {
                fireEvent.change(screen.getByPlaceholderText('toolbar.valuePlaceholder'), {
                    target: {value: '5'},
                });
                fireEvent.click(screen.getByText('toolbar.applyAll'));
            };
            submit();
            rerender(<TableToolbar {...panelProps} resetToken={1} />);
            fireEvent.click(screen.getByText('toolbar.addFirstFilter'));
            submit();
            expect(
                mockOnUpdate.mock.calls.map(([sql, , , structured]) => [
                    sql,
                    structured.filters[0].value,
                ]),
            ).toEqual([
                ['id = 5', '5'],
                ['id = 5', '5'],
            ]);
        });

        it('hands only the applied row over, enabled, with a row Apply', () => {
            render(<TableToolbar {...panelProps} />);
            openPanel();
            fireEvent.change(screen.getByPlaceholderText('toolbar.valuePlaceholder'), {
                target: {value: '5'},
            });
            mockOnUpdate.mockClear();

            fireEvent.click(screen.getByText('toolbar.apply'));

            const structured = mockOnUpdate.mock.calls[0][3];
            expect(structured.filters).toHaveLength(1);
            expect(structured.filters[0]).toMatchObject({value: '5', enabled: true});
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

        it('hands the panel rows to onUpdate when the panel is closed', () => {
            render(<TableToolbar {...panelProps} />);
            openPanel();
            fireEvent.change(screen.getByPlaceholderText('toolbar.valuePlaceholder'), {
                target: {value: '5'},
            });
            mockOnUpdate.mockClear();

            fireEvent.click(screen.getByTitle('toolbar.toggleFilterPanel'));

            expect(screen.getByText('WHERE')).toBeInTheDocument();
            expect(mockOnUpdate).toHaveBeenCalledTimes(1);
            const [clause, , , structured] = mockOnUpdate.mock.calls[0];
            expect(clause).toBe('id = 5');
            expect(structured.combinator).toBe('AND');
            expect(structured.filters).toHaveLength(1);
            expect(structured.filters[0]).toMatchObject({column: 'id', value: '5'});
        });

        it('rebuilds the panel from the saved filters when resetToken changes, and not otherwise', () => {
            const saved = [{id: 'f1', column: 'id', operator: '>' as const, value: '20'}];
            const props = {...panelProps, initialStructuredFilters: saved};
            const {rerender} = render(<TableToolbar {...props} resetToken={0} />);
            openPanel();
            const valueInput = () => screen.getByPlaceholderText('toolbar.valuePlaceholder');
            fireEvent.change(valueInput(), {target: {value: '25'}});
            fireEvent.click(screen.getByText('toolbar.matchAny'));
            fireEvent.click(screen.getByText('toolbar.apply'));
            expect(screen.getByText('toolbar.applied')).toBeInTheDocument();

            // Same token: what was entered, and its applied mark, stay.
            rerender(<TableToolbar {...props} resetToken={0} />);
            expect(valueInput()).toHaveValue('25');
            expect(screen.getByText('toolbar.applied')).toBeInTheDocument();

            // A turned-down change: the panel shows the saved filter again, open,
            // with its match mode and without the applied mark.
            rerender(<TableToolbar {...props} resetToken={1} />);
            expect(screen.queryByText('WHERE')).not.toBeInTheDocument();
            expect(valueInput()).toHaveValue('20');
            expect(screen.queryByText('toolbar.applied')).not.toBeInTheDocument();
            mockOnUpdate.mockClear();
            fireEvent.click(screen.getByText('toolbar.applyAll'));
            expect(mockOnUpdate.mock.calls[0][3]).toMatchObject({combinator: 'AND'});
        });

        it('empties the panel on a reset when nothing was saved', () => {
            const {rerender} = render(<TableToolbar {...panelProps} resetToken={0} />);
            openPanel();
            fireEvent.change(screen.getByPlaceholderText('toolbar.valuePlaceholder'), {
                target: {value: '5'},
            });

            rerender(<TableToolbar {...panelProps} resetToken={1} />);

            expect(screen.queryByPlaceholderText('toolbar.valuePlaceholder')).toBeNull();
        });

        it('hands an empty filter list to onUpdate with Unset, keeping the combinator', () => {
            render(<TableToolbar {...panelProps} initialCombinator="OR" />);
            openPanel();
            fireEvent.change(screen.getByPlaceholderText('toolbar.valuePlaceholder'), {
                target: {value: '5'},
            });
            mockOnUpdate.mockClear();

            fireEvent.click(screen.getByText('toolbar.unset'));

            expect(mockOnUpdate).toHaveBeenCalledTimes(1);
            expect(mockOnUpdate).toHaveBeenCalledWith('', '', undefined, {
                filters: [],
                combinator: 'OR',
            });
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
