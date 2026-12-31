import {useTranslation} from 'react-i18next';
import {ChevronRight} from 'lucide-react';
import type {SearchGroup, SettingMatch} from '@/utils/settingsSearch';

interface SettingsSearchResultsProps<T extends string> {
    groups: SearchGroup<T>[];
    onOpen: (tab: T, entry?: SettingMatch) => void;
}

export function SettingsSearchResults<T extends string>({
    groups,
    onOpen,
}: SettingsSearchResultsProps<T>) {
    const {t} = useTranslation();
    if (!groups.length) {
        return (
            <p role="status" className="text-sm text-muted">
                {t('common.noResults')}
            </p>
        );
    }

    return (
        <div className="space-y-6">
            {groups.map(({id, title, entries}) => (
                <section key={id} aria-label={title}>
                    <h2 className="mb-1">
                        <button
                            type="button"
                            onClick={() => onOpen(id)}
                            className="inline-flex items-center gap-2 rounded text-sm font-semibold text-accent hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                        >
                            {title}
                            <ChevronRight size={14} aria-hidden="true" />
                        </button>
                    </h2>
                    <div className="divide-y divide-default border-t border-default">
                        {entries.map((entry) => (
                            <button
                                key={entry.target}
                                type="button"
                                onClick={() => onOpen(id, entry)}
                                className="flex w-full items-center gap-3 rounded-lg px-3 py-3 text-start hover:bg-surface-secondary/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
                            >
                                <span className="min-w-0 flex-1">
                                    <span className="block text-sm text-primary">
                                        {entry.label}
                                    </span>
                                    {entry.description && (
                                        <span className="mt-0.5 block text-xs text-muted">
                                            {entry.description}
                                        </span>
                                    )}
                                </span>
                                <ChevronRight
                                    size={14}
                                    aria-hidden="true"
                                    className="shrink-0 text-muted"
                                />
                            </button>
                        ))}
                    </div>
                </section>
            ))}
        </div>
    );
}
