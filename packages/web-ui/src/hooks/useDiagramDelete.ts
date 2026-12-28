import type {KeyboardEvent} from 'react';
import {useReactFlow} from '@xyflow/react';

// React Flow's deleteKeyCode listens on document, including other split panes.
// Only a focused graph element owns Backspace, not its controls or their portals.
export function useDiagramDelete(enabled: boolean) {
    const {getNodes, getEdges, deleteElements} = useReactFlow();
    return (event: KeyboardEvent<HTMLDivElement>) => {
        if (
            !enabled ||
            event.key !== 'Backspace' ||
            event.defaultPrevented ||
            event.ctrlKey ||
            event.metaKey ||
            event.altKey ||
            event.shiftKey ||
            event.nativeEvent.isComposing ||
            !(event.target instanceof Element) ||
            event.target !== document.activeElement ||
            !event.target.matches(
                '.react-flow__node, .react-flow__edge, .react-flow__nodesselection-rect',
            ) ||
            document.querySelector('[aria-modal="true"]')
        )
            return;
        event.preventDefault();
        void deleteElements({
            nodes: getNodes().filter((node) => node.selected),
            edges: getEdges().filter((edge) => edge.selected),
        });
    };
}
