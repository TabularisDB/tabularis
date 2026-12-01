/**
 * ER diagram image export (SVG / PNG).
 *
 * The text exports (Mermaid, DBML, Markdown) are generated from the node and
 * edge data, but an image export must capture the rendered diagram. These
 * helpers compute the flow-coordinate bounds of every node (so the export
 * contains the whole diagram, not only the visible viewport) and render the
 * React Flow container through `html-to-image` with the viewport temporarily
 * translated to those bounds.
 */

import {toBlob, toSvg} from 'html-to-image';
import type {Node} from '@xyflow/react';

export type DiagramImageFormat = 'svg' | 'png';

export interface DiagramExportBounds {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** Empty margin around the outermost nodes so edges and node borders are not clipped. */
export const IMAGE_EXPORT_PADDING = 40;

/** PNG is rendered at 2x scale for sharp text (per the export issue). */
export const PNG_EXPORT_PIXEL_RATIO = 2;

// Fallback node size when xyflow has not measured a node yet. Mirrors the
// minimum table node size (min-w-[220px] plus header and a couple of rows).
const FALLBACK_NODE_SIZE = {width: 220, height: 100};

/**
 * Compute the flow-coordinate rectangle covering every node plus padding.
 *
 * @param nodes - All diagram nodes (measured dimensions are used when
 * available, so the bounds match the rendered sizes even for wide tables)
 * @returns The padded bounds, or null when there are no nodes
 */
export function computeDiagramExportBounds(nodes: Node[]): DiagramExportBounds | null {
    if (nodes.length === 0) return null;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const node of nodes) {
        const width = node.measured?.width ?? FALLBACK_NODE_SIZE.width;
        const height = node.measured?.height ?? FALLBACK_NODE_SIZE.height;
        const {x, y} = node.position;

        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x + width);
        maxY = Math.max(maxY, y + height);
    }

    return {
        x: minX - IMAGE_EXPORT_PADDING,
        y: minY - IMAGE_EXPORT_PADDING,
        width: maxX - minX + 2 * IMAGE_EXPORT_PADDING,
        height: maxY - minY + 2 * IMAGE_EXPORT_PADDING,
    };
}

export interface DiagramImageExportOptions {
    /** The `.react-flow` root element (the capture source). */
    flowElement: HTMLElement;
    bounds: DiagramExportBounds;
    /** Theme background color, so the image matches the current theme. */
    background: string;
    format: DiagramImageFormat;
}

function decodeDataUrlBytes(dataUrl: string): Uint8Array {
    const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

/**
 * Render the diagram as SVG or PNG bytes.
 *
 * The viewport transform is temporarily set to `translate(-x, -y)` at scale 1
 * and restored afterwards; the container size is overridden for the capture
 * so the output covers exactly the computed bounds.
 */
export async function exportDiagramImage(options: DiagramImageExportOptions): Promise<Uint8Array> {
    const {flowElement, bounds, background, format} = options;
    const viewport = flowElement.querySelector<HTMLElement>('.react-flow__viewport');
    if (!viewport) {
        throw new Error('React Flow viewport element not found');
    }

    const previousTransform = viewport.style.transform;
    const {x, y, width, height} = bounds;
    const captureOptions = {
        width,
        height,
        backgroundColor: background,
        pixelRatio: format === 'png' ? PNG_EXPORT_PIXEL_RATIO : 1,
        style: {width: `${width}px`, height: `${height}px`},
    };

    try {
        viewport.style.transform = `translate(${-x}px, ${-y}px)`;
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
