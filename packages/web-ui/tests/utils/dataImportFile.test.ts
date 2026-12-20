import {beforeEach, describe, expect, it, vi} from 'vitest';
import {
    callWithXlsxSource,
    DATA_IMPORT_EXTENSIONS,
    DATA_IMPORT_FILE_LIMIT,
    DATA_IMPORT_UPLOAD_PURPOSE,
    isXlsxImportFile,
    prepareXlsxImportSource,
    readDataImportFile,
    XLSX_UPLOAD_UNAVAILABLE,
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
        expect(source).toEqual({request: {filePath: '/tmp/sales.xlsx'}, upload: null});
        expect(uploadFile).not.toHaveBeenCalled();
    });

    it('uploads on browser, keeps the file, and rejects oversized workbooks', async () => {
        const uploadFile = vi.fn().mockResolvedValue({token: 'tok-xlsx'});
        const blob = new Blob(['xlsx-bytes']);
        const readInputBlob = vi.fn().mockResolvedValue(blob);
        const browserPlatform = {
            negotiation: {environment: 'browser' as const, capabilities: {} as never},
            readInputBlob,
        };

        const source = await prepareXlsxImportSource({uploadFile}, browserPlatform, {
            name: 'sales.xlsx',
            reference: 'browser-ref',
        });
        expect(source).toEqual({
            request: {uploadToken: 'tok-xlsx'},
            upload: {contents: blob, fileName: 'sales.xlsx'},
        });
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

    describe('callWithXlsxSource', () => {
        const upload = {contents: new Blob(['xlsx-bytes']), fileName: 'sales.xlsx'};
        const browserSource = {request: {uploadToken: 'tok-old'}, upload};
        const expired = new Error(
            `${XLSX_UPLOAD_UNAVAILABLE}: File transfer token is missing or expired`,
        );

        it('runs the command once with the current source', async () => {
            const uploadFile = vi.fn();
            const command = vi.fn().mockResolvedValue('preview');

            const outcome = await callWithXlsxSource({uploadFile}, browserSource, command);

            expect(outcome).toEqual({result: 'preview', source: browserSource});
            expect(command).toHaveBeenCalledExactlyOnceWith({uploadToken: 'tok-old'});
            expect(uploadFile).not.toHaveBeenCalled();
        });

        it('uploads the kept file again once when the server dropped the upload', async () => {
            const uploadFile = vi.fn().mockResolvedValue({token: 'tok-new'});
            const command = vi.fn().mockRejectedValueOnce(expired).mockResolvedValue('imported');

            const outcome = await callWithXlsxSource({uploadFile}, browserSource, command);

            expect(uploadFile).toHaveBeenCalledExactlyOnceWith({
                contents: upload.contents,
                fileName: 'sales.xlsx',
                purpose: DATA_IMPORT_UPLOAD_PURPOSE,
            });
            expect(command).toHaveBeenLastCalledWith({uploadToken: 'tok-new'});
            expect(outcome).toEqual({
                result: 'imported',
                source: {request: {uploadToken: 'tok-new'}, upload},
            });
        });

        it('rethrows other errors without uploading again', async () => {
            const uploadFile = vi.fn();
            const command = vi.fn().mockRejectedValue(new Error('Sheet "Big" exceeds the limit'));

            await expect(callWithXlsxSource({uploadFile}, browserSource, command)).rejects.toThrow(
                'Sheet "Big" exceeds the limit',
            );
            expect(command).toHaveBeenCalledOnce();
            expect(uploadFile).not.toHaveBeenCalled();
        });

        it('rethrows on desktop, where there is no upload to renew', async () => {
            const uploadFile = vi.fn();
            const command = vi.fn().mockRejectedValue(expired);
            const desktopSource = {request: {filePath: '/tmp/sales.xlsx'}, upload: null};

            await expect(callWithXlsxSource({uploadFile}, desktopSource, command)).rejects.toBe(
                expired,
            );
            expect(uploadFile).not.toHaveBeenCalled();
        });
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
