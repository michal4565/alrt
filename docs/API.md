# REST API reference (v1)

Base path: `/api/v1`. Requests and responses use JSON, except the CSV exports. Times in responses are ISO-8601 UTC. Times in query parameters and request bodies must be ISO-8601.

## Authentication and roles

| Mode | How the caller is identified |
|---|---|
| `local` | Fixed actor `local-demo` with `PULSE_LOCAL_ROLE` (default `admin`). The server listens only on loopback |
| `ldap` | Sign in through POST /auth/login and send the session cookie. Include `x-pulse-request: 1` for writes |
| `proxy` | The trusted proxy adds `x-forwarded-user`, `x-forwarded-groups` and the shared-secret header `x-pulse-proxy-secret`. Requests without them get 401 |
| `oidc` | `Authorization: Bearer <JWT>`, verified against `PULSE_OIDC_JWKS_URL` with the configured issuer and audience. Groups come from `PULSE_OIDC_GROUPS_CLAIM` |

Groups map to roles through `PULSE_ROLE_{VIEWER,OPERATOR,ADMIN}_GROUPS`, and each role includes the ones below it. LDAP users default to Reader. Proxy and OIDC callers require a mapping. Reader, Editor and Administrator use viewer, operator and admin respectively on the wire.

| Role | Allowed |
|---|---|
| viewer | Read monitoring data and non-secret configuration. Email addresses of contact points and owners, and email recipients, are hidden (counts only) |
| operator | All of viewer, plus creating, editing and deleting monitors. Editors can pause and resume monitors, change intervals, test a monitor, run a check now; acknowledge, close, add notes and record the review of incidents; silences and maintenance; notification retry; demo controls. Sees email recipients |
| admin | All of operator, plus managing users, email delivery, policies, routing rules, contact points, owners, authentication profiles and allowed hosts; import, export and validate configuration; `/audit` |

Every response carries `x-correlation-id`. If the caller sends one (8 to 64 characters of `[A-Za-z0-9-]`), Pulse uses it in logs, audit and stored results. Errors look like `{ "error": "message", "correlationId": "..." }`.

Every state-changing call is written to the audit log with the actor, the target and the correlation id.

## Endpoints

### Session

| Method and path | Role | Description |
|---|---|---|
| `GET /me` | viewer | `{ actor, role, mode, demoControls }` |

### Access and live telemetry

| Endpoint | Role | Purpose |
|---|---|---|
| GET /auth/session, POST /auth/login, POST /auth/logout | public | Session and directory authentication |
| GET /dashboard/results | viewer | Scheduled results for UTC epoch milliseconds `from` inclusive and `to` exclusive, up to 24 hours. Optional `scope`, `check`, `offset` and `filter` (all, ok, slow, failed, response, passed, unavailable, completed). Returns 50 rows per page and a more flag |
| GET /dashboard/live, /usage, /problems | viewer | Time buckets, traffic source and current problems |
| GET and POST /users, PATCH and DELETE /users/:username, POST /users/:username/sign-out | admin | Manage user access |
| GET /mail/settings | operator | Read delivery settings |
| PUT /mail/settings, POST /mail/settings/reset, /mail/verify, /mail/test | admin | Configure and verify delivery |

### Summary and checks

| Method and path | Role | Description |
|---|---|---|
| `GET /summary` | viewer | Counts by status, active incidents ranked by importance, stale checks, scheduler leader and heartbeat, monitoring faults, pending and failed notifications, config revision |
| `GET /checks` | viewer | Every check with its current status. Filters: `environment`, `cluster`, `owner`, `importance`, `status`, `scope`, `consumer` |
| `GET /checks/:id` | viewer | Check definition, without secrets or full URLs. Also returns state, open incident, and stats for 1 h / 24 h / 7 d / 30 d: availability, coverage, p95, mean, counts |
| `GET /checks/:id/results` | viewer | Paged history. Query: `kind=scheduled\|manual`, `limit` (≤500), `before`. Returns `{ items, gaps, nextBefore }` |
| `POST /checks/:id/run` | operator | Runs the check once now. The result is stored as `kind=manual` and never changes counters, incidents or availability. Limited to one run per check every `PULSE_MANUAL_RUN_COOLDOWN_SEC` (default 60 s) and 10 runs per actor per minute (429 when exceeded). Disabled or misconfigured checks return 409 |

A check's `status` is one of `healthy`, `degraded`, `down`, `pending`, `unknown`, `disabled`, `maintenance` or `config_error`.

### Incidents

| Method and path | Role | Description |
|---|---|---|
| `GET /incidents` | viewer | Filters: `state` (`open`, `resolved`, `closed`), `checkId`, `environment`, `cluster`, `importance`, `from`, `to`. Paging: `limit` (≤200), `offset` |
| `GET /incidents/:id` | viewer | Returns `{ incident, check, events, notifications, deliveryAttempts, results }`. `results` covers the incident window plus two intervals before it. Each notification lists its `recipients` for operators and admins |
| `POST /incidents/:id/ack` | operator | Body `{ "note": "optional, ≤300 chars" }`. Stops reminders and escalation. Returns 409 if the incident is not open |
| `POST /incidents/:id/close` | operator | Body `{ "reason": "≥5 chars" }`. Closes an open incident by hand (state `closed`, `resolvedBy` = the caller), cancels pending emails, resets the monitor's counters and emails a CLOSED notice to the groups already told. If the API keeps failing, a new incident opens after the usual threshold. 409 if not open |
| `POST /incidents/:id/notes` | operator | Body `{ "text": "≤2000 chars" }`. Adds a note to the timeline. 201 |
| `PUT /incidents/:id/review` | operator | Body `{ "rootCause", "resolution", "fixedBy" }`, each optional. Records the post-incident review with the caller and time. Allowed in any state |

An incident carries `resolvedBy` (`pulse` when checks recovered, otherwise the person who closed it), `resolution`, `rootCause`, `fixedBy`, `reviewBy` and `reviewAt`. Disabling or deleting a monitor closes its open incident with the reason given.

### Silences and maintenance

| Method and path | Role | Description |
|---|---|---|
| `GET /suppressions` | viewer | Active suppressions, or all of them with `?all=true` |
| `POST /suppressions` | operator | Creates one (body below) and returns 201 |
| `DELETE /suppressions/:id` | operator | Cancels one; the cancellation is recorded with the actor |

```json
{
  "kind": "silence",
  "reason": "Provider change CHG0012345 in progress",
  "selector": { "checkIds": ["reference-lookup"] },
  "startsAt": "2026-12-20T22:00:00Z",
  "durationMinutes": 120
}
```

- **`kind`.**
  - `silence` holds notifications, while checks keep running and incidents still open.
  - `maintenance` marks results as in-maintenance, so they are excluded from availability and open no incidents.
- **`selector`.** Takes `checkIds` and/or `environment`, `cluster`, `service`, `owner`.
- **`reason`.** Required, at least 5 characters.
- **Timing.** Give `endsAt` or `durationMinutes`; the maximum length is 7 days.

### Notifications and faults

| Method and path | Role | Description |
|---|---|---|
| `GET /notifications` | viewer | Outbox, filtered with `?state=pending\|sending\|accepted\|failed\|blocked\|exhausted\|cancelled`. Operators and admins see `recipients`; viewers see only `recipientCount` |
| `POST /notifications/:id/retry` | operator | Queues a `failed`, `blocked` or `exhausted` job again with 3 more attempts. If the incident has resolved in the meantime, the worker cancels an outage notice instead of sending it |
| `GET /faults` | viewer | Monitoring faults: schedule gaps, configuration errors, delivery blocked or exhausted |

### Managed configuration

The configuration is stored in PostgreSQL as entities. Each has a `kind`, an `id`, a `version` and a `body`:

| Kind | Id | Body |
|---|---|---|
| `monitor` | monitor id, e.g. `workspace-readiness.cluster-a` | One check, as in the catalog `checks` list (without `id`) |
| `policy` | `critical`, `high`, `medium`, `low` | Policy values for that importance: `interval`, `failuresToOpen`, `slowToDegrade`, `successesToResolve`, `repeat`, `escalateAfter` |
| `route` | rule id | Routing rule: `name`, `description`, `enabled`, `order`, `match { importance[], scope[], services[], clusters[], tags[] }`, `notify[]`, `escalateTo[]` |
| `contact` | contact point id | `to[]` and/or `toEnv`, `escalateTo`, `description` |
| `owner` | team id | `email[]` and/or `emailEnv` |
| `auth` | profile id | Authentication profile: `type` plus the names of the variables or secret files that hold credentials. Never the secret values |
| `settings` | `general` | `environment` (fixed) and `network { allowedHosts[], maxResponseBytes, maxConcurrency, perHostConcurrency }` |

Every write is validated against the whole configuration. A rejected change returns **422** with `issues: [{ severity, path, message }]` and changes nothing. A write with an `ifVersion` that is no longer current returns **409**. Successful writes apply immediately (no restart), record a history entry and an audit event `config.<kind>.<action>`, and return `{ revisionId, changes, warnings, entity }`.

Who is emailed for a monitor: its contact point (`notifyGroup`, optional), its owner team unless `notifyOwner` is `false`, and the `notify` targets of every enabled routing rule that matches. Escalation goes to the contact point's `escalateTo` plus the `escalateTo` of matching rules.

| Method and path | Role | Description |
|---|---|---|
| `GET /meta` | viewer | Values for forms: importance levels, scopes, methods, auth types, default policies, allowed hosts, host ceiling, mock base URL (local), the caller's permissions |
| `GET /config/:kind` | viewer | Entities of one kind. `?deleted=true` includes deleted ones |
| `GET /config/:kind/:id` | viewer | One entity |
| `PUT /config/:kind/:id` | operator for monitors, admin otherwise | Body `{ "body": {...}, "ifVersion": 3, "note": "why", "dryRun": false }`. Creates (201) or replaces (200) |
| `DELETE /config/:kind/:id` | operator for monitors, admin otherwise | Query `ifVersion`, `note`. Soft delete. Monitors keep their history; a deleted monitor id cannot be reused. Settings and policies cannot be deleted. Refused with 422 while something still refers to the entity |
| `GET /config/history` | viewer | Change history. Filters `kind`, `id`; paging `limit`, `offset`. Each item has `actor`, `action`, `version`, `note` and the full `body` at that version (contact and owner bodies only for operators) |
| `POST /config/validate` | admin | Body `{ "ops": [{ kind, id, action: "put"\|"delete", body }] }`. Validates without saving |
| `GET /config/export` | admin | The whole configuration as one YAML file, in catalog format |
| `POST /config/import` | admin | Body `{ "yaml": "..." }` or `{ "definition": {...} }`, plus `replace` (delete entities missing from the file), `dryRun`, `note`. Returns the list of changes |
| `GET /monitors/:id/definition` | viewer | Stored body and version of a monitor, its resolved view and its history |
| `POST /monitors/:id/enabled` | operator | Body `{ "enabled": false, "reason": "≥5 chars" }` to pause, `{ "enabled": true }` to resume. Pausing closes an open incident |
| `POST /monitors/:id/interval` | operator | Body `{ "interval": "2m" }`, or `null` to use the importance default. Applies from the next slot |
| `POST /monitors/test` | operator | Body `{ "monitor": {...} }`. Runs an unsaved definition once and returns the outcome, reason, status, timing and who would be emailed. Nothing is stored and no email is sent. 10 per minute per caller |

Example: create a monitor.

```json
PUT /api/v1/config/monitor/workspace-readiness.cluster-c
{
  "body": {
    "service": "Workspace Manager",
    "operation": "readiness",
    "cluster": "cluster-c",
    "scope": "internal",
    "owner": "workspace-team",
    "consumers": ["dev-spaces-dashboard"],
    "importance": "high",
    "verifies": "health-endpoint",
    "enabled": true,
    "urlEnv": "WORKSPACE_MANAGER_CLUSTER_C_URL",
    "request": { "type": "rest", "method": "GET", "path": "/api/ready" },
    "expect": { "status": [200], "assertions": [{ "path": "/status", "equals": "UP" }] },
    "notifyGroup": "portal-oncall",
    "schedule": { "interval": "1m" }
  },
  "note": "Onboard cluster C (CHG0012345)"
}
```

### Reports and uptime

| Method and path | Role | Description |
|---|---|---|
| `GET /reports` | viewer | Query `from`, `to` (default: the last 7 days, at most 366 days). Returns `totals` (availability, checks, incidents, downtime, MTTA, MTTR, emails sent and failed), `byImportance`, `byScope`, `daily`, `monitors` (per monitor: checks, failed, slow, availability, p95, mean, incidents, downtime, MTTA, MTTR), `notificationsByContact` and the incident register (acknowledged by, resolved by, fixed by, root cause) |
| `GET /uptime` | viewer | Query `hours` (default 24, up to 2,160) or `minutes` (1 to 129600, takes precedence), and `buckets` (6 to 120). For each monitor, a list of buckets `{ s, a, completed, valid, durationMs }`: status `ok`, `slow`, `partial`, `down`, `maintenance`, `error` or `none`, availability, completed count, valid count and total duration of valid responses outside maintenance |

Availability counts completed checks outside maintenance: (ok + slow) ÷ (ok + slow + failed). MTTA is from opening to acknowledgement; MTTR is from first failure to automatic recovery. Downtime runs from first failure to resolution or closure, clipped to the period.

### Configuration summary and audit

| Method and path | Role | Description |
|---|---|---|
| `GET /config` | viewer | Revision, environment, allowed hosts, validation issues, daily volume estimate, groups, checks (public fields only) |
| `GET /audit` | admin | Audit events. Paging: `limit` (≤500), `offset` |

### Export

| Method and path | Role | Description |
|---|---|---|
| `GET /export/results.csv` | viewer | Query: `from`, `to` (default: the last 7 days), `checkId`, `page`, `pageSize` (≤10,000). The `x-next-page` header is set when more rows exist |
| `GET /export/incidents.csv` | viewer | Same paging. Filtered by `opened_at` |

CSV cells are sanitized and protected against formula injection. Every export is written to the audit log.

### Demo endpoints (local mode only)

These endpoints are registered only when `PULSE_MODE=local` and `PULSE_DEMO_CONTROLS` is not `false`. In production they return 404.

| Method and path | Role | Description |
|---|---|---|
| `GET /demo/targets` | viewer | Mock targets, their current mode and hit counts |
| `POST /demo/targets/:id` | operator | Body `{ "mode": "<mode>" }`. The available modes are listed below |
| `POST /demo/reset` | operator | Sets all targets back to healthy |
| `POST /demo/run-now` | operator | Makes every check due immediately |
| `GET /demo/mail` | viewer | Captured messages |

Available modes:

- `healthy`, `slow`, `timeout`, `empty`, `malformed`
- `http500`, `http503`, `graphqlErrors`, `wrongFixture`
- `unauthorized`, `forbidden`, `throttled`
- `redirect`

## Endpoints outside `/api/v1`

| Path | Port | Authentication | Purpose |
|---|---|---|---|
| `/healthz` | app and ops (9090) | none | Liveness: the process is up |
| `/readyz` | app and ops | none | Readiness: the database answers. Includes the config revision |
| `/healthz/scheduler` | app (through the Route) and ops | none | External observer: 200 if the scheduler heartbeat is under 60 s old, otherwise 503. Exposes no data |
| `/metrics` | ops | `Authorization: Bearer $PULSE_METRICS_TOKEN` | Prometheus metrics |
| `/metrics` | app | viewer | Same metrics for an authenticated user |

### Metrics

| Metric | Description |
|---|---|
| `pulse_scheduler_heartbeat_timestamp_seconds` | Time of the last scheduler tick |
| `pulse_scheduler_leader` | 1 on the instance that holds the lease |
| `pulse_check_results_total{check_id,outcome,reason}` | Scheduled results |
| `pulse_check_latency_seconds` | Probe latency histogram |
| `pulse_check_queue_delay_seconds` | Delay from slot to start |
| `pulse_checks_stale` | Enabled checks with no result for more than 2 intervals |
| `pulse_schedule_skipped_total{check_id,reason}` | Slots that did not run |
| `pulse_incidents_open{importance}` | Open incidents by importance |
| `pulse_notifications_accepted_total` | Notifications accepted by a provider |
| `pulse_notification_failures_total` | Failed delivery attempts |
| `pulse_notifications_pending` | Notifications not yet accepted |
| `pulse_notification_delivery_blocked` | Notifications with no usable transport |
| `pulse_monitoring_faults_open` | Open monitoring faults |
| `pulse_db_up` | 1 if the last database ping succeeded |

Labels never include URLs, recipients or other values that could be sensitive.
