import {useTranslation} from 'react-i18next';
import clsx from 'clsx';
import {useNodeRuntimeProgress} from '@/hooks/useNodeRuntimeProgress';
import {nodeRuntimePercent, type NodeRuntimeProgress} from '@/utils/nodeRuntime';
import {formatBytes} from '@/utils/taskManager';

/** Download of the Node.js a plugin waits for. */
export function NodeRuntimeProgressBar({
    progress,
    className,
}: {
    progress: NodeRuntimeProgress;
    className?: string;
}) {
    const {t} = useTranslation();
    const percent = nodeRuntimePercent(progress);
    const label = t(`settings.plugins.nodeRuntime.${progress.phase}`, {version: progress.version});
    return (
        <div className={clsx('flex w-full flex-col gap-1 text-left', className)}>
            <div className="flex items-baseline justify-between gap-2 text-[11px] text-secondary">
                <span className="min-w-0 truncate">{label}</span>
                {progress.phase === 'downloading' && (
                    <span className="shrink-0 tabular-nums text-muted">
                        {progress.totalBytes
                            ? `${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)}`
                            : formatBytes(progress.downloadedBytes)}
                    </span>
                )}
            </div>
            <div
                role="progressbar"
                aria-label={label}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent ?? undefined}
                className="h-1.5 w-full overflow-hidden rounded-full bg-surface-tertiary"
            >
                <div
                    className={clsx(
                        'h-full bg-accent-primary transition-all',
                        percent === null && 'w-full animate-pulse',
                    )}
                    style={percent === null ? undefined : {width: `${percent}%`}}
                />
            </div>
        </div>
    );
}

/** The bar of one plugin, for screens that install only that one. Empty until it downloads. */
export function PluginNodeRuntimeProgress({
    pluginId,
    className,
}: {
    pluginId: string;
    className?: string;
}) {
    const progress = useNodeRuntimeProgress()[pluginId];
    return progress ? <NodeRuntimeProgressBar progress={progress} className={className} /> : null;
}
