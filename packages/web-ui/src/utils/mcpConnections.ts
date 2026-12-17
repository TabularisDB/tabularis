/**
 * Returns whether a connection is exposed to MCP given the global default and
 * per-connection override list.
 */
export function isConnectionMcpEnabled(
    connectionId: string,
    disabledDefault: boolean,
    overrideList: readonly string[],
): boolean {
    const listed = overrideList.includes(connectionId);
    return disabledDefault ? listed : !listed;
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
