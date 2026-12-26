import {describe, it, expect, vi} from 'vitest';
import {fireEvent, render, screen} from '@testing-library/react';
import {ResultViewToggle} from '@/components/ui/ResultViewToggle';
import {preloadResultChart} from '@/components/ui/loadResultChart';
import {preloadResultMap} from '@/components/ui/loadResultMap';
import {preloadResultPivot} from '@/components/ui/loadResultPivot';

vi.mock('@/components/ui/loadResultChart', () => ({preloadResultChart: vi.fn()}));
vi.mock('@/components/ui/loadResultMap', () => ({preloadResultMap: vi.fn()}));
vi.mock('@/components/ui/loadResultPivot', () => ({preloadResultPivot: vi.fn()}));

describe('ResultViewToggle', () => {
    it('exposes a named group of two buttons with their pressed state', () => {
        render(<ResultViewToggle view="grid" onChange={vi.fn()} />);
        expect(
            screen.getByRole('group', {name: 'editor.resultChart.viewLabel'}),
        ).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'editor.resultChart.viewGrid'})).toHaveAttribute(
            'aria-pressed',
            'true',
        );
        expect(screen.getByRole('button', {name: 'editor.resultChart.viewChart'})).toHaveAttribute(
            'aria-pressed',
            'false',
        );
    });

    it('offers Pivot and Map views and reports them', () => {
        const onChange = vi.fn();
        render(<ResultViewToggle view="map" onChange={onChange} />);
        expect(screen.getAllByRole('button')).toHaveLength(4);
        expect(screen.getByRole('button', {name: 'editor.resultMap.viewMap'})).toHaveAttribute(
            'aria-pressed',
            'true',
        );
        fireEvent.click(screen.getByRole('button', {name: 'editor.resultPivot.viewPivot'}));
        expect(onChange).toHaveBeenCalledWith('pivot');
        fireEvent.click(screen.getByRole('button', {name: 'editor.resultChart.viewGrid'}));
        expect(onChange).toHaveBeenCalledWith('grid');
    });

    it('starts loading the pivot view when Pivot is hovered or focused', () => {
        render(<ResultViewToggle view="grid" onChange={vi.fn()} />);
        const preloadPivot = vi.mocked(preloadResultPivot);
        const preloadChart = vi.mocked(preloadResultChart);
        preloadPivot.mockClear();
        preloadChart.mockClear();
        const pivot = screen.getByRole('button', {name: 'editor.resultPivot.viewPivot'});
        fireEvent.pointerEnter(pivot);
        fireEvent.focus(pivot);
        expect(preloadPivot).toHaveBeenCalledTimes(2);
        expect(preloadChart).not.toHaveBeenCalled();
    });

    it('starts loading the map, and only the map, when Map is hovered or focused', () => {
        render(<ResultViewToggle view="grid" onChange={vi.fn()} />);
        const preloadMap = vi.mocked(preloadResultMap);
        const preloadChart = vi.mocked(preloadResultChart);
        preloadMap.mockClear();
        preloadChart.mockClear();
        const map = screen.getByRole('button', {name: 'editor.resultMap.viewMap'});
        fireEvent.pointerEnter(map);
        fireEvent.focus(map);
        expect(preloadMap).toHaveBeenCalledTimes(2);
        expect(preloadChart).not.toHaveBeenCalled();
    });

    it('reports the chosen view', () => {
        const onChange = vi.fn();
        render(<ResultViewToggle view="grid" onChange={onChange} />);
        fireEvent.click(screen.getByRole('button', {name: 'editor.resultChart.viewChart'}));
        expect(onChange).toHaveBeenCalledWith('chart');
    });

    it('uses native buttons with a visible focus style', () => {
        render(<ResultViewToggle view="chart" onChange={vi.fn()} />);
        for (const button of screen.getAllByRole('button')) {
            expect(button.tagName).toBe('BUTTON');
            expect(button).toHaveAttribute('type', 'button');
            expect(button.className).toContain('focus-visible:outline-focus');
        }
    });

    it('starts loading the chart when Chart is hovered or focused', () => {
        render(<ResultViewToggle view="grid" onChange={vi.fn()} />);
        const preload = vi.mocked(preloadResultChart);
        preload.mockClear();

        fireEvent.pointerEnter(screen.getByRole('button', {name: 'editor.resultChart.viewGrid'}));
        expect(preload).not.toHaveBeenCalled();

        fireEvent.pointerEnter(screen.getByRole('button', {name: 'editor.resultChart.viewChart'}));
        expect(preload).toHaveBeenCalledTimes(1);

        fireEvent.focus(screen.getByRole('button', {name: 'editor.resultChart.viewChart'}));
        expect(preload).toHaveBeenCalledTimes(2);
    });
});
