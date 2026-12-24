import {useId} from 'react';
import {useTranslation} from 'react-i18next';
import {AlertTriangle, X, Copy, Check, RotateCcw, Settings} from 'lucide-react';
import {Modal} from '@/components/ui/Modal';
import {NodeRuntimeHint} from '@/components/plugins/NodeRuntimeHint';
import {useCopyFeedback} from '@/hooks/useCopyFeedback';
import {isNodeRuntimeError, withoutNodeRuntimeCode} from '@/utils/nodeRuntime';

interface PluginStartErrorModalProps {
    isOpen: boolean;
    onClose: () => void;
    pluginId: string;
    error: string;
    onConfigureInterpreter?: () => void;
    /** Starts the plugin again. Offered when it did not get its Node.js. */
    onRetry?: () => void;
}

export const PluginStartErrorModal = ({
    isOpen,
    onClose,
    pluginId,
    error,
    onConfigureInterpreter,
    onRetry,
}: PluginStartErrorModalProps) => {
    const {t} = useTranslation();
    const titleId = useId();
    const {copied, copy} = useCopyFeedback();

    const nodeMissing = isNodeRuntimeError(error);
    const canRetry = nodeMissing && onRetry !== undefined;
    const details = withoutNodeRuntimeCode(error);

    const handleCopy = () => copy(details);

    const handleConfigure = () => {
        onClose();
        onConfigureInterpreter?.();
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
                                {t('settings.plugins.startError.title')}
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
                                : 'settings.plugins.startError.subtitle',
                        )}
                    </p>

                    {nodeMissing && <NodeRuntimeHint />}
                    {onConfigureInterpreter && !nodeMissing && (
                        <div className="bg-accent-primary/10 border border-accent-primary/25 rounded-lg p-3 flex items-start gap-3">
                            <Settings size={15} className="text-accent mt-0.5 shrink-0" />
                            <p className="text-xs text-accent">
                                {t('settings.plugins.startError.interpreterHint')}
                            </p>
                        </div>
                    )}

                    <div>
                        <div className="flex items-center justify-between mb-2">
                            <span className="text-xs uppercase font-bold text-muted">
                                {t('settings.plugins.startError.details')}
                            </span>
                            <button
                                onClick={handleCopy}
                                className="flex items-center gap-1.5 text-xs text-secondary hover:text-primary transition-colors"
                            >
                                {copied ? (
                                    <>
                                        <Check size={13} className="text-accent-success" />
                                        <span className="text-accent-success">
                                            {t('settings.plugins.startError.copied')}
                                        </span>
                                    </>
                                ) : (
                                    <>
                                        <Copy size={13} />
                                        {t('settings.plugins.startError.copy')}
                                    </>
                                )}
                            </button>
                        </div>
                        <pre className="w-full px-3 py-3 bg-base border border-strong rounded-lg text-xs text-accent-error font-mono whitespace-pre-wrap break-all overflow-y-auto max-h-[200px]">
                            {details}
                        </pre>
                    </div>
                </div>

                {/* Footer */}
                <div className="p-4 border-t border-default bg-base/50 flex justify-end gap-3">
                    <button
                        onClick={onClose}
                        className="px-4 py-2 text-secondary hover:text-primary transition-colors text-sm"
                    >
                        {t('common.close')}
                    </button>
                    {onConfigureInterpreter && (
                        <button
                            onClick={handleConfigure}
                            className={
                                canRetry
                                    ? 'flex items-center gap-2 px-4 py-2 text-secondary hover:text-primary transition-colors text-sm'
                                    : 'flex items-center gap-2 px-4 py-2 bg-accent-primary hover:bg-accent-primary/90 text-inverse rounded-lg text-sm font-medium transition-colors'
                            }
                        >
                            <Settings size={14} />
                            {t(
                                nodeMissing
                                    ? 'settings.plugins.nodeRuntime.choose'
                                    : 'settings.plugins.startError.configure',
                            )}
                        </button>
                    )}
                    {canRetry && (
                        <button
                            onClick={onRetry}
                            className="flex items-center gap-2 px-4 py-2 bg-accent-primary hover:bg-accent-primary/90 text-inverse rounded-lg text-sm font-medium transition-colors"
                        >
                            <RotateCcw size={14} />
                            {t('settings.plugins.nodeRuntime.retry')}
                        </button>
                    )}
                </div>
            </div>
        </Modal>
    );
};
