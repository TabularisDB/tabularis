import {useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode} from 'react';
import type {KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent} from 'react';
import {useTranslation} from 'react-i18next';
import clsx from 'clsx';
import {Download, Expand, MapPin, Minus, Plus} from 'lucide-react';
import {ResultMapExportModal} from '@/components/modals/ResultMapExportModal';
import {Select} from '@/components/ui/Select';
import {useMaskedColumns} from '@/hooks/useMaskedColumns';
import {useTheme} from '@/hooks/useTheme';
import {getChartColumnLabels} from '@/utils/resultChart';
import {
    MAX_MAP_ROWS,
    WORLD_HEIGHT,
    WORLD_WIDTH,
    buildResultMap,
    clampMapView,
    countSkipped,
    fitMapView,
    getCoordinateColumns,
    guessMapColumns,
    isCoordinateName,
    isValidMapColumns,
    remapMapColumns,
    mapZoomLevel,
    nameMapColumns,
    nearestMapPoint,
    panMapView,
    revealPoint,
    setMapColumn,
    stepMapPoint,
    zoomMapView,
    type MapColumns,
    type MapPoint,
    type MapStep,
    type MapView,
} from '@/utils/resultMap';
import {MAX_MAP_VERTICES, buildGeometryMap, getGeometryColumns} from '@/utils/resultMapGeometry';
import {WORLD_LAND_PATH} from '@/utils/worldLand';
import type {QueryResult} from '@/types/editor';
import {ResultMapShapes} from './ResultMapShapes';

export interface ResultMapProps {
    result: QueryResult;
    /** The columns the user picked, a pair or a geometry; null means "guess them". */
    columns: MapColumns | null;
    onColumnsChange: (columns: MapColumns) => void;
    /** Opens the grid on this record (zero-based row of `result.rows`). */
    onShowRow: (rowIndex: number) => void;
    /** Switches the panel back to the grid (offered from the empty states). */
    onShowGrid?: () => void;
    /** A refresh is running: keep the map, dimmed, instead of blanking it. */
    isRefreshing?: boolean;
    /** Table and connection of the result, for the column masking overrides. */
    tableName?: string | null;
    connectionId?: string | null;
}

/** The value of the "Plot" picker for a latitude and longitude pair. */
const PAIR = 'pair';
const FOCUS_RING =
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';
/** Marker radius on screen, whatever the zoom. */
const MARKER_PX = 5;
/** Most "Show row" buttons listed for one marker. */
const MAX_LISTED_ROWS = 50;
/** Clicking within this many pixels of a marker picks it. */
const HIT_PX = 10;

function formatCoordinate(value: number): string {
    return String(Number(value.toFixed(6)));
}

function MapMessage({title, hint, children}: {title: string; hint?: string; children?: ReactNode}) {
    return (
        <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-2 px-6 text-center">
            <MapPin size={28} aria-hidden="true" className="text-muted" />
            <p className="text-sm font-medium text-secondary">{title}</p>
            {hint && <p className="text-xs text-muted max-w-sm">{hint}</p>}
            {children}
        </div>
    );
}

/**
 * Read-only map of a result's latitude and longitude columns (#1863) or of one
 * geometry column (#2017), drawn over a bundled outline.
 */
export function ResultMap({
    result,
    columns,
    onColumnsChange,
    onShowRow,
    onShowGrid,
    isRefreshing = false,
    tableName,
    connectionId,
}: ResultMapProps) {
    const {t, i18n} = useTranslation();
    const locale = i18n?.language || 'en';
    const {currentTheme} = useTheme();
    const colors = currentTheme.colors;
    const masked = useMaskedColumns(result.columns, tableName, connectionId);
    const labels = useMemo(() => getChartColumnLabels(result.columns), [result.columns]);
    const candidates = useMemo(() => getCoordinateColumns(result, masked), [result, masked]);
    const geometryColumns = useMemo(() => getGeometryColumns(result, masked), [result, masked]);
    const picked = useMemo(
        () => (columns ? remapMapColumns(columns, result.columns) : null),
        [columns, result.columns],
    );
    const effective = useMemo<MapColumns | null>(() => {
        if (isValidMapColumns(picked, candidates)) return picked;
        const gone = picked?.geometry !== undefined && !geometryColumns.includes(picked.geometry);
        if (picked && !gone && (picked.lat < 0 || picked.lon < 0)) return null;
        return guessMapColumns(result.columns, candidates);
    }, [picked, candidates, geometryColumns, result.columns]);
    // A picked geometry column wins; without any pick it is the fallback when no pair is obvious.
    const geometryColumn = useMemo(() => {
        if (effective) return null;
        if (picked?.geometry !== undefined && geometryColumns.includes(picked.geometry)) {
            return picked.geometry;
        }
        // The user chose a pair and still has to pick a column.
        if (picked && picked.geometry === undefined && candidates.length >= 2) return null;
        return geometryColumns[0] ?? null;
    }, [effective, picked, candidates, geometryColumns]);
    const assumeWgs84 = geometryColumn === picked?.geometry && picked?.wgs84 === true;
    // The pickers show the plotted pair; a half-picked one stays until the other axis is chosen.
    const shownColumns = effective ?? picked;
    const data = useMemo(
        () => (effective ? buildResultMap(result, effective) : null),
        [result, effective],
    );
    const shapes = useMemo(
        () =>
            geometryColumn === null ? null : buildGeometryMap(result, geometryColumn, assumeWgs84),
        [result, geometryColumn, assumeWgs84],
    );
    const shown = shapes ?? data;
    const points = useMemo(() => shown?.points ?? [], [shown]);

    const latId = useId();
    const lonId = useId();
    const plotId = useId();
    const hintId = useId();
    const detailsId = useId();
    const fmt = useMemo(() => new Intl.NumberFormat(locale), [locale]);

    // Start (and restart, after the columns or the rows change) zoomed to the points.
    // Pan and zoom are kept until then.
    const [view, setView] = useState<MapView>(() => fitMapView(points));
    const [active, setActive] = useState<number | null>(null);
    const [fittedPoints, setFittedPoints] = useState(points);
    if (fittedPoints !== points) {
        setFittedPoints(points);
        setView(fitMapView(points));
        setActive(null);
    }
    const [exporting, setExporting] = useState(false);
    // Without a plottable pair the dialog is gone; picking one later must not reopen it.
    if (exporting && !data) setExporting(false);
    const stageRef = useRef<HTMLDivElement>(null);
    const detailsRef = useRef<HTMLDivElement>(null);
    const [size, setSize] = useState({width: 0, height: 0});

    // The observer reports the stage's first size too, so nothing is measured here directly.
    useEffect(() => {
        const stage = stageRef.current;
        if (!stage || typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(() =>
            setSize({width: stage.clientWidth, height: stage.clientHeight}),
        );
        observer.observe(stage);
        return () => observer.disconnect();
    }, [shown]);

    // Pixels per world unit as drawn (the world is letterboxed to fit), and the letterbox offset.
    const geometry = useMemo(() => {
        const width = size.width || 800;
        const height = size.height || 400;
        const scale = Math.min(width / view.width, height / view.height);
        return {
            scale,
            offsetX: (width - view.width * scale) / 2,
            offsetY: (height - view.height * scale) / 2,
        };
    }, [size, view]);
    const unit = 1 / geometry.scale;
    // For the wheel listener, which is only attached once per map.
    const geometryRef = useRef(geometry);
    useEffect(() => {
        geometryRef.current = geometry;
    }, [geometry]);

    const toWorld = useCallback(
        (clientX: number, clientY: number) => {
            const rect = stageRef.current?.getBoundingClientRect();
            if (!rect) return {x: view.x, y: view.y};
            return {
                x: view.x + (clientX - rect.left - geometry.offsetX) / geometry.scale,
                y: view.y + (clientY - rect.top - geometry.offsetY) / geometry.scale,
            };
        },
        [view, geometry],
    );

    const fit = useCallback(() => setView(fitMapView(points)), [points]);
    const zoom = useCallback((factor: number) => setView((v) => zoomMapView(v, factor)), []);

    const select = useCallback(
        (index: number | null) => {
            setActive(index);
            if (index !== null && points[index]) setView((v) => revealPoint(v, points[index]));
        },
        [points],
    );

    // Wheel zoom needs a non-passive listener to keep the page from scrolling.
    useEffect(() => {
        const stage = stageRef.current;
        if (!stage) return;
        const onWheel = (event: WheelEvent) => {
            event.preventDefault();
            const rect = stage.getBoundingClientRect();
            // The point under the cursor, as a fraction of the drawn map (not of the
            // letterboxed stage), stays put.
            const {offsetX, offsetY} = geometryRef.current;
            const fraction = (from: number, offset: number, length: number) => {
                const drawn = length - 2 * offset;
                return drawn > 0 ? Math.min(Math.max((from - offset) / drawn, 0), 1) : 0.5;
            };
            const fx = fraction(event.clientX - rect.left, offsetX, rect.width);
            const fy = fraction(event.clientY - rect.top, offsetY, rect.height);
            setView((v) => zoomMapView(v, event.deltaY < 0 ? 1.25 : 0.8, fx, fy));
        };
        stage.addEventListener('wheel', onWheel, {passive: false});
        return () => stage.removeEventListener('wheel', onWheel);
    }, [shown]);

    const drag = useRef<{x: number; y: number; moved: boolean} | null>(null);
    const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
        drag.current = {x: event.clientX, y: event.clientY, moved: false};
        event.currentTarget.setPointerCapture?.(event.pointerId);
    };
    const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
        const d = drag.current;
        if (!d) return;
        const dx = event.clientX - d.x;
        const dy = event.clientY - d.y;
        if (!d.moved && Math.hypot(dx, dy) < 4) return;
        d.moved = true;
        d.x = event.clientX;
        d.y = event.clientY;
        setView((v) => clampMapView({...v, x: v.x - dx * unit, y: v.y - dy * unit}));
    };
    const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
        const d = drag.current;
        drag.current = null;
        if (!d || d.moved) return;
        const world = toWorld(event.clientX, event.clientY);
        select(nearestMapPoint(points, world.x, world.y, HIT_PX * unit));
        stageRef.current?.focus({preventScroll: true});
    };

    const step = (kind: MapStep) => select(stepMapPoint(points.length, active, kind));
    const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        const {key, shiftKey} = event;
        const pan = (dx: number, dy: number) => setView((v) => panMapView(v, dx, dy));
        const handled = (() => {
            if (shiftKey && key.startsWith('Arrow')) {
                if (key === 'ArrowLeft') pan(-0.25, 0);
                else if (key === 'ArrowRight') pan(0.25, 0);
                else if (key === 'ArrowUp') pan(0, -0.25);
                else pan(0, 0.25);
                return true;
            }
            switch (key) {
                case 'ArrowRight':
                case 'ArrowDown':
                    step('next');
                    return true;
                case 'ArrowLeft':
                case 'ArrowUp':
                    step('previous');
                    return true;
                case 'Home':
                    step('first');
                    return true;
                case 'End':
                    step('last');
                    return true;
                case '+':
                case '=':
                    zoom(1.5);
                    return true;
                case '-':
                case '_':
                    zoom(1 / 1.5);
                    return true;
                case '0':
                    fit();
                    return true;
                case 'Escape':
                    if (active === null) return false;
                    setActive(null);
                    return true;
                case 'Enter':
                case ' ':
                    if (active === null) return false;
                    detailsRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
                    return true;
                default:
                    return false;
            }
        })();
        if (handled) event.preventDefault();
    };

    if (result.rows.length === 0) {
        return <MapMessage title={t('editor.resultMap.emptyNoRowsTitle')} />;
    }

    const pickGeometry = (geometry: number, wgs84 = false) =>
        onColumnsChange(
            nameMapColumns({lat: -1, lon: -1, geometry, ...(wgs84 && {wgs84})}, result.columns),
        );
    const plotPicker = geometryColumns.length > 0 && (
        <div className="flex items-center gap-1.5">
            <label htmlFor={plotId} className="text-muted font-medium">
                {t('editor.resultMap.plot')}
            </label>
            <Select
                id={plotId}
                ariaLabel={t('editor.resultMap.plot')}
                variant="micro"
                value={geometryColumn === null ? PAIR : String(geometryColumn)}
                onChange={(value) =>
                    value === PAIR
                        ? onColumnsChange(
                              nameMapColumns(
                                  guessMapColumns(result.columns, candidates) ?? {
                                      lat: -1,
                                      lon: -1,
                                  },
                                  result.columns,
                              ),
                          )
                        : pickGeometry(Number(value))
                }
                options={[
                    ...(candidates.length >= 2 ? [PAIR] : []),
                    ...geometryColumns.map(String),
                ]}
                labels={{
                    [PAIR]: t('editor.resultMap.plotPair'),
                    ...Object.fromEntries(geometryColumns.map((c) => [String(c), labels[c]])),
                }}
                className="max-w-[180px]"
            />
        </div>
    );
    const pickers = candidates.length >= 2 && geometryColumn === null && (
        <div className="flex items-center gap-3 flex-wrap">
            {(
                [
                    ['lat', latId, 'editor.resultMap.latitude'],
                    ['lon', lonId, 'editor.resultMap.longitude'],
                ] as const
            ).map(([axis, id, labelKey]) => (
                <div key={axis} className="flex items-center gap-1.5">
                    <label htmlFor={id} className="text-muted font-medium">
                        {t(labelKey)}
                    </label>
                    <Select
                        id={id}
                        ariaLabel={t(labelKey)}
                        variant="micro"
                        value={
                            shownColumns && shownColumns[axis] >= 0
                                ? String(shownColumns[axis])
                                : ''
                        }
                        placeholder={t('editor.resultMap.pickColumn')}
                        onChange={(value) =>
                            onColumnsChange(
                                nameMapColumns(
                                    setMapColumn(shownColumns, axis, Number(value)),
                                    result.columns,
                                ),
                            )
                        }
                        options={candidates.map(String)}
                        labels={Object.fromEntries(candidates.map((c) => [String(c), labels[c]]))}
                        className="max-w-[180px]"
                    />
                </div>
            ))}
        </div>
    );

    const maskedCoordinate = result.columns.some(
        (name, index) => masked.has(index) && isCoordinateName(name),
    );
    const emptyState = (() => {
        if (shapes) {
            if (shapes.plotted > 0) return null;
            return shapes.skipped.unconfirmed > 0
                ? {
                      title: 'editor.resultMap.emptyUnconfirmedTitle',
                      hint: 'editor.resultMap.emptyUnconfirmedHint',
                  }
                : {
                      title: 'editor.resultMap.emptyNoShapesTitle',
                      hint: 'editor.resultMap.emptyNoShapesHint',
                  };
        }
        if (candidates.length < 2) {
            return maskedCoordinate
                ? {
                      title: 'editor.resultMap.emptyMaskedTitle',
                      hint: 'editor.resultMap.emptyMaskedHint',
                  }
                : {
                      title: 'editor.resultMap.emptyNoColumnsTitle',
                      hint: 'editor.resultMap.emptyNoColumnsHint',
                  };
        }
        if (!effective) {
            return {
                title: 'editor.resultMap.emptyPickTitle',
                hint: 'editor.resultMap.emptyPickHint',
            };
        }
        if (data && data.plotted === 0) {
            return {
                title: 'editor.resultMap.emptyNoPointsTitle',
                hint: 'editor.resultMap.emptyNoPointsHint',
            };
        }
        return null;
    })();

    const skippedDetail = (() => {
        if (data) return t('editor.resultMap.skippedDetail', {...data.skipped});
        if (!shapes) return '';
        const reasons = {
            blank: 'editor.resultMap.skipBlank',
            invalid: 'editor.resultMap.skipInvalid',
            empty: 'editor.resultMap.skipEmpty',
            unsupported: 'editor.resultMap.skipUnsupported',
            otherReference: 'editor.resultMap.skipOtherReference',
            outOfRange: 'editor.resultMap.skipOutOfRange',
            unconfirmed: 'editor.resultMap.skipUnconfirmed',
            overLimit: 'editor.resultMap.skipOverLimit',
        } as const;
        return (Object.keys(reasons) as (keyof typeof reasons)[])
            .filter((reason) => shapes.skipped[reason] > 0)
            .map((reason) =>
                t(reasons[reason], {
                    count: shapes.skipped[reason],
                    max: fmt.format(MAX_MAP_VERTICES),
                    systems: shapes.otherReferences.slice(0, 3).join(', '),
                }),
            )
            .join(', ');
    })();
    const skippedTotal = shown ? countSkipped(shown) : 0;
    const scope =
        shown &&
        [
            t('editor.resultMap.scope', {
                plotted: fmt.format(shown.plotted),
                loaded: fmt.format(shown.loaded),
            }),
            skippedTotal > 0 &&
                `${t('editor.resultMap.skipped', {count: fmt.format(skippedTotal)})} (${skippedDetail})`,
            shown.capped && t('editor.resultMap.scopeCapped', {max: fmt.format(MAX_MAP_ROWS)}),
            shown.hasMore && t('editor.resultMap.scopeMore'),
        ]
            .filter(Boolean)
            .join(' · ');
    const activePoint: MapPoint | undefined = active === null ? undefined : points[active];
    const previewColumns = result.columns
        .map((_, index) => index)
        .filter(
            (index) =>
                !masked.has(index) &&
                index !== effective?.lat &&
                index !== effective?.lon &&
                index !== geometryColumn,
        )
        .slice(0, 3);
    const radius = MARKER_PX * unit;
    const landFill = colors.surface.tertiary;
    const landStroke = colors.border.default;

    return (
        <div
            className={clsx(
                'flex-1 min-h-0 flex flex-col transition-opacity duration-200',
                isRefreshing && 'opacity-60',
            )}
            aria-busy={isRefreshing || undefined}
        >
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-1.5 border-b border-default text-xs">
                {plotPicker}
                {pickers}
                {scope && (
                    <p className="text-muted m-0" data-testid="map-scope">
                        {scope}
                    </p>
                )}
                {geometryColumn !== null && shapes && shapes.unknownReference > 0 && (
                    <label className="flex items-center gap-1.5 text-secondary">
                        <input
                            type="checkbox"
                            className={`shrink-0 accent-accent-primary ${FOCUS_RING}`}
                            checked={assumeWgs84}
                            onChange={(event) => pickGeometry(geometryColumn, event.target.checked)}
                        />
                        {t('editor.resultMap.assumeWgs84')}
                    </label>
                )}
                {shown && (
                    <div className="flex items-center gap-1 ms-auto">
                        {(
                            [
                                ...(emptyState
                                    ? []
                                    : ([
                                          ['editor.resultMap.zoomOut', Minus, () => zoom(1 / 1.5)],
                                          ['editor.resultMap.zoomIn', Plus, () => zoom(1.5)],
                                          ['editor.resultMap.fit', Expand, fit],
                                      ] as const)),
                                ...(data
                                    ? ([
                                          [
                                              'editor.resultMap.exportGeoJson',
                                              Download,
                                              () => setExporting(true),
                                          ],
                                      ] as const)
                                    : []),
                            ] as const
                        ).map(([labelKey, Icon, onClick]) => (
                            <button
                                key={labelKey}
                                type="button"
                                aria-label={t(labelKey)}
                                title={t(labelKey)}
                                onClick={onClick}
                                disabled={shown.plotted === 0}
                                className={clsx(
                                    'flex items-center justify-center size-6 pointer-coarse:size-10 rounded border border-strong text-secondary enabled:hover:text-primary enabled:hover:bg-surface-secondary transition-colors disabled:opacity-50 disabled:cursor-not-allowed',
                                    FOCUS_RING,
                                )}
                            >
                                <Icon size={13} aria-hidden="true" />
                            </button>
                        ))}
                    </div>
                )}
            </div>

            {emptyState ? (
                <MapMessage title={t(emptyState.title)} hint={t(emptyState.hint)}>
                    {onShowGrid && (
                        <button
                            type="button"
                            onClick={onShowGrid}
                            className={clsx(
                                'mt-1 px-2.5 py-1 text-xs rounded border border-strong text-secondary hover:text-primary hover:bg-surface-secondary transition-colors',
                                FOCUS_RING,
                            )}
                        >
                            {t('editor.resultChart.showGrid')}
                        </button>
                    )}
                </MapMessage>
            ) : (
                <>
                    <p id={hintId} className="sr-only">
                        {t('editor.resultMap.hint')}
                    </p>
                    {/* eslint-disable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex -- the map is one keyboard widget (arrows step through locations, +/- zoom); jsx-a11y classes role="application" as static */}
                    <div
                        ref={stageRef}
                        role="application"
                        tabIndex={0}
                        aria-label={t('editor.resultMap.label', {
                            points: fmt.format(points.length),
                            rows: fmt.format(shown?.plotted ?? 0),
                        })}
                        aria-describedby={`${hintId} ${detailsId}`}
                        onKeyDown={onKeyDown}
                        onPointerDown={onPointerDown}
                        onPointerMove={onPointerMove}
                        onPointerUp={onPointerUp}
                        onPointerCancel={() => {
                            drag.current = null;
                        }}
                        className={clsx(
                            'relative flex-1 min-h-[160px] overflow-hidden touch-none select-none cursor-grab active:cursor-grabbing',
                            'focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus',
                        )}
                        style={{backgroundColor: colors.bg.base}}
                    >
                        <svg
                            aria-hidden="true"
                            focusable="false"
                            viewBox={`${view.x} ${view.y} ${view.width} ${view.height}`}
                            preserveAspectRatio="xMidYMid meet"
                            className="absolute inset-0 w-full h-full"
                        >
                            <rect
                                x={0}
                                y={0}
                                width={WORLD_WIDTH}
                                height={WORLD_HEIGHT}
                                fill={colors.bg.elevated}
                            />
                            <path
                                d={WORLD_LAND_PATH}
                                fill={landFill}
                                stroke={landStroke}
                                strokeWidth={1}
                                vectorEffect="non-scaling-stroke"
                                strokeLinejoin="round"
                            />
                            <ResultMapShapes points={points} active={active} />
                            {points.map((point, index) => {
                                if (point.shape) return null;
                                const isActive = index === active;
                                const many = point.rows.length > 1;
                                return (
                                    <g key={`${point.lat},${point.lon}`}>
                                        {isActive && (
                                            <circle
                                                cx={point.x}
                                                cy={point.y}
                                                r={radius * 2}
                                                fill="none"
                                                stroke={colors.text.primary}
                                                strokeWidth={2}
                                                vectorEffect="non-scaling-stroke"
                                            />
                                        )}
                                        {many && (
                                            // A ring marks coordinates shared by several rows.
                                            <circle
                                                cx={point.x}
                                                cy={point.y}
                                                r={radius * 1.5}
                                                fill="none"
                                                stroke={colors.accent.primary}
                                                strokeWidth={1.5}
                                                vectorEffect="non-scaling-stroke"
                                            />
                                        )}
                                        <circle
                                            cx={point.x}
                                            cy={point.y}
                                            r={radius}
                                            fill={colors.accent.primary}
                                            fillOpacity={0.85}
                                            stroke={colors.bg.base}
                                            strokeWidth={1}
                                            vectorEffect="non-scaling-stroke"
                                        />
                                    </g>
                                );
                            })}
                        </svg>
                        <span className="absolute bottom-1 start-2 text-[10px] text-muted pointer-events-none tabular-nums">
                            ×{fmt.format(Number(mapZoomLevel(view).toFixed(1)))}
                        </span>
                    </div>
                    {/* eslint-enable jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/no-noninteractive-tabindex */}
                    <div aria-live="polite" className="sr-only">
                        {activePoint &&
                            t(
                                activePoint.shape
                                    ? 'editor.resultMap.shapeStatus'
                                    : 'editor.resultMap.pointStatus',
                                {
                                    index: (active ?? 0) + 1,
                                    total: points.length,
                                    lat: formatCoordinate(activePoint.lat),
                                    lon: formatCoordinate(activePoint.lon),
                                    count: activePoint.rows.length,
                                    kind: activePoint.shape?.kind,
                                    vertices: activePoint.shape?.vertices,
                                },
                            )}
                    </div>
                    <div
                        id={detailsId}
                        ref={detailsRef}
                        className="shrink-0 max-h-40 overflow-auto border-t border-default px-3 py-1.5 text-xs"
                    >
                        {activePoint ? (
                            <>
                                <p className="m-0 mb-1 font-medium text-secondary tabular-nums">
                                    <bdi>
                                        {activePoint.shape
                                            ? t('editor.resultMap.shapeDetail', {
                                                  kind: activePoint.shape.kind,
                                                  vertices: fmt.format(activePoint.shape.vertices),
                                              })
                                            : `${formatCoordinate(activePoint.lat)}, ${formatCoordinate(activePoint.lon)}`}
                                    </bdi>{' '}
                                    ·{' '}
                                    {t('editor.resultMap.rowsAtPoint', {
                                        count: activePoint.rows.length,
                                    })}
                                </p>
                                <ul className="m-0 p-0 list-none flex flex-col gap-0.5">
                                    {activePoint.rows.slice(0, MAX_LISTED_ROWS).map((rowIndex) => (
                                        <li
                                            key={rowIndex}
                                            className="flex items-center gap-2 min-w-0"
                                        >
                                            <button
                                                type="button"
                                                onClick={() => onShowRow(rowIndex)}
                                                className={clsx(
                                                    'shrink-0 px-1.5 py-0.5 rounded border border-strong text-secondary hover:text-primary hover:bg-surface-secondary transition-colors',
                                                    FOCUS_RING,
                                                )}
                                            >
                                                {t('editor.resultMap.showRow', {row: rowIndex + 1})}
                                            </button>
                                            <span className="truncate text-muted">
                                                {previewColumns
                                                    .map((c) => result.rows[rowIndex]?.[c])
                                                    .filter((v) => v !== null && v !== undefined)
                                                    .map((v) => String(v))
                                                    .join(' · ')}
                                            </span>
                                        </li>
                                    ))}
                                </ul>
                                {activePoint.rows.length > MAX_LISTED_ROWS && (
                                    <p className="m-0 mt-1 text-muted">
                                        {t('editor.resultMap.moreRows', {
                                            count: activePoint.rows.length - MAX_LISTED_ROWS,
                                        })}
                                    </p>
                                )}
                            </>
                        ) : (
                            <p className="m-0 text-muted">{t('editor.resultMap.selectHint')}</p>
                        )}
                    </div>
                </>
            )}
            {exporting && data && scope && (
                <ResultMapExportModal
                    onClose={() => setExporting(false)}
                    result={result}
                    data={data}
                    masked={masked}
                    scope={scope}
                    tableName={tableName}
                />
            )}
        </div>
    );
}
