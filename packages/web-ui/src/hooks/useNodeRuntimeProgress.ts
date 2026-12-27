import {useEffect, useEffectEvent, useState} from 'react';
import type {NodeRuntimeProgress} from '@/utils/nodeRuntime';
import {useTabularisClient} from './useTabularisClient';

/**
 * Plugins waiting for their Node.js, by id: during an install, when a plugin is
 * enabled, or in the background after the host started.
 *
 * `onFailed` runs when a plugin did not get one. The host announces a failed
 * background start only after its error is ready in `get_plugin_startup_errors`.
 */
export function useNodeRuntimeProgress(
    onFailed?: (pluginId: string) => void,
): Readonly<Record<string, NodeRuntimeProgress>> {
    const client = useTabularisClient();
    const [progress, setProgress] = useState<Readonly<Record<string, NodeRuntimeProgress>>>({});
    const reportFailure = useEffectEvent((pluginId: string) => onFailed?.(pluginId));

    useEffect(() => {
        let mounted = true;
        let unsubscribe: (() => void) | undefined;
        client
            .subscribe('plugin-install-progress', ({pluginId, phase, ...details}) => {
                if (!mounted) return;
                setProgress((previous) => {
                    if (phase === 'downloading' || phase === 'unpacking') {
                        return {...previous, [pluginId]: {phase, ...details}};
                    }
                    if (!(pluginId in previous)) return previous;
                    const next = {...previous};
                    delete next[pluginId];
                    return next;
                });
                if (phase === 'failed') reportFailure(pluginId);
            })
            .then((stop) => {
                if (mounted) unsubscribe = stop;
                else stop();
            })
            .catch(() => {
                /* The operation itself still reports its result. */
            });
        return () => {
            mounted = false;
            unsubscribe?.();
        };
    }, [client]);

    return progress;
}
