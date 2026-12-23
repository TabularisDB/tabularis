/** Window event: the editor opened the tab of the `EditorRequest` in `detail`. */
export const EDITOR_REQUEST_OPENED_EVENT = 'tabularis:editor-request-opened';

let received = false;

/** Records that a request arrived, so restoring the last session leaves the navigation to it. */
export function markEditorRequestReceived(): void {
    received = true;
}

export function hasReceivedEditorRequest(): boolean {
    return received;
}

export function confirmEditorRequest(requestId: string): void {
    window.dispatchEvent(new CustomEvent<string>(EDITOR_REQUEST_OPENED_EVENT, {detail: requestId}));
}
