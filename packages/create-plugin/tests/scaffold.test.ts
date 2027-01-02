import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';

import {scaffold} from '../src/scaffold';
import type {IdentifierQuote} from '../src/validate';

const tempDirs: string[] = [];

function scaffoldPlugin(withUi: boolean, quote: IdentifierQuote = '"'): string {
    const root = mkdtempSync(join(tmpdir(), 'create-plugin-'));
    tempDirs.push(root);
    const targetDir = join(root, 'demo');
    scaffold({
        slug: 'demo',
        displayName: 'Demo',
        dbType: 'network',
        quote,
        withUi,
        targetDir,
        gitInit: false,
        pluginApiVersion: '0.1.0',
        minTabularisVersion: '0.1.0',
    });
    return targetDir;
}

function readManifest(dir: string): Record<string, unknown> {
    return JSON.parse(readFileSync(join(dir, '.tabularium'), 'utf8')) as Record<string, unknown>;
}

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, {recursive: true, force: true});
    }
});

describe('scaffold', () => {
    describe('manifest ui_extensions', () => {
        it('declares the UI bundle when --with-ui is set', () => {
            const manifest = readManifest(scaffoldPlugin(true));
            expect(manifest.ui_extensions).toEqual([
                {
                    slot: 'data-grid.toolbar.actions',
                    module: 'ui/dist/index.js',
                    api_version: '0.1.0',
                },
            ]);
        });

        it('leaves ui_extensions out and keeps valid JSON without --with-ui', () => {
            const manifest = readManifest(scaffoldPlugin(false));
            expect(manifest).not.toHaveProperty('ui_extensions');
            expect(manifest.name).toBe('demo');
        });
    });

    describe('manifest identifier_quote', () => {
        it.each<IdentifierQuote>(['"', '`', '['])('writes %s as given', (quote) => {
            const manifest = readManifest(scaffoldPlugin(false, quote));
            expect(manifest.capabilities).toMatchObject({identifier_quote: quote});
        });
    });

    describe('manifest min_runtime_version', () => {
        it('refuses hosts that do not support a bracket quote', () => {
            const manifest = readManifest(scaffoldPlugin(false, '['));
            expect(manifest.min_runtime_version).toBe('0.38.1-6');
        });

        it.each<IdentifierQuote>(['"', '`'])('is left out for %s', (quote) => {
            const manifest = readManifest(scaffoldPlugin(false, quote));
            expect(manifest).not.toHaveProperty('min_runtime_version');
        });
    });

    describe('UI locale', () => {
        it('uses i18next double-brace interpolation for the table name', () => {
            const locale = JSON.parse(
                readFileSync(join(scaffoldPlugin(true), 'locales', 'en.json'), 'utf8'),
            ) as Record<string, string>;
            expect(locale['toolbar.greeting']).toContain('{{table}}');
            expect(locale['toolbar.greeting']).not.toMatch(/(^|[^{])\{table\}/);
        });
    });

    describe('dev-install recipes', () => {
        it('configures justfile to copy locales in Linux, macOS, and Windows recipes', () => {
            const dir = scaffoldPlugin(true);
            const justfile = readFileSync(join(dir, 'justfile'), 'utf8');
            expect(justfile).toContain('@if [ -d locales ]; then');
            expect(justfile).toContain(
                'cp -r locales/* ~/.local/share/tabularis/plugins/drivers/demo/locales/',
            );
            expect(justfile).toContain(
                'cp -r locales/* "$HOME/Library/Application Support/tabularis/plugins/drivers/demo/locales/"',
            );
            expect(justfile).toContain('if (Test-Path "locales")');
            expect(justfile).toContain(
                'Copy-Item -Recurse -Force "locales\\*" (Join-Path $dest "locales")',
            );
        });

        it('scaffolds locales/en.json when --with-ui is set and omits locales folder without --with-ui', () => {
            const withUiDir = scaffoldPlugin(true);
            expect(existsSync(join(withUiDir, 'locales', 'en.json'))).toBe(true);

            const withoutUiDir = scaffoldPlugin(false);
            expect(existsSync(join(withoutUiDir, 'locales'))).toBe(false);
        });
    });

    describe('README', () => {
        it('states the minimum just version the justfile needs', () => {
            const readme = readFileSync(join(scaffoldPlugin(false), 'README.md'), 'utf8');
            expect(readme).toContain('just) 1.44 or newer');
        });
    });

    describe('release workflow', () => {
        it('builds both macOS targets on macos-latest, not the retired macos-14', () => {
            const yml = readFileSync(
                join(scaffoldPlugin(false), '.github', 'workflows', 'release.yml'),
                'utf8',
            );
            expect(yml).not.toMatch(/runner: macos-14\b/);
            for (const target of ['x86_64-apple-darwin', 'aarch64-apple-darwin']) {
                expect(yml).toMatch(new RegExp(`runner: macos-latest\\s+target: ${target}`));
            }
        });
    });
});
