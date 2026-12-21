# Review developer responses before onboarding

Send [the email](API-OWNER-EMAIL.txt) with [the blank intake sheet](API-INTAKE.csv). Replace the deadline and signature. Use a separate row for each operation, environment and cluster. Keep payloads in a restricted approved repository if they are long. Never collect live credentials in the sheet.

## Suggested starting points for owners to review

These are the built-in policy defaults for a fresh inventory. Existing policies and monitor overrides can differ. Obtain provider approval before enabling probes.

| Impact | Check interval | Calls/day per monitor | Failures to open | Reminder | Escalation |
|---|---:|---:|---:|---|---|
| Critical, core workflow blocked | 30 seconds | 2,880 | 2 | 15 minutes | 15 minutes |
| High, significant disruption | 1 minute | 1,440 | 3 | 30 minutes | 30 minutes |
| Medium, workaround available | 5 minutes | 288 | 3 | 2 hours | 4 hours |
| Low, limited user impact | 15 minutes | 96 | 3 | Daily digest | Never |

The interval controls **how often the API is called**. A retry is another attempt within one check. The failure threshold counts scheduled checks, not retries. Reminder and escalation delays start at confirmation. An acknowledgement stops reminders and escalation. Default degradation requires three slow responses. Recovery requires two consecutive valid, within-budget checks.

For a 30-second interval with two failures required, detection usually takes about 30–60 seconds after an outage begins, plus request and processing time. Email delivery adds its own delay. Shortening reminders alone will not speed up detection.

At 30 seconds, one retry per check means up to 5,760 probe requests per day per monitor, before manual tests or token requests. Multiply by every environment, cluster and operation sharing the provider quota. Ask for a quota allocation and reserve headroom for application traffic. If there is no safe synthetic operation, use a provider status feed, passive telemetry or a dedicated test endpoint.

## Approval checklist

- Confirm the call is permitted, read-only or a verified dry run, and free of real personal data. A successful health endpoint only confirms what that endpoint exercises.
- Check DNS, egress, TLS trust, service identity, quotas, test fixture lifecycle and credential rotation. Flag custom request signing, mutual TLS, interactive login, multi-step calls or unsupported methods for engineering review.
- Validate both a passing and a deliberately incorrect assertion against a test endpoint. Review how timeouts, rate limits and authentication failures are classified. Avoid inducing production failures.
- Review recipients, maintenance coverage, support hours and escalation rules with the on-call team. Confirm the dashboard link and runbook are accessible to recipients. Verify mail delivery through an approved test mailbox.
- Record approval and any exceptions. Configure the monitor using [the onboarding guide](API-MONITORS.md). Use Alerting to inspect effective policies and Settings → Mail settings to preview alert wording.

