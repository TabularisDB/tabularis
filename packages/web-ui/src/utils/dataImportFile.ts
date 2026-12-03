import type {TabularisClient} from '@/api/client';
import type {XlsxPreviewResult} from '@/api/contract';
import type {ChosenInputFile, PlatformCapabilities} from '@/platform/capabilities';
import type {ParsedClipboardData} from './clipboardParser';

export const DATA_IMPORT_FILE_LIMIT = 20 * 1024 * 1024;
export const DATA_IMPORT_UPLOAD_PURPOSE = 'data-import';
const TEXT_DATA_IMPORT_EXTENSIONS = ['csv', 'tsv', 'json', 'md'];
export const DATA_IMPORT_EXTENSIONS = [...TEXT_DATA_IMPORT_EXTENSIONS, 'xlsx'];

export type PreparedXlsxImportSource = {filePath: string} | {uploadToken: string};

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

/** A desktop path, or a browser file uploaded once for XLSX preview and import. */
export async function prepareXlsxImportSource(
    client: Pick<TabularisClient, 'uploadFile'>,
    platform: Partial<Pick<PlatformCapabilities, 'negotiation' | 'readInputBlob'>>,
    file: ChosenInputFile,
): Promise<PreparedXlsxImportSource> {
    if (!isXlsxImportFile(file.name)) {
        throw new DataImportFileError('unsupported');
    }
    if (platform.negotiation?.environment === 'browser' && platform.readInputBlob) {
        const blob = await platform.readInputBlob(file.reference);
        if (blob.size > DATA_IMPORT_FILE_LIMIT) {
            throw new DataImportFileError('tooLarge');
        }
        const metadata = await client.uploadFile({
            contents: blob,
            fileName: file.name,
            purpose: DATA_IMPORT_UPLOAD_PURPOSE,
        });
        return {uploadToken: metadata.token};
    }
    return {filePath: file.reference};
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
