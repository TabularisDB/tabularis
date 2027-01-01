import {useId, useState, type ReactNode} from 'react';
import {useTranslation} from 'react-i18next';
import {Check, LayoutGrid, Star} from 'lucide-react';
import clsx from 'clsx';
import {AiProviderIcon} from '@/components/icons/AiProviderIcon';
import {OpenAIIcon} from '@/components/icons/ClientIcons';
import type {useAiChatModels} from '@/hooks/useAiChatModels';
import {Select} from './Select';

type Models = ReturnType<typeof useAiChatModels>;
const favoritesKey = 'tabularis.ai.favoriteModels';
const ring =
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

function readFavorites(): Set<string> {
    try {
        const saved: unknown = JSON.parse(localStorage.getItem(favoritesKey) ?? '[]');
        if (Array.isArray(saved)) return new Set(saved.filter((id) => typeof id === 'string'));
    } catch {
        // Storage can be unavailable in private browsing.
    }
    return new Set();
}

interface Props {
    models: Models;
    portalTarget: HTMLElement | null;
    disabled: boolean;
    onChange: () => void;
}

export function AiChatModelPicker({models, portalTarget, disabled, onChange}: Props) {
    const {t} = useTranslation();
    const [favorites, setFavorites] = useState(readFavorites);
    const [scope, setScope] = useState<string | null>();
    // Long catalogs open on the current provider. The grid button searches all providers.
    const {selected, value, choices, levels} = models;
    const initialProvider = models.options.length > 9 ? selected?.provider : undefined;
    const filter = scope === undefined ? (initialProvider ?? null) : scope;
    const providers = new Map(Array.from(choices.values(), (item) => [item.provider, item.name]));
    const options = models.options.filter(
        (id) =>
            filter === null ||
            (filter === '' ? favorites.has(id) : choices.get(id)?.provider === filter),
    );
    const showEffort = !!levels?.length;
    const icon = (provider: string | undefined, size: number) =>
        provider === 'chatgpt' ? (
            <span className="shrink-0" aria-hidden="true">
                <OpenAIIcon size={size} />
            </span>
        ) : (
            <AiProviderIcon src={provider && models.icons.get(provider)} size={size} />
        );
    const toggleFavorite = (id: string) => {
        const next = new Set(favorites);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        setFavorites(next);
        try {
            localStorage.setItem(favoritesKey, JSON.stringify([...next]));
        } catch {
            // Keep the in-memory favorites for this panel.
        }
    };
    return (
        <Select
            portalTarget={portalTarget}
            variant="inline"
            className="shrink-0"
            triggerIcon={icon(selected?.provider, 20)}
            triggerClassName="h-9 gap-1 rounded-full px-1.5 hover:bg-surface-tertiary pointer-coarse:min-h-touch pointer-coarse:min-w-touch"
            ariaLabel={selected ? `${t('ai.chatModel')} · ${models.source}` : t('ai.chatModel')}
            value={value}
            options={options}
            labels={models.labels}
            searchable
            searchPlaceholder={t('settings.ai.searchPlaceholder')}
            noResultsLabel={t('settings.ai.noResults')}
            disabled={disabled || !models.options.length}
            onChange={(id) => {
                models.setOverride(id);
                onChange();
            }}
            optionIcon={(id) => icon(choices.get(id)?.provider, 16)}
            panel={{
                width: showEffort ? 600 : 410,
                keepOpen: (id) => !!choices.get(id)?.levels?.length,
                onClose: () => setScope(undefined),
                renderOption: (id, index) => {
                    const choice = choices.get(id);
                    return (
                        <span title={choice?.label} className="flex items-center gap-1.5 text-sm">
                            <span className="min-w-0 truncate">
                                {filter ? choice?.displayName : choice?.label}
                            </span>
                            {favorites.has(id) && (
                                <Star
                                    aria-label={t('ai.modelPicker.favoriteModel')}
                                    size={12}
                                    fill="currentColor"
                                    className="shrink-0 text-accent"
                                />
                            )}
                            {index < 9 && (
                                <kbd
                                    aria-hidden="true"
                                    className="ml-auto hidden shrink-0 rounded bg-base px-1.5 py-0.5 font-sans text-xs text-muted sm:block"
                                >
                                    Ctrl+{index + 1}
                                </kbd>
                            )}
                        </span>
                    );
                },
                render: ({content, resetSearch}) => {
                    const railButton = (id: string | null, label: string, art: ReactNode) => (
                        <button
                            type="button"
                            key={id === null ? 'all-models' : `provider:${id}`}
                            aria-pressed={filter === id}
                            title={label}
                            aria-label={label}
                            className={clsx(
                                ring,
                                'relative grid size-9 shrink-0 place-items-center rounded-lg text-secondary hover:bg-surface-tertiary hover:text-primary aria-pressed:bg-surface-secondary aria-pressed:text-primary aria-pressed:before:absolute aria-pressed:before:-left-1 aria-pressed:before:h-5 aria-pressed:before:w-0.5 aria-pressed:before:rounded-full aria-pressed:before:bg-accent-primary',
                            )}
                            onClick={() => {
                                setScope(id);
                                resetSearch();
                            }}
                        >
                            {art}
                        </button>
                    );

                    return (
                        <div className="flex min-h-0 flex-1">
                            <div className="flex shrink-0 flex-col items-center gap-1 overflow-y-auto border-r border-default p-1.5">
                                {railButton(
                                    null,
                                    t('ai.modelPicker.allModels'),
                                    <LayoutGrid size={18} />,
                                )}
                                {railButton(
                                    '',
                                    t('ai.modelPicker.favoriteModels'),
                                    <Star size={18} />,
                                )}
                                <div className="my-0.5 w-7 shrink-0 border-t border-default" />
                                {Array.from(providers, ([id, name]) =>
                                    railButton(id, name, icon(id, 21)),
                                )}
                            </div>
                            <div className="flex min-w-0 flex-1 flex-col sm:flex-row">
                                <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                                    {content}
                                    {selected && value && (
                                        <button
                                            type="button"
                                            aria-pressed={favorites.has(value)}
                                            aria-label={`${t('ai.modelPicker.favoriteModel')} ${selected.label}`}
                                            title={selected.label}
                                            onClick={() => toggleFavorite(value)}
                                            className={clsx(
                                                ring,
                                                'flex w-full shrink-0 items-center gap-2 border-t border-default px-3 py-2 text-xs text-secondary hover:bg-surface-secondary focus-visible:-outline-offset-2',
                                            )}
                                        >
                                            <Star
                                                size={15}
                                                className="shrink-0 text-accent"
                                                fill={
                                                    favorites.has(value) ? 'currentColor' : 'none'
                                                }
                                            />

                                            <span className="truncate">{selected.label}</span>
                                        </button>
                                    )}
                                </div>
                                {showEffort && (
                                    <ReasoningOptions models={models} onChange={onChange} />
                                )}
                            </div>
                        </div>
                    );
                },
            }}
        />
    );
}

function ReasoningOptions({models, onChange}: Pick<Props, 'models' | 'onChange'>) {
    const {t} = useTranslation();
    const group = useId();
    const {selected, levels, effort} = models;
    return (
        <div
            role="radiogroup"
            aria-label={t('ai.modelPicker.reasoning')}
            className="max-h-[42%] shrink-0 overflow-y-auto border-t border-default px-2 py-1.5 sm:max-h-none sm:w-52 sm:border-l sm:border-t-0"
        >
            <div className="mb-1 flex items-center justify-between gap-2 border-b border-default px-1.5 py-2 text-sm text-secondary">
                {t('ai.modelPicker.reasoning')}
                <span className="truncate text-xs text-muted" title={selected?.displayName}>
                    {selected?.displayName}
                </span>
            </div>
            <div className="flex flex-wrap gap-1 sm:flex-col">
                {levels.map((level) => (
                    <label
                        key={level.id}
                        className={clsx(
                            'relative flex cursor-pointer items-center gap-1.5 rounded px-2 py-2 text-sm hover:bg-surface-secondary has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-focus',
                            effort === level.id
                                ? 'bg-surface-tertiary text-primary'
                                : 'text-secondary',
                        )}
                    >
                        <input
                            type="radio"
                            name={group}
                            className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                            checked={effort === level.id}
                            onChange={() => {
                                models.setEffort(level.id);
                                onChange();
                            }}
                        />
                        <span className="min-w-0 break-words">{level.label}</span>
                        {level.isDefault && (
                            <span className="ml-auto truncate text-xs text-muted">
                                {t('ai.modelPicker.defaultEffort')}
                            </span>
                        )}
                        {effort === level.id && (
                            <Check
                                size={14}
                                className="ml-auto shrink-0 text-accent"
                                aria-hidden="true"
                            />
                        )}
                    </label>
                ))}
            </div>
        </div>
    );
}
