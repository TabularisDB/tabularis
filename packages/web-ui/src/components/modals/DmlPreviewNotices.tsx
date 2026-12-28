import {useTranslation} from 'react-i18next';
import type {DmlPreview} from '@/api/contract';
import {formatRowCount} from '@/utils/dmlPreview';

interface DmlPreviewNoticesProps {
    preview: DmlPreview;
}

/** The exact count of a preview, and what can make the statement differ from it. */
export function DmlPreviewNotices({preview}: DmlPreviewNoticesProps) {
    const {t, i18n} = useTranslation();
    const matched = formatRowCount(preview.matchedRows, i18n.language);
    return (
        <>
            <div className="text-sm" role="status">
                <p className="font-medium text-primary">
                    {t('editor.dmlPreview.matched', {rows: matched})}
                </p>
                {preview.truncated && (
                    <p className="text-secondary">
                        {t('editor.dmlPreview.showing', {
                            shown: formatRowCount(preview.limit, i18n.language),
                            matched,
                        })}
                    </p>
                )}
            </div>
            {!preview.hasFilter && (
                <p
                    className="text-sm text-accent-warning bg-accent-warning/10 border border-accent-warning/30 rounded px-3 py-2"
                    role="status"
                >
                    {t('editor.dmlPreview.noFilter', {target: preview.target})}
                </p>
            )}
            {preview.rowSecurity && (
                <p
                    className="text-sm text-accent-warning bg-accent-warning/10 border border-accent-warning/30 rounded px-3 py-2"
                    role="status"
                >
                    {t('editor.dmlPreview.rowSecurity', {target: preview.target})}
                </p>
            )}
            {(preview.triggers > 0 || preview.rules > 0) && (
                <p className="text-sm text-secondary" role="status">
                    {t('editor.dmlPreview.triggers', {
                        triggers: preview.triggers,
                        rules: preview.rules,
                        target: preview.target,
                    })}
                </p>
            )}
            <p className="text-sm text-muted">{t('editor.dmlPreview.canDiffer')}</p>
        </>
    );
}
