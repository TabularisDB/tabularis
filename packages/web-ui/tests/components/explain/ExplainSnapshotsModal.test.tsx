import {describe, it, expect, vi, beforeEach} from 'vitest';
import {render, screen, fireEvent, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {ComponentProps} from 'react';
import {ExplainSnapshotsModal} from '@/components/explain/ExplainSnapshotsModal';
import type {ExplainSnapshot, ExplainPlan} from '@tabularis/explain';

vi.mock('lucide-react', async (importOriginal) => await importOriginal());

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, defaultValue?: string) => {
            const translations: Record<string, string> = {
                'editor.visualExplain.snapshotSearchPlaceholder': 'Search snapshots by name…',
                'editor.visualExplain.noMatchingSnapshots': 'No snapshots match your search.',
            };
            return translations[key] || defaultValue || key;
        },
    }),
}));

describe('ExplainSnapshotsModal', () => {
    const mockPlan: ExplainPlan = {
        format: 'postgres',
        driver: 'postgres',
        summary: {
            planning_time_ms: 1,
            execution_time_ms: 20,
            total_cost: 150,
            actual_rows: 50,
        },
        root: {
            id: 'root-1',
            name: 'Seq Scan',
            cost: {startup: 0, total: 150},
            rows: {estimated: 50, actual: 50},
            actual_loops: 1,
            children: [],
        },
    };

    const mockSnapshots: ExplainSnapshot[] = [
        {
            id: 'snap-1',
            name: 'Initial baseline',
            createdAt: '2026-11-07T10:00:00.000Z',
            sql: 'SELECT * FROM users',
            context: {engine: 'postgres'},
            hasAnalyzeData: true,
            planningTimeMs: 1,
            executionTimeMs: 20,
            totalCost: 150,
            rawOutput: null,
            plan: mockPlan,
            isPinned: false,
        },
        {
            id: 'snap-2',
            name: 'Pinned MySQL plan',
            createdAt: '2026-11-07T10:05:00.000Z',
            sql: 'SELECT * FROM accounts',
            context: {engine: 'mysql'},
            hasAnalyzeData: false,
            planningTimeMs: null,
            executionTimeMs: null,
            totalCost: 80,
            rawOutput: null,
            plan: {...mockPlan, driver: 'mysql'},
            isPinned: true,
        },
    ];

    beforeEach(() => {
        vi.clearAllMocks();
    });

    const renderModal = (props: Partial<ComponentProps<typeof ExplainSnapshotsModal>> = {}) =>
        render(
            <ExplainSnapshotsModal
                isOpen={true}
                onClose={vi.fn()}
                snapshots={mockSnapshots}
                currentBaselineId={null}
                onSelectBaseline={vi.fn()}
                onSaveCurrent={vi.fn()}
                onTogglePinSnapshot={vi.fn()}
                onDeleteSnapshot={vi.fn()}
                canSaveCurrent={false}
                {...props}
            />,
        );

    const getSearchInput = () => screen.getByRole('searchbox', {name: 'Search snapshots by name…'});

    it('renders snapshot list and saves a new snapshot', () => {
        const onSaveCurrent = vi.fn();
        const onClose = vi.fn();
        const onSelectBaseline = vi.fn();
        const onTogglePinSnapshot = vi.fn();
        const onDeleteSnapshot = vi.fn();

        render(
            <ExplainSnapshotsModal
                isOpen={true}
                onClose={onClose}
                snapshots={mockSnapshots}
                currentBaselineId={null}
                onSelectBaseline={onSelectBaseline}
                onSaveCurrent={onSaveCurrent}
                onTogglePinSnapshot={onTogglePinSnapshot}
                onDeleteSnapshot={onDeleteSnapshot}
                canSaveCurrent={true}
            />,
        );

        expect(screen.getByText('Initial baseline')).toBeInTheDocument();
        expect(screen.getByText('Pinned MySQL plan')).toBeInTheDocument();

        // Dialog accessibility attributes
        const dialog = screen.getByRole('dialog');
        expect(dialog).toHaveAttribute('aria-modal', 'true');
        expect(dialog).toHaveAttribute('aria-labelledby');

        // Input accessible label
        const input = screen.getByLabelText(/Snapshot name/i);
        fireEvent.change(input, {target: {value: 'My New Snapshot'}});
        fireEvent.click(screen.getByRole('button', {name: /Save Snapshot/i}));

        expect(onSaveCurrent).toHaveBeenCalledWith('My New Snapshot');
    });

    it('handles baseline selection, pin toggle, and delete with accessible controls', () => {
        const onSelectBaseline = vi.fn();
        const onTogglePinSnapshot = vi.fn();
        const onDeleteSnapshot = vi.fn();
        const onClose = vi.fn();

        render(
            <ExplainSnapshotsModal
                isOpen={true}
                onClose={onClose}
                snapshots={mockSnapshots}
                currentBaselineId="snap-1"
                onSelectBaseline={onSelectBaseline}
                onSaveCurrent={vi.fn()}
                onTogglePinSnapshot={onTogglePinSnapshot}
                onDeleteSnapshot={onDeleteSnapshot}
                canSaveCurrent={true}
            />,
        );

        // Active baseline should show Selected
        expect(screen.getByText(/Selected/i)).toBeInTheDocument();

        // Pin toggle on snap-1 (snap-1 is unpinned, aria-label is "Pin")
        const pinButton = screen.getByRole('button', {name: 'Pin'});
        fireEvent.click(pinButton);
        expect(onTogglePinSnapshot).toHaveBeenCalledWith('snap-1');

        // Delete snap-1
        const deleteButtons = screen.getAllByRole('button', {name: 'Delete'});
        fireEvent.click(deleteButtons[0]);
        expect(onDeleteSnapshot).toHaveBeenCalledWith('snap-1');

        // Close button
        const closeButton = screen.getByRole('button', {name: 'Close'});
        fireEvent.click(closeButton);
        expect(onClose).toHaveBeenCalled();
    });

    it('supports escape key dismissal via shared Modal', () => {
        const onClose = vi.fn();

        render(
            <ExplainSnapshotsModal
                isOpen={true}
                onClose={onClose}
                snapshots={[]}
                currentBaselineId={null}
                onSelectBaseline={vi.fn()}
                onSaveCurrent={vi.fn()}
                onTogglePinSnapshot={vi.fn()}
                onDeleteSnapshot={vi.fn()}
                canSaveCurrent={false}
            />,
        );

        fireEvent.keyDown(window, {key: 'Escape'});
        expect(onClose).toHaveBeenCalled();
    });

    it('filters by a partial snapshot name while preserving order and pin state', () => {
        const indexSnapshots = [
            {...mockSnapshots[0], id: 'before-index', name: 'Before index', isPinned: true},
            {...mockSnapshots[1], id: 'after-index', name: 'After index', isPinned: false},
            {...mockSnapshots[0], id: 'other-plan', name: 'Query rewrite'},
        ];
        renderModal({snapshots: indexSnapshots});

        fireEvent.change(getSearchInput(), {target: {value: 'index'}});

        expect(screen.queryByText('Query rewrite')).not.toBeInTheDocument();
        expect(screen.getAllByText(/index$/i).map((name) => name.textContent)).toEqual([
            'Before index',
            'After index',
        ]);
        expect(screen.getByRole('button', {name: 'Unpin'})).toBeInTheDocument();
    });

    it('matches snapshot names without regard to case', () => {
        renderModal();

        fireEvent.change(getSearchInput(), {target: {value: 'MYSQL'}});

        expect(screen.getByText('Pinned MySQL plan')).toBeInTheDocument();
        expect(screen.queryByText('Initial baseline')).not.toBeInTheDocument();
    });

    it('trims leading and trailing whitespace from the search query', () => {
        renderModal();

        fireEvent.change(getSearchInput(), {target: {value: '  mysql  '}});

        expect(screen.getByText('Pinned MySQL plan')).toBeInTheDocument();
        expect(screen.queryByText('Initial baseline')).not.toBeInTheDocument();
    });

    it('shows all snapshots with duplicate names and keeps their actions bound to their IDs', () => {
        const duplicateSnapshots = [
            {...mockSnapshots[0], id: 'duplicate-1', name: 'Repeated plan'},
            {...mockSnapshots[1], id: 'duplicate-2', name: 'Repeated plan'},
        ];
        const onTogglePinSnapshot = vi.fn();
        renderModal({snapshots: duplicateSnapshots, onTogglePinSnapshot});

        fireEvent.change(getSearchInput(), {target: {value: 'repeated'}});

        expect(screen.getAllByText('Repeated plan')).toHaveLength(2);
        const rows = screen
            .getAllByText('Repeated plan')
            .map((name) => name.closest('div.flex.items-center.justify-between'));
        fireEvent.click(within(rows[1] as HTMLElement).getByRole('button', {name: 'Unpin'}));

        expect(onTogglePinSnapshot).toHaveBeenCalledWith('duplicate-2');
    });

    it('shows a no-matches message when saved snapshots do not match the query', () => {
        renderModal();

        fireEvent.change(getSearchInput(), {target: {value: 'no such plan'}});

        expect(screen.getByText('No snapshots match your search.')).toBeInTheDocument();
        expect(screen.queryByText('No plan snapshots saved yet.')).not.toBeInTheDocument();
    });

    it('shows the no-snapshots message when nothing has been saved', () => {
        renderModal({snapshots: []});

        fireEvent.change(getSearchInput(), {target: {value: 'index'}});

        expect(screen.getByText('No plan snapshots saved yet.')).toBeInTheDocument();
        expect(screen.queryByText('No snapshots match your search.')).not.toBeInTheDocument();
    });

    it('restores every snapshot when the search is cleared', async () => {
        const user = userEvent.setup();
        renderModal();
        const searchInput = getSearchInput();

        fireEvent.change(searchInput, {target: {value: 'mysql'}});
        expect(screen.queryByText('Initial baseline')).not.toBeInTheDocument();

        await user.clear(searchInput);

        expect(screen.getByText('Initial baseline')).toBeInTheDocument();
        expect(screen.getByText('Pinned MySQL plan')).toBeInTheDocument();
    });

    it('does not change the selected baseline when the baseline is filtered out', async () => {
        const user = userEvent.setup();
        renderModal({currentBaselineId: 'snap-2'});
        const searchInput = getSearchInput();

        fireEvent.change(searchInput, {target: {value: 'initial'}});
        expect(screen.getByText('Initial baseline')).toBeInTheDocument();
        expect(screen.queryByText('Active Baseline')).not.toBeInTheDocument();

        await user.clear(searchInput);

        const baselineRow = screen
            .getByText('Pinned MySQL plan')
            .closest('div.flex.items-center.justify-between');
        expect(within(baselineRow as HTMLElement).getByText('Active Baseline')).toBeInTheDocument();
        expect(within(baselineRow as HTMLElement).getByText('Selected')).toBeInTheDocument();
    });

    it('keeps snapshot actions bound to the matching snapshot after filtering', () => {
        const filteredSnapshot = {...mockSnapshots[1], id: 'filtered-id', name: 'After index'};
        const onSelectBaseline = vi.fn();
        const onTogglePinSnapshot = vi.fn();
        const onDeleteSnapshot = vi.fn();
        renderModal({
            snapshots: [mockSnapshots[0], filteredSnapshot],
            onSelectBaseline,
            onTogglePinSnapshot,
            onDeleteSnapshot,
        });

        fireEvent.change(getSearchInput(), {target: {value: 'after'}});
        const row = screen
            .getByText('After index')
            .closest('div.flex.items-center.justify-between');

        fireEvent.click(within(row as HTMLElement).getByRole('button', {name: 'Compare'}));
        fireEvent.click(within(row as HTMLElement).getByRole('button', {name: 'Unpin'}));
        fireEvent.click(within(row as HTMLElement).getByRole('button', {name: 'Delete'}));

        expect(onSelectBaseline).toHaveBeenCalledWith(filteredSnapshot);
        expect(onTogglePinSnapshot).toHaveBeenCalledWith('filtered-id');
        expect(onDeleteSnapshot).toHaveBeenCalledWith('filtered-id');
    });

    it('supports keyboard search and keeps it independent from the save-name field', async () => {
        const user = userEvent.setup();
        renderModal({canSaveCurrent: true});
        const nameInput = screen.getByLabelText(/Snapshot name/i);
        const searchInput = getSearchInput();

        expect(document.activeElement).toBe(nameInput);
        await user.tab();
        await user.tab();
        expect(document.activeElement).toBe(searchInput);
        expect(searchInput).toHaveClass('focus-visible:outline');

        await user.type(searchInput, 'mysql');
        expect(screen.getByText('Pinned MySQL plan')).toBeInTheDocument();
        expect(nameInput).toHaveValue('');

        await user.clear(searchInput);
        await user.type(nameInput, 'Draft plan');
        expect(searchInput).toHaveValue('');
        expect(screen.getByText('Initial baseline')).toBeInTheDocument();
    });
});
