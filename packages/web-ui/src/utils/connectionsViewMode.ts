export type ConnectionsViewMode = 'grid' | 'list';

export const DEFAULT_CONNECTIONS_VIEW_MODE: ConnectionsViewMode = 'grid';

/** The stored layout, or the default when the stored value is not a known layout. */
export function resolveConnectionsViewMode(stored: unknown): ConnectionsViewMode {
    return stored === 'grid' || stored === 'list' ? stored : DEFAULT_CONNECTIONS_VIEW_MODE;
}
