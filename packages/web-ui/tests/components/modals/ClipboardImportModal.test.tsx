import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {open} from '@tauri-apps/plugin-dialog';
import {readTextFile} from '@tauri-apps/plugin-fs';
import {readText} from '@tauri-apps/plugin-clipboard-manager';
import {act} from '@testing-library/react';
import {DATA_IMPORT_FILE_LIMIT} from '@/utils/dataImportFile';
import {invoke} from '@tauri-apps/api/core';
import {beforeEach, describe, expect, it, vi} from 'vitest';

import {ClipboardImportModal} from '@/components/modals/ClipboardImportModal';

const invokeMock = vi.mocked(invoke);
const client = {call: invoke};
vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => client,
}));
const translateMock = vi.hoisted(() => (key: string) => key);

vi.mock('react-i18next', () => ({
    useTranslation: () => ({t: translateMock}),
}));

// Use the real icons; the global setup mock only stubs a fixed subset.
vi.mock('lucide-react', async (importOriginal) => await importOriginal());

const platform = {
    readClipboard: () => readText(),
    chooseInputFile: async () => {
        const path = await open();
        return typeof path === 'string' ? {name: path.split('/').pop()!, reference: path} : null;
    },
    readInputFile: async (path: string) => new TextEncoder().encode(await readTextFile(path)),
};
vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => platform,
}));

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({readText: vi.fn()}));
vi.mock('@tauri-apps/plugin-dialog', () => ({open: vi.fn()}));
vi.mock('@tauri-apps/plugin-fs', () => ({stat: vi.fn(), readTextFile: vi.fn()}));

vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        activeConnectionId: 'c1',
        activeDriver: 'postgres',
        activeSchema: 'public',
    }),
}));

vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({settings: {}}),
}));

vi.mock('@/hooks/useDataTypes', () => ({
    useDataTypes: () => ({dataTypes: []}),
}));

const renderModal = (schema?: string) =>
    render(<ClipboardImportModal isOpen schema={schema} onClose={vi.fn()} onSuccess={vi.fn()} />);

describe('ClipboardImportModal target schema', () => {
    beforeEach(() => {
        invokeMock.mockReset();
        vi.mocked(open).mockReset().mockResolvedValue('/tmp/items.csv');
        vi.mocked(readTextFile).mockReset().mockResolvedValue('sku,name\nKB-202,File Keyboard');
        vi.mocked(readText).mockReset().mockResolvedValue('sku\tname\nKB-101\tMechanical Keyboard');
        invokeMock.mockImplementation(async (command) =>
            command === 'execute_clipboard_import' ? {rows_inserted: 1, table_created: true} : [],
        );
    });

    it.each([
        ['the schema it was opened for', 'sales', 'sales'],
        ['the active schema by default', undefined, 'public'],
    ])('checks existing tables in %s', async (_label, schema, expected) => {
        renderModal(schema);

        await waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith('get_tables', {
                connectionId: 'c1',
                schema: expected,
            }),
        );
    });

    it('imports into the schema it was opened for', async () => {
        renderModal('sales');

        fireEvent.change(
            await screen.findByPlaceholderText('clipboardImport.tableNamePlaceholder'),
            {
                target: {value: 'new_arrivals'},
            },
        );
        fireEvent.click(await screen.findByRole('button', {name: 'clipboardImport.import'}));

        await waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith('execute_clipboard_import', {
                req: expect.objectContaining({table_name: 'new_arrivals', schema: 'sales'}),
            }),
        );
    });
    it.each([
        ['csv', 'sku,name\nKB-202,File Keyboard'],
        ['tsv', 'sku\tname\nKB-202\tFile Keyboard'],
        ['json', '[{"sku":"KB-202","name":"File Keyboard"}]'],
        ['md', '| sku | name |\n| --- | --- |\n| KB-202 | File Keyboard |'],
    ])(
        'imports a %s file through the existing schema and row pipeline',
        async (extension, text) => {
            vi.mocked(open).mockResolvedValue(`/tmp/items.${extension}`);
            vi.mocked(readTextFile).mockResolvedValue(text);
            renderModal('sales');
            await screen.findByPlaceholderText('clipboardImport.tableNamePlaceholder');
            fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.fileSource'}));
            await screen.findByText(`items.${extension}`);
            expect(open).toHaveBeenCalled();
            fireEvent.change(screen.getByPlaceholderText('clipboardImport.tableNamePlaceholder'), {
                target: {value: 'imported_items'},
            });
            fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.import'}));
            await waitFor(() =>
                expect(invokeMock).toHaveBeenCalledWith('execute_clipboard_import', {
                    req: expect.objectContaining({
                        schema: 'sales',
                        table_name: 'imported_items',
                        rows: [['KB-202', 'File Keyboard']],
                        create_table: true,
                    }),
                }),
            );
        },
    );

    it('keeps a quoted multiline CSV cell through import execution', async () => {
        vi.mocked(readTextFile).mockResolvedValue('id,note\n1,"first\nsecond"');
        renderModal();
        await screen.findByPlaceholderText('clipboardImport.tableNamePlaceholder');
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.fileSource'}));
        await screen.findByText('items.csv');
        fireEvent.change(screen.getByPlaceholderText('clipboardImport.tableNamePlaceholder'), {
            target: {value: 'notes'},
        });
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.import'}));
        await waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith('execute_clipboard_import', {
                req: expect.objectContaining({rows: [['1', 'first\nsecond']]}),
            }),
        );
    });

    it('preserves the clipboard preview if the file picker is cancelled', async () => {
        vi.mocked(open).mockResolvedValue(null);
        renderModal();
        await screen.findAllByText('Mechanical Keyboard');
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.fileSource'}));
        await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
        expect(screen.getAllByText('Mechanical Keyboard').length).toBeGreaterThan(0);
        expect(readTextFile).not.toHaveBeenCalled();
    });

    it('rejects large files before parsing and retains the prior preview', async () => {
        vi.mocked(readTextFile).mockResolvedValue('x'.repeat(DATA_IMPORT_FILE_LIMIT + 1));
        renderModal();
        await screen.findAllByText('Mechanical Keyboard');
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.fileSource'}));
        await screen.findByText('clipboardImport.fileTooLarge');
        expect(readTextFile).toHaveBeenCalled();
        expect(screen.getAllByText('Mechanical Keyboard').length).toBeGreaterThan(0);
        expect(invokeMock).not.toHaveBeenCalledWith('execute_clipboard_import', expect.anything());
    });

    it('reports file read errors inline', async () => {
        vi.mocked(readTextFile).mockRejectedValue(new Error('Permission denied'));
        renderModal();
        await screen.findAllByText('Mechanical Keyboard');
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.fileSource'}));
        await screen.findByText('clipboardImport.fileReadError: Permission denied');
    });

    it('shows the plain noData message for a readable file without rows', async () => {
        vi.mocked(readTextFile).mockResolvedValue('  \n');
        renderModal();
        await screen.findAllByText('Mechanical Keyboard');
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.fileSource'}));
        await screen.findByText('clipboardImport.noData');
        expect(screen.queryByText(/clipboardImport\.fileReadError/)).not.toBeInTheDocument();
    });

    it('retries the file picker after a failed first file pick', async () => {
        vi.mocked(readText).mockResolvedValue('');
        vi.mocked(readTextFile).mockResolvedValueOnce('x'.repeat(DATA_IMPORT_FILE_LIMIT + 1));
        renderModal();
        await screen.findByText('clipboardImport.noData');
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.fileSource'}));
        await screen.findByText('clipboardImport.fileTooLarge');
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.retry'}));
        await screen.findByText('items.csv');
        expect(open).toHaveBeenCalledTimes(2);
        expect(readText).toHaveBeenCalledTimes(1);
    });

    it('retries the clipboard when the file picker was cancelled', async () => {
        vi.mocked(readText).mockResolvedValue('');
        vi.mocked(open).mockResolvedValue(null);
        renderModal();
        await screen.findByText('clipboardImport.noData');
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.fileSource'}));
        await waitFor(() => expect(open).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.retry'}));
        await waitFor(() => expect(readText).toHaveBeenCalledTimes(2));
        expect(open).toHaveBeenCalledTimes(1);
    });

    it('discards an older file read after the clipboard is selected', async () => {
        let finish!: (text: string) => void;
        vi.mocked(readTextFile).mockReturnValue(
            new Promise((resolve) => {
                finish = resolve;
            }),
        );
        renderModal();
        await screen.findAllByText('Mechanical Keyboard');
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.fileSource'}));
        await waitFor(() => expect(readTextFile).toHaveBeenCalled());
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.clipboardSource'}));
        await screen.findAllByText('Mechanical Keyboard');
        await act(async () => {
            finish('sku,name\nKB-202,Stale File');
        });
        expect(screen.queryByText('Stale File')).not.toBeInTheDocument();
        expect(screen.queryByText('items.csv')).not.toBeInTheDocument();
    });

    it('discards pending file reads across close and reopen', async () => {
        let finish!: (text: string) => void;
        vi.mocked(readTextFile).mockReturnValue(
            new Promise((resolve) => {
                finish = resolve;
            }),
        );
        const props = {onClose: vi.fn(), onSuccess: vi.fn()};
        const view = render(<ClipboardImportModal isOpen {...props} />);
        await screen.findAllByText('Mechanical Keyboard');
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.fileSource'}));
        await waitFor(() => expect(readTextFile).toHaveBeenCalled());
        view.rerender(<ClipboardImportModal isOpen={false} {...props} />);
        view.rerender(<ClipboardImportModal isOpen {...props} />);
        await screen.findAllByText('Mechanical Keyboard');
        await act(async () => {
            finish('sku,name\nKB-202,Stale File');
        });
        expect(screen.queryByText('Stale File')).not.toBeInTheDocument();
    });
});

describe('ClipboardImportModal row modes', () => {
    const tableColumn = (name: string, is_pk = false) => ({
        name,
        data_type: 'text',
        is_pk,
        is_nullable: !is_pk,
        is_auto_increment: false,
    });

    const mockTable = (columns: ReturnType<typeof tableColumn>[], result = {}) =>
        invokeMock.mockImplementation(async (command) => {
            if (command === 'get_tables') return [{name: 'items'}];
            if (command === 'get_columns') return columns;
            if (command === 'execute_clipboard_import')
                return {
                    rows_inserted: 1,
                    rows_updated: 0,
                    rows_skipped: 0,
                    table_created: false,
                    ...result,
                };
            return [];
        });

    const appendToItems = async () => {
        renderModal();
        await screen.findByPlaceholderText('clipboardImport.tableNamePlaceholder');
        fireEvent.click(screen.getByRole('button', {name: /clipboardImport\.appendTo/}));
        fireEvent.click(
            await screen.findByRole('button', {name: 'clipboardImport.selectTablePlaceholder'}),
        );
        fireEvent.click(await screen.findByRole('option', {name: 'items'}));
    };

    beforeEach(() => {
        invokeMock.mockReset();
        vi.mocked(readText).mockReset().mockResolvedValue('sku\tname\nKB-101\tMechanical Keyboard');
    });

    it('upserts by the primary key when that mode is chosen', async () => {
        mockTable([tableColumn('sku', true), tableColumn('name')]);
        await appendToItems();

        fireEvent.click(await screen.findByRole('button', {name: 'clipboardImport.rowMode'}));
        fireEvent.click(await screen.findByRole('option', {name: 'clipboardImport.rowModeUpsert'}));
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.import'}));

        await waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith('execute_clipboard_import', {
                req: expect.objectContaining({
                    create_table: false,
                    row_mode: 'upsert',
                    key_columns: ['sku'],
                }),
            }),
        );
    });

    it('offers no row mode for a table without a primary or unique key', async () => {
        mockTable([tableColumn('sku'), tableColumn('name')]);
        await appendToItems();
        await waitFor(() =>
            expect(screen.getByRole('button', {name: 'clipboardImport.import'})).toBeEnabled(),
        );

        expect(screen.queryByRole('button', {name: 'clipboardImport.rowMode'})).toBeNull();
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.import'}));
        await waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith('execute_clipboard_import', {
                req: expect.objectContaining({row_mode: 'insert', key_columns: []}),
            }),
        );
    });

    it('blocks the import while a key column is not mapped', async () => {
        vi.mocked(readText).mockResolvedValue('code\tname\nKB-101\tMechanical Keyboard');
        mockTable([tableColumn('sku', true), tableColumn('name')]);
        await appendToItems();

        fireEvent.click(await screen.findByRole('button', {name: 'clipboardImport.rowMode'}));
        fireEvent.click(await screen.findByRole('option', {name: 'clipboardImport.rowModeUpdate'}));

        expect(await screen.findByText('clipboardImport.keyNotMapped')).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'clipboardImport.import'})).toBeDisabled();
    });

    it('reports updated and skipped rows after a keyed import', async () => {
        mockTable([tableColumn('sku', true), tableColumn('name')], {
            rows_inserted: 0,
            rows_updated: 1,
        });
        await appendToItems();

        fireEvent.click(await screen.findByRole('button', {name: 'clipboardImport.rowMode'}));
        fireEvent.click(await screen.findByRole('option', {name: 'clipboardImport.rowModeUpdate'}));
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.import'}));

        expect(await screen.findByText('clipboardImport.successByKey')).toBeInTheDocument();
    });

    it("does not offer the previous table's keys while another table loads", async () => {
        let resolveOrders: (columns: ReturnType<typeof tableColumn>[]) => void = () => {};
        invokeMock.mockImplementation(async (command, args) => {
            if (command === 'get_tables') return [{name: 'items'}, {name: 'orders'}];
            if (command === 'get_columns') {
                if ((args as {tableName: string}).tableName === 'orders')
                    return new Promise((resolve) => {
                        resolveOrders = resolve;
                    });
                return [tableColumn('sku', true), tableColumn('name')];
            }
            return [];
        });
        await appendToItems();
        fireEvent.click(await screen.findByRole('button', {name: 'clipboardImport.rowMode'}));
        fireEvent.click(await screen.findByRole('option', {name: 'clipboardImport.rowModeUpdate'}));

        fireEvent.click(screen.getByRole('button', {name: 'items'}));
        fireEvent.click(await screen.findByRole('option', {name: 'orders'}));

        await waitFor(() =>
            expect(screen.queryByRole('button', {name: 'clipboardImport.rowMode'})).toBeNull(),
        );
        await act(async () => resolveOrders([tableColumn('sku', true), tableColumn('name')]));
        expect(
            await screen.findByRole('button', {name: 'clipboardImport.rowMode'}),
        ).toHaveTextContent('clipboardImport.rowModeInsert');
    });

    it('keeps the import disabled while the chosen keyed mode waits for its table', async () => {
        let itemsLoads = 0;
        let resolveItemsReload: (columns: ReturnType<typeof tableColumn>[]) => void = () => {};
        invokeMock.mockImplementation(async (command, args) => {
            if (command === 'get_tables') return [{name: 'items'}, {name: 'orders'}];
            if (command === 'get_columns') {
                if ((args as {tableName: string}).tableName === 'items') {
                    itemsLoads += 1;
                    if (itemsLoads > 1)
                        return new Promise((resolve) => {
                            resolveItemsReload = resolve;
                        });
                }
                return [tableColumn('sku', true), tableColumn('name')];
            }
            return [];
        });
        await appendToItems();
        fireEvent.click(await screen.findByRole('button', {name: 'clipboardImport.rowMode'}));
        fireEvent.click(await screen.findByRole('option', {name: 'clipboardImport.rowModeUpdate'}));
        expect(screen.getByRole('button', {name: 'clipboardImport.import'})).toBeEnabled();

        fireEvent.click(screen.getByRole('button', {name: 'items'}));
        fireEvent.click(await screen.findByRole('option', {name: 'orders'}));
        await waitFor(() =>
            expect(screen.getByRole('button', {name: 'clipboardImport.import'})).toBeEnabled(),
        );

        fireEvent.click(screen.getByRole('button', {name: 'orders'}));
        fireEvent.click(await screen.findByRole('option', {name: 'items'}));
        await waitFor(() => expect(itemsLoads).toBe(2));
        expect(screen.getByRole('button', {name: 'clipboardImport.import'})).toBeDisabled();

        await act(async () => resolveItemsReload([tableColumn('sku', true), tableColumn('name')]));
        await waitFor(() =>
            expect(screen.getByRole('button', {name: 'clipboardImport.import'})).toBeEnabled(),
        );
        expect(
            await screen.findByRole('button', {name: 'clipboardImport.rowMode'}),
        ).toHaveTextContent('clipboardImport.rowModeUpdate');
    });

    it('does not fall back to insert when the chosen keyed mode has no key after a failed reload', async () => {
        let itemsLoads = 0;
        invokeMock.mockImplementation(async (command, args) => {
            if (command === 'get_tables') return [{name: 'items'}, {name: 'orders'}];
            if (command === 'get_columns') {
                if ((args as {tableName: string}).tableName === 'items') {
                    itemsLoads += 1;
                    if (itemsLoads > 1) throw new Error('connection lost');
                }
                return [tableColumn('sku', true), tableColumn('name')];
            }
            if (command === 'execute_clipboard_import')
                return {rows_inserted: 1, rows_updated: 0, rows_skipped: 0, table_created: false};
            return [];
        });
        await appendToItems();
        fireEvent.click(await screen.findByRole('button', {name: 'clipboardImport.rowMode'}));
        fireEvent.click(await screen.findByRole('option', {name: 'clipboardImport.rowModeUpdate'}));

        fireEvent.click(screen.getByRole('button', {name: 'items'}));
        fireEvent.click(await screen.findByRole('option', {name: 'orders'}));
        fireEvent.click(screen.getByRole('button', {name: 'orders'}));
        fireEvent.click(await screen.findByRole('option', {name: 'items'}));

        await waitFor(() => expect(itemsLoads).toBe(2));
        await waitFor(() =>
            expect(screen.getByRole('button', {name: 'clipboardImport.import'})).toBeDisabled(),
        );
        expect(invokeMock).not.toHaveBeenCalledWith('execute_clipboard_import', expect.anything());
    });
});
