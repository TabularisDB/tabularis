import {afterEach, describe, expect, it, vi} from 'vitest';

import {
    isShortcutsOverlayKey,
    requestShortcutsOverlay,
    SHORTCUTS_OVERLAY_EVENT,
} from '@/utils/shortcutsOverlay';

function keyDownOn(target: Element, init: KeyboardEventInit = {}): KeyboardEvent {
    const event = new KeyboardEvent('keydown', {
        key: '?',
        code: 'Slash',
        shiftKey: true,
        bubbles: true,
        cancelable: true,
        ...init,
    });
    let seen: KeyboardEvent | null = null;
    const listener = (e: Event) => {
        seen = e as KeyboardEvent;
    };
    window.addEventListener('keydown', listener);
    target.dispatchEvent(event);
    window.removeEventListener('keydown', listener);
    if (!seen) throw new Error('keydown did not reach the window');
    return seen;
}

function mount(html: string): HTMLElement {
    document.body.innerHTML = html;
    const target = document.querySelector<HTMLElement>('[data-target]');
    if (!target) throw new Error('Missing target');
    return target;
}

describe('isShortcutsOverlayKey', () => {
    afterEach(() => {
        document.body.innerHTML = '';
    });

    it('accepts ? outside text fields, with or without Shift', () => {
        const button = mount('<button data-target>Run</button>');
        expect(isShortcutsOverlayKey(keyDownOn(button))).toBe(true);
        expect(isShortcutsOverlayKey(keyDownOn(button, {shiftKey: false}))).toBe(true);
        expect(isShortcutsOverlayKey(keyDownOn(document.body))).toBe(true);
    });

    it.each([
        ['an input', '<input data-target />'],
        ['a textarea', '<textarea data-target></textarea>'],
        ['a select', '<select data-target><option>a</option></select>'],
        ['a contenteditable element', '<div contenteditable="true"><p data-target>x</p></div>'],
        ['the SQL editor', '<div class="monaco-editor"><div data-target tabindex="0"></div></div>'],
        [
            'a grid cell editor',
            '<div role="grid"><div role="gridcell"><input data-target /></div></div>',
        ],
    ])('ignores ? typed in %s', (_name, html) => {
        expect(isShortcutsOverlayKey(keyDownOn(mount(html)))).toBe(false);
    });

    it.each([
        ['another key', {key: '/', shiftKey: false}],
        ['Ctrl', {ctrlKey: true}],
        ['Cmd', {metaKey: true}],
        ['Alt', {altKey: true}],
        ['a repeated key', {repeat: true}],
        ['a composing key', {isComposing: true}],
    ])('ignores %s', (_name, init) => {
        const button = mount('<button data-target>Run</button>');
        expect(isShortcutsOverlayKey(keyDownOn(button, init))).toBe(false);
    });

    it('ignores ? already handled by another listener', () => {
        const button = mount('<button data-target>Run</button>');
        button.addEventListener('keydown', (event) => event.preventDefault());
        expect(isShortcutsOverlayKey(keyDownOn(button))).toBe(false);
    });

    it('ignores ? while a dialog is open', () => {
        const button = mount(
            '<div role="dialog" aria-modal="true"><button data-target>OK</button></div>',
        );
        expect(isShortcutsOverlayKey(keyDownOn(button))).toBe(false);
    });
});

describe('requestShortcutsOverlay', () => {
    it('dispatches the overlay window event', () => {
        const listener = vi.fn();
        window.addEventListener(SHORTCUTS_OVERLAY_EVENT, listener);
        requestShortcutsOverlay();
        window.removeEventListener(SHORTCUTS_OVERLAY_EVENT, listener);
        expect(listener).toHaveBeenCalledTimes(1);
    });
});
