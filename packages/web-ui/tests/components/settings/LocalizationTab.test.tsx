import {I18nProvider} from '@lingui/react';
import {act, render, screen, waitFor} from '@testing-library/react';
import {isTauri} from '@tauri-apps/api/core';
import {Tolgee} from '@tolgee/web';
import i18next from 'i18next';
import {describe, expect, it, vi} from 'vitest';

import {LocalizationTab} from '@/components/settings/LocalizationTab';
import {dynamicActivate, i18n} from '@/i18n/lingui';
import {startTranslationUpdates} from '@/i18n/translationUpdates';

vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({settings: {language: 'auto'}, updateSetting: vi.fn()}),
}));
vi.mock('@tolgee/web', () => ({Tolgee: vi.fn()}));

describe('LocalizationTab', () => {
    it('updates Lingui labels when the selected app language changes', async () => {
        await i18next.init({
            lng: 'en',
            resources: {
                en: {translation: {ready: 'Ready'}},
                'pt-BR': {translation: {ready: 'Pronto'}},
                'zh-TW': {translation: {ready: '就緒'}},
            },
        });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ok: false}));
        const stop = await startTranslationUpdates();
        try {
            render(
                <I18nProvider i18n={i18n}>
                    <LocalizationTab />
                </I18nProvider>,
            );
            expect(screen.getByRole('heading', {name: 'Localization'})).toBeInTheDocument();

            await act(() => i18next.changeLanguage('pt-BR'));
            expect(await screen.findByRole('heading', {name: 'Localização'})).toBeInTheDocument();
            expect(screen.getByText('Fuso Horário')).toBeInTheDocument();

            await act(() => i18next.changeLanguage('zh-TW'));
            expect(await screen.findByRole('heading', {name: '本機化'})).toBeInTheDocument();
            expect(screen.getByText('時區')).toBeInTheDocument();
        } finally {
            stop();
            vi.unstubAllGlobals();
        }
    });

    it('loads the SDK only in browser translation mode and wraps labels with PO keys', async () => {
        await dynamicActivate('en');
        const url = window.location.href;
        vi.mocked(isTauri).mockReturnValue(false);
        const unsubscribe = vi.fn();
        const wrap = vi.fn(({translation}: {translation: string}) => translation);
        const stop = vi.fn();
        let runningListener: ((event: {value: boolean}) => void) | undefined;
        let connected = false;
        const init = vi.fn((_options: Parameters<ReturnType<typeof Tolgee>['init']>[0]) => ({
            on: (_name: string, listener: typeof runningListener) => {
                runningListener = listener;
                return {unsubscribe};
            },
            run: async () => runningListener?.({value: true}),
            getLanguage: () => 'en',
            isDev: () => connected,
            stop,
            wrap,
        }));
        // The extension supplies credentials and restarts the SDK after connecting.
        vi.mocked(Tolgee).mockReturnValue({init} as unknown as ReturnType<typeof Tolgee>);

        const renderTab = () =>
            render(
                <I18nProvider i18n={i18n}>
                    <LocalizationTab />
                </I18nProvider>,
            );
        try {
            window.history.replaceState(null, '', '/settings?tab=localization');
            const normal = renderTab();
            expect(screen.getByRole('link', {name: 'Translate in context'})).toHaveAttribute(
                'href',
                expect.stringContaining('tab=localization&translate=1'),
            );
            expect(Tolgee).not.toHaveBeenCalled();
            normal.unmount();

            window.history.replaceState(null, '', '/settings?tab=localization&translate=1');
            const active = renderTab();
            expect(
                screen.getByText(
                    'Connect the Tolgee Tools browser extension to start suggesting translations.',
                ),
            ).toBeInTheDocument();
            await waitFor(() => expect(init).toHaveBeenCalledOnce());
            expect(init.mock.calls[0]?.[0]).toMatchObject({
                apiUrl: 'https://app.tolgee.io',
                projectId: 32587,
                language: 'en',
            });
            expect(init.mock.calls[0]?.[0]).not.toHaveProperty('apiKey');
            expect(wrap).not.toHaveBeenCalled();
            act(() => {
                connected = true;
                runningListener?.({value: false});
                runningListener?.({value: true});
            });
            expect(wrap).toHaveBeenCalledWith({key: 'Localization', translation: 'Localization'});
            expect(wrap).toHaveBeenCalledWith({key: 'Timezone', translation: 'Timezone'});
            active.unmount();
            expect(stop).toHaveBeenCalledOnce();
            expect(unsubscribe).toHaveBeenCalledOnce();
        } finally {
            window.history.replaceState(null, '', url);
            vi.mocked(isTauri).mockReturnValue(true);
            vi.mocked(Tolgee).mockReset();
        }
    });
});
