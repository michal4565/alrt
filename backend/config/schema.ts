import { z } from 'zod';

/**
 * Catalog schema (version 1). The configuration lives in PostgreSQL and is edited from the UI or API;
 * a YAML file in this shape seeds an empty database and is the import/export format.
 * Secrets never appear here: only the *names* of environment variables or mounted files.
 */

const duration = z.union([z.number().int().positive(), z.string().regex(/^\d+(ms|s|m|h|d)$/, 'use a duration like 30s, 15m, 2h')]);
const envName = z.string().regex(/^[A-Z][A-Z0-9_]{1,80}$/, 'must be an UPPER_SNAKE_CASE environment variable name');
const name = z.string().regex(/^[a-z0-9][a-z0-9._-]{1,79}$/, 'lowercase letters, digits, ".", "_" and "-" only');

export const importanceLevels = ['critical', 'high', 'medium', 'low'] as const;
export type Importance = (typeof importanceLevels)[number];

export const policySchema = z
  .object({
    interval: duration,
    failuresToOpen: z.number().int().min(1).max(20),
    slowToDegrade: z.number().int().min(1).max(50),
    successesToResolve: z.number().int().min(1).max(20),
    /** Reminder cadence while open and unacknowledged; "digest" = daily digest only, "never" = no reminders. */
    repeat: z.union([duration, z.literal('digest'), z.literal('never')]),
    /** Time after opening to escalate to the group's secondary target, or "never". */
    escalateAfter: z.union([duration, z.literal('never')]),
  })
  .strict();
export type PolicyInput = z.infer<typeof policySchema>;

const authProfile = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }).strict(),
  z.object({ type: z.literal('apiKey'), header: z.string().regex(/^[A-Za-z0-9-]{1,64}$/), secretEnv: envName }).strict(),
  z.object({ type: z.literal('bearer'), secretEnv: envName }).strict(),
  z.object({ type: z.literal('basic'), usernameEnv: envName, passwordEnv: envName }).strict(),
  z
    .object({
      type: z.literal('oauth2'),
      tokenUrl: z.string().url().optional(),
      tokenUrlEnv: envName.optional(),
      clientIdEnv: envName,
      clientSecretEnv: envName,
      scope: z.string().max(200).optional(),
      audience: z.string().max(200).optional(),
    })
    .strict(),
]);
export type AuthProfile = z.infer<typeof authProfile>;

const jsonValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);

const assertion = z
  .object({
    path: z.string().regex(/^(\/.*)?$/, 'must be a JSON Pointer such as /data/items/0/id'),
    equals: jsonValue.optional(),
    oneOf: z.array(jsonValue).min(1).optional(),
    exists: z.boolean().optional(),
    nonEmpty: z.boolean().optional(),
    type: z.enum(['string', 'number', 'boolean', 'object', 'array', 'null']).optional(),
  })
  .strict()
  .refine((a) => a.equals !== undefined || a.oneOf || a.exists !== undefined || a.nonEmpty || a.type, {
    message: 'assertion needs one of equals, oneOf, exists, nonEmpty or type',
  });
export type Assertion = z.infer<typeof assertion>;

const request = z
  .object({
    type: z.enum(['rest', 'graphql']),
    method: z.enum(['GET', 'HEAD', 'POST']),
    path: z.string().regex(/^\/[^?#\s]*$|^$/, 'must start with / and contain no query string (use params)').optional(),
    params: z.record(z.string(), z.string().max(200)).optional(),
    headers: z.record(z.string(), z.string().max(500)).optional(),
    /** JSON body for an approved read-only REST POST. */
    body: z.unknown().optional(),
    /** GraphQL document: exactly one named query operation. */
    query: z.string().max(10_000).optional(),
    operationName: z.string().optional(),
    variables: z.record(z.string(), z.unknown()).optional(),
    /** Required for REST POST: who reviewed that the operation is read-only/dry-run. */
    reviewed: z.object({ by: z.string().min(1), date: z.string().min(1), note: z.string().min(1) }).strict().optional(),
  })
  .strict();

const expect = z
  .object({
    status: z.array(z.number().int().min(100).max(599)).min(1).default([200]),
    contentType: z.string().optional(),
    json: z.boolean().optional(),
    noGraphQLErrors: z.boolean().optional(),
    assertions: z.array(assertion).default([]),
  })
  .strict();

export const checkSchema = z
  .object({
    id: name,
    service: z.string().min(1).max(80),
    operation: z.string().min(1).max(80),
    description: z.string().max(500).optional(),
    /** Inventory configuration key this check corresponds to (alias only; never used to infer contracts). */
    configKey: z.string().max(80).optional(),
    environment: z.string().regex(/^[a-z0-9-]{2,20}$/).optional(),
    cluster: z.string().min(1).max(60),
    scope: z.enum(['internal', 'external']),
    owner: z.string().min(1),
    consumers: z.array(z.string().min(1)).min(1),
    importance: z.enum([...importanceLevels, 'unassigned']),
    /** What the check actually proves. Only end-to-end checks may claim confirmed impact. */
    verifies: z.enum(['health-endpoint', 'read-operation', 'dry-run', 'end-to-end']),
    tags: z.array(z.string().max(40)).default([]),
    /** Contact point notified directly, in addition to any matching routing rule. */
    notifyGroup: z.string().min(1).optional(),
    /** Also email the owner team's contact. */
    notifyOwner: z.boolean().default(true),
    enabled: z.boolean(),
    disabledReason: z.string().max(300).optional(),
    runbook: z.string().url().optional(),
    /** Value of the usage label (PULSE_USAGE_LABEL, default "route") that identifies this API's real traffic in Prometheus. */
    usageKey: z.string().regex(/^[A-Za-z0-9_.:\/-]{1,120}$/).optional(),
    urlEnv: envName.optional(),
    /** Literal URL for this environment (alternative to urlEnv). Subject to the same host and TLS rules. */
    baseUrl: z.string().url().optional(),
    auth: z.string().optional(),
    request: request.optional(),
    expect: expect.optional(),
    timeoutMs: z.number().int().min(100).max(60_000).default(5000),
    latencyBudgetMs: z.number().int().min(10).max(60_000).default(2000),
    schedule: z.object({ interval: duration.optional(), offset: duration.optional() }).strict().optional(),
    retry: z
      .object({ attempts: z.number().int().min(0).max(2), backoffMs: z.number().int().min(0).max(10_000).default(500) })
      .strict()
      .optional(),
    policy: policySchema.partial().optional(),
  })
  .strict();
export type CheckInput = z.infer<typeof checkSchema>;

export const routingRule = z
  .object({
    id: name,
    name: z.string().min(1).max(80),
    description: z.string().max(300).optional(),
    enabled: z.boolean().default(true),
    order: z.number().int().min(0).max(10_000).default(100),
    match: z
      .object({
        importance: z.array(z.enum(importanceLevels)).optional(),
        scope: z.array(z.enum(['internal', 'external'])).optional(),
        services: z.array(z.string().min(1)).optional(),
        clusters: z.array(z.string().min(1)).optional(),
        tags: z.array(z.string().min(1)).optional(),
      })
      .strict()
      .default({}),
    /** Contact points emailed when an incident opens, plus reminders and recovery. */
    notify: z.array(z.string().min(1)).default([]),
    /** Contact points added when the escalation timer fires. */
    escalateTo: z.array(z.string().min(1)).default([]),
  })
  .strict();
export type RoutingRule = z.infer<typeof routingRule>;

export const catalogSchema = z
  .object({
    version: z.literal(1),
    environment: z.string().regex(/^[a-z0-9-]{2,20}$/),
    network: z
      .object({
        allowedHosts: z.array(z.string().min(1)).default([]),
        maxResponseBytes: z.number().int().min(1024).max(5_000_000).optional(),
        maxConcurrency: z.number().int().min(1).max(64).optional(),
        perHostConcurrency: z.number().int().min(1).max(16).optional(),
      })
      .strict()
      .default({ allowedHosts: [] }),
    policies: z.record(z.enum(importanceLevels), policySchema.partial()).optional(),
    authProfiles: z.record(z.string(), authProfile).default({}),
    owners: z
      .record(z.string(), z.object({ email: z.array(z.string().email()).optional(), emailEnv: envName.optional() }).strict())
      .default({}),
    notificationGroups: z
      .record(
        z.string(),
        z
          .object({
            to: z.array(z.string().email()).optional(),
            toEnv: envName.optional(),
            escalateTo: z.string().optional(),
            description: z.string().optional(),
          })
          .strict(),
      )
      .default({}),
    /** Who gets emailed, by importance, scope, service, cluster or tag. Every matching enabled rule applies. */
    routingRules: z.array(routingRule).default([]),
    checks: z.array(checkSchema),
  })
  .strict();
export type CatalogInput = z.infer<typeof catalogSchema>;
