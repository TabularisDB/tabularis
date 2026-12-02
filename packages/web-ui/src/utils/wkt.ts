import {isWkbHexString} from './geometry';
import {isRawSqlFunction} from './geometryInput';

/**
 * The geometry types a plain WKT value can have.
 */
export const WKT_GEOMETRY_TYPES = [
    'POINT',
    'LINESTRING',
    'POLYGON',
    'MULTIPOINT',
    'MULTILINESTRING',
    'MULTIPOLYGON',
    'GEOMETRYCOLLECTION',
] as const;

export type WktGeometryType = (typeof WKT_GEOMETRY_TYPES)[number];

/**
 * A WKT value in the canonical form the drivers write.
 */
export interface ParsedWkt {
    /** The geometry type of the value. */
    type: WktGeometryType;
    /**
     * The value in its canonical form: an upper case type name and the
     * coordinates without spaces around the separators, e.g. `POINT(1 2)` or
     * `POLYGON((0 0,1 0,1 1,0 0))`. The form is what the drivers recognize
     * as WKT and wrap into `ST_GeomFromText`, and what a geometry column
     * reads back.
     */
    text: string;
}

/**
 * How deeply a geometry collection may nest.
 *
 * The reader walks into a collection for every level, so a value with an
 * unbounded nesting would exhaust the stack. Real collections nest a level
 * or two; the bound keeps a pathological value from crashing the parser.
 */
export const MAX_WKT_DEPTH = 32;

/**
 * Why a text is not a plain WKT value.
 */
export type WktFailure =
    /** The text is not a well-formed WKT value. */
    | 'syntax'
    /** The text nests deeper than {@link MAX_WKT_DEPTH}. */
    | 'depth'
    /** The text is an empty geometry, e.g. `POINT EMPTY`. */
    | 'empty'
    /** The text carries a dimension, e.g. `POINT Z (1 2 3)`. */
    | 'dimension'
    /** The text is an EWKT value with an SRID, e.g. `SRID=4326;POINT(1 2)`. */
    | 'srid'
    /** The text is a SQL function call, e.g. `ST_GeomFromText('POINT(1 2)')`. */
    | 'sql'
    /** The text is a WKB hex string, e.g. `0x0101000000...`. */
    | 'binary';

export type WktParseResult = {ok: true; value: ParsedWkt} | {ok: false; reason: WktFailure};

/**
 * A number of a coordinate pair, as it was written and as its number.
 */
interface WktNumber {
    text: string;
    value: number;
}

/** A coordinate pair, as it was written and as its numbers. */
interface WktPoint {
    text: string;
    x: number;
    y: number;
}

/**
 * Thrown while a value is read. The reason is what the caller reports.
 */
class WktSyntaxError extends Error {
    readonly reason: WktFailure;

    constructor(reason: WktFailure) {
        super(reason);
        this.name = 'WktSyntaxError';
        this.reason = reason;
    }
}

/**
 * Reads the parts of a plain two-dimensional WKT value.
 *
 * The reader follows the OGC simple feature geometry grammar, restricted to
 * the two-dimensional form: the seven standard geometry types, coordinates as
 * numbers, and nothing else. A value that carries a dimension, an SRID or an
 * empty marker is refused, because the write path of the drivers only wraps
 * a plain `TYPE(...)` value into `ST_GeomFromText`.
 */
class WktReader {
    private pos = 0;

    /** How deep the reader is in nested collections. */
    private depth = 0;

    private readonly text: string;

    /** The number of a coordinate, matched at the cursor. */
    private readonly number = /[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/y;

    constructor(text: string) {
        this.text = text;
    }

    /** Whether the value has text left after what was read. */
    hasMore(): boolean {
        this.skipWhitespace();
        return this.pos < this.text.length;
    }

    /** The next word, upper cased, or null when there is none. */
    private readWord(): string | null {
        this.skipWhitespace();
        const start = this.pos;
        while (this.pos < this.text.length && /[A-Za-z]/.test(this.text[this.pos])) {
            this.pos++;
        }
        return this.pos === start ? null : this.text.slice(start, this.pos).toUpperCase();
    }

    private skipWhitespace(): void {
        while (this.pos < this.text.length && /\s/.test(this.text[this.pos])) {
            this.pos++;
        }
    }

    /** Reads the character the value expects next. */
    private expect(char: string): void {
        this.skipWhitespace();
        if (this.text[this.pos] !== char) {
            throw new WktSyntaxError('syntax');
        }
        this.pos++;
    }

    /**
     * Reads the whitespace that separates two numbers. A coordinate pair
     * without it, e.g. `POINT(1,2)`, is not a value.
     */
    private expectSpace(): void {
        const start = this.pos;
        this.skipWhitespace();
        if (this.pos === start) {
            throw new WktSyntaxError('syntax');
        }
    }

    /** Reads a number. */
    private readNumber(): WktNumber {
        this.skipWhitespace();
        this.number.lastIndex = this.pos;
        const match = this.number.exec(this.text);
        if (!match) {
            throw new WktSyntaxError('syntax');
        }
        this.pos = this.number.lastIndex;
        const value = Number(match[0]);
        // A literal the number cannot hold (`1e999`) is not a coordinate.
        if (!Number.isFinite(value)) {
            throw new WktSyntaxError('syntax');
        }
        return {text: match[0], value};
    }

    /** Reads a coordinate pair. */
    private readPoint(): WktPoint {
        const x = this.readNumber();
        this.expectSpace();
        const y = this.readNumber();
        return {text: `${x.text} ${y.text}`, x: x.value, y: y.value};
    }

    /**
     * Reads points separated by commas, up to the closing parenthesis. A
     * line string needs two of them and a ring four.
     */
    private readPoints(minimum: number): WktPoint[] {
        const points: WktPoint[] = [];
        for (;;) {
            points.push(this.readPoint());
            this.skipWhitespace();
            if (this.text[this.pos] !== ',') {
                break;
            }
            this.pos++;
        }
        if (points.length < minimum) {
            throw new WktSyntaxError('syntax');
        }
        return points;
    }

    /**
     * Reads the points of a `MULTIPOINT`, in the flat form
     * (`MULTIPOINT(1 2,3 4)`) or in the nested form
     * (`MULTIPOINT((1 2),(3 4))`). A value that mixes the two forms is not a
     * value.
     */
    private readMultiPointPoints(): WktPoint[] {
        this.skipWhitespace();
        if (this.text[this.pos] !== '(') {
            return this.readPoints(1);
        }
        // The nested form: every point is in parentheses.
        const points: WktPoint[] = [];
        for (;;) {
            this.expect('(');
            points.push(this.readPoint());
            this.expect(')');
            this.skipWhitespace();
            if (this.text[this.pos] !== ',') {
                break;
            }
            this.pos++;
        }
        return points;
    }

    /** Reads a ring: points in parentheses, closed and at least four of them. */
    private readRing(): string {
        this.expect('(');
        const points = this.readPoints(4);
        this.expect(')');
        const first = points[0];
        const last = points[points.length - 1];
        if (first.x !== last.x || first.y !== last.y) {
            throw new WktSyntaxError('syntax');
        }
        return `(${points.map((point) => point.text).join(',')})`;
    }

    /** Reads rings separated by commas. */
    private readRings(): string[] {
        const rings: string[] = [];
        for (;;) {
            rings.push(this.readRing());
            this.skipWhitespace();
            if (this.text[this.pos] !== ',') {
                break;
            }
            this.pos++;
        }
        return rings;
    }

    /** Reads a line string: points in parentheses, at least two of them. */
    private readLineString(): string {
        this.expect('(');
        const points = this.readPoints(2);
        this.expect(')');
        return `(${points.map((point) => point.text).join(',')})`;
    }

    /** Reads a polygon: rings in parentheses. */
    private readPolygon(): string {
        this.expect('(');
        const rings = this.readRings();
        this.expect(')');
        return `(${rings.join(',')})`;
    }

    /** Reads members separated by commas, up to the closing parenthesis. */
    private readMembers(read: () => string): string[] {
        const members: string[] = [];
        for (;;) {
            members.push(read());
            this.skipWhitespace();
            if (this.text[this.pos] !== ',') {
                break;
            }
            this.pos++;
        }
        return members;
    }

    /**
     * The geometry type a type name stands for. A dimensioned name, e.g.
     * `POINTZ`, is not a plain value.
     */
    private resolveType(word: string): WktGeometryType {
        if ((WKT_GEOMETRY_TYPES as readonly string[]).includes(word)) {
            return word as WktGeometryType;
        }
        const isDimensioned = /(ZM|Z|M)$/.test(word);
        if (
            isDimensioned &&
            WKT_GEOMETRY_TYPES.some((type) => word.startsWith(type) && word !== type)
        ) {
            throw new WktSyntaxError('dimension');
        }
        throw new WktSyntaxError('syntax');
    }

    /** Reads the body of a geometry, without its type name. */
    private readBody(type: WktGeometryType): string {
        this.expect('(');
        switch (type) {
            case 'POINT': {
                const point = this.readPoint();
                this.expect(')');
                return point.text;
            }
            case 'MULTIPOINT': {
                const points = this.readMultiPointPoints();
                this.expect(')');
                return points.map((point) => point.text).join(',');
            }
            case 'LINESTRING': {
                const points = this.readPoints(2);
                this.expect(')');
                return points.map((point) => point.text).join(',');
            }
            case 'POLYGON': {
                const rings = this.readRings();
                this.expect(')');
                return rings.join(',');
            }
            case 'MULTILINESTRING': {
                const lines = this.readMembers(() => this.readLineString());
                this.expect(')');
                return lines.join(',');
            }
            case 'MULTIPOLYGON': {
                const polygons = this.readMembers(() => this.readPolygon());
                this.expect(')');
                return polygons.join(',');
            }
            case 'GEOMETRYCOLLECTION': {
                // A collection nests a read for every level, so the nesting
                // is bounded: a value that nests deeper than the bound is
                // refused instead of exhausting the stack.
                if (this.depth >= MAX_WKT_DEPTH) {
                    throw new WktSyntaxError('depth');
                }
                this.depth++;
                try {
                    const members = this.readMembers(() => this.readGeometry().text);
                    this.expect(')');
                    return members.join(',');
                } finally {
                    this.depth--;
                }
            }
        }
    }

    /**
     * Reads a geometry and returns it in its canonical form.
     */
    readGeometry(): ParsedWkt {
        const word = this.readWord();
        if (!word) {
            throw new WktSyntaxError('syntax');
        }
        const type = this.resolveType(word);
        this.skipWhitespace();
        if (this.text[this.pos] !== '(') {
            // `POINT EMPTY` and `POINT Z (1 2 3)` are values of their own
            // kind, not plain ones.
            const next = this.readWord();
            if (next === 'EMPTY') {
                throw new WktSyntaxError('empty');
            }
            if (next === 'Z' || next === 'M' || next === 'ZM') {
                throw new WktSyntaxError('dimension');
            }
            throw new WktSyntaxError('syntax');
        }
        return {type, text: `${type}(${this.readBody(type)})`};
    }
}

/**
 * Reads a plain two-dimensional WKT value.
 *
 * The value is the one a geometry column takes as text:
 *
 * - one of the seven standard geometry types — `POINT`, `LINESTRING`,
 *   `POLYGON`, `MULTIPOINT`, `MULTILINESTRING`, `MULTIPOLYGON` and
 *   `GEOMETRYCOLLECTION`;
 * - two-dimensional coordinates as numbers, with an optional sign and
 *   exponent, separated by a space; a number the number type cannot hold
 *   (`1e999`) is not a coordinate;
 * - a line string with at least two points, a ring with at least four points
 *   that closes on its first one, and a `MULTIPOINT` in the flat form
 *   (`MULTIPOINT(1 2,3 4)`) or in the nested form
 *   (`MULTIPOINT((1 2),(3 4))`).
 *
 * The type name is read in any case and the whitespace around the parts is
 * free. A collection nests at most {@link MAX_WKT_DEPTH} levels deep.
 *
 * Everything else is refused, because the write path of the drivers only
 * takes a plain value: an empty geometry (`POINT EMPTY`), a dimension
 * (`POINT Z (1 2 3)`), an EWKT value with an SRID (`SRID=4326;POINT(1 2)`), a
 * SQL function call (`ST_GeomFromText('POINT(1 2)')`) and a WKB hex string
 * are values of their own kind.
 *
 * The value is returned in its canonical form, which is what the drivers
 * recognize as WKT and wrap into `ST_GeomFromText`, and what a geometry
 * column reads back: an upper case type name, the flat form of a
 * `MULTIPOINT`, and no spaces around the separators.
 */
export function parseWkt(text: string): WktParseResult {
    const trimmed = text.trim();
    if (!trimmed) {
        return {ok: false, reason: 'syntax'};
    }
    if (isWkbHexString(trimmed)) {
        return {ok: false, reason: 'binary'};
    }
    if (isRawSqlFunction(trimmed)) {
        return {ok: false, reason: 'sql'};
    }
    if (/^SRID\s*=/i.test(trimmed)) {
        return {ok: false, reason: 'srid'};
    }
    const reader = new WktReader(trimmed);
    try {
        const geometry = reader.readGeometry();
        if (reader.hasMore()) {
            // Text after the value, e.g. `POINT(1 2); DROP TABLE t`, is not a
            // value.
            return {ok: false, reason: 'syntax'};
        }
        return {ok: true, value: geometry};
    } catch (error) {
        if (error instanceof WktSyntaxError) {
            return {ok: false, reason: error.reason};
        }
        // A stack overflow would be a `RangeError`: a value that nests deeper
        // than the bound is refused above, but a parser that throws at the
        // caller is worse than one that refuses a value.
        if (error instanceof RangeError) {
            return {ok: false, reason: 'syntax'};
        }
        throw error;
    }
}

/**
 * Why a spatial column cannot take a typed value.
 */
export type GeometryRefusalReason =
    /**
     * The column declares a coordinate system: a nonzero SRID, or one that is
     * not a number at all.
     */
    | 'srid'
    /**
     * The column is a geography column. Its coordinate system is WGS84 (4326)
     * whether it says so or not.
     */
    | 'geography'
    /**
     * The column is a native type of the dialect that is not a geometry,
     * e.g. a PostgreSQL `point` column.
     */
    | 'native'
    /**
     * The reference system of the column could not be read, so it may carry
     * one that this path cannot name.
     */
    | 'unknownSrid'
    /**
     * The column's geometry type is not one this path knows, e.g. a PostGIS
     * `geometry(CircularString)` or a dimensioned `POINTZ`.
     */
    | 'unknown';

/**
 * What a column accepts from a typed value, when it is a spatial column.
 */
export type GeometryColumnConstraint =
    /** The column is not spatial: a text is a value for it. */
    | {kind: 'none'}
    /** The column takes a WKT value of one of these types. */
    | {kind: 'wkt'; types: WktGeometryType[]}
    /** The column cannot take a typed value at all. */
    | {kind: 'refused'; reason: GeometryRefusalReason};

/** The spatial type a column declares. */
interface SpatialColumnType {
    /** The base type of the column: `GEOMETRY` or `GEOGRAPHY`. */
    base: 'GEOMETRY' | 'GEOGRAPHY';
    /** The shape the column declares, e.g. `POINT`. */
    subtype?: string;
    /** The reference system the column declares, as it was written. */
    srid?: string;
    /** The type does not read: the shape is not one this path knows. */
    malformed?: boolean;
    /** The type is a native type of the dialect, not a geometry. */
    native?: boolean;
    /** The reference system is not a number. */
    badSrid?: boolean;
    /** The reference system could not be read. */
    unknownSrid?: boolean;
}

/** The declared type of a spatial column: its name and its modifiers. */
const SPATIAL_TYPE = /^\s*([a-zA-Z]+)\s*(?:\(\s*([^()]*)\))?\s*$/;

/**
 * The reference system attribute MySQL reports on a spatial column:
 * `point SRID 4326`.
 *
 * MySQL keeps the reference system of a spatial column in an attribute of the
 * column definition, not in the type, so the driver reports it there.
 */
const SRID_ATTRIBUTE = /\s+SRID\s+(\d+)\s*$/i;

/**
 * The marker a spatial column carries when its reference system could not be
 * read: `point SRID unknown`.
 *
 * The marker is not a MySQL declaration, so it can never be written back as
 * one.
 */
const SRID_UNKNOWN_ATTRIBUTE = /\s+SRID\s+unknown\s*$/i;

/** A type that names a reference system but does not carry a number. */
const SRID_ATTRIBUTE_KEYWORD = /\s+SRID\b/i;

/**
 * The PostgreSQL types whose names are also WKT type names.
 *
 * PostgreSQL has native `point` and `polygon` types. They are not
 * geometries: they take their own syntax (`(1,2)`), not WKT, so a WKT value
 * built for them would be refused by the database.
 */
const POSTGRES_NATIVE_TYPES: ReadonlySet<string> = new Set(['POINT', 'POLYGON']);

/**
 * The MySQL name of a geometry collection column.
 *
 * MySQL 8 reports such a column as `geomcollection` in
 * `INFORMATION_SCHEMA.COLUMNS.DATA_TYPE` (WL#2388), while the WKT name of the
 * shape is `GEOMETRYCOLLECTION`.
 */
const MYSQL_GEOMETRY_COLLECTION_BASE = 'GEOMCOLLECTION';

/**
 * Reads the spatial type a column declares.
 *
 * `null` means the column is not spatial at all; the other answers are the
 * spatial type it declares. A base type that names a shape on its own is the
 * way MySQL reports a geometry column, but in a PostgreSQL dialect `point`
 * and `polygon` are native types instead.
 */
function readSpatialType(declared: string, postgresDialect: boolean): SpatialColumnType | null {
    const trimmed = declared.trim();
    // MySQL keeps the reference system of a spatial column in an attribute of
    // the type: `point SRID 4326`. The attribute belongs to a spatial
    // declaration only, so the base in front of it decides whether the
    // declaration is spatial at all: an ENUM member may name a reference
    // system too.
    const attribute = SRID_ATTRIBUTE.exec(trimmed);
    const unknownAttribute = attribute ? null : SRID_UNKNOWN_ATTRIBUTE.exec(trimmed);
    const keyword = attribute || unknownAttribute ? null : SRID_ATTRIBUTE_KEYWORD.exec(trimmed);
    const declaration = attribute
        ? trimmed.slice(0, attribute.index).trim()
        : unknownAttribute
          ? trimmed.slice(0, unknownAttribute.index).trim()
          : keyword
            ? trimmed.slice(0, keyword.index).trim()
            : trimmed;
    const rawBase = declaration.split('(')[0].trim().toUpperCase();
    // MySQL reports a geometry collection column as `geomcollection`, while
    // the WKT name of the shape is `GEOMETRYCOLLECTION`: the base is read in
    // the WKT name, so both spellings name the same shape.
    const base = rawBase === MYSQL_GEOMETRY_COLLECTION_BASE ? 'GEOMETRYCOLLECTION' : rawBase;
    const isSpatialBase =
        base === 'GEOMETRY' ||
        base === 'GEOGRAPHY' ||
        (WKT_GEOMETRY_TYPES as readonly string[]).includes(base);
    if (!isSpatialBase) {
        // Not a spatial declaration: the type is a plain one, or an ENUM whose
        // member names a reference system.
        return null;
    }
    if (keyword) {
        // The declaration names a reference system that is not a number: it
        // does not read.
        return {base: 'GEOMETRY', badSrid: true};
    }
    const srid = attribute ? attribute[1] : undefined;
    if (base !== 'GEOMETRY' && base !== 'GEOGRAPHY') {
        if (postgresDialect && POSTGRES_NATIVE_TYPES.has(base)) {
            // A native PostgreSQL type, not a geometry.
            return {base: 'GEOMETRY', native: true};
        }
        // The base type is the shape: MySQL reports `point` for a point
        // column, with the reference system in a separate attribute.
        return {base: 'GEOMETRY', subtype: base, srid, unknownSrid: !!unknownAttribute};
    }
    const match = SPATIAL_TYPE.exec(declaration);
    if (!match) {
        // The name says spatial, but the type does not read: fail closed.
        return {base: base as 'GEOMETRY' | 'GEOGRAPHY', malformed: true};
    }
    const type: SpatialColumnType = {
        base: base as 'GEOMETRY' | 'GEOGRAPHY',
        srid,
        unknownSrid: !!unknownAttribute,
    };
    const modifiers = (match[2] ?? '')
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
    modifiers.forEach((modifier, index) => {
        if (index === 0) {
            // The first modifier is the shape: `Point`, `PointZ`.
            type.subtype = modifier.toUpperCase();
            return;
        }
        if (index === 1) {
            // The second one is the reference system, which is a number.
            if (!/^\d+$/.test(modifier)) {
                type.badSrid = true;
                return;
            }
            type.srid = modifier;
            return;
        }
        // A third modifier: not a type this path knows.
        type.malformed = true;
    });
    return type;
}

/**
 * Whether the type carries the marker that says the reference system of a
 * spatial column could not be read.
 *
 * The marker belongs to the type in front of it, so a type that only says the
 * words in a member (`enum('SRID unknown','none')`) does not carry it.
 */
export function hasUnknownSrid(fullType: string): boolean {
    return SRID_UNKNOWN_ATTRIBUTE.test(fullType);
}

/**
 * What a spatial column accepts from a typed value.
 *
 * The full type says more than the base type (`geometry(Point,4326)`), so it
 * is read first; a base type names the type on its own (`point`, which is how
 * MySQL reports it). A column whose base type is the generic
 * `USER-DEFINED` of the PostgreSQL catalog is read through its full type.
 *
 * - A column that is not spatial takes a text: no constraint.
 * - A spatial column without a coordinate system — a bare `geometry`, or a
 *   shape with no SRID or with SRID 0 — takes a WKT value of the shape it
 *   declares.
 * - A spatial column that declares a coordinate system takes no typed value:
 *   the write path builds the value without a reference system, so the value
 *   would reach the database as SRID 0 and be refused there. A geography
 *   column always has one (WGS84), whether it says so or not.
 * - A spatial column whose type this path does not know takes no typed value
 *   either: a text that does not fit it must not be written silently.
 * - A native type of the dialect that is not a geometry takes no typed value:
 *   a PostgreSQL `point` column takes `(1,2)`, not WKT.
 * - The reference system a MySQL spatial column declares (`point SRID 4326`)
 *   counts as one: the write path builds the value without it, so the
 *   database would refuse the value.
 */
export function geometryColumnConstraint(
    colType?: string,
    fullType?: string,
    postgresDialect?: boolean,
): GeometryColumnConstraint {
    const declared = [fullType, colType]
        .filter((type): type is string => !!type)
        .map((type) => readSpatialType(type, postgresDialect === true))
        .find((type): type is SpatialColumnType => type !== null);
    if (!declared) {
        return {kind: 'none'};
    }
    if (declared.base === 'GEOGRAPHY') {
        return {kind: 'refused', reason: 'geography'};
    }
    if (declared.native) {
        // A native type of the dialect that is not a geometry: a WKT value is
        // not a value for it.
        return {kind: 'refused', reason: 'native'};
    }
    if (declared.malformed) {
        // The type does not read: fail closed.
        return {kind: 'refused', reason: 'unknown'};
    }
    if (declared.unknownSrid) {
        // The reference system of the column could not be read: it may carry
        // one that this path cannot name, so nothing is written into it blind.
        return {kind: 'refused', reason: 'unknownSrid'};
    }
    if (declared.badSrid) {
        // The reference system is not a number: the type does not read.
        return {kind: 'refused', reason: 'srid'};
    }
    if (declared.srid !== undefined) {
        // Only SRID 0 is a plain value: any other reference system makes the
        // column refuse the value the write path builds.
        if (declared.srid !== '0') {
            return {kind: 'refused', reason: 'srid'};
        }
    }
    if (declared.subtype !== undefined) {
        if (!(WKT_GEOMETRY_TYPES as readonly string[]).includes(declared.subtype)) {
            return {kind: 'refused', reason: 'unknown'};
        }
        return {kind: 'wkt', types: [declared.subtype as WktGeometryType]};
    }
    return {kind: 'wkt', types: [...WKT_GEOMETRY_TYPES]};
}
