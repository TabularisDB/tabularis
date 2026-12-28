import {useId, type Ref} from 'react';
import {useTranslation} from 'react-i18next';
import {Pin, PinOff, RefreshCw} from 'lucide-react';
import {DataGrid, type DataGridCommandTarget} from '@/components/ui/DataGrid';
import type {CopyFormat} from '@/utils/clipboard';
import type {PinnedResult} from '@/utils/pinnedResult';

const FOCUS_RING =
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

/**
 * Pins (or replaces) the result. When pinning is unavailable it stays
 * focusable and says why, instead of turning into a silent disabled button.
 */
export function PinResultButton({
    label,
    unavailable,
    onPin,
    replace = false,
    className = '',
}: {
    label: string;
    unavailable: string | null;
    onPin: () => void;
    replace?: boolean;
    className?: string;
}) {
    const reasonId = useId();
    const Icon = replace ? RefreshCw : Pin;
    return (
        <>
            <button
                type="button"
                onClick={unavailable ? undefined : onPin}
                aria-disabled={unavailable ? true : undefined}
                aria-describedby={unavailable ? reasonId : undefined}
                title={unavailable ?? label}
                className={`flex items-center gap-1.5 px-2 h-6 rounded text-xs transition-colors ${FOCUS_RING} ${
                    unavailable
                        ? 'text-muted cursor-not-allowed opacity-60'
                        : 'text-secondary hover:text-primary hover:bg-surface-secondary'
                } ${className}`}
            >
                <Icon size={13} aria-hidden="true" />
                <span className="whitespace-nowrap">{label}</span>
            </button>
            {unavailable && (
                <span id={reasonId} className="sr-only">
                    {unavailable}
                </span>
            )}
        </>
    );
}

/** Switches a query tab between its live result and the pinned copy. */
export function PinnedResultSwitch({
    showing,
    capturedAt,
    onShow,
}: {
    showing: boolean;
    capturedAt: number;
    onShow: (pinned: boolean) => void;
}) {
    const {t} = useTranslation();
    const time = new Date(capturedAt).toLocaleTimeString();
    const option = (active: boolean) =>
        `flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-medium transition-colors ${FOCUS_RING} ${
            active
                ? 'bg-surface-secondary text-primary'
                : 'text-secondary hover:text-primary hover:bg-surface-secondary/60'
        }`;
    return (
        <div
            role="group"
            aria-label={t('editor.pinnedResult.switchLabel')}
            className="flex items-center gap-1 px-2 py-1 border-b border-default bg-elevated"
        >
            <button
                type="button"
                aria-pressed={!showing}
                onClick={() => onShow(false)}
                className={option(!showing)}
            >
                {t('editor.pinnedResult.live')}
            </button>
            <button
                type="button"
                aria-pressed={showing}
                onClick={() => onShow(true)}
                className={option(showing)}
            >
                <Pin size={12} aria-hidden="true" className="text-accent-info" />
                {t('editor.pinnedResult.pinnedAt', {time})}
            </button>
        </div>
    );
}

/** The pinned copy: read-only, no paging, no editing, no re-query. */
export function PinnedResultView({
    pinned,
    replaceUnavailable,
    onReplace,
    onUnpin,
    copyFormat,
    csvDelimiter,
    csvIncludeHeaders,
    commandTargetRef,
}: {
    pinned: PinnedResult;
    /** The palette's result commands act on the pinned grid while it is shown. */
    commandTargetRef?: Ref<DataGridCommandTarget>;
    /** Why the live result cannot replace the pin, or null when it can. */
    replaceUnavailable: string | null;
    onReplace: () => void;
    onUnpin: () => void;
    copyFormat?: CopyFormat;
    csvDelimiter?: string;
    csvIncludeHeaders?: boolean;
}) {
    const {t} = useTranslation();
    const capturedAt = new Date(pinned.capturedAt);
    return (
        <section
            aria-label={t('editor.pinnedResult.title')}
            className="flex-1 min-h-0 flex flex-col"
        >
            <div className="@container flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-1.5 text-xs border-b border-accent-info/40 bg-accent-info/10">
                <span className="flex items-center gap-1.5 font-semibold text-primary">
                    <Pin size={13} aria-hidden="true" className="text-accent-info" />
                    {t('editor.pinnedResult.title')}
                </span>
                <span className="text-secondary">
                    {t('editor.pinnedResult.capturedAt', {
                        time: capturedAt.toLocaleString(),
                    })}
                </span>
                <span className="text-secondary">
                    {t('editor.pinnedResult.rows', {count: pinned.rows.length})}
                    {pinned.page !== null && pinned.page > 1 && (
                        <> · {t('editor.pinnedResult.page', {page: pinned.page})}</>
                    )}
                </span>
                {pinned.truncated && (
                    <span className="px-2 py-0.5 rounded bg-accent-warning/15 text-primary font-semibold">
                        {t('editor.pinnedResult.truncated')}
                    </span>
                )}
                {pinned.maskedColumns.length > 0 && (
                    <span className="text-secondary">
                        {t('editor.pinnedResult.maskedNotCopied')}
                    </span>
                )}
                <div className="ml-auto flex items-center gap-1">
                    <PinResultButton
                        replace
                        label={t('editor.pinnedResult.replace')}
                        unavailable={replaceUnavailable}
                        onPin={onReplace}
                    />
                    <button
                        type="button"
                        onClick={onUnpin}
                        className={`flex items-center gap-1.5 px-2 h-6 rounded text-xs text-secondary hover:text-primary hover:bg-surface-secondary transition-colors ${FOCUS_RING}`}
                    >
                        <PinOff size={13} aria-hidden="true" />
                        {t('editor.pinnedResult.unpin')}
                    </button>
                </div>
            </div>
            <div className="flex-1 min-h-0 overflow-hidden">
                <DataGrid
                    ref={commandTargetRef}
                    columns={pinned.columns}
                    data={pinned.rows}
                    tableName={pinned.tableName}
                    pkColumns={null}
                    connectionId={pinned.connectionId}
                    readonly
                    hasMore={false}
                    copyFormat={copyFormat}
                    csvDelimiter={csvDelimiter}
                    csvIncludeHeaders={csvIncludeHeaders}
                />
            </div>
        </section>
    );
}
