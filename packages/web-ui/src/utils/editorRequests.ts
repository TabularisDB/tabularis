/** Window event: the editor opened the `EditorRequest` in `detail`, and started its run. */
export const EDITOR_REQUEST_OPENED_EVENT = 'tabularis:editor-request-opened';

let received = false;

/** Records that a request arrived, so restoring the last session leaves the navigation to it. */
export function markEditorRequestReceived(): void {
    received = true;
}

export function hasReceivedEditorRequest(): boolean {
    return received;
}

let current: {id: string; deadline: number; taken?: boolean} | null = null;

/** Sets the one request the editor may open now, until `deadline`; `null` for none. */
export function setCurrentEditorRequest(request: {id: string; deadline: number} | null): void {
    current = request;
}

/**
 * What the editor does with a navigation sent for a request. One that expired
 * is dropped, because its client was told that it failed. One that comes while
 * the saved tabs are loading waits, because loading them replaces the tabs.
 */
export function editorRequestStep(
    requestId: string,
    tabsLoaded: boolean,
): 'open' | 'wait' | 'drop' {
    if (current?.id !== requestId || current.taken || Date.now() >= current.deadline) return 'drop';
    return tabsLoaded ? 'open' : 'wait';
}

/** Records that the editor is opening the tab, so the request is not sent to it again. */
export function takeEditorRequest(requestId: string): void {
    if (current?.id === requestId) current.taken = true;
}

/** The editor took it and will confirm it once its run, if any, has been started. */
export function isEditorRequestTaken(requestId: string): boolean {
    return current?.id === requestId && current.taken === true;
}

export function confirmEditorRequest(requestId: string): void {
    window.dispatchEvent(new CustomEvent<string>(EDITOR_REQUEST_OPENED_EVENT, {detail: requestId}));
}
