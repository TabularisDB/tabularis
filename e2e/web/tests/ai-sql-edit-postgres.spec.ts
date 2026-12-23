import {expect, test} from '@playwright/test';
import {rpc} from './rpc';

const params = {
    driver: 'postgresql',
    host: process.env.TABULARIS_E2E_POSTGRES_HOST ?? '127.0.0.1',
    port: Number.parseInt(process.env.TABULARIS_E2E_POSTGRES_PORT ?? '45432', 10),
    username: process.env.TABULARIS_E2E_POSTGRES_USER ?? 'postgres',
    password: process.env.TABULARIS_E2E_DATABASE_PASSWORD ?? 'tabularis-e2e',
    database: process.env.TABULARIS_E2E_POSTGRES_DATABASE ?? 'tabularis_e2e',
    ssl_mode: 'disable',
    save_in_keychain: false,
};

test('AI edits describe the PostgreSQL tables of the query and keep the rest of the console editable', async ({
    page,
    browserName,
}) => {
    await page.goto('/connections');
    const previous = await rpc<Record<string, unknown>>(page, 'get_config');
    const connection = await rpc<{id: string}>(page, 'save_connection', {
        name: `AI edit PostgreSQL ${browserName}`,
        params,
        environment: 'development',
    });
    const execute = (query: string) =>
        rpc<{rows: unknown[][]}>(page, 'execute_query', {
            connectionId: connection.id,
            query,
            limit: 100,
            page: 1,
        });
    const cleanup = async () => {
        await execute('DROP VIEW IF EXISTS public.zz_ai_paid');
        await execute('DROP SCHEMA IF EXISTS zz_ai_sales CASCADE');
        await execute('DROP TABLE IF EXISTS public.zz_ai_orders');
        await execute(
            `DO $$ BEGIN FOR n IN 1..25 LOOP EXECUTE format('DROP TABLE IF EXISTS public.aa_ai_%s', n); END LOOP; END $$`,
        );
    };

    await page.route('**/rpc/get_ai_providers', (route) =>
        route.fulfill({
            json: {
                ok: true,
                data: {
                    providers: [
                        {
                            id: 'ollama',
                            name: 'Ollama',
                            settings: [],
                            ai_assistant: {authentication: 'none', default_models: []},
                        },
                    ],
                    pendingMigration: [],
                },
            },
        }),
    );
    await page.route('**/rpc/get_ai_models', (route) =>
        route.fulfill({json: {ok: true, data: {ollama: ['edit-fixture']}}}),
    );
    const requests: Array<{prompt: string; schema: string}> = [];
    let reply!: (sql: string) => void;
    // The schema context is real: only the model is replaced.
    await page.route('**/rpc/generate_ai_query', async (route) => {
        requests.push(route.request().postDataJSON().req);
        const data = await new Promise<string>((resolve) => {
            reply = resolve;
        });
        await route.fulfill({json: {ok: true, data: JSON.stringify({action: 'edit', sql: data})}});
    });

    try {
        await cleanup();
        await execute(
            `DO $$ BEGIN FOR n IN 1..25 LOOP EXECUTE format('CREATE TABLE public.aa_ai_%s (id int)', n); END LOOP; END $$`,
        );
        await execute(
            'CREATE TABLE public.zz_ai_orders (id int PRIMARY KEY, total numeric NOT NULL, paid boolean)',
        );
        await execute('INSERT INTO public.zz_ai_orders VALUES (1, 5, true), (2, 50, false)');
        await execute(
            'CREATE VIEW public.zz_ai_paid AS SELECT id AS paid_order_id FROM public.zz_ai_orders WHERE paid',
        );
        await execute('CREATE SCHEMA zz_ai_sales');
        await execute('CREATE TABLE zz_ai_sales."Invoices" (order_id int, issued_on date)');
        await execute(`INSERT INTO zz_ai_sales."Invoices" VALUES (1, '2026-01-01')`);
        await rpc(page, 'save_config', {
            config: {aiEnabled: true, aiProvider: 'ollama', aiModel: 'edit-fixture'},
        });
        await page.goto(`/connections/${encodeURIComponent(connection.id)}/editor`);
        await expect.poll(() => page.evaluate(() => Boolean(window.__e2e_editor))).toBe(true);

        const fragment = 'SELECT id FROM zz_ai_orders WHERE paid';
        await page.evaluate((selected) => {
            const editor = window.__e2e_editor;
            const sql = `SELECT 1;\nSELECT o.id\nFROM zz_ai_sales."Invoices" i\nJOIN (${selected}) o ON o.id = i.order_id;`;
            editor.setValue(sql);
            const start = sql.split('\n')[3].indexOf(selected) + 1;
            editor.setSelection({
                startLineNumber: 4,
                startColumn: start,
                endLineNumber: 4,
                endColumn: start + selected.length,
            });
            editor.focus();
        }, fragment);
        const target = page.locator('.ai-edit-target-highlight');
        await expect(target).toHaveCount(0);
        await page.getByRole('button', {name: 'AI', exact: true}).press('Enter');
        await page.getByRole('button', {name: 'SQL selection assistant'}).press('Enter');
        const panel = page.getByRole('complementary', {name: 'SQL selection assistant'});
        await expect(target.first()).toBeVisible();
        const input = panel.getByRole('textbox');
        await input.fill('Keep large orders and compare them with zz_ai_paid');
        await input.press('Enter');
        await expect.poll(() => requests.length).toBe(1);

        const tables = requests[0].schema
            .split('\n')
            .filter((line) => line.startsWith('Table:'))
            .slice(0, 3);
        expect(tables).toEqual([
            'Table: "zz_ai_sales"."Invoices"',
            'Table: "zz_ai_orders"',
            'Table: "zz_ai_paid"',
        ]);
        expect(requests[0].schema).toContain('  - issued_on date');
        expect(requests[0].schema).toMatch(/ {2}- total numeric.* NOT NULL/);
        expect(requests[0].schema).toContain('  - paid_order_id integer');
        expect(requests[0].schema).toMatch(/\.\.\. and \d+ more tables \(not shown\)$/);
        expect(JSON.parse(requests[0].prompt)).toMatchObject({selectedSql: fragment});
        expect(requests[0].prompt).not.toContain('SELECT 1;');

        // Editing another statement moves the target and does not cancel the request.
        const edit = (startLineNumber: number, startColumn: number, text: string) =>
            page.evaluate(
                ([line, column, value]) => {
                    const editor = window.__e2e_editor;
                    // Each edit is its own undo step, like separate typing.
                    editor.pushUndoStop();
                    editor.executeEdits('e2e', [
                        {
                            range: {
                                startLineNumber: line,
                                startColumn: column,
                                endLineNumber: line,
                                endColumn: column,
                            },
                            text: value,
                        },
                    ]);
                    editor.pushUndoStop();
                },
                [startLineNumber, startColumn, text] as [number, number, string],
            );
        await edit(1, 1, '-- typed while the model replies\n');

        // Browsing another schema changes the active one and keeps the conversation.
        await page.getByText('Select All', {exact: true}).click();
        await page.getByRole('button', {name: 'Confirm', exact: true}).click();
        await page.getByRole('button', {name: 'zz_ai_sales'}).click();
        const schemaChange = page.waitForRequest(
            (request) =>
                request.url().endsWith('/rpc/set_schema_preference') &&
                request.postDataJSON().schema === 'zz_ai_sales',
        );
        await page.getByText('Invoices', {exact: true}).click();
        await schemaChange;
        await expect(panel.getByRole('status')).toBeVisible();

        const replacement = 'SELECT id FROM zz_ai_orders\nWHERE paid OR total > 10';
        reply(
            `Before:\n\`\`\`sql\n${fragment};\n\`\`\`\nAfter:\n\`\`\`postgresql\n${replacement};\n\`\`\`\nIndex:\n\`\`\`sql\nCREATE INDEX zz_ai_i ON zz_ai_orders (paid);\n\`\`\``,
        );
        const picker = panel.getByRole('button', {name: /SQL to use/});
        await expect(picker).toContainText('Block 1');
        await expect(panel.locator('ins code')).toHaveText([
            'SELECT id FROM zz_ai_orders',
            'WHERE paid OR total > 10',
        ]);
        await expect(panel.locator('del code')).toHaveText([fragment]);
        await picker.click();
        await expect(panel.page().getByRole('option')).toHaveText([
            'Block 1',
            'Block 2',
            'All blocks',
        ]);
        await page.keyboard.press('Escape');

        // Only a change to the selected SQL blocks Replace, and undo brings it back.
        const replace = panel.getByRole('button', {name: 'Replace selection'});
        await edit(5, 'JOIN (SELECT'.length + 1, ' DISTINCT');
        await expect(replace).toBeDisabled();
        await expect(panel.getByRole('alert')).toContainText('The selected SQL changed');
        await page.evaluate(() => window.__e2e_editor.trigger('e2e', 'undo', null));
        await expect(replace).toBeEnabled();
        await replace.click();
        await expect(panel).toHaveCount(0);
        await expect(target).toHaveCount(0);

        const result = `SELECT o.id\nFROM zz_ai_sales."Invoices" i\nJOIN (${replacement}) o ON o.id = i.order_id;`;
        const value = await page.evaluate(() => window.__e2e_editor.getValue());
        expect(value).toBe(`-- typed while the model replies\nSELECT 1;\n${result}`);
        expect((await execute(result)).rows).toEqual([[1]]);
    } finally {
        reply?.('SELECT 1');
        await rpc(page, 'save_config', {
            config: {...previous, aiEnabled: previous.aiEnabled ?? false},
        });
        await cleanup().catch(() => undefined);
        await rpc(page, 'disconnect_connection', {connectionId: connection.id}).catch(
            () => undefined,
        );
        await rpc(page, 'delete_connection', {id: connection.id}).catch(() => undefined);
    }
});
