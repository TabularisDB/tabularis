import {memo} from 'react';
import {useTheme} from '@/hooks/useTheme';
import type {MapPoint} from '@/utils/resultMap';

interface ResultMapShapesProps {
    points: readonly MapPoint[];
    active: number | null;
}

/** The lines and polygons of the result map. Memoized: panning and zooming only move the viewBox. */
export const ResultMapShapes = memo(function ResultMapShapes({
    points,
    active,
}: ResultMapShapesProps) {
    const {colors} = useTheme().currentTheme;
    const shapes = points.flatMap(({shape}, index) => (shape ? [{...shape, index}] : []));
    // Lines over polygons, and the selected shape over both.
    const layer = (shape: (typeof shapes)[number]) =>
        shape.index === active ? 2 : shape.kind === 'LineString' ? 1 : 0;
    return shapes
        .sort((a, b) => layer(a) - layer(b))
        .map(({index, kind, path}) => (
            <path
                key={index}
                d={path}
                fill={kind === 'Polygon' ? colors.accent.primary : 'none'}
                fillOpacity={0.25}
                // Leaves the holes open, whichever way the rings run.
                fillRule="evenodd"
                stroke={index === active ? colors.text.primary : colors.accent.primary}
                strokeWidth={index === active ? 3 : 1.5}
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
            />
        ));
});
