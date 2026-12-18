import {Symbols} from 'recharts';
import {AREA_FILL_OPACITY, type ChartSeriesShape, type ResultChartType} from '@/utils/resultChart';

interface SeriesKeyProps {
    type: ResultChartType;
    color: string;
    dash?: string;
    /** Marker shape of a scatter series; a circle when not given. */
    shape?: ChartSeriesShape;
}

/**
 * Colour key that mirrors the mark: a block for bars and pie slices, a stroke
 * for lines, a stroke over a light fill for areas, the marker for scatter plots.
 */
export function SeriesKey({type, color, dash, shape = 'circle'}: SeriesKeyProps) {
    return (
        <svg width={14} height={10} viewBox="0 0 14 10" aria-hidden="true" className="shrink-0">
            {type === 'line' ? (
                <line
                    x1={1}
                    y1={5}
                    x2={13}
                    y2={5}
                    stroke={color}
                    strokeWidth={2}
                    strokeDasharray={dash}
                    strokeLinecap="round"
                />
            ) : type === 'area' ? (
                <>
                    <rect
                        x={1}
                        y={3}
                        width={12}
                        height={7}
                        fill={color}
                        opacity={AREA_FILL_OPACITY}
                    />
                    <line
                        x1={1}
                        y1={3}
                        x2={13}
                        y2={3}
                        stroke={color}
                        strokeWidth={2}
                        strokeDasharray={dash}
                        strokeLinecap="round"
                    />
                </>
            ) : type === 'scatter' ? (
                <Symbols cx={7} cy={5} type={shape} size={40} fill={color} />
            ) : (
                <rect x={3} y={1} width={8} height={8} rx={2} fill={color} />
            )}
        </svg>
    );
}
