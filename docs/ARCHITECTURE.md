# Architecture

## 1. Components

| Component | Source | Responsibility |
|---|---|---|
| Configuration store | `backend/config/` | Keeps monitors, policies, routing rules, contact points, owners, authentication profiles and network settings in PostgreSQL (`config_entities`, `config_history`). Starts a fresh inventory with PULSE_ENVIRONMENT or imports a supplied catalog. Validates every change against the whole configuration with zod and cross-field rules, versions it, audits it, resolves URLs and secrets, records a config revision, and swaps the running configuration without a restart |
| Scheduler | `backend/scheduler/` | Holds the leader lease, computes slots, prevents overlapping runs, records gaps, and drives timers |
| Probe | `backend/probe/` | Enforces the host allowlist, adds authentication, sends a bounded HTTP request and evaluates assertions to one reason code |
| Incident engine | `backend/engine/` | Runs the pure state machine (`state.ts`), applies suppressions, and writes transactions that combine incidents and jobs (`incidents.ts`) |
| Notification worker | `backend/notify/` | Renders templates, falls back across transports, retries with backoff, and raises a fault when delivery is blocked |
| Stats and retention | `backend/stats/` | Computes p95, availability and coverage; builds hourly aggregates; enforces retention |
| API | `backend/routes/` and `backend/controllers/` | Serves `/api/v1` with role checks (including the management API, reports and uptime in `management.ts`) and health/ready/metrics endpoints, and hosts the static UI |
| Dashboard | `frontend/` | React single-page app that polls the API. Self-hosted fonts, light/dark/system themes, no external requests |
| Mock | `backend/mock/` | Loopback mock of every monitored API, used in local mode and in tests |

### Configuration changes

```
  Dashboard / API ──PUT /config/monitor/x──▶ ConfigStore.apply
                                               │ 1. advisory lock, version check (409 on conflict)
                                               │ 2. build the whole definition with the change applied
                                               │ 3. validate: schema + cross-field rules (422 with issues, nothing saved)
                                               │ 4. write entity, history row, audit event, config revision (one transaction)
                                               ▼
                                     Pulse.switchTo(new catalog)
                                               │ swap the catalog in the scheduler and incident engine
                                               │ reschedule monitors whose interval, offset or URL changed
                                               │ close open incidents of paused or deleted monitors (CLOSED email)
                                               └ resolve configuration faults that no longer apply
```

Monitor ids are fixed once created and are never reused after a delete, so history and reports always refer to one definition. Deletes are soft: the entity keeps its history and the monitor's results and incidents stay in reports. A changed policy applies to new incidents at once; an open incident keeps the reminder and escalation times it already has until the next reminder.

### Who is emailed

For each monitor Pulse works out the recipients when an incident opens:

1. the monitor's contact point (`notifyGroup`), if set;
2. its owner team (`owner:<team>`), unless `notifyOwner` is false;
3. the `notify` targets of every enabled routing rule whose `match` fits the monitor (importance, scope, service, cluster, tags; empty conditions match anything).

Escalation goes to the contact point's `escalateTo` plus the `escalateTo` of matching rules, minus anyone already notified. Every rule that matches applies; rules are ordered only for display. Reminder, escalation, recovery and closed messages go to the targets that received the opening message. The digest for low-importance incidents goes to every target, including owners.

All logic that depends on time takes a `Clock`. The tests inject `FakeClock` and step through exact timestamps, so the 09:00:00 to 09:16:30 acceptance timeline runs in milliseconds and gives the same result on every run.

## 2. Availability trade-offs

**One scheduler, enforced twice.** Use one active instance during a rollout. The scheduler also holds a database lease that it renews every tick and that expires after 30 s by default. In a split-brain case, such as a pod that is still running after a node partition, the second instance cannot probe until the lease expires. Results carry a unique `(check_id, kind, scheduled_at)` key, so even an overlapping probe cannot be recorded twice. Notification jobs also have unique dedupe keys, so an overlap cannot send an email twice.

**Cost.** A pod restart or rollout leaves a monitoring gap of about 30 to 90 s while the new pod starts and takes the lease. Pulse writes the missed slots to `schedule_gaps` with the reason `scheduler_unavailable`. After `PULSE_GAP_FAULT_INTERVALS` missed slots (default 5), it raises a monitoring fault. Missing data never counts as success: availability is reported together with coverage, and a gap resets recovery progress.

Active/passive with two replicas would shorten the gap, but it would double the number of moving parts. A single replica is the right default for an internal monitor. Moving to two replicas needs only `replicas: 2` and `RollingUpdate`, because the lease already supports it.

**Who watches the watcher.** Pulse cannot report its own outage, so four independent signals are provided:

| Signal | Raised by | Covers |
|---|---|---|
| `OrionPulseDown`, `OrionPulseSchedulerStalled`, `OrionPulseNoLeader`, `OrionPulseDatabaseDown`, `OrionPulseAlertDeliveryBlocked`, `OrionPulseStaleChecks` | PrometheusRule (cluster monitoring and Alertmanager, which have their own notification path) | Pod down, scheduler stuck, lease lost, database lost, email blocked, checks not running |
| `GET /healthz/scheduler` on the Route, with no authentication and no data | Any external HTTP checker outside the cluster | Cluster, Route or Pulse completely unavailable |
| Liveness and readiness probes on port 9090 | Kubelet | Process hung or database unreachable |
| Monitoring faults shown on the dashboard | Pulse | Gaps, configuration errors, blocked delivery |

**Mail independence.** The primary transport is an SMTP relay that Pulse does not monitor through the Notification Dispatcher. If the dispatcher is configured as a transport (`PULSE_DISPATCHER_URL`), `PULSE_DISPATCHER_DEPENDS_ON` names the checks that monitor it. While any of those checks is down, the worker skips the dispatcher, so the dispatcher's own outage notice never goes through the dispatcher. If no usable transport remains, the job is **blocked**. That raises a fault, sets the `pulse_notification_delivery_blocked` metric and triggers the PrometheusRule alert. That alert path is independent of Pulse.

## 3. Check lifecycle and incident policy

```
              first failure            failures ≥ failuresToOpen
  UNKNOWN ──▶ HEALTHY ───────▶ PENDING (warning) ───────────────▶ DOWN (incident OPEN) ──▶ ACKNOWLEDGED
     │            ▲                                                  ▲   │                      │
     │            │ slow ≥ slowToDegrade                             │   │ successesToResolve   │
     │            └─────────────────────▶ DEGRADED (incident OPEN) ──┘   ▼ consecutive in-budget│
     │                                      (upgrade on failures)    RESOLVED ◀─────────────────┘
     │                                                    open or acknowledged ──close / pause / delete──▶ CLOSED
     └─ disabled / config_error / maintenance are display states that sit outside the machine
```

- **Outcomes.**
  - `ok`: valid and within the latency budget.
  - `slow`: valid but over budget.
  - `fail`: the dependency gave a wrong or no answer.
  - `error`: Pulse could not verify the dependency, for example because a secret was missing. An `error` result keeps the failure streak and resets recovery progress, but cannot open an incident on its own.
- **Opening.**
  - A failure count of at least `failuresToOpen` opens a **down** incident.
  - A slow count of at least `slowToDegrade` opens a **degraded** incident.
  - If a degraded incident then reaches the failure threshold, it is upgraded to down and the change is emailed once.
- **Resolution.**
  - Resolution needs `successesToResolve` consecutive scheduled, in-budget successes.
  - Manual runs are recorded but never change counters or incidents.
  - A stale check (no result for more than 2 intervals) is shown as unknown and never resolves anything.
- **Timers.**
  - One combined message goes out when both the escalation and reminder timers are due at once. Escalation adds the group's `escalateTo`.
  - Acknowledgement stops both timers.
  - A silence holds notifications until it expires. If the incident is still open at that point, the held opening message is sent.
  - A maintenance window marks results as in-maintenance and excludes them from availability.
  - Every silence and maintenance window records the actor, reason, start and end; the maximum length is 7 days.
- **Recovery mail.** It goes only to the groups whose earlier message was attempted or accepted. Outage notices still queued when the incident resolves are cancelled, because they are now stale.
- **Closing by hand.** An operator can close an open incident with a reason, and pausing or deleting a monitor closes its open incident. A closed incident records who closed it and why (`resolved_by`, `resolution`), cancels its pending emails, resets the monitor's counters and sends one CLOSED message to the groups already told. Recovery by passing checks records `resolved_by = pulse`.
- **Review.** Any incident can carry a root cause, a resolution and who fixed it, with the reviewer and time. Notes are timeline events. All of these appear in reports and the CSV export.

### Default policy per importance

| Importance | Interval | Failures to open | Reminder | Escalation |
|---|---|---|---|---|
| critical | 30 s | 2 | 15 min | 15 min |
| high | 60 s | 3 | 30 min | 30 min |
| medium | 5 min | 3 | 2 h | 4 h |
| low | 15 min | 3 | daily digest | none |

In every level, `slowToDegrade` is 3 and `successesToResolve` is 2. Admins change the values per importance under **Alerting → Policies**; a monitor can override the interval, failures to open, reminder and escalation.

## 4. Reason codes

The probe sorts every result into one code. Each code belongs to a class that tells the reader who should act:

| Class | Codes | Meaning |
|---|---|---|
| `availability` | `DNS`, `CONNECTION`, `TIMEOUT`, `HTTP_STATUS` (5xx and other unexpected status) | Dependency unreachable or failing |
| `credential` | `AUTHENTICATION` (401), `AUTHORIZATION` (403), `TOKEN_ENDPOINT` | Pulse's own credentials failed. The dependency may be healthy, so rotate or fix the secret |
| `throttling` | `THROTTLED` (429) | Rate limited; `Retry-After` is honoured |
| `contract` | `GRAPHQL_ERRORS`, `ASSERTION`, `CONTENT_TYPE`, `PARSE`, `REDIRECT`, `RESPONSE_TOO_LARGE` | Answered, but the answer was wrong |
| `tls` | `TLS` | Certificate or trust-chain failure |
| `config` | `HOST_NOT_ALLOWED`, `MISSING_SECRET`, `CONFIG`, `INTERNAL` | Pulse-side problem; recorded as `error`, never as a dependency outage |

Details are sanitized before they are stored. They contain no response bodies, tokens, query strings or email addresses. Assertions describe what was expected and never repeat the value they observed.

## 5. Data model

| Table | Purpose | Retention |
|---|---|---|
| `config_entities` | Current configuration: one row per monitor, policy, routing rule, contact point, owner, authentication profile and the general settings, with version, author and soft-delete marker | Live |
| `config_history` | Every version of every entity, with actor, action, note and full body | Kept |
| `config_revisions` | Hash and summary of each applied configuration | 365 d |
| `check_state` | Counters, open incident, last outcome and last manual run for each check | Live |
| `check_results` | One row per scheduled or manual run, sanitized | 30 d raw |
| `hourly_aggregates` | Expected, completed, valid, slow, failed, errors, maintenance, p95 and mean latency per check per hour | 365 d |
| `schedule_gaps` | Missed slots with a reason | 365 d |
| `incidents`, `incident_events` | Incident record (including scope, owner, resolved by, resolution, root cause, fixed by, reviewer) and timeline (including notes) | 365 d (open incidents are kept) |
| `notification_jobs`, `delivery_attempts` | Outbox with recipients and every attempt | 365 d |
| `suppressions` | Silences and maintenance windows | 365 d |
| `audit_events` | Who did what (configuration changes, acknowledge, close, review, silence, manual run, test, retry, import, export) | 365 d |
| `monitoring_faults` | Gaps, configuration errors, blocked delivery | 365 d |
| `leases`, `kv` | Scheduler lease and heartbeat | Live |
| `captured_mail` | Local mode only | 365 d |

All data is in PostgreSQL. Pulse always works from a local store: PGlite, a WebAssembly build of PostgreSQL that runs inside the Node process. The store persists to `data/pgdata` on a laptop, or to the mounted volume in OpenShift. When `PULSE_DATABASE` is on, triggers record every change in a local change log (`sync_outbox`, one entry per row). A background copy (`backend/db/sync.ts`) sends it to the PostgreSQL server, in its own schema, over a short-lived connection, and keeps it while the server is unreachable. Housekeeping deletes are not copied, so the server keeps the full history that the Records reports read. The same SQL, types and migrations run in both places. Ids are `TEXT`, times are `BIGINT` epoch milliseconds, and upserts use `ON CONFLICT`. Migrations and configuration writes run under advisory locks.

## 6. Availability compared with incident duration

These are separate figures and the dashboard shows both:

- **Availability** is the share of scheduled, non-maintenance results in a window that were `ok` or `slow`. Gaps and `error` results are left out of the denominator. **Coverage** (results recorded divided by results expected) is shown next to it, so a high availability figure with low coverage is visibly weak.
- **Incident duration** runs from the first failure of the streak that opened the incident to the moment of resolution. In the acceptance timeline, the first failure is at 09:00:00 and resolution is at 09:16:30, giving 16 min 30 s. The incident was confirmed at 09:00:30, but the duration counts from the first failure.

## 7. Volume estimate

`npm run validate` prints the estimate for any catalog and overlay. With the sample catalog and the default production policies (UAT and PROD: 12 runnable checks), it estimates about **19,400 results a day**:

| Importance | Checks | Interval | Results a day |
|---|---|---|---|
| critical | 4 | 30 s | 11,520 |
| high | 5 | 60 s | 7,200 |
| medium | 2 | 5 min | 576 |
| low | 1 | 15 min | 96 |

The local demo catalog uses shorter intervals, about 70,600 a day, to make the demo fast.

The 30-day raw window holds about 582,000 rows. At roughly 300 bytes a row, including indexes, that is about 175 MB of PostgreSQL storage. Hourly aggregates for 365 days add about 105,000 rows (about 20 MB). Incidents, jobs and audit events are small by comparison. A 5 GiB volume leaves more than tenfold headroom for catalog growth. Re-run `npm run validate` after changing the catalog.

## 8. Security model

- **Authentication.**
  - Local mode binds to `127.0.0.1` with a fixed role.
  - Production refuses to start unless auth is `proxy` or `oidc`.
  - In `proxy` mode, Pulse accepts only connections from loopback, meaning the oauth2-proxy sidecar, that carry the shared secret header. Groups map to viewer, operator and admin, and a user with no matching group is refused.
  - In `oidc` mode, bearer tokens are verified against the issuer's JWKS, checking issuer and audience.
- **Roles.**

  | Role | Can |
  |---|---|
  | viewer | Read everything except audit and configuration export; email addresses are hidden |
  | operator | Pause and resume monitors, change intervals, test and run checks (rate-limited), acknowledge, close, annotate and review incidents, silence, schedule maintenance, retry deliveries |
  | admin | Create, change and delete configuration, import and export it, read the audit log |

  Demo controls exist only in local mode.
- **Outbound requests.**
  - Every host must match `network.allowedHosts`, which admins edit in the dashboard. When the platform sets `PULSE_HOST_ALLOWLIST`, a host must also match that list, so the dashboard can narrow but never widen where Pulse may connect.
  - Outside local mode, only `https` is allowed, and loopback is allowed only in local mode.
  - Redirects are never followed.
  - TLS is verified against the system roots plus `PULSE_CA_FILE`.
  - Responses are capped at `maxResponseBytes`.
  - Concurrency is bounded overall and per host.
  - POST requires `reviewed: true`, and GraphQL accepts only named queries; mutations and subscriptions are rejected.
- **Secrets.**
  - Secrets come from the environment, from `*_FILE` variables or from `PULSE_SECRETS_DIR`.
  - They are registered with the sanitizer, so they are masked in every log line, stored detail, email and export.
  - The configuration holds only variable names; the dashboard cannot read or store secret values.
- **Headers.** Responses send CSP, `X-Frame-Options: DENY`, `nosniff` and `no-referrer`. Correlation ids are validated before they are echoed back.
