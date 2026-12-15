import type {ConnectionTestProgressPayload} from '@/utils/connectionTest';
import type {BatchStatementResult} from '@/types/editor';
import type {AuthorizationLevel, TableTransferStatus} from './contract';
import type {SshAskpassRequest} from '@/types/askpass';
import type {RequestId} from './errors';
import type {AiActivityEvent, PendingApproval} from '@/types/ai';

export interface EventDefinition<Payload, Authorization extends AuthorizationLevel> {
    readonly payload: Payload;
    readonly authorization: Authorization;
}

/** A failed connection being recovered; a failed recovery arrives as `connection-health-failed`. */
export type ConnectionLifecycleEvent =
    | {connectionId: string; state: 'reconnecting'}
    | {connectionId: string; state: 'reconnected'; releasedSessions: number};

export interface EventMap {
    'session-transaction-state': EventDefinition<
        {session_id: string; in_transaction: boolean},
        'database'
    >;
    'connection-test-progress': EventDefinition<ConnectionTestProgressPayload, 'database'>;
    /** `generation` is the failed hold's, as `register_active_connection` returned it (web only). */
    'connection-health-failed': EventDefinition<
        {connectionId: string; error: string; generation?: number},
        'database'
    >;
    'connection-lifecycle': EventDefinition<ConnectionLifecycleEvent, 'database'>;
    'connections:active-changed': EventDefinition<string[], 'database'>;
    'database-dropped': EventDefinition<{connectionId: string; database: string}, 'database'>;
    'schema-changed': EventDefinition<{connectionId: string}, 'database'>;
    'batch-statement-complete': EventDefinition<
        {batch_id: string; index: number; statement: BatchStatementResult},
        'database'
    >;
    'transactional-batch-progress': EventDefinition<
        {batchId: string; completedBatches: number; totalBatches: number},
        'database'
    >;
    'query-status': EventDefinition<
        {
            requestId: RequestId;
            connectionId: string;
            status: 'started' | 'completed' | 'failed';
        },
        'database'
    >;
    'query-cancelled': EventDefinition<{requestId: RequestId; connectionId: string}, 'database'>;
    dump_progress: EventDefinition<
        {
            connection_id: string;
            tables_processed: number;
            total_tables: number;
            percentage: number;
            current_operation: string;
        },
        'database'
    >;
    import_progress: EventDefinition<
        {
            connection_id: string;
            statements_executed: number;
            total_statements: number;
            percentage: number;
            current_operation: string;
        },
        'database'
    >;
    table_transfer_progress: EventDefinition<
        {
            transfer_id: string;
            table_index: number;
            total_tables: number;
            source_table: string;
            target_table: string;
            status: TableTransferStatus;
            rows_read: number;
            rows_written: number;
            rows_skipped: number;
            estimated_rows: number | null;
        },
        'database'
    >;
    export_progress: EventDefinition<{connection_id: string; rows_processed: number}, 'database'>;
    'ssh-askpass://request': EventDefinition<SshAskpassRequest, 'sensitive'>;
    'ssh-askpass://dismiss': EventDefinition<number, 'sensitive'>;
    'ai://pending_approval': EventDefinition<PendingApproval, 'sensitive'>;
    'ai://activity': EventDefinition<AiActivityEvent, 'sensitive'>;
    'theme-catalog-changed': EventDefinition<null, 'session'>;
    'ui-state://changed': EventDefinition<{key: string; value: unknown}, 'session'>;
    'connection-metadata-invalidated': EventDefinition<
        {connectionId?: string; driverId?: string},
        'database'
    >;
    'tabularis://plugin-activated': EventDefinition<{pluginId: string}, 'database'>;
    'tabularis://ai-providers-changed': EventDefinition<null, 'session'>;
    'tabularis://plugin-installed': EventDefinition<{slug: string}, 'session'>;
    /** Desktop-only: files are waiting in `consume_pending_data_files`. */
    'tabularis://open-data-files': EventDefinition<null, 'local-admin'>;
}

export type EventName = keyof EventMap;
export type EventPayload<K extends EventName> = EventMap[K]['payload'];
export type EventAuthorization<K extends EventName> = EventMap[K]['authorization'];

export type EventEnvelope<K extends EventName = EventName> = {
    [E in K]: {
        event: E;
        payload: EventPayload<E>;
        requestId?: RequestId;
        sequence?: number;
    };
}[K];

export type Unsubscribe = () => void;

export interface EventSubscriber {
    subscribe<K extends EventName>(
        event: K,
        handler: (payload: EventPayload<K>) => void,
    ): Promise<Unsubscribe>;
}

/** Runtime counterpart of the event contract, checked against every event's authorization. */
export const EVENT_AUTHORIZATION = {
    'session-transaction-state': 'database',
    'connection-test-progress': 'database',
    'connection-health-failed': 'database',
    'connection-lifecycle': 'database',
    'connections:active-changed': 'database',
    'database-dropped': 'database',
    'schema-changed': 'database',
    'batch-statement-complete': 'database',
    'transactional-batch-progress': 'database',
    'query-status': 'database',
    'query-cancelled': 'database',
    dump_progress: 'database',
    import_progress: 'database',
    table_transfer_progress: 'database',
    export_progress: 'database',
    'ssh-askpass://request': 'sensitive',
    'ssh-askpass://dismiss': 'sensitive',
    'ai://pending_approval': 'sensitive',
    'ai://activity': 'sensitive',
    'theme-catalog-changed': 'session',
    'ui-state://changed': 'session',
    'connection-metadata-invalidated': 'database',
    'tabularis://plugin-activated': 'database',
    'tabularis://ai-providers-changed': 'session',
    'tabularis://plugin-installed': 'session',
    'tabularis://open-data-files': 'local-admin',
} satisfies {[K in EventName]: EventAuthorization<K>};
