import {useCallback, useEffect, useRef, useState} from 'react';
import type {DataComparePlan, DataCompareRequest} from '@/api/contract';
import {buildCompareRequest, type CompareConfig} from '@/utils/dataCompare';
import {toErrorMessage} from '@/utils/errors';
import {useTabularisClient} from './useTabularisClient';

interface PlanState {
    key: string;
    plan: DataComparePlan | null;
    error: string | null;
    /** To be asked for again. */
    outdated?: boolean;
}

/** The part of a request that decides which columns there are. */
function tablesOf(key: string): string {
    const request = JSON.parse(key) as DataCompareRequest;
    return JSON.stringify([
        request.sourceConnectionId,
        request.sourceDatabase,
        request.sourceSchema,
        request.sourceTable,
        request.targetConnectionId,
        request.targetDatabase,
        request.targetSchema,
        request.targetTable,
    ]);
}

/**
 * The columns, the key and the problems of the comparison a config describes,
 * once it is `ready`. Asked for only while the tab is `active`: it can open
 * connections.
 */
export function useComparePlan(
    config: CompareConfig,
    {active, ready}: {active: boolean; ready: boolean},
) {
    const client = useTabularisClient();
    const [state, setState] = useState<PlanState | null>(null);
    const asked = useRef<Promise<DataComparePlan | null>>(Promise.resolve(null));
    const key = ready ? JSON.stringify(buildCompareRequest(config)) : null;
    const loadedKey = state?.outdated ? null : state?.key;

    useEffect(() => {
        if (!active || key === null || key === loadedKey) return;
        let stale = false;
        const answer = client.call('plan_data_compare', {
            request: JSON.parse(key) as DataCompareRequest,
        });
        asked.current = answer.catch(() => null);
        answer.then(
            (plan) => {
                if (!stale) setState({key, plan, error: null});
            },
            (failure: unknown) => {
                if (!stale) setState({key, plan: null, error: toErrorMessage(failure)});
            },
        );
        return () => {
            stale = true;
        };
    }, [active, client, key, loadedKey]);

    const reload = useCallback(
        () => setState((before) => before && {...before, outdated: true}),
        [],
    );
    const current = state !== null && loadedKey === key ? state : null;
    // While a changed key or filter is checked, the columns stay on screen.
    const previous =
        state !== null && key !== null && tablesOf(state.key) === tablesOf(key) ? state.plan : null;
    return {
        plan: current ? current.plan : previous,
        error: current?.error ?? null,
        loading: active && key !== null && current === null,
        reload,
        /**
         * `plan` belongs to another key or filter, and the one of this config is
         * still on its way: see `answer`.
         */
        unchecked: key !== null && state?.key !== key,
        answer: () => asked.current,
    };
}
