/** Payload of the `iam-mfa://request` backend event. */
export interface IamMfaRequest {
    id: number;
    connectionName: string;
    awsProfile?: string;
}
