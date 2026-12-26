import type {QueryResult} from '@/types/editor';
import {wkbHexToWkt} from './geometry';
import {hasUnloadedRows} from './resultExport';
import {MAX_MAP_ROWS, type MapData, type MapPoint, type MapShape} from './resultMap';

/** Most corners the map draws; a shape that does not fit is skipped whole and counted (#2017). */
export const MAX_MAP_VERTICES = 50_000;
/** Text read per allowed corner, so that oversized values are refused before they are parsed. */
const CHARS_PER_VERTEX = 64;
/** Text read to judge one column; the rows after it are not looked at. */
const MAX_COLUMN_CHARS = MAX_MAP_VERTICES * CHARS_PER_VERTEX;

// No two `\s*` in a row: every text column is tested, and long runs of spaces would freeze the page.
const WKT_START =
    /^\s*(SRID=\d+;\s*)?(MULTI)?(POINT|LINESTRING|POLYGON|GEOMETRYCOLLECTION)\s*((ZM|Z|M)\s*)?(\(|EMPTY)/i;
const WKT = /^\s*(?:SRID=(\d+);\s*)?([A-Z]+?)\s*(?:(?:ZM|Z|M)\s*)?(EMPTY|\(.*\))\s*$/is;
const GEO_JSON_TYPE = /"type"\s*:\s*"((Multi)?(Point|LineString|Polygon)|GeometryCollection)"/;
/** MySQL and MariaDB cells: the reference system in 4 bytes, then little-endian WKB. */
const MYSQL_GEOMETRY = /^0x([0-9A-F]{8})010[1-7]000000/i;
const NUMBER = /^[-+]?(\d+(\.\d*)?|\.\d+)(e[-+]?\d+)?$/i;

const KINDS = ['Point', 'LineString', 'Polygon'] as const;
type Kind = (typeof KINDS)[number];

export type GeometrySkipReason =
    | 'blank'
    | 'invalid'
    | 'empty'
    | 'unsupported'
    | 'otherReference'
    | 'outOfRange'
    | 'unconfirmed'
    | 'overLimit';

type Position = readonly number[];

export type MapGeometry =
    | {
          ok: true;
          kind: Kind;
          /** One point, one line, or the outer ring followed by the holes; longitude first. */
          lines: Position[][];
          /** `wgs84`, `unknown`, or the name of another reference system. */
          reference: string;
      }
    | {ok: false; reason: 'invalid' | 'empty' | 'unsupported'};

interface Decoded {
    type: string;
    coordinates: unknown;
    reference: string;
}

function sridReference(srid: number): string {
    if (srid === 0) return 'unknown';
    return srid === 4326 ? 'wgs84' : `SRID ${srid}`;
}

/** GeoJSON is WGS 84 unless it says otherwise in the older `crs` member. */
function crsReference(crs: unknown): string {
    if (crs === undefined) return 'wgs84';
    const name = (crs as {properties?: {name?: unknown}} | null)?.properties?.name;
    if (typeof name !== 'string') return 'unknown';
    if (/\bCRS84$/.test(name)) return 'wgs84';
    const srid = /\bEPSG:(?:[\d.]*:)?(\d+)$/.exec(name);
    return srid ? sridReference(Number(srid[1])) : name.slice(0, 40);
}

function decodeGeoJson(value: unknown): Decoded | null {
    const {type, coordinates, crs} = (value ?? {}) as Record<string, unknown>;
    if (typeof type !== 'string') return null;
    return {type, coordinates, reference: crsReference(crs)};
}

/**
 * Not left to wkx: its text parser accepts trailing text and half-numbers
 * (`1abc`), and searches the rest of the text for every corner, which takes
 * over a second for 40,000 of them.
 */
function decodeWkt(text: string): Decoded | null {
    const match = WKT.exec(text);
    if (!match) return null;
    const [, srid, name, body] = match;
    const type = KINDS.find((kind) => kind.toUpperCase() === name.toUpperCase());
    const reference = srid === undefined ? 'unknown' : sridReference(Number(srid));
    if (!type) return WKT_START.test(text) ? {type: name, coordinates: null, reference} : null;
    if (body.toUpperCase() === 'EMPTY') return {type, coordinates: [], reference};
    const json = body
        .replace(/[^(),]+/g, (position) => {
            const numbers = position.trim();
            if (!numbers) return '';
            // `null` is no number, so the shared checks below refuse the value.
            return `[${numbers.split(/\s+/).map((n) => (NUMBER.test(n) ? Number(n) : null))}]`;
        })
        .replaceAll('(', '[')
        .replaceAll(')', ']');
    const coordinates = JSON.parse(json) as unknown[];
    if (type !== 'Point') return {type, coordinates, reference};
    return coordinates.length === 1 ? {type, coordinates: coordinates[0], reference} : null;
}

function decode(value: unknown): Decoded | null {
    if (typeof value !== 'string') return decodeGeoJson(value);
    const mysql = MYSQL_GEOMETRY.exec(value);
    if (mysql) {
        const bytes = mysql[1].match(/../g) ?? [];
        const decoded = decodeWkt(wkbHexToWkt(value));
        return (
            decoded && {
                ...decoded,
                reference: sridReference(parseInt(bytes.reverse().join(''), 16)),
            }
        );
    }
    return /^\s*\{/.test(value) ? decodeGeoJson(JSON.parse(value)) : decodeWkt(value);
}

function isPosition(value: unknown): value is Position {
    return (
        Array.isArray(value) &&
        value.length >= 2 &&
        value.length <= 4 &&
        value.every((n) => typeof n === 'number' && Number.isFinite(n))
    );
}

function isClosedRing(line: readonly Position[]): boolean {
    const last = line[line.length - 1];
    return line.length >= 4 && line[0][0] === last[0] && line[0][1] === last[1];
}

/** Reads one cell: WKT, GeoJSON (text or a parsed JSON value), or the bytes MySQL returns. */
export function parseMapGeometry(value: unknown): MapGeometry {
    let decoded: Decoded | null;
    try {
        decoded = decode(value);
    } catch {
        decoded = null;
    }
    if (!decoded) return {ok: false, reason: 'invalid'};
    const {type, coordinates, reference} = decoded;
    const kind = KINDS.find((known) => known === type);
    if (!kind) {
        const known = WKT_START.test(`${type} EMPTY`);
        return {ok: false, reason: known ? 'unsupported' : 'invalid'};
    }
    if (!Array.isArray(coordinates)) return {ok: false, reason: 'invalid'};
    if (coordinates.length === 0) return {ok: false, reason: 'empty'};
    const lines: unknown[] =
        kind === 'Point' ? [[coordinates]] : kind === 'LineString' ? [coordinates] : coordinates;
    const valid = (line: unknown): line is Position[] =>
        Array.isArray(line) &&
        line.every(isPosition) &&
        (kind !== 'LineString' || line.length >= 2) &&
        (kind !== 'Polygon' || isClosedRing(line));
    if (!lines.every(valid)) return {ok: false, reason: 'invalid'};
    return {ok: true, kind, lines, reference};
}

/** A Feature, or a document with a geometry somewhere inside, is not one itself. */
function isGeoJsonGeometry(value: unknown): boolean {
    const {type, coordinates, geometries} = (value ?? {}) as Record<string, unknown>;
    return (
        typeof type === 'string' &&
        Array.isArray(coordinates ?? geometries) &&
        WKT_START.test(`${type} EMPTY`)
    );
}

function isGeoJsonText(text: string): boolean {
    const type = /^\s*\{/.test(text) && GEO_JSON_TYPE.exec(text);
    if (!type) return false;
    // Too large to parse: only a type at the very start is surely the value's own.
    if (text.length > MAX_COLUMN_CHARS) return /^\s*\{\s*$/.test(text.slice(0, type.index));
    try {
        return isGeoJsonGeometry(JSON.parse(text));
    } catch {
        // Broken GeoJSON: offered, and counted as invalid.
        return true;
    }
}

function looksLikeGeometry(value: unknown): boolean {
    if (typeof value !== 'string') return isGeoJsonGeometry(value);
    return WKT_START.test(value) || MYSQL_GEOMETRY.test(value) || isGeoJsonText(value);
}

/** Columns whose loaded values are mostly geometries, judged by the values and not by the driver. */
export function getGeometryColumns(result: QueryResult, masked: ReadonlySet<number>): number[] {
    const rows = result.rows.slice(0, MAX_MAP_ROWS);
    return result.columns.flatMap((_, column) => {
        if (masked.has(column)) return [];
        let seen = 0;
        let found = 0;
        let chars = 0;
        for (const row of rows) {
            const value = row?.[column];
            if (value === null || value === undefined || value === '') continue;
            if (typeof value === 'string') chars += value.length;
            if (chars > MAX_COLUMN_CHARS && seen > 0) break;
            seen++;
            if (looksLikeGeometry(value)) found++;
        }
        return found > 0 && found * 2 >= seen ? [column] : [];
    });
}

export interface GeometryMapData extends MapData {
    skipped: Record<GeometrySkipReason, number>;
    /** Usable rows that do not say which reference system they are in. */
    unknownReference: number;
    /** The other reference systems that were found. */
    otherReferences: string[];
}

function ringArea(ring: readonly {x: number; y: number}[]): number {
    const [origin] = ring;
    let sum = 0;
    for (let i = 1; i < ring.length; i++) {
        const [a, b] = [ring[i - 1], ring[i]];
        sum += (a.x - origin.x) * (b.y - origin.y) - (b.x - origin.x) * (a.y - origin.y);
    }
    return Math.abs(sum) / 2;
}

function toShape(kind: MapShape['kind'], lines: readonly Position[][]): MapShape {
    const drawn = lines.map((line) => line.map(([lon, lat]) => ({x: lon + 180, y: 90 - lat})));
    const bounds = {minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity};
    for (const {x, y} of drawn.flat()) {
        bounds.minX = Math.min(bounds.minX, x);
        bounds.minY = Math.min(bounds.minY, y);
        bounds.maxX = Math.max(bounds.maxX, x);
        bounds.maxY = Math.max(bounds.maxY, y);
    }
    const close = kind === 'Polygon' ? 'Z' : '';
    const [outer, ...holes] = drawn.map(ringArea);
    return {
        kind,
        lines: drawn,
        vertices: lines.reduce((sum, line) => sum + line.length, 0),
        area: outer - holes.reduce((sum, hole) => sum + hole, 0),
        bounds,
        path: drawn
            .map((line) => `M${line.map(({x, y}) => `${x} ${y}`).join('L')}${close}`)
            .join(''),
    };
}

/**
 * Plots the geometry column of the loaded rows. Values without a reference
 * system are drawn only when the user said they are WGS 84.
 */
export function buildGeometryMap(
    result: QueryResult,
    column: number,
    assumeWgs84: boolean,
    maxVertices = MAX_MAP_VERTICES,
): GeometryMapData {
    const loaded = result.rows.length;
    const examined = Math.min(loaded, MAX_MAP_ROWS);
    const skipped: GeometryMapData['skipped'] = {
        blank: 0,
        invalid: 0,
        empty: 0,
        unsupported: 0,
        otherReference: 0,
        outOfRange: 0,
        unconfirmed: 0,
        overLimit: 0,
    };
    const otherReferences = new Set<string>();
    const byShape = new Map<string, MapPoint>();
    const drawnSizes = new Set<number>();
    let unknownReference = 0;
    let plotted = 0;
    let vertices = 0;
    let chars = 0;
    /** Whether the value read last names no reference system. */
    let isUnknown = false;

    const read = (value: unknown): GeometrySkipReason | MapPoint => {
        if (value === null || value === undefined || value === '') return 'blank';
        if (typeof value === 'string') {
            if (chars + value.length > maxVertices * CHARS_PER_VERTEX) return 'overLimit';
            chars += value.length;
        }
        const geometry = parseMapGeometry(value);
        if (!geometry.ok) return geometry.reason;
        const {kind, lines, reference} = geometry;
        if (reference === 'unknown') {
            isUnknown = true;
            if (!assumeWgs84) return 'unconfirmed';
        } else if (reference !== 'wgs84') {
            otherReferences.add(reference);
            return 'otherReference';
        }
        const inRange = ([lon, lat]: Position) =>
            lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90;
        if (!lines.every((line) => line.every(inRange))) return 'outOfRange';
        const size = lines.reduce((sum, line) => sum + line.length, 0);
        const fits = vertices + size <= maxVertices;
        // Over the limit only a copy of a drawn shape is kept; other sizes cannot be one.
        if (!fits && !drawnSizes.has(size)) return 'overLimit';

        const shape = kind === 'Point' ? undefined : toShape(kind, lines);
        const x = shape ? (shape.bounds.minX + shape.bounds.maxX) / 2 : lines[0][0][0] + 180;
        const y = shape ? (shape.bounds.minY + shape.bounds.maxY) / 2 : 90 - lines[0][0][1];
        const key = shape ? kind + shape.path : `${x},${y}`;
        const existing = byShape.get(key);
        if (existing) return existing;
        if (!fits) return 'overLimit';
        vertices += size;
        drawnSizes.add(size);
        const lon = shape ? x - 180 : lines[0][0][0] + 0;
        const lat = shape ? 90 - y : lines[0][0][1] + 0;
        const point: MapPoint = {lat, lon, rows: [], x, y, ...(shape && {shape})};
        byShape.set(key, point);
        return point;
    };

    // A join repeats the same text in many rows; it is read, and counted against the limit, once.
    const known = new Map<unknown, {outcome: GeometrySkipReason | MapPoint; isUnknown: boolean}>();
    for (let row = 0; row < examined; row++) {
        const value = result.rows[row]?.[column];
        let cell = known.get(value);
        if (!cell) {
            isUnknown = false;
            const outcome = read(value);
            cell = {outcome, isUnknown};
            known.set(value, cell);
        }
        if (cell.isUnknown) unknownReference++;
        if (typeof cell.outcome === 'string') skipped[cell.outcome]++;
        else {
            cell.outcome.rows.push(row);
            plotted++;
        }
    }
    return {
        points: [...byShape.values()].sort((a, b) => a.lon - b.lon || b.lat - a.lat),
        plotted,
        skipped,
        unknownReference,
        otherReferences: [...otherReferences],
        examined,
        loaded,
        capped: loaded > MAX_MAP_ROWS,
        hasMore: hasUnloadedRows(result),
    };
}
