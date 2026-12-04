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
        <>
            <input aria-label="Record field" />
            <button type="button" onClick={onClose}>
                {compact ? 'Close compact record' : 'Close docked record'}
            </button>
        </>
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

function ExternalControls({returnFocusTo}: {returnFocusTo: () => HTMLElement | null}) {
    const {updateRowEditorData, close} = useRightSidebar();
    return (
        <>
            <button type="button" onClick={() => updateRowEditorData({returnFocusTo})}>
                Refresh row
            </button>
            <button type="button" onClick={close}>
                Close externally
            </button>
        </>
    );
}

function mockViewport(narrow: boolean) {
    const media = Object.assign(new EventTarget(), {matches: narrow});
    vi.stubGlobal('matchMedia', () => media);
    return (matches: boolean) => {
        act(() => {
            media.matches = matches;
            media.dispatchEvent(new Event('change'));
        });
    };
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

    it.each(['close button', 'Escape'])(
        'keeps input focus across viewport changes and restores it on %s',
        async (closeWith) => {
            const resize = mockViewport(true);
            render(
                <RightSidebarProvider>
                    <OpenRecord />
                    <RightSidebar />
                </RightSidebarProvider>,
            );
            const trigger = screen.getByRole('button', {name: 'Open record'});
            trigger.focus();
            fireEvent.click(trigger);
            const field = await screen.findByRole('textbox', {name: 'Record field'});
            field.focus();

            resize(false);
            expect(screen.getByRole('complementary')).toHaveStyle({width: '360px'});
            expect(field).toHaveFocus();
            if (closeWith === 'Escape') {
                resize(true);
                expect(field).toHaveFocus();
                fireEvent.keyDown(field, {key: 'Escape'});
            } else {
                fireEvent.click(screen.getByRole('button', {name: 'Close docked record'}));
            }
            expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
            expect(trigger).toHaveFocus();
        },
    );

    it.each([false, true])(
        'uses the latest fallback on external close without stealing other focus (%s)',
        async (focusOutside) => {
            const resize = mockViewport(true);
            let fallback: HTMLElement | null = null;
            render(
                <RightSidebarProvider>
                    <OpenRecord />
                    <ExternalControls returnFocusTo={() => fallback} />
                    <RightSidebar />
                </RightSidebarProvider>,
            );
            fallback = screen.getByRole('button', {name: 'Refresh row'});
            fireEvent.click(screen.getByRole('button', {name: 'Open record'}));
            const field = await screen.findByRole('textbox', {name: 'Record field'});
            field.focus();
            fireEvent.click(fallback);
            expect.soft(field).toHaveFocus();
            const external = screen.getByRole('button', {name: 'Close externally'});
            if (focusOutside) external.focus();
            resize(false);
            if (focusOutside) resize(true);
            expect.soft(focusOutside ? external : field).toHaveFocus();
            fireEvent.click(external);
            expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
            expect(focusOutside ? external : fallback).toHaveFocus();
        },
    );

    it.each(['Cancel', 'Escape', 'outside Escape', 'external close'])(
        'restores focus when a docked record becomes compact and closes with %s',
        async (closeWith) => {
            const resize = mockViewport(false);
            render(
                <RightSidebarProvider>
                    <OpenRecord />
                    <input aria-label="Outside" />
                    <ExternalControls returnFocusTo={() => null} />
                    <RightSidebar />
                </RightSidebarProvider>,
            );
            const trigger = screen.getByRole('button', {name: 'Open record'});
            trigger.focus();
            fireEvent.click(trigger);
            const field = await screen.findByRole('textbox', {name: 'Record field'});
            resize(true);
            expect(trigger).toHaveFocus();

            field.focus();
            const outside = screen.getByRole('textbox', {name: 'Outside'});
            if (closeWith === 'Cancel') {
                fireEvent.click(screen.getByRole('button', {name: 'Close compact record'}));
            } else if (closeWith === 'external close') {
                fireEvent.click(screen.getByRole('button', {name: 'Close externally'}));
            } else {
                if (closeWith === 'outside Escape') outside.focus();
                fireEvent.keyDown(document.activeElement!, {key: 'Escape'});
            }
            expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
            expect(closeWith === 'outside Escape' ? outside : trigger).toHaveFocus();
        },
    );
});
