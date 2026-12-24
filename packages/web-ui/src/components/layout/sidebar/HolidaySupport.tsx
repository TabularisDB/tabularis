import {useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode} from 'react';
import {ArrowUpRight, Heart, X} from 'lucide-react';
import clsx from 'clsx';
import {useTranslation} from 'react-i18next';
import {WEBSITE_URL} from '@/config/links';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {useUiState, useUiStateLoadStatus} from '@/hooks/useUiState';
import {isSupportPromptDismissed, subscribeToSupportPrompt} from '@/utils/supportPrompt';
import {UI_STATE_KEYS} from '@/utils/uiStateStore';
import santaHat from './santa-hat.svg';
import './holiday.css';

const holidayUrl = `${WEBSITE_URL}/xmas-2026`;

export function HolidaySupport() {
    const status = useUiStateLoadStatus();
    const dismissed = useSyncExternalStore(subscribeToSupportPrompt, isSupportPromptDismissed);
    const hat = (
        <img
            src={santaHat}
            alt=""
            draggable={false}
            className="absolute -top-3.5 -left-1 w-14 max-w-none drop-shadow-sm"
        />
    );

    // Keep the festive logo decorative for people who opted out of support requests.
    if (status !== 'loaded' || dismissed) return hat;
    return <HolidayLink>{hat}</HolidayLink>;
}

function HolidayLink({children}: {children: ReactNode}) {
    const {t} = useTranslation();
    const platform = usePlatformCapabilities();
    const [seen, markSeen] = useUiState(UI_STATE_KEYS.holidayHintSeen, false);
    const [tooltipDismissed, setTooltipDismissed] = useState(false);
    const link = useRef<HTMLAnchorElement>(null);
    const label = t('sidebar.holidayMessage');

    // Keep the invitation across restarts until it is opened or explicitly closed.
    const dismiss = () => {
        if (!seen) markSeen(true);
        setTooltipDismissed(true);
    };
    const close = () => {
        link.current?.focus();
        dismiss();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
            event.preventDefault();
            close();
        }
    };

    return (
        <div className="pointer-events-none absolute -top-3 left-0 z-30 flex w-max max-w-[calc(100vw-1rem)] items-start">
            <a
                ref={link}
                href={holidayUrl}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={label}
                onMouseEnter={() => setTooltipDismissed(false)}
                onFocus={() => setTooltipDismissed(false)}
                onKeyDown={handleKeyDown}
                onClick={(event) => {
                    event.preventDefault();
                    dismiss();
                    void platform.openExternalUrl(holidayUrl);
                }}
                className="group flex min-w-0 cursor-pointer items-start focus-visible:outline-none"
            >
                <span className="pointer-events-auto relative mt-3 size-12 shrink-0 rounded-2xl group-hover:ring-1 group-hover:ring-accent-warning/60 group-focus-visible:outline group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-focus">
                    {!seen && (
                        <span
                            aria-hidden="true"
                            className="holiday-glow pointer-events-none absolute inset-0 rounded-2xl"
                        />
                    )}
                    {children}
                </span>
                <span
                    aria-hidden="true"
                    className={clsx(
                        'pointer-events-auto min-w-0 pl-3',
                        seen && 'invisible transition-[visibility] duration-0',
                        seen &&
                            !tooltipDismissed &&
                            'group-hover:visible group-hover:delay-300 group-focus-visible:visible group-focus-visible:delay-0',
                    )}
                >
                    <span
                        className={clsx(
                            'flex items-center gap-2 rounded-lg border border-strong bg-surface-secondary py-0.5 pl-2.5 text-xs font-medium text-primary shadow-sm',
                            seen
                                ? 'pr-2.5'
                                : 'pr-8 pointer-coarse:min-h-touch pointer-coarse:pr-14',
                        )}
                    >
                        <Heart size={13} className="shrink-0 text-accent-warning" />
                        {label}
                        <ArrowUpRight size={14} className="shrink-0 text-secondary" />
                    </span>
                </span>
            </a>
            {!seen && (
                <button
                    type="button"
                    aria-label={t('common.close')}
                    onClick={close}
                    onKeyDown={handleKeyDown}
                    className="pointer-events-auto absolute -top-0.5 right-0.5 flex size-7 cursor-pointer items-center justify-center rounded-lg text-secondary hover:bg-surface-hover hover:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus pointer-coarse:top-0 pointer-coarse:size-touch"
                >
                    <X size={14} aria-hidden="true" />
                </button>
            )}
        </div>
    );
}
