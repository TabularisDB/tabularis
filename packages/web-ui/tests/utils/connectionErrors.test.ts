import {describe, it, expect} from 'vitest';
import {classifyConnectionError, sanitizeErrorDetail} from '@/utils/connectionErrors';

describe('sanitizeErrorDetail', () => {
    it('redacts credentials embedded in connection URLs', () => {
        expect(
            sanitizeErrorDetail('failed to connect to mysql://root:s3cret@db.example.com:3306'),
        ).toBe('failed to connect to mysql://root:[redacted]@db.example.com:3306');
    });

    it('redacts password key-value pairs', () => {
        expect(sanitizeErrorDetail('options: host=db password=hunter2 port=5432')).toBe(
            'options: host=db password=[redacted] port=5432',
        );
    });

    it('leaves ordinary messages untouched', () => {
        expect(sanitizeErrorDetail('Connection refused (os error 111)')).toBe(
            'Connection refused (os error 111)',
        );
    });
});

describe('classifyConnectionError', () => {
    it('classifies SSH authentication failures', () => {
        for (const raw of [
            'SSH password auth failed: server rejected',
            'SSH key auth failed: invalid passphrase',
            'SSH authentication failed (authenticated=false)',
            'SSH authentication timed out after 30 seconds',
            'ssh: Permission denied (publickey,password)',
            'SSH connection failed: ssh: Permission denied (publickey,password).',
            'SSH process exited prematurely with status: exit status: 255.\nStderr: Permission denied (publickey,password).\nStdout: ',
        ]) {
            const result = classifyConnectionError(raw);
            expect(result.kind).toBe('ssh-auth');
            expect(result.summaryKey).toBe('connectionErrors.ssh-auth.summary');
            expect(result.recoveryKey).toBe('connectionErrors.ssh-auth.recovery');
        }
    });

    it('classifies unreachable SSH servers', () => {
        for (const raw of [
            'Failed to connect to SSH server: connection refused',
            'Timed out waiting for SSH tunnel to establish connection.',
            'Timed out waiting for SSH tunnel to establish connection.\nSSH stderr: Authorized users only. All activity may be monitored.',
            'Timed out waiting for SSH tunnel to establish connection.\nSSH stderr: debug1: Authentications that can continue: publickey,password\ndebug1: Next authentication method: publickey',
            'Timed out waiting for SSH tunnel to establish connection.\nSSH stderr: debug1: identity file /home/user/.ssh/keyring type -1',
            'The SSH host could not connect to bastion2:22: connect failed: Connection refused\nTimed out waiting for SSH tunnel to establish connection.\nSSH stderr: debug1: Authentications that can continue: publickey',
            'The SSH host could not connect to bastion-keyring.internal:22: connect failed: Connection refused',
            'The SSH host could not connect to auth-keyring.internal:22: connect failed: Connection refused',
            'The SSH host could not connect to db.internal:5432: connect_to db.internal port 5432: failed.',
            'SSH connection failed: ssh: Could not resolve hostname bastion-keyring.invalid: Name or service not known',
            'Failed to connect to SSH server bastion-keyring.invalid:22: failed to lookup address information: Name or service not known',
            'SSH process exited prematurely with status: exit status: 255.\nStderr: connect to host bastion-keyring.internal port 22: Connection refused\nStdout: ',
            'SSH process exited prematurely with status: 255.\nStderr: Authorized users only.\nkex_exchange_identification: Connection closed by remote host\nStdout: ',
            'SSH process exited prematurely with status: 255.\nStderr: kex_exchange',
            "Failed to launch system ssh: No such file. Ensure 'ssh' is in PATH.",
        ]) {
            expect(classifyConnectionError(raw).kind).toBe('ssh-unreachable');
        }
    });

    it('classifies generic SSH errors', () => {
        expect(classifyConnectionError('Missing SSH Host').kind).toBe('ssh');
    });

    it('classifies database authentication failures', () => {
        for (const raw of [
            "Access denied for user 'root'@'10.0.0.1' (using password: YES)",
            'FATAL: password authentication failed for user "app"',
        ]) {
            expect(classifyConnectionError(raw).kind).toBe('db-auth');
        }
    });

    it('classifies network failures', () => {
        for (const raw of [
            'Connection refused (os error 111)',
            'connection timed out',
            'Name or service not known',
        ]) {
            expect(classifyConnectionError(raw).kind).toBe('network');
        }
    });

    it('points network failures at the tunnel when SSH is enabled', () => {
        const result = classifyConnectionError('Connection refused (os error 111)', {
            sshEnabled: true,
        });
        expect(result.kind).toBe('ssh-unreachable');
    });

    it('classifies missing databases', () => {
        for (const raw of [
            "Unknown database 'shop'",
            'database "shop" does not exist',
            'Database file not found: /tmp/db.sqlite',
        ]) {
            expect(classifyConnectionError(raw).kind).toBe('db-not-found');
        }
    });

    it('falls back to unknown without a recovery hint', () => {
        const result = classifyConnectionError('something exploded');
        expect(result.kind).toBe('unknown');
        expect(result.recoveryKey).toBeNull();
        expect(result.detail).toBe('something exploded');
    });
});

describe('classifyConnectionError with AWS SSM', () => {
    it('keeps an IAM denial out of the database-auth bucket', () => {
        const raw =
            'The AWS SSM session ended before the port was open (exit status 254).\n\n' +
            'Access denied. The caller needs ssm:StartSession on this target.\n\n' +
            'AWS output:\nAn error occurred (AccessDeniedException)';

        expect(classifyConnectionError(raw).kind).toBe('ssm');
    });

    it('classifies a missing AWS CLI as an SSM failure, not a network one', () => {
        const raw =
            'Failed to launch the AWS CLI: No such file or directory (os error 2). ' +
            'Install the AWS CLI v2 and the Session Manager plugin.';

        expect(classifyConnectionError(raw).kind).toBe('ssm');
    });

    it('blames the session when the driver cannot reach the forwarded port', () => {
        const raw = 'Connection refused (os error 61)';

        expect(classifyConnectionError(raw, {ssmEnabled: true}).kind).toBe('ssm');
        expect(classifyConnectionError(raw).kind).toBe('network');
    });

    it('leaves ordinary database failures alone', () => {
        expect(
            classifyConnectionError("Access denied for user 'root'@'localhost'", {
                ssmEnabled: true,
            }).kind,
        ).toBe('db-auth');
    });
});

describe('classifyConnectionError with keychain failures', () => {
    // Secret Service timeout as reported in #932: it mentions a timeout and a
    // broken connection, which must not be read as an unreachable SSH server.
    const dbusTimeout =
        'Platform secure storage failure: DBus error: Did not receive a reply. Possible causes include: the remote application did not send a reply, the message bus security policy blocked the reply, the reply timeout expired, or the network connection was broken.';

    it('blames the keychain, not the tunnel, when SSH is enabled', () => {
        const result = classifyConnectionError(dbusTimeout, {sshEnabled: true});
        expect(result.kind).toBe('keychain');
        expect(result.summaryKey).toBe('connectionErrors.keychain.summary');
        expect(result.recoveryKey).toBe('connectionErrors.keychain.recovery');
    });

    it('classifies other keychain failures', () => {
        for (const raw of [
            dbusTimeout,
            'Platform secure storage failure: zbus error: org.freedesktop.DBus.Error.ServiceUnknown. The snap sandbox is blocking access to the system keychain.',
            'Failed to read the stored connection URI from the OS keychain',
        ]) {
            expect(classifyConnectionError(raw).kind).toBe('keychain');
        }
    });
});
