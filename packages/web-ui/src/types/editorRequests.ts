/** A query the `open_in_editor` MCP tool wants to show in the editor. */
export interface EditorRequest {
    id: string;
    connectionId: string;
    database?: string;
    query: string;
    title?: string;
    /** The backend already checked that the query may run without a prompt. */
    run: boolean;
    /** Run with the driver's read-only protection. */
    readOnly: boolean;
    /** Time left to open the query before its client gives up. */
    remainingMs: number;
}
