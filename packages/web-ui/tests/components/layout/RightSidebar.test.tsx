import {act, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {RightSidebar} from '@/components/layout/RightSidebar';
import {RightSidebarProvider} from '@/contexts/RightSidebarProvider';
import {useRightSidebar} from '@/hooks/useRightSidebar';

vi.mock('@/hooks/useRightSidebarResize', () => ({
    useRightSidebarResize: () => ({width: 360, startResize: vi.fn()}),
}));
vi.mock('@/components/ui/RowEditorPanel', () => ({
    RowEditorPanel: ({compact, onClose}: {compact: boolean; onClose: () => void}) => (
        <button type="button" onClick={onClose}>
            {compact ? 'Close compact record' : 'Close docked record'}
        </button>
    ),
}));

function OpenRecord() {
    const {openRowEditor} = useRightSidebar();
    return (
        <button
            type="button"
            onClick={() =>
                openRowEditor({rowData: {}, rowIndex: 0, isInsertion: false, columns: []})
            }
        >
            Open record
        </button>
    );
}

describe('RightSidebar compact record', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('fits the visual viewport when the keyboard opens and restores focus on close', async () => {
        const media = Object.assign(new EventTarget(), {matches: true});
        vi.stubGlobal('matchMedia', () => media);
        const viewport = Object.assign(new EventTarget(), {height: 680, offsetTop: 0});
        vi.stubGlobal('visualViewport', viewport);
        render(
            <RightSidebarProvider>
                <OpenRecord />
                <RightSidebar />
            </RightSidebarProvider>,
        );
        const trigger = screen.getByRole('button', {name: 'Open record'});
        trigger.focus();
        fireEvent.click(trigger);
        const close = await screen.findByRole('button', {name: 'Close compact record'});
        const sidebar = screen.getByRole('complementary');
        expect(sidebar).toHaveFocus();
        expect(sidebar).not.toHaveStyle({width: '360px'});
        expect(sidebar.style.getPropertyValue('--row-editor-height')).toBe('680px');

        act(() => {
            viewport.height = 300;
            viewport.offsetTop = 90;
            viewport.dispatchEvent(new Event('resize'));
        });
        expect(sidebar.style.getPropertyValue('--row-editor-height')).toBe('300px');
        expect(sidebar.style.getPropertyValue('--row-editor-top')).toBe('90px');
        expect(close).toBeVisible();
        fireEvent.click(close);
        expect(sidebar).not.toBeInTheDocument();
        expect(trigger).toHaveFocus();
    });
});
