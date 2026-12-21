import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Loopback-only mock of the dependency contracts used by the sample catalog. It binds to 127.0.0.1
 * and refuses non-loopback clients. Responses deliberately include fake sensitive fields
 * (emails, cost centres, tokens) so tests can prove Pulse never stores or displays response data.
 */

export const MOCK_MODES = [
  'healthy',
  'http500',
  'http503',
  'graphqlErrors',
  'wrongFixture',
  'empty',
  'malformed',
  'slow',
  'timeout',
  'unauthorized',
  'forbidden',
  'throttled',
  'redirect',
] as const;
export type MockMode = (typeof MOCK_MODES)[number];

export const MOCK_TARGETS = {
  reference: 'Application reference GraphQL (DRIFT_API)',
  'change-reference': 'Change reference GraphQL (DRIFT_SNOW_API)',
  'change-validation': 'Change validation lookup (CHG_SNOW_API)',
  openservice: 'OpenShift services health (PROJECT_OPENSERVICE_URL)',
  'workspace-cluster-a': 'Workspace Manager, cluster A',
  'workspace-cluster-b': 'Workspace Manager, cluster B',
  'resource-quotas': 'Resource manager: quotas (RESOURCE_API)',
  'resource-limitranges': 'Resource manager: limit ranges (LIMITRANGES_API)',
  'resource-storageclasses': 'Resource manager: storage classes (STORAGE_CLASS_API)',
  'mail-v1': 'Notification dispatcher v1 health (MAIL_API)',
  'mail-v2': 'Notification dispatcher v2 health (MAIL_API_V2)',
  'approval-status': 'Approval status lookup (ONEAPPROVAL_STATUS_URL)',
  'oauth-token': 'Demo OAuth2 token endpoint',
  'dispatcher-send': 'Demo HTTP mail dispatcher (send)',
} as const;
export type MockTarget = keyof typeof MOCK_TARGETS;

export const MOCK_SECRETS = {
  referenceClientId: 'demo-ref-client-7f3a9c1e',
  changeClientId: 'demo-chg-oauth-client',
  changeClientSecret: 'demo-chg-oauth-secret-55d2',
  basicUser: 'pulse-synthetic',
  basicPassword: 'demo-basic-pw-0b61',
  bearer: 'demo-bearer-token-2c8e44',
  issuedToken: 'demo-issued-access-token-91aa',
};

const SENSITIVE = { ownerEmail: 'pat.sensitive@example.com', costCenter: 'CC-SENSITIVE-4471', internalToken: 'tok_live_SENSITIVE_8822' };

export interface MockState {
  modes: Map<MockTarget, MockMode>;
  hits: Map<MockTarget, number>;
  slowMs: number;
  timeoutMs: number;
}

export class MockServer {
  state: MockState = { modes: new Map(), hits: new Map(), slowMs: 1500, timeoutMs: 15000 };
  private server?: http.Server;
  port = 0;

  private since = new Map<MockTarget, number>();

  setMode(target: MockTarget, mode: MockMode): void {
    this.state.modes.set(target, mode);
    this.since.set(target, Date.now());
  }

  /**
   * Synthetic traffic in the Prometheus query_range format, so the local demo exercises the real
   * Prometheus code path. Each mock target is one "route" with its own steady daily pattern; while a
   * target is set to a failing mode its 5xx rate rises, so traffic and errors line up with alerts.
   */
  private prometheus(url: URL, res: http.ServerResponse): void {
    const q = url.searchParams.get('query') ?? '';
    const start = Number(url.searchParams.get('start'));
    const end = Number(url.searchParams.get('end'));
    const step = Math.max(1, Number(url.searchParams.get('step')) || 60);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || (end - start) / step > 11_000) {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'error', error: 'bad range' }));
      return;
    }
    const errorsOnly = /5xx|error/i.test(q);
    const label = /by\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(q)?.[1] ?? 'route';
    const failing: MockMode[] = ['http500', 'http503', 'timeout', 'unauthorized', 'forbidden', 'malformed', 'graphqlErrors'];
    const result = (Object.keys(MOCK_TARGETS) as MockTarget[])
      .filter((t) => t !== 'oauth-token' && t !== 'dispatcher-send')
      .map((t, k) => {
        const seed = [...t].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
        const base = 0.4 + (seed % 97) / 9; // requests per second
        const bad = failing.includes(this.mode(t)) ? (this.since.get(t) ?? Date.now()) / 1000 : Infinity;
        const values: [number, string][] = [];
        for (let ts = start; ts <= end; ts += step) {
          const day = Math.sin(((ts / 3600 + k) / 24) * 2 * Math.PI) * 0.35 + 1;
          const wobble = Math.sin(ts / 97 + seed) * 0.12 + Math.sin(ts / 23 + k) * 0.06;
          const rate = Math.max(0, base * (day + wobble));
          const errRatio = ts >= bad ? 0.55 : 0.002 + ((seed % 5) / 1000) * (1 + Math.sin(ts / 300));
          values.push([ts, (errorsOnly ? rate * errRatio : rate).toFixed(4)]);
        }
        return { metric: { [label]: t }, values };
      });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'success', data: { resultType: 'matrix', result } }));
  }
  mode(target: MockTarget): MockMode {
    return this.state.modes.get(target) ?? 'healthy';
  }
  resetAll(): void {
    this.state.modes.clear();
  }
  hits(target: MockTarget): number {
    return this.state.hits.get(target) ?? 0;
  }

  async start(port = 0): Promise<number> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(port, '127.0.0.1', () => resolve());
    });
    this.port = (this.server.address() as AddressInfo).port;
    return this.port;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections?.();
    await new Promise<void>((r) => this.server!.close(() => r()));
  }

  private route(method: string, path: string): MockTarget | null {
    const table: [string, RegExp, MockTarget][] = [
      ['POST', /^\/reference\/graphql$/, 'reference'],
      ['POST', /^\/change-reference\/graphql$/, 'change-reference'],
      ['GET', /^\/chg\/api\/v1\/changes\/[A-Z0-9-]+$/, 'change-validation'],
      ['POST', /^\/openservice\/preview$/, 'openservice'],
      ['GET', /^\/openservice\/healthz$/, 'openservice'],
      ['GET', /^\/workspace\/cluster-a\/api\/ready$/, 'workspace-cluster-a'],
      ['GET', /^\/workspace\/cluster-b\/api\/ready$/, 'workspace-cluster-b'],
      ['GET', /^\/resource\/api\/v1\/resourcequotas$/, 'resource-quotas'],
      ['GET', /^\/resource\/api\/v1\/limitranges$/, 'resource-limitranges'],
      ['GET', /^\/resource\/api\/v1\/storageclasses$/, 'resource-storageclasses'],
      ['GET', /^\/mail\/v1\/health$/, 'mail-v1'],
      ['GET', /^\/mail\/v2\/health$/, 'mail-v2'],
      ['GET', /^\/approval\/api\/status$/, 'approval-status'],
      ['POST', /^\/oauth\/token$/, 'oauth-token'],
      ['POST', /^\/mail\/v2\/send$/, 'dispatcher-send'],
    ];
    for (const [m, re, t] of table) if ((m === method || (m === 'GET' && method === 'HEAD')) && re.test(path)) return t;
    return null;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const remote = req.socket.remoteAddress ?? '';
    if (!/^(127\.|::1$|::ffff:127\.)/.test(remote)) {
      res.writeHead(403).end();
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/prometheus/api/v1/query_range') return this.prometheus(url, res);
    const target = this.route(req.method ?? 'GET', url.pathname);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
    };
    if (!target) return json(404, { error: 'not found' });
    this.state.hits.set(target, this.hits(target) + 1);
    const mode = this.mode(target);

    switch (mode) {
      case 'timeout':
        await new Promise((r) => setTimeout(r, this.state.timeoutMs));
        if (!res.writableEnded) json(200, { late: true });
        return;
      case 'slow':
        await new Promise((r) => setTimeout(r, this.state.slowMs));
        break;
      case 'http500':
        return json(500, { error: 'internal', trace: SENSITIVE.internalToken });
      case 'http503':
        return json(503, { error: 'unavailable' });
      case 'unauthorized':
        return json(401, { error: 'invalid client', hint: `client ${SENSITIVE.ownerEmail}` });
      case 'forbidden':
        return json(403, { error: 'forbidden' });
      case 'throttled':
        return json(429, { error: 'slow down' }, { 'retry-after': '120' });
      case 'redirect':
        res.writeHead(302, { location: 'https://login.example.invalid/?next=/secret' }).end();
        return;
      case 'malformed':
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"data": {"applicationDetails": [ {"id": "SYNTH');
        return;
      default:
        break;
    }

    // Authentication contracts for the demo profiles.
    const auth = req.headers.authorization ?? '';
    const authOk: Partial<Record<MockTarget, boolean>> = {
      reference: req.headers['x-ibm-client-id'] === MOCK_SECRETS.referenceClientId,
      'change-reference': auth === `Bearer ${MOCK_SECRETS.issuedToken}`,
      'change-validation': auth === `Basic ${Buffer.from(`${MOCK_SECRETS.basicUser}:${MOCK_SECRETS.basicPassword}`).toString('base64')}`,
      'approval-status': auth === `Bearer ${MOCK_SECRETS.bearer}`,
      'oauth-token': auth === `Basic ${Buffer.from(`${MOCK_SECRETS.changeClientId}:${MOCK_SECRETS.changeClientSecret}`).toString('base64')}`,
    };
    if (target in authOk && !authOk[target]) return json(401, { error: 'unauthorized' });

    const empty = mode === 'empty';
    const wrong = mode === 'wrongFixture';
    const gqlErrors = mode === 'graphqlErrors';
    let body: { query?: string; variables?: Record<string, unknown> } = {};
    if (req.method === 'POST' && target !== 'oauth-token') {
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        return json(400, { error: 'bad json' });
      }
    }
    switch (target) {
      case 'reference': {
        if (!/^\s*query\s+\w+/.test(body.query ?? '')) return json(400, { errors: [{ message: 'only named queries are accepted' }] });
        if (gqlErrors) return json(200, { data: null, errors: [{ message: `upstream failed for ${SENSITIVE.ownerEmail}`, extensions: { code: 'INTERNAL_SERVER_ERROR' } }] });
        const id = wrong ? 'SYNTHETIC-999' : String(body.variables?.id ?? '');
        return json(200, { data: { applicationDetails: empty ? [] : [{ id, name: 'Synthetic Application', ...SENSITIVE }] } });
      }
      case 'change-reference': {
        if (gqlErrors) return json(200, { errors: [{ message: 'resolver error', extensions: { code: 'DOWNSTREAM_ERROR' } }] });
        return json(200, { data: { changeRequest: empty ? null : { number: wrong ? 'CHG-OTHER' : String(body.variables?.number ?? ''), state: 'scheduled', requester: SENSITIVE.ownerEmail } } });
      }
      case 'change-validation':
        return json(200, { result: empty ? {} : { number: wrong ? 'CHG-OTHER' : url.pathname.split('/').pop(), approval: 'approved', assignedTo: SENSITIVE.ownerEmail } });
      case 'openservice':
        if (req.method === 'POST' && (body as {dryRun?:boolean}).dryRun !== true) return json(400, {error:'dryRun must be true'});
        return json(200, {status:wrong ? 'DEGRADED' : 'UP'});
      case 'mail-v1':
      case 'mail-v2':
        return json(200, { status: wrong ? 'DEGRADED' : 'UP' });
      case 'workspace-cluster-a':
      case 'workspace-cluster-b':
        return json(200, { status: wrong ? 'DOWN' : 'UP', cluster: target.slice(-9) });
      case 'resource-quotas':
      case 'resource-limitranges':
      case 'resource-storageclasses':
        return json(200, { items: empty ? [] : [{ name: 'pulse-synthetic', namespace: url.searchParams.get('namespace'), annotations: { owner: SENSITIVE.ownerEmail } }] });
      case 'approval-status':
        return json(200, { requestId: wrong ? 'OTHER' : url.searchParams.get('requestId'), status: 'PENDING', approver: SENSITIVE.ownerEmail });
      case 'oauth-token':
        return json(200, { access_token: MOCK_SECRETS.issuedToken, token_type: 'Bearer', expires_in: 300 });
      case 'dispatcher-send':
        return json(202, { accepted: true, id: `msg-${Date.now()}` });
    }
  }
}

export function mockAddress(m: MockServer): string {
  return `http://127.0.0.1:${m.port}`;
}

/** Environment values pointing every sample-catalog variable at the mock. */
export function mockEnv(port: number): Record<string, string> {
  const b = `http://127.0.0.1:${port}`;
  return {
    DRIFT_API: `${b}/reference/graphql`,
    DRIFT_SNOW_API: `${b}/change-reference/graphql`,
    CHG_SNOW_API: `${b}/chg/api/v1`,
    PROJECT_OPENSERVICE_URL: `${b}/openservice`,
    WORKSPACE_MANAGER_URL__CLUSTER_A: `${b}/workspace/cluster-a`,
    WORKSPACE_MANAGER_URL__CLUSTER_B: `${b}/workspace/cluster-b`,
    RESOURCE_API: `${b}/resource/api/v1/resourcequotas`,
    LIMITRANGES_API: `${b}/resource/api/v1/limitranges`,
    STORAGE_CLASS_API: `${b}/resource/api/v1/storageclasses`,
    MAIL_API: `${b}/mail/v1`,
    MAIL_API_V2: `${b}/mail/v2`,
    ONEAPPROVAL_STATUS_URL: `${b}/approval/api/status`,
    CHANGE_TOKEN_URL: `${b}/oauth/token`,
    REFERENCE_CLIENT_ID: MOCK_SECRETS.referenceClientId,
    CHANGE_CLIENT_ID: MOCK_SECRETS.changeClientId,
    CHANGE_CLIENT_SECRET: MOCK_SECRETS.changeClientSecret,
    CHG_SNOW_USER: MOCK_SECRETS.basicUser,
    CHG_SNOW_PASSWORD: MOCK_SECRETS.basicPassword,
    APPROVAL_TOKEN: MOCK_SECRETS.bearer,
  };
}
