import type {AiAssistantManifest} from '@/types/ai';
import type {RegistryPluginWithStatus} from '@/types/plugins';
import {versionGte} from './plugins';

/** Plugin setting the backend reads the chosen connection from. */
export const AI_CONNECTION_SETTING = 'ai_connection_id';

/** Declared by a driver plugin, which installs and removes it. */
export function usesSavedConnection(provider: AiAssistantManifest | undefined): boolean {
    return !!provider?.ai_assistant.connection;
}

/** Keep installed providers visible when the registry is offline. */
export function mergeLocalAiProviders(
    remote: RegistryPluginWithStatus[],
    installed: AiAssistantManifest[],
): RegistryPluginWithStatus[] {
    const builtinIds = new Set(
        installed.filter((provider) => provider.builtin).map((provider) => provider.id),
    );
    remote = remote.filter(
        (plugin) => plugin.kind !== 'ai-assistant' || !builtinIds.has(plugin.id),
    );
    // Drivers own their assistant: it is not a package to install or remove here.
    installed = installed.filter((provider) => !provider.builtin && !usesSavedConnection(provider));
    const known = new Set(
        remote.filter((plugin) => plugin.kind === 'ai-assistant').map((plugin) => plugin.id),
    );
    const local = new Map(installed.map((provider) => [provider.id, provider]));
    return [
        ...remote.map((plugin) => {
            if (plugin.kind !== 'ai-assistant') return plugin;
            const provider = local.get(plugin.id);
            return {
                ...plugin,
                installed_version: provider?.version ?? null,
                update_available:
                    !!provider && !versionGte(provider.version, plugin.latest_version),
            };
        }),
        ...installed
            .filter((plugin) => !known.has(plugin.id))
            .map((plugin) => ({
                id: plugin.id,
                name: plugin.name,
                description: plugin.description,
                kind: 'ai-assistant',
                author: '',
                homepage: '',
                icon: plugin.icon ?? undefined,
                latest_version: plugin.version,
                installed_version: plugin.version,
                update_available: false,
                platform_supported: true,
                releases: [],
            })),
    ];
}
