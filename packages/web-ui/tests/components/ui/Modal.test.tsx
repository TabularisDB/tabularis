import {describe, it, expect, vi, afterEach} from 'vitest';
import {act, fireEvent, render, screen} from '@testing-library/react';
import {Modal} from '@/components/ui/Modal';

describe('Modal', () => {
    const originalVisualViewport = window.visualViewport;

    afterEach(() => {
        Object.defineProperty(window, 'visualViewport', {
            value: originalVisualViewport,
            configurable: true,
            writable: true,
        });
    });

    it('marks the backdrop with data-modal-overlay and preserves desktop classes', () => {
        render(
            <Modal isOpen onClose={vi.fn()}>
                <div role="dialog" aria-modal="true" className="w-[480px]">
                    Hello
                </div>
            </Modal>,
        );

        const overlay = document.querySelector('[data-modal-overlay]') as HTMLElement;
        expect(overlay).toBeInTheDocument();
        expect(overlay).not.toHaveAttribute('data-modal-fullscreen');
        expect(overlay).toHaveClass('fixed', 'inset-0', 'flex', 'items-center', 'justify-center');
    });

    it('sets data-modal-fullscreen when fullScreenOnCompact is true', () => {
        render(
            <Modal isOpen onClose={vi.fn()} fullScreenOnCompact>
                <div role="dialog" aria-modal="true">
                    Complex Form
                </div>
            </Modal>,
        );

        const overlay = document.querySelector('[data-modal-overlay]') as HTMLElement;
        expect(overlay).toHaveAttribute('data-modal-fullscreen', 'true');
    });

    it('tracks visualViewport height and offset when the software keyboard opens', () => {
        const listeners = new Map<string, Set<() => void>>();
        const vv = {
            width: 390,
            height: 420,
            offsetTop: 12,
            offsetLeft: 0,
            scale: 1,
            addEventListener: vi.fn((type: string, cb: () => void) => {
                if (!listeners.has(type)) listeners.set(type, new Set());
                listeners.get(type)!.add(cb);
            }),
            removeEventListener: vi.fn((type: string, cb: () => void) => {
                listeners.get(type)?.delete(cb);
            }),
        };
        Object.defineProperty(window, 'innerHeight', {
            value: 844,
            configurable: true,
            writable: true,
        });
        Object.defineProperty(window, 'visualViewport', {
            value: vv,
            configurable: true,
            writable: true,
        });

        const {unmount} = render(
            <Modal isOpen onClose={vi.fn()}>
                <div role="dialog">Keyboard test</div>
            </Modal>,
        );

        const overlay = document.querySelector('[data-modal-overlay]') as HTMLElement;
        expect(overlay.style.getPropertyValue('--modal-viewport-top')).toBe('12px');
        expect(overlay.style.getPropertyValue('--modal-viewport-height')).toBe('420px');

        // Simulate keyboard closing
        vv.height = 844;
        vv.offsetTop = 0;
        act(() => {
            listeners.get('resize')?.forEach((cb) => cb());
        });
        expect(overlay.style.getPropertyValue('--modal-viewport-height')).toBe('');

        unmount();
        expect(vv.removeEventListener).toHaveBeenCalledWith('resize', expect.any(Function));
        expect(vv.removeEventListener).toHaveBeenCalledWith('scroll', expect.any(Function));
    });

    it('closes nested modals in LIFO order on Escape', () => {
        const closeOuter = vi.fn();
        const closeInner = vi.fn();

        const {rerender} = render(
            <>
                <Modal isOpen onClose={closeOuter}>
                    <div role="dialog">Outer</div>
                </Modal>
                <Modal isOpen onClose={closeInner}>
                    <div role="dialog">Inner</div>
                </Modal>
            </>,
        );

        fireEvent.keyDown(window, {key: 'Escape'});
        expect(closeInner).toHaveBeenCalledTimes(1);
        expect(closeOuter).not.toHaveBeenCalled();

        rerender(
            <>
                <Modal isOpen onClose={closeOuter}>
                    <div role="dialog">Outer</div>
                </Modal>
                <Modal isOpen={false} onClose={closeInner}>
                    <div role="dialog">Inner</div>
                </Modal>
            </>,
        );

        fireEvent.keyDown(window, {key: 'Escape'});
        expect(closeOuter).toHaveBeenCalledTimes(1);
    });

    it('respects closeOnBackdrop only when clicking the backdrop itself', () => {
        const onClose = vi.fn();
        render(
            <Modal isOpen onClose={onClose} closeOnBackdrop>
                <div role="dialog">
                    <button type="button">Inside</button>
                </div>
            </Modal>,
        );

        fireEvent.mouseDown(screen.getByRole('button', {name: 'Inside'}));
        expect(onClose).not.toHaveBeenCalled();

        const overlay = document.querySelector('[data-modal-overlay]') as HTMLElement;
        fireEvent.mouseDown(overlay);
        expect(onClose).toHaveBeenCalledTimes(1);
    });
});
