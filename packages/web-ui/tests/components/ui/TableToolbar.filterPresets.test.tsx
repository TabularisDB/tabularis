import {StrictMode, useState} from 'react';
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
import {sharedUiStateBackend} from '../../support/uiStateBackend';

vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: vi.fn(),
}));

const KEY = UI_STATE_KEYS.filterPresets.key;
const SCOPE = filterPresetsScope('shop', 'sales', 'orders');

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
    presetSchema: 'sales',
};

// Preset changes wait for the stored presets to load, so the shared store gets a
// backend whose load succeeds and whose writes land at once.

/** Holds the next preset change until `finish()`, then lets it run. */
function holdNextUpdate() {
    let finish!: () => void;
    const realUpdate = uiStateStore.update.bind(uiStateStore);
    const update = vi.spyOn(uiStateStore, 'update').mockImplementationOnce(async (key, change) => {
        await new Promise<void>((resolve) => (finish = resolve));
        return realUpdate(key, change);
    });
    return {finish: () => finish(), update};
}

describe('TableToolbar filter presets', () => {
    let detach: () => void;

    beforeEach(async () => {
        vi.clearAllMocks();
        detach = uiStateStore.attach(sharedUiStateBackend().client());
        await act(async () => {
            for (let i = 0; i < 10; i += 1) await Promise.resolve();
        });
        vi.mocked(useDatabase).mockReturnValue({
            activeDriver: null,
            activeConnectionId: 'conn-1',
            activeSchema: 'public',
        } as ReturnType<typeof useDatabase>);
    });

    afterEach(() => {
        act(() => {
            uiStateStore.set(KEY, null);
        });
        detach();
        act(() => uiStateStore.reset());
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

    it('blocks saving, renaming and deleting until the presets were loaded', () => {
        seed([preset({})]);
        detach();
        // A new load starts and has not answered yet.
        act(() => {
            uiStateStore.reset();
            uiStateStore.set(KEY, {'conn-1': {[SCOPE]: [preset({})]}});
        });
        render(
            <TableToolbar
                {...baseProps}
                initialStructuredFilters={[pending]}
                initialFilter={buildStructuredFilterClause([pending], null, 'AND', 'auto', COLUMNS)}
                onUpdate={vi.fn()}
            />,
        );
        const menu = openMenu();

        const save = within(menu).getByRole('menuitem', {name: 'toolbar.filterPresets.save'});
        expect(save).toHaveAttribute('aria-disabled', 'true');
        expect(save).toHaveAccessibleDescription('toolbar.filterPresets.errorLoading');
        expect(presetItem(menu, 'Pending')).toBeInTheDocument();
        expect(
            within(menu).queryByRole('menuitem', {name: 'toolbar.filterPresets.deleteLabel'}),
        ).not.toBeInTheDocument();
        expect(
            within(menu).queryByRole('menuitem', {name: 'toolbar.filterPresets.renameLabel'}),
        ).not.toBeInTheDocument();
        detach = () => {};
    });

    it('replaces the filters with the preset and reruns the query', () => {
        seed([
            preset({id: 'p2', name: 'Pending or big', filters: [pending, big], combinator: 'OR'}),
        ]);
        const onUpdate = vi.fn();
        render(
            <TableToolbar
                {...baseProps}
                initialStructuredFilters={[{...pending, id: 'old', value: 'shipped'}]}
                onUpdate={onUpdate}
            />,
        );

        fireEvent.click(presetItem(openMenu(), 'Pending or big'));

        const expected = buildStructuredFilterClause([pending, big], null, 'OR', 'auto', COLUMNS);
        expect(onUpdate).toHaveBeenCalledTimes(1);
        expect(onUpdate.mock.calls[0][0]).toBe(expected);
        expect(expected).toMatch(/status.*OR.*amount/u);

        const {filters, combinator} = onUpdate.mock.calls[0][3];
        expect(combinator).toBe('OR');
        expect(filters.map(({column, value}: StructuredFilter) => [column, value])).toEqual([
            ['status', 'pending'],
            ['amount', '1000'],
        ]);
        // Applied rows get fresh ids, never the ids stored in the preset.
        expect(filters.map((f: StructuredFilter) => f.id)).not.toContain('f1');
        expect(screen.getByDisplayValue(expected)).toBeInTheDocument();
    });

    it('does not submit a preset again on WHERE blur or compact Apply while props are unchanged', () => {
        seed([preset({})]);
        const onUpdate = vi.fn();
        render(<TableToolbar {...baseProps} initialLimit={100} onUpdate={onUpdate} />);

        fireEvent.click(presetItem(openMenu(), 'Pending'));
        const expected = buildStructuredFilterClause([pending], null, 'AND', 'auto', COLUMNS);
        expect(onUpdate).toHaveBeenCalledExactlyOnceWith(
            expected,
            '',
            100,
            {
                filters: [expect.objectContaining({column: 'status', value: 'pending'})],
                combinator: 'AND',
            },
            expect.any(Function),
            expect.any(Function),
        );

        const where = screen.getByRole('combobox', {name: 'toolbar.filters'});
        const apply = screen.getByRole('button', {name: 'toolbar.apply'});
        fireEvent.blur(where, {relatedTarget: null});
        fireEvent.click(apply);
        expect(onUpdate).toHaveBeenCalledOnce();
        expect(where).toHaveValue(expected);
    });

    it('disables conditions on removed columns and says so', () => {
        seed([
            preset({
                filters: [pending, {id: 'f9', column: 'region', operator: '=', value: 'EU'}],
            }),
        ]);
        const onUpdate = vi.fn();
        const showToast = vi.fn();
        render(
            <ToastContext.Provider value={{showToast}}>
                <TableToolbar {...baseProps} onUpdate={onUpdate} />
            </ToastContext.Provider>,
        );

        fireEvent.click(presetItem(openMenu(), 'Pending'));

        const {filters} = onUpdate.mock.calls[0][3];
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

    it('keeps focus in the save dialog and returns it to the presets button', async () => {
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
        const input = within(dialog).getByLabelText('toolbar.filterPresets.nameLabel');
        const close = within(dialog).getAllByRole('button', {name: 'common.cancel'})[0];
        const submit = within(dialog).getByRole('button', {name: 'common.save'});
        expect(input).toHaveFocus();

        // Tab wraps from the last control to the first, Shift+Tab back.
        submit.focus();
        fireEvent.keyDown(document, {key: 'Tab'});
        expect(close).toHaveFocus();
        fireEvent.keyDown(document, {key: 'Tab', shiftKey: true});
        expect(submit).toHaveFocus();
        // Focus that escaped the dialog is pulled back in.
        presetsButton().focus();
        fireEvent.keyDown(document, {key: 'Tab'});
        expect(close).toHaveFocus();

        fireEvent.keyDown(document, {key: 'Escape'});

        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(presetsButton()).toHaveFocus();
    });

    it('keeps focus in the save dialog under StrictMode', async () => {
        const clause = buildStructuredFilterClause([pending], null, 'AND', 'auto', COLUMNS);
        render(
            <StrictMode>
                <TableToolbar
                    {...baseProps}
                    initialFilter={clause}
                    initialStructuredFilters={[pending]}
                    onUpdate={vi.fn()}
                />
            </StrictMode>,
        );

        fireEvent.click(
            within(openMenu()).getByRole('menuitem', {name: 'toolbar.filterPresets.save'}),
        );
        const dialog = screen.getByRole('dialog', {name: 'toolbar.filterPresets.saveTitle'});
        // StrictMode's extra effect cleanup hands the focus to the opener; the
        // effect set up again must take it back.
        await waitFor(() =>
            expect(within(dialog).getByLabelText('toolbar.filterPresets.nameLabel')).toHaveFocus(),
        );

        fireEvent.keyDown(document, {key: 'Escape'});
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(presetsButton()).toHaveFocus();
    });

    it('closes the save dialog on a backdrop click and returns focus', async () => {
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

        // A press inside the dialog keeps it open; one on the backdrop closes it.
        fireEvent.mouseDown(dialog);
        expect(dialog).toBeInTheDocument();
        const backdrop = dialog.parentElement;
        if (!backdrop) throw new Error('no backdrop');
        fireEvent.mouseDown(backdrop);

        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(presetsButton()).toHaveFocus();
        expect(storedPresets()).toEqual([]);
    });

    it('shows progress while a preset is being saved', async () => {
        const clause = buildStructuredFilterClause([pending], null, 'AND', 'auto', COLUMNS);
        const {finish, update} = holdNextUpdate();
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
        const submit = within(dialog).getByRole('button', {name: 'common.save'});
        fireEvent.click(submit);

        await waitFor(() => expect(submit).toHaveAttribute('aria-busy', 'true'));
        expect(submit).toBeDisabled();

        await act(async () => finish());
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        update.mockRestore();
    });

    it('does not let a dismissed save close the dialog opened after it', async () => {
        const clause = buildStructuredFilterClause([pending], null, 'AND', 'auto', COLUMNS);
        const {finish, update} = holdNextUpdate();
        render(
            <TableToolbar
                {...baseProps}
                initialFilter={clause}
                initialStructuredFilters={[pending]}
                onUpdate={vi.fn()}
            />,
        );
        const openSaveDialog = () => {
            fireEvent.click(
                within(openMenu()).getByRole('menuitem', {name: 'toolbar.filterPresets.save'}),
            );
            return screen.getByRole('dialog', {name: 'toolbar.filterPresets.saveTitle'});
        };

        const first = openSaveDialog();
        fireEvent.change(within(first).getByLabelText('toolbar.filterPresets.nameLabel'), {
            target: {value: 'Pending'},
        });
        const submit = within(first).getByRole('button', {name: 'common.save'});
        fireEvent.click(submit);
        await waitFor(() => expect(submit).toHaveAttribute('aria-busy', 'true'));
        // Dismissed while its save is still running, then a new dialog opens.
        fireEvent.keyDown(document, {key: 'Escape'});
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        const second = openSaveDialog();

        await act(async () => finish());

        expect(second).toBeInTheDocument();
        expect(screen.getByRole('dialog', {name: 'toolbar.filterPresets.saveTitle'})).toBe(second);
        update.mockRestore();
    });

    it('focuses Cancel in the delete confirmation and restores focus after', async () => {
        seed([preset({})]);
        render(<TableToolbar {...baseProps} onUpdate={vi.fn()} />);

        fireEvent.click(
            within(openMenu()).getByRole('menuitem', {name: 'toolbar.filterPresets.deleteLabel'}),
        );

        const cancel = await screen.findByRole('button', {name: 'common.cancel'});
        await waitFor(() => expect(cancel).toHaveFocus());
        fireEvent.click(cancel);

        await waitFor(() => expect(presetsButton()).toHaveFocus());
        expect(storedPresets()).toHaveLength(1);
    });

    /**
     * Like the Editor: an accepted filter comes back as initialFilter and a declined
     * one bumps resetToken, both of which remount the internal toolbar. With `hold`,
     * the decision waits (e.g. for the discard-edits confirmation) until
     * `decision.accept()` or `decision.decline()`.
     */
    const decision: {accept?: () => void; decline?: () => void; setFilter?: (f: string) => void} =
        {};
    function Harness({hold = false}: {hold?: boolean}) {
        const [filter, setFilter] = useState('');
        const [resetToken, setResetToken] = useState(0);
        decision.setFilter = setFilter;
        return (
            <TableToolbar
                {...baseProps}
                initialFilter={filter}
                resetToken={resetToken}
                onUpdate={(next, _sort, _limit, _structured, onDeclined, onAccepted) => {
                    decision.accept = () => {
                        setFilter(next);
                        onAccepted?.();
                    };
                    decision.decline = () => {
                        setResetToken((token) => token + 1);
                        onDeclined?.();
                    };
                    if (!hold) decision.accept();
                }}
            />
        );
    }

    const applyPendingFromKeyboard = async () => {
        const trigger = presetsButton();
        trigger.focus();
        fireEvent.keyDown(trigger, {key: 'ArrowDown'});
        const item = presetItem(screen.getByRole('menu'), 'Pending');
        await waitFor(() => expect(item).toHaveFocus());
        fireEvent.click(item);
        return trigger;
    };

    it('returns focus to the presets button after applying remounts the toolbar', async () => {
        seed([preset({})]);
        render(<Harness />);

        const trigger = await applyPendingFromKeyboard();

        await waitFor(() => expect(presetsButton()).toHaveFocus());
        // A new button: the toolbar really remounted.
        expect(presetsButton()).not.toBe(trigger);
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it.each([
        ['confirmed', 'accept'],
        ['cancelled', 'decline'],
    ] as const)(
        'returns focus to the presets button once a held apply is %s',
        async (_case, outcome) => {
            seed([preset({})]);
            render(<Harness hold />);
            const trigger = await applyPendingFromKeyboard();

            // Longer than the old 500 ms window: the request no longer expires.
            await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
            act(() => decision[outcome]?.());

            await waitFor(() => expect(presetsButton()).toHaveFocus());
            expect(presetsButton()).not.toBe(trigger);
        },
    );

    it('does not move focus when an apply is never settled', async () => {
        seed([preset({})]);
        render(<Harness hold />);
        await applyPendingFromKeyboard();

        // Focus moves on, then something else remounts the toolbar while the apply
        // is still undecided: the presets button must not take the focus.
        act(() => document.body.focus());
        act(() => decision.setFilter?.('id > 1'));
        await act(() => new Promise((resolve) => setTimeout(resolve, 50)));

        expect(screen.getByDisplayValue('id > 1')).toBeInTheDocument();
        expect(presetsButton()).not.toHaveFocus();
    });
});
