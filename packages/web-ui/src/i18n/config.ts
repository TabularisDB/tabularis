import i18n from 'i18next';
import {initReactI18next} from 'react-i18next';
import LanguageDetector from 'i18next-browser-languagedetector';
import {SUPPORTED_LANGUAGES} from './language';
import {localeBackend} from './localeBackend';

import en from './locales/en.json';

i18n.use(localeBackend)
    .use(LanguageDetector)
    .use(initReactI18next)
    .init({
        resources: {en: {translation: en}},
        partialBundledLanguages: true,
        fallbackLng: {
            fil: ['tl', 'en'],
            default: ['en'],
        },
        supportedLngs: [...SUPPORTED_LANGUAGES.map((l) => l.id), 'fil'],
        interpolation: {
            escapeValue: false,
        },
        react: {
            bindI18n: 'languageChanged tolgeeUpdated',
        },
        detection: {
            order: [
                'querystring',
                'cookie',
                'localStorage',
                'navigator',
                'htmlTag',
                'path',
                'subdomain',
            ],
            caches: ['localStorage', 'cookie'],
        },
    });
