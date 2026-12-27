import {act, render, screen} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import {createInstance} from 'i18next';
import {
    NodeRuntimeProgressBar,
    PluginNodeRuntimeProgress,
} from '@/components/plugins/NodeRuntimeProgressBar';
import en from '@/i18n/locales/en.json';
import type {PluginInstallProgress} from '@/types/plugins';

const i18n = createInstance();
await i18n.init({lng: 'en', resources: {en: {translation: en}}});
vi.mock('react-i18next', () => ({useTranslation: () => ({t: i18n.t.bind(i18n)})}));
const mocks = vi.hoisted(() => ({subscribe: vi.fn().mockResolvedValue(() => {})}));
vi.mock('@/hooks/useTabularisClient', () => {
    const client = {subscribe: mocks.subscribe};
    return {useTabularisClient: () => client};
});

const MB = 1024 * 1024;

describe('NodeRuntimeProgressBar', () => {
    it('shows how much of Node.js is here', () => {
        render(
            <NodeRuntimeProgressBar
                progress={{
                    phase: 'downloading',
                    version: '24.1.0',
                    downloadedBytes: 8 * MB,
                    totalBytes: 32 * MB,
                }}
            />,
        );
        expect(screen.getByText('8.0 MB / 32.0 MB')).toBeInTheDocument();
        expect(
            screen.getByRole('progressbar', {name: 'Downloading Node.js 24.1.0…'}),
        ).toHaveAttribute('aria-valuenow', '25');
    });

    it('has no value while the size is unknown or Node.js is unpacked', () => {
        const progress = {version: '24.1.0', downloadedBytes: 8 * MB, totalBytes: null};
        const {rerender} = render(
            <NodeRuntimeProgressBar progress={{...progress, phase: 'downloading'}} />,
        );
        expect(screen.getByText('8.0 MB')).toBeInTheDocument();
        expect(screen.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow');

        rerender(<NodeRuntimeProgressBar progress={{...progress, phase: 'unpacking'}} />);
        expect(
            screen.getByRole('progressbar', {name: 'Preparing Node.js 24.1.0…'}),
        ).not.toHaveAttribute('aria-valuenow');
        expect(screen.queryByText('8.0 MB')).not.toBeInTheDocument();
    });
});

describe('PluginNodeRuntimeProgress', () => {
    it('shows only the download of its own plugin', () => {
        render(<PluginNodeRuntimeProgress pluginId="neon" />);
        const emit = mocks.subscribe.mock.calls[0][1] as (event: PluginInstallProgress) => void;
        const event = {
            phase: 'downloading' as const,
            version: '24.1.0',
            downloadedBytes: 1,
            totalBytes: 2,
        };
        act(() => emit({...event, pluginId: 'supabase'}));
        expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
        act(() => emit({...event, pluginId: 'neon'}));
        expect(screen.getByRole('progressbar')).toBeInTheDocument();
    });
});
