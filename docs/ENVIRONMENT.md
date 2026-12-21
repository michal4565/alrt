# Production configuration

Build from the repository root with `docker build -t orion-pulse:prod .`. To use an internal mirror, set `--build-arg NODE_IMAGE=your-registry/node:24-bookworm-slim`. The builder needs the locked npm packages. The runtime uses the compiled server, bundled dashboard and production dependencies. It installs nothing at startup.

## First start without a catalog

Set `PULSE_ENVIRONMENT` to `prod`, `uat` or `cob`. Use a separate PostgreSQL database per environment with permission to create and migrate tables. An empty database starts with no monitors and uses the host allowlist below. Sign in with the bootstrap administrator ID, configure teams and recipients in Settings, then add monitors. Subsequent starts use the saved configuration. Changing the environment label does not reset or migrate an existing database.

## Deploying to OpenShift

The `deploy` folder holds two equivalent ways to deploy. Use one of them:

- `deploy/openshift`: plain manifests. Fill in the Secret values in the cluster, then run `oc apply -k deploy/openshift`.
- `deploy/helm/orion-pulse`: a Helm chart. Set the same values in `values.yaml` or with `--set`, then run `helm upgrade --install orion-pulse deploy/helm/orion-pulse`.

Both create a ServiceAccount, ConfigMap, Secret, PersistentVolumeClaim (5 GiB), Deployment, Service, Route and NetworkPolicy. The Deployment runs one pod, because the pod owns the volume that holds its local store (see Where data is kept). Updates stop the old pod before starting the new one, and OpenShift restarts the pod if it stops. The Route exposes only the dashboard port (3626). The ops port (9090) serves `/healthz` and `/metrics` inside the cluster.

### ConfigMap

Settings that are not secret: sign-in (`PULSE_AUTH_MODE`, `PULSE_LDAP_URL`, `PULSE_LDAP_BASE_DN`, `PULSE_LDAP_SERVICE_DN`, `PULSE_LDAP_DOMAIN_SUFFIX`, `PULSE_LDAP_TLS_VERIFY`), roles (`PULSE_ADMINS`, `PULSE_ROLE_*_GROUPS`), `PULSE_ENVIRONMENT`, `PULSE_TIMEZONE`, `PULSE_HOST_ALLOWLIST`, mail (`PULSE_MAIL_TRANSPORTS`, `NOTIFICATION_MAIL_URL`, `NOTIFICATION_MAIL_PATH`, `NOTIFICATION_DEFAULT_SENDER`, `NOTIFICATION_GREETING`), database (`POSTGRES_DATABASE`, `POSTGRES_SCHEMA`, `DATABASE_SSL`, `POSTGRES_SSL_*`) and `PULSE_LOG_FORMAT`.

### Secret

`PULSE_LDAP_SERVICE_PASSWORD`, `NOTIFICATION_EMAIL_USERNAME`, `NOTIFICATION_EMAIL_PASSWORD`, `POSTGRES_HOSTNAME`, `POSTGRES_PORT`, `POSTGRES_USER`, `POSTGRES_PASSWORD` and `PULSE_METRICS_TOKEN`. Fill the values in the cluster or your secret manager. Never commit real passwords.

### Where data is kept

Pulse always works from its own local store: an embedded PostgreSQL in a folder. On a laptop that is `data/pgdata`, which git and the container image ignore. In OpenShift it is the volume mounted at `/var/lib/orion-pulse`. Pulse never keeps a database connection open, and it keeps running while the database is down.

| `PULSE_DATABASE` | What happens |
|---|---|
| `off` | Everything stays in the local store. Nothing is sent anywhere. Delete the folder to start again. |
| `on` (default when `POSTGRES_HOSTNAME` is set) | Every change is recorded in the local store. Every `PULSE_DB_SYNC_SECONDS` (default 300, from 60 to 3600) Pulse opens a connection, copies what changed, and closes it. If the database cannot be reached, the changes wait and go with the next successful copy. Nothing is lost. |

- **The first copy** to a database sends everything the local store holds. This is also what happens when you switch from `off` to `on`. A row that changed many times while the database was down is sent once, in its latest version.
- **History:** the local store clears old raw checks (`PULSE_RETENTION_RESULTS_DAYS`, default 30) and old history (`PULSE_RETENTION_HISTORY_DAYS`, default 365) to stay small. That clearing is **not** copied, so the database keeps everything.
- **A new or empty local store** (first start on a new volume, or after you deleted `data/pgdata`) is first rebuilt from the database: settings, users, open incidents and recent history. Pulse waits up to `PULSE_DB_RESTORE_WAIT_SECONDS` (120 in OpenShift, 10 on a laptop) for the database. If it still cannot be reached, Pulse starts empty and loads the saved settings at the first successful copy.
- **Sign-in tokens** are never copied, and neither is the change log itself.
- **Settings → Database** shows where data is kept, whether the database is reachable, how many changes are waiting, and when the last copy ran. It has a **Copy now** button.
- **Stuck changes:** a change that the database refuses five times is set aside so it doesn't hold up the rest. It shows as "Could not be copied", and **Try failed changes again** sends it again once the cause is fixed.

What the database holds, for reports:

| Data | Tables |
|---|---|
| People | `users` (role, first and last sign-in, number of sign-ins), `sessions` (each sign-in: start, last activity, end and why), `user_activity` (each page and each API or incident a person opened, and for how long) |
| APIs | `check_results` (every check: time, outcome, HTTP status, response time, reason), `hourly_aggregates`, `schedule_gaps`, `check_state` |
| Incidents and the work on them | `incidents` (with root cause, resolution, fixed by, reviewed by), `incident_events` (acknowledgements, work notes, closures), `notification_jobs` and `delivery_attempts` (every alert email) |
| Changes | `config_entities`, `config_history` (every monitor and setting change), `audit_events` (who did what) |

**Reports → Records** reads from the database, so it covers the full history. If the database cannot be reached, it reads from this machine and says so. It offers four reports, each downloadable as CSV:

- **API history:** checks, failures, availability, response time, incidents, downtime and work notes per API.
- **Incident work log:** who acknowledged each incident, the notes, root cause, fix, and who fixed it.
- **People** (administrators only): sign-ins, minutes active, pages viewed, changes made, and the APIs each person spent most time on.
- **Time per API** (administrators only): minutes per person per API.

### Database

Pulse connects to `POSTGRES_HOSTNAME`:`POSTGRES_PORT` (default 5432), database `POSTGRES_DATABASE`, as `POSTGRES_USER` with `POSTGRES_PASSWORD`. A single `PULSE_DB_URL` can be given instead. Pulse creates and upgrades its own tables at startup.

- `POSTGRES_SCHEMA` is the schema for the Pulse tables, for example `orion_pulse`. Pulse creates it when the account is allowed to; otherwise ask the DBA to create it. **Give Pulse its own schema.** Pulse refuses to start in a schema that already holds another application's tables, so it can never change them.
- `POSTGRES_SET_ROLE` switches to an owner role after connecting, when your database grants rights to that role.
- `DATABASE_SSL`: `require` uses TLS; `no-verify` uses TLS without checking the server certificate. Leave it empty for no TLS.
- `POSTGRES_SSL_CA_FILE` is the CA that signed the database certificate. `POSTGRES_SSL_CHECK_IDENTITY=false` accepts a certificate issued for another host name.
- `POSTGRES_SSL_VERIFY`: `auto` (default) checks the certificate and, if it is not trusted, connects anyway and logs a warning; `true` always checks; `false` never checks.

### Links in alert emails

`PULSE_PUBLIC_URL` is optional. When it is set, alert emails link to the incident in the dashboard. When it is not set, emails carry all the details but no link.

Point the public Service at the named http port and use HTTPS with redirect on the Route. Keep ops internal. The runtime supports an arbitrary non-root UID and read-only root filesystem.

### Directory access and roles

Directory settings use only `PULSE_` names: `PULSE_LDAP_URL`, `PULSE_LDAP_BASE_DN`, `PULSE_LDAP_DOMAIN_SUFFIX`, `PULSE_LDAP_SERVICE_DN`, `PULSE_LDAP_SERVICE_PASSWORD`, `PULSE_ADMINS` and the `PULSE_ROLE_*_GROUPS` settings. New LDAP users get Reader access by default. Set `PULSE_LDAP_DEFAULT_ROLE=none` to require a mapping. Editors manage monitors, checks and incidents. Administrators also manage users, credentials, policies and mail delivery. Use Settings to review access and verify the mail configuration. A mail test sends a real email with a live transport.

For optional file-based initialization, set `PULSE_CATALOG` to the path of your own catalog, optionally with `PULSE_CATALOG_OVERLAY`. See [the template](catalog.template.yaml). Without an environment label or explicit catalog, production looks for `/etc/orion-pulse/catalog.yaml`. The local sample under `backend/mock` is for testing only.

## Variable reference

| Variable | What to supply |
|---|---|
| `PULSE_DATABASE` | `on` or `off`. Copy data to the PostgreSQL server; see Where data is kept. Default: `on` when `POSTGRES_HOSTNAME` is set |
| `PULSE_DB_SYNC_SECONDS` | Seconds between copies to the database, 60 to 3600. Default 300 |
| `PULSE_DATA_DIR` | Folder of the local store. Default `data` on a laptop, `/var/lib/orion-pulse` in the container |
| `PULSE_DB_RESTORE_WAIT_SECONDS` | How long a new local store waits for the database before starting empty. Default 120, or 10 on a laptop |
| `PULSE_PUBLIC_URL` | Optional. Dashboard address used for links in alert emails |
| `POSTGRES_HOSTNAME`, `POSTGRES_PORT`, `POSTGRES_DATABASE`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_SCHEMA` | PostgreSQL server, see Database above. `PULSE_DB_URL` and `PULSE_DB_PASSWORD` can be used instead |
| `PULSE_AUTH_MODE` | Choose one mode below |
| `PULSE_ROLE_VIEWER_GROUPS`, `PULSE_ROLE_OPERATOR_GROUPS`, `PULSE_ROLE_ADMIN_GROUPS` | Comma-separated group names. Set at least one group mapping or supply LDAP admins |
| `PULSE_MAIL_FROM`, `PULSE_MAIL_TRANSPORTS` | Sender address and comma-separated transport order. Configure at least one usable transport below |
| `PULSE_METRICS_TOKEN` | Bearer token if scraping the operations listener. Without it that metrics endpoint returns 401 |
| `PULSE_CA_FILE` | Optional path to the trusted PEM bundle for private certificates |
| `PULSE_HOST_ALLOWLIST` | Optional comma-separated upper limit on permitted monitor hosts |

The image sets `NODE_ENV=production` and `PULSE_MODE=production`. The dashboard and REST API listen on `PULSE_HOST=0.0.0.0`, `PULSE_PORT=3626`. Keep `PULSE_OPS_PORT=9090` private. Use `/healthz` for process health, `/readyz` for database readiness and `/healthz/scheduler` to detect stalled monitoring.

## Authentication

- **proxy** requires `PULSE_PROXY_SECRET` or `PULSE_PROXY_SECRET_FILE`. Configure the trusted proxy to replace client-supplied identity headers. Defaults for `PULSE_PROXY_USER_HEADER`, `PULSE_PROXY_GROUPS_HEADER` and `PULSE_PROXY_SECRET_HEADER` are `x-forwarded-user`, `x-forwarded-groups` and `x-pulse-proxy-secret`.
- **oidc** requires `PULSE_OIDC_ISSUER`, `PULSE_OIDC_AUDIENCE` and `PULSE_OIDC_JWKS_URL`. `PULSE_OIDC_GROUPS_CLAIM` defaults to `groups`. The client or gateway must supply bearer tokens.
- **ldap** requires `PULSE_LDAP_URL`, `PULSE_LDAP_BASE_DN` and either `PULSE_LDAP_SERVICE_DN` with `PULSE_LDAP_SERVICE_PASSWORD`, or `PULSE_LDAP_DOMAIN_SUFFIX` or `PULSE_LDAP_BIND_TEMPLATE`. Optional settings include `PULSE_ADMINS`, `PULSE_LDAP_DEFAULT_ROLE`, `PULSE_LDAP_SEARCH_FILTER`, `PULSE_LDAP_CA_FILE`, `PULSE_LDAP_TIMEOUT_MS` (10000), `PULSE_SESSION_HOURS` (12) and `PULSE_IDLE_MINUTES` (120). Use a directory URL with TLS. Keep certificate verification enabled.

## Email delivery

| Transport | Variables |
|---|---|
| `smtp` (default) | `SMTP_HOST`, `SMTP_PORT` (587), `SMTP_SECURE` (false), `SMTP_REQUIRE_TLS` (true). Supply `SMTP_USER` and `SMTP_PASSWORD` for authenticated relays |
| `api` | `PULSE_MAIL_API_URL`, `PULSE_MAIL_API_PATH` (/send-mail/v3), `PULSE_MAIL_API_FORMAT` (notification or json), `PULSE_MAIL_API_AUTH_TYPE` (basic, bearer or none), `PULSE_MAIL_API_USERNAME`, `PULSE_MAIL_API_PASSWORD` |
| `dispatcher` | `PULSE_DISPATCHER_URL`, `PULSE_DISPATCHER_AUTH_PROFILE`, `PULSE_DISPATCHER_DEPENDS_ON` |

Optional settings include `PULSE_MAIL_FROM_NAME`, `PULSE_MAIL_GREETING` and `PULSE_MAIL_MAX_ATTEMPTS` (6). Verify delivery after startup. A healthy process can still have a blocked mail transport. Production refuses capture, dry-run mail and mock directory accounts.

## Secrets and optional telemetry

For secret values, Pulse checks `NAME`, then a file path in `NAME_FILE`, then `PULSE_SECRETS_DIR/NAME`. Use the explicit variable or file setting for the proxy secret and mail API credentials. Keep credentials out of build arguments, the image and source control. Restart after changing process environment variables.

For traffic data set `PULSE_USAGE_PROMETHEUS_URL` to an HTTPS base URL and optionally `PULSE_USAGE_TOKEN`, `PULSE_USAGE_REQUESTS_QUERY`, `PULSE_USAGE_ERRORS_QUERY`, `PULSE_USAGE_LABEL` and `PULSE_USAGE_SOURCE_NAME`. Scheduled checks measure synthetic probes. They do not measure user traffic.

| Optional setting | Default |
|---|---|
| `PULSE_RETENTION_RESULTS_DAYS` / `PULSE_RETENTION_HISTORY_DAYS` | 30 / 365 |
| `PULSE_GAP_FAULT_INTERVALS` / `PULSE_LEASE_TTL_SEC` | 5 / 30 |
| `PULSE_DIGEST_HOUR` / `PULSE_MANUAL_RUN_COOLDOWN_SEC` | 8 / 60 |

## Time zones

The dashboard always shows times in the time zone of the device it is viewed on. A browser in Irving, Texas shows Central Time (CST/CDT) and one in London shows UK time, from the same server. Every chart axis, tooltip, table and report day uses that zone, and the top bar shows it. Hover the clock to see both the viewer zone and the server zone.

The server zone applies to alert emails, the daily digest and the email test. OpenShift containers run in UTC unless told otherwise. Set `PULSE_TIMEZONE` to an IANA name such as `America/Chicago`. If it is unset, Pulse uses the container's `TZ` variable, then the system setting. Pulse refuses to start with an unknown name. Emails show the local time followed by UTC, for example `Dec 20, 2026, 08:30:00 CST (2026-12-20T14:30:00.000Z)`. Readers in other zones can therefore compare times.

`PULSE_DIGEST_HOUR` (0-23, default 8) is the hour in the server zone from which the daily low-importance digest is sent. The older `PULSE_DIGEST_HOUR_UTC` is still honoured when `PULSE_DIGEST_HOUR` is not set. The API and logs always use UTC (ISO 8601).

## Logs

Set `PULSE_LOG_FORMAT=pretty` for colored output or `json` for collectors. The default is pretty in interactive terminals and JSON in redirected output. Set `NO_COLOR=1` for plain text. `PULSE_LOG_LEVEL` accepts debug, info (default), warn or error. Success events use the info threshold.

White indicates information, green success, orange warnings and red errors. Each line includes UTC time, level, file, line and function. Production paths refer to compiled JavaScript in `dist/server`. Match the same module and function under `backend`. Use `correlationId`, `checkId`, `incidentId` and `jobId` when present to follow related events.
