import {beforeEach, describe, expect, it, vi} from 'vitest';
import {
    DATA_IMPORT_EXTENSIONS,
    DATA_IMPORT_FILE_LIMIT,
    DATA_IMPORT_UPLOAD_PURPOSE,
    isXlsxImportFile,
    prepareXlsxImportSource,
    readDataImportFile,
    xlsxPreviewToParsedData,
} from '@/utils/dataImportFile';

const readInputFile = vi.fn();
const platform = {readInputFile};
const file = (name = 'data.csv') => ({name, reference: 'opaque-reference'});

describe('readDataImportFile', () => {
    beforeEach(() => {
        readInputFile.mockReset();
        readInputFile.mockResolvedValue(new TextEncoder().encode('a,b\n1,2'));
    });

    it('includes xlsx in DATA_IMPORT_EXTENSIONS', () => {
        expect(DATA_IMPORT_EXTENSIONS).toContain('xlsx');
    });

    it.each(['csv', 'tsv', 'json', 'md', 'CSV'])(
        'reads supported %s files through opaque references',
        async (ext) => {
            expect(await readDataImportFile(file(`data.${ext}`), platform)).toBe('a,b\n1,2');
            expect(readInputFile).toHaveBeenCalledWith('opaque-reference');
        },
    );

    it('rejects oversized bytes before text decoding', async () => {
        readInputFile.mockResolvedValue(new Uint8Array(DATA_IMPORT_FILE_LIMIT + 1));
        await expect(readDataImportFile(file(), platform)).rejects.toMatchObject({
            code: 'tooLarge',
        });
    });

    it('accepts the exact byte limit', async () => {
        readInputFile.mockResolvedValue(new Uint8Array(DATA_IMPORT_FILE_LIMIT));
        expect((await readDataImportFile(file(), platform)).length).toBe(DATA_IMPORT_FILE_LIMIT);
    });

    it('rejects unsupported extensions before reading', async () => {
        await expect(readDataImportFile(file('data.exe'), platform)).rejects.toMatchObject({
            code: 'unsupported',
        });
        expect(readInputFile).not.toHaveBeenCalled();
    });

    it('propagates read errors', async () => {
        readInputFile.mockRejectedValue(new Error('Permission denied'));
        await expect(readDataImportFile(file(), platform)).rejects.toThrow('Permission denied');
    });
});

describe('XLSX import helpers', () => {
    it('detects .xlsx extensions case-insensitively', () => {
        expect(isXlsxImportFile('report.xlsx')).toBe(true);
        expect(isXlsxImportFile('REPORT.XLSX')).toBe(true);
        expect(isXlsxImportFile('report.csv')).toBe(false);
    });

    it('returns a filePath on desktop without uploading', async () => {
        const uploadFile = vi.fn();
        const source = await prepareXlsxImportSource(
            {uploadFile},
            {negotiation: {environment: 'tauri', capabilities: {} as never}},
            {name: 'sales.xlsx', reference: '/tmp/sales.xlsx'},
        );
        expect(source).toEqual({filePath: '/tmp/sales.xlsx'});
        expect(uploadFile).not.toHaveBeenCalled();
    });

    it('uploads once on browser and rejects oversized workbooks', async () => {
        const uploadFile = vi.fn().mockResolvedValue({token: 'tok-xlsx'});
        const readInputBlob = vi.fn().mockResolvedValue(new Blob(['xlsx-bytes']));
        const browserPlatform = {
            negotiation: {environment: 'browser' as const, capabilities: {} as never},
            readInputBlob,
        };

        const source = await prepareXlsxImportSource({uploadFile}, browserPlatform, {
            name: 'sales.xlsx',
            reference: 'browser-ref',
        });
        expect(source).toEqual({uploadToken: 'tok-xlsx'});
        expect(uploadFile).toHaveBeenCalledWith({
            contents: expect.any(Blob),
            fileName: 'sales.xlsx',
            purpose: DATA_IMPORT_UPLOAD_PURPOSE,
        });

        readInputBlob.mockResolvedValue({size: DATA_IMPORT_FILE_LIMIT + 1} as Blob);
        await expect(
            prepareXlsxImportSource({uploadFile}, browserPlatform, {
                name: 'huge.xlsx',
                reference: 'browser-ref',
            }),
        ).rejects.toMatchObject({code: 'tooLarge'});
    });

    it('maps XlsxPreviewResult into ParsedClipboardData', () => {
        const parsed = xlsxPreviewToParsedData({
            sheets: ['Sales', 'Metrics'],
            selectedSheet: 'Sales',
            headers: ['id', 'active'],
            rows: [['1', 'true']],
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
            ],
            rowCount: 150,
            hasHeaderRow: true,
            warnings: ['1 empty rows skipped'],
        });
        expect(parsed.format).toBe('xlsx');
        expect(parsed.rowCount).toBe(150);
        expect(parsed.hasHeaderRow).toBe(true);
        expect(parsed.inferredColumns[0]?.sqlType).toBe('INTEGER');
    });
});
