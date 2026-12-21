export type Importance = 'critical' | 'high' | 'medium' | 'low' | 'unassigned';

export interface Policy {
  intervalMs: number;
  failuresToOpen: number;
  slowToDegrade: number;
  successesToResolve: number;
  repeatMs: number | null;
  digestOnly: boolean;
  escalateAfterMs: number | null;
}

export interface CheckView {
  id: string;
  service: string;
  operation: string;
  description: string | null;
  configKey: string | null;
  environment: string;
  cluster: string;
  scope: 'internal' | 'external';
  owner: string;
  consumers: string[];
  importance: Importance;
  verifies: string;
  tags: string[];
  notifyGroup: string | null;
  notifyOwner: boolean;
  notify: string[];
  escalateTo: string[];
  routingRules: string[];
  urlSource: string;
  enabled: boolean;
  disabledReason: string | null;
  configError: string | null;
  runbook: string | null;
  target: string;
  requestType: string;
  method: string;
  authProfile: string | null;
  intervalMs: number;
  timeoutMs: number;
  latencyBudgetMs: number;
  expected: string;
  status: string;
  stale: boolean;
  silenced: boolean;
  lastResultAt: string | null;
  lastOutcome: string | null;
  lastReason: string | null;
  lastSuccessAt: string | null;
  consecutiveFailures: number;
  consecutiveSlow: number;
  consecutiveOk: number;
  nextDueAt: string | null;
  openIncidentId: string | null;
  openIncidentAcknowledged: boolean;
  policy: Policy;
}

export interface Incident {
  id: string;
  checkId: string;
  environment: string;
  cluster: string;
  service: string;
  operation: string;
  importance: Importance;
  kind: string;
  state: 'open' | 'resolved' | 'closed';
  scope: string | null;
  owner: string | null;
  firstFailureAt: string;
  openedAt: string;
  lastFailureAt: string | null;
  lastSuccessBefore: string | null;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
  resolution: string | null;
  rootCause: string | null;
  fixedBy: string | null;
  reviewBy: string | null;
  reviewAt: string | null;
  reasonCode: string | null;
  reasonClass: string | null;
  detail: string | null;
  expected: string | null;
  observed: string | null;
  revisionId: string;
  notifiedGroups: string[];
  failedChecks: number;
  nextReminderAt: string | null;
  escalateAt: string | null;
  escalatedAt: string | null;
  consumers?: string[];
  verifies?: string | null;
}

export interface Job {
  id: string;
  incidentId: string | null;
  event: string;
  targetGroups: string[];
  recipientCount: number;
  recipients?: string[];
  subject: string;
  body?: string;
  state: string;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string;
  createdAt: string;
  updatedAt: string;
  transport: string | null;
  providerRef: string | null;
  acceptedAt: string | null;
  lastError: string | null;
}

export interface Attempt {
  id: string;
  jobId: string;
  attempt: number;
  at: string;
  transport: string;
  outcome: string;
  detail: string | null;
  durationMs: number | null;
}

export interface IncidentEvent {
  id: string;
  at: string;
  type: string;
  actor: string | null;
  detail: string | null;
}

export interface Fault {
  id: string;
  kind: string;
  checkId: string | null;
  openedAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  detail: string;
}

export interface Summary {
  serverTime: string;
  /** Deployment time zone used for alert emails and the daily digest. */
  timeZone?: string;
  environment: string;
  mode: string;
  revisionId: string;
  scheduler: { heartbeatAt: string | null; healthy: boolean; leaderHere: boolean };
  counts: Record<string, number>;
  activeIncidents: Incident[];
  staleChecks: { id: string; service: string; cluster: string; lastResultAt: string | null; intervalMs: number }[];
  failedNotifications: Job[];
  pendingNotifications: number;
  notifications24h: { sent: number; failed: number };
  monitoringFaults: Fault[];
}

export interface WindowStats {
  expected: number;
  completed: number;
  valid: number;
  slow: number;
  failed: number;
  errors: number;
  maintenance: number;
  availability: number | null;
  latencyCompliance: number | null;
  coverage: number | null;
  p95Ms: number | null;
  avgMs: number | null;
  gaps: { from_at: number; to_at: number; missed: number; reason: string }[];
  source: string;
}

export interface Result {
  id: string;
  kind: string;
  scheduledAt: string;
  durationMs: number;
  outcome: string;
  httpStatus: number | null;
  reasonCode: string;
  reasonClass: string | null;
  detail: string | null;
  observed: string | null;
  attempts: number;
  inMaintenance: number;
  correlationId: string;
  revisionId: string;
  actor: string | null;
}

export interface Entity<T = Record<string, unknown>> {
  kind: string;
  id: string;
  version: number;
  body: T;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
  deletedAt: string | null;
  deletedBy: string | null;
}

export interface HistoryItem {
  id: string;
  at: string;
  actor: string;
  kind: string;
  entityId: string;
  action: string;
  version: number;
  note: string | null;
  revisionId: string | null;
  body: unknown;
}

export interface Meta {
  importance: string[];
  scopes: string[];
  verifies: string[];
  authTypes: string[];
  methods: Record<string, string[]>;
  assertionOps: string[];
  defaultPolicies: Record<string, Record<string, unknown>>;
  allowedHosts: string[];
  hostCeiling: string[];
  environment: string;
  mode: string;
  mockBaseUrl: string | null;
  canOperate: boolean;
  canAdmin: boolean;
}

export type UptimeBucket = { s: string; a: number | null; completed: number; valid: number; durationMs: number };
export interface Uptime {
  from: string;
  to: string;
  bucketMs: number;
  buckets: Record<string, UptimeBucket[]>;
}

export interface ReportMonitor {
  id: string;
  service: string;
  operation: string;
  importance: string;
  scope: string | null;
  cluster: string;
  owner: string;
  enabled: boolean;
  deleted: boolean;
  checks: number;
  failed: number;
  slow: number;
  notVerified: number;
  availability: number | null;
  p95Ms: number | null;
  avgMs: number | null;
  incidents: number;
  downtimeMs: number;
  degradedMs: number;
  mttaMs: number | null;
  mttrMs: number | null;
}

export interface Report {
  from: string;
  to: string;
  environment: string;
  generatedAt: string;
  totals: { availability: number | null; checks: number; incidents: number; downtimeMs: number; mttaMs: number | null; mttrMs: number | null; notificationsSent: number; notificationsFailed: number };
  byImportance: { key: string; availability: number | null; incidents: number; downtimeMs: number; checks: number }[];
  byScope: { key: string; availability: number | null; incidents: number; downtimeMs: number; checks: number }[];
  daily: { day: string; availability: number | null; incidents: number }[];
  monitors: ReportMonitor[];
  notificationsByContact: { target: string; sent: number; failed: number }[];
  incidents: {
    id: string;
    checkId: string;
    service: string;
    operation: string;
    importance: string;
    state: string;
    kind: string;
    openedAt: string;
    resolvedAt: string | null;
    acknowledgedBy: string | null;
    resolvedBy: string | null;
    fixedBy: string | null;
    rootCause: string | null;
    reasonCode: string | null;
  }[];
}

export interface ApplyResponse {
  revisionId: string;
  changes: { kind: string; id: string; action: string; version: number }[];
  warnings: { path: string; message: string }[];
  entity?: Entity | null;
}

// ------------------------------------------------------------------ evidence, live dashboard, access

export interface Diagnostics {
  v: 1;
  restricted?: boolean;
  stage: 'request' | 'token-endpoint' | 'pre-flight';
  request?: { method: string; url: string; params: string[]; headers: string[]; auth: string | null; bodyBytes: number };
  timings?: { dnsMs?: number; connectMs?: number; tlsMs?: number; firstByteMs?: number; totalMs: number };
  remote?: string;
  errno?: string;
  tlsProtocol?: string;
  cert?: { subject?: string; issuer?: string; validTo?: string };
  response?: {
    status: number;
    statusText?: string;
    headers: [string, string][];
    contentType?: string;
    bytes: number;
    format: 'json' | 'text' | 'html' | 'binary' | 'empty' | 'omitted';
    excerpt?: string;
    truncated: boolean;
  };
}

export interface LivePoint {
  t: string;
  ok: number;
  slow: number;
  fail: number;
  error: number;
  p50: number | null;
  p95: number | null;
}

export interface LiveMonitor {
  latency: (number | null)[];
  bad: (number | null)[];
  checks: number;
  failRatio: number | null;
  p95Ms: number | null;
  lastMs: number | null;
}

export interface Live {
  scope: string;
  serverTime: string;
  from: string;
  bucketMs: number;
  series: LivePoint[];
  monitors: Record<string, LiveMonitor>;
  availability: { t: string; a: number | null; failing: number }[];
}

export interface UsageSeries {
  rate: (number | null)[];
  errors: (number | null)[];
  total: number | null;
  errorRatio: number | null;
  current: number | null;
  mapped: boolean;
  key: string | null;
}

export interface Usage {
  source: 'prometheus' | 'pulse';
  sourceName: string;
  from: string;
  to: string;
  bucketMs: number;
  error: string | null;
  items: Record<string, UsageSeries>;
}

export interface ProblemResult {
  scheduledAt: string;
  durationMs: number | null;
  outcome: string;
  httpStatus: number | null;
  reasonCode: string | null;
  reasonClass: string | null;
  detail: string | null;
  observed: string | null;
  correlationId: string | null;
  diagnostics: Diagnostics | null;
}

export interface Problem {
  check: CheckView;
  incident: Incident | null;
  lastFailure: ProblemResult | null;
  since: string | null;
  recent: string[];
}

export type Role = 'viewer' | 'operator' | 'admin';

export interface PulseUser {
  id: string;
  username: string;
  email: string | null;
  name: string | null;
  source: string;
  role: Role | null;
  directoryRole: Role | null;
  roleOverride: Role | null;
  disabled: boolean;
  groupCount: number;
  createdAt: string;
  createdBy: string | null;
  lastLoginAt: string | null;
  lastSeenAt: string | null;
  loginCount: number;
  note: string | null;
}

export interface SessionInfo {
  mode: 'local' | 'ldap' | 'proxy' | 'oidc';
  signInRequired: boolean;
  authenticated?: boolean;
  user?: PulseUser | null;
  ldap?: { ready: boolean; missing: string[] };
  roles: Record<Role, string>;
  demoAccounts: { id: string; role: Role; name: string }[];
  sessionHours: number;
  idleMinutes: number;
}

export interface MailConfig {
  templates: Record<string, {subject:string;message:string}>;
  transports: ('smtp' | 'api' | 'capture')[];
  dryRun: boolean;
  fromAddress: string;
  fromName: string;
  smtp: { host: string; port: number; secure: boolean; requireTls: boolean };
  api: { url: string; path: string; format: 'notification' | 'json'; authType: 'basic' | 'bearer' | 'none'; authProfile: string; greeting: string; dependsOn: string[] };
}

export interface MailStatus {
  config: MailConfig;
  defaults: MailConfig;
  version: number;
  updatedAt: string | null;
  updatedBy: string | null;
  secrets: { smtpUser: boolean; smtpPassword: boolean; apiUser: boolean; apiPassword: boolean; names: Record<'smtpUser' | 'smtpPassword' | 'apiUser' | 'apiPassword', string> };
  problems: string[];
  allowCapture: boolean;
  active: string[];
}
