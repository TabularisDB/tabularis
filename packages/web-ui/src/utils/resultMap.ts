import type {QueryResult} from '@/types/editor';
import {isNumericValue, remapColumn} from '@/utils/resultChart';
import {hasUnloadedRows} from '@/utils/resultExport';

/** Most loaded rows the map looks at; the map says so when it applies (#1863). */
export const MAX_MAP_ROWS = 2000;

/** The world is drawn 360 x 180 units: x = longitude + 180, y = 90 - latitude. */
export const WORLD_WIDTH = 360;
export const WORLD_HEIGHT = 180;
export const MIN_MAP_SPAN = 0.5;
/** Closest zoom on shapes, about 1 km high. Browsers place SVG corners too roughly below that. */
export const MIN_SHAPE_SPAN = 0.01;

export interface MapColumns {
    lat: number;
    lon: number;
    /** A geometry column to plot instead of the pair, which is then unpicked (-1). */
    geometry?: number;
    /** The user said that geometries without a reference system are WGS 84. */
    wgs84?: boolean;
    /** The result's columns when the pair was picked, to find it again after a rerun moved it. */
    columns?: readonly string[];
}

const LAT_NAMES = /^(lat|latitude|latitud)$/i;
const LON_NAMES = /^(lon|lng|long|longitude|longitud)$/i;

function nameMatches(column: string, pattern: RegExp): boolean {
    return pattern.test(column.replace(/^.*[._ ]/, ''));
}

/**
 * Columns that can hold a coordinate: mostly numbers in the loaded rows. A few
 * bad values don't hide the column; those rows are skipped and counted instead.
 */
export function getCoordinateColumns(result: QueryResult, masked: ReadonlySet<number>): number[] {
    const found: number[] = [];
    result.columns.forEach((_, c) => {
        if (masked.has(c)) return;
        let numbers = 0;
        let others = 0;
        for (let r = 0; r < Math.min(result.rows.length, MAX_MAP_ROWS); r++) {
            const value = result.rows[r]?.[c];
            if (value === null || value === undefined || value === '') continue;
            if (isNumericValue(value)) numbers++;
            else others++;
        }
        if (numbers > 0 && numbers >= others) found.push(c);
    });
    return found;
}

/** Stamps the result's columns on the pair, so a later rerun can tell whether they moved. */
export function nameMapColumns(columns: MapColumns, names: readonly string[]): MapColumns {
    return {...columns, columns: names};
}

/**
 * The picked columns in a rerun's result, found again by name (and by copy, when
 * the name repeats) when the rerun moved them. Null when a picked column is gone;
 * the map then guesses again. An unpicked side (-1) stays unpicked. The WGS 84
 * answer only counts for the columns it was given for.
 */
export function remapMapColumns(columns: MapColumns, names: readonly string[]): MapColumns | null {
    const from = columns.columns;
    if (!from) return columns;
    // Not left to remapColumn: an unpicked -1 only matches its ROW_NUMBER by chance.
    const remap = (index: number) => (index < 0 ? index : remapColumn(index, from, names));
    const lat = remap(columns.lat);
    const lon = remap(columns.lon);
    const geometry = columns.geometry === undefined ? undefined : remap(columns.geometry);
    if (lat === null || lon === null || geometry === null) return null;
    const same = from.length === names.length && from.every((name, i) => name === names[i]);
    const kept = columns.wgs84 && !same ? {...columns, wgs84: false} : columns;
    return lat === kept.lat && lon === kept.lon && geometry === kept.geometry
        ? kept
        : {...kept, lat, lon, ...(geometry !== undefined && {geometry})};
}

/**
 * The latitude and longitude columns to start from, picked by name among the
 * numeric columns. Null when the result has no obvious pair; the map then asks.
 * The user can swap them, which is the point of plotting a suspicious pair.
 */
export function guessMapColumns(
    columns: readonly string[],
    candidates: readonly number[],
): MapColumns | null {
    // A plain x / y only counts as the whole name, and only when no explicit name is there.
    const find = (names: RegExp, plain: RegExp) =>
        candidates.find((c) => nameMatches(columns[c], names)) ??
        candidates.find((c) => plain.test(columns[c]));
    const lat = find(LAT_NAMES, /^y$/i);
    const lon = find(LON_NAMES, /^x$/i);
    if (lat === undefined || lon === undefined || lat === lon) return null;
    return {lat, lon};
}

/** True when `column` is still a column of `result` that can be plotted. */
export function isValidMapColumns(
    columns: MapColumns | null,
    candidates: readonly number[],
): boolean {
    return (
        !!columns &&
        columns.lat !== columns.lon &&
        candidates.includes(columns.lat) &&
        candidates.includes(columns.lon)
    );
}

export type MapSkipReason = 'blank' | 'notNumber' | 'outOfRange';

export type MapCoordinate =
    {ok: true; lat: number; lon: number} | {ok: false; reason: MapSkipReason};

/**
 * Validates one row's pair. Zero is a real coordinate on either axis. A blank
 * cell is not zero (`Number(null)` and `Number('')` are both 0), and a value
 * that is not a plain number is skipped rather than guessed.
 */
export function parseCoordinate(latValue: unknown, lonValue: unknown): MapCoordinate {
    const isBlank = (value: unknown) =>
        value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
    if (isBlank(latValue) || isBlank(lonValue)) return {ok: false, reason: 'blank'};
    if (!isNumericValue(latValue) || !isNumericValue(lonValue)) {
        return {ok: false, reason: 'notNumber'};
    }
    const lat = Number(latValue);
    const lon = Number(lonValue);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return {ok: false, reason: 'notNumber'};
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return {ok: false, reason: 'outOfRange'};
    return {ok: true, lat, lon};
}

/** A line, or the outer ring of a polygon followed by its holes, on the 360 x 180 world. */
export interface MapShape {
    kind: 'LineString' | 'Polygon';
    lines: {x: number; y: number}[][];
    vertices: number;
    /** Of a polygon, without its holes. */
    area: number;
    bounds: MapBounds;
    /** SVG path data. */
    path: string;
}

interface MapBounds {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
}

/** One marker: every plotted row at exactly these coordinates, or with exactly this shape. */
export interface MapPoint {
    /** For a shape, the center of its bounds. */
    lat: number;
    lon: number;
    shape?: MapShape;
    /** Zero-based indexes into `result.rows`, in result order. */
    rows: number[];
    /** Position on the 360 x 180 world. */
    x: number;
    y: number;
}

export interface MapData {
    /** Markers, west to east then north to south: the order the keyboard walks. */
    points: MapPoint[];
    /** Rows drawn (several rows can share a marker). */
    plotted: number;
    /** Rows the map looked at. */
    examined: number;
    /** Rows loaded in the result panel. */
    loaded: number;
    /** True when `MAX_MAP_ROWS` cut the loaded rows. */
    capped: boolean;
    /** True when the query has rows that are not in the loaded page. */
    hasMore: boolean;
}

export interface ResultMapData extends MapData {
    skipped: Record<MapSkipReason, number>;
}

/** Plots the loaded rows of `result` using `columns`; rows that fail validation are counted, not drawn. */
export function buildResultMap(
    result: QueryResult,
    columns: MapColumns,
    maxRows = MAX_MAP_ROWS,
): ResultMapData {
    const loaded = result.rows.length;
    const examined = Math.min(loaded, maxRows);
    const skipped: Record<MapSkipReason, number> = {blank: 0, notNumber: 0, outOfRange: 0};
    const byCoordinate = new Map<string, MapPoint>();
    let plotted = 0;
    for (let r = 0; r < examined; r++) {
        const row = result.rows[r];
        const parsed = parseCoordinate(row?.[columns.lat], row?.[columns.lon]);
        if (!parsed.ok) {
            skipped[parsed.reason]++;
            continue;
        }
        plotted++;
        // -0 and 0 are one place.
        const key = `${parsed.lat + 0},${parsed.lon + 0}`;
        const existing = byCoordinate.get(key);
        if (existing) {
            existing.rows.push(r);
        } else {
            byCoordinate.set(key, {
                lat: parsed.lat + 0,
                lon: parsed.lon + 0,
                rows: [r],
                x: parsed.lon + 180,
                y: 90 - parsed.lat,
            });
        }
    }
    const points = [...byCoordinate.values()].sort((a, b) => a.lon - b.lon || b.lat - a.lat);
    return {
        points,
        plotted,
        skipped,
        examined,
        loaded,
        capped: loaded > maxRows,
        hasMore: hasUnloadedRows(result),
    };
}

export function countSkipped(data: {skipped: Record<string, number>}): number {
    return Object.values(data.skipped).reduce((sum, count) => sum + count, 0);
}

/** The visible window on the world, in world units. */
export interface MapView {
    x: number;
    y: number;
    width: number;
    height: number;
    /** Closest zoom, `MIN_MAP_SPAN` unless the map shows shapes. */
    minSpan?: number;
}

function boundsOf(point: MapPoint): MapBounds {
    return point.shape?.bounds ?? {minX: point.x, minY: point.y, maxX: point.x, maxY: point.y};
}

export const WORLD_VIEW: MapView = {x: 0, y: 0, width: WORLD_WIDTH, height: WORLD_HEIGHT};

/**
 * A window that holds every point with some margin, at the world's aspect ratio
 * (every window is; the stage letterboxes it). One point, or points on one spot,
 * get a window of a few degrees around them.
 */
export function fitMapView(points: readonly MapPoint[]): MapView {
    const aspect = WORLD_WIDTH / WORLD_HEIGHT;
    if (points.length === 0) return WORLD_VIEW;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const bounds of points.map(boundsOf)) {
        minX = Math.min(minX, bounds.minX);
        maxX = Math.max(maxX, bounds.maxX);
        minY = Math.min(minY, bounds.minY);
        maxY = Math.max(maxY, bounds.maxY);
    }
    const margin = 0.1;
    const closest = points.some((p) => p.shape) ? {minSpan: MIN_SHAPE_SPAN} : {};
    const {minSpan = MIN_MAP_SPAN}: Pick<MapView, 'minSpan'> = closest;
    let width = Math.max((maxX - minX) * (1 + 2 * margin), minSpan);
    let height = Math.max((maxY - minY) * (1 + 2 * margin), minSpan);
    if (width / height < aspect) width = height * aspect;
    else height = width / aspect;
    // A single spot is shown a little wider than the minimum, so land is visible around it.
    if (maxX === minX && maxY === minY) {
        width = Math.max(width, 20);
        height = width / aspect;
    }
    return clampMapView({
        x: (minX + maxX) / 2 - width / 2,
        y: (minY + maxY) / 2 - height / 2,
        width,
        height,
        ...closest,
    });
}

/** Keeps the window inside the world and no smaller than its closest zoom. */
export function clampMapView(view: MapView): MapView {
    const aspect = WORLD_WIDTH / WORLD_HEIGHT;
    const minSpan = view.minSpan ?? MIN_MAP_SPAN;
    const width = Math.min(Math.max(view.width, minSpan * aspect), WORLD_WIDTH);
    const height = width / aspect;
    return {
        x: Math.min(Math.max(view.x, 0), WORLD_WIDTH - width),
        y: Math.min(Math.max(view.y, 0), WORLD_HEIGHT - height),
        width,
        height,
        ...(view.minSpan !== undefined && {minSpan}),
    };
}

/** Zooms by `factor` (above 1 zooms in) keeping the world point at `(fx, fy)` (0..1 of the window) fixed. */
export function zoomMapView(view: MapView, factor: number, fx = 0.5, fy = 0.5): MapView {
    // Limit the size first: at the closest zoom the window would otherwise drift away.
    const {width, height} = clampMapView({...view, width: view.width / factor});
    return clampMapView({
        ...view,
        x: view.x + (view.width - width) * fx,
        y: view.y + (view.height - height) * fy,
        width,
        height,
    });
}

/** Moves the window by a fraction of its own size. */
export function panMapView(view: MapView, dx: number, dy: number): MapView {
    return clampMapView({...view, x: view.x + dx * view.width, y: view.y + dy * view.height});
}

/** How many times the window is magnified against the whole world. */
export function mapZoomLevel(view: MapView): number {
    return WORLD_WIDTH / view.width;
}

/** True when the point, or the whole shape, is inside the window. */
export function isPointInView(point: MapPoint, view: MapView): boolean {
    const bounds = boundsOf(point);
    return (
        bounds.minX >= view.x &&
        bounds.maxX <= view.x + view.width &&
        bounds.minY >= view.y &&
        bounds.maxY <= view.y + view.height
    );
}

/** A window that has `point` in it, moving as little as it can; a shape that is too large is fitted. */
export function revealPoint(view: MapView, point: MapPoint): MapView {
    if (isPointInView(point, view)) return view;
    const {minX, minY, maxX, maxY} = boundsOf(point);
    if (maxX - minX > view.width || maxY - minY > view.height) return fitMapView([point]);
    return clampMapView({
        ...view,
        x: point.x - view.width / 2,
        y: point.y - view.height / 2,
    });
}

export type MapStep = 'next' | 'previous' | 'first' | 'last';

/** Index of the marker a keyboard step lands on; `current` is null before any marker is focused. */
export function stepMapPoint(count: number, current: number | null, step: MapStep): number | null {
    if (count === 0) return null;
    if (step === 'first') return 0;
    if (step === 'last') return count - 1;
    if (current === null) return step === 'next' ? 0 : count - 1;
    const next = step === 'next' ? current + 1 : current - 1;
    return (next + count) % count;
}

/** Distance to a shape: zero inside a polygon, infinite inside one of its holes. */
function distanceToShape({kind, lines}: MapShape, x: number, y: number): number {
    let inside = false;
    let insideOuter = false;
    let distance = Infinity;
    for (const line of lines) {
        for (let i = 1; i < line.length; i++) {
            const a = line[i - 1];
            const b = line[i];
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            if (a.y > y !== b.y > y && x < a.x + ((y - a.y) / dy) * dx) inside = !inside;
            const length = dx * dx + dy * dy;
            const along = length && ((x - a.x) * dx + (y - a.y) * dy) / length;
            const t = Math.min(Math.max(along, 0), 1);
            distance = Math.min(distance, Math.hypot(a.x + t * dx - x, a.y + t * dy - y));
        }
        if (line === lines[0]) insideOuter = inside;
    }
    if (kind === 'LineString' || !insideOuter) return distance;
    return inside ? 0 : Infinity;
}

/**
 * The marker to pick at a world position, within `maxDistance` world units, or
 * null. Points win over lines and lines over polygons, as they are drawn; of
 * polygons on top of each other the smallest wins.
 */
export function nearestMapPoint(
    points: readonly MapPoint[],
    x: number,
    y: number,
    maxDistance: number,
): number | null {
    let best: number | null = null;
    let bestRank = Infinity;
    let bestSize = Infinity;
    points.forEach((point, index) => {
        const {shape} = point;
        const distance = shape
            ? distanceToShape(shape, x, y)
            : Math.hypot(point.x - x, point.y - y);
        if (distance > maxDistance) return;
        const rank = shape ? (shape.kind === 'Polygon' ? 2 : 1) : 0;
        const size = shape?.kind === 'Polygon' ? shape.area : distance;
        if (rank < bestRank || (rank === bestRank && size <= bestSize)) {
            best = index;
            bestRank = rank;
            bestSize = size;
        }
    });
    return best;
}

const STRONG_COORDINATE_NAME =
    /^(lat|latitude|lon|lng|long|longitude|geom|geometry|geog|geography|geojson|wkt)$/i;

/** True when a column is plainly named like a coordinate or a geometry; used to explain a masked one. */
export function isCoordinateName(column: string): boolean {
    return STRONG_COORDINATE_NAME.test(column.replace(/^.*[._ ]/, ''));
}

/**
 * Sets one axis's column. Picking the column the other axis already uses swaps
 * the two, so a reversed pair is one click to fix. With no pair yet, the
 * other axis stays unset (-1) until it is picked too.
 */
export function setMapColumn(
    current: MapColumns | null,
    axis: 'lat' | 'lon',
    column: number,
): MapColumns {
    const other = axis === 'lat' ? 'lon' : 'lat';
    const base: MapColumns = current ?? {lat: -1, lon: -1};
    return base[other] === column
        ? {...base, [axis]: column, [other]: base[axis]}
        : {...base, [axis]: column};
}
