import {describe, it, expect, vi, afterEach} from 'vitest';
import {fireEvent, render, screen} from '@testing-library/react';
import {ConfirmModal} from '@/components/modals/ConfirmModal';
import {TabSwitcherModal} from '@/components/modals/TabSwitcherModal';
import {AiDropdownButton} from '@/components/ui/AiDropdownButton';
import {ContextMenu} from '@/components/ui/ContextMenu';
import {calculateContextMenuPosition} from '@/utils/contextMenu';
import {computeAnchoredPopoverPosition} from '@/utils/anchoredPopover';

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string) => key,
    }),
}));

describe('Mobile dialogs and action menus (#1583)', () => {
    const originalMatchMedia = window.matchMedia;
    const originalVisualViewport = window.visualViewport;

    afterEach(() => {
        Object.defineProperty(window, 'matchMedia', {
            value: originalMatchMedia,
            configurable: true,
            writable: true,
        });
        Object.defineProperty(window, 'visualViewport', {
            value: originalVisualViewport,
            configurable: true,
            writable: true,
        });
    });

    it('ConfirmModal retains desktop sizing/theme tokens while scrolling body and pinning footer', () => {
        const onClose = vi.fn();
        const onConfirm = vi.fn();
        render(
            <ConfirmModal
                isOpen
                onClose={onClose}
                onConfirm={onConfirm}
                title="Drop table"
                message="This removes all rows permanently."
            />,
        );

        const dialog = screen.getByRole('dialog');
        expect(dialog).toHaveAttribute('aria-modal', 'true');
        expect(dialog).toHaveClass('bg-elevated', 'border-strong', 'w-[480px]', 'max-h-[90dvh]');

        const cancelBtn = screen.getByRole('button', {name: 'common.cancel'});
        const confirmBtn = screen.getByRole('button', {name: 'common.delete'});
        expect(cancelBtn).toHaveClass('pointer-coarse:min-h-touch');
        expect(confirmBtn).toHaveClass('pointer-coarse:min-h-touch');

        fireEvent.click(confirmBtn);
        expect(onConfirm).toHaveBeenCalledTimes(1);

        fireEvent.keyDown(window, {key: 'Escape'});
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('TabSwitcherModal portals via Modal and keeps hover-only close button visible on touch', () => {
        const onDismiss = vi.fn();
        const onCloseTab = vi.fn();
        render(
            <TabSwitcherModal
                isOpen
                tabs={[{id: 't1', title: 'users.sql', type: 'console'}]}
                activeTabId="t1"
                onSelect={vi.fn()}
                onCloseTab={onCloseTab}
                onDismiss={onDismiss}
            />,
        );

        expect(document.querySelector('[data-modal-overlay]')).toBeInTheDocument();
        expect(screen.getByRole('dialog')).toHaveAttribute('aria-modal', 'true');

        const closeTabBtn = screen.getByRole('button', {name: 'editor.closeTab'});
        expect(closeTabBtn).toHaveClass('pointer-coarse:opacity-100');

        fireEvent.keyDown(window, {key: 'Escape'});
        expect(onDismiss).toHaveBeenCalledTimes(1);
    });

    it('AiDropdownButton portals its menu with collision-aware bounds and closes on Escape', () => {
        const onGenerate = vi.fn();
        const onExplain = vi.fn();
        Object.defineProperty(window, 'innerWidth', {
            value: 320,
            configurable: true,
            writable: true,
        });
        Object.defineProperty(window, 'innerHeight', {
            value: 568,
            configurable: true,
            writable: true,
        });

        render(<AiDropdownButton onGenerate={onGenerate} onExplain={onExplain} />);

        const trigger = screen.getByRole('button', {name: /AI/i});
        trigger.getBoundingClientRect = () => ({
            top: 520,
            bottom: 548,
            left: 260,
            right: 310,
            width: 50,
            height: 28,
            x: 260,
            y: 520,
            toJSON: () => ({}),
        });

        fireEvent.click(trigger);
        const menu = screen.getByRole('menu');
        expect(menu).toBeInTheDocument();
        expect(parseFloat(menu.style.left)).toBeGreaterThanOrEqual(8);
        expect(parseFloat(menu.style.left) + 168).toBeLessThanOrEqual(320);

        fireEvent.keyDown(window, {key: 'Escape'});
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('ContextMenu auto-switches to compact sheet with inline nested submenus below 48rem', () => {
        Object.defineProperty(window, 'matchMedia', {
            value: vi.fn().mockImplementation((query: string) => ({
                matches: false,
                media: query,
                addEventListener: vi.fn(),
                removeEventListener: vi.fn(),
            })),
            configurable: true,
            writable: true,
        });

        const subAction = vi.fn();
        const onClose = vi.fn();
        render(
            <ContextMenu
                x={300}
                y={500}
                onClose={onClose}
                items={[
                    {
                        label: 'Export',
                        submenu: [{label: 'CSV', action: subAction}],
                    },
                ]}
            />,
        );

        const submenuTrigger = screen.getByRole('button', {name: 'Export'});
        expect(submenuTrigger).toHaveAttribute('aria-expanded', 'false');
        fireEvent.click(submenuTrigger);
        expect(submenuTrigger).toHaveAttribute('aria-expanded', 'true');

        const csvBtn = screen.getByRole('button', {name: 'CSV'});
        fireEvent.click(csvBtn);
        expect(subAction).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('positions menus and popovers inside a keyboard-shrunk visualViewport', () => {
        const menuPos = calculateContextMenuPosition({
            viewportWidth: 320,
            viewportHeight: 300,
            viewportTop: 20,
            viewportLeft: 0,
            menuWidth: 200,
            menuHeight: 180,
            clickX: 290,
            clickY: 280,
            margin: 10,
        });
        expect(menuPos.left).toBe(110);
        expect(menuPos.top).toBe(130);

        const popPos = computeAnchoredPopoverPosition(
            {top: 260, bottom: 290, left: 250, right: 310},
            {width: 200, height: 120},
            {width: 320, height: 300, offsetTop: 10, offsetLeft: 0},
        );
        expect(popPos.left).toBe(112);
        expect(popPos.placedAbove).toBe(true);
        expect(popPos.top).toBeGreaterThanOrEqual(18);
    });
});
