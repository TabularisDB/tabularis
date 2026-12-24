import {useId} from 'react';
import {useTranslation} from 'react-i18next';
import {Select} from '@/components/ui/Select';
import {useDatabase} from '@/hooks/useDatabase';
import type {AiAssistantManifest} from '@/types/ai';

interface Props {
    provider: AiAssistantManifest;
    value: string;
    /** Whether the chosen connection holds the provider's credentials. */
    ready: boolean;
    onChange: (connectionId: string) => void;
}

/** Picks the saved connection whose credentials a driver plugin's assistant uses. */
export function AiConnectionField({provider, value, ready, onChange}: Props) {
    const {t} = useTranslation();
    const id = useId();
    const {connections} = useDatabase();
    const options = connections.filter((connection) => connection.params.driver === provider.id);
    const label = t('settings.ai.connection', {provider: provider.name});
    const selected = options.some((connection) => connection.id === value) ? value : '';
    return (
        <div className="space-y-2 py-3">
            <label htmlFor={id} className="block text-sm font-medium text-primary">
                {label}
            </label>
            <Select
                id={id}
                ariaLabel={label}
                value={selected}
                options={options.map((connection) => connection.id)}
                labels={Object.fromEntries(
                    options.map((connection) => [connection.id, connection.name]),
                )}
                placeholder={t('settings.ai.connectionPlaceholder')}
                disabled={options.length === 0}
                onChange={onChange}
            />
            {selected && !ready ? (
                <p role="status" className="text-xs text-accent-warning">
                    {t('settings.ai.connectionNotReady', {provider: provider.name})}
                </p>
            ) : (
                <p className="text-xs text-muted">
                    {t(
                        options.length === 0
                            ? 'settings.ai.noConnections'
                            : 'settings.ai.connectionHelp',
                        {provider: provider.name},
                    )}
                </p>
            )}
        </div>
    );
}
