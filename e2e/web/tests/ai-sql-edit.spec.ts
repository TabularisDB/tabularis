import {expect, test} from '@playwright/test';
import path from 'node:path';
import {rpc} from './rpc';

test('AI revisions replace only the selected SQL, require review and undo as a single edit', async ({
    page,
    browserName,
}) => {
    await page.goto('/connections');
    const previous = await rpc<Record<string, unknown>>(page, 'get_config');
    const runtimeDir =
        process.env.TABULARIS_E2E_RUNTIME_DIR ?? path.resolve(import.meta.dirname, '../.runtime');
    const connection = await rpc<{id: string}>(page, 'save_connection', {
        name: `AI edit ${browserName}`,
        params: {
            driver: 'sqlite',
            database:
                process.env.TABULARIS_E2E_SQLITE_PATH ??
                path.join(runtimeDir, 'tabularis-e2e.sqlite'),
            save_in_keychain: false,
        },
        environment: 'development',
    });
    const prompts: string[] = [];
    let executions = 0;
    page.on('request', (request) => {
        if (/\/rpc\/(?:execute_(?:query|batch)|run_query)/.test(request.url())) executions++;
    });
    await page.route('**/rpc/generate_ai_query', (route) => {
        prompts.push(route.request().postData() ?? '');
        return route.fulfill({
            json: {ok: true, data: prompts.length === 1 ? 'SELECT 2;' : 'SELECT 2 AS result;'},
        });
    });
    const original = 'SELECT 1;\nSELECT 99 AS untouched;';
    const editorValue = () => page.evaluate(() => window.__e2e_editor.getValue());
    try {
        await rpc(page, 'save_config', {
            config: {aiEnabled: true, aiProvider: 'ollama', aiModel: 'edit-fixture'},
        });
        await page.goto(`/connections/${encodeURIComponent(connection.id)}/editor`);
        await expect.poll(() => page.evaluate(() => Boolean(window.__e2e_editor))).toBe(true);
        await page.evaluate((sql) => {
            window.__e2e_editor.setValue(sql);
            window.__e2e_editor.focus();
        }, original);
        const before = executions;
        const dropdown = page.getByRole('button', {name: 'AI', exact: true});
        const edit = page.getByRole('button', {name: 'Edit selection with AI'});
        await dropdown.press('Enter');
        await expect(edit).toBeDisabled();
        await page.keyboard.press('Escape');
        await expect(dropdown).toBeFocused();
        await page.evaluate(() => window.__e2e_editor.focus());
        await page.keyboard.press('Shift+End');
        await dropdown.press('Enter');
        await edit.press('Enter');
        const panel = page.getByRole('complementary', {name: 'Edit selection with AI'});
        const input = panel.getByRole('textbox');
        await expect(input).toBeFocused();
        await input.fill('Select two instead');
        await input.press('Enter');
        await expect(panel.getByText('SELECT 2;', {exact: true})).toBeVisible();
        await input.fill('Alias it as result');
        await input.press('Enter');
        await expect(panel.getByText('SELECT 2 AS result;', {exact: true})).toBeVisible();
        expect(prompts).toHaveLength(2);
        expect(prompts[0]).toContain('SELECT 1;');
        expect(prompts[1]).toContain('SELECT 2;');
        expect(prompts.join('')).not.toContain('untouched');
        expect(await editorValue()).toBe(original);

        // A narrow pane must preserve the draft and make the controls reachable.
        await page.setViewportSize({width: 390, height: 750});
        const dialog = page.getByRole('dialog', {name: 'Edit selection with AI'});
        await expect(dialog.getByRole('textbox')).toBeFocused();
        await expect(dialog.getByText('SELECT 2 AS result;', {exact: true})).toBeVisible();
        await dialog.getByRole('button', {name: 'Replace selection'}).press('Enter');
        await expect(dialog).not.toBeVisible();
        await expect.poll(editorValue).toBe('SELECT 2 AS result;\nSELECT 99 AS untouched;');
        const undo = await page.evaluate(() =>
            navigator.userAgent.includes('Macintosh') ? 'Meta+z' : 'Control+z',
        );
        await page.keyboard.press(undo);
        await expect.poll(editorValue).toBe(original);
        expect(executions).toBe(before);
    } finally {
        await rpc(page, 'save_config', {
            config: {...previous, aiEnabled: previous.aiEnabled ?? false},
        });
        await rpc(page, 'disconnect_connection', {connectionId: connection.id}).catch(
            () => undefined,
        );
        await rpc(page, 'delete_connection', {id: connection.id}).catch(() => undefined);
    }
});
