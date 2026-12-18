import {useCallback, useRef, useState} from 'react';

export interface RevealRowRequest {
    rowIndex: number;
    id: number;
}

/**
 * A one-shot request for the grid to reveal a record, made from another view
 * (the result map, #1863). The grid calls `clear` once it has revealed the
 * record, so a later remount of the grid does not scroll again.
 */
export function useRevealRow() {
    const [request, setRequest] = useState<RevealRowRequest | null>(null);
    const nextId = useRef(0);
    const reveal = useCallback((rowIndex: number) => {
        nextId.current += 1;
        setRequest({rowIndex, id: nextId.current});
    }, []);
    const clear = useCallback(() => setRequest(null), []);
    return {request, reveal, clear};
}
