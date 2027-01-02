import {act, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {save} from '@tauri-apps/plugin-dialog';
import {writeFile} from '@tauri-apps/plugin-fs';
import {ResultToolbar} from '@/components/notebook/ResultToolbar';
import {AlertContext} from '@/contexts/AlertContext';
import type {AlertContextType} from '@/contexts/AlertContext';
import type {QueryResult} from '@/types/editor';
import {useSettings} from '@/hooks/useSettings';

vi.mock('@/hooks/useTabularisClient', () => import('../../support/tauriBackedHooks'));
vi.mock('@/hooks/usePlatformCapabilities', () => import('../../support/tauriBackedHooks'));
// Keep exports in memory; never call the native dialog or filesystem.
vi.mock('@tauri-apps/plugin-dialog', () => ({save: vi.fn()}));
vi.mock('@tauri-apps/plugin-fs', () => ({
    writeTextFile: vi.fn(),
    readFile: vi.fn(),
    writeFile: vi.fn(),
}));
vi.mock('@/hooks/useSettings', () => ({useSettings: vi.fn()}));

const mockSave = vi.mocked(save);
// Exports go through the platform download, which writes the encoded bytes.
const mockWriteFile = vi.mocked(writeFile);
const mockUseSettings = vi.mocked(useSettings);

function useCsvDelimiter(csvDelimiter?: string) {
    mockUseSettings.mockReturnValue({
        settings: {csvDelimiter},
    } as unknown as ReturnType<typeof useSettings>);
}
const showAlert = vi.fn<AlertContextType['showAlert']>();

const result: QueryResult = {
    columns: ['id', 'name', 'active', 'note'],
    rows: [
        [1, 'Ada, "Lovelace"', true, null],
        [2, 'Grace\nHopper', false, ''],
    ],
    affected_rows: 0,
};

const formats = [
    {
        format: 'csv',
        label: 'CSV',
        output: 'id,name,active,note\n1,"Ada, ""Lovelace""",true,NULL\n2,"Grace\nHopper",false,\n',
    },
    {
        format: 'json',
        label: 'JSON',
        output: `[
  {
    "id": 1,
    "name": "Ada, \\"Lovelace\\"",
    "active": true,
    "note": null
  },
  {
    "id": 2,
    "name": "Grace\\nHopper",
    "active": false,
    "note": ""
  }
]`,
    },
] as const;

describe('ResultToolbar', () => {
    describe.each(formats)('$label export', ({format, label, output}) => {
        const filePath = `/exports/result.${format}`;

        beforeEach(() => {
            useCsvDelimiter(',');
            mockSave.mockReset().mockResolvedValue(filePath);
            mockWriteFile.mockReset().mockResolvedValue(undefined);
            showAlert.mockReset();
            vi.spyOn(console, 'error').mockImplementation(() => {});
            render(
                <AlertContext.Provider value={{showAlert}}>
                    <ResultToolbar result={result} executionTime={12.5} />
                </AlertContext.Provider>,
            );
        });

        afterEach(() => {
            vi.restoreAllMocks();
        });

        async function clickExport() {
            await act(async () => {
                fireEvent.click(screen.getByRole('button', {name: label}));
            });
        }

        it('saves the exact serialized output and shows one success alert', async () => {
            await clickExport();

            expect(mockSave).toHaveBeenCalledExactlyOnceWith({
                defaultPath: `result.${format}`,
                filters: [{name: label, extensions: [format]}],
            });
            expect(mockWriteFile).toHaveBeenCalledExactlyOnceWith(
                filePath,
                new TextEncoder().encode(output),
            );
            expect(showAlert).toHaveBeenCalledExactlyOnceWith(
                'editor.notebook.resultExportSuccess',
                {kind: 'info'},
            );
            expect(console.error).not.toHaveBeenCalled();
        });

        it('silently cancels without writing or alerting', async () => {
            mockSave.mockResolvedValueOnce(null);

            await clickExport();

            expect(mockSave).toHaveBeenCalledTimes(1);
            expect(mockWriteFile).not.toHaveBeenCalled();
            expect(showAlert).not.toHaveBeenCalled();
            expect(console.error).not.toHaveBeenCalled();
        });

        it.each(['dialog', 'write'] as const)(
            'shows only an error alert when the %s rejects',
            async (stage) => {
                const error = new Error(`${stage} rejected`);
                if (stage === 'dialog') {
                    mockSave.mockRejectedValueOnce(error);
                } else {
                    mockWriteFile.mockRejectedValueOnce(error);
                }

                await clickExport();

                expect(mockSave).toHaveBeenCalledTimes(1);
                if (stage === 'dialog') {
                    expect(mockWriteFile).not.toHaveBeenCalled();
                } else {
                    expect(mockWriteFile).toHaveBeenCalledExactlyOnceWith(
                        filePath,
                        new TextEncoder().encode(output),
                    );
                }
                expect(showAlert).toHaveBeenCalledExactlyOnceWith('editor.notebook.exportError', {
                    kind: 'error',
                });
                expect(showAlert).not.toHaveBeenCalledWith('editor.notebook.resultExportSuccess', {
                    kind: 'info',
                });
                expect(console.error).toHaveBeenCalledExactlyOnceWith(
                    `${label} export failed:`,
                    error,
                );
            },
        );

        it('waits for the write to resolve before showing success', async () => {
            let resolveWrite!: () => void;
            const pendingWrite = new Promise<void>((resolve) => {
                resolveWrite = resolve;
            });
            mockWriteFile.mockReturnValueOnce(pendingWrite);

            await clickExport();

            expect(mockWriteFile).toHaveBeenCalledExactlyOnceWith(
                filePath,
                new TextEncoder().encode(output),
            );
            expect(showAlert).not.toHaveBeenCalled();

            await act(async () => {
                resolveWrite();
                await pendingWrite;
            });

            expect(showAlert).toHaveBeenCalledExactlyOnceWith(
                'editor.notebook.resultExportSuccess',
                {kind: 'info'},
            );
            expect(console.error).not.toHaveBeenCalled();
        });
    });
});
describe('ResultToolbar CSV delimiter', () => {
    it('keeps an empty-string record in a one-column result', async () => {
        useCsvDelimiter(',');
        mockSave.mockReset().mockResolvedValue('/exports/result.csv');
        mockWriteFile.mockReset().mockResolvedValue(undefined);
        render(
            <AlertContext.Provider value={{showAlert}}>
                <ResultToolbar result={{...result, columns: ['v'], rows: [['A'], [''], ['B']]}} />
            </AlertContext.Provider>,
        );
        await act(async () => {
            fireEvent.click(screen.getByRole('button', {name: 'CSV'}));
        });
        expect(mockWriteFile).toHaveBeenCalledExactlyOnceWith(
            '/exports/result.csv',
            new TextEncoder().encode('v\nA\n""\nB\n'),
        );
    });

    it('writes the CSV with the configured delimiter, like the editor export', async () => {
        useCsvDelimiter(';');
        mockSave.mockReset().mockResolvedValue('/exports/result.csv');
        mockWriteFile.mockReset().mockResolvedValue(undefined);
        render(
            <AlertContext.Provider value={{showAlert}}>
                <ResultToolbar result={result} executionTime={1} />
            </AlertContext.Provider>,
        );

        await act(async () => {
            fireEvent.click(screen.getByRole('button', {name: 'CSV'}));
        });

        expect(mockWriteFile).toHaveBeenCalledExactlyOnceWith(
            '/exports/result.csv',
            new TextEncoder().encode(
                'id;name;active;note\n1;"Ada, ""Lovelace""";true;NULL\n2;"Grace\nHopper";false;\n',
            ),
        );
    });

    it('warns when the file holds only the start of a binary value', async () => {
        useCsvDelimiter(',');
        mockSave.mockReset().mockResolvedValue('/exports/result.csv');
        mockWriteFile.mockReset().mockResolvedValue(undefined);
        showAlert.mockReset();
        const rows = [[1, 'BLOB:30000:application/octet-stream:AAEC']];
        render(
            <AlertContext.Provider value={{showAlert}}>
                <ResultToolbar result={{columns: ['id', 'data'], rows, affected_rows: 0}} />
            </AlertContext.Provider>,
        );

        await act(async () => {
            fireEvent.click(screen.getByRole('button', {name: 'CSV'}));
        });

        expect(mockWriteFile).toHaveBeenCalledTimes(1);
        expect(showAlert).toHaveBeenCalledExactlyOnceWith('editor.exportShortenedBlobsWarning', {
            kind: 'warning',
        });
    });
});
