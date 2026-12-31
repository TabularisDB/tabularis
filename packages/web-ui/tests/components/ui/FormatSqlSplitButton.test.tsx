import {describe, expect, it, vi} from 'vitest';
import {fireEvent, render, screen} from '@testing-library/react';
import {FormatSqlSplitButton} from '@/components/ui/FormatSqlSplitButton';

vi.mock('lucide-react', () => ({
    Asterisk: () => null,
    ChevronDown: () => null,
    ListEnd: () => null,
    MoreHorizontal: () => null,
    SquareDot: () => null,
    TextCursorInput: () => null,
    WrapText: () => null,
}));

vi.mock('react-i18next', () => ({
    useTranslation: () => ({t: (key: string) => key}),
}));

function renderButton(disabled = false) {
    const handlers = {
        onFormat: vi.fn(),
        onSqlAction: vi.fn(),
    };
    render(<FormatSqlSplitButton disabled={disabled} formatShortcut="Shift+Alt+F" {...handlers} />);
    return handlers;
}

describe('FormatSqlSplitButton', () => {
    it('formats from the main button', () => {
        const handlers = renderButton();
        fireEvent.click(screen.getByTitle('editor.formatSql (Shift+Alt+F)'));
        expect(handlers.onFormat).toHaveBeenCalledOnce();
    });

    it('runs a SQL action from the menu and closes it', () => {
        const handlers = renderButton();
        const toggle = screen.getByRole('button', {name: 'editor.sqlActions'});
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        fireEvent.click(toggle);
        expect(toggle).toHaveAttribute('aria-expanded', 'true');
        fireEvent.click(screen.getByRole('menuitem', {name: 'editor.expandWildcards'}));
        expect(handlers.onSqlAction).toHaveBeenLastCalledWith('tabularis.expandWildcards');
        expect(screen.queryByRole('menu')).toBeNull();

        const items: Array<[string, string]> = [
            ['editor.insertSemicolons', 'tabularis.insertSemicolons'],
            ['editor.qualifyObjectNames', 'tabularis.qualifyObjectNames'],
            ['editor.renameAlias', 'tabularis.renameAlias'],
        ];
        for (const [label, actionId] of items) {
            fireEvent.click(toggle);
            fireEvent.click(screen.getByRole('menuitem', {name: label}));
            expect(handlers.onSqlAction).toHaveBeenLastCalledWith(actionId);
        }
        expect(handlers.onSqlAction).toHaveBeenCalledTimes(4);
    });

    it('works from the keyboard and gives focus back on Escape', () => {
        const handlers = renderButton();
        const toggle = screen.getByRole('button', {name: 'editor.sqlActions'});
        fireEvent.keyDown(toggle, {key: 'ArrowDown'});
        const expand = screen.getByRole('menuitem', {name: 'editor.expandWildcards'});
        const semicolons = screen.getByRole('menuitem', {name: 'editor.insertSemicolons'});
        const rename = screen.getByRole('menuitem', {name: 'editor.renameAlias'});
        expect(expand).toHaveFocus();
        fireEvent.keyDown(expand, {key: 'ArrowDown'});
        expect(semicolons).toHaveFocus();
        fireEvent.keyDown(semicolons, {key: 'End'});
        expect(rename).toHaveFocus();
        fireEvent.keyDown(rename, {key: 'ArrowDown'});
        expect(expand).toHaveFocus();
        fireEvent.keyDown(expand, {key: 'ArrowUp'});
        expect(rename).toHaveFocus();
        fireEvent.keyDown(rename, {key: 'Escape'});
        expect(screen.queryByRole('menu')).toBeNull();
        expect(toggle).toHaveFocus();
        expect(handlers.onSqlAction).not.toHaveBeenCalled();
    });

    it('disables both buttons without SQL', () => {
        renderButton(true);
        expect(screen.getByRole('button', {name: 'editor.sqlActions'})).toBeDisabled();
        expect(screen.getByTitle('editor.formatSql (Shift+Alt+F)')).toBeDisabled();
    });
});
