import {useId} from 'react';
import {useTranslation} from 'react-i18next';
import {Loader2, RefreshCw} from 'lucide-react';
import {useApprovalPreview} from '@/hooks/useApprovalPreview';
import {useSettings} from '@/hooks/useSettings';
import type {PendingApproval} from '@/types/ai';
import {formatLocalTime} from '@/utils/aiActivity';
import {DmlPreviewNotices} from './DmlPreviewNotices';
import {DmlPreviewTable} from './DmlPreviewTable';

interface ApprovalRowPreviewProps {
    approval: PendingApproval;
    /** The reviewer's text, when approving would run it instead of the request. */
    edit: string | undefined;
}

/**
 * How many rows the write would touch, with a sample. Informational: it never
 * blocks the decision, and a request without a preview says why.
 */
export function ApprovalRowPreview({approval, edit}: ApprovalRowPreviewProps) {
    const {t} = useTranslation();
    const {settings} = useSettings();
    const titleId = useId();
    const {loading, preview, error, query, refresh} = useApprovalPreview(approval);
    const stale = !loading && query.trim() !== (edit ?? approval.query).trim();

    return (
        <section aria-labelledby={titleId}>
            <div className="flex items-center justify-between mb-2">
                <h3 id={titleId} className="text-xs uppercase font-bold text-muted">
                    {t('aiApproval.rowPreview')}
                </h3>
                <button
                    type="button"
                    onClick={() => refresh(edit)}
                    disabled={loading}
                    className="flex items-center gap-1 px-2 py-1 text-xs text-muted hover:text-primary hover:bg-surface-tertiary disabled:opacity-50 rounded transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                >
                    <RefreshCw size={11} />
                    {t('aiApproval.previewRefresh')}
                </button>
            </div>
            <div className="rounded-lg border border-default bg-base p-3 space-y-2">
                {loading && (
                    <div className="flex items-center gap-2 text-xs text-muted" role="status">
                        <Loader2 size={13} className="animate-spin" />
                        {t('aiApproval.previewLoading')}
                    </div>
                )}
                {stale && (
                    <p
                        className="text-sm text-accent-warning bg-accent-warning/10 border border-accent-warning/30 rounded px-3 py-2"
                        role="status"
                    >
                        {t('aiApproval.previewStale')}
                    </p>
                )}
                {!loading && error && (
                    <p className="text-xs text-muted" role="status">
                        {t('aiApproval.previewUnavailable', {reason: error})}
                    </p>
                )}
                {!loading && preview && (
                    <div className={stale ? 'space-y-2 opacity-60' : 'space-y-2'}>
                        <DmlPreviewNotices preview={preview} />
                        <DmlPreviewTable preview={preview} />
                        <p className="text-xs text-muted">
                            {t('aiApproval.previewComputedAt', {
                                time: formatLocalTime(preview.computedAt, settings.displayTimezone),
                            })}
                        </p>
                    </div>
                )}
            </div>
        </section>
    );
}
