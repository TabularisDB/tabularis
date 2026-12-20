import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe, expect, it} from 'vitest';

describe('WinGet build configuration', () => {
    it('passes a config file path that survives PowerShell and pnpm cmd shims', () => {
        const workflow = readFileSync(resolve('.github/workflows/windows-signing.yml'), 'utf8');
        const step = workflow.split('- name: Build application and MSI')[1]?.split('- name:')[0];
        expect(step).toBeDefined();
        const command = step!.match(/run: (.+)/)?.[1];
        expect(command).toBeDefined();
        const args = command!.trim().split(/\s+/);
        expect(args.slice(0, 6)).toEqual(['pnpm', 'tauri', 'build', '--ci', '--bundles', 'msi']);
        expect(args[6]).toBe('--config');
        expect(args.slice(8)).toEqual(['--', '--locked']);
        expect(args[7]).not.toMatch(/[\s'"{}]/);
        const config: unknown = JSON.parse(readFileSync(resolve(args[7]), 'utf8'));
        expect(config).toEqual({
            $schema: '../node_modules/@tauri-apps/cli/config.schema.json',
            bundle: {createUpdaterArtifacts: false},
        });
        const channel = workflow
            .split('- name: Configure the WinGet-managed build')[1]
            ?.split('- uses:')[0];
        expect(channel).toContain("if: matrix.channel == 'winget'");
        expect(channel).toContain('PACKAGE_MANAGER_SRC=winget');
        expect(channel).toContain('PACKAGE_MANAGER_NAME=winget');
        const direct: {bundle: {createUpdaterArtifacts: boolean}} = JSON.parse(
            readFileSync(resolve('src-tauri/tauri.conf.json'), 'utf8'),
        );
        expect(direct.bundle.createUpdaterArtifacts).toBe(true);
    });
});
