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
    const prompts: Array<{provider: string; model: string; prompt: string}> = [];
    let executions = 0;
    const providerName = 'Ollama for the analytics team';
    const providers = ['ollama', 'second', 'unconfigured'].map((id) => ({
        id,
        name: id === 'ollama' ? providerName : id,
        settings: [],
        ai_assistant: {authentication: id === 'ollama' ? 'none' : 'api-key', default_models: []},
    }));
    await page.route('**/rpc/get_ai_providers', (route) =>
        route.fulfill({json: {ok: true, data: {providers, pendingMigration: []}}}),
    );
    await page.route('**/rpc/get_ai_models', (route) =>
        route.fulfill({
            json: {
                ok: true,
                data: {
                    ollama: ['edit-fixture', 'local'],
                    second: ['edit-fixture'],
                    unconfigured: ['hidden'],
                },
            },
        }),
    );
    await page.route('**/rpc/check_ai_key_status', (route) =>
        route.fulfill({
            json: {
                ok: true,
                data: {configured: route.request().postDataJSON().provider === 'second'},
            },
        }),
    );
    page.on('request', (request) => {
        if (/\/rpc\/(?:execute_(?:query|batch)|run_query)/.test(request.url())) executions++;
    });
    let release!: () => void;
    const stopped = new Promise<void>((resolve) => {
        release = resolve;
    });
    let firstRequestId = '';
    await page.route('**/rpc/generate_ai_query', async (route) => {
        const {requestId, req} = route.request().postDataJSON();
        if (!firstRequestId) {
            firstRequestId = requestId;
            await stopped;
            return route.fulfill({json: {ok: true, data: 'SELECT 42;'}});
        }
        if (JSON.parse(req.prompt).request === 'Plot monthly sales as a line') {
            return route.fulfill({
                json: {
                    ok: true,
                    data: JSON.stringify({
                        action: 'chart',
                        type: 'line',
                        labelIndex: 0,
                        valueIndices: [1],
                    }),
                },
            });
        }
        if (JSON.parse(req.prompt).request === 'What does each row represent?') {
            return route.fulfill({json: {ok: true, data: 'Each row is **one month**.'}});
        }
        prompts.push(req);
        return route.fulfill({
            json: {
                ok: true,
                data: JSON.stringify({
                    action: 'edit',
                    sql: prompts.length === 1 ? 'SELECT 2;' : 'SELECT 2 AS result;',
                }),
            },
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
        const edit = page.getByRole('button', {name: 'SQL selection assistant'});
        await dropdown.press('Enter');
        await expect(edit).toBeDisabled();
        await page.keyboard.press('Escape');
        await expect(dropdown).toBeFocused();
        await page.evaluate(() => window.__e2e_editor.focus());
        await page.keyboard.press('Shift+End');
        // Adding a second caret leaves the primary selection intact.
        await page.evaluate(() =>
            window.__e2e_editor.trigger('e2e', 'createCursor', {
                position: {lineNumber: 2, column: 1},
            }),
        );
        await dropdown.press('Enter');
        await expect(edit).toBeDisabled();
        await page.keyboard.press('Escape');
        await page.evaluate(() =>
            window.__e2e_editor.trigger('e2e', 'removeSecondaryCursors', undefined),
        );
        await dropdown.press('Enter');
        await expect(edit).toBeEnabled();
        await edit.press('Enter');
        const panel = page.getByRole('complementary', {name: 'SQL selection assistant'});
        const input = panel.getByRole('textbox');
        await expect(input).toBeFocused();
        await expect(input).toHaveAttribute('aria-keyshortcuts', 'Shift+Enter');
        await input.press('Shift+Enter');
        await expect(input).toHaveValue('\n');
        await input.fill('Select two instead');
        await panel.getByRole('button', {name: 'Send request'}).click();
        await expect.poll(() => firstRequestId).toBeTruthy();
        const cancel = page.waitForResponse('**/rpc/cancel_ai_generation');
        await panel.getByRole('button', {name: 'Stop generating'}).press('Enter');
        const response = await cancel;
        expect(response.ok()).toBe(true);
        expect(response.request().postDataJSON()).toEqual({requestId: firstRequestId});
        release();
        await expect(input).toBeFocused();
        await expect(input).toHaveValue('Select two instead');
        await input.press('Enter');
        await expect(panel.getByText('SELECT 2;', {exact: true})).toBeVisible();
        const log = panel.getByRole('log');
        await expect(log.locator('code').last()).toHaveJSProperty('textContent', 'SELECT 2;');
        const source = log.getByText(`${providerName} · edit-fixture`, {exact: true});
        await expect(source).toBeVisible();
        expect(await source.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
        await expect(panel.getByText('SELECT 42;', {exact: true})).toHaveCount(0);
        expect(prompts[0]).toMatchObject({provider: 'ollama', model: 'edit-fixture'});
        await input.fill('Alias it as result');

        // A native dialog must keep the searchable menu inside the focus trap.
        await page.setViewportSize({width: 390, height: 750});
        const dialog = page.getByRole('dialog', {name: 'SQL selection assistant'});
        const draft = dialog.getByRole('textbox');
        await expect(draft).toBeFocused();
        await expect(draft).toHaveValue('Alias it as result');
        const picker = dialog.getByRole('button', {name: /Chat model/});
        await picker.press('Enter');
        const search = dialog.getByRole('combobox');
        await expect(search).toBeFocused();
        await expect(dialog.getByRole('option')).toHaveCount(3);
        await expect(dialog.getByRole('option', {name: /hidden/})).toHaveCount(0);
        await search.press('Escape');
        await expect(picker).toBeFocused();
        await picker.press('Enter');
        await search.fill('second');
        await search.press('Enter');
        await expect(picker).toHaveAccessibleName(/second · edit-fixture/);
        await expect(dialog.getByRole('status')).toContainText('second');
        expect(prompts).toHaveLength(1);
        await draft.press('Enter');
        await expect(dialog.getByText('SELECT 2 AS result;', {exact: true})).toBeVisible();
        expect(prompts).toHaveLength(2);
        expect(prompts[1]).toMatchObject({provider: 'second', model: 'edit-fixture'});
        expect(await rpc(page, 'get_config')).toMatchObject({
            aiProvider: 'ollama',
            aiModel: 'edit-fixture',
        });
        expect(prompts[0].prompt).toContain('SELECT 1;');
        expect(prompts[1].prompt).toContain('SELECT 2;');
        expect(JSON.stringify(prompts)).not.toContain('untouched');
        expect(await editorValue()).toBe(original);

        await dialog.getByRole('button', {name: 'Replace selection'}).press('Enter');
        await expect(dialog).not.toBeVisible();
        await expect.poll(editorValue).toBe('SELECT 2 AS result;\nSELECT 99 AS untouched;');
        const undo = await page.evaluate(() =>
            navigator.userAgent.includes('Macintosh') ? 'Meta+z' : 'Control+z',
        );
        await page.keyboard.press(undo);
        await expect.poll(editorValue).toBe(original);
        expect(executions).toBe(before);

        await page.setViewportSize({width: 1280, height: 800});
        await page.evaluate(() => {
            window.__e2e_editor.setValue(
                "SELECT '2026-01' AS month, 123 AS sales UNION ALL SELECT '2026-02', 456;",
            );
            window.__e2e_editor.focus();
        });
        await page.keyboard.press(undo.startsWith('Meta') ? 'Meta+Enter' : 'Control+Enter');
        await expect(page.getByRole('button', {name: 'Chart', exact: true})).toBeVisible();
        const afterRun = executions;
        await page.evaluate(() => window.__e2e_editor.focus());
        await page.keyboard.press('Home');
        await page.keyboard.press('Shift+End');
        await dropdown.press('Enter');
        await edit.press('Enter');
        await input.fill('What does each row represent?');
        await input.press('Enter');
        await expect(panel.locator('strong')).toHaveText('one month');
        await input.pressSequentially('Plot monthly sales as a line');
        await expect(input).toHaveValue('Plot monthly sales as a line');
        await input.press('Enter');
        await expect(page.getByRole('button', {name: 'Line', exact: true})).toHaveAttribute(
            'aria-pressed',
            'true',
        );
        expect(executions).toBe(afterRun);
    } finally {
        release();
        await rpc(page, 'save_config', {
            config: {...previous, aiEnabled: previous.aiEnabled ?? false},
        });
        await rpc(page, 'disconnect_connection', {connectionId: connection.id}).catch(
            () => undefined,
        );
        await rpc(page, 'delete_connection', {id: connection.id}).catch(() => undefined);
    }
});
