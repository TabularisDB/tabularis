/**
 * Returns whether a connection is exposed to MCP given the global default,
 * opt-out list (`disabledList`), and opt-in list (`allowedList`).
 */
export function isConnectionMcpEnabled(
    connectionId: string,
    disabledDefault: boolean,
    disabledList: readonly string[],
    allowedList: readonly string[] = [],
): boolean {
    return disabledDefault
        ? allowedList.includes(connectionId)
        : !disabledList.includes(connectionId);
}

/**
 * Toggles a connection id inside a per-connection MCP override list without
 * mutating the input array.
 */
export function toggleConnectionOverride(
    overrideList: readonly string[],
    connectionId: string,
): string[] {
    return overrideList.includes(connectionId)
        ? overrideList.filter((id) => id !== connectionId)
        : [...overrideList, connectionId];
}
