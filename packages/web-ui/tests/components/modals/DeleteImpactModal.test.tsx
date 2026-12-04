import {describe, it, expect, vi, beforeEach} from 'vitest';
import {render, screen, fireEvent, within} from '@testing-library/react';
import {DeleteImpactModal} from '@/components/modals/DeleteImpactModal';
import {createInstance} from 'i18next';
import type {DeleteImpact, DeleteImpactEntry} from '@/api/contract';
import en from '@/i18n/locales/en.json';

const i18n = createInstance();
await i18n.init({
    lng: 'en',
    resources: {en: {translation: en}},
    interpolation: {escapeValue: false},
});
vi.mock('react-i18next', () => ({useTranslation: () => ({t: i18n.t.bind(i18n)})}));

vi.mock('@/components/ui/Modal', () => ({
    Modal: ({isOpen, children}: {isOpen: boolean; children: React.ReactNode}) =>
        isOpen ? <div data-testid="modal">{children}</div> : null,
}));

function entry(overrides: Partial<DeleteImpactEntry>): DeleteImpactEntry {
    return {
        table: 'books',
        schema: 'public',
        constraint: 'books_author_id_fkey',
        columns: ['author_id'],
        via: 'authors',
        depth: 1,
        action: 'cascade',
        rows: 2,
        cycle: false,
        ...overrides,
    };
}

function impact(overrides: Partial<DeleteImpact>): DeleteImpact {
    return {
        status: 'checked',
        entries: [entry({})],
        blocked: false,
        limitReached: false,
        incomplete: false,
        maxDepth: 3,
        rowCap: 1000,
        timeoutSecs: 15,
        ...overrides,
    };
}

describe('DeleteImpactModal', () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn();
    const onSkip = vi.fn();
    const onCheckAnyway = vi.fn();

    const renderModal = (props: Partial<React.ComponentProps<typeof DeleteImpactModal>> = {}) =>
        render(
            <DeleteImpactModal
                isOpen
                phase="result"
                table="authors"
                rowCount={1}
                impact={impact({})}
                error={null}
                onClose={onClose}
                onConfirm={onConfirm}
                onSkip={onSkip}
                onCheckAnyway={onCheckAnyway}
                {...props}
            />,
        );

    beforeEach(() => vi.clearAllMocks());

    it('lists each referencing table with its rows and effect, blocking ones first', () => {
        renderModal({
            impact: impact({
                entries: [
                    entry({}),
                    entry({table: 'loans', constraint: 'loans_fk', action: 'block', rows: 1}),
                ],
                blocked: true,
            }),
        });
        const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1);
        expect(rows.map((row) => row.textContent)).toEqual([
            'public.loans(author_id) → authors1Blocks delete',
            'public.books(author_id) → authors2Deleted too',
        ]);
        expect(screen.getByRole('alert').textContent).toMatch(/foreign key forbids the delete/);
    });

    it('disables the delete while a foreign key blocks it and cancels without deleting', () => {
        renderModal({impact: impact({entries: [entry({action: 'block'})], blocked: true})});
        expect(screen.getByRole('button', {name: 'Delete'})).toBeDisabled();
        fireEvent.click(screen.getAllByRole('button', {name: 'Cancel'})[1]);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(onConfirm).not.toHaveBeenCalled();
    });

    it('confirms the delete when nothing blocks it', () => {
        renderModal();
        fireEvent.click(screen.getByRole('button', {name: 'Delete'}));
        expect(onConfirm).toHaveBeenCalledTimes(1);
    });

    it('notes the depth limit, cycles and that counts can change', () => {
        renderModal({impact: impact({entries: [entry({cycle: true})], limitReached: true})});
        expect(screen.getByText(/up to 3 levels deep/)).toBeTruthy();
        expect(screen.getByText(/references itself or an earlier table/)).toBeTruthy();
        expect(screen.getByText(/can change before the delete runs/)).toBeTruthy();
    });

    it('notes an incomplete check even when no referencing rows were found', () => {
        renderModal({impact: impact({entries: [], limitReached: true})});
        expect(screen.getByText(/stopped before it followed every reference/)).toBeTruthy();
        expect(screen.getByRole('button', {name: 'Delete'})).not.toBeDisabled();
    });

    it('notes the schemas whose references could not be read', () => {
        renderModal({impact: impact({entries: [], incomplete: true})});
        expect(screen.getByText(/foreign keys of some schemas could not be read/)).toBeTruthy();
        expect(screen.getByRole('button', {name: 'Delete'})).not.toBeDisabled();
    });

    it('gives focus back to the control that opened it when it closes', () => {
        const opener = document.createElement('button');
        document.body.appendChild(opener);
        opener.focus();
        const {rerender} = renderModal();
        expect(document.activeElement?.textContent).toBe('Cancel');
        rerender(
            <DeleteImpactModal
                isOpen={false}
                phase="result"
                table="authors"
                rowCount={1}
                impact={impact({})}
                error={null}
                onClose={onClose}
                onConfirm={onConfirm}
                onSkip={onSkip}
                onCheckAnyway={onCheckAnyway}
            />,
        );
        expect(document.activeElement).toBe(opener);
        opener.remove();
    });

    it('keeps Tab and Shift+Tab inside the dialog', () => {
        renderModal();
        const dialog = screen.getByRole('dialog');
        const buttons = within(dialog).getAllByRole('button');
        const first = buttons[0];
        const last = buttons[buttons.length - 1];
        last.focus();
        fireEvent.keyDown(last, {key: 'Tab'});
        expect(document.activeElement).toBe(first);
        fireEvent.keyDown(first, {key: 'Tab', shiftKey: true});
        expect(document.activeElement).toBe(last);
    });

    it('offers skipping while the check runs', () => {
        renderModal({phase: 'loading', impact: null});
        expect(screen.getByRole('status').textContent).toMatch(/Checking which rows/);
        expect(screen.queryByRole('button', {name: 'Delete'})).toBeNull();
        fireEvent.click(screen.getByRole('button', {name: 'Delete without checking'}));
        expect(onSkip).toHaveBeenCalledTimes(1);
    });

    it('asks before checking a selection over the row cap', () => {
        renderModal({rowCount: 1500, impact: impact({status: 'tooManyRows', entries: []})});
        expect(screen.getByText(/Rows selected: 1500.*at most 1000 rows/)).toBeTruthy();
        fireEvent.click(screen.getByRole('button', {name: 'Check anyway'}));
        expect(onCheckAnyway).toHaveBeenCalledTimes(1);
        fireEvent.click(screen.getByRole('button', {name: 'Delete without checking'}));
        expect(onConfirm).toHaveBeenCalledTimes(1);
    });

    it('says when the check timed out and still lets the user decide', () => {
        renderModal({impact: impact({status: 'timedOut', entries: []})});
        expect(screen.getByText(/stopped after 15 s/)).toBeTruthy();
        expect(screen.getByRole('button', {name: 'Delete'})).not.toBeDisabled();
    });

    it('shows a failed check as an error', () => {
        renderModal({phase: 'error', impact: null, error: 'connection lost'});
        expect(screen.getByRole('alert').textContent).toMatch(/connection lost/);
    });
});
