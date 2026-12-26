import {StrictMode} from 'react';
import {act, render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {HolidaySupport} from '@/components/layout/sidebar/HolidaySupport';
import {UI_STATE_KEYS, uiStateStore} from '@/utils/uiStateStore';
import {sharedUiStateBackend} from '../../../support/uiStateBackend';

const openExternalUrl = vi.hoisted(() => vi.fn());
vi.unmock('lucide-react');
vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => ({openExternalUrl}),
}));

const label = 'sidebar.holidayMessage';
const url = 'https://tabularis.dev/xmas-2026';

describe('HolidaySupport', () => {
    let backend: ReturnType<typeof sharedUiStateBackend>;
    let detach: () => void;

    beforeEach(() => {
        openExternalUrl.mockClear();
        backend = sharedUiStateBackend();
        detach = uiStateStore.attach(backend.client());
    });

    afterEach(() => detach());

    it('shows a persistent invitation until the link is opened', async () => {
        const user = userEvent.setup();
        render(
            <StrictMode>
                <HolidaySupport />
            </StrictMode>,
        );
        const link = await screen.findByRole('link', {name: label});
        expect(link).toHaveAttribute('href', url);
        expect(link).not.toHaveAttribute('title');
        expect(screen.getByText(label).parentElement).not.toHaveClass('invisible');
        expect(screen.getByRole('button', {name: 'common.close'})).toBeInTheDocument();
        expect(backend.data[UI_STATE_KEYS.holidayHintSeen.key]).toBeUndefined();
        expect(link.querySelector('.holiday-glow')).toHaveAttribute('aria-hidden', 'true');
        expect(openExternalUrl).not.toHaveBeenCalled();

        await user.click(screen.getByAltText(''));
        expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith(url);
        expect(link.querySelector('.holiday-glow')).toBeNull();
        expect(screen.getByText(label).parentElement).toHaveClass('invisible');
        expect(backend.data[UI_STATE_KEYS.holidayHintSeen.key]).toBe(true);
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });

    it('lets the user reopen the donation tooltip and activate it after a click', async () => {
        const user = userEvent.setup();
        render(<HolidaySupport />);
        const link = await screen.findByRole('link', {name: label});
        await user.click(link);
        await user.unhover(link);
        await user.hover(link);
        expect(link.querySelector('.holiday-glow')).toBeNull();
        await user.click(screen.getByText(label));
        expect(openExternalUrl).toHaveBeenNthCalledWith(2, url);
    });

    it.each([true, false])('persists only an explicit dismissal (closed = %s)', async (closed) => {
        const user = userEvent.setup();
        const view = render(<HolidaySupport />);
        const firstLink = await screen.findByRole('link', {name: label});
        expect(firstLink.querySelector('.holiday-glow')).toBeInTheDocument();
        if (closed) {
            await user.click(screen.getByRole('button', {name: 'common.close'}));
            expect(firstLink).toHaveFocus();
            expect(openExternalUrl).not.toHaveBeenCalled();
        }
        view.unmount();
        detach();
        uiStateStore.reset();
        detach = uiStateStore.attach(backend.client());

        render(<HolidaySupport />);
        const link = await screen.findByRole('link', {name: label});
        expect(link).toHaveAttribute('href', url);
        if (closed) {
            expect(link.querySelector('.holiday-glow')).toBeNull();
            expect(screen.queryByRole('button')).not.toBeInTheDocument();
            expect(screen.getByText(label).parentElement).toHaveClass(
                'invisible',
                'group-hover:visible',
                'group-focus-visible:visible',
            );
        } else {
            expect(link.querySelector('.holiday-glow')).toBeInTheDocument();
            expect(screen.getByRole('button', {name: 'common.close'})).toBeInTheDocument();
            expect(screen.getByText(label).parentElement).not.toHaveClass('invisible');
        }
    });

    it('allows silencing the glow with Escape without losing the keyboard link', async () => {
        const user = userEvent.setup();
        render(<HolidaySupport />);
        const link = await screen.findByRole('link', {name: label});
        await user.tab();
        await user.tab();
        expect(screen.getByRole('button', {name: 'common.close'})).toHaveFocus();
        await user.keyboard('{Escape}');
        expect(screen.getByText(label).parentElement).toHaveClass('invisible');
        expect(link.querySelector('.holiday-glow')).toBeNull();
        expect(link).toHaveFocus();
        expect(openExternalUrl).not.toHaveBeenCalled();
        await user.keyboard('{Enter}');
        expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith(url);
    });

    it('keeps only the decoration while loading and after opting out of support requests', async () => {
        detach();
        uiStateStore.reset();
        backend.data[UI_STATE_KEYS.supportPromptDismissed.key] = true;
        render(<HolidaySupport />);
        expect(screen.queryByRole('link')).not.toBeInTheDocument();
        await act(async () => {
            detach = uiStateStore.attach(backend.client());
        });
        expect(uiStateStore.isReady()).toBe(true);
        expect(screen.getByAltText('')).toBeInTheDocument();
        expect(screen.queryByRole('link')).not.toBeInTheDocument();
        expect(backend.data[UI_STATE_KEYS.holidayHintSeen.key]).toBeUndefined();
    });
});
