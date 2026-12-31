const INDENT = '  ';

/**
 * Tokens are markup (`<...>`, comments, CDATA, processing instructions) or the
 * text between them. Quoted attribute values may contain `>`, so the tag
 * alternative consumes quoted strings as units.
 */
const XML_TOKEN =
    /<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(?:[^>"']|"[^"]*"|'[^']*')*>|[^<]+/g;

/** Where browsers put the `<parsererror>` they add: WebKit and Chromium, then Gecko. */
const PARSER_ERROR_NAMESPACES = [
    'http://www.w3.org/1999/xhtml',
    'http://www.mozilla.org/newlayout/xml/parsererror.xml',
];

function isClosingTag(token: string): boolean {
    return token.startsWith('</');
}

function isOpeningTag(token: string): boolean {
    return (
        token.startsWith('<') &&
        !token.startsWith('</') &&
        !token.startsWith('<!') &&
        !token.startsWith('<?') &&
        !token.endsWith('/>')
    );
}

/** Indents an XML document one node per line. */
export function formatXml(xml: string): string {
    const tokens = (xml.match(XML_TOKEN) ?? [])
        .map((token) => (token.startsWith('<') ? token : token.trim()))
        .filter((token) => token.length > 0);

    const lines: string[] = [];
    let depth = 0;

    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];

        if (isClosingTag(token)) {
            depth = Math.max(0, depth - 1);
            lines.push(INDENT.repeat(depth) + token);
            continue;
        }

        if (isOpeningTag(token)) {
            const text = tokens[i + 1];
            const close = tokens[i + 2];
            // Keep `<Tag>text</Tag>` on one line so leaf values stay readable.
            if (
                text !== undefined &&
                !text.startsWith('<') &&
                close !== undefined &&
                isClosingTag(close)
            ) {
                lines.push(INDENT.repeat(depth) + token + text + close);
                i += 2;
                continue;
            }
            lines.push(INDENT.repeat(depth) + token);
            depth += 1;
            continue;
        }

        // Self-closing tags, declarations, comments, CDATA and stray text.
        lines.push(INDENT.repeat(depth) + token);
    }

    return lines.join('\n');
}

/** True when the value is a string holding a well-formed XML document. */
export function isXmlContent(value: unknown): boolean {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    if (!trimmed.startsWith('<')) return false;
    // The parsed document is only checked for errors, never attached to the page.
    const parsed = new DOMParser().parseFromString(trimmed, 'application/xml');
    return PARSER_ERROR_NAMESPACES.every(
        (namespace) => parsed.getElementsByTagNameNS(namespace, 'parsererror').length === 0,
    );
}
