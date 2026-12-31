import type {QueryResult} from '@/types/editor';
import {jsonExportKeys, rowToResultObject} from './clipboard';
import type {MapPoint} from './resultMap';

/**
 * The plotted rows as a GeoJSON FeatureCollection (RFC 7946): one Point per row,
 * in result order, with only the columns in `properties`. Repeated column names
 * get the same keys as the JSON export.
 */
export function formatMapAsGeoJson(
    result: QueryResult,
    points: readonly MapPoint[],
    properties: readonly number[],
): string {
    const keys = jsonExportKeys(result.columns);
    const names = properties.map((c) => keys[c]);
    const features = points
        .flatMap(({lat, lon, rows}) => rows.map((row) => ({row, lat, lon})))
        .sort((a, b) => a.row - b.row)
        .map(({row, lat, lon}) => ({
            type: 'Feature',
            geometry: {type: 'Point', coordinates: [lon, lat]},
            properties: rowToResultObject(
                names,
                properties.map((c) => result.rows[row]?.[c]),
            ),
        }));
    return JSON.stringify({type: 'FeatureCollection', features});
}
