import {useId, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {Modal} from '@/components/ui/Modal';
import {
    X,
    AlertTriangle,
    Copy,
    Check,
    FileSearch,
    FolderOpen,
    RefreshCw,
    RotateCcw,
    Loader2,
} from 'lucide-react';
import {NodeRuntimeHint} from '@/components/plugins/NodeRuntimeHint';
import {useCopyFeedback} from '@/hooks/useCopyFeedback';
import {isNodeRuntimeError, withoutNodeRuntimeCode} from '@/utils/nodeRuntime';

interface PluginInstallErrorModalProps {
    isOpen: boolean;
    onClose: () => void;
    pluginId: string;
    error: string;
    operation: 'install' | 'uninstall';
    /** Opens the plugins directory in the OS file manager for manual cleanup. */
    onOpenPluginsFolder?: () => void;
    /** Re-scans installed plugins + registry after manual changes, then closes. */
    onReload?: () => Promise<void> | void;
    /** Starts the same install again. */
    onRetry?: () => void;
    /** Lets the user pick the Node.js executable the plugin could not get. */
    onChooseNode?: () => void;
}

export const PluginInstallErrorModal = ({
    isOpen,
    onClose,
    pluginId,
    error,
    operation,
    onOpenPluginsFolder,
    onReload,
    onRetry,
    onChooseNode,
}: PluginInstallErrorModalProps) => {
    const {t} = useTranslation();
    const titleId = useId();
    const {copied, copy} = useCopyFeedback();
    const [reloading, setReloading] = useState(false);

    const nodeMissing = operation === 'install' && isNodeRuntimeError(error);
    const details = withoutNodeRuntimeCode(error);

    const handleCopy = () => copy(details);

    const handleReload = async () => {
        if (!onReload) return;
        setReloading(true);
        try {
            await onReload();
            onClose();
        } finally {
            setReloading(false);
        }
    };

    return (
        <Modal isOpen={isOpen} onClose={onClose}>
            <div
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                className="bg-elevated border border-strong rounded-xl shadow-2xl w-[600px] max-h-[90vh] overflow-hidden flex flex-col"
            >
                {/* Header */}
                <div className="flex items-center justify-between p-4 border-b border-default bg-base">
                    <div className="flex items-center gap-3">
                        <div className="p-2 bg-accent-error/15 rounded-lg">
                            <AlertTriangle size={20} className="text-accent-error" />
                        </div>
                        <div>
                            <h2 id={titleId} className="text-lg font-semibold text-primary">
                                {t(`settings.plugins.${operation}Error.title`)}
                            </h2>
                            <p className="text-xs text-secondary font-mono">{pluginId}</p>
                        </div>
                    </div>
                    <button
                        onClick={onClose}
                        aria-label={t('common.close')}
                        className="text-secondary hover:text-primary transition-colors"
                    >
                        <X size={20} />
                    </button>
                </div>

                {/* Content */}
                <div className="p-6 space-y-4 overflow-y-auto">
                    <p className="text-sm text-secondary">
                        {t(
                            nodeMissing
                                ? 'settings.plugins.nodeRuntime.errorSubtitle'
                                : `settings.plugins.${operation}Error.subtitle`,
                        )}
                    </p>

                    {nodeMissing && <NodeRuntimeHint />}

                    <div>
                        <div className="flex items-center justify-between mb-2">
                            <span className="text-xs uppercase font-bold text-muted">
                                {t('settings.plugins.installError.details')}
                            </span>
                            <button
                                onClick={handleCopy}
                                className="flex items-center gap-1.5 text-xs text-secondary hover:text-primary transition-colors"
                            >
                                {copied ? (
                                    <>
                                        <Check size={13} className="text-accent-success" />
                                        <span className="text-accent-success">
                                            {t('settings.plugins.installError.copied')}
                                        </span>
                                    </>
                                ) : (
                                    <>
                                        <Copy size={13} />
                                        {t('settings.plugins.installError.copy')}
                                    </>
                                )}
                            </button>
                        </div>
                        <pre className="w-full px-3 py-3 bg-base border border-strong rounded-lg text-xs text-accent-error font-mono whitespace-pre-wrap break-all overflow-y-auto max-h-[240px]">
                            {details}
                        </pre>
                    </div>
                </div>

                {/* Footer */}
                <div className="p-4 border-t border-default bg-base/50 flex items-center justify-between gap-3">
                    <div>
                        {onOpenPluginsFolder && (
                            <button
                                onClick={onOpenPluginsFolder}
                                className="flex items-center gap-1.5 px-4 py-2 text-secondary hover:text-primary transition-colors text-sm"
                            >
                                <FolderOpen size={14} />
                                {t('settings.plugins.openFolder')}
                            </button>
                        )}
                    </div>
                    <div className="flex items-center gap-3">
                        {onReload && (
                            <button
                                onClick={handleReload}
                                disabled={reloading}
                                className="flex items-center gap-1.5 px-4 py-2 text-secondary hover:text-primary disabled:opacity-50 transition-colors text-sm"
                            >
                                {reloading ? (
                                    <Loader2 size={14} className="animate-spin" />
                                ) : (
                                    <RefreshCw size={14} />
                                )}
                                {t('settings.plugins.installError.reload')}
                            </button>
                        )}
                        {nodeMissing && onChooseNode && (
                            <button
                                onClick={onChooseNode}
                                className="flex items-center gap-1.5 px-4 py-2 text-secondary hover:text-primary transition-colors text-sm"
                            >
                                <FileSearch size={14} />
                                {t('settings.plugins.nodeRuntime.choose')}
                            </button>
                        )}
                        <button
                            onClick={onClose}
                            className={
                                onRetry
                                    ? 'px-4 py-2 text-secondary hover:text-primary transition-colors text-sm'
                                    : 'px-4 py-2 bg-accent-primary hover:bg-accent-primary/90 text-inverse rounded-lg text-sm font-medium transition-colors'
                            }
                        >
                            {t('common.close')}
                        </button>
                        {onRetry && (
                            <button
                                onClick={onRetry}
                                className="flex items-center gap-1.5 px-4 py-2 bg-accent-primary hover:bg-accent-primary/90 text-inverse rounded-lg text-sm font-medium transition-colors"
                            >
                                <RotateCcw size={14} />
                                {t('settings.plugins.nodeRuntime.retry')}
                            </button>
                        )}
                    </div>
                </div>
            </div>
        </Modal>
    );
};
