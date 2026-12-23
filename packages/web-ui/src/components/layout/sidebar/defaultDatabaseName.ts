/** Bold treatment for the default database or schema name in the explorer. */
export const defaultDatabaseNameClass = (isDefault: boolean) =>
    isDefault
        ? 'text-sm font-semibold text-primary truncate'
        : 'text-sm font-medium text-secondary truncate';
