# Operator runbook

This runbook is for the team that operates Pulse. For each monitored dependency, the dependency's own runbook is linked from the check, from the incident page and from every email.

## 1. Reading the dashboard

| Status | Meaning | Action |
|---|---|---|
| Up | The last scheduled result was valid and within budget | None |
| Pending | Failing, but the threshold for opening an incident has not been reached yet | Watch |
| Degraded | Valid responses, but slower than the budget several times in a row; an incident is open | Tell the owner if it persists |
| Down | An incident is open | Follow §3 |
| Awaiting data | No recent result: just created or started, or stale for more than 2 intervals | Look at **Monitoring faults** and the scheduler heartbeat on Overview |
| Maintenance | Inside a maintenance window | None |
| Paused | Monitoring switched off by an operator; the reason is shown | Resume when the reason no longer applies |
| Config error | Pulse cannot run this check (missing URL, host not allowed, missing secret) | Fix the configuration (§5) |

Each status has a text label and a distinct shape, so colour is never the only signal.

Read **Availability** together with **Coverage**. Availability of 100 % with 40 % coverage means Pulse checked less than half the time. **Missed periods** lists the gaps and their reasons.

## 2. Reason classes: who acts

| Class | Typical codes | First action |
|---|---|---|
| availability | `CONNECTION`, `DNS`, `TIMEOUT`, `HTTP_STATUS` | Contact the owning team, or the platform team for network and DNS |
| credential | `AUTHENTICATION`, `AUTHORIZATION`, `TOKEN_ENDPOINT` | **Pulse's own credential** was rejected. The dependency may be healthy. Check whether the Secret was rotated or has expired, then §6 |
| throttling | `THROTTLED` | Pulse backs off as Retry-After asks. If it persists, agree on a quota with the owner |
| contract | `GRAPHQL_ERRORS`, `ASSERTION`, `PARSE`, `CONTENT_TYPE` | The service answered incorrectly. The owner should confirm whether the fixture or the contract changed |
| tls | `TLS` | Certificate expired, or the chain is not trusted. Check the trusted-CA bundle |
| config | `MISSING_SECRET`, `HOST_NOT_ALLOWED`, `CONFIG` | A Pulse-side problem: fix the monitor, its authentication profile, the allowed hosts or the Secret |

## 3. Handling an incident

1. **Open the incident** from the email link or from **Incidents**. Check four things:
   - **What is failing**: check, environment, cluster, reason and the expected versus observed result
   - **When**: first failure, when it was confirmed, the last success
   - **Alert emails**: every message, the contact points and the addresses it went to, and whether the relay accepted it
   - **Check results during this incident**
2. **Acknowledge.** Add a short note, for example "Investigating with reference team, bridge 1234". Reminders and escalation stop. The acknowledgement and its note are recorded in the timeline and the audit log.
3. **Engage the owner.** Use the runbook link. The "potentially affected" list names Orion features that depend on the service. Pulse has not confirmed them end to end, so treat them as a guide.
4. **Keep the timeline.** Use **Add a note** for findings, ticket numbers and decisions. Notes show in the timeline with your name.
5. **Optionally run the check manually** with **Run check now** on the monitor page. The result is stored separately and never resolves an incident. Each monitor allows one manual run every 60 s.
6. **Recovery is automatic.** Pulse resolves the incident after 2 consecutive in-budget scheduled successes and records it as resolved by `pulse`. The recovery email goes to every group that was notified.
7. **Close by hand only when recovery cannot prove itself**, for example a false alarm, a retired API or a fixture that was deleted. **Close incident** asks for a reason, records you as the person who closed it, cancels pending emails and tells the groups already notified. If the check keeps failing, a new incident opens after the usual threshold, so closing never hides a real outage for long.
8. **Record the review.** Fill in **Root cause**, **Resolution** and **Fixed by** on the incident page, during or after the incident. These fields appear in **Reports** and the incident CSV, so they are how recurring problems are found.

If the incident is caused by **Pulse itself**, for example an expired credential or a firewall change on the Pulse side, fix the cause, then let recovery happen. The reason class makes this visible: a `credential` failure is not a provider outage.

## 4. Silences and maintenance windows

| Use | When |
|---|---|
| **Maintenance** | Planned provider work. Results are marked as maintenance and excluded from availability, and no incident opens |
| **Silence** | The issue is known and you want quiet while you work on it. Checks continue and incidents still open, but notifications are held. If the incident is still open when the silence ends, Pulse sends the opening message then |

Create either one under **Alerting → Silences and maintenance → New silence**.

- **Scope.** Each one targets checks, a cluster, a service, an owner or an environment.
- **Required fields.** A reason, such as the change number, and an end time, at most 7 days ahead.
- **Records.** Every create and cancel is recorded with the actor.
- **Early end.** Cancel it as soon as the work finishes.

## 5. Onboarding a new API (no code change, no restart)

Monitors are added, changed and removed in the dashboard (Editor or Administrator). Every change is validated against the whole configuration before it is saved, kept in **Settings → Change history** with your name and note, and applied at once. The examples below show the same definitions as YAML, which is the format of **Settings → Import and export** and of `docs/catalog.template.yaml` (every field, with comments).

**Before you start**, agree on the following with the owning team:

- the operation to call, which must be read-only, a health endpoint or a documented dry run
- a synthetic fixture that will always exist
- the expected response
- the importance
- the owner team and the contact point that should be emailed
- the latency budget

### Example A: REST GET

```yaml
  - id: entitlement-lookup                 # stable; never reuse or rename
    configKey: ENTITLEMENT_API             # inventory alias (documentation only)
    service: Entitlements
    operation: user lookup
    cluster: shared
    scope: internal
    owner: platform-team                   # must exist under owners:
    consumers: [project-onboarding]
    importance: high                       # proposed; confirm with the owner
    verifies: read-operation
    notifyGroup: portal-oncall             # must exist under notificationGroups:
    enabled: true
    runbook: https://runbooks.example.internal/orion-pulse/entitlements
    urlEnv: ENTITLEMENT_API                # URL comes from this variable, per environment
    auth: entitlementReader                # define under authProfiles: (type apiKey | bearer | basic | oauth2 | none)
    request:
      type: rest
      method: GET
      path: /users/pulse-synthetic
      params: { include: summary }
    expect:
      status: [200]
      contentType: application/json
      assertions:
        - { path: /id, equals: "pulse-synthetic" }
        - { path: /roles, nonEmpty: true }
    timeoutMs: 5000
    latencyBudgetMs: 1500
```

Add the auth profile, which holds only variable names and never values:

```yaml
authProfiles:
  entitlementReader: { type: bearer, secretEnv: ENTITLEMENT_TOKEN }
```

### Example B: GraphQL named query

```yaml
  - id: catalog-component-lookup
    configKey: CATALOG_GRAPHQL
    service: Software Catalog
    operation: component lookup
    cluster: shared
    scope: internal
    owner: platform-team
    consumers: [component-pages]
    importance: medium
    verifies: read-operation
    notifyGroup: portal-oncall
    enabled: true
    urlEnv: CATALOG_GRAPHQL
    auth: catalogClient                    # e.g. { type: oauth2, tokenUrlEnv: ..., clientIdEnv: ..., clientSecretEnv: ..., scope: catalog.read }
    request:
      type: graphql
      method: POST
      query: |
        query PulseComponent($name: String!) {
          component(name: $name) { name lifecycle }
        }
      variables: { name: "pulse-synthetic-component" }
    expect:
      status: [200]
      noGraphQLErrors: true
      assertions:
        - { path: /data/component/name, equals: "pulse-synthetic-component" }
        - { path: /data/component/lifecycle, oneOf: ["production", "experimental"] }
    latencyBudgetMs: 2000
```

GraphQL checks must contain exactly one **named query**. Pulse rejects mutations, subscriptions and anonymous operations when it validates the catalog. A REST `POST` additionally needs `reviewed: { by, date, note }`, recording who confirmed that the call is read-only.

The assertions you can use on any JSON Pointer `path` are `equals`, `oneOf`, `exists`, `nonEmpty` and `type`. Failure messages state the expectation and never the observed value, so response data does not leak into email.

### Steps

1. **Prerequisites outside Pulse.**
   - If the API needs credentials, add the secret keys to the environment's Secret and restart once (ENVIRONMENT.md), then create an **authentication profile** under **Settings → Authentication** that names those keys.
   - If the URL should come from Orion's configuration, add the variable (for example `ENTITLEMENT_API`) to the runtime environment. Otherwise use a literal base URL in the monitor.
   - If the host is new, add it under **Settings → Allowed hosts**, and to the NetworkPolicy, the firewall and `PULSE_HOST_ALLOWLIST` if the platform sets one (ENVIRONMENT.md).
   - If the owner team or contact point is new, add it under **Settings → Owner teams** or **Alerting → Contact points**.
2. **Monitors → New monitor.** Fill in what is monitored, the request, the expected response, and the schedule and alerting section. Leave schedule fields empty to use the importance policy.
3. **Test now.** The result shows the HTTP status, timing, the reason code and who would be emailed. Nothing is stored and no email is sent. Repeat until it passes.
4. **Create monitor** with a change note, for example the change number and the owner's agreement. It starts running within one interval.
5. Create it in UAT first. When it has been *Up* for a day with latency well inside the budget, export it (or re-create it) in PROD and COB. **Duplicate** on the monitor page copies a definition for another cluster.
6. Show the owner the email format using the local demo or [EMAIL-EXAMPLES](EMAIL-EXAMPLES.md), and confirm the contact point addresses.

To try a new monitor locally first, run `npm start` and point it at the mock (`http://127.0.0.1:3627/...`). The mock only serves the built-in targets; **Test now** is enough to confirm the definition and who would be emailed.

### Changing who is emailed

- **One monitor:** edit its contact point and the **Also email the owner team** switch.
- **A group of monitors:** add a routing rule under **Alerting → Routing rules**. Match on importance, internal or external scope, service, cluster or tag; choose the contact points to add and to escalate to. Every matching rule applies. The **Who is alerted** tab of a monitor shows the result.
- **Timing:** edit the policy for the importance level under **Alerting → Policies by importance**, or override the interval, threshold, reminder or escalation on one monitor.

### Pausing, changing the interval, retiring

- **Pause** with the switch on **Monitors** or the button on the monitor page. A reason is required. Checks stop, and an open incident is closed with that reason. **Resume** starts checking again at the next slot.
- **Interval:** click the interval on **Monitors** or **Every …** on the monitor page. **Use importance default** removes the override.
- **Retire:** **Delete monitor** (menu on the monitor page) asks for a reason. History, incidents and reports are kept, and the id is never reused. Pause instead if the API may come back.

## 6. Delivery faults

Use **Settings → Email delivery**, the **Alert emails** section of each incident, and the delivery warning on Overview.

| State | Meaning | Action |
|---|---|---|
| pending / sending | Queued, or being sent | None |
| accepted | The SMTP relay or dispatcher accepted the message. This does not prove inbox delivery | None |
| failed | The last attempt failed; it will retry with backoff (30 s → 15 min, 6 attempts) | Watch |
| blocked | No usable transport, for example SMTP failing while the dispatcher's own check is down | Fix the relay, then click **Retry**. A monitoring fault and the `OrionPulseAlertDeliveryBlocked` alert are raised |
| exhausted | All attempts used up | Fix the cause, then **Retry** |
| cancelled | The incident resolved before the outage notice could be sent, so the stale notice was not sent | None |

If messages are **accepted** but nobody receives them, the problem is downstream of Pulse: relay rules, distribution-list membership or spam filtering. Ask the mail team to trace the message by its Message-ID, which is `<job id@orion-pulse>`. `GET /api/v1/notifications` returns the job `id` and the relay's `provider_ref`.

When SMTP credentials are rejected, the reason in delivery attempts says so. Rotate them as in ENVIRONMENT.md.

## 7. Pulse health

| Symptom | Check |
|---|---|
| Overview shows "Lost contact with Pulse" | Pod status, Route, proxy container logs |
| Scheduler heartbeat is old, or checks are stale | container logs; database reachability with `/readyz`; whether another instance holds the lease (`pulse_scheduler_leader`) |
| Missed periods with reason `scheduler_unavailable` after a rollout | Expected for 30 to 90 s; investigate if longer |
| Many `rate_limited` gaps | The provider is throttling Pulse. Lengthen the check interval or agree on a quota |
| Database growing faster than expected | `npm run validate` volume estimate. Retention runs hourly; check logs for `retention` |

Logs are JSON, one line per event, with `correlationId`. Look up a result's correlation id from the check page, then search the logs for it.
