import {useEffect, useState, type RefObject} from 'react';
import type {TolgeeInstance} from '@tolgee/web';

import {i18n} from './lingui';
import {SUPPORTED_LANGUAGES} from './language';

export function useTolgeeInContext(
    enabled: boolean,
    locale: string,
    scope: RefObject<HTMLDivElement | null>,
) {
    const [session, setSession] = useState<{instance: TolgeeInstance; running: boolean}>();
    const instance = session?.instance;

    useEffect(() => {
        if (!enabled) return;

        let disposed = false;
        let sdk: TolgeeInstance | undefined;
        let unsubscribe: (() => void) | undefined;
        void import('@tolgee/web')
            .then(({Tolgee}) => {
                if (disposed) return;
                const instance = Tolgee().init({
                    apiUrl: 'https://app.tolgee.io',
                    projectId: 32587,
                    language: i18n.locale,
                    staticData: Object.fromEntries(SUPPORTED_LANGUAGES.map(({id}) => [id, {}])),
                    observerOptions: {targetElement: scope.current ?? undefined},
                });
                sdk = instance;
                ({unsubscribe} = instance.on('running', ({value}) =>
                    setSession({instance, running: value === true}),
                ));
                return instance.run();
            })
            .catch((error: unknown) => {
                if (!disposed) console.warn('Unable to start in-context translation:', error);
            });

        return () => {
            disposed = true;
            unsubscribe?.();
            sdk?.stop();
        };
    }, [enabled, scope]);

    useEffect(() => {
        if (enabled && instance && instance.getLanguage() !== locale) {
            void instance.changeLanguage(locale).catch((error: unknown) => {
                console.warn('Unable to change the in-context translation language:', error);
            });
        }
    }, [enabled, instance, locale]);

    const connected = enabled && session?.running === true && session.instance.isDev();
    const wrap = (key: string, text: string) =>
        connected ? (session.instance.wrap({key, translation: text}) ?? text) : text;

    return {wrap, connected};
}
