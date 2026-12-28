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
