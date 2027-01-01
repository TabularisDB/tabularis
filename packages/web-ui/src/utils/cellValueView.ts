import {isBlobWireFormat} from './blob';
import {formatJsonForEditor, isJsonContent, isStructuredValue, reformatJsonText} from './json';
import {formatXml, isXmlContent} from './xml';

/** How "View value" shows a cell. */
export type CellValueFormat = 'json' | 'xml' | 'text';

export const CELL_VALUE_FORMATS: CellValueFormat[] = ['json', 'xml', 'text'];

export interface CellValueView {
    text: string;
    /** False when the value is not valid in the chosen format; `text` is then the original. */
    isValid: boolean;
}

/** False for NULL, empty text and BLOBs, which have nothing to read. */
export function isViewableCellValue(value: unknown): boolean {
    if (typeof value === 'string') return value !== '' && !isBlobWireFormat(value);
    return value !== null && value !== undefined;
}

/** The format a value opens in, from its content and not from the column type. */
export function detectCellValueFormat(value: unknown): CellValueFormat {
    if (isStructuredValue(value) || isJsonContent(value)) return 'json';
    if (isXmlContent(value)) return 'xml';
    return 'text';
}

/** Formats a cell value for reading. Text that does not parse is returned unchanged. */
export function formatCellValueForView(value: unknown, format: CellValueFormat): CellValueView {
    if (isStructuredValue(value)) {
        return format === 'json'
            ? {text: formatJsonForEditor(value), isValid: true}
            : {text: JSON.stringify(value), isValid: format === 'text'};
    }

    const text = String(value);
    if (format === 'json') {
        try {
            return {text: reformatJsonText(text.trim(), 2), isValid: true};
        } catch {
            return {text, isValid: false};
        }
    }
    if (format === 'xml') {
        return isXmlContent(text)
            ? {text: formatXml(text.trim()), isValid: true}
            : {text, isValid: false};
    }
    return {text, isValid: true};
}
