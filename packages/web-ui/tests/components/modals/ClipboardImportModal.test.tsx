import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {open} from '@tauri-apps/plugin-dialog';
import {readTextFile} from '@tauri-apps/plugin-fs';
import {readText} from '@tauri-apps/plugin-clipboard-manager';
import {act} from '@testing-library/react';
import {DATA_IMPORT_FILE_LIMIT} from '@/utils/dataImportFile';
import {TABLE_TRANSFER_DEADLINE_MS} from '@/utils/tableTransfer';
import {invoke} from '@tauri-apps/api/core';
import {beforeEach, describe, expect, it, vi} from 'vitest';

import {ClipboardImportModal} from '@/components/modals/ClipboardImportModal';
import {chooseOption} from '../../support/select';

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

// The open schema; a multi-database connection with no database open has none.
const openDatabase = vi.hoisted(() => ({schema: 'public' as string | null}));
vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        activeConnectionId: 'c1',
        activeDriver: 'postgres',
        activeSchema: openDatabase.schema,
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

    it.each([
        ['CSV', ','],
        ['TSV', '\t'],
    ])('sends quoted %s whitespace as text rather than null', async (_, sep) => {
        vi.mocked(readText).mockResolvedValue(`id${sep}note\n1${sep}"   "\n2${sep}"  A  "`);
        renderModal('sales');
        fireEvent.change(
            await screen.findByPlaceholderText('clipboardImport.tableNamePlaceholder'),
            {target: {value: 'notes'}},
        );
        fireEvent.click(await screen.findByRole('button', {name: 'clipboardImport.import'}));
        await waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith('execute_clipboard_import', {
                req: expect.objectContaining({
                    rows: [
                        ['1', '   '],
                        ['2', '  A  '],
                    ],
                }),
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

    it.each(['file', 'clipboard'])(
        'sends exact JSON integers from %s to the import RPC',
        async (source) => {
            const json = '[{"id":9007199254740993},{"id":1.0},{"id":1e3}]';
            if (source === 'file') {
                vi.mocked(open).mockResolvedValue('/tmp/ids.json');
                vi.mocked(readTextFile).mockResolvedValue(json);
            } else {
                vi.mocked(readText).mockResolvedValue(json);
            }
            renderModal();
            if (source === 'file') {
                await screen.findByPlaceholderText('clipboardImport.tableNamePlaceholder');
                fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.fileSource'}));
            }
            await screen.findAllByText('9007199254740993');
            fireEvent.change(screen.getByPlaceholderText('clipboardImport.tableNamePlaceholder'), {
                target: {value: 'ids'},
            });
            fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.import'}));
            await waitFor(() =>
                expect(invokeMock).toHaveBeenCalledWith('execute_clipboard_import', {
                    req: expect.objectContaining({rows: [['9007199254740993'], ['1'], ['1000']]}),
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

    it('loads an xlsx workbook, switches sheets, toggles header row, and imports via execute_xlsx_import', async () => {
        vi.mocked(open).mockResolvedValue('/tmp/report.xlsx');
        const salesPreview = {
            sheets: ['Sales', 'Metrics'],
            selectedSheet: 'Sales',
            headers: ['id', 'active', 'order_date'],
            rows: [['1', 'true', '2026-01-15']],
            inferredColumns: [
                {
                    name: 'id',
                    sqlType: 'INTEGER',
                    nullable: false,
                    sampleValues: ['1'],
                    confidence: 'high',
                },
                {
                    name: 'active',
                    sqlType: 'BOOLEAN',
                    nullable: false,
                    sampleValues: ['true'],
                    confidence: 'high',
                },
                {
                    name: 'order_date',
                    sqlType: 'DATE',
                    nullable: false,
                    sampleValues: ['2026-01-15'],
                    confidence: 'high',
                },
            ],
            rowCount: 1,
            hasHeaderRow: true,
            warnings: [],
        };
        const metricsPreview = {
            sheets: ['Sales', 'Metrics'],
            selectedSheet: 'Metrics',
            headers: ['col_1', 'col_2'],
            rows: [
                ['10', 'alpha'],
                ['20', 'beta'],
            ],
            inferredColumns: [
                {
                    name: 'col_1',
                    sqlType: 'INTEGER',
                    nullable: false,
                    sampleValues: ['10', '20'],
                    confidence: 'high',
                },
                {
                    name: 'col_2',
                    sqlType: 'TEXT',
                    nullable: false,
                    sampleValues: ['alpha', 'beta'],
                    confidence: 'high',
                },
            ],
            rowCount: 2,
            hasHeaderRow: false,
            warnings: [],
        };
        const metricsWithHeader = {
            ...metricsPreview,
            headers: ['col_10', 'alpha'],
            rows: [['20', 'beta']],
            rowCount: 1,
            hasHeaderRow: true,
        };

        invokeMock.mockImplementation(async (command, payload) => {
            if (command === 'preview_xlsx_import') {
                const args = payload as {sheetName?: string; hasHeaderRow?: boolean};
                if (args.sheetName === 'Metrics' && args.hasHeaderRow === true) {
                    return metricsWithHeader;
                }
                if (args.sheetName === 'Metrics') return metricsPreview;
                return salesPreview;
            }
            if (command === 'execute_xlsx_import') {
                return {rows_inserted: 1, table_created: true};
            }
            return [];
        });

        renderModal();
        await screen.findAllByText('Mechanical Keyboard');
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.fileSource'}));
        await screen.findByText('report.xlsx');
        expect(invokeMock).toHaveBeenCalledWith('preview_xlsx_import', {
            filePath: '/tmp/report.xlsx',
        });

        // Switch sheet to Metrics
        chooseOption(screen.getByRole('button', {name: 'clipboardImport.sheetLabel'}), 'Metrics');
        await screen.findAllByText('alpha');
        expect(invokeMock).toHaveBeenCalledWith('preview_xlsx_import', {
            filePath: '/tmp/report.xlsx',
            sheetName: 'Metrics',
        });

        // Toggle header row on Metrics
        const headerCheckbox = screen.getByLabelText('clipboardImport.firstRowHeader');
        fireEvent.click(headerCheckbox);
        await waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith('preview_xlsx_import', {
                filePath: '/tmp/report.xlsx',
                sheetName: 'Metrics',
                hasHeaderRow: true,
            }),
        );

        // Set table name and execute import
        fireEvent.change(screen.getByPlaceholderText('clipboardImport.tableNamePlaceholder'), {
            target: {value: 'metrics_imported'},
        });
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.import'}));
        await waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith(
                'execute_xlsx_import',
                {
                    filePath: '/tmp/report.xlsx',
                    req: expect.objectContaining({
                        connection_id: 'c1',
                        table_name: 'metrics_imported',
                        sheet_name: 'Metrics',
                        has_header_row: true,
                        column_indices: [0, 1],
                        create_table: true,
                    }),
                },
                {deadlineMs: TABLE_TRANSFER_DEADLINE_MS},
            ),
        );
    });

    it('uploads a browser workbook again when the server dropped it before import', async () => {
        const blob = new Blob(['xlsx-bytes']);
        const uploadFile = vi
            .fn()
            .mockResolvedValueOnce({token: 'tok-1'})
            .mockResolvedValueOnce({token: 'tok-2'});
        Object.assign(client, {uploadFile});
        Object.assign(platform, {
            negotiation: {environment: 'browser', capabilities: {}},
            readInputBlob: vi.fn().mockResolvedValue(blob),
        });
        try {
            vi.mocked(open).mockResolvedValue('/tmp/report.xlsx');
            let executeCalls = 0;
            invokeMock.mockImplementation(async (command) => {
                if (command === 'preview_xlsx_import') {
                    return {
                        sheets: ['Sheet1'],
                        selectedSheet: 'Sheet1',
                        headers: ['id'],
                        rows: [['1']],
                        inferredColumns: [
                            {
                                name: 'id',
                                sqlType: 'INTEGER',
                                nullable: false,
                                sampleValues: ['1'],
                                confidence: 'high',
                            },
                        ],
                        rowCount: 1,
                        hasHeaderRow: true,
                        warnings: [],
                    };
                }
                if (command === 'execute_xlsx_import') {
                    executeCalls += 1;
                    if (executeCalls === 1) {
                        throw new Error(
                            'xlsx_upload_unavailable: File transfer token is missing or expired',
                        );
                    }
                    return {rows_inserted: 1, table_created: true};
                }
                return [];
            });

            renderModal();
            await screen.findAllByText('Mechanical Keyboard');
            fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.fileSource'}));
            await screen.findByText('report.xlsx');
            expect(invokeMock).toHaveBeenCalledWith('preview_xlsx_import', {uploadToken: 'tok-1'});

            fireEvent.change(screen.getByPlaceholderText('clipboardImport.tableNamePlaceholder'), {
                target: {value: 'report'},
            });
            fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.import'}));
            await waitFor(() =>
                expect(invokeMock).toHaveBeenCalledWith(
                    'execute_xlsx_import',
                    {
                        uploadToken: 'tok-2',
                        req: expect.objectContaining({table_name: 'report', sheet_name: 'Sheet1'}),
                    },
                    {deadlineMs: TABLE_TRANSFER_DEADLINE_MS},
                ),
            );
            expect(executeCalls).toBe(2);
            expect(uploadFile).toHaveBeenLastCalledWith({
                contents: blob,
                fileName: 'report.xlsx',
                purpose: 'data-import',
            });
        } finally {
            Reflect.deleteProperty(client, 'uploadFile');
            Reflect.deleteProperty(platform, 'negotiation');
            Reflect.deleteProperty(platform, 'readInputBlob');
        }
    });

    it('clears retained xlsx preview when reopened with an empty clipboard', async () => {
        vi.mocked(open).mockResolvedValue('/tmp/large.xlsx');
        invokeMock.mockImplementation(async (command) => {
            if (command === 'preview_xlsx_import') {
                return {
                    sheets: ['Data'],
                    selectedSheet: 'Data',
                    headers: ['id'],
                    rows: [['1']],
                    inferredColumns: [
                        {
                            name: 'id',
                            sqlType: 'INTEGER',
                            nullable: false,
                            sampleValues: ['1'],
                            confidence: 'high',
                        },
                    ],
                    rowCount: 250,
                    hasHeaderRow: true,
                    warnings: [],
                };
            }
            return [];
        });

        const {rerender} = renderModal();
        await screen.findAllByText('Mechanical Keyboard');
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.fileSource'}));
        await screen.findByText('large.xlsx');

        // Close modal and clear clipboard before reopening
        vi.mocked(readText).mockResolvedValue('');
        rerender(
            <ClipboardImportModal
                isOpen={false}
                onClose={vi.fn()}
                onSuccess={vi.fn()}
                schema="analytics"
            />,
        );
        rerender(
            <ClipboardImportModal
                isOpen
                onClose={vi.fn()}
                onSuccess={vi.fn()}
                schema="analytics"
            />,
        );

        await screen.findByText('clipboardImport.noData');
        expect(screen.queryByText('large.xlsx')).not.toBeInTheDocument();
        expect(
            screen.queryByRole('button', {name: 'clipboardImport.import'}),
        ).not.toBeInTheDocument();
    });

    it('rebuilds append-mode column mapping after switching sheet or toggling header row', async () => {
        vi.mocked(open).mockResolvedValue('/tmp/report.xlsx');
        const salesPreview = {
            sheets: ['Sales', 'Metrics'],
            selectedSheet: 'Sales',
            headers: ['id', 'amount'],
            rows: [['1', '42']],
            inferredColumns: [
                {
                    name: 'id',
                    sqlType: 'INTEGER',
                    nullable: false,
                    sampleValues: ['1'],
                    confidence: 'high',
                },
                {
                    name: 'amount',
                    sqlType: 'INTEGER',
                    nullable: false,
                    sampleValues: ['42'],
                    confidence: 'high',
                },
            ],
            rowCount: 1,
            hasHeaderRow: true,
            warnings: [],
        };
        const metricsNoHeader = {
            sheets: ['Sales', 'Metrics'],
            selectedSheet: 'Metrics',
            headers: ['col_1', 'col_2'],
            rows: [
                ['id', 'label'],
                ['10', 'alpha'],
            ],
            inferredColumns: [
                {
                    name: 'col_1',
                    sqlType: 'TEXT',
                    nullable: false,
                    sampleValues: ['id', '10'],
                    confidence: 'high',
                },
                {
                    name: 'col_2',
                    sqlType: 'TEXT',
                    nullable: false,
                    sampleValues: ['label', 'alpha'],
                    confidence: 'high',
                },
            ],
            rowCount: 2,
            hasHeaderRow: false,
            warnings: [],
        };
        const metricsWithHeader = {
            sheets: ['Sales', 'Metrics'],
            selectedSheet: 'Metrics',
            headers: ['id', 'label'],
            rows: [['10', 'alpha']],
            inferredColumns: [
                {
                    name: 'id',
                    sqlType: 'INTEGER',
                    nullable: false,
                    sampleValues: ['10'],
                    confidence: 'high',
                },
                {
                    name: 'label',
                    sqlType: 'TEXT',
                    nullable: false,
                    sampleValues: ['alpha'],
                    confidence: 'high',
                },
            ],
            rowCount: 1,
            hasHeaderRow: true,
            warnings: [],
        };

        invokeMock.mockImplementation(async (command, payload) => {
            if (command === 'get_tables') return [{name: 'metrics_existing'}];
            if (command === 'get_columns') return [{name: 'id'}, {name: 'label'}];
            if (command === 'preview_xlsx_import') {
                const args = payload as {sheetName?: string; hasHeaderRow?: boolean};
                if (args.sheetName === 'Metrics' && args.hasHeaderRow === true) {
                    return metricsWithHeader;
                }
                if (args.sheetName === 'Metrics') return metricsNoHeader;
                return salesPreview;
            }
            if (command === 'execute_xlsx_import') {
                return {rows_inserted: 1, table_created: false};
            }
            return [];
        });

        renderModal();
        await screen.findAllByText('Mechanical Keyboard');
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.fileSource'}));
        await screen.findByText('report.xlsx');

        const importButton = screen.getByRole('button', {name: 'clipboardImport.import'});

        // Enter append mode and select existing table metrics_existing
        fireEvent.click(screen.getByRole('button', {name: /clipboardImport\.appendTo/}));
        chooseOption(
            screen.getByRole('button', {name: 'clipboardImport.selectTablePlaceholder'}),
            'metrics_existing',
        );
        await waitFor(() => expect(importButton).not.toBeDisabled());

        // Switch to Metrics (no header -> col_1/col_2 do not match)
        chooseOption(screen.getByRole('button', {name: 'clipboardImport.sheetLabel'}), 'Metrics');
        await screen.findAllByText('alpha');
        await waitFor(() => expect(importButton).toBeDisabled());

        // Toggle header row on -> id and label auto-map and Import re-enables
        fireEvent.click(screen.getByLabelText('clipboardImport.firstRowHeader'));
        await waitFor(() => expect(importButton).not.toBeDisabled());

        // Switch back to Sales -> id auto-maps and Import stays enabled
        chooseOption(screen.getByRole('button', {name: 'clipboardImport.sheetLabel'}), 'Sales');
        await screen.findAllByText('42');
        await waitFor(() => expect(importButton).not.toBeDisabled());

        fireEvent.click(importButton);
        await waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith(
                'execute_xlsx_import',
                {
                    filePath: '/tmp/report.xlsx',
                    req: expect.objectContaining({
                        table_name: 'metrics_existing',
                        sheet_name: 'Sales',
                        create_table: false,
                        column_indices: [0],
                        columns: [expect.objectContaining({name: 'id'})],
                    }),
                },
                {deadlineMs: TABLE_TRANSFER_DEADLINE_MS},
            ),
        );
    });
});

describe('ClipboardImportModal with no database open', () => {
    beforeEach(() => {
        openDatabase.schema = null;
        invokeMock.mockReset();
        vi.mocked(readText).mockReset().mockResolvedValue('sku\tname\nKB-101\tMechanical Keyboard');
        invokeMock.mockImplementation(async (command) =>
            command === 'execute_clipboard_import' ? {rows_inserted: 1, table_created: true} : [],
        );
        return () => {
            openDatabase.schema = 'public';
        };
    });

    const renderWithDatabases = (onSuccess = vi.fn()) =>
        render(
            <ClipboardImportModal
                isOpen
                databases={['shop', 'crm']}
                onClose={vi.fn()}
                onSuccess={onSuccess}
            />,
        );

    const typeTableName = async (name: string) =>
        fireEvent.change(
            await screen.findByPlaceholderText('clipboardImport.tableNamePlaceholder'),
            {target: {value: name}},
        );

    it('waits for a database before it can import', async () => {
        renderWithDatabases();
        await typeTableName('new_arrivals');

        expect(screen.getByRole('button', {name: 'clipboardImport.import'})).toBeDisabled();
        expect(invokeMock).not.toHaveBeenCalledWith('get_tables', expect.anything());
        expect(screen.getByLabelText('clipboardImport.database')).toHaveAttribute(
            'aria-haspopup',
            'listbox',
        );
    });

    it('imports into the chosen database and keeps the form', async () => {
        const onSuccess = vi.fn();
        renderWithDatabases(onSuccess);
        await typeTableName('new_arrivals');

        chooseOption(screen.getByRole('button', {name: 'clipboardImport.database'}), 'shop');
        await waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith('get_tables', {
                connectionId: 'c1',
                schema: 'shop',
            }),
        );
        expect(screen.getByPlaceholderText('clipboardImport.tableNamePlaceholder')).toHaveValue(
            'new_arrivals',
        );
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.import'}));

        await waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith('execute_clipboard_import', {
                req: expect.objectContaining({table_name: 'new_arrivals', schema: 'shop'}),
            }),
        );
        expect(onSuccess).toHaveBeenCalledWith('shop');
    });

    it('ignores a late table list from a database no longer chosen', async () => {
        let answerShop: (tables: {name: string}[]) => void = () => {};
        invokeMock.mockImplementation(async (command, args) => {
            if (command !== 'get_tables') return [];
            if ((args as {schema?: string}).schema === 'shop')
                return new Promise((resolve) => (answerShop = resolve));
            return [];
        });
        renderWithDatabases();
        await typeTableName('orders');
        const database = screen.getByRole('button', {name: 'clipboardImport.database'});

        chooseOption(database, 'shop');
        chooseOption(database, 'crm');
        await waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith('get_tables', {
                connectionId: 'c1',
                schema: 'crm',
            }),
        );
        await act(async () => answerShop([{name: 'orders'}]));

        expect(screen.queryByText('clipboardImport.tableExists')).toBeNull();
    });

    it("drops the old database's column mappings when another is chosen", async () => {
        const columnsBySchema: Record<string, {name: string}[]> = {
            shop: [{name: 'sku'}, {name: 'name'}],
            crm: [{name: 'code'}, {name: 'name'}],
        };
        invokeMock.mockImplementation(async (command, args) => {
            if (command === 'get_tables') return [{name: 'orders'}];
            if (command === 'get_columns')
                return columnsBySchema[(args as {schema: string}).schema];
            if (command === 'execute_clipboard_import')
                return {rows_inserted: 1, table_created: false};
            return [];
        });
        renderWithDatabases();
        await screen.findByPlaceholderText('clipboardImport.tableNamePlaceholder');
        const database = screen.getByRole('button', {name: 'clipboardImport.database'});
        const importButton = screen.getByRole('button', {name: 'clipboardImport.import'});

        chooseOption(database, 'shop');
        fireEvent.click(screen.getByRole('button', {name: /clipboardImport\.appendTo/}));
        chooseOption(
            await screen.findByRole('button', {name: 'clipboardImport.selectTablePlaceholder'}),
            'orders',
        );
        await waitFor(() => expect(importButton).toBeEnabled());
        chooseOption(database, 'crm');
        await waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith(
                'get_columns',
                expect.objectContaining({schema: 'crm'}),
            ),
        );
        await waitFor(() => expect(importButton).toBeEnabled());
        fireEvent.click(importButton);

        await waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith('execute_clipboard_import', {
                req: expect.objectContaining({
                    schema: 'crm',
                    columns: [expect.objectContaining({name: 'name'})],
                }),
            }),
        );
    });

    it("maps a column marked as new to the other database's column of that name", async () => {
        const columnsBySchema: Record<string, {name: string}[]> = {
            shop: [{name: 'name'}],
            crm: [{name: 'sku'}, {name: 'name'}],
        };
        invokeMock.mockImplementation(async (command, args) => {
            if (command === 'get_tables') return [{name: 'orders'}];
            if (command === 'get_columns')
                return columnsBySchema[(args as {schema: string}).schema];
            if (command === 'execute_clipboard_import')
                return {rows_inserted: 1, table_created: false};
            return [];
        });
        renderWithDatabases();
        await screen.findByPlaceholderText('clipboardImport.tableNamePlaceholder');
        const database = screen.getByRole('button', {name: 'clipboardImport.database'});
        const importButton = screen.getByRole('button', {name: 'clipboardImport.import'});

        chooseOption(database, 'shop');
        fireEvent.click(screen.getByRole('button', {name: /clipboardImport\.appendTo/}));
        chooseOption(
            await screen.findByRole('button', {name: 'clipboardImport.selectTablePlaceholder'}),
            'orders',
        );
        chooseOption(
            await screen.findByRole('button', {name: 'clipboardImport.skipColumn'}),
            '+ clipboardImport.createNewColumn',
        );
        chooseOption(database, 'crm');
        await waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith(
                'get_columns',
                expect.objectContaining({schema: 'crm'}),
            ),
        );
        await waitFor(() => expect(screen.getByRole('button', {name: 'sku'})).toBeInTheDocument());
        fireEvent.click(importButton);

        await waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith('execute_clipboard_import', {
                req: expect.objectContaining({schema: 'crm', add_columns: []}),
            }),
        );
    });

    it('asks for no database when one is open', async () => {
        openDatabase.schema = 'crm';
        renderWithDatabases();
        await typeTableName('new_arrivals');

        expect(screen.queryByRole('button', {name: 'clipboardImport.database'})).toBeNull();
        expect(screen.getByRole('button', {name: 'clipboardImport.import'})).toBeEnabled();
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

    it('maps a source header to the target column with its exact case (#1918)', async () => {
        vi.mocked(readText).mockResolvedValue('[{"ID":42,"v":"x"}]');
        mockTable([tableColumn('id'), tableColumn('ID', true), tableColumn('v')]);
        await appendToItems();
        await waitFor(() =>
            expect(screen.getByRole('button', {name: 'clipboardImport.import'})).toBeEnabled(),
        );

        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.import'}));

        await waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith('execute_clipboard_import', {
                req: expect.objectContaining({
                    columns: [
                        expect.objectContaining({name: 'ID'}),
                        expect.objectContaining({name: 'v'}),
                    ],
                }),
            }),
        );
    });

    it('leaves a header unmapped when it matches several target columns ignoring case', async () => {
        vi.mocked(readText).mockResolvedValue('Id\tv\n7\tz');
        mockTable([tableColumn('id'), tableColumn('ID', true), tableColumn('v')]);
        await appendToItems();
        await waitFor(() =>
            expect(screen.getByRole('button', {name: 'clipboardImport.import'})).toBeEnabled(),
        );

        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.import'}));

        // `Id` is skipped: only `v` is imported until the user picks `id` or `ID`.
        await waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith('execute_clipboard_import', {
                req: expect.objectContaining({columns: [expect.objectContaining({name: 'v'})]}),
            }),
        );
    });

    it('maps a renamed column by its new name, not by its source header', async () => {
        vi.mocked(readText).mockResolvedValue('Name\tv\nAda\tx');
        mockTable([tableColumn('name'), tableColumn('full_name'), tableColumn('v')]);
        renderModal();

        // Rename `name` (from the header `Name`) while creating, then append instead.
        fireEvent.change(await screen.findByDisplayValue('name'), {target: {value: 'full_name'}});
        fireEvent.click(screen.getByRole('button', {name: /clipboardImport\.appendTo/}));
        fireEvent.click(
            await screen.findByRole('button', {name: 'clipboardImport.selectTablePlaceholder'}),
        );
        fireEvent.click(await screen.findByRole('option', {name: 'items'}));
        await waitFor(() =>
            expect(screen.getByRole('button', {name: 'clipboardImport.import'})).toBeEnabled(),
        );

        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.import'}));

        await waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith('execute_clipboard_import', {
                req: expect.objectContaining({
                    create_table: false,
                    columns: [
                        expect.objectContaining({name: 'full_name'}),
                        expect.objectContaining({name: 'v'}),
                    ],
                }),
            }),
        );
    });

    it('sends the row mode and key with an XLSX import', async () => {
        vi.mocked(open).mockResolvedValue('/tmp/items.xlsx');
        mockTable([tableColumn('sku', true), tableColumn('name')]);
        const fallback = invokeMock.getMockImplementation()!;
        invokeMock.mockImplementation(async (command, payload) => {
            if (command === 'preview_xlsx_import')
                return {
                    sheets: ['Items'],
                    selectedSheet: 'Items',
                    headers: ['sku', 'name'],
                    rows: [['KB-101', 'Mechanical Keyboard']],
                    inferredColumns: ['sku', 'name'].map((name) => ({
                        name,
                        sqlType: 'TEXT',
                        nullable: false,
                        sampleValues: [],
                        confidence: 'high',
                    })),
                    rowCount: 1,
                    hasHeaderRow: true,
                    warnings: [],
                };
            if (command === 'execute_xlsx_import')
                return {rows_inserted: 0, rows_updated: 1, rows_skipped: 0, table_created: false};
            return fallback(command, payload);
        });

        await appendToItems();
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.fileSource'}));
        await screen.findByText('items.xlsx');
        fireEvent.click(await screen.findByRole('button', {name: 'clipboardImport.rowMode'}));
        fireEvent.click(await screen.findByRole('option', {name: 'clipboardImport.rowModeUpsert'}));
        fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.import'}));

        await waitFor(() =>
            expect(invokeMock).toHaveBeenCalledWith(
                'execute_xlsx_import',
                {
                    filePath: '/tmp/items.xlsx',
                    req: expect.objectContaining({
                        sheet_name: 'Items',
                        create_table: false,
                        row_mode: 'upsert',
                        key_columns: ['sku'],
                    }),
                },
                {deadlineMs: TABLE_TRANSFER_DEADLINE_MS},
            ),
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

    describe('when a reload changes the keys of the table', () => {
        const uniqueIndex = (name: string, column_name: string) => ({
            name,
            column_name,
            is_unique: true,
            is_primary: false,
            seq_in_index: 1,
        });

        // items has the primary key id and a unique index on sku. The second
        // load of items (after a visit to orders) returns `reloadedIndexes`.
        const chooseSkuThenReload = async (reloadedIndexes: ReturnType<typeof uniqueIndex>[]) => {
            vi.mocked(readText).mockResolvedValue('id\tsku\temail\n2\tS2\te1@example.com');
            let itemsIndexLoads = 0;
            invokeMock.mockImplementation(async (command, args) => {
                if (command === 'get_tables') return [{name: 'items'}, {name: 'orders'}];
                if (command === 'get_columns')
                    return [tableColumn('id', true), tableColumn('sku'), tableColumn('email')];
                if (command === 'get_indexes') {
                    if ((args as {tableName: string}).tableName !== 'items') return [];
                    itemsIndexLoads += 1;
                    return itemsIndexLoads > 1 ? reloadedIndexes : [uniqueIndex('z_sku', 'sku')];
                }
                if (command === 'execute_clipboard_import')
                    return {
                        rows_inserted: 0,
                        rows_updated: 1,
                        rows_skipped: 0,
                        table_created: false,
                    };
                return [];
            });
            await appendToItems();
            fireEvent.click(await screen.findByRole('button', {name: 'clipboardImport.rowMode'}));
            fireEvent.click(
                await screen.findByRole('option', {name: 'clipboardImport.rowModeUpsert'}),
            );
            fireEvent.click(await screen.findByRole('button', {name: 'clipboardImport.matchKey'}));
            fireEvent.click(
                (await screen.findAllByRole('option', {name: 'clipboardImport.matchKeyOption'}))[1],
            );

            fireEvent.click(screen.getByRole('button', {name: 'items'}));
            fireEvent.click(await screen.findByRole('option', {name: 'orders'}));
            fireEvent.click(screen.getByRole('button', {name: 'orders'}));
            fireEvent.click(await screen.findByRole('option', {name: 'items'}));
            await waitFor(() => expect(itemsIndexLoads).toBe(2));
        };

        it('keeps the first key when a keyed mode was chosen without picking one', async () => {
            // items has no primary key, only a unique index on sku. On the
            // second load a_email sorts first, so the keys become [email, sku].
            vi.mocked(readText).mockResolvedValue('id\tsku\temail\n2\tS2\te1@example.com');
            let itemsIndexLoads = 0;
            invokeMock.mockImplementation(async (command, args) => {
                if (command === 'get_tables') return [{name: 'items'}, {name: 'orders'}];
                if (command === 'get_columns')
                    return [tableColumn('id'), tableColumn('sku'), tableColumn('email')];
                if (command === 'get_indexes') {
                    if ((args as {tableName: string}).tableName !== 'items') return [];
                    itemsIndexLoads += 1;
                    return itemsIndexLoads > 1
                        ? [uniqueIndex('a_email', 'email'), uniqueIndex('z_sku', 'sku')]
                        : [uniqueIndex('z_sku', 'sku')];
                }
                if (command === 'execute_clipboard_import')
                    return {
                        rows_inserted: 0,
                        rows_updated: 1,
                        rows_skipped: 0,
                        table_created: false,
                    };
                return [];
            });
            await appendToItems();
            fireEvent.click(await screen.findByRole('button', {name: 'clipboardImport.rowMode'}));
            fireEvent.click(
                await screen.findByRole('option', {name: 'clipboardImport.rowModeUpsert'}),
            );
            fireEvent.click(screen.getByRole('button', {name: 'items'}));
            fireEvent.click(await screen.findByRole('option', {name: 'orders'}));
            fireEvent.click(screen.getByRole('button', {name: 'orders'}));
            fireEvent.click(await screen.findByRole('option', {name: 'items'}));
            await waitFor(() => expect(itemsIndexLoads).toBe(2));
            await waitFor(() =>
                expect(screen.getByRole('button', {name: 'clipboardImport.import'})).toBeEnabled(),
            );
            fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.import'}));

            await waitFor(() =>
                expect(invokeMock).toHaveBeenCalledWith('execute_clipboard_import', {
                    req: expect.objectContaining({row_mode: 'upsert', key_columns: ['sku']}),
                }),
            );
        });

        it('keeps matching by the chosen key when a new key sorts before it', async () => {
            // a_email sorts before z_sku, so the keys become [id, email, sku].
            await chooseSkuThenReload([
                uniqueIndex('a_email', 'email'),
                uniqueIndex('z_sku', 'sku'),
            ]);
            await waitFor(() =>
                expect(screen.getByRole('button', {name: 'clipboardImport.import'})).toBeEnabled(),
            );
            fireEvent.click(screen.getByRole('button', {name: 'clipboardImport.import'}));

            await waitFor(() =>
                expect(invokeMock).toHaveBeenCalledWith('execute_clipboard_import', {
                    req: expect.objectContaining({row_mode: 'upsert', key_columns: ['sku']}),
                }),
            );
        });

        it('blocks the import when the chosen key is gone', async () => {
            await chooseSkuThenReload([uniqueIndex('a_email', 'email')]);
            const picker = await screen.findByRole('button', {name: 'clipboardImport.matchKey'});
            expect(picker).toHaveTextContent('clipboardImport.matchKeyPlaceholder');
            expect(screen.getByText('clipboardImport.matchKeyGone')).toBeInTheDocument();

            expect(screen.getByRole('button', {name: 'clipboardImport.import'})).toBeDisabled();
            expect(invokeMock).not.toHaveBeenCalledWith(
                'execute_clipboard_import',
                expect.anything(),
            );
        });
    });
});
