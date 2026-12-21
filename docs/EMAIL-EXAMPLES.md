# Example notification emails

Generated from the real templates by replaying the acceptance timeline (09:00:00 failure, 09:00:30 GraphQL errors, 09:15:30 combined reminder and escalation, 09:16:30 recovery). Addresses are placeholders.

Email is plain text so it renders the same in every client and survives forwarding. Times are UTC. Identifiers and the dashboard link let the reader go straight to the incident. Wording says "potentially affected" unless the check is an end-to-end check.

## Opening

```text
To: portal-oncall@example.invalid, reference-team@example.invalid
Subject: [PROD][CRITICAL][OPEN] Application Reference – lookup failed

Pulse opened incident INC-20261220-12D1F2: the check is failing.

Incident:             INC-20261220-12D1F2
State:                OPEN (down)
Environment:          PROD
Cluster:              shared
Service / operation:  Application Reference / lookup
Check:                reference-lookup (verifies: read-operation)
Potentially affected: application-search, change-validation (not confirmed end-to-end)
First failure (UTC):  2026-12-20T09:00:00Z
Confirmed (UTC):      2026-12-20T09:00:30Z
Last success before:  2026-12-20T08:59:30Z
Duration so far:      30s
Reason:               GRAPHQL_ERRORS (contract) – GraphQL response contained 1 error(s) [codes: INTERNAL_SERVER_ERROR]
Expected:             HTTP 200; no GraphQL errors; /data/applicationDetails/0/id equals "SYNTHETIC-001"; within 1500ms budget
Observed:             HTTP 200, 1 GraphQL error(s)
Owner:                reference-team
Notified groups:      portal-oncall, reference-team (owner)
Dashboard:            https://pulse.example.invalid/#/incidents/INC-20261220-12D1F2
Runbook:              https://runbooks.example.internal/orion-pulse/reference-lookup

Acknowledge in the dashboard to stop reminders and escalation. Monitoring continues until recovery is confirmed.
Provider acceptance of this message is recorded by Pulse; it does not confirm inbox delivery.

```

## Combined escalation and reminder (09:15:30)

```text

To: duty-manager@example.invalid, portal-oncall@example.invalid, reference-team@example.invalid
Subject: [PROD][CRITICAL][ESCALATED][REMINDER] Application Reference – lookup failed

Escalation and reminder: incident INC-20261220-12D1F2 is still open and unacknowledged after the escalation deadline.

Incident:             INC-20261220-12D1F2
State:                OPEN (down)
Environment:          PROD
Cluster:              shared
Service / operation:  Application Reference / lookup
Check:                reference-lookup (verifies: read-operation)
Potentially affected: application-search, change-validation (not confirmed end-to-end)
First failure (UTC):  2026-12-20T09:00:00Z
Confirmed (UTC):      2026-12-20T09:00:30Z
Last success before:  2026-12-20T08:59:30Z
Duration so far:      15m 30s
Reason:               GRAPHQL_ERRORS (contract) – GraphQL response contained 1 error(s) [codes: INTERNAL_SERVER_ERROR]
Expected:             HTTP 200; no GraphQL errors; /data/applicationDetails/0/id equals "SYNTHETIC-001"; within 1500ms budget
Observed:             HTTP 200, 1 GraphQL error(s)
Owner:                reference-team
Notified groups:      portal-oncall, portal-escalation, reference-team (owner)
Dashboard:            https://pulse.example.invalid/#/incidents/INC-20261220-12D1F2
Runbook:              https://runbooks.example.internal/orion-pulse/reference-lookup

Acknowledge in the dashboard to stop reminders and escalation. Monitoring continues until recovery is confirmed.
Provider acceptance of this message is recorded by Pulse; it does not confirm inbox delivery.

```

## Recovery

```text

To: duty-manager@example.invalid, portal-oncall@example.invalid, reference-team@example.invalid
Subject: [PROD][CRITICAL][RESOLVED] Application Reference – lookup recovered

Incident INC-20261220-12D1F2 is resolved: consecutive valid, within-budget scheduled checks succeeded.

Incident:             INC-20261220-12D1F2
State:                RESOLVED
Environment:          PROD
Cluster:              shared
Service / operation:  Application Reference / lookup
Check:                reference-lookup (verifies: read-operation)
Potentially affected: application-search, change-validation (not confirmed end-to-end)
First failure (UTC):  2026-12-20T09:00:00Z
Confirmed (UTC):      2026-12-20T09:00:30Z
Last success before:  2026-12-20T08:59:30Z
Resolved (UTC):       2026-12-20T09:16:30Z
Outage duration:      16m 30s
Recovery evidence:    2 consecutive scheduled checks valid and within 1500ms
Failed checks:        32
Reason:               GRAPHQL_ERRORS (contract) – GraphQL response contained 1 error(s) [codes: INTERNAL_SERVER_ERROR]
Expected:             HTTP 200; no GraphQL errors; /data/applicationDetails/0/id equals "SYNTHETIC-001"; within 1500ms budget
Observed:             HTTP 200, 1 GraphQL error(s)
Owner:                reference-team
Notified groups:      portal-oncall, portal-escalation, reference-team (owner)
Dashboard:            https://pulse.example.invalid/#/incidents/INC-20261220-12D1F2
Runbook:              https://runbooks.example.internal/orion-pulse/reference-lookup

Provider acceptance of this message is recorded by Pulse; it does not confirm inbox delivery.
```

## Closed by hand

Sent when an operator closes an open incident, or when a monitor with an open incident is paused or deleted. It goes to the same recipients as the earlier messages. The last line depends on why it was closed: here the monitor was paused.

```
To: portal-oncall@example.invalid, workspace-team@example.invalid
Subject: [PROD][HIGH][CLOSED] Workspace Manager – readiness incident closed

Incident INC-20261220-7CB8DE was closed by j.smith without automatic recovery evidence.

Incident:             INC-20261220-7CB8DE
State:                CLOSED
Environment:          PROD
Cluster:              cluster-c
Service / operation:  Workspace Manager / readiness
Check:                workspace-readiness.cluster-c (verifies: health-endpoint; a healthy endpoint does not prove business operations work)
Potentially affected: dev-spaces-dashboard (not confirmed end-to-end)
First failure (UTC):  2026-12-20T22:22:27Z
Confirmed (UTC):      2026-12-20T22:22:57Z
Last success before:  2026-12-20T22:21:57Z
Closed (UTC):         2026-12-20T22:24:35Z
Closed by:            j.smith
Reason for closing:   monitoring disabled by j.smith: Cluster C decommissioned (CHG0012377)
Failed checks:        9
Reason:               HTTP_STATUS (availability) – HTTP 503: expected 200
Expected:             HTTP 200; /status equals "UP"; within 2000ms budget
Observed:             HTTP 503
Owner:                workspace-team
Notified groups:      portal-oncall, workspace-team (owner)
Dashboard:            https://pulse.example.invalid/#/incidents/INC-20261220-7CB8DE
Runbook:              https://runbooks.example.internal/orion-pulse/workspace-manager

Monitoring of this API is paused; no checks run and no alerts are sent until it is resumed.
Provider acceptance of this message is recorded by Pulse; it does not confirm inbox delivery.
```
