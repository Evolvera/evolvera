# Gateway Connector

The Gateway connector is a PI extension installed by this harness. It connects PI to an operator-configured Gateway over HTTPS: the Gateway holds provider credentials, quotas, pricing, access policy, and retry orchestration. The connector does not create shared accounts and does not install the Gateway server. It is not a barrier against a modified client; server-side policy remains mandatory.

The connector installs as `extensions/gateway/` and is discovered once by PI as the `gateway` provider and the `/gateway` command.

## Installation Profiles

### Default installation

`./install.sh` (Linux/macOS) and `./install.ps1` (Windows) install the connector without configuring a corporate destination:

- existing personal providers, `auth.json`, `models.json`, `settings.json`, and unrelated extensions keep their configuration;
- no corporate profile is created;
- direct providers continue to work as before;
- rerunning the installer or updating the checkout synchronizes `extensions/gateway/` in place (stale connector modules are removed, unrelated files are preserved) and never duplicates providers, commands, or listeners;
- rerunning the installer does not invalidate the stored Gateway account.

### Corporate profile

An operator enables corporate mode explicitly with a trusted HTTPS destination:

```bash
./install.sh --gateway-profile https://gateway.example.invalid
```

```powershell
.\install.ps1 -GatewayProfile https://gateway.example.invalid
```

To return to the default installation:

```bash
./install.sh --clear-gateway-profile
```

```powershell
.\install.ps1 -ClearGatewayProfile
```

The destination must be an HTTPS origin with a hostname: no path, query, fragment, or embedded credentials, and no IP literal or `localhost`. When `PI_GATEWAY_ALLOWED_ORIGINS` lists origins, the destination must be one of them. The destination is validated before anything is written; an invalid destination leaves the installation unchanged. The profile is stored at `<agent dir>/gateway/corporate-profile.json` with mode `0600` (directory `0700`). Reinstalling without profile flags preserves an existing corporate profile.

`PI_GATEWAY_URL` remains a runtime HTTPS origin override for `/gateway` commands and is not a corporate profile by itself; only the persisted operator profile enables the corporate restrictions below.

In corporate mode:

- model choice is restricted to authorized Gateway routes (and the harness fallback chains, which resolve only to authorized Gateway routes); direct providers are hidden from the selector for the session without deleting personal credentials;
- fallback, delegated sub-sessions, and request resumption use only authorized Gateway routes;
- when the Gateway is offline or the device credential is revoked, PI does not silently use a direct provider, including from a PI subprocess started in the same agent directory; prompts fail closed with guidance to run `/gateway login` or `/gateway refresh`;
- the operator profile is preserved by `/gateway logout` and by credential revocation; only `--clear-gateway-profile` / `-ClearGatewayProfile` removes it;
- personal provider credentials in `auth.json` and models in `models.json` stay untouched so the default profile works again after clearing the corporate profile.

The connector restores the direct provider model lists when the PI session shuts down or reloads without a corporate profile. A running PI session picks up profile changes on `/reload` or restart.

The PowerShell installer accepts the same options as `install.sh`. Automated rehearsals in this repository exercise the Unix installer and a fresh-directory install/return; treat Windows execution as unverified until the equivalent rehearsal is run on Windows.

## Onboarding

1. Install the harness with your platform installer (default or corporate profile).
2. Start PI with `pi`.
3. In the interactive TUI, run `/gateway login`.
4. Confirm the destination displayed by the prompt and enter the personal device credential in the protected prompt. The credential is never accepted as a command argument, is not echoed, and is not written to logs, sessions, or diagnostics.
5. PI reads `GET /v1/me`, confirms the identity, stores the credential in the native vault, and refreshes the authorized catalog from `/v1/providers` and `/v1/models`.
6. Run `/gateway status` to confirm identity, organization, provider health, catalog revision, and model count; `/gateway usage` to read effective balance and official quota for the selected route.
7. Select an authorized Gateway model (for example `openai/responses/<route_id>`) and start the conversation.

Without a corporate profile, `/gateway login` asks for the origin (or uses `PI_GATEWAY_URL`). With a corporate profile, the configured destination is used and no origin is requested; a conflicting `PI_GATEWAY_URL` fails closed with guidance.

Native credential storage is available on macOS. Where native storage is unavailable, `/gateway login --ephemeral` is an explicit opt-in to a session-only credential that does not survive a PI restart. Without a credential, PI shows the protected instruction to run `/gateway login` and never accepts the secret inline.

## Commands

| Command | Behavior |
|---|---|
| `/gateway login` | Authenticates the device against the trusted HTTPS destination, confirms identity, stores the credential in the native vault (or session-only with `--ephemeral`), and refreshes the authorized catalog. Asks for confirmation before switching to another identity. |
| `/gateway status` | Reads `GET /v1/me` and `GET /v1/providers`: masked identity, organization, device, provider health, catalog revision, model count, catalog age, and connection state (`connected`, `stale`, `degraded`). Reports offline and revoked states explicitly. |
| `/gateway refresh` | Revalidates the catalog with private conditional requests (`If-None-Match`) and publishes an integral snapshot; reports `unchanged` on `304` or the new revision and model count. |
| `/gateway usage [route_id]` | Reads `GET /v1/me/usage` for the selected (or requested) authorized route and shows effective balance with its measurement quality, binding rule, pending/used/reserved amounts, official quota status, limits, and reset time. Unknown or unmeasured fields are shown as unavailable, never as zero. |
| `/gateway logout` | Local only: removes the stored credential and catalog for this PI session and clears the session policy. It does not revoke the device credential on the Gateway and does not affect other devices or identities. |
| `/gateway profile` | Reads the authenticated device profile. |
| `/gateway help` | Lists every connector command. |
| `/gateway fast on\|off\|status` | Requests the route's priority tier only when the selected authorized route confirms Fast. |
| `/gateway persist on\|off\|status` | Opts in to persistent reasoning only when the selected authorized route confirms it. |
| `/gateway controls` | Shows the session's Fast and Persistent state against the selected route capabilities. |
| `/gateway test` | Reads the bundled synthetic profile fixture without network access. |

## Logout versus Revocation

- **Logout (`/gateway logout`)** is a local operation. It removes this session's local credential reference and the catalog for that identity, clears the session policy, and leaves the device credential valid on the Gateway. No network request is sent. Other sessions and identities keep working.
- **Revocation** happens on the Gateway (for example an administrator revokes the device key). The next authorized request receives `401`; the connector removes the local credential and catalog, stops using the identity, and reports that access is revoked. In corporate mode the operator profile stays and direct providers stay unused; run `/gateway login` with a valid credential to reconnect.
- **Identity switching**: `/gateway login` with another credential asks for confirmation, stores the new identity's credential, removes the previous local credential for this session, and publishes only the new identity's catalog. Provider lists, status, and usage from the previous identity are discarded, including late responses to in-flight requests.

## Contract Errors

The connector validates HTTP responses strictly; malformed or incomplete responses are reported locally without publishing a partial catalog.

| Status | Meaning | What to do |
|---|---|---|
| `401` | Credential rejected or revoked | `/gateway login` with a valid device credential. |
| `403` | Authenticated but not allowed | Review Gateway access with the administrator; `/gateway refresh` after the change. |
| `404` | Resource missing or outside the identity scope | Verify the route or request ID; do not retry with another identity's data. |
| `409` | Idempotency conflict | Keep the original request and inspect it by `Idempotency-Key` before retrying. |
| `412` | Stale revision | Refresh and reapply the change. |
| `422` | Invalid field or unsupported operation | Correct the operation or field; unsupported operations are rejected before upstream contact. |
| `429` | Budget exhausted or transient rate limit | Check `/gateway usage` and the binding rule; honor `Retry-After` when present. |
| `503` | Upstream dependency unavailable | Retry later; the connector does not fall back to a direct provider. |
| Redirects | Not followed | Verify the configured HTTPS origin. |

Gateway failures are surfaced as non-retryable PI errors: the connector does not multiply attempts or trigger PI automatic retries. Recovery uses the published request ID and `Idempotency-Key` according to the Gateway recovery contract; an uncertain outcome is reported with its correlation IDs instead of being resent.

Error messages and diagnostics include the Gateway error code and request ID but never the device credential, tokens, personal credentials, or conversation content.

## Version Compatibility

The connector targets the Gateway HTTP contract `v1` (`/v1`) and checks the PI host version when it loads. Verified host versions are `@earendil-works/pi-coding-agent` 1.3.0, 1.4.0, 1.5.0, and 1.7.0; versions `>=1.3.0 <2.0.0` are accepted.

An unsupported or unreadable host version deactivates the connector with repair guidance instead of breaking PI: the `gateway` command and provider are not registered, a session notification names the host version and the verified versions, and direct providers keep working. Repair by running `install.sh` (or `install.ps1`) to restore the compatible PI version, then `/reload`.

## Privacy and Support

- The device credential lives only in the native vault; `/gateway` never prints it, session files do not store it, and diagnostics include only masked identity, origin, revision, status, and request ID.
- For support, collect the sanitized output of `/gateway status`, the error notification with its `[code]` and request ID, the timestamp, and the PI version (`pi --version`) plus the connector contract version (`v1`). Never send the device credential, `auth.json`, session files, or message content.
- An organization's administrator manages device keys, permissions, and routes on the Gateway; the connector cannot grant access the Gateway does not authorize.

## Validation

Isolated suites (Linux network namespace, disposable HOME/agent directories, synthetic HTTPS origin, no paid inference, no real credential):

```bash
node extensions/test/gateway.install.smoke.mjs
node extensions/test/gateway.profile.tui.smoke.mjs
```

`gateway.install.smoke.mjs` installs the connector into fresh directories, verifies reproducible reinstall/update and conflict rejection, validates corporate profile destinations, proves discovery in real PI, and runs a reversible install/return rehearsal recording the PI checkout SHA, PI version, and contract version. `gateway.profile.tui.smoke.mjs` exercises real PI TUI/RPC login, catalog, tool conversation, reconnect, reload, usage, logout, revocation, offline behavior, subprocess restriction, default profile, and incompatible host guidance.
