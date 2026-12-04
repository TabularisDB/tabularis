import type {TFunction} from 'i18next';
import type {ImportWarning} from '@/types/connectionImport';

/** Text of a preview warning: its translation when it has a code, else its English message. */
export function importWarningText(warning: ImportWarning, t: TFunction): string {
    if (!warning.code) return warning.message;
    return t(`connections.importFromApp.warnings.${warning.code}`, {
        ...warning.params,
        defaultValue: warning.message,
    });
}
