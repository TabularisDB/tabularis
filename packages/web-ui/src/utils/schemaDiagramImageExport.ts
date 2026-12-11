/**
 * ER diagram image export (SVG / PNG).
 *
 * The text exports (Mermaid, DBML, Markdown) are generated from the node and
 * edge data, but an image export must capture the rendered diagram. These
 * helpers measure the rendered node elements (so the bounds match the real
 * table sizes, which the layout data never carries) and render the React Flow
 * container through `html-to-image` with the viewport temporarily translated
 * to those bounds. MiniMap, Controls and attribution panels are filtered out
 * of the capture.
 */

import {toBlob, toSvg} from 'html-to-image';

export type DiagramImageFormat = 'svg' | 'png';

export interface Rect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export type DiagramExportBounds = Rect;

/** Empty margin around the outermost nodes so edges and node borders are not clipped. */
export const IMAGE_EXPORT_PADDING = 40;

/** PNG is rendered at 2x scale for sharp text (per the export issue). */
export const PNG_EXPORT_PIXEL_RATIO = 2;

/**
 * Compute the padded bounds covering the given node rectangles.
 *
 * @param rects - Node rectangles in flow coordinates (from the rendered DOM)
 * @returns The padded bounds, or null when there are no rectangles
 */
export function computeDiagramExportBounds(rects: Rect[]): DiagramExportBounds | null {
    if (rects.length === 0) return null;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const rect of rects) {
        minX = Math.min(minX, rect.x);
        minY = Math.min(minY, rect.y);
        maxX = Math.max(maxX, rect.x + rect.width);
        maxY = Math.max(maxY, rect.y + rect.height);
    }

    return {
        x: minX - IMAGE_EXPORT_PADDING,
        y: minY - IMAGE_EXPORT_PADDING,
        width: maxX - minX + 2 * IMAGE_EXPORT_PADDING,
        height: maxY - minY + 2 * IMAGE_EXPORT_PADDING,
    };
}

/** React Flow panels that must not be baked into the exported image. */
function isReactFlowPanel(element: HTMLElement): boolean {
    const classes = element.classList;
    return (
        classes.contains('react-flow__minimap') ||
        classes.contains('react-flow__controls') ||
        classes.contains('react-flow__panel')
    );
}

/**
 * Whether a DOM node must be dropped from the exported image.
 *
 * `html-to-image` walks every child node, including text nodes inside node
 * labels; those have no `classList`, so they are always kept.
 */
export function isExcludedFromCapture(node: Node): boolean {
    if (node.nodeType !== Node.ELEMENT_NODE) {
        return false;
    }
    return isReactFlowPanel(node as HTMLElement);
}

export interface DiagramImageExportOptions {
    /** The `.react-flow` root element (the capture source). */
    flowElement: HTMLElement;
    /** Theme background color, so the image matches the current theme. */
    background: string;
    format: DiagramImageFormat;
}

function decodeDataUrlBytes(dataUrl: string): Uint8Array {
    const payload = dataUrl.slice(dataUrl.indexOf(',') + 1);
    // html-to-image returns a percent-encoded XML payload for SVG data URLs
    // (data:image/svg+xml;charset=utf-8,...) and base64 for raster formats.
    if (dataUrl.startsWith('data:image/svg+xml')) {
        return new TextEncoder().encode(decodeURIComponent(payload));
    }
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

/**
 * Render the diagram as SVG or PNG bytes.
 *
 * The caller must ensure the diagram currently shows every node that should
 * be exported. The viewport transform is temporarily reset (so node bounding
 * rectangles can be read in flow coordinates) and then translated to the
 * measured bounds for the capture; the original transform is restored
 * afterwards. Panels (MiniMap, Controls, attribution) are excluded.
 */
export async function exportDiagramImage(options: DiagramImageExportOptions): Promise<Uint8Array> {
    const {flowElement, background, format} = options;
    const viewport = flowElement.querySelector<HTMLElement>('.react-flow__viewport');
    const nodeElements = viewport?.querySelectorAll<HTMLElement>('.react-flow__node');
    if (!viewport || !nodeElements || nodeElements.length === 0) {
        throw new Error('React Flow viewport element not found');
    }

    const previousTransform = viewport.style.transform;
    try {
        // Reset the transform so node rectangles are read in flow coordinates,
        // then force a synchronous layout before measuring.
        viewport.style.transform = 'translate(0px, 0px) scale(1)';
        void viewport.offsetWidth;

        const viewportRect = viewport.getBoundingClientRect();
        const rects: Rect[] = [];
        for (const element of nodeElements) {
            const rect = element.getBoundingClientRect();
            rects.push({
                x: rect.left - viewportRect.left,
                y: rect.top - viewportRect.top,
                width: rect.width,
                height: rect.height,
            });
        }
        const bounds = computeDiagramExportBounds(rects);
        if (!bounds) {
            throw new Error('No diagram nodes to export');
        }

        viewport.style.transform = `translate(${-bounds.x}px, ${-bounds.y}px)`;
        const captureOptions = {
            width: bounds.width,
            height: bounds.height,
            backgroundColor: background,
            pixelRatio: format === 'png' ? PNG_EXPORT_PIXEL_RATIO : 1,
            // html-to-image drops a node only when the filter returns false,
            // so the exclusion predicate must be negated here: ordinary
            // elements, the viewport and text nodes are kept, panels are not.
            filter: (node: Node): boolean => !isExcludedFromCapture(node),
            style: {width: `${bounds.width}px`, height: `${bounds.height}px`},
        };

        if (format === 'svg') {
            const dataUrl = await toSvg(flowElement, captureOptions);
            return decodeDataUrlBytes(dataUrl);
        }
        const blob = await toBlob(flowElement, captureOptions);
        if (!blob) {
            throw new Error('PNG export produced no data');
        }
        return new Uint8Array(await blob.arrayBuffer());
    } finally {
        viewport.style.transform = previousTransform;
    }
}
