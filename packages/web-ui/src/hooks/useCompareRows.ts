import {useCallback, useEffect, useRef, useState} from 'react';
import type {CompareRow, DataCompareRef, DiffKind} from '@/api/contract';
import {toErrorMessage} from '@/utils/errors';
import {useTabularisClient} from './useTabularisClient';

const PAGE_ROWS = 200;

interface Loaded {
    scope: string;
    total: number | null;
    pages: ReadonlyMap<number, CompareRow[]>;
}

/** The differences of the shown kinds, fetched a page at a time as they scroll in. */
export function useCompareRows(compare: DataCompareRef, kinds: readonly DiffKind[]) {
    const client = useTabularisClient();
    const scope = JSON.stringify([compare, kinds]);
    const [loaded, setLoaded] = useState<Loaded>({scope, total: null, pages: new Map()});
    const requested = useRef<{scope: string; pages: Set<number>}>({scope, pages: new Set()});
    // Of the last page asked for, until another one arrives.
    const [failed, setFailed] = useState<{
        scope: string;
        page: number;
        message: string;
    } | null>(null);
    const current = loaded.scope === scope ? loaded : null;

    const load = useCallback(
        (page: number) => {
            if (requested.current.scope !== scope) requested.current = {scope, pages: new Set()};
            const asked = requested.current.pages;
            if (asked.has(page)) return;
            asked.add(page);
            const [ref, shown] = JSON.parse(scope) as [DataCompareRef, DiffKind[]];
            client
                .call('get_data_compare_rows', {
                    request: {
                        compare: ref,
                        kinds: shown,
                        offset: page * PAGE_ROWS,
                        limit: PAGE_ROWS,
                    },
                })
                .then(
                    ({total, rows}) => {
                        // Another comparison or filter is shown by now.
                        if (requested.current.scope !== scope) return;
                        setFailed(null);
                        setLoaded((before) => {
                            const pages = new Map(before.scope === scope ? before.pages : []);
                            pages.set(page, rows);
                            return {scope, total, pages};
                        });
                    },
                    (failure: unknown) => {
                        asked.delete(page);
                        if (requested.current.scope !== scope) return;
                        setFailed({scope, page, message: toErrorMessage(failure)});
                    },
                );
        },
        [client, scope],
    );

    useEffect(() => load(0), [load]);

    const failedPage = failed?.scope === scope ? failed.page : null;
    const retry = useCallback(() => {
        if (failedPage === null) return;
        setFailed(null);
        load(failedPage);
    }, [failedPage, load]);

    const ensureRows = useCallback(
        (first: number, last: number) => {
            for (let page = Math.floor(first / PAGE_ROWS); page * PAGE_ROWS <= last; page += 1) {
                load(page);
            }
        },
        [load],
    );
    const rowAt = useCallback(
        (index: number): CompareRow | undefined =>
            current?.pages.get(Math.floor(index / PAGE_ROWS))?.[index % PAGE_ROWS],
        [current],
    );
    return {
        total: current?.total ?? null,
        firstPage: current?.pages.get(0),
        error: failed?.scope === scope ? failed.message : null,
        retry,
        rowAt,
        ensureRows,
    };
}
