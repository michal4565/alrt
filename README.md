# Orion Pulse

Orion Pulse watches the APIs that the Orion developer portal depends on, internal and external, and emails the right people when one of them breaks. It probes each dependency on a schedule, keeps a history of every check, opens and resolves incidents with a policy for each importance level, and sends one message per state change rather than one per failed probe.

Everything is managed from the dashboard:

- **Monitors.** Add, edit, duplicate, pause, resume and delete monitors. Change how often each one runs. Test a definition before saving it.
- **Alerting.** Edit the policy for each importance level (critical, high, medium, low): how often to check, when to open an incident, how often to remind, when to escalate. Routing rules add recipients for monitors that match an importance, scope, service, cluster or tag. Contact points are named lists of email addresses. Silences and maintenance windows mute alerts for a while.
- **Incidents.** Acknowledge, add notes, close with a reason, and record the root cause, resolution and who fixed it. Every email is kept with its recipients and delivery result.
- **Reports.** Availability, downtime, mean time to acknowledge and recover, incidents and email activity by monitor, importance and scope, with CSV export.
- **Settings.** Owner teams, authentication profiles (secret names only), allowed hosts, email delivery, YAML import and export, configuration history and the audit log.
- **Themes.** Light, dark, or follow the operating system; the choice is remembered per browser.

All data, including the configuration, lives in PostgreSQL. Every configuration change is validated against the whole configuration, versioned, audited and applied without a restart.

It runs as a single Node.js service on port **3626**. That service serves the dashboard, a versioned REST API (`/api/v1`), the scheduler and the notification worker. There are two ways to run it:

| Mode | Database | Mail | Identity | Used for |
|---|---|---|---|---|
| `local` | Local store in `data/pgdata` (embedded PostgreSQL), also copied to a PostgreSQL server when `PULSE_DATABASE` is on | Captured to the database and `data/mail/*.eml` | Fixed local role | Windows workstation, demos, development |
| `production` | Local store on the mounted volume, copied to the PostgreSQL server every 5 minutes | SMTP or HTTP mail delivery | Trusted proxy, OIDC or LDAP | Container |

## Quick start (Windows, PowerShell)

```powershell
npm ci
npm start
```

Open http://127.0.0.1:3626. Local mode starts a loopback mock of every monitored API on port 3627. It starts an embedded PostgreSQL database in `data/pgdata`, applies migrations, loads the sample catalog into the database on first start, and captures email instead of sending it. It needs no Docker, cluster, credentials or network access. History and configuration are kept in `data/` between restarts. The **Demo controls** page lets you break and repair individual mock APIs to watch incidents open, escalate and recover. For details see [docs/QUICKSTART-WINDOWS.md](docs/QUICKSTART-WINDOWS.md).

Local access defaults to Administrator. Test Reader or Editor access or enable real LDAP using the [sign-in instructions](docs/QUICKSTART-WINDOWS.md#test-without-ldap). See [production environment variables](docs/ENVIRONMENT.md) for the container.

See [Connect and maintain API monitors](docs/API-MONITORS.md) for GET, POST, JSON assertions, authentication and troubleshooting.

## Commands

| Command | Purpose |
|---|---|
| `npm start` | Build and start in local mode |
| `npm run start:prod` | Start the built service (`dist/`). Settings come only from the environment |
| `npm run validate -- [--catalog f] [--overlay f] [--env-file f]` | Check a catalog, overlay and env file. Sends no requests |
| `npm run schema` | Regenerate `docs/catalog.schema.json` |
| `npm test` | Run the full test suite: deterministic clock, in-process mock, embedded PostgreSQL |
| `npm run licenses` | List the licence of every installed package (`-- --prod` for runtime only) |
| `npm run typecheck` | Type-check server and UI |
| `npm run build` | Compile server (`dist/server`) and UI (`dist/ui`) |
| `npm run all-code` | Write `ALL_APP_CODE.txt` with the files changed since the last hand-over (see below) |

### Carrying changes to another laptop

`node scripts/build-all-code.mjs` writes `ALL_APP_CODE.txt` with **only the files that changed since the last hand-over** (plus a list of files to delete). On the other laptop: `bash recreate-app.sh -f` (add `--prune` to delete the listed files); it prints what to run next (`npm install`, `npm run build`, restart) only when needed. `--full` writes the whole application, `--again` also includes the hand-over before the last one, `--check` lists without writing. The spreadsheet and pictures travel as base64 text at the end of the file.

## Architecture

The [two-stage Dockerfile](Dockerfile) builds a single service. See [Production settings](docs/ENVIRONMENT.md) for database access, authentication, mail and catalog requirements.

### Data flow

1. **Configuration.** The configuration (monitors, policies, routing rules, contact points, owners, authentication profiles and allowed hosts) is stored in PostgreSQL. On the very first start, Pulse initializes an empty production inventory with `PULSE_ENVIRONMENT`, or loads an explicitly supplied catalog; after that the database is the source of truth and the YAML files are used only for import and export. Every change made in the dashboard or API is validated against the whole configuration (schema and cross-field rules), saved with a version number and a history entry, audited, and applied live. Each monitor's URL is a literal base URL or the variable it names; credentials come from Secrets. A single invalid monitor is shown as misconfigured. Each applied configuration is recorded as a config revision.
2. **Scheduling.** The scheduler holds a database lease, so only one instance probes at a time. It works out each check's next slot. Two runs of the same check never overlap. A unique `(check, kind, slot)` row prevents double-recording. Missed slots are written down as gaps and are never quietly filled.
3. **Probing.** The probe:
   - checks the host against the allowlist;
   - adds authentication, using a cached OAuth2 token where configured;
   - sends the request with TLS verification, no redirects, a deadline and a response-size limit;
   - evaluates the declared assertions.
   
   The result is one sanitized reason code, such as `HTTP_5XX`, `AUTH_REJECTED`, `GRAPHQL_ERRORS` or `TIMEOUT`. Only safe transient failures are retried within the slot.
4. **Recording.** In one transaction, Pulse stores the result and updates the check's counters. It runs the state machine. Any opening, upgrade, acknowledgement or resolution is written together with its notification jobs, each with a unique dedupe key.
5. **Timers.** Every tick, Pulse evaluates escalation and reminder timers, staleness, suppression expiry and the low-importance digest.
6. **Delivery.** The worker claims due jobs. It cancels any outage notice whose incident has already resolved. It tries each transport in order, skipping a transport whose own dependency check is down. A failed attempt is retried with backoff. A job that can no longer be delivered raises a monitoring fault, which is shown on the dashboard and counted in metrics.
7. **Reading.** The dashboard and API read the same tables. A retention job rolls raw results into hourly aggregates after 30 days and deletes history after 365 days. Incidents that are still open are never deleted.

More detail, including the trade-offs, is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Assumptions

- **The database owns the configuration.** The YAML catalog seeds an empty database only. Later edits to `catalog.yaml` have no effect until they are imported (Settings → Import and export, or `POST /api/v1/config/import`). Export the configuration to keep a reviewed copy in Git.
- **Inventory keys are aliases, not contracts.** The configuration keys from the Orion inventory, such as `DRIFT_API` and `MAIL_API`, name the variable that holds each URL. The request paths, GraphQL queries, fixtures and assertions in `backend/mock/catalog.yaml` are placeholders that match the local mock. Before a check is enabled outside the demo, its owning team must confirm the operation.
- **Importance levels are proposals.** Values marked `# proposed` in the catalog still need a review with each owner.
- **Mail uses an SMTP relay.** It is independent of the monitored Notification Dispatcher. The dispatcher can be added as a fallback transport. When its own check is down, Pulse skips it, so it can never be used to report its own outage.
- **Two checks stay disabled.** `SEND_TO_ONEAPPROVAL_URL` and `ORION_ENV_GW_ENDPOINT` cause side effects in the real world. They stay disabled until their owners document a dry-run or read-only status operation.
- **No fallback between environments or clusters.** Every check reads one URL variable. If that variable is missing, the check is marked misconfigured. Pulse never borrows another environment's or cluster's URL.
- **One active scheduler.** Run a single active instance. The database lease also guards against two pods probing at once during a disruption. Section 2 of [ARCHITECTURE](docs/ARCHITECTURE.md) explains why this design trades a short gap for simplicity.
- **Times are UTC.** Times in email, the API and CSV exports are UTC. The dashboard shows UTC and a relative time.

## Repository layout

```
orion-pulse/
├─ backend/
│  ├─ main.ts, pulse.ts          Process entry and composition root
│  ├─ config/                    Schema, overlay merge, validation, configuration store, secrets, settings
│  ├─ db/                        PostgreSQL adapter (server or embedded) and migrations
│  ├─ probe/                     HTTP client, auth (incl. OAuth2 cache), assertions, reason codes
│  ├─ engine/                    State machine, incident service, suppressions, audit
│  ├─ notify/                    Templates, transports (capture, SMTP, HTTP), delivery worker
│  ├─ scheduler/                 Slot scheduler and leader lease
│  ├─ stats/                     p95, availability, coverage, retention
│  ├─ routes/                    Express route paths, HTTP verbs and role requirements
│  ├─ controllers/               Named handlers for each route group
│  ├─ middleware/                Authentication and role checks
│  ├─ http/                      API context, response conversion and error helpers
│  ├─ util/log.ts                Caller-aware terminal and JSON logging
│  ├─ mock/                      Loopback mock of every monitored API (local mode, tests)
│  └─ cli/                       validate, schema
├─ frontend/
│  ├─ main.tsx, App.tsx          React entry, application shell and page selection
│  ├─ layout/                    Sidebar, theme controls and top bar
│  ├─ pages/                     Screen-level components
│  ├─ components/dashboard/      Activity and performance charts, metric calculations
│  ├─ components/                Forms, status, charts, dialogs and layout elements
│  ├─ hooks/                     Routing and theme state
│  ├─ services/                  HTTP client, polling and connection state
│  └─ styles/                    Shared and dashboard styles
├─ test/                         Vitest suites (acceptance, behaviours, management, probe, catalog, security, postgres)
├─ docs/                         Architecture, API, quick start, runtime settings, runbook, email examples
├─ Dockerfile                    Two-stage build and non-root Node runtime
└─ package.json / package-lock.json
```

## Documentation

| Document | Contents |
|---|---|
| [docs/QUICKSTART-WINDOWS.md](docs/QUICKSTART-WINDOWS.md) | Local install, demo walkthrough, troubleshooting |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Components, data model, state machine, availability trade-offs, volume |
| [docs/API.md](docs/API.md) | REST API reference and roles |
| [docs/ENVIRONMENT.md](docs/ENVIRONMENT.md) | Production environment variables, secrets, catalog and logging |
| [docs/RUNBOOK.md](docs/RUNBOOK.md) | Operating Pulse: onboarding checks, handling incidents, silences, delivery faults |
| [docs/EMAIL-EXAMPLES.md](docs/EMAIL-EXAMPLES.md) | Open, escalation, recovery and closed messages |

## Licence of dependencies

All runtime and development dependencies are free and open source under permissive licences: MIT, ISC, Apache-2.0, BSD and similar. The Geist and Geist Mono fonts are bundled with the dashboard under the SIL Open Font Licence 1.1; the dashboard loads nothing from the internet. Run `npm run licenses` for the dependency report.
