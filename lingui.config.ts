import {defineConfig} from '@lingui/cli';
import {formatter} from '@lingui/format-po';

export default defineConfig({
    sourceLocale: 'en',
    locales: ['en', 'it', 'es', 'zh', 'fr', 'de', 'ja', 'ru'],
    catalogs: [
        {
            path: 'packages/web-ui/src/locales/{locale}/messages',
            include: ['packages/web-ui/src'],
            exclude: ['**/*.d.{ts,mts,cts}', '**/locales/*/messages.ts'],
        },
    ],
    format: formatter({lineNumbers: false}),
});
