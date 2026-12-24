import type {TypedCommandCaller} from '@/api/contract';

interface ConnectionParams {
    driver: string;
    host?: string;
    port?: number;
    username?: string;
    password?: string;
    /** Raw driver-specific connection URI, restored from the OS keychain by the host. */
    connection_uri?: string;
    /** True when the URI can be restored from the OS keychain. */
    connection_uri_in_keychain?: boolean;
    database: string | string[];
    ssl_mode?: string;
    ssh_enabled?: boolean;
    ssh_connection_id?: string;
    ssh_host?: string;
    ssh_port?: number;
    ssh_user?: string;
    ssh_password?: string;
    ssh_key_file?: string;
    ssh_key_passphrase?: string;
    ssh_allow_passphrase_prompt?: boolean;
    unix_socket_path?: string;
    save_in_keychain?: boolean;
    credential_profile_id?: string;
    use_iam_auth?: boolean;
    iam_auto_generate_token?: boolean;
    iam_aws_profile?: string;
    iam_aws_region?: string;
    iam_prompt_mfa?: boolean;
    /** Opaque plugin-specific connection fields, persisted as-is and forwarded
     * verbatim to the driver/plugin. */
    extra?: Record<string, string>;
    /** Connection pooler mode for PgBouncer / transaction-mode poolers. */
    pooler_mode?: string;
    /** Seconds to wait for a new connection; unset keeps the driver default. */
    connect_timeout_secs?: number;
    /** Seconds a statement may run before it is cancelled on the server; unset or 0 means no limit. */
    query_timeout_secs?: number;
}

export interface SavedConnectionWithCredentials {
    id: string;
    name: string;
    plugin_secret_keys?: string[];
    params: ConnectionParams;
}

export async function fetchConnectionWithCredentials(
    client: Pick<TypedCommandCaller, 'call'>,
    id: string,
): Promise<SavedConnectionWithCredentials> {
    return client.call('get_connection_by_id', {id});
}
