import {render, screen} from '@testing-library/react';
import {describe, it, expect} from 'vitest';
import {RailIndicator} from '@/components/layout/sidebar/RailIndicator';

describe('RailIndicator', () => {
    it('renders the full pill when active', () => {
        render(<RailIndicator isActive={true} />);

        const indicator = screen.getByTestId('rail-indicator');
        expect(indicator).toHaveClass('h-8', 'opacity-100');
        expect(indicator).not.toHaveClass('group-hover:opacity-100');
    });

    it('renders the short hover-only pill when inactive', () => {
        render(<RailIndicator isActive={false} />);

        const indicator = screen.getByTestId('rail-indicator');
        expect(indicator).toHaveClass('h-4', 'opacity-0', 'group-hover:opacity-100');
        expect(indicator).not.toHaveClass('h-8');
    });

    it('defaults to start-0 positioning', () => {
        render(<RailIndicator isActive={false} />);

        expect(screen.getByTestId('rail-indicator')).toHaveClass('start-0');
    });

    it('applies custom positioning classes', () => {
        render(<RailIndicator isActive={false} className="-start-2" />);

        const indicator = screen.getByTestId('rail-indicator');
        expect(indicator).toHaveClass('-start-2');
        expect(indicator).not.toHaveClass('start-0');
    });
});
