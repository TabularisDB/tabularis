import {useEffect, useId, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {ShieldCheck, X} from 'lucide-react';
import type {IamMfaRequest} from '@/types/iamMfa';

interface IamMfaModalProps {
    isOpen: boolean;
    onClose: () => void;
    request: IamMfaRequest;
    onSubmit: (code: string) => void;
}

/**
 * Lightweight modal shown when an AWS RDS IAM connection requests an MFA/TOTP
 * code before running `aws rds generate-db-auth-token`.
 */
export const IamMfaModal = ({isOpen, onClose, request, onSubmit}: IamMfaModalProps) => {
    const {t} = useTranslation();
    const [code, setCode] = useState('');
    const titleId = useId();
    const inputId = useId();

    useEffect(() => {
        if (!isOpen) return;
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') onClose();
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [isOpen, onClose]);

    if (!isOpen) return null;

    const trimmedCode = code.trim();

    const handleSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        if (!trimmedCode) return;
        onSubmit(trimmedCode);
    };

    const subtitle = request.awsProfile
        ? `${request.connectionName} · ${request.awsProfile}`
        : request.connectionName;

    return (
        <div
            role="presentation"
            onClick={(event) => {
                if (event.target === event.currentTarget) {
                    onClose();
                }
            }}
            className="fixed inset-0 bg-black/50 flex items-center justify-center z-[200] backdrop-blur-sm"
        >
            <div
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                className="bg-elevated border border-strong rounded-xl shadow-2xl w-[460px] max-w-[92vw] max-h-[90vh] overflow-hidden flex flex-col"
            >
                {/* Header */}
                <div className="flex items-center justify-between p-4 border-b border-default bg-base">
                    <div className="flex items-center gap-3 min-w-0">
                        <div className="p-2 bg-accent-primary/15 rounded-lg shrink-0">
                            <ShieldCheck size={20} className="text-accent" />
                        </div>
                        <div className="min-w-0">
                            <h2
                                id={titleId}
                                className="text-lg font-semibold text-primary truncate"
                            >
                                {t('iamMfa.title')}
                            </h2>
                            <p className="text-xs text-secondary truncate">{subtitle}</p>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label={t('common.cancel')}
                        className="text-secondary hover:text-primary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus rounded"
                    >
                        <X size={20} />
                    </button>
                </div>

                {/* Content */}
                <form onSubmit={handleSubmit} className="p-6 space-y-4">
                    <p className="text-sm text-secondary leading-relaxed">
                        {t('iamMfa.description')}
                    </p>

                    <div className="space-y-1.5">
                        <label
                            htmlFor={inputId}
                            className="text-xs uppercase font-bold text-muted block"
                        >
                            {t('iamMfa.codeLabel')}
                        </label>
                        <input
                            id={inputId}
                            autoCorrect="off"
                            autoCapitalize="off"
                            autoComplete="one-time-code"
                            inputMode="numeric"
                            spellCheck={false}
                            type="text"
                            value={code}
                            onChange={(e) => setCode(e.target.value)}
                            className="w-full px-3 py-2.5 bg-base border border-strong rounded-lg text-primary font-mono text-center text-lg tracking-widest focus:border-focus focus:outline-none"
                            placeholder={t('iamMfa.codePlaceholder')}
                            autoFocus
                        />
                    </div>

                    <p className="text-xs text-muted">{t('iamMfa.ephemeralHint')}</p>

                    {/* Footer */}
                    <div className="pt-2 flex justify-end gap-3">
                        <button
                            type="button"
                            onClick={onClose}
                            className="px-4 py-2 text-secondary hover:text-primary transition-colors text-sm rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                        >
                            {t('common.cancel')}
                        </button>
                        <button
                            type="submit"
                            disabled={!trimmedCode}
                            className="px-4 py-2 bg-accent-primary hover:bg-accent-primary/90 disabled:opacity-50 text-inverse rounded-lg text-sm font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                        >
                            {t('iamMfa.submit')}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
};
