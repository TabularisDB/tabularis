import {describe, expect, it} from 'vitest';
import manifestSchema from '../../../../plugins/manifest.schema.json';
import packageSchema from '../../../../plugins/ai-assistants/manifest.schema.json';

describe('driver AI assistant manifest contract', () => {
    it('follows the ai-assistant package contract', () => {
        const {connection, response_method, authentication, ...shared} =
            manifestSchema.properties.ai_assistant.properties;
        const {authentication: packageAuthentication, ...contract} =
            packageSchema.properties.ai_assistant.properties;
        expect(shared).toEqual(contract);
        // Drivers read the key from a connection, so there is always one.
        expect(packageAuthentication.enum).toContain(authentication.const);
        expect(connection.required).toEqual(['api_key']);
        expect(response_method.type).toBe('string');
        expect(manifestSchema.properties.ai_assistant.additionalProperties).toBe(false);
    });
});
