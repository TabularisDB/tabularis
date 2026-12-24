import {describe, it, expect, vi, beforeEach, afterEach} from 'vitest';
import {act, render, screen, fireEvent} from '@testing-library/react';
import {ContextMenu} from '@/components/ui/ContextMenu';
import * as ContextMenuUtils from '@/utils/contextMenu';

// Mock the contextMenu utilities
vi.mock('@/utils/contextMenu', () => ({
    calculateContextMenuPosition: vi.fn((constraints) => ({
        top: constraints.clickY,
        left: constraints.clickX,
    })),
    calculateSubmenuOffsetY: vi.fn(() => 0),
}));

describe('ContextMenu', () => {
    const mockOnClose = vi.fn();
    const mockAction1 = vi.fn();
    const mockAction2 = vi.fn();

    const defaultItems = [
        {label: 'Item 1', action: mockAction1},
        {label: 'Item 2', action: mockAction2},
    ];

    beforeEach(() => {
        vi.clearAllMocks();
        // Mock window dimensions
        Object.defineProperty(window, 'innerWidth', {value: 1024, writable: true});
        Object.defineProperty(window, 'innerHeight', {value: 768, writable: true});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('renders with menu items', () => {
        render(<ContextMenu x={100} y={100} items={defaultItems} onClose={mockOnClose} />);

        expect(screen.getByText('Item 1')).toBeInTheDocument();
        expect(screen.getByText('Item 2')).toBeInTheDocument();
    });

    it('calls action and closes when item clicked', () => {
        render(<ContextMenu x={100} y={100} items={defaultItems} onClose={mockOnClose} />);

        fireEvent.click(screen.getByText('Item 1'));
        expect(mockAction1).toHaveBeenCalled();
        expect(mockOnClose).toHaveBeenCalled();
    });

    it('closes when clicking outside', () => {
        render(<ContextMenu x={100} y={100} items={defaultItems} onClose={mockOnClose} />);

        fireEvent.mouseDown(document.body);
        expect(mockOnClose).toHaveBeenCalled();
    });

    it('closes when pressing Escape', () => {
        render(<ContextMenu x={100} y={100} items={defaultItems} onClose={mockOnClose} />);

        fireEvent.keyDown(document, {key: 'Escape'});
        expect(mockOnClose).toHaveBeenCalled();
    });

    it('renders with icons', () => {
        const itemsWithIcons = [
            {
                label: 'Delete',
                action: mockAction1,
                icon: () => <svg data-testid="delete-icon" />,
            },
        ];

        render(<ContextMenu x={100} y={100} items={itemsWithIcons} onClose={mockOnClose} />);

        expect(screen.getByTestId('delete-icon')).toBeInTheDocument();
    });

    it('applies danger styling to danger items', () => {
        const dangerItems = [
            {label: 'Delete', action: mockAction1, danger: true},
            {label: 'Normal', action: mockAction2, danger: false},
        ];

        render(<ContextMenu x={100} y={100} items={dangerItems} onClose={mockOnClose} />);

        const buttons = screen.getAllByRole('button');
        expect(buttons[0]).toHaveClass('text-accent-error');
        expect(buttons[1]).not.toHaveClass('text-accent-error');
    });

    it('positions menu at provided coordinates', () => {
        const calculateContextMenuPosition = vi.spyOn(
            ContextMenuUtils,
            'calculateContextMenuPosition',
        );

        render(<ContextMenu x={200} y={300} items={defaultItems} onClose={mockOnClose} />);

        expect(calculateContextMenuPosition).toHaveBeenCalledWith(
            expect.objectContaining({
                viewportWidth: 1024,
                viewportHeight: 768,
                clickX: 200,
                clickY: 300,
                margin: 10,
            }),
        );
    });

    it('repositions after a plugin loads and keeps oversized menus scrollable', () => {
        let resize!: () => void;
        const disconnect = vi.fn();
        vi.stubGlobal(
            'ResizeObserver',
            class {
                constructor(callback: () => void) {
                    resize = callback;
                }
                observe() {}
                disconnect = disconnect;
            },
        );
        try {
            const {container, unmount} = render(
                <ContextMenu x={100} y={600} items={defaultItems} onClose={mockOnClose}>
                    <div data-slot="explorer.table.context-menu.items" />
                </ContextMenu>,
            );
            const menu = container.firstElementChild as HTMLElement;
            Object.defineProperty(menu, 'offsetHeight', {value: 800, configurable: true});
            act(() => resize());
            expect(ContextMenuUtils.calculateContextMenuPosition).toHaveBeenLastCalledWith(
                expect.objectContaining({menuHeight: 800}),
            );
            expect(menu.style.maxHeight).toBe('748px');
            expect(menu.style.overflowY).toBe('auto');
            Object.defineProperty(menu, 'offsetHeight', {value: 200});
            act(() => resize());
            expect(menu.style.maxHeight).toBe('');
            expect(menu.style.overflowY).toBe('');
            unmount();
            expect(disconnect).toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('has correct CSS classes', () => {
        const {container} = render(
            <ContextMenu x={100} y={100} items={defaultItems} onClose={mockOnClose} />,
        );

        const menu = container.firstChild as HTMLElement;
        expect(menu).toHaveClass('fixed');
        expect(menu).toHaveClass('z-50');
        expect(menu).toHaveClass('bg-surface-secondary');
        expect(menu).toHaveClass('rounded-lg');
    });

    it('renders empty menu when no items', () => {
        const {container} = render(
            <ContextMenu x={100} y={100} items={[]} onClose={mockOnClose} />,
        );

        const buttons = container.querySelectorAll('button');
        expect(buttons.length).toBe(0);
    });

    it('renders a header item as a non-interactive label', () => {
        render(
            <ContextMenu
                x={100}
                y={100}
                items={[
                    {label: 'Move to Group', header: true},
                    {label: 'Item 1', action: mockAction1},
                ]}
                onClose={mockOnClose}
            />,
        );

        const header = screen.getByText('Move to Group');
        // Headers are not clickable buttons
        expect(header.closest('button')).toBeNull();
        fireEvent.click(header);
        expect(mockAction1).not.toHaveBeenCalled();
        expect(mockOnClose).not.toHaveBeenCalled();
        // The actual item is still a button
        expect(screen.getByText('Item 1').closest('button')).not.toBeNull();
    });

    it('renders tree guides for indented items', () => {
        const {container} = render(
            <ContextMenu
                x={100}
                y={100}
                items={[
                    {label: 'Root', action: mockAction1, indent: 0},
                    {label: 'Child', action: mockAction2, indent: 1},
                    {label: 'Grandchild', action: vi.fn(), indent: 2},
                ]}
                onClose={mockOnClose}
            />,
        );

        const rootBtn = screen.getByText('Root').closest('button')!;
        const childBtn = screen.getByText('Child').closest('button')!;
        const grandBtn = screen.getByText('Grandchild').closest('button')!;

        // depth 0 → no rails; depth 1 → 1 rail; depth 2 → 2 rails
        const rails = (btn: HTMLElement) =>
            btn.querySelectorAll('span.relative.self-stretch').length;
        expect(rails(rootBtn)).toBe(0);
        expect(rails(childBtn)).toBe(1);
        expect(rails(grandBtn)).toBe(2);
        // Indented items still trigger their action
        fireEvent.click(childBtn);
        expect(mockAction2).toHaveBeenCalled();
        // sanity: container rendered
        expect(container).toBeTruthy();
    });

    it('opens a submenu on hover and fires the child action', () => {
        const childAction = vi.fn();
        render(
            <ContextMenu
                x={100}
                y={100}
                items={[
                    {
                        label: 'Move to Group',
                        submenu: [{label: 'tests', action: childAction, indent: 0}],
                    },
                ]}
                onClose={mockOnClose}
            />,
        );

        // Submenu items are hidden until hover
        expect(screen.queryByText('tests')).toBeNull();

        const parent = screen.getByText('Move to Group').closest('div')!;
        fireEvent.mouseEnter(parent);

        const child = screen.getByText('tests');
        expect(child).toBeInTheDocument();
        fireEvent.click(child);
        expect(childAction).toHaveBeenCalled();
        expect(mockOnClose).toHaveBeenCalled();
    });

    it('opens a submenu on click so it works without hover', () => {
        const childAction = vi.fn();
        render(
            <ContextMenu
                x={100}
                y={100}
                items={[
                    {
                        label: 'Filter by this value',
                        submenu: [{label: 'Equals', action: childAction}],
                    },
                ]}
                onClose={mockOnClose}
            />,
        );

        const trigger = screen.getByText('Filter by this value').closest('button')!;
        expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
        expect(trigger).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByText('Equals')).toBeNull();

        fireEvent.click(trigger);
        expect(trigger).toHaveAttribute('aria-expanded', 'true');
        // Opening the submenu doesn't close the menu.
        expect(mockOnClose).not.toHaveBeenCalled();

        fireEvent.click(screen.getByText('Equals'));
        expect(childAction).toHaveBeenCalled();
        expect(mockOnClose).toHaveBeenCalled();
    });

    it('renders a badge chip in place of the icon and a mono header', () => {
        render(
            <ContextMenu
                x={100}
                y={100}
                items={[
                    {label: 'created_at', header: true, mono: true, hint: '2026-01-10 03:00:00'},
                    {label: 'Greater than', badge: '>', action: mockAction1},
                ]}
                onClose={mockOnClose}
            />,
        );

        const header = screen.getByText('created_at').parentElement!;
        expect(header).toHaveClass('font-mono');
        expect(header).not.toHaveClass('uppercase');
        expect(screen.getByTitle('2026-01-10 03:00:00')).toHaveTextContent('2026-01-10 03:00:00');

        const badge = screen.getByText('>');
        expect(badge).toHaveClass('font-mono');
        fireEvent.click(screen.getByText('Greater than'));
        expect(mockAction1).toHaveBeenCalled();
    });

    it('opens a submenu when its button receives keyboard focus', () => {
        render(
            <ContextMenu
                x={100}
                y={100}
                items={[
                    {label: 'Copy name', submenu: [{label: 'Quoted name', action: mockAction1}]},
                ]}
                onClose={mockOnClose}
            />,
        );

        const parent = screen.getByRole('button', {name: 'Copy name'});
        expect(parent).toHaveAttribute('aria-expanded', 'false');
        fireEvent.focus(parent);
        expect(parent).toHaveAttribute('aria-expanded', 'true');
        fireEvent.click(screen.getByRole('button', {name: 'Quoted name'}));
        expect(mockAction1).toHaveBeenCalledOnce();
        expect(mockOnClose).toHaveBeenCalledOnce();
    });

    it('moves keyboard focus into and out of a submenu', () => {
        render(
            <ContextMenu
                x={100}
                y={100}
                items={[
                    {label: 'Copy name', submenu: [{label: 'Quoted name', action: mockAction1}]},
                ]}
                onClose={mockOnClose}
            />,
        );

        const trigger = screen.getByRole('button', {name: 'Copy name'});
        act(() => trigger.focus());
        fireEvent.keyDown(trigger, {key: 'ArrowRight'});
        const child = screen.getByRole('button', {name: 'Quoted name'});
        expect(child).toHaveFocus();

        fireEvent.keyDown(child, {key: 'ArrowLeft'});
        expect(trigger).toHaveFocus();
        expect(trigger).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByRole('button', {name: 'Quoted name'})).toBeNull();
        expect(mockOnClose).not.toHaveBeenCalled();
    });

    it('closes only the submenu on Escape, then closes it when focus leaves', () => {
        render(
            <ContextMenu
                x={100}
                y={100}
                items={[
                    {label: 'Copy name', submenu: [{label: 'Quoted name', action: mockAction1}]},
                    {label: 'Delete', action: mockAction2},
                ]}
                onClose={mockOnClose}
            />,
        );

        const trigger = screen.getByRole('button', {name: 'Copy name'});
        act(() => trigger.focus());
        fireEvent.keyDown(trigger, {key: 'ArrowRight'});
        const child = screen.getByRole('button', {name: 'Quoted name'});
        fireEvent.keyDown(child, {key: 'Escape'});
        expect(trigger).toHaveFocus();
        expect(trigger).toHaveAttribute('aria-expanded', 'false');
        expect(mockOnClose).not.toHaveBeenCalled();

        act(() => screen.getByRole('button', {name: 'Delete'}).focus());
        act(() => trigger.focus());
        expect(trigger).toHaveAttribute('aria-expanded', 'true');
        fireEvent.keyDown(trigger, {key: 'Escape'});
        expect(trigger).toHaveAttribute('aria-expanded', 'false');
        expect(mockOnClose).not.toHaveBeenCalled();

        act(() => screen.getByRole('button', {name: 'Delete'}).focus());
        act(() => trigger.focus());
        act(() => screen.getByRole('button', {name: 'Delete'}).focus());
        expect(trigger).toHaveAttribute('aria-expanded', 'false');
    });

    it.each([true, false])('handles pointer leave with pointer focus: %s', (pointerFocus) => {
        vi.useFakeTimers();
        try {
            render(
                <ContextMenu
                    x={100}
                    y={100}
                    items={[
                        {
                            label: 'Copy name',
                            submenu: [{label: 'Quoted name', action: mockAction1}],
                        },
                    ]}
                    onClose={mockOnClose}
                />,
            );
            const trigger = screen.getByRole('button', {name: 'Copy name'});
            if (pointerFocus) fireEvent.pointerDown(trigger);
            act(() => trigger.focus());
            expect(trigger).toHaveAttribute('aria-expanded', 'true');
            fireEvent.mouseLeave(trigger.parentElement!);
            act(() => vi.advanceTimersByTime(120));
            expect(trigger).toHaveAttribute('aria-expanded', String(!pointerFocus));
            expect(mockOnClose).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it('opens to the left of the click in a right-to-left page, also inside a left-to-right grid', () => {
        document.documentElement.style.direction = 'rtl';
        try {
            render(
                <div dir="ltr">
                    <ContextMenu x={900} y={100} items={defaultItems} onClose={mockOnClose} />
                </div>,
            );
            const menu = screen.getByText('Item 1').closest<HTMLElement>('.fixed')!;
            expect(menu.dir).toBe('rtl');
            expect(menu.style.right).toBe('124px');
            expect(menu.style.left).toBe('');
        } finally {
            document.documentElement.style.direction = '';
        }
    });

    it('handles many menu items', () => {
        const manyItems = Array.from({length: 10}, (_, i) => ({
            label: `Item ${i + 1}`,
            action: vi.fn(),
        }));

        render(<ContextMenu x={100} y={100} items={manyItems} onClose={mockOnClose} />);

        manyItems.forEach((item) => {
            expect(screen.getByText(item.label)).toBeInTheDocument();
        });
    });
});
