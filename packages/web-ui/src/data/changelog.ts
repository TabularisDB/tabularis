/**
 * Manual mapping of version → web page URL.
 * The app appends ?utm_src=tabularis-app when opening the link.
 */
export const versionLinks: Record<string, string> = {
    '0.39.0': 'https://tabularis.dev/blog/v0390-sql-quick-fixes-geometry-maps-unix-timestamps',
    '0.38.0': 'https://tabularis.dev/blog/v0380-join-edits-manual-commit-offline-maps',
    '0.37.0': 'https://tabularis.dev/blog/v0370-excel-import-multi-column-sort-notebook-aliases',
    '0.36.0': 'https://tabularis.dev/blog/v0360-postgresql-plugin-grid-edits-server-sessions',
    '0.35.0': 'https://tabularis.dev/blog/v0350-excel-export-find-replace-jetbrains-import',
    '0.34.0': 'https://tabularis.dev/blog/v0340-notebook-reports-credential-profiles-schema-notes',
    '0.33.0':
        'https://tabularis.dev/blog/v0330-open-data-files-ai-completion-read-only-connections',
    '0.32.0': 'https://tabularis.dev/blog/v0320-table-transfer-sql-snippets-plan-comparison',
    '0.31.0':
        'https://tabularis.dev/blog/v0310-transposed-grid-saved-query-history-connection-import',
    '0.4.0': 'https://tabularis.dev/blog/visual-query-builder',
    '0.5.0': 'https://tabularis.dev/blog/schema-management',
    '0.6.0': 'https://tabularis.dev/blog/security-and-i18n',
    '0.8.0': 'https://tabularis.dev/blog/ai-assistant',
    '0.9.0': 'https://tabularis.dev/blog/plugin-ecosystem',
    '0.9.2': 'https://tabularis.dev/blog/plugins-unleashed',
    '0.9.4': 'https://tabularis.dev/blog/multi-database-and-shortcuts',
    '0.9.5': 'https://tabularis.dev/blog/dump-schemas-and-grid-context-menu',
    '0.9.6': 'https://tabularis.dev/blog/v096-redis-clickhouse-filters',
    '0.9.7': 'https://tabularis.dev/blog/v097-plugin-settings-connection-groups',
    '0.9.8': 'https://tabularis.dev/blog/v098-connection-string-import',
    '0.9.9': 'https://tabularis.dev/blog/v099-mcp-multi-client',
    '0.9.10': 'https://tabularis.dev/blog/v0910-bugfixes-ui-extensions-wip',
    '0.9.11': 'https://tabularis.dev/blog/v0911-chinese-postgres-arrays-inline-editing',
    '0.9.12': 'https://tabularis.dev/blog/v0912-tokio-postgres-minimax-json-editor',
    '0.9.13': 'https://tabularis.dev/blog/v0913-ui-extensions-postgres-types-settings',
    '0.9.14': 'https://tabularis.dev/blog/v0914-health-check-postgres-types-modals',
    '0.9.15': 'https://tabularis.dev/blog/v0915-notebooks-multi-query-ai-rename',
    '0.9.16': 'https://tabularis.dev/blog/v0916-connection-groups-drag-drop',
    '0.9.17': 'https://tabularis.dev/blog/v0917-visual-explain',
    '0.9.18': 'https://tabularis.dev/blog/v0918-query-history',
    '0.9.19': 'https://tabularis.dev/blog/v0919-polish-french-german',
    '0.9.20': 'https://tabularis.dev/blog/v0920-clipboard-import-visual-explain-videos',
    '0.10.0': 'https://tabularis.dev/blog/v0100-ai-safety-audit-approval',
    '0.10.1': 'https://tabularis.dev/blog/v0101-pagination-fix-context-menu-postgres-bindings',
    '0.10.2': 'https://tabularis.dev/blog/v0102-postgres-rds-tls-cell-selection-sql-insert',
    '0.10.3':
        'https://tabularis.dev/blog/v0103-connection-import-export-editor-error-boundary-firestore',
    '0.11.0': 'https://tabularis.dev/blog/v0110-json-viewer-text-diff-triggers-japanese',
    '0.12.0':
        'https://tabularis.dev/blog/v0120-per-connection-appearance-related-records-sql-splitter',
    '0.13.0': 'https://tabularis.dev/blog/v0130-kubernetes-tunnels-quick-navigator-dml-tabs',
    '0.13.1': 'https://tabularis.dev/blog/v0131-signed-macos-postgres-explain-offset-pagination',
    '0.13.2': 'https://tabularis.dev/blog/v0132-managed-notebooks-live-query-progress-faster-grid',
    '0.13.3': 'https://tabularis.dev/blog/v0133-result-colors-gruvbox-themed-tabs-session-restore',
    '0.13.4':
        'https://tabularis.dev/blog/v0134-ssh-security-keys-detachable-results-smarter-editor',
    '0.14.0':
        'https://tabularis.dev/blog/v0140-stored-routines-connection-windows-destructive-query-guard',
    '0.15.0': 'https://tabularis.dev/blog/v0150-import-connections-nested-groups-encrypted-exports',
    '0.16.0':
        'https://tabularis.dev/blog/v0160-hosted-plugin-registry-k8s-overrides-encrypted-backups',
    '0.17.0':
        'https://tabularis.dev/blog/v0170-visual-explain-diagnostics-row-editor-sidebar-sql-formatting',
    '0.18.0':
        'https://tabularis.dev/blog/v0180-user-privileges-connection-diagnostics-grid-selection',
    '0.19.0': 'https://tabularis.dev/blog/v0190-connection-tags-column-masking-keyless-editing',
    '0.20.0': 'https://tabularis.dev/blog/v0200-command-palette-grid-paste-postgres-plugin',
    '0.21.0': 'https://tabularis.dev/blog/v0210-sql-folding-per-tab-page-size-postgres-mtls',
    '0.22.0':
        'https://tabularis.dev/blog/v0220-follow-system-theme-grid-selection-shortcuts-tiling-decorations',
    '0.23.0':
        'https://tabularis.dev/blog/v0230-postgres-plugin-migration-sql-files-storage-location',
    '0.24.0': 'https://tabularis.dev/blog/v0240-notebook-query-plans-proxy-settings-result-fonts',
    '0.25.0': 'https://tabularis.dev/blog/v0250-installable-themes-aws-ssm-update-badges-mcp-toon',
    '0.26.0':
        'https://tabularis.dev/blog/v0260-postgres-tab-transactions-command-palette-accessible-themes',
    '0.27.0': 'https://tabularis.dev/blog/v0270-cell-value-filter-stable-columns-tsql-batches',
    '0.28.0': 'https://tabularis.dev/blog/v0280-structured-filters-auto-refresh-read-only-mcp',
    '0.29.0':
        'https://tabularis.dev/blog/v0290-chatgpt-sign-in-postgres-multi-database-file-import',
    '0.30.0': 'https://tabularis.dev/blog/v0300-tabularis-web-result-charts-scheduled-backups',
};
