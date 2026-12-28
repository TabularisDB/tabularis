import {describe, expect, it} from 'vitest';
import {buildResultMap} from '@/utils/resultMap';
import {formatMapAsGeoJson} from '@/utils/resultMapExport';
import type {QueryResult} from '@/types/editor';

const result = (columns: string[], rows: unknown[][]) =>
    ({columns, rows, affected_rows: 0}) as QueryResult;

const exportMap = (source: QueryResult, lat: number, lon: number, properties: number[] = []) =>
    JSON.parse(
        formatMapAsGeoJson(source, buildResultMap(source, {lat, lon}).points, properties),
    ) as {type: string; features: Record<string, unknown>[]};

describe('formatMapAsGeoJson', () => {
    it('writes one point per plotted row, in result order, as [longitude, latitude]', () => {
        // The map walks its markers west to east, so the result order has to be restored.
        const stops = result(
            ['stop', 'lat', 'lon'],
            [
                ['A', 35.7, 139.7],
                ['B', '-33.9', '18.4'],
                ['skipped', null, 5],
                ['C', 35.7, 139.7],
                ['Null Island', 0, 0],
            ],
        );
        expect(exportMap(stops, 1, 2, [0])).toEqual({
            type: 'FeatureCollection',
            features: (
                [
                    ['A', [139.7, 35.7]],
                    ['B', [18.4, -33.9]],
                    ['C', [139.7, 35.7]],
                    ['Null Island', [0, 0]],
                ] as const
            ).map(([stop, coordinates]) => ({
                type: 'Feature',
                geometry: {type: 'Point', coordinates},
                properties: {stop},
            })),
        });
    });

    it('writes only the picked columns, and none when nothing is picked', () => {
        const source = result(['id', 'lat', 'lon', 'phone'], [[1, 10, 20, '555']]);
        expect(exportMap(source, 1, 2).features[0].properties).toEqual({});
        expect(exportMap(source, 1, 2, [0]).features[0].properties).toEqual({id: 1});
    });

    it('keeps the type of each value, nulls included', () => {
        const row = [1, 2, 0, false, null, '', '007', '9007199254740993', {a: [1]}];
        const columns = ['lat', 'lon', 'zero', 'no', 'none', 'blank', 'code', 'big', 'json'];
        const {features} = exportMap(result(columns, [row]), 0, 1, [2, 3, 4, 5, 6, 7, 8]);
        expect(features[0].properties).toEqual({
            zero: 0,
            no: false,
            none: null,
            blank: '',
            code: '007',
            big: '9007199254740993',
            json: {a: [1]},
        });
    });

    it('gives a repeated column name its own key, whichever copies are picked', () => {
        const source = result(['id', 'lat', 'lon', 'id', 'id_1'], [[1, 10, 20, 2, 3]]);
        expect(exportMap(source, 1, 2, [0, 3, 4]).features[0].properties).toEqual({
            id: 1,
            id_2: 2,
            id_1: 3,
        });
        expect(exportMap(source, 1, 2, [3]).features[0].properties).toEqual({id_2: 2});
    });
});
