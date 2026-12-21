import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LookupFunction } from 'node:net';
import { evaluateAssertion, pointer } from '../backend/probe/assert.js';
import { classifyNetworkError } from '../backend/probe/http.js';
import { HostLimiter, runProbe, type ProbeDeps } from '../backend/probe/probe.js';
import { TokenCache } from '../backend/probe/auth.js';
import { MockServer, mockEnv, type MockMode, type MockTarget } from '../backend/mock/mockServer.js';
import { catalogFrom, sampleCatalogDef } from './helpers.js';
import type { RuntimeCatalog } from '../backend/config/catalog.js';

let mock: MockServer;
let rc: RuntimeCatalog;
let env: NodeJS.ProcessEnv;
const deps = (over: Partial<ProbeDeps> = {}): ProbeDeps => ({
  catalog: rc,
  env,
  now: () => Date.now(),
  tokens: new TokenCache(),
  limiter: new HostLimiter(8, 4),
  ...over,
});

beforeAll(async () => {
  mock = new MockServer();
  await mock.start(0);
  mock.state.timeoutMs = 2000;
  mock.state.slowMs = 50;
  env = mockEnv(mock.port);
  rc = catalogFrom(sampleCatalogDef(), env);
});
afterAll(async () => mock.stop());

async function probeWith(target: MockTarget, mode: MockMode, checkId: string, patch: Record<string, unknown> = {}) {
  mock.resetAll();
  mock.setMode(target, mode);
  const check = { ...rc.byId.get(checkId)!, ...patch };
  return runProbe(check, deps(), 'corr-1');
}

describe('probe classification against the mock contracts', () => {
  it.each([
    ['reference', 'healthy', 'reference-lookup', 'ok', 'OK', 'ok'],
    ['reference', 'graphqlErrors', 'reference-lookup', 'fail', 'GRAPHQL_ERRORS', 'contract'],
    ['reference', 'wrongFixture', 'reference-lookup', 'fail', 'ASSERTION', 'contract'],
    ['reference', 'empty', 'reference-lookup', 'fail', 'ASSERTION', 'contract'],
    ['reference', 'malformed', 'reference-lookup', 'fail', 'PARSE', 'contract'],
    ['reference', 'unauthorized', 'reference-lookup', 'fail', 'AUTHENTICATION', 'credential'],
    ['reference', 'forbidden', 'reference-lookup', 'fail', 'AUTHORIZATION', 'credential'],
    ['reference', 'throttled', 'reference-lookup', 'fail', 'THROTTLED', 'throttling'],
    ['reference', 'http500', 'reference-lookup', 'fail', 'HTTP_STATUS', 'availability'],
    ['reference', 'redirect', 'reference-lookup', 'fail', 'REDIRECT', 'contract'],
    ['resource-quotas', 'empty', 'resource-quotas', 'fail', 'ASSERTION', 'contract'],
    ['change-validation', 'healthy', 'change-validation-lookup', 'ok', 'OK', 'ok'],
    ['change-reference', 'healthy', 'change-reference-lookup', 'ok', 'OK', 'ok'],
    ['change-reference', 'graphqlErrors', 'change-reference-lookup', 'fail', 'GRAPHQL_ERRORS', 'contract'],
    ['approval-status', 'healthy', 'approval-status-lookup', 'ok', 'OK', 'ok'],
    ['openservice', 'wrongFixture', 'openservice-availability', 'fail', 'ASSERTION', 'contract'],
  ] as const)('%s/%s -> %s %s', async (target, mode, id, outcome, code, cls) => {
    const r = await probeWith(target, mode, id);
    expect([r.outcome, r.reasonCode, r.reasonClass]).toEqual([outcome, code, cls]);
  });

  it('times out within the configured deadline', async () => {
    const started = Date.now();
    const r = await probeWith('reference', 'timeout', 'reference-lookup', { timeoutMs: 300 });
    expect(r.reasonCode).toBe('TIMEOUT');
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('marks valid but slow responses as slow, not failed', async () => {
    const r = await probeWith('reference', 'slow', 'reference-lookup', { latencyBudgetMs: 10 });
    expect(r.outcome).toBe('slow');
  });

  it('retries only transient failures, once per configured attempt, and reports one outcome', async () => {
    mock.resetAll();
    mock.setMode('reference', 'http503');
    const before = mock.hits('reference');
    const r = await runProbe({ ...rc.byId.get('reference-lookup')!, retry: { attempts: 1, backoffMs: 10 } }, deps(), 'c');
    expect(r.attempts).toBe(2);
    expect(mock.hits('reference') - before).toBe(2);
    mock.setMode('reference', 'unauthorized');
    const r2 = await runProbe({ ...rc.byId.get('reference-lookup')!, retry: { attempts: 1, backoffMs: 10 } }, deps(), 'c');
    expect(r2.attempts).toBe(1);
  });

  it('caches OAuth2 client-credentials tokens across runs', async () => {
    mock.resetAll();
    const d = deps();
    const before = mock.hits('oauth-token');
    await runProbe(rc.byId.get('change-reference-lookup')!, d, 'a');
    await runProbe(rc.byId.get('change-reference-lookup')!, d, 'b');
    expect(mock.hits('oauth-token') - before).toBe(1);
  });

  it('reports token endpoint rejection as a credential failure', async () => {
    mock.resetAll();
    mock.setMode('oauth-token', 'unauthorized');
    const r = await runProbe(rc.byId.get('change-reference-lookup')!, deps(), 'a');
    expect([r.reasonCode, r.reasonClass]).toEqual(['TOKEN_ENDPOINT', 'credential']);
  });

  it('classifies DNS failures from the resolver', async () => {
    const failing: LookupFunction = (_h, _o, cb) => (cb as (e: Error) => void)(Object.assign(new Error('nx'), { code: 'ENOTFOUND' }));
    mock.resetAll();
    const c = rc.byId.get('openservice-availability')!;
    const r = await runProbe({ ...c, url: c.url!.replace('127.0.0.1', 'localhost') }, deps({ lookup: failing }), 'a');
    expect(r.reasonCode).toBe('DNS');
  });

  it('maps socket and TLS error codes', () => {
    expect(classifyNetworkError({ code: 'ECONNREFUSED' }).code).toBe('CONNECTION');
    expect(classifyNetworkError({ code: 'CERT_HAS_EXPIRED' }).code).toBe('TLS');
    expect(classifyNetworkError({ code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }).code).toBe('TLS');
    expect(classifyNetworkError({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' }).code).toBe('TLS');
    expect(classifyNetworkError({ code: 'EAI_AGAIN' }).code).toBe('DNS');
    expect(classifyNetworkError({ code: 'ETIMEDOUT' }).code).toBe('TIMEOUT');
  });

  it('bounds response size', async () => {
    mock.resetAll();
    const small = { ...rc, network: { ...rc.network, maxResponseBytes: 16 } };
    const r = await runProbe(rc.byId.get('reference-lookup')!, deps({ catalog: small }), 'a');
    expect(r.reasonCode).toBe('RESPONSE_TOO_LARGE');
  });
});

describe('declarative assertions', () => {
  const doc = { data: { items: [{ id: 'SYNTHETIC-001', 'a/b': 1 }], empty: [] } };
  it('resolves JSON pointers including escapes', () => {
    expect(pointer(doc, '/data/items/0/id').value).toBe('SYNTHETIC-001');
    expect(pointer(doc, '/data/items/0/a~1b').value).toBe(1);
    expect(pointer(doc, '/data/items/5').found).toBe(false);
  });
  it('never echoes observed values in failure text', () => {
    const r = evaluateAssertion({ data: { owner: 'pat.sensitive@example.com' } }, { path: '/data/owner', equals: 'x' });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain('pat.sensitive');
  });
  it('checks nonEmpty and type', () => {
    expect(evaluateAssertion(doc, { path: '/data/empty', nonEmpty: true }).ok).toBe(false);
    expect(evaluateAssertion(doc, { path: '/data/items', type: 'array' }).ok).toBe(true);
  });
});
