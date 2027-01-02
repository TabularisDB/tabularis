import {describe, expect, it} from 'vitest';

const locales = import.meta.glob<Record<string, unknown>>('@/i18n/locales/*.json', {
    eager: true,
    import: 'default',
});

/** Every text of a locale with its dotted key. */
const texts = (node: unknown, key = ''): [string, string][] =>
    typeof node === 'string'
        ? [[key, node]]
        : Object.entries(node as Record<string, unknown>).flatMap(([k, v]) =>
              texts(v, key ? `${key}.${k}` : k),
          );

// A file saved in a non-UTF-8 encoding turns each letter it can't store into `?`.
const broken = /\?\?|\p{L}\?\p{Ll}/u;

describe('Locale characters', () => {
    it.each(Object.entries(locales))(
        '%s has no letters turned into question marks',
        (_, locale) => {
            expect(texts(locale).filter(([, text]) => broken.test(text))).toEqual([]);
        },
    );
});
