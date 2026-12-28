import {describe, expect, it} from 'vitest';
import {isK8sResourceType, K8S_RESOURCE_TYPES} from '@/utils/k8sResourceTypes';

describe('k8sResourceTypes', () => {
    it('lists the five supported resource types in UI order', () => {
        expect(K8S_RESOURCE_TYPES).toEqual([
            'service',
            'pod',
            'deployment',
            'replicaset',
            'statefulset',
        ]);
    });

    it.each(['service', 'pod', 'deployment', 'replicaset', 'statefulset'])(
        'accepts %s',
        (value) => {
            expect(isK8sResourceType(value)).toBe(true);
        },
    );

    it.each([['job'], [''], [undefined], [null], ['Pod'], [42]])('rejects %j', (value) => {
        expect(isK8sResourceType(value)).toBe(false);
    });
});
