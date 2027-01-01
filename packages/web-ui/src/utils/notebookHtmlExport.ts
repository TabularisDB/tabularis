import type {QueryResult} from '@/types/editor';
import type {CellChartConfig, NotebookCell} from '@/types/notebook';
import {formatCellValue} from './dataGrid';
import {escapeHtml} from './escape';
import {
    canRenderChart,
    isKnownChartType,
    transformResultToChartData,
    type ChartDataPoint,
} from './notebookChart';
import {
    formatScalarResolutionText,
    resolveScalarReference,
    SCALAR_REF_PATTERN,
    type ScalarResolution,
} from './notebookScalarReferences';

function renderScalarResolutionHtml(resolution: ScalarResolution): string {
    if (resolution.kind === 'value') {
        const escaped = escapeHtml(resolution.text);
        return resolution.isStale
            ? `${escaped} <span class="scalar-outdated">(outdated)</span>`
            : escaped;
    }
    if (resolution.kind === 'null') {
        const nullHtml = '<em class="scalar-null">NULL</em>';
        return resolution.isStale
            ? `${nullHtml} <span class="scalar-outdated">(outdated)</span>`
            : nullHtml;
    }
    return `<span class="scalar-placeholder">${escapeHtml(formatScalarResolutionText(resolution))}</span>`;
}

/** A run of prose, or a fenced code block without its fences. */
interface MarkdownBlock {
    kind: 'prose' | 'code' | 'quotedCode';
    text: string;
}

const QUOTE_MARKER = /^ {0,3}> ?/;

/** Splits markdown into its fenced code blocks and the prose around them. */
function splitFencedCode(content: string): MarkdownBlock[] {
    const blocks: MarkdownBlock[] = [];
    let lines: string[] = [];
    let activeFence: {char: string; length: number; indent: number; quoted: boolean} | null = null;

    const flush = (kind: MarkdownBlock['kind']) => {
        blocks.push({kind, text: lines.join('\n')});
        lines = [];
    };

    for (const sourceLine of content.split(/\r\n?|\n/)) {
        let line = sourceLine;
        if (activeFence?.quoted) {
            if (QUOTE_MARKER.test(line)) {
                line = line.replace(QUOTE_MARKER, '');
            } else {
                // The code block cannot continue past the end of its quote
                flush('quotedCode');
                activeFence = null;
            }
        }

        if (activeFence === null) {
            const openMatch = /^( {0,3}> ?)?( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
            // CommonMark: backtick fence info strings cannot contain backticks
            if (openMatch && (openMatch[3][0] === '~' || !openMatch[4].includes('`'))) {
                flush('prose');
                activeFence = {
                    char: openMatch[3][0],
                    length: openMatch[3].length,
                    indent: openMatch[2].length,
                    quoted: openMatch[1] !== undefined,
                };
            } else {
                lines.push(line);
            }
            continue;
        }

        const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
        if (
            closeMatch &&
            closeMatch[1][0] === activeFence.char &&
            closeMatch[1].length >= activeFence.length
        ) {
            flush(activeFence.quoted ? 'quotedCode' : 'code');
            activeFence = null;
        } else {
            // An indented fence takes its own indentation off the code.
            lines.push(line.replace(new RegExp(`^ {0,${activeFence.indent}}`), ''));
        }
    }

    // CommonMark: an unclosed fence runs to the end of the document
    flush(activeFence === null ? 'prose' : activeFence.quoted ? 'quotedCode' : 'code');
    return blocks;
}

const HEADING_LINE = /^ {0,3}#{1,6}[ \t]/;
// A blank line, or the start of a quote, bullet or horizontal rule
const BLOCK_START_LINE = /^[ \t]*(?:$|>|[-*+][ \t]|(?:-+|=+|\*{3,}|_{3,})[ \t]*$)/;
const BLANK_OR_RULE_LINE = /^[\s=*_-]*$/;
const NUMBERED_ITEM_LINE = /^[ \t]*(\d+)[.)][ \t]/;

/**
 * Finds inline code: a run of backticks up to the next run of the same length
 * in the same block of text. Pairs the runs in one pass from the end, so that
 * many unmatched backticks stay cheap.
 */
function findInlineCode(prose: string): Array<{start: number; end: number; code: string}> {
    // Backtick runs, and null where a new block starts. A scalar reference is
    // matched whole, because it can quote names with backticks.
    const marks: Array<{index: number; length: number} | null> = [];
    const pattern = new RegExp(`\`+|${SCALAR_REF_PATTERN.source}`, 'g');
    let lineStart = 0;
    let afterHeading = false;
    let openBlock: 'none' | 'paragraph' | 'item' = 'none';
    for (const line of prose.split('\n')) {
        const isHeading = HEADING_LINE.test(line);
        const number = NUMBERED_ITEM_LINE.exec(line)?.[1];
        const startsBlock =
            BLOCK_START_LINE.test(line) ||
            // CommonMark: only a list that starts with 1 can interrupt a paragraph
            (number !== undefined && (openBlock !== 'paragraph' || Number(number) === 1));
        if (isHeading || afterHeading || startsBlock) marks.push(null);
        for (const match of line.matchAll(pattern)) {
            if (match[0][0] !== '`') continue;
            marks.push({index: lineStart + match.index, length: match[0].length});
        }
        afterHeading = isHeading;
        if (isHeading || BLANK_OR_RULE_LINE.test(line)) openBlock = 'none';
        else if (startsBlock) openBlock = 'item';
        else if (openBlock === 'none') openBlock = 'paragraph';
        lineStart += line.length + 1;
    }

    const closers: Array<number | undefined> = [];
    const nextOfLength = new Map<number, number>();
    for (let i = marks.length - 1; i >= 0; i--) {
        const mark = marks[i];
        if (mark === null) {
            nextOfLength.clear();
            continue;
        }
        closers[i] = nextOfLength.get(mark.length);
        nextOfLength.set(mark.length, i);
    }

    const spans: Array<{start: number; end: number; code: string}> = [];
    for (let i = 0; i < marks.length; i++) {
        const opener = marks[i];
        const closerIndex = closers[i];
        const closer = closerIndex === undefined ? null : marks[closerIndex];
        if (opener === null || closerIndex === undefined || closer === null) continue;
        spans.push({
            start: opener.index,
            end: closer.index + closer.length,
            code: prose.slice(opener.index + opener.length, closer.index),
        });
        i = closerIndex;
    }
    return spans;
}

function renderInlineCode(text: string): string {
    // CommonMark: one space on each side only separates the code from its backticks
    const code = text.replace(/\n/g, ' ').replace(/^ (.*[^ ].*) $/, '$1');
    return `<code>${escapeHtml(code)}</code>`;
}

/**
 * Replaces code and scalar references with placeholders, so that the markdown
 * rules below cannot change them. `replacements` holds the finished HTML.
 */
function tokenizeMarkdownForExport(
    content: string,
    cells: NotebookCell[],
): {text: string; marker: string; replacements: string[]} {
    // The cell's own text must never read as a placeholder
    let marker = 'TABULARIS';
    while (content.includes(marker)) marker += 'X';

    const replacements: string[] = [];
    const hold = (name: 'BLOCK' | 'INLINE', html: string) =>
        `%%${marker}${name}${replacements.push(html) - 1}%%`;
    const holdScalars = (text: string) =>
        text.replace(new RegExp(SCALAR_REF_PATTERN.source, 'g'), (raw: string, inner: string) =>
            hold('INLINE', renderScalarResolutionHtml(resolveScalarReference(raw, inner, cells))),
        );

    const parts: string[] = [];
    for (const {kind, text} of splitFencedCode(content)) {
        if (kind !== 'prose') {
            const html = `<pre><code>${escapeHtml(text)}</code></pre>`;
            parts.push(hold('BLOCK', kind === 'code' ? html : `<blockquote>${html}</blockquote>`));
            continue;
        }
        const prose = text.replace(/^\n+|\n+$/g, '');
        if (!prose) continue;
        let part = '';
        let offset = 0;
        for (const {start, end, code} of findInlineCode(prose)) {
            part +=
                holdScalars(prose.slice(offset, start)) + hold('INLINE', renderInlineCode(code));
            offset = end;
        }
        parts.push(part + holdScalars(prose.slice(offset)));
    }

    return {text: parts.join('\n\n'), marker, replacements};
}

function renderMarkdownCell(content: string, cells: NotebookCell[]): string {
    const {text: tokenized, marker, replacements} = tokenizeMarkdownForExport(content, cells);

    // Basic markdown to HTML: headings, bold, italic, lists
    let html = escapeHtml(tokenized);

    // Headings
    html = html.replace(/^### (.+)$/gm, '<h3>$1</h3>');
    html = html.replace(/^## (.+)$/gm, '<h2>$1</h2>');
    html = html.replace(/^# (.+)$/gm, '<h1>$1</h1>');

    // Bold and italic
    html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/\*(.+?)\*/g, '<em>$1</em>');

    // Blockquotes
    html = html.replace(/^&gt; (.+)$/gm, '<blockquote>$1</blockquote>');

    // Unordered lists
    html = html.replace(/^- (.+)$/gm, '<li>$1</li>');
    html = html.replace(/((?:<li>.+<\/li>\n?)+)/g, '<ul>$1</ul>');

    // Horizontal rules
    html = html.replace(/^---$/gm, '<hr>');

    // Line breaks for remaining text
    html = html.replace(/\n\n/g, '</p><p>');
    html = `<p>${html}</p>`;
    html = html.replace(/<p><(h[1-3]|ul|hr|blockquote)/g, '<$1');
    html = html.replace(/<\/(h[1-3]|ul|hr|blockquote)><\/p>/g, '</$1>');
    html = html.replace(new RegExp(`<p>(%%${marker}BLOCK\\d+%%)</p>`, 'g'), '$1');

    html = html.replace(
        new RegExp(`%%${marker}(?:BLOCK|INLINE)(\\d+)%%`, 'g'),
        (_, index) => replacements[Number(index)],
    );

    return `<div class="markdown-cell">${html}</div>`;
}

function renderSqlCell(cell: NotebookCell, index: number): string {
    let html = `<div class="sql-cell">`;
    const schemaLabel = cell.schema
        ? ` · <span style="color:#79c0ff">${escapeHtml(cell.schema)}</span>`
        : '';
    html += `<div class="cell-header">SQL Cell #${index + 1}${schemaLabel}</div>`;
    html += `<pre class="sql-code"><code>${escapeHtml(cell.content)}</code></pre>`;

    if (cell.error) {
        html += `<div class="cell-error">${escapeHtml(cell.error)}</div>`;
    }

    if (cell.result && cell.result.rows.length > 0) {
        html += `<div class="cell-meta">${cell.result.rows.length} rows`;
        if (cell.executionTime != null) {
            html += ` · ${Math.round(cell.executionTime)}ms`;
        }
        html += `</div>`;
        const chart = renderCellChart(
            cell.result,
            cell.chartConfig,
            cell.error,
            cell.isChartVisible,
        );
        html += chart;
        html += `<table class="result-table">`;
        html += `<thead><tr>${cell.result.columns.map((c) => `<th>${escapeHtml(c)}</th>`).join('')}</tr></thead>`;
        html += `<tbody>`;
        for (const row of cell.result.rows) {
            html += `<tr>${row.map((v) => `<td>${v === null || v === undefined ? '<em>NULL</em>' : escapeHtml(formatCellValue(v))}</td>`).join('')}</tr>`;
        }
        html += `</tbody></table>`;
    }

    html += `</div>`;
    return html;
}

// The exported document has no theme CSS, so chart colors are the colors of
// the export's own dark palette. Everything is drawn as inline SVG: no scripts,
// external stylesheets or image requests.
const CHART_WIDTH = 800;
const CHART_BASE_HEIGHT = 250;
const CHART_LEFT = 56;
const CHART_RIGHT = 20;
const CHART_TOP = 18;
const CHART_BOTTOM = 34;
const CHART_SERIES = [
    '#58a6ff',
    '#3fb950',
    '#d29922',
    '#f85149',
    '#bc8cff',
    '#39c5cf',
    '#ff7b72',
    '#8b949e',
];

function chartNumber(value: number): string {
    return Number.isFinite(value) ? String(Math.round(value * 100) / 100) : '0';
}

function chartValue(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function chartText(value: string, maxLength = 22): string {
    return escapeHtml(value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value);
}

function formatTick(value: number): string {
    if (value === 0) return '0';
    const absolute = Math.abs(value);
    const sign = value < 0 ? '-' : '';
    if (absolute >= 1e9) return `${sign}${Number((absolute / 1e9).toFixed(1))}B`;
    if (absolute >= 1e6) return `${sign}${Number((absolute / 1e6).toFixed(1))}M`;
    if (absolute >= 1e3) return `${sign}${Number((absolute / 1e3).toFixed(1))}k`;
    return `${sign}${Number(absolute.toPrecision(2))}`;
}

function chartBounds(data: ChartDataPoint[], valueColumns: string[]): {min: number; max: number} {
    let min = 0;
    let max = 0;
    for (const point of data) {
        for (const column of valueColumns) {
            const value = chartValue(point.series[column]);
            min = Math.min(min, value);
            max = Math.max(max, value);
        }
    }
    if (min === max) max = min + 1;
    return {min, max};
}

function chartLegendHeight(seriesCount: number): number {
    return seriesCount > 1 ? Math.ceil(seriesCount / 4) * 18 + 8 : 0;
}

function renderChartGrid(min: number, max: number, top: number, bottom: number): string {
    let svg = '';
    for (let step = 0; step <= 4; step += 1) {
        const value = min + ((max - min) * step) / 4;
        const y = top + ((max - value) / (max - min)) * (bottom - top);
        svg += `<line x1="${CHART_LEFT}" y1="${chartNumber(y)}" x2="${
            CHART_WIDTH - CHART_RIGHT
        }" y2="${chartNumber(y)}" stroke="${step === 0 ? '#484f58' : '#21262d'}" />`;
        svg += `<text x="${CHART_LEFT - 8}" y="${chartNumber(y + 3)}" text-anchor="end" fill="#8b949e" font-size="10">${formatTick(value)}</text>`;
    }
    return svg;
}

function renderChartXLabels(data: ChartDataPoint[], bottom: number, groupWidth: number): string {
    const step = Math.max(1, Math.ceil(data.length / 10));
    let svg = '';
    data.forEach((point, index) => {
        if (index % step !== 0 && index !== data.length - 1) return;
        const x = CHART_LEFT + (index + 0.5) * groupWidth;
        svg += `<text x="${chartNumber(x)}" y="${bottom + 16}" text-anchor="middle" fill="#8b949e" font-size="10">${chartText(point.category, 14)}</text>`;
    });
    return svg;
}

function renderChartLegend(valueColumns: string[]): string {
    if (valueColumns.length <= 1) return '';
    return valueColumns
        .map((column, index) => {
            const x = CHART_LEFT + (index % 4) * 180;
            const y = CHART_BASE_HEIGHT + 14 + Math.floor(index / 4) * 18;
            return `<rect x="${x}" y="${y - 8}" width="9" height="9" rx="2" fill="${
                CHART_SERIES[index % CHART_SERIES.length]
            }" /><text x="${x + 14}" y="${y}" fill="#c9d1d9" font-size="10">${chartText(
                column,
            )}</text>`;
        })
        .join('');
}

function wrapChartSvg(content: string, height: number, description: string): string {
    const label = escapeHtml(description);
    return `<svg viewBox="0 0 ${CHART_WIDTH} ${height}" width="100%" height="${height}" role="img" aria-label="${label}" xmlns="http://www.w3.org/2000/svg"><title>${label}</title>${content}</svg>`;
}

function chartDescription(config: CellChartConfig): string {
    const kind = config.type.charAt(0).toUpperCase() + config.type.slice(1);
    return `${kind} chart: ${config.labelColumn} by ${config.valueColumns.join(', ')}`;
}

function renderCartesianChart(data: ChartDataPoint[], config: CellChartConfig): string {
    const {min, max} = chartBounds(data, config.valueColumns);
    const legendHeight = chartLegendHeight(config.valueColumns.length);
    const height = CHART_BASE_HEIGHT + legendHeight;
    const bottom = CHART_BASE_HEIGHT - CHART_BOTTOM;
    const plotHeight = bottom - CHART_TOP;
    const groupWidth = (CHART_WIDTH - CHART_LEFT - CHART_RIGHT) / data.length;
    const xFor = (index: number) => CHART_LEFT + (index + 0.5) * groupWidth;
    const yFor = (value: number) => CHART_TOP + ((max - value) / (max - min)) * plotHeight;

    let svg = renderChartGrid(min, max, CHART_TOP, bottom);
    svg += renderChartXLabels(data, bottom, groupWidth);

    if (config.type === 'bar') {
        const slotWidth = groupWidth / config.valueColumns.length;
        const barWidth = Math.max(1, Math.min(28, slotWidth * 0.72));
        const zeroY = yFor(0);
        data.forEach((point, row) => {
            config.valueColumns.forEach((column, series) => {
                const value = chartValue(point.series[column]);
                if (value === 0) return;
                const y = yFor(value);
                const x =
                    xFor(row) - groupWidth / 2 + series * slotWidth + (slotWidth - barWidth) / 2;
                svg += `<rect x="${chartNumber(x)}" y="${chartNumber(Math.min(y, zeroY))}" width="${chartNumber(
                    barWidth,
                )}" height="${chartNumber(Math.max(1, Math.abs(zeroY - y)))}" rx="3" fill="${
                    CHART_SERIES[series % CHART_SERIES.length]
                }" />`;
            });
        });
    } else {
        const dotStep = Math.max(1, Math.ceil(data.length / 40));
        config.valueColumns.forEach((column, series) => {
            const color = CHART_SERIES[series % CHART_SERIES.length];
            const points = data
                .map(
                    (point, row) =>
                        `${chartNumber(xFor(row))},${chartNumber(yFor(chartValue(point.series[column])))}`,
                )
                .join(' ');
            svg += `<polyline points="${points}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" />`;
            data.forEach((point, row) => {
                if (row % dotStep !== 0 && row !== data.length - 1) return;
                svg += `<circle cx="${chartNumber(xFor(row))}" cy="${chartNumber(
                    yFor(chartValue(point.series[column])),
                )}" r="2.5" fill="${color}" />`;
            });
        });
    }

    svg += renderChartLegend(config.valueColumns);
    return wrapChartSvg(svg, height, chartDescription(config));
}

function renderPieChart(data: ChartDataPoint[], config: CellChartConfig): string {
    const column = config.valueColumns[0];
    const values = data.map((point) => Math.max(0, chartValue(point.series[column])));
    const total = values.reduce((sum, value) => sum + value, 0);
    if (total <= 0) return '';

    const centerX = 180;
    const centerY = CHART_BASE_HEIGHT / 2;
    const radius = 95;
    const height = Math.max(
        CHART_BASE_HEIGHT,
        36 + values.filter((value) => value > 0).length * 18,
    );
    let angle = -Math.PI / 2;
    let svg = '';
    let legendRow = 0;

    data.forEach((point, index) => {
        const share = values[index] / total;
        if (share <= 0) return;
        const color = CHART_SERIES[index % CHART_SERIES.length];
        const end = angle + share * 2 * Math.PI;
        if (share >= 0.9999) {
            svg += `<circle cx="${centerX}" cy="${centerY}" r="${radius}" fill="${color}" />`;
        } else {
            const largeArc = end - angle > Math.PI ? 1 : 0;
            const x1 = centerX + radius * Math.cos(angle);
            const y1 = centerY + radius * Math.sin(angle);
            const x2 = centerX + radius * Math.cos(end);
            const y2 = centerY + radius * Math.sin(end);
            svg += `<path d="M ${centerX} ${centerY} L ${chartNumber(x1)} ${chartNumber(
                y1,
            )} A ${radius} ${radius} 0 ${largeArc} 1 ${chartNumber(x2)} ${chartNumber(
                y2,
            )} Z" fill="${color}" stroke="#0d1117" />`;
            if (share >= 0.08) {
                const middle = angle + (end - angle) / 2;
                const labelX = centerX + radius * 0.65 * Math.cos(middle);
                const labelY = centerY + radius * 0.65 * Math.sin(middle);
                svg += `<text x="${chartNumber(labelX)}" y="${chartNumber(
                    labelY + 3,
                )}" text-anchor="middle" fill="#0d1117" font-size="10" font-weight="600">${Math.round(
                    share * 100,
                )}%</text>`;
            }
        }
        angle = end;
        const legendY = 24 + legendRow * 18;
        legendRow += 1;
        svg += `<rect x="320" y="${legendY - 9}" width="9" height="9" rx="2" fill="${color}" /><text x="334" y="${legendY}" fill="#c9d1d9" font-size="10">${chartText(
            point.category,
            28,
        )} · ${Math.round(share * 100)}%</text>`;
    });

    return wrapChartSvg(svg, height, chartDescription(config));
}

function renderCellChart(
    result: QueryResult,
    config: CellChartConfig | null | undefined,
    error?: string,
    isChartVisible?: boolean,
): string {
    // An unknown chart type kept by import sanitization (written by a later
    // build) renders nothing here, as in the app, instead of as a bar chart.
    if (!config || isChartVisible === false || error || !canRenderChart(result)) return '';
    if (!isKnownChartType(config.type)) return '';
    const data = transformResultToChartData(result, config);
    if (data.length === 0) return '';
    const svg =
        config.type === 'pie' ? renderPieChart(data, config) : renderCartesianChart(data, config);
    return svg ? `<div class="cell-chart">${svg}</div>` : '';
}

const CSS = `
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 900px; margin: 0 auto; padding: 2rem; background: #0d1117; color: #c9d1d9; }
  h1 { color: #f0f6fc; border-bottom: 1px solid #21262d; padding-bottom: .5rem; }
  h2 { color: #f0f6fc; margin-top: 2rem; }
  h3 { color: #e6edf3; }
  .markdown-cell { margin: 1rem 0; padding: 1rem; background: #161b22; border-radius: 8px; border: 1px solid #21262d; }
  .markdown-cell p { margin: .5rem 0; line-height: 1.6; }
  .markdown-cell code { background: #1f2937; padding: 2px 6px; border-radius: 4px; font-size: .85em; }
  .markdown-cell pre { background: #1f2937; padding: .75rem 1rem; border-radius: 4px; overflow-x: auto; }
  .markdown-cell pre code { background: none; padding: 0; }
  .markdown-cell blockquote { border-left: 3px solid #3b82f6; padding-left: .75rem; color: #8b949e; font-style: italic; }
  .scalar-null { color: #8b949e; font-style: italic; font-family: monospace; font-size: .9em; }
  .scalar-outdated { color: #d29922; font-size: .8em; }
  .scalar-placeholder { background: #21262d; color: #f0883e; padding: 1px 6px; border-radius: 4px; font-family: monospace; font-size: .85em; }
  .sql-cell { margin: 1rem 0; border: 1px solid #21262d; border-radius: 8px; overflow: hidden; }
  .cell-header { background: #161b22; padding: .5rem 1rem; font-size: .75rem; color: #8b949e; font-weight: 600; text-transform: uppercase; border-bottom: 1px solid #21262d; }
  .sql-code { background: #0d1117; padding: 1rem; margin: 0; font-size: .85rem; overflow-x: auto; color: #79c0ff; }
  .cell-meta { padding: .4rem 1rem; font-size: .75rem; color: #8b949e; background: #161b22; border-top: 1px solid #21262d; }
  .cell-error { padding: .75rem 1rem; background: #3d1114; color: #f85149; font-size: .85rem; border-top: 1px solid #48211d; }
  .cell-chart { padding: 1rem 1rem .25rem; background: #0d1117; border-top: 1px solid #21262d; }
  .cell-chart svg { display: block; width: 100%; height: auto; }
  .result-table { width: 100%; border-collapse: collapse; font-size: .8rem; }
  .result-table th { background: #161b22; padding: .4rem .75rem; text-align: left; border: 1px solid #21262d; color: #8b949e; font-weight: 600; }
  .result-table td { padding: .4rem .75rem; border: 1px solid #21262d; }
  .result-table em { color: #8b949e; }
  .result-table tr:nth-child(even) { background: #161b2210; }
  ul { padding-left: 1.5rem; }
  li { margin: .25rem 0; }
  hr { border: none; border-top: 1px solid #21262d; margin: 1.5rem 0; }
  strong { color: #f0f6fc; }
`;

export function exportNotebookToHtml(title: string, cells: NotebookCell[]): string {
    let body = '';
    cells.forEach((cell, index) => {
        if (cell.type === 'markdown') {
            body += renderMarkdownCell(cell.content, cells);
        } else {
            body += renderSqlCell(cell, index);
        }
    });

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)}</title>
  <style>${CSS}</style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  ${body}
  <footer style="margin-top:3rem;padding-top:1rem;border-top:1px solid #21262d;font-size:.75rem;color:#484f58;">
    Exported from Tabularis Notebook
  </footer>
</body>
</html>`;
}
