/**
 * SSH connection utilities
 * Extracted for testability and reusability
 */

import type {
    DockerContainerInfo,
    SshConnection,
    SshConnectionInput,
    SshTestRequest,
    TypedCommandCaller,
} from '@/api/contract';
import {TauriTransport} from '@/api/transports/tauriTransport';

export type {DockerContainerInfo, SshConnection, SshConnectionInput} from '@/api/contract';

const legacyTauriClient = new TauriTransport();

function commandClient(client?: TypedCommandCaller): TypedCommandCaller {
    return client ?? legacyTauriClient;
}

/**
 * Load all SSH connections
 */
export async function loadSshConnections(client?: TypedCommandCaller): Promise<SshConnection[]> {
    try {
        return await commandClient(client).call('get_ssh_connections', undefined);
    } catch (error) {
        console.error('Failed to load SSH connections:', error);
        return [];
    }
}

/**
 * Normalize SSH params: normalize empty strings to undefined
 */
function normalizeSshParams(ssh: Partial<SshConnection>): Partial<SshConnection> {
    const result: Partial<SshConnection> = {...ssh};

    // Normalize empty strings to undefined for all optional fields
    if (ssh.key_file !== undefined && !ssh.key_file?.trim()) {
        result.key_file = undefined;
    }

    if (ssh.password !== undefined && !ssh.password?.trim()) {
        result.password = undefined;
    }

    if (ssh.key_passphrase !== undefined && !ssh.key_passphrase?.trim()) {
        result.key_passphrase = undefined;
    }

    if (ssh.jump_host_id !== undefined && !ssh.jump_host_id?.trim()) {
        result.jump_host_id = undefined;
    }

    return result;
}

/**
 * Save a new SSH connection
 */
export async function saveSshConnection(
    name: string,
    ssh: SshConnectionInput,
    client?: TypedCommandCaller,
): Promise<SshConnection> {
    return await commandClient(client).call('save_ssh_connection', {
        name,
        ssh: normalizeSshParams(ssh),
    });
}

/**
 * Update an existing SSH connection
 */
export async function updateSshConnection(
    id: string,
    name: string,
    ssh: SshConnectionInput,
    client?: TypedCommandCaller,
): Promise<SshConnection> {
    return await commandClient(client).call('update_ssh_connection', {
        id,
        name,
        ssh: normalizeSshParams(ssh),
    });
}

/**
 * Delete an SSH connection
 */
export async function deleteSshConnection(id: string, client?: TypedCommandCaller): Promise<void> {
    await commandClient(client).call('delete_ssh_connection', {id});
}

/**
 * Test an SSH connection
 * @param options.dbConnectionId Saved database connection whose inline SSH
 *   secrets (stored in the keychain under the DB connection id) may be used
 *   as a fallback when the form did not re-enter them.
 * @returns Success message if connection works
 * @throws Error with message if connection fails
 */
export async function testSshConnection(
    ssh: Partial<SshConnection>,
    options: {dbConnectionId?: string; progressId?: string} = {},
    client?: TypedCommandCaller,
): Promise<string> {
    return await commandClient(client).call(
        'test_ssh_connection',
        {
            ssh: {
                ...normalizeSshParams(ssh),
                connection_id: ssh.id,
                db_connection_id: options.dbConnectionId,
                progress_id: options.progressId,
            },
        },
        {deadlineMs: 180_000},
    );
}

/** The test request for a saved SSH profile; the backend restores its secrets by id. */
export function sshProfileRequest(ssh: SshConnection): SshTestRequest {
    return {...normalizeSshParams(ssh), connection_id: ssh.id};
}

/** Running containers on the SSH host, or on this machine without `ssh`. */
export async function listDockerContainers(
    ssh: Partial<SshConnection> | null,
    options: {dbConnectionId?: string} = {},
    client?: TypedCommandCaller,
): Promise<DockerContainerInfo[]> {
    return await commandClient(client).call(
        'list_docker_containers',
        ssh
            ? {
                  ssh: {
                      ...normalizeSshParams(ssh),
                      connection_id: ssh.id,
                      db_connection_id: options.dbConnectionId,
                  },
              }
            : {},
        {deadlineMs: 180_000},
    );
}

export const MAX_SSH_JUMP_HOPS = 5;

function countOutgoingJumpHops(
    startId: string,
    byId: Map<string, SshConnection>,
    blockedId: string | null,
): number | null {
    const visited = new Set<string>();
    if (blockedId) visited.add(blockedId);
    let hops = 0;
    let currentId: string | undefined = startId;
    while (currentId) {
        if (visited.has(currentId)) return null;
        visited.add(currentId);
        const next = byId.get(currentId);
        if (!next) return null;
        hops += 1;
        if (hops > MAX_SSH_JUMP_HOPS) return null;
        currentId = next.jump_host_id?.trim() || undefined;
    }
    return hops;
}

function maxUpstreamDependentsDepth(targetId: string, connections: SshConnection[]): number {
    let maxDepth = 0;
    const queue: Array<{id: string; depth: number}> = [{id: targetId, depth: 0}];
    const visited = new Set<string>([targetId]);
    while (queue.length > 0) {
        const current = queue.shift()!;
        if (current.depth > maxDepth) maxDepth = current.depth;
        for (const conn of connections) {
            if (conn.jump_host_id?.trim() === current.id && !visited.has(conn.id)) {
                visited.add(conn.id);
                queue.push({id: conn.id, depth: current.depth + 1});
            }
        }
    }
    return maxDepth;
}

/**
 * Returns SSH profiles that can safely serve as jump host for `editingId`
 * without introducing a cycle or exceeding MAX_SSH_JUMP_HOPS (including any
 * profiles that already jump through `editingId`).
 */
export function getAvailableJumpHosts(
    connections: SshConnection[],
    editingId: string | null,
): SshConnection[] {
    const byId = new Map(connections.map((c) => [c.id, c]));
    const upstreamDepth = editingId ? maxUpstreamDependentsDepth(editingId, connections) : 0;
    return connections.filter((candidate) => {
        if (editingId && candidate.id === editingId) return false;
        const outgoingHops = countOutgoingJumpHops(candidate.id, byId, editingId);
        if (outgoingHops === null) return false;
        return outgoingHops + upstreamDepth <= MAX_SSH_JUMP_HOPS;
    });
}

/**
 * Formats a profile's jump-host chain outermost-first (e.g. "Outer -> Inner"),
 * or returns null if the profile connects directly.
 */
export function formatJumpChainLabel(
    conn: SshConnection,
    connections: SshConnection[],
): string | null {
    const firstId = conn.jump_host_id?.trim();
    if (!firstId) return null;
    const byId = new Map(connections.map((c) => [c.id, c]));
    const visited = new Set<string>([conn.id]);
    const names: string[] = [];
    let currentId: string | undefined = firstId;
    while (currentId && names.length < MAX_SSH_JUMP_HOPS) {
        if (visited.has(currentId)) break;
        visited.add(currentId);
        const hop = byId.get(currentId);
        if (!hop) break;
        names.push(hop.name);
        currentId = hop.jump_host_id?.trim() || undefined;
    }
    if (names.length === 0) return null;
    names.reverse();
    return names.join(' \u2192 ');
}

/**
 * Format an SSH connection for display
 */
export function formatSshConnectionString(ssh: SshConnection): string {
    return `${ssh.user}@${ssh.host}:${ssh.port}`;
}

/**
 * Validate SSH connection parameters
 */
export interface SshValidationResult {
    isValid: boolean;
    error?: string;
    /** Names the rule that failed, so the screen can show it in the user's language. */
    code?: 'name' | 'host' | 'user' | 'port' | 'authType' | 'password';
}

export function validateSshConnection(
    ssh: Partial<SshConnection>,
    options: {allowEmptyPassword?: boolean} = {},
): SshValidationResult {
    const {allowEmptyPassword = false} = options;
    if (!ssh.name || ssh.name.trim() === '') {
        return {isValid: false, error: 'Connection name is required', code: 'name'};
    }

    if (!ssh.host || ssh.host.trim() === '') {
        return {isValid: false, error: 'SSH host is required', code: 'host'};
    }

    if (!ssh.user || ssh.user.trim() === '') {
        return {isValid: false, error: 'SSH user is required', code: 'user'};
    }

    if (ssh.port !== undefined && (ssh.port < 1 || ssh.port > 65535)) {
        return {isValid: false, error: 'SSH port must be between 1 and 65535', code: 'port'};
    }

    if (!ssh.auth_type) {
        return {isValid: false, error: 'Authentication type is required', code: 'authType'};
    }

    // Validate based on auth type
    if (ssh.auth_type === 'password' && !allowEmptyPassword) {
        if (!ssh.password || ssh.password.trim() === '') {
            return {
                isValid: false,
                error: 'Password is required for password authentication',
                code: 'password',
            };
        }
    }
    // For ssh_key type, both key_file and key_passphrase are optional

    return {isValid: true};
}
