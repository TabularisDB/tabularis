import {useState} from 'react';
import {act, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {TableToolbar} from '@/components/ui/TableToolbar';
import {useDatabase} from '@/hooks/useDatabase';
import {ToastContext} from '@/contexts/ToastContext';
import {UI_STATE_KEYS, uiStateStore} from '@/utils/uiStateStore';
import {
    filterPresetsScope,
    getTableFilterPresets,
    sanitizeFilterPresets,
    type FilterPreset,
} from '@/utils/filterPresets';
import {buildStructuredFilterClause, type StructuredFilter} from '@/utils/filterBar';
import type {TableColumn} from '@/types/editor';

vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: vi.fn(),
}));

const KEY = UI_STATE_KEYS.filterPresets.key;
const SCOPE = filterPresetsScope('shop', null, 'orders');

const column = (name: string, data_type: string): TableColumn => ({
    name,
    data_type,
    is_pk: name === 'id',
    is_nullable: name !== 'id',
    is_auto_increment: false,
});
const COLUMNS = [
    column('id', 'integer'),
    column('customer', 'text'),
    column('status', 'text'),
    column('amount', 'real'),
];

const pending: StructuredFilter = {id: 'f1', column: 'status', operator: '=', value: 'pending'};
const big: StructuredFilter = {id: 'f2', column: 'amount', operator: '>', value: '1000'};

const preset = (overrides: Partial<FilterPreset>): FilterPreset => ({
    id: 'p1',
    name: 'Pending',
    filters: [pending],
    combinator: 'AND',
    ...overrides,
});

const seed = (presets: FilterPreset[]) =>
    act(() => {
        uiStateStore.set(KEY, {'conn-1': {[SCOPE]: presets}});
    });

const storedPresets = () =>
    getTableFilterPresets(sanitizeFilterPresets(uiStateStore.get(KEY, null)), 'conn-1', SCOPE);

const presetsButton = () => screen.getByRole('button', {name: 'toolbar.filterPresets.menu'});

const openMenu = () => {
    fireEvent.click(presetsButton());
    return screen.getByRole('menu', {name: 'toolbar.filterPresets.menu'});
};

const presetItem = (menu: HTMLElement, name: string) => {
    const item = within(menu).getByText(name).closest('button');
    if (!item) throw new Error(`no menu item for ${name}`);
    return item;
};

const baseProps = {
    placeholderColumn: 'id',
    placeholderSort: 'id',
    defaultLimit: 100,
    columnMetadata: COLUMNS,
    tableName: 'orders',
    presetDatabase: 'shop',
    presetSchema: null,
};

describe('TableToolbar filter presets', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(useDatabase).mockReturnValue({
            activeDriver: null,
            activeConnectionId: 'conn-1',
        } as ReturnType<typeof useDatabase>);
    });

    afterEach(() => {
        act(() => {
            uiStateStore.set(KEY, null);
        });
    });

    it('lists no presets and blocks saving without a complete filter', () => {
        render(<TableToolbar {...baseProps} onUpdate={vi.fn()} />);
        const menu = openMenu();

        expect(within(menu).getByText('toolbar.filterPresets.empty')).toBeInTheDocument();
        const save = within(menu).getByRole('menuitem', {name: 'toolbar.filterPresets.save'});
        expect(save).toHaveAttribute('aria-disabled', 'true');
        expect(save).not.toBeDisabled();

        fireEvent.click(save);
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('replaces the filters with the preset and reruns the query', () => {
        seed([
            preset({id: 'p2', name: 'Pending or big', filters: [pending, big], combinator: 'OR'}),
        ]);
        const onUpdate = vi.fn();
        const onPersist = vi.fn();
        render(
            <TableToolbar
                {...baseProps}
                initialStructuredFilters={[{...pending, id: 'old', value: 'shipped'}]}
                onUpdate={onUpdate}
                onStructuredFiltersPersist={onPersist}
            />,
        );

        fireEvent.click(presetItem(openMenu(), 'Pending or big'));

        const expected = buildStructuredFilterClause([pending, big], null, 'OR', 'auto', COLUMNS);
        expect(onUpdate).toHaveBeenCalledTimes(1);
        expect(onUpdate.mock.calls[0][0]).toBe(expected);
        expect(expected).toMatch(/status.*OR.*amount/u);

        const [filters, combinator] = onPersist.mock.calls[0];
        expect(combinator).toBe('OR');
        expect(filters.map(({column, value}: StructuredFilter) => [column, value])).toEqual([
            ['status', 'pending'],
            ['amount', '1000'],
        ]);
        // Applied rows get fresh ids, never the ids stored in the preset.
        expect(filters.map((f: StructuredFilter) => f.id)).not.toContain('f1');
        expect(screen.getByDisplayValue(expected)).toBeInTheDocument();
    });

    it('disables conditions on removed columns and says so', () => {
        seed([
            preset({
                filters: [pending, {id: 'f9', column: 'region', operator: '=', value: 'EU'}],
            }),
        ]);
        const onUpdate = vi.fn();
        const onPersist = vi.fn();
        const showToast = vi.fn();
        render(
            <ToastContext.Provider value={{showToast}}>
                <TableToolbar
                    {...baseProps}
                    onUpdate={onUpdate}
                    onStructuredFiltersPersist={onPersist}
                />
            </ToastContext.Provider>,
        );

        fireEvent.click(presetItem(openMenu(), 'Pending'));

        const [filters] = onPersist.mock.calls[0];
        expect(filters.find((f: StructuredFilter) => f.column === 'region').enabled).toBe(false);
        expect(filters.find((f: StructuredFilter) => f.column === 'status').enabled).not.toBe(
            false,
        );
        expect(onUpdate.mock.calls[0][0]).not.toContain('region');
        expect(showToast).toHaveBeenCalledWith('toolbar.filterPresets.columnsDisabled', {
            kind: 'warning',
        });
    });

    it('saves the current filters under a new name', async () => {
        const clause = buildStructuredFilterClause([pending], null, 'AND', 'auto', COLUMNS);
        render(
            <TableToolbar
                {...baseProps}
                initialFilter={clause}
                initialStructuredFilters={[pending]}
                onUpdate={vi.fn()}
            />,
        );

        fireEvent.click(
            within(openMenu()).getByRole('menuitem', {name: 'toolbar.filterPresets.save'}),
        );
        const dialog = screen.getByRole('dialog', {name: 'toolbar.filterPresets.saveTitle'});
        fireEvent.change(within(dialog).getByLabelText('toolbar.filterPresets.nameLabel'), {
            target: {value: 'Pending'},
        });
        fireEvent.click(within(dialog).getByRole('button', {name: 'common.save'}));

        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(storedPresets().map((p) => [p.name, p.filters[0].value])).toEqual([
            ['Pending', 'pending'],
        ]);
    });

    it('does not save structured filters a typed WHERE clause replaced', () => {
        render(
            <TableToolbar
                {...baseProps}
                initialFilter="amount < 5"
                initialStructuredFilters={[pending]}
                onUpdate={vi.fn()}
            />,
        );

        const save = within(openMenu()).getByRole('menuitem', {
            name: 'toolbar.filterPresets.save',
        });
        expect(save).toHaveAttribute('aria-disabled', 'true');
    });

    it('deletes a preset after confirmation', async () => {
        seed([preset({}), preset({id: 'p2', name: 'Big', filters: [big]})]);
        render(<TableToolbar {...baseProps} onUpdate={vi.fn()} />);

        const menu = openMenu();
        const deleteButtons = within(menu).getAllByRole('menuitem', {
            name: 'toolbar.filterPresets.deleteLabel',
        });
        fireEvent.click(deleteButtons[1]);

        expect(screen.getByText('toolbar.filterPresets.deleteMessage')).toBeInTheDocument();
        expect(storedPresets()).toHaveLength(2);
        fireEvent.click(screen.getByRole('button', {name: 'toolbar.filterPresets.delete'}));

        await waitFor(() => expect(storedPresets().map((p) => p.name)).toEqual(['Pending']));
    });

    it('returns focus to the presets button after applying remounts the toolbar', async () => {
        seed([preset({})]);
        // Like the Editor: the applied filter comes back as initialFilter, which
        // re-keys and remounts the internal toolbar.
        function Harness() {
            const [filter, setFilter] = useState('');
            return <TableToolbar {...baseProps} initialFilter={filter} onUpdate={setFilter} />;
        }
        render(<Harness />);

        const trigger = presetsButton();
        trigger.focus();
        fireEvent.keyDown(trigger, {key: 'ArrowDown'});
        const item = presetItem(screen.getByRole('menu'), 'Pending');
        await waitFor(() => expect(item).toHaveFocus());

        fireEvent.click(item);

        await waitFor(() => expect(presetsButton()).toHaveFocus());
        // A new button: the toolbar really remounted.
        expect(presetsButton()).not.toBe(trigger);
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });
});
