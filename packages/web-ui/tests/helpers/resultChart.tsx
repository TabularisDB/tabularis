import {fireEvent} from '@testing-library/react';
import {loadResultChart} from '@/components/ui/loadResultChart';

export async function preloadChartOnPointerEnter(button: HTMLElement): Promise<void> {
    fireEvent.pointerEnter(button);
    await loadResultChart();
}
