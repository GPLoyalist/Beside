import { randomUUID } from 'node:crypto';

// SIWC accepts a UUID host identity as a URI, not a bare UUID. Keep this
// invariant shared by durable storage and the outgoing authorize boundary.
// https://developers.openai.com/siwc/token-sharing-open-source#a-client-vs-an-agent-host
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const isLegacyHostId = value => typeof value === 'string' && UUID_V4.test(value);
export const isHostId = value => typeof value === 'string' && value.startsWith('urn:uuid:') && isLegacyHostId(value.slice(9));
export const createHostId = () => `urn:uuid:${randomUUID()}`;
