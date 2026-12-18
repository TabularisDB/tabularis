interface CatalogEntry {
    message: string;
    context: string | null;
    originalKeys: string[];
}

/**
 * Keep the existing Tolgee message identities for sources that still use
 * i18next keys after the workspace move.
 */
export function legacyMessages(
    source: Record<string, unknown>,
    manifest: Record<string, CatalogEntry>,
): Array<{key: string; message: string; context?: string}> {
    const contextual = new Map<string, CatalogEntry>();
    for (const entry of Object.values(manifest)) {
        if (!entry.context) continue;
        for (const key of entry.originalKeys) contextual.set(key, entry);
    }

    const messages: Array<{key: string; message: string; context?: string}> = [];
    function collect(values: Record<string, unknown>, parentKey: string) {
        for (const [part, value] of Object.entries(values)) {
            const key = parentKey ? `${parentKey}.${part}` : part;
            if (typeof value === 'string') {
                if (!value || /_(zero|one|two|few|many|other)$/.test(key) || /\$t\(/.test(value))
                    continue;
                const message = value.replace(/\{\{\s*(\w+)\s*\}\}/g, '{$1}');
                if (/[{}]/.test(message.replace(/\{\w+\}/g, ''))) continue;
                const entry = contextual.get(key);
                const context =
                    entry?.message === message ? (entry.context ?? undefined) : undefined;
                messages.push({key, message, context});
            } else if (value && typeof value === 'object' && !Array.isArray(value)) {
                collect(value as Record<string, unknown>, key);
            }
        }
    }
    collect(source, '');
    return messages;
}
