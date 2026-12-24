import type {ReactNode} from 'react';
import {useTranslation} from 'react-i18next';
import {PluginNodeRuntimeProgress} from '@/components/plugins/NodeRuntimeProgressBar';
import type {PluginNodeRuntime} from '@/types/plugins';
import {nodeOutcome, type NodeChoice} from '@/utils/nodeRuntime';
import {SettingButtonGroup, SettingSection} from './SettingControls';

interface NodeRuntimeSectionProps {
    pluginId: string;
    runtime: PluginNodeRuntime;
    choice: NodeChoice;
    onChoose: (choice: NodeChoice) => void;
    /** The plugin is being started with the saved choice, which may download Node.js. */
    starting: boolean;
    /** Why the plugin did not start with the saved choice. */
    error: string | null;
    /** Field for the path of the executable, shown for the custom choice. */
    children: ReactNode;
}

/** Settings of the Node.js a JavaScript plugin runs on. */
export function NodeRuntimeSection({
    pluginId,
    runtime,
    choice,
    onChoose,
    starting,
    error,
    children,
}: NodeRuntimeSectionProps) {
    const {t} = useTranslation();
    const outcome = choice === 'custom' ? null : nodeOutcome(runtime, choice);
    return (
        <SettingSection
            title={t('settings.plugins.nodeRuntime.title')}
            description={t('settings.plugins.nodeRuntime.description', {
                version: runtime.minVersion,
            })}
        >
            <div className="flex flex-col gap-3 py-3">
                <SettingButtonGroup
                    value={choice}
                    onChange={onChoose}
                    options={(['auto', 'managed', 'custom'] as const).map((value) => ({
                        value,
                        label: t(`settings.plugins.nodeRuntime.choices.${value}`),
                    }))}
                />
                {outcome ? (
                    <p className="text-xs text-muted break-words">
                        {t(`settings.plugins.nodeRuntime.outcomes.${outcome.kind}`, {
                            ...outcome,
                            minVersion: runtime.minVersion,
                        })}
                    </p>
                ) : (
                    children
                )}
                {starting && <PluginNodeRuntimeProgress pluginId={pluginId} className="max-w-sm" />}
                {error && (
                    <p role="alert" className="text-xs text-accent-error break-words">
                        {t('settings.plugins.nodeRuntime.notStarted', {error})}
                    </p>
                )}
            </div>
        </SettingSection>
    );
}
