import {describe, it, expect, vi} from 'vitest';
import {act, render, screen, fireEvent} from '@testing-library/react';
import {invoke} from '@tauri-apps/api/core';
import {InstallGate} from '@/components/modals/connection/InstallGate';
import type {CatalogueDriver} from '@/utils/connectionCatalogue';

vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => ({openExternalUrl: vi.fn()}),
}));

const mocks = vi.hoisted(() => ({subscribe: vi.fn().mockResolvedValue(() => {})}));
vi.mock('@/hooks/useTabularisClient', () => {
    const client = {
        call: (command: string, payload: unknown) => invoke(command, payload),
        subscribe: mocks.subscribe,
    };
    return {useTabularisClient: () => client};
});

const driver = (over: Partial<CatalogueDriver> = {}): CatalogueDriver => ({
    slug: 'firestore',
    name: 'Firestore',
    engine: 'firestore',
    paradigms: ['document'],
    verified: true,
    installed: false,
    installedVersion: null,
    latestVersion: '0.3.6',
    isBuiltin: false,
    platformSupported: true,
    downloads: 10,
    updateAvailable: false,
    icon: null,
    color: null,
    ...over,
});

describe('InstallGate', () => {
    it('shows a solid install button with the latest version when supported', () => {
        render(
            <InstallGate driver={driver()} status="idle" onInstall={vi.fn()} onBack={vi.fn()} />,
        );
        expect(
            screen.getByRole('button', {name: /connectionCatalogue\.installVersion/i}),
        ).toBeInTheDocument();
    });

    it('shows the download of the Node.js the driver needs', () => {
        render(
            <InstallGate
                driver={driver()}
                status="installing"
                onInstall={vi.fn()}
                onBack={vi.fn()}
            />,
        );
        const [event, handler] = mocks.subscribe.mock.calls.at(-1)!;
        expect(event).toBe('plugin-install-progress');
        const progress = {phase: 'downloading', version: '24.1.0', downloadedBytes: 1};
        act(() => handler({...progress, pluginId: 'firestore', totalBytes: 2}));
        expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50');
    });

    it('hides the code of a missing Node.js', () => {
        render(
            <InstallGate
                driver={driver()}
                status="error"
                error="NODE_RUNTIME_UNAVAILABLE: Offline."
                onInstall={vi.fn()}
                onBack={vi.fn()}
            />,
        );
        expect(screen.getByText('Offline.')).toBeInTheDocument();
    });

    it('calls onInstall with slug + latest version', () => {
        const onInstall = vi.fn();
        render(
            <InstallGate driver={driver()} status="idle" onInstall={onInstall} onBack={vi.fn()} />,
        );
        screen.getByRole('button', {name: /connectionCatalogue\.installVersion/i}).click();
        expect(onInstall).toHaveBeenCalledWith('firestore', '0.3.6');
    });

    it('shows an unavailable message and no install button when the platform is unsupported', () => {
        render(
            <InstallGate
                driver={driver({platformSupported: false})}
                status="idle"
                onInstall={vi.fn()}
                onBack={vi.fn()}
            />,
        );
        expect(screen.getByText(/connectionCatalogue\.noReleaseTitle/i)).toBeInTheDocument();
        expect(screen.queryByRole('button', {name: /installVersion/i})).not.toBeInTheDocument();
    });

    it('opens the README modal from the More details link', async () => {
        vi.mocked(invoke).mockResolvedValue({
            html: '<p>readme body</p>',
            locale: 'en',
            available_locales: ['en'],
            documentation_url: null,
        });
        render(
            <InstallGate driver={driver()} status="idle" onInstall={vi.fn()} onBack={vi.fn()} />,
        );
        fireEvent.click(screen.getByRole('button', {name: /connectionCatalogue\.viewDetails/i}));
        expect(await screen.findByText(/connectionCatalogue\.readmeSubtitle/i)).toBeInTheDocument();
        expect(await screen.findByText('readme body')).toBeInTheDocument();
    });

    it('hides the More details link for built-in drivers', () => {
        render(
            <InstallGate
                driver={driver({isBuiltin: true})}
                status="idle"
                onInstall={vi.fn()}
                onBack={vi.fn()}
            />,
        );
        expect(
            screen.queryByRole('button', {name: /connectionCatalogue\.viewDetails/i}),
        ).not.toBeInTheDocument();
    });

    it('shows a retry label on error', () => {
        render(
            <InstallGate
                driver={driver()}
                status="error"
                error="No 0.3.6 release exists"
                onInstall={vi.fn()}
                onBack={vi.fn()}
            />,
        );
        expect(screen.getByText(/no 0\.3\.6 release exists/i)).toBeInTheDocument();
        expect(
            screen.getByRole('button', {name: /connectionCatalogue\.retryInstall/i}),
        ).toBeInTheDocument();
    });
});
