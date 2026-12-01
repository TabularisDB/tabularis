import {describe, it, expect} from 'vitest';
import {
    computeDiagramExportBounds,
    IMAGE_EXPORT_PADDING,
    PNG_EXPORT_PIXEL_RATIO,
} from '@/utils/schemaDiagramImageExport';

describe('schemaDiagramImageExport', () => {
    describe('computeDiagramExportBounds', () => {
        it('should return null when there are no node rectangles', () => {
            expect(computeDiagramExportBounds([])).toBeNull();
        });

        it('should cover every node rectangle plus padding', () => {
            const bounds = computeDiagramExportBounds([
                {x: 0, y: 0, width: 200, height: 100},
                {x: 500, y: 400, width: 220, height: 80},
            ]);
            expect(bounds).toEqual({
                x: -IMAGE_EXPORT_PADDING,
                y: -IMAGE_EXPORT_PADDING,
                width: 720 + 2 * IMAGE_EXPORT_PADDING,
                height: 480 + 2 * IMAGE_EXPORT_PADDING,
            });
        });

        it('should use the real rendered heights, not a fixed fallback', () => {
            // A table with 40 columns is far taller than the ~100px estimate
            // the layout data would suggest; the measured rect must win.
            const tall = {x: 10, y: 10, width: 260, height: 1200};
            const bounds = computeDiagramExportBounds([tall]);
            expect(bounds!.height).toBe(1200 + 2 * IMAGE_EXPORT_PADDING);
        });

        it('should include nodes placed at negative coordinates', () => {
            const bounds = computeDiagramExportBounds([
                {x: -300, y: -200, width: 100, height: 50},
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
