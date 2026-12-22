import {useIamMfaPrompt} from '@/hooks/useIamMfaPrompt';
import {IamMfaModal} from './IamMfaModal';

/**
 * Listens for `iam-mfa://request` events emitted while an AWS RDS IAM
 * connection generates a fresh auth token and presents one prompt at a time.
 * Mounted once at the App level so it appears over any active modal or page.
 */
export function IamMfaGate() {
    const {current, respond} = useIamMfaPrompt();
    if (!current) return null;

    return (
        <IamMfaModal
            key={current.id}
            isOpen
            request={current}
            onSubmit={(code) => {
                respond(current.id, code).catch(() => {});
            }}
            onClose={() => {
                respond(current.id, null).catch(() => {});
            }}
        />
    );
}
