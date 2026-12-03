import type {TabularisClient} from '@/api/client';
import type {XlsxImportSourceRequest, XlsxPreviewResult} from '@/api/contract';
import type {ChosenInputFile, PlatformCapabilities} from '@/platform/capabilities';
import type {ParsedClipboardData} from './clipboardParser';
import {toErrorMessage} from './errors';

export const DATA_IMPORT_FILE_LIMIT = 20 * 1024 * 1024;
export const DATA_IMPORT_UPLOAD_PURPOSE = 'data-import';
const TEXT_DATA_IMPORT_EXTENSIONS = ['csv', 'tsv', 'json', 'md'];
export const DATA_IMPORT_EXTENSIONS = [...TEXT_DATA_IMPORT_EXTENSIONS, 'xlsx'];
// Prefix of the backend error for a browser upload the server no longer holds.
export const XLSX_UPLOAD_UNAVAILABLE = 'xlsx_upload_unavailable';

type XlsxUpload = {readonly contents: Blob; readonly fileName: string};

/** Where XLSX commands read the workbook, plus the browser file kept to upload it again. */
export interface PreparedXlsxImportSource {
    readonly request: XlsxImportSourceRequest;
    // Browser only: a platform file reference can be read once, so the file itself is kept.
    readonly upload: XlsxUpload | null;
}

export class DataImportFileError extends Error {
    readonly code: 'tooLarge' | 'unsupported' | 'notFile';

    constructor(code: DataImportFileError['code']) {
        super(code);
        this.code = code;
    }
}

export function isXlsxImportFile(fileName: string): boolean {
    return fileName.split('.').pop()?.toLowerCase() === 'xlsx';
}

/** Read supported text through the active platform's opaque file reference. */
export async function readDataImportFile(
    file: ChosenInputFile,
    platform: Pick<PlatformCapabilities, 'readInputFile'>,
): Promise<string> {
    const extension = file.name.split('.').pop()?.toLowerCase();
    if (!extension || !TEXT_DATA_IMPORT_EXTENSIONS.includes(extension)) {
        throw new DataImportFileError('unsupported');
    }
    const bytes = await platform.readInputFile(file.reference);
    if (bytes.byteLength > DATA_IMPORT_FILE_LIMIT) {
        throw new DataImportFileError('tooLarge');
    }
    return new TextDecoder().decode(bytes);
}

async function uploadXlsx(
    client: Pick<TabularisClient, 'uploadFile'>,
    upload: XlsxUpload,
): Promise<XlsxImportSourceRequest> {
    const metadata = await client.uploadFile({...upload, purpose: DATA_IMPORT_UPLOAD_PURPOSE});
    return {uploadToken: metadata.token};
}

/** A desktop path, or a browser file uploaded for XLSX preview and import. */
export async function prepareXlsxImportSource(
    client: Pick<TabularisClient, 'uploadFile'>,
    platform: Partial<Pick<PlatformCapabilities, 'negotiation' | 'readInputBlob'>>,
    file: ChosenInputFile,
): Promise<PreparedXlsxImportSource> {
    if (!isXlsxImportFile(file.name)) {
        throw new DataImportFileError('unsupported');
    }
    if (platform.negotiation?.environment === 'browser' && platform.readInputBlob) {
        const contents = await platform.readInputBlob(file.reference);
        if (contents.size > DATA_IMPORT_FILE_LIMIT) {
            throw new DataImportFileError('tooLarge');
        }
        const upload = {contents, fileName: file.name};
        return {request: await uploadXlsx(client, upload), upload};
    }
    return {request: {filePath: file.reference}, upload: null};
}

/** Run an XLSX command, uploading the kept browser file again once if the server dropped it. */
export async function callWithXlsxSource<T>(
    client: Pick<TabularisClient, 'uploadFile'>,
    source: PreparedXlsxImportSource,
    command: (request: XlsxImportSourceRequest) => Promise<T>,
): Promise<{result: T; source: PreparedXlsxImportSource}> {
    try {
        return {result: await command(source.request), source};
    } catch (err) {
        if (!source.upload || !toErrorMessage(err).includes(XLSX_UPLOAD_UNAVAILABLE)) throw err;
        const renewed = {request: await uploadXlsx(client, source.upload), upload: source.upload};
        return {result: await command(renewed.request), source: renewed};
    }
}

export function xlsxPreviewToParsedData(preview: XlsxPreviewResult): ParsedClipboardData {
    return {
        format: 'xlsx',
        headers: preview.headers,
        rows: preview.rows,
        inferredColumns: preview.inferredColumns,
        rowCount: preview.rowCount,
        hasHeaderRow: preview.hasHeaderRow,
        warnings: preview.warnings,
    };
}
