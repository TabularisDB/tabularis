import {beforeEach, describe, expect, it, vi} from 'vitest';
const getCurrentWindow = vi.fn();
const focusWindowOnActiveSpace = vi.fn();
const focusPlatform = {focusWindowOnActiveSpace};
const notify = vi.fn().mockResolvedValue('shown');

vi.mock('@tauri-apps/api/window', () => ({
    UserAttentionType: {
        Critical: 1,
        Informational: 2,
    },
    getCurrentWindow,
}));

describe('mcpApprovalAttention', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        vi.resetModules();
        notify.mockResolvedValue('shown');
    });

    it('restores minimized and hidden state after approval attention', async () => {
        const appWindow = {
            isAlwaysOnTop: vi.fn().mockResolvedValue(false),
            isVisible: vi.fn().mockResolvedValue(false),
            isMinimized: vi.fn().mockResolvedValue(true),
            setAlwaysOnTop: vi.fn().mockResolvedValue(undefined),
            show: vi.fn().mockResolvedValue(undefined),
            hide: vi.fn().mockResolvedValue(undefined),
            minimize: vi.fn().mockResolvedValue(undefined),
            unminimize: vi.fn().mockResolvedValue(undefined),
            setFocus: vi.fn().mockResolvedValue(undefined),
            requestUserAttention: vi.fn().mockResolvedValue(undefined),
        };
        getCurrentWindow.mockReturnValue(appWindow);

        const attention = await import('@/utils/mcpApprovalAttention');

        await attention.focusWindowForApproval('approval-1', focusPlatform);
        await attention.restoreWindowAlwaysOnTop('approval-1');

        expect(appWindow.show).toHaveBeenCalledTimes(1);
        expect(appWindow.unminimize).toHaveBeenCalledTimes(1);
        expect(appWindow.setAlwaysOnTop).toHaveBeenNthCalledWith(1, true);
        expect(appWindow.setAlwaysOnTop).toHaveBeenNthCalledWith(2, false);
        expect(appWindow.minimize).toHaveBeenCalledTimes(1);
        expect(appWindow.hide).toHaveBeenCalledTimes(1);
    });

    it('does not force top-most when always-on-top snapshot capture fails', async () => {
        const appWindow = {
            isAlwaysOnTop: vi.fn().mockRejectedValue(new Error('boom')),
            isVisible: vi.fn().mockResolvedValue(true),
            isMinimized: vi.fn().mockResolvedValue(false),
            setAlwaysOnTop: vi.fn().mockResolvedValue(undefined),
            show: vi.fn().mockResolvedValue(undefined),
            hide: vi.fn().mockResolvedValue(undefined),
            minimize: vi.fn().mockResolvedValue(undefined),
            unminimize: vi.fn().mockResolvedValue(undefined),
            setFocus: vi.fn().mockResolvedValue(undefined),
            requestUserAttention: vi.fn().mockResolvedValue(undefined),
        };
        getCurrentWindow.mockReturnValue(appWindow);

        const attention = await import('@/utils/mcpApprovalAttention');

        await attention.focusWindowForApproval('approval-2', focusPlatform);
        await attention.restoreWindowAlwaysOnTop('approval-2');

        expect(appWindow.show).toHaveBeenCalledTimes(1);
        expect(appWindow.unminimize).toHaveBeenCalledTimes(1);
        expect(appWindow.setAlwaysOnTop).not.toHaveBeenCalled();
        expect(appWindow.requestUserAttention).toHaveBeenCalledTimes(1);
    });

    it('preserves partial window snapshots and retries failed restores', async () => {
        const appWindow = {
            isAlwaysOnTop: vi.fn().mockRejectedValue(new Error('boom')),
            isVisible: vi.fn().mockResolvedValue(false),
            isMinimized: vi.fn().mockResolvedValue(true),
            setAlwaysOnTop: vi.fn().mockResolvedValue(undefined),
            show: vi.fn().mockResolvedValue(undefined),
            hide: vi
                .fn()
                .mockRejectedValueOnce(new Error('hide failed'))
                .mockResolvedValue(undefined),
            minimize: vi
                .fn()
                .mockRejectedValueOnce(new Error('minimize failed'))
                .mockResolvedValue(undefined),
            unminimize: vi.fn().mockResolvedValue(undefined),
            setFocus: vi.fn().mockResolvedValue(undefined),
            requestUserAttention: vi.fn().mockResolvedValue(undefined),
        };
        getCurrentWindow.mockReturnValue(appWindow);

        const attention = await import('@/utils/mcpApprovalAttention');

        await attention.focusWindowForApproval('approval-partial', focusPlatform);
        await attention.restoreWindowAlwaysOnTop('approval-partial');

        expect(appWindow.show).toHaveBeenCalledTimes(1);
        expect(appWindow.unminimize).toHaveBeenCalledTimes(1);
        expect(appWindow.setAlwaysOnTop).not.toHaveBeenCalled();
        expect(appWindow.minimize).toHaveBeenCalledTimes(1);
        expect(appWindow.hide).toHaveBeenCalledTimes(1);

        await attention.restoreWindowAlwaysOnTop('approval-partial');

        expect(appWindow.minimize).toHaveBeenCalledTimes(2);
        expect(appWindow.hide).toHaveBeenCalledTimes(2);
    });

    it('sends native notifications and still plays the short alert sound', async () => {
        const setValueAtTime = vi.fn();
        const exponentialRampToValueAtTime = vi.fn();
        const connect = vi.fn();
        const start = vi.fn();
        const stop = vi.fn();
        const close = vi.fn().mockResolvedValue(undefined);
        const oscillator = {
            type: '',
            frequency: {setValueAtTime},
            connect,
            start,
            stop,
            onended: null as (() => void) | null,
        };
        const gainNode = {
            gain: {
                setValueAtTime,
                exponentialRampToValueAtTime,
            },
            connect,
        };
        const createOscillator = vi.fn(() => oscillator);
        const createGain = vi.fn(() => gainNode);
        const audioContext = vi.fn().mockImplementation(function () {
            return {
                currentTime: 0,
                destination: {},
                createOscillator,
                createGain,
                close,
            };
        });
        Object.defineProperty(window, 'AudioContext', {
            configurable: true,
            value: audioContext,
        });

        const attention = await import('@/utils/mcpApprovalAttention');

        await attention.notifyApprovalRequest(
            {
                title: 'Approval needed',
                body: 'Review pending approval',
            },
            {notify},
        );

        expect(notify).toHaveBeenCalledWith({
            title: 'Approval needed',
            body: 'Review pending approval',
        });
        expect(audioContext).toHaveBeenCalledTimes(1);
        expect(createOscillator).toHaveBeenCalledTimes(1);
        expect(createGain).toHaveBeenCalledTimes(1);
    });

    it('plays the OS notification sound on Linux instead of the autoplay-blocked web audio tone', async () => {
        const originalPlatform = navigator.platform;
        Object.defineProperty(navigator, 'platform', {
            configurable: true,
            value: 'Linux x86_64',
        });

        const audioContext = vi.fn();
        Object.defineProperty(window, 'AudioContext', {
            configurable: true,
            value: audioContext,
        });

        const attention = await import('@/utils/mcpApprovalAttention');

        await attention.notifyApprovalRequest(
            {
                title: 'Approval needed',
                body: 'Review pending approval',
            },
            {notify},
        );

        expect(notify).toHaveBeenCalledWith({
            title: 'Approval needed',
            body: 'Review pending approval',
            sound: 'message-new-instant',
        });
        // WebKitGTK keeps the programmatic AudioContext suspended, so on Linux we
        // rely on the OS notification sound and never attempt the in-page tone.
        expect(audioContext).not.toHaveBeenCalled();

        Object.defineProperty(navigator, 'platform', {
            configurable: true,
            value: originalPlatform,
        });
    });

    it('still plays the short alert sound when notification permission is denied', async () => {
        notify.mockResolvedValue('permission-denied');

        const createOscillator = vi.fn(() => ({
            type: '',
            frequency: {setValueAtTime: vi.fn()},
            connect: vi.fn(),
            start: vi.fn(),
            stop: vi.fn(),
            onended: null,
        }));
        const createGain = vi.fn(() => ({
            gain: {
                setValueAtTime: vi.fn(),
                exponentialRampToValueAtTime: vi.fn(),
            },
            connect: vi.fn(),
        }));
        const audioContext = vi.fn().mockImplementation(function () {
            return {
                currentTime: 0,
                destination: {},
                createOscillator,
                createGain,
                close: vi.fn().mockResolvedValue(undefined),
            };
        });
        Object.defineProperty(window, 'AudioContext', {
            configurable: true,
            value: audioContext,
        });

        const attention = await import('@/utils/mcpApprovalAttention');

        await attention.notifyApprovalRequest(
            {
                title: 'Approval needed',
                body: 'Review pending approval',
            },
            {notify},
        );

        expect(notify).toHaveBeenCalledOnce();
        expect(audioContext).toHaveBeenCalledTimes(1);
        expect(createOscillator).toHaveBeenCalledTimes(1);
    });

    it.each([
        {name: 'focuses the window on the active Space', fails: false},
        {name: 'falls back to a plain focus when the native command fails', fails: true},
    ])('$name', async ({fails}) => {
        if (fails) focusWindowOnActiveSpace.mockRejectedValue(new Error('boom'));
        const appWindow = {
            isAlwaysOnTop: vi.fn().mockResolvedValue(false),
            isVisible: vi.fn().mockResolvedValue(true),
            isMinimized: vi.fn().mockResolvedValue(false),
            setAlwaysOnTop: vi.fn().mockResolvedValue(undefined),
            show: vi.fn().mockResolvedValue(undefined),
            unminimize: vi.fn().mockResolvedValue(undefined),
            setFocus: vi.fn().mockResolvedValue(undefined),
            requestUserAttention: vi.fn().mockResolvedValue(undefined),
        };
        getCurrentWindow.mockReturnValue(appWindow);
        const attention = await import('@/utils/mcpApprovalAttention');

        await attention.focusWindowForApproval('approval-1', focusPlatform);

        expect(focusWindowOnActiveSpace).toHaveBeenCalledOnce();
        expect(appWindow.setFocus).toHaveBeenCalledTimes(fails ? 1 : 0);
    });

    describe('consecutive approvals', () => {
        // Keeps real window state, so the tests check where the window ends up.
        function createStatefulWindow(initial: Partial<Record<'top' | 'minimized', boolean>> = {}) {
            const state = {top: false, minimized: false, ...initial};
            const appWindow = {
                isAlwaysOnTop: vi.fn(async () => state.top),
                isVisible: vi.fn(async () => true),
                isMinimized: vi.fn(async () => state.minimized),
                setAlwaysOnTop: vi.fn(async (value: boolean) => {
                    state.top = value;
                }),
                show: vi.fn(async () => {}),
                hide: vi.fn(async () => {}),
                minimize: vi.fn(async () => {
                    state.minimized = true;
                }),
                unminimize: vi.fn(async () => {
                    state.minimized = false;
                }),
                setFocus: vi.fn(async () => {}),
                requestUserAttention: vi.fn(async () => {}),
            };
            getCurrentWindow.mockReturnValue(appWindow);
            return {state, appWindow};
        }

        it('restores the original state when one approval directly follows another', async () => {
            const {state} = createStatefulWindow({minimized: true});
            const attention = await import('@/utils/mcpApprovalAttention');

            await attention.focusWindowForApproval('approval-A', focusPlatform);
            await attention.focusWindowForApproval('approval-B', focusPlatform);
            expect(state).toEqual({top: true, minimized: false});

            await attention.restoreWindowAlwaysOnTop('approval-B');
            expect(state).toEqual({top: false, minimized: true});
        });

        it('keeps a window on top when it already was before the approvals', async () => {
            const {state} = createStatefulWindow({top: true});
            const attention = await import('@/utils/mcpApprovalAttention');

            await attention.focusWindowForApproval('approval-A', focusPlatform);
            await attention.focusWindowForApproval('approval-B', focusPlatform);
            await attention.restoreWindowAlwaysOnTop('approval-B');

            expect(state.top).toBe(true);
        });

        it('restores the original state when an approval arrives during a restore', async () => {
            const {state} = createStatefulWindow();
            const attention = await import('@/utils/mcpApprovalAttention');

            await attention.focusWindowForApproval('approval-A', focusPlatform);
            const restoring = attention.restoreWindowAlwaysOnTop('approval-A');
            const focusing = attention.focusWindowForApproval('approval-B', focusPlatform);
            await Promise.all([restoring, focusing]);
            expect(state.top).toBe(true);

            await attention.restoreWindowAlwaysOnTop('approval-B');
            expect(state.top).toBe(false);
        });

        it('restores the original state when an approval ends while it is being focused', async () => {
            const {state} = createStatefulWindow();
            const attention = await import('@/utils/mcpApprovalAttention');

            const focusing = attention.focusWindowForApproval('approval-A', focusPlatform);
            const restoring = attention.restoreWindowAlwaysOnTop('approval-A');
            await Promise.all([focusing, restoring]);

            expect(state.top).toBe(false);
        });

        it('restores the original state when the last approval ends before its focus starts', async () => {
            const {state} = createStatefulWindow({minimized: true});
            let releaseFocus = () => {};
            focusWindowOnActiveSpace.mockReturnValueOnce(
                new Promise<void>((resolve) => {
                    releaseFocus = resolve;
                }),
            );
            const attention = await import('@/utils/mcpApprovalAttention');

            const focusingA = attention.focusWindowForApproval('approval-A', focusPlatform);
            await vi.waitFor(() => expect(focusWindowOnActiveSpace).toHaveBeenCalledTimes(1));
            const focusingB = attention.focusWindowForApproval('approval-B', focusPlatform);
            const restoringB = attention.restoreWindowAlwaysOnTop('approval-B');
            releaseFocus();
            await Promise.all([focusingA, focusingB, restoringB]);

            expect(state).toEqual({top: false, minimized: true});
        });

        it('stays on top when a finished approval is restored while a newer one is open', async () => {
            const {state} = createStatefulWindow();
            const attention = await import('@/utils/mcpApprovalAttention');

            await attention.focusWindowForApproval('approval-A', focusPlatform);
            await attention.focusWindowForApproval('approval-B', focusPlatform);
            await attention.restoreWindowAlwaysOnTop('approval-A');
            expect(state.top).toBe(true);

            await attention.restoreWindowAlwaysOnTop('approval-B');
            expect(state.top).toBe(false);
        });

        it('recovers the original state on the next approval after a failed restore', async () => {
            const {state, appWindow} = createStatefulWindow();
            const attention = await import('@/utils/mcpApprovalAttention');

            await attention.focusWindowForApproval('approval-A', focusPlatform);
            appWindow.setAlwaysOnTop.mockRejectedValueOnce(new Error('restore failed'));
            await attention.restoreWindowAlwaysOnTop('approval-A');
            expect(state.top).toBe(true);

            await attention.focusWindowForApproval('approval-B', focusPlatform);
            await attention.restoreWindowAlwaysOnTop('approval-B');
            expect(state.top).toBe(false);
        });
    });

    it('resumes suspended audio contexts before playing the short alert sound', async () => {
        const setValueAtTime = vi.fn();
        const exponentialRampToValueAtTime = vi.fn();
        const connect = vi.fn();
        const start = vi.fn();
        const stop = vi.fn();
        const close = vi.fn().mockResolvedValue(undefined);
        const resume = vi.fn();
        const oscillator = {
            type: '',
            frequency: {setValueAtTime},
            connect,
            start,
            stop,
            onended: null as (() => void) | null,
        };
        const gainNode = {
            gain: {
                setValueAtTime,
                exponentialRampToValueAtTime,
            },
            connect,
        };
        const audioContext = vi.fn().mockImplementation(function () {
            return {
                currentTime: 0,
                destination: {},
                state: 'suspended',
                createOscillator: vi.fn(() => oscillator),
                createGain: vi.fn(() => gainNode),
                resume: resume.mockImplementation(function (this: {state: string}) {
                    this.state = 'running';
                    return Promise.resolve();
                }),
                close,
            };
        });
        Object.defineProperty(window, 'AudioContext', {
            configurable: true,
            value: audioContext,
        });

        const attention = await import('@/utils/mcpApprovalAttention');

        await attention.notifyApprovalRequest(
            {
                title: 'Approval needed',
                body: 'Review pending approval',
            },
            {notify},
        );

        await Promise.resolve();

        expect(resume).toHaveBeenCalledTimes(1);
        expect(start).toHaveBeenCalledTimes(1);
        expect(stop).toHaveBeenCalledTimes(1);
    });
});
