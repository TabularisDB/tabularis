import {defineConfig} from '@lingui/cli';
import {formatter} from '@lingui/format-po';
import {SUPPORTED_LANGUAGES} from './packages/web-ui/src/i18n/language.ts';

export default defineConfig({
    sourceLocale: 'en',
    locales: SUPPORTED_LANGUAGES.map(({id}) => id),
    catalogs: [
        {
            path: 'packages/web-ui/src/locales/{locale}/messages',
            include: ['packages/web-ui/src'],
            exclude: ['**/*.d.{ts,mts,cts}', '**/locales/*/messages.ts'],
        },
    ],
    format: formatter({lineNumbers: false}),
});
