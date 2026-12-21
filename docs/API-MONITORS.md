# Connect and maintain API monitors

A monitor is one scheduled request and the rules that decide whether it passed. Create separate monitors for different operations, environments or clusters. Pulse sends the request from its backend. The browser does not need network access to the target.

| Who | What they can do |
|---|---|
| Reader | Inspect service health, charts, incidents and check history |
| Editor | Create, edit, test, duplicate, pause, resume and delete monitors. Run checks and handle incidents |
| Administrator | All Editor actions plus teams, credentials, allowed hosts, policies, users and mail delivery |
| Runtime operator | Supply real secrets to the backend and arrange network access and trusted certificates |

**Most changes happen in the UI.** Once a host, team and any required authentication profile are available, an Editor can add a monitor without changing files, rebuilding the image or restarting the service. The backend stores monitor definitions in PostgreSQL. Supply secret values separately. The profile stores their names.

## 1. Try it on this computer

Run `npm ci` once and `npm start` from the project root. Open [Monitors](http://127.0.0.1:3626/#/monitors). The local session defaults to Administrator and captures email. For the separate preview running on port 14626, use [this form](http://127.0.0.1:14626/#/monitors/new) and substitute **14627** for **3627** below. The form shows the current mock address.

1. Choose **Monitors → New monitor**. Enter service `Practice`, operation `Read health`, cluster `local`, scope Internal, importance Medium and an existing owner team. Keep the generated monitor ID. Use a unique combination of service, operation and cluster.
2. In **Request**, choose **Base URL**. Paste `http://127.0.0.1:3627/openservice/healthz?region=west` into **Paste full URL without credentials**. Select **Use URL**. Verify the base URL, path and region parameter. This action replaces all three fields.
3. Choose REST, GET and Authentication **None**. Leave the headers empty.
4. In **Expected response**, accept 200 and enable valid JSON. Open **Build checks from a sample JSON response**. Paste `{"status":"UP"}` and select **Add field checks**. Change the generated `/status` condition from **exists** to **equals** and enter `UP`.
5. Select **Test now**. Expect HTTP 200 and a passing result. Change the expected value to `DOWN` and test again to see an assertion failure even with HTTP 200. Restore `UP`. Testing makes a real request and audits the action. It sends no alert email and saves no scheduled result.
6. Choose **Create monitor**. Wait one interval. Open **Operations** or the monitor detail page to inspect the first scheduled result. **Run check now** is a separate manual check. Scheduled charts only include scheduled runs.

### Practice a POST request

Create another monitor with a distinct operation such as `Preview`. Use `http://127.0.0.1:3627/openservice/preview`, REST, POST, Authentication None and the same expected response. Select dry-run under **What a pass proves**. Paste the following into **Request body (JSON)**.

```json
{"dryRun":true}
```

Enter your name in **Reviewed by**, today’s **Review date**, and a **Review note** explaining that the local preview returns a simulated status and changes no records. Test now. The local endpoint returns 400 if dryRun is missing or false. Both practice endpoints follow the OpenShift services health simulation in Demo controls.

**Local mode contacts loopback addresses only.** Adding a remote host to the local list will not enable it. Use a configured UAT or production instance for real network calls. The local sign-in bypass cannot be enabled in production. See [runtime setup](ENVIRONMENT.md).

## 2. Prepare a real service

Before scheduling anything, confirm the endpoint, method, synthetic input, success response, expected latency, frequency and rate limit with the service owner. Choose a read-only operation. A scheduled call can run thousands of times. Avoid purchases, messages, writes or real customer identifiers.

1. An Administrator opens **Settings → Owner teams → New team**, adds the team and its notification address, and selects **Save team**.
2. Open **Settings → Allowed hosts**. Enter a hostname such as `inventory.example.internal` without scheme, path or port, press Enter and choose **Save hosts**. Include a separate OAuth token host if required. A configured `PULSE_HOST_ALLOWLIST` limits this list. Ask the runtime operator to extend it if necessary.
3. Verify that the backend can resolve and reach the host over HTTPS. Use the final endpoint because redirects are not followed. Supply any required private CA bundle using `PULSE_CA_FILE`.
4. Create an authentication profile if needed. Configure the owner, contact points and routing rules before relying on alerts. Confirm **Would email** during the test. A passing test alone does not verify delivery.

## 3. Supply credentials once and select them in the UI

Pulse login and outbound API authentication are independent. LDAP identifies the person using the dashboard. A monitor uses a separate service credential.

In your existing runtime secret manager, create only the variables you need. Expose them to the backend through the Secret already referenced by your workload or as mounted files. Use a separate, least-privilege credential for each service. Keep production credentials out of local demos.

Open **Settings → Authentication → New profile**, choose a profile ID and type, enter the fields below and click **Save profile**. In the monitor’s **Request → Authentication** list, select that profile. Choose **None** for an anonymous endpoint.

| Type | Example profile | Fields entered in the UI | Runtime values |
|---|---|---|---|
| bearer | inventory-reader | Token variable `INVENTORY_TOKEN` | Raw token without the Bearer prefix |
| basic | legacy-reader | Username variable `LEGACY_USER`, password variable `LEGACY_PASSWORD` | The two separate service credentials |
| apiKey | gateway-reader | Header name `X-API-Key`, secret variable `GATEWAY_KEY` | Raw key |
| oauth2 | lookup-reader | Token URL `https://identity.example.internal/oauth/token`, client ID variable `LOOKUP_CLIENT_ID`, client secret variable `LOOKUP_CLIENT_SECRET`, optional scope `lookup.read` | OAuth client credentials. A token URL variable can replace the literal URL |

For example, enter **INVENTORY_TOKEN** in Token variable, without a dollar sign or braces. The backend adds the Authorization header. Keep credentials out of URLs, parameters, headers, payloads, assertions, descriptions, notes and example responses. Monitor definitions can be viewed, exported and retained in history.

For a secret named `INVENTORY_TOKEN`, Pulse first reads that environment variable, then a file named by `INVENTORY_TOKEN_FILE`, then the file `INVENTORY_TOKEN` inside `PULSE_SECRETS_DIR`. Restart the workload after changing environment variables. Mounted files are reread on use. After rotating a credential, test the profile on its monitor. Updating a shared profile affects every monitor that uses it.

## 4. Configure the request and success criteria

### GET with parameters

For `https://inventory.example.internal/v1/items?region=west&limit=1`, use **Use URL** or enter the following manually.

| Field | Value |
|---|---|
| Base URL | `https://inventory.example.internal` |
| Path | `/v1/items` |
| Method | GET |
| Parameters | Two rows, `region` = `west` and `limit` = `1` |
| Headers | Optional non-secret headers such as `Accept` = `application/json` |
| Authentication | inventory-reader |

Use each parameter name once. The path is appended to the base URL. Avoid repeating a path already included in the base. **From environment variable** is useful for a base URL that changes by environment. Enter the variable name and supply the value in runtime configuration.

### POST with JSON

Use a provider-approved read-only search or documented dry-run endpoint. Select REST and POST, enter the reviewer, date and note, then paste the request JSON. Pulse sets JSON content type when it sends a JSON body. The example below assumes the provider supports this exact search operation.

```json
{"filter":{"region":"west","state":"active"},"limit":1}
```

The review records a human decision. Adding a dryRun field to an arbitrary API does not make the operation safe. **Test now** also sends the actual request. REST supports GET, HEAD and POST. HEAD checks headers and status without a response body. GraphQL uses POST with a query, optional operation name and JSON variables. Mutations and subscriptions are refused.

### Expected response

The request body is what Pulse sends. The sample response is an example of what the provider returns. For example, a successful search might return the following JSON.

```json
{"status":"UP","items":[{"id":"fixture-1","available":true}]}
```

Paste a sanitized sample into **Build checks from a sample JSON response** and select **Add field checks**. The browser derives up to 50 field paths from the sample and the first array item. Only the resulting assertions are saved. Review them before creating the monitor. An existence check passes even if a value changes.

| JSON Pointer | Condition | Expected value |
|---|---|---|
| `/status` | equals | `UP` |
| `/items/0/id` | is not empty | Leave blank |
| `/items/0/available` | equals | `true` |

Use **has type** for changing values. Use **is one of** for accepted alternatives. Remove optional fields. Every condition must pass. Only require the first item when an empty result really signals a problem. For GraphQL enable the error check if an HTTP 200 containing GraphQL errors should fail.

### Timing and alert delivery

Choose Critical, High, Medium or Low. The importance policy supplies defaults. Set **Check every** to a duration such as `1m`, timeout to `5000` ms and latency budget to `1500` ms if those limits fit the service. Timeout must be shorter than the interval and the latency budget must fit inside the timeout. Check recipients, repeat and escalation settings. Test before saving. Inspect the monitor after at least one scheduled run.

## 5. Change or retire an API

| Task | Dashboard action |
|---|---|
| Edit endpoint, method, payload, profile, schedule or assertions | **Monitors → select monitor → Edit → Test now → Save changes**. Add a change note. The ID stays fixed. Refresh if another user saved a newer version |
| Create a similar monitor | **More actions → Duplicate**. Change the ID, service or operation and cluster as appropriate. Review inherited profiles and recipients. Complete a fresh POST review |
| Pause | Use the list switch or **Pause** on the detail page. Enter a reason and confirm. An open incident is closed and previous recipients may receive a notification |
| Resume | Use the same switch or **Resume**. Verify the next scheduled result |
| Delete | Open the monitor and choose **More actions → Delete monitor**. Review the confirmation and supply a reason. History is retained and the ID cannot be reused. Remove blocking references first |
| Audit | Use **Settings → Change history**. Administrators also have the audit log |

## 6. Investigate from the charts

- **Operations → API map** uses red for Critical importance, orange for High, yellow for Medium, purple for Low and gray for Unassigned. Height follows the selected metric. A flashing top indicates a current failure. Select a tower or hexagon for details. Select a legend entry for matching services.
- **Check results** opens matching scheduled checks for the selected time and color. Failed includes failed probes and monitoring errors. **Response time** shows successful and slow checks. Availability excludes maintenance and probe errors. Intervals with failures open those failures first.
- **Overview → Scheduled checks** separates passed internal and external checks. Select the failed segment for failed checks. Select a service in the detail table to inspect its monitor. Times are UTC.
- **Requests** and **Error rate** open the service table ranked by the corresponding metric. Traffic counters can come from Prometheus and do not provide individual request logs.

| Symptom | Check first |
|---|---|
| No New monitor or Edit | Confirm Editor or Administrator access |
| Cannot run or host refused | Local loopback restriction, hostname, platform allowlist, HTTPS and CA trust |
| MISSING_SECRET, 401 or 403 | Variable names, mounted file permissions, rotation, token expiry, service account scope and profile type |
| HTTP 200 but failed | Response content type, JSON Pointer, expected value type and GraphQL errors |
| No notification | Enabled state, incident threshold, owner, routing rules, maintenance, silences and delivery history |
| Empty chart | Wait for a scheduled check, verify the selected time and scope, and check the scheduler heartbeat |

