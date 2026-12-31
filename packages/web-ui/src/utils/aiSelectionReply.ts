type SelectionReply =
    | {action: 'answer'; markdown: string}
    | {action: 'edit'; sql: string; markdown: string}
    | {action: 'chart'; spec: string; markdown: string};

/** Only an explicit action can propose an edit or a chart. SQL examples in prose stay examples. */
export function parseSelectionReply(response: string): SelectionReply {
    const text = response.trim();
    const wrapped = /^```(?:markdown|md)[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
    const answer = {action: 'answer' as const, markdown: wrapped?.[1] ?? text};
    const json = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text)?.[1]?.trim() ?? text;
    if (!json.startsWith('{')) return answer;
    let value: unknown;
    try {
        value = JSON.parse(json);
    } catch {
        return answer;
    }
    if (!value || typeof value !== 'object' || !('action' in value)) return answer;
    const markdown =
        'markdown' in value && typeof value.markdown === 'string' ? value.markdown : '';
    if (
        value.action === 'edit' &&
        'sql' in value &&
        typeof value.sql === 'string' &&
        value.sql.trim()
    ) {
        return {action: 'edit', sql: value.sql, markdown};
    }
    if (value.action === 'chart') return {action: 'chart', spec: json, markdown};
    return markdown ? {action: 'answer', markdown} : answer;
}
