import type {ComponentProps} from 'react';
import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {NotebookCellHeader} from '@/components/notebook/NotebookCellHeader';

const writeClipboard = vi.hoisted(() => vi.fn());
const showToast = vi.hoisted(() => vi.fn());

vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => ({writeClipboard}),
}));
vi.mock('@/hooks/useToast', () => ({
    useToast: () => ({showToast}),
}));
vi.mock('react-i18next', () => ({
    useTranslation: () => ({t: (key: string) => key}),
}));
vi.mock('@/components/notebook/CellNameAiButton', () => ({
    CellNameAiButton: () => null,
}));

const NAME = 'editor.notebook.alias.copyReference';

function makeProps(): ComponentProps<typeof NotebookCellHeader> {
    return {
        cellType: 'sql',
        index: 0,
        totalCells: 2,
        onMoveUp: vi.fn(),
        onMoveDown: vi.fn(),
        onDelete: vi.fn(),
        onToggleCollapse: vi.fn(),
        onNameChange: vi.fn(),
        onAliasCommit: vi.fn(() => ({ok: true as const, alias: 'draft'})),
        cellName: 'Revenue report',
        cellAlias: 'monthly_sales',
        cellContent: 'SELECT 1',
    };
}

function copyButton() {
    return screen.getByRole('button', {name: NAME});
}

describe('NotebookCellHeader copy reference', () => {
    beforeEach(() => {
        writeClipboard.mockReset().mockResolvedValue(undefined);
        showToast.mockReset();
    });

    it('copies the alias reference, not the display name', async () => {
        const props = makeProps();
        render(<NotebookCellHeader {...props} />);

        fireEvent.click(copyButton());

        await waitFor(() => expect(writeClipboard).toHaveBeenCalledWith('{{monthly_sales}}'));
        expect(showToast).toHaveBeenCalledWith('editor.notebook.alias.copiedReference', {
            kind: 'success',
        });
        expect(props.onAliasCommit).not.toHaveBeenCalled();
        expect(props.onNameChange).not.toHaveBeenCalled();
    });

    it('is hidden without an alias or on a Markdown cell', () => {
        const {rerender} = render(<NotebookCellHeader {...makeProps()} cellAlias={undefined} />);
        expect(screen.queryByRole('button', {name: NAME})).toBeNull();

        rerender(<NotebookCellHeader {...makeProps()} cellType="markdown" />);
        expect(screen.queryByRole('button', {name: NAME})).toBeNull();
    });

    it('copies the committed alias and keeps focus while the alias is being edited', async () => {
        render(<NotebookCellHeader {...makeProps()} />);
        fireEvent.click(screen.getByRole('button', {name: /alias\.editLabel/}));
        fireEvent.change(screen.getByRole('textbox'), {target: {value: 'draft'}});

        // false means the default (moving focus, which would commit) was prevented.
        expect(fireEvent.mouseDown(copyButton())).toBe(false);
        fireEvent.click(copyButton());

        await waitFor(() => expect(writeClipboard).toHaveBeenCalledWith('{{monthly_sales}}'));
    });

    it('keeps the draft when keyboard focus moves from the editor to the button', async () => {
        const props = makeProps();
        render(<NotebookCellHeader {...props} />);
        fireEvent.click(screen.getByRole('button', {name: /alias\.editLabel/}));
        const input = screen.getByRole('textbox');
        fireEvent.change(input, {target: {value: 'draft'}});

        act(() => copyButton().focus());
        expect(props.onAliasCommit).not.toHaveBeenCalled();
        expect(screen.getByRole('textbox')).toBe(input);

        fireEvent.click(copyButton());
        await waitFor(() => expect(writeClipboard).toHaveBeenCalledWith('{{monthly_sales}}'));
        expect(props.onAliasCommit).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(input);
        expect((input as HTMLInputElement).value).toBe('draft');

        // Leaving for anywhere else still commits.
        fireEvent.blur(input);
        expect(props.onAliasCommit).toHaveBeenCalledWith('draft');
    });

    it('commits the draft when focus leaves both the editor and the button', () => {
        const props = makeProps();
        render(<NotebookCellHeader {...props} />);
        fireEvent.click(screen.getByRole('button', {name: /alias\.editLabel/}));
        const input = screen.getByRole('textbox');
        fireEvent.change(input, {target: {value: 'draft'}});

        act(() => copyButton().focus());
        expect(props.onAliasCommit).not.toHaveBeenCalled();

        // Tab onward from the button without copying.
        act(() => copyButton().blur());
        expect(props.onAliasCommit).toHaveBeenCalledWith('draft');
    });

    it('moves focus back to the draft as the copy is activated', () => {
        writeClipboard.mockReturnValue(new Promise(() => {}));
        render(<NotebookCellHeader {...makeProps()} />);
        fireEvent.click(screen.getByRole('button', {name: /alias\.editLabel/}));
        const input = screen.getByRole('textbox');

        // Move focus to the button, as a Tab press would.
        act(() => copyButton().focus());
        expect(document.activeElement).toBe(copyButton());

        fireEvent.click(copyButton());

        // The clipboard promise is still pending.
        expect(document.activeElement).toBe(input);
    });

    it('reports a clipboard failure', async () => {
        writeClipboard.mockRejectedValueOnce(new Error('denied'));
        render(<NotebookCellHeader {...makeProps()} />);

        fireEvent.click(copyButton());

        await waitFor(() =>
            expect(showToast).toHaveBeenCalledWith('editor.notebook.alias.copyReferenceFailed', {
                kind: 'error',
            }),
        );
    });
});
