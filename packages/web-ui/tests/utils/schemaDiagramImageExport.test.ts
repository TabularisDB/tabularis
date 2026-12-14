import {describe, it, expect, vi} from 'vitest';
import {toSvg} from 'html-to-image';
import {
    computeDiagramExportBounds,
    exportDiagramImage,
    IMAGE_EXPORT_PADDING,
    isExcludedFromCapture,
    PNG_EXPORT_PIXEL_RATIO,
} from '@/utils/schemaDiagramImageExport';

vi.mock('html-to-image', () => ({
    toBlob: vi.fn(),
    toSvg: vi.fn(),
}));

describe('isExcludedFromCapture', () => {
    it('should keep text nodes inside node labels (no classList)', () => {
        // html-to-image walks child nodes, including the text of a table
        // label; a text node must not reach the React Flow panel check.
        const textNode = document.createTextNode('customers');
        expect(isExcludedFromCapture(textNode)).toBe(false);
    });

    it('should keep elements that are not React Flow panels', () => {
        const label = document.createElement('span');
        label.textContent = 'customers';
        expect(isExcludedFromCapture(label)).toBe(false);
    });

    it('should drop minimap, controls and panel elements', () => {
        for (const className of [
            'react-flow__minimap',
            'react-flow__controls',
            'react-flow__panel',
        ]) {
            const panel = document.createElement('div');
            panel.className = className;
            expect(isExcludedFromCapture(panel)).toBe(true);
        }
    });
});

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
            const bounds = computeDiagramExportBounds([{x: -300, y: -200, width: 100, height: 50}]);
            expect(bounds!.x).toBe(-300 - IMAGE_EXPORT_PADDING);
            expect(bounds!.y).toBe(-200 - IMAGE_EXPORT_PADDING);
        });
    });

    describe('export constants', () => {
        it('should render PNG at 2x for sharp text', () => {
            expect(PNG_EXPORT_PIXEL_RATIO).toBe(2);
        });
    });

    describe('exportDiagramImage', () => {
        it('should pass a filter that keeps the viewport and text nodes but drops panels', async () => {
            // html-to-image keeps nodes whose filter returns true; passing
            // the exclusion predicate directly would skip the viewport and
            // bake the panels into the image.
            const flow = document.createElement('div');
            const viewport = document.createElement('div');
            viewport.className = 'react-flow__viewport';
            const node = document.createElement('div');
            node.className = 'react-flow__node';
            node.textContent = 'customers';
            const controls = document.createElement('div');
            controls.className = 'react-flow__controls';
            viewport.appendChild(node);
            flow.append(viewport, controls);
            document.body.appendChild(flow);

            vi.mocked(toSvg).mockResolvedValue(
                'data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns=%22x%22/%3E',
            );

            const bytes = await exportDiagramImage({
                flowElement: flow,
                background: '#ffffff',
                format: 'svg',
            });
            expect(bytes.length).toBeGreaterThan(0);
            expect(toSvg).toHaveBeenCalled();
            const captureOptions = vi.mocked(toSvg).mock.calls[0][1] as unknown as {
                filter: (node: Node) => boolean;
            };
            expect(captureOptions.filter(viewport)).toBe(true);
            expect(captureOptions.filter(node.firstChild!)).toBe(true);
            expect(captureOptions.filter(controls)).toBe(false);
        });
    });
});
