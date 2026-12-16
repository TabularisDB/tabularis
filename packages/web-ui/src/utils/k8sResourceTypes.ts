/** Every resource type that the port-forward supports, in the order the UI offers them. */
export const K8S_RESOURCE_TYPES = [
    'service',
    'pod',
    'deployment',
    'replicaset',
    'statefulset',
] as const;

export type K8sResourceType = (typeof K8S_RESOURCE_TYPES)[number];

export function isK8sResourceType(value: unknown): value is K8sResourceType {
    return (K8S_RESOURCE_TYPES as readonly unknown[]).includes(value);
}
