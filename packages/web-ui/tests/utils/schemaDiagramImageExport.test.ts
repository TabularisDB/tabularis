import {describe, it, expect} from 'vitest';
import type {Node} from '@xyflow/react';
import {
    computeDiagramExportBounds,
    IMAGE_EXPORT_PADDING,
    PNG_EXPORT_PIXEL_RATIO,
} from '@/utils/schemaDiagramImageExport';

const makeNode = (id: string, x: number, y: number, measured?: {width: number; height: number}) =>
    ({id, position: {x, y}, ...(measured ? {measured} : {})}) as unknown as Node;

describe('schemaDiagramImageExport', () => {
    describe('computeDiagramExportBounds', () => {
        it('should return null when there are no nodes', () => {
            expect(computeDiagramExportBounds([])).toBeNull();
        });

        it('should cover every node plus padding', () => {
            const bounds = computeDiagramExportBounds([
                makeNode('a', 0, 0, {width: 200, height: 100}),
                makeNode('b', 500, 400, {width: 220, height: 80}),
            ]);
            expect(bounds).toEqual({
                x: 0 - IMAGE_EXPORT_PADDING,
                y: 0 - IMAGE_EXPORT_PADDING,
                width: 720 + 2 * IMAGE_EXPORT_PADDING,
                height: 480 + 2 * IMAGE_EXPORT_PADDING,
            });
        });

        it('should use the fallback node size when a node has not been measured', () => {
            const bounds = computeDiagramExportBounds([makeNode('a', 10, 20)]);
            expect(bounds).not.toBeNull();
            expect(bounds!.width).toBeGreaterThan(IMAGE_EXPORT_PADDING);
            expect(bounds!.height).toBeGreaterThan(IMAGE_EXPORT_PADDING);
        });

        it('should include nodes placed at negative coordinates', () => {
            const bounds = computeDiagramExportBounds([
                makeNode('a', -300, -200, {width: 100, height: 50}),
            ]);
            expect(bounds!.x).toBe(-300 - IMAGE_EXPORT_PADDING);
            expect(bounds!.y).toBe(-200 - IMAGE_EXPORT_PADDING);
        });
    });

    describe('export constants', () => {
        it('should render PNG at 2x for sharp text', () => {
            expect(PNG_EXPORT_PIXEL_RATIO).toBe(2);
        });
    });
});
