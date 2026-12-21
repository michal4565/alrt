# Quick start on Windows

## Test without LDAP

After `npm ci`, run `npm start` and open http://127.0.0.1:3626. The default local session is an Administrator on loopback. It uses simulated APIs, an embedded database and captured mail. No login is required.

Choose a role in the project root `.env` and restart the process after changing it.

```dotenv
PULSE_AUTH_MODE=local
PULSE_LOCAL_ROLE=reader
```

Use `reader` for read-only monitoring, `editor` to manage monitors and run jobs, or `admin` for all settings and users. The local identity is fixed for that process. To test the login screen and multiple accounts without a directory, replace those two lines with these local-only examples.

```dotenv
PULSE_AUTH_MODE=ldap
PULSE_LDAP_MOCK_USERS=reader:demo-read:viewer:Reader,editor:demo-edit:operator:Editor,admin:demo-admin:admin:Administrator
```

For real LDAP on a workstation, remove the mock users line, keep `PULSE_AUTH_MODE=ldap` and supply the [directory settings](ENVIRONMENT.md#authentication). Missing LDAP settings stop startup. A failed bind never activates local access. Production rejects both local access and mock accounts. Never expose a local instance through a proxy or tunnel.


Local mode runs everything on your workstation:

- the dashboard and API on `127.0.0.1:3626`
- a mock of every monitored API on `127.0.0.1:3627`
- an embedded PostgreSQL database (PGlite) and captured email under `data\`

It needs no Docker, cluster, credentials or network access, and it sends no real email.

## Prerequisites

- **Node.js 22.13 or later.** Node 24 LTS is recommended. Run `node --version` to check. The embedded database is a WebAssembly build of PostgreSQL that ships as an npm package, so you do not need Visual Studio build tools or a PostgreSQL installation.
- **npm**, which comes with Node.
- **PowerShell 5.1 or 7.**

## Start

From the repository folder:

```powershell
npm ci
```

```powershell
npm start
```

`npm start` compiles the server and UI, starts the embedded database, applies migrations, loads the sample configuration into the database on the first start, starts the mock and then prints:

```
  Orion Pulse (local) is running:  http://127.0.0.1:3626
  Mock API: http://127.0.0.1:3627   Database: embedded PostgreSQL in data/pgdata   Press Ctrl+C to stop.
```

Open http://127.0.0.1:3626. Stop the service with `Ctrl+C`. Structured JSON logs are written to the same console.

Everything is kept in `data\pgdata`: history, incidents, emails and the configuration you change in the dashboard. If you stop and start the service again, the dashboard shows earlier results, any open incident resumes where it was, and your configuration changes are still there. The sample catalog is loaded only into an empty database.

> Upgrading from an earlier build that used `data\pulse.db` (SQLite): that file is no longer read. Delete it, or keep it for reference; it is not migrated.

## The dashboard

| Page | What you do there |
|---|---|
| **Overview** | Current state, active incidents, availability per importance level, 24-hour uptime bars |
| **Monitors** | Internal and external APIs, filters by importance and status, pause/resume switch, interval, **New monitor** |
| **Monitor detail** | Availability, response-time chart, 7-day uptime, recent checks, incidents, who is alerted, change history; **Run check now**, **Edit**, **Duplicate**, **Delete** |
| **Incidents** | Active, resolved and closed incidents; acknowledge, add notes, close with a reason, record root cause, resolution and who fixed it; every email with its recipients |
| **Reports** | Availability, downtime, MTTA, MTTR and email counts for 24 h to 90 days; CSV export; print |
| **Alerting** | Policies per importance, routing rules, contact points, silences and maintenance windows |
| **Settings** | Owner teams, authentication profiles, allowed hosts, email delivery, import and export, change history, audit log |
| **Demo controls** | Local only: make mock APIs fail, read captured email |

The theme switch at the bottom of the sidebar offers **Light**, **Dark** and **Auto** (follows Windows). The choice is remembered in the browser.

## Demo walkthrough

The local sample shortens the check intervals so that a demo takes minutes: critical 10 s, high 15 s, medium 30 s, low 60 s.

1. **Overview.** Enabled monitors start as *Awaiting data* and turn *Up* within a few seconds. The two monitors that would cause real side effects (approval publisher and pipeline launcher) are paused, each with its reason.
2. **Add a monitor.** Open **Monitors → New monitor**.
   - Service `Workspace Manager`, operation `readiness`, cluster `cluster-c`, owner `workspace-team`, used by `dev-spaces-dashboard`.
   - Base URL `http://127.0.0.1:3627/workspace/cluster-a`, path `/api/ready`.
   - Add the assertion `/status` equals `UP`.
   - Click **Test now**. The result shows the status, timing and who would be emailed; nothing is stored.
   - Click **Create monitor**. It runs within one interval.
3. **Add a routing rule.** Open **Alerting → Routing rules → New rule**. Match importance *high* and service *Workspace Manager*; also email `portal-oncall`; escalate to `portal-escalation`. The **Who is alerted** tab of the monitor now lists the extra recipients.
4. **Break something.** Open **Demo controls** and set *Workspace Manager cluster A* to `http503`. After three consecutive failures (about 45 s), incidents open for both monitors that call it.
5. **Read the email.** **Demo controls → Captured email** shows `[LOCAL][HIGH][OPEN] Workspace Manager – readiness failed`. The incident page lists the same email with its recipients and delivery status. Each message is also written to `data\mail\*.eml`.
6. **Respond.** On the incident page click **Acknowledge** and add a note. Reminders and escalation stop. Fill in **Root cause**, **Resolution** and **Fixed by**, then **Save review**.
7. **Pause a monitor.** On **Monitors**, switch off the cluster-c monitor and give a reason. Its open incident is closed, and a CLOSED email goes to the people who were told about it.
8. **Recover.** Set the mock back to `healthy`. After 2 consecutive successes, the remaining incident resolves and one recovery email is captured.
9. **Change the schedule.** On **Monitors**, click a monitor's interval (for example `15s`) and choose `1m`. The new interval applies immediately. **Use importance default** removes the override.
10. **Report.** Open **Reports** and choose a period. The incident register shows who acknowledged, who resolved and who fixed each incident, with the root cause. Use **CSV** to download.

**Reset all** on Demo controls sets every mock back to healthy. To start again with an empty database and the sample configuration, stop the service and delete the `data` folder:

```powershell
Remove-Item -Recurse -Force .\data
```

## Options

Create a `.env` file in the repository folder; it is ignored by git. `.env.example` lists the options. Common ones:

| Setting | Default | Purpose |
|---|---|---|
| `PULSE_PORT` | 3626 | Dashboard and API port |
| `PULSE_MOCK_PORT` | 3627 | Mock API port. If you change it, change the URLs in `backend/mock/local.env` too |
| `PULSE_DATA_DIR` | data | Folder of the local store (`data/pgdata`). Ignored by git and Docker; delete it to start again |
| `POSTGRES_HOSTNAME` (with `POSTGRES_DATABASE`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_SCHEMA`) | not set | Also copy the data to a PostgreSQL server |
| `PULSE_DATABASE` | on when `POSTGRES_HOSTNAME` is set | `off` keeps everything on this laptop even when the `POSTGRES_*` settings are present |
| `PULSE_DB_SYNC_SECONDS` | 300 | How often changes are copied to the database (60 to 3600) |
| `PULSE_LOCAL_ROLE` | admin | reader, editor or admin |
| `PULSE_DEMO_CONTROLS` | true | Hides the Demo page when set to `false` |
| `PULSE_LOG_LEVEL` | info | `debug`, `info`, `warn` or `error` |

Variables set in the process environment override `.env`. `.env` in turn overrides `backend/mock/local.env`.

## Other commands

```powershell
npm test
```

```powershell
npm run validate
```

```powershell
```

`npm run validate` checks a catalog file without sending any request. With no arguments it uses the local sample. Use it on a YAML file before importing it.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `EADDRINUSE` on 3626 or 3627 | Another program is using the port. Set `PULSE_PORT` or `PULSE_MOCK_PORT` in `.env`, or stop the other program: `Get-NetTCPConnection -LocalPort 3626` shows its process id |
| Start fails with a database error after a crash | Stop every running copy, then start again. If it still fails, rename `data\pgdata` and start with a fresh database (the old folder keeps the history) |
| Configuration edits in `catalog.yaml` have no effect | Expected: the database owns the configuration. Import the file under **Settings → Import and export**, or delete `data` to reseed |
| Blank page after an upgrade | Hard-refresh the browser with `Ctrl+F5` |
| `npm ci` fails behind a corporate proxy | Set `npm config set proxy` and `https-proxy`, or point to the internal registry with `npm config set registry <url>` |
| Windows Firewall prompt | Not expected: local mode binds to `127.0.0.1` only. You can decline it |
