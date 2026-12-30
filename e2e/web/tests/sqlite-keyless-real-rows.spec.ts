import {expect, test} from '@playwright/test';
import path from 'node:path';
import {rpc} from './rpc';

test('editing or deleting one keyless SQLite row leaves rows that differ only in a REAL column alone', async ({
    page,
}) => {
    await page.goto('/connections');
    const runtimeDir =
        process.env.TABULARIS_E2E_RUNTIME_DIR ?? path.resolve(import.meta.dirname, '../.runtime');
    const connection = await rpc<{id: string}>(page, 'save_connection', {
        name: 'Keyless REAL rows regression',
        params: {
            driver: 'sqlite',
            database: path.join(runtimeDir, 'tabularis-e2e.sqlite'),
            save_in_keychain: false,
        },
        environment: 'development',
    });
    const query = async (sql: string) =>
        (
            await rpc<{rows: unknown[][]}>(page, 'execute_query', {
                connectionId: connection.id,
                query: sql,
                limit: 100,
                page: 1,
            })
        ).rows;
    const storedRows = () => query('SELECT product, price FROM keyless_prices ORDER BY rowid');
    const submit = async () => {
        const button = page.getByRole('button', {name: 'Submit Changes', exact: true});
        await button.click();
        await expect(button).toHaveCount(0);
    };

    try {
        await query('DROP TABLE IF EXISTS keyless_prices');
        await query('CREATE TABLE keyless_prices (product TEXT, price REAL)');
        // The last apple price only survives the trip through the grid with an exact JSON parser.
        await query(
            "INSERT INTO keyless_prices VALUES ('apple', 1.5), ('apple', 2.5), ('apple', 985.6906946328695), ('pear', 3.5)",
        );

        await page.goto(`/connections/${connection.id}/editor`);
        await page.getByText('keyless_prices', {exact: true}).first().dblclick();

        await page.getByRole('cell', {name: '1.5', exact: true}).dblclick();
        await page.keyboard.press('ControlOrMeta+A');
        await page.keyboard.type('9.5');
        await page.keyboard.press('Enter');
        await submit();
        await expect.poll(storedRows).toEqual([
            ['apple', 9.5],
            ['apple', 2.5],
            ['apple', 985.6906946328695],
            ['pear', 3.5],
        ]);

        for (const [price, left] of [
            ['2.5', [9.5, 985.6906946328695, 3.5]],
            ['985.6906946328695', [9.5, 3.5]],
        ] as const) {
            await page.getByRole('cell', {name: price, exact: true}).click({button: 'right'});
            await page.getByText('Delete Row', {exact: true}).click();
            await submit();
            await expect
                .poll(async () => (await storedRows()).map(([, stored]) => stored))
                .toEqual(left);
        }
    } finally {
        await query('DROP TABLE IF EXISTS keyless_prices').catch(() => undefined);
        await rpc(page, 'disconnect_connection', {connectionId: connection.id}).catch(
            () => undefined,
        );
        await rpc(page, 'delete_connection', {id: connection.id}).catch(() => undefined);
    }
});
