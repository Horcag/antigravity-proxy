# antigravity-proxy

Headless local proxy with account import, encrypted token storage, admin API, and account rotation
when an upstream account hits `429`, `RESOURCE_EXHAUSTED`, or quota-exhausted responses.

This repo is intentionally independent of Antigravity, Electron, OpenClaw, WSL session state, and
the original application database. Existing account exports are imported through stdin.

> [!WARNING]
> **Do not use this proxy as an API.** Using the HTTP compatibility API endpoints
> (`/v1/*`, `/v1beta/*`, OpenAI/Anthropic/Gemini-compatible routes) from external tools, scripts, or
> third-party clients can trigger **Google account bans / ToS suspensions**.
>
> Use `antigravity-proxy` strictly in **native Antigravity IDE / Language Server CONNECT-relay mode**.
> For this reason, the HTTP compatibility API is **disabled by default** (`http_api_enabled: false`,
> `AG_PROXY_HTTP_API_ENABLED=false`). Do not re-enable it unless you fully understand and accept the
> ban risk.

## Status

Current surface:

- `GET /health`
- `GET /admin/status`
- `GET /admin/accounts`
- `GET /admin/accounts/preferred`
- `PUT /admin/accounts/preferred` with `{ "account_id": "..." }`
- `DELETE /admin/accounts/preferred`
- `POST /admin/accounts/import`
- `GET /admin/accounts/export`
- `DELETE /admin/accounts/:accountId`
- `POST /admin/accounts/reload`
- `GET /admin/accounts/quota-diagnostics`
- `GET /v1/models`
- `POST /v1/chat/completions`
- OpenAI Responses, Anthropic-compatible, Gemini, streaming, image/audio routes copied from the
  extracted proxy core
- `POST /v1beta/models/:model:generateContent`
- Separate proxy/admin bearer keys
- Default bind: `127.0.0.1:8045`
- Encrypted SQLite state: `accounts.db` with AES-GCM encrypted token/quota fields
- Master key from `AG_PROXY_MASTER_KEY` or a strict-permission `.master-key` file
- Graceful `SIGINT`/`SIGTERM`
- Rotation tests for `429`, `RESOURCE_EXHAUSTED`, quota exhaustion, and retry exclusions

## Native AGY CONNECT requests

The CONNECT gateway relays Antigravity's native CloudCode protocol. It substitutes
OAuth credentials in headers; it does not translate native requests through the
API-compatible HTTP handlers. TLS is terminated and re-established by the gateway.

Native request bodies retain their original bytes, including compression, model,
project, session metadata, signatures and unknown fields. Origin paths and queries
are preserved. End-to-end header values, including `x-goog-session-id` and
`x-goog-user-project`, survive retries. Local routing headers, console credentials and
configured proxy keys are filtered before upstream transmission. Other changes are limited to credentials and the
HTTP transport fields needed for forwarding, including authority/Host representation,
Content-Length and hop-by-hop header removal.

Account rotation does not change the requested model or repair the project context.
If another credential is not entitled to that original context, the gateway returns
the upstream failure instead of silently rewriting the request.

For private IDE or CLI conversations, set `proxy.native_session_pinning` to `true`
in the server configuration, or send `{"native_session_pinning":true}` to the
authenticated `PATCH /admin/console/settings` endpoint. The default is `false`.
This service-wide setting affects native pool-routed requests. Native login and
other control-plane calls keep their original credentials. HTTP compatibility API
routes have their own selection policy.

With pinning enabled, a stable, explicit session ID is required. Before the
first upstream send, the proxy records the account for that ID in its local
accounts database. Later calls with the same ID must use that account and
identity, including after a service restart. Missing IDs, unavailable accounts
and conflicting concurrent selections fail locally. A failed upstream attempt
ends the request and retains the pin. Use a new conversation ID to start a new
binding. The guarantee starts when pinning is enabled and depends on retaining
the account database and the same session ID.

## Antigravity IDE / Language Server (WSL mode)

When Antigravity runs in WSL mode, the desktop app launches `language_server` directly
under `~/.antigravity-server/bin/<version>/language_server`.

To route IDE traffic through the proxy and enable transparent account rotation:

```bash
# Check status of installed server versions
antigravity-proxy ide status
# Or use the helper script:
./scripts/patch-antigravity-server.sh status

# Patch all installed language_server binaries with managed transparent wrappers
antigravity-proxy ide patch
# Or:
./scripts/patch-antigravity-server.sh patch

# Revert wrappers back to native binaries
antigravity-proxy ide unpatch
```

The wrapper routes CloudCode calls to `http://127.0.0.1:8045` and trusts the managed
local CA (`agy-trust.pem`) while keeping Windows `host_bridge_url` on `127.0.0.1` direct
via `NO_PROXY`. Native OAuth token exchange and Google sign-in also bypass the
rotation proxy, and existing caller bypasses are preserved. The system service
restarts after unexpected clean exits as well as failures; `systemctl stop` still
stops it explicitly.

For native clients connected through the proxy, model and usage responses use the
same managed account pool as generation. The Gemini five-hour and weekly windows
contribute together only when a routable account has remaining quota in both.
Sign-in and credit settings remain scoped to the account selected in Antigravity.

## Build

```bash
npm install
npm run build
npm run type-check
npm run lint
npm test
```

## Ubuntu 24.04 / WSL2 systemd releases

The system service runs as the unprivileged `antigravity-proxy` user. Each deployment creates an
immutable release in `/opt/antigravity-proxy/releases/<release-id>` and atomically selects it via
`/opt/antigravity-proxy/current`. Persistent state stays in `/var/lib/antigravity-proxy`; the
restricted environment file stays in `/etc/antigravity-proxy/antigravity-proxy.env` and is never
rewritten during an update.

The installer keeps `/etc/antigravity-proxy` owned by `root:antigravity-proxy` with mode `0750`,
and its environment file owned by the same pair with mode `0640`. The service account can read the
file through its group, but cannot replace the directory or file. Set `SERVICE_GROUP` if the
dedicated service account uses a different group.

Build before installing. The default installer copies the Node executable used for the build into
each release, so it does not depend on `/usr/bin/node`. To use a managed system Node instead, set
`BUNDLE_NODE=0 NODE_BINARY=/absolute/path/to/node`; the installer validates that path first.

```bash
cd /home/nikit/projects/antigravity-proxy
npm ci
npm run build
RELEASE_OPERATOR="$(id -un)" sudo -E ./scripts/install-systemd.sh install
```

The installer stages release dependencies with lifecycle scripts enabled under `RELEASE_OPERATOR`
(normally the invoking non-root user), then makes the immutable release root-owned. It never runs
package lifecycle scripts as root. Before moving `current`, it uses that release's selected Node
runtime and `node_modules` as the service user to instantiate an in-memory `better-sqlite3`
database and exercise the built CLI. `RELEASE_OPERATOR` is required for a live install; it is
intentionally unnecessary for `ROOT_PREFIX` test mode.

The first install creates separate proxy and admin keys without printing them. Use `sudoedit
/etc/antigravity-proxy/antigravity-proxy.env` to add the authorized OAuth client ID and secret;
never paste or print that file in a terminal transcript. Existing keys, OAuth settings,
`accounts.db`, `accounts.db-wal`, `accounts.db-shm`, and `.master-key` are preserved.

### Update, rollback, and migration

`./apply-fix.sh` delegates to the configured system updater, which builds the committed
HEAD in isolated staging and publishes an immutable release with smoke checks and rollback.
Commit intended changes before running it. Do not copy `dist` into `current` or an
existing rollback release: that destroys the correspondence between source and running code.

Choose a release ID that identifies the source revision and update atomically. `current` and
`previous` are sibling links under `/opt/antigravity-proxy`, both resolving into `releases/`.
A failed post-start smoke check restores both links and the system unit to their exact pre-update
targets, then restarts the prior release and runs the same smoke check against it. Unit generation
selects the executable layout in the release being activated, so legacy immutable releases with
`runtime/node` remain rollback-compatible with newer `bin/node` releases. Release
transactions (install, update, migration, recovery, and rollback) use one non-blocking,
root-owned lock; a concurrent transaction fails without changing topology.

```bash
RELEASE_OPERATOR="$(id -un)" RELEASE_ID=20260904-eb39352 sudo -E ./scripts/install-systemd.sh update
sudo ./scripts/rollback-systemd.sh                 # recorded previous release
sudo ./scripts/rollback-systemd.sh 20260904-eb39352 # explicit release
```

To migrate a legacy user unit, the installer first validates and stages the complete immutable
release. Only then does it stop the exact configured legacy unit for the state-copy/cutover window,
copy the environment, SQLite database (including WAL/SHM), key material, and `config.json` as one
migration set, then start and smoke-check the system unit. A migration target whose state directory
contains any member of that set fails closed before copying; use the separately validated `update`
path for an already-migrated target.
If the cutover or legacy-unit disable fails, the script restores the prior service topology or
leaves a precise failure; it never reports success after a failed cutover. Run it only while the
legacy user's systemd runtime is available:

```bash
LEGACY_SERVICE_USER=nikit \
LEGACY_DATA_DIR=/home/nikit/.local/share/antigravity-proxy \
LEGACY_ENV_FILE=/home/nikit/.config/antigravity-proxy/antigravity-proxy.env \
LEGACY_USER_UNIT=antigravity-proxy.service \
RELEASE_ID=20260904-eb39352 \
RELEASE_OPERATOR="$(id -un)" \
sudo -E ./scripts/install-systemd.sh migrate
```

`LEGACY_ENV_FILE` is required only when the restricted system environment file does not already
exist; it is copied as a file and never echoed.

For deterministic, non-live inspection or tests, use `DRY_RUN=1` (no files or secrets are
created) or set `ROOT_PREFIX=/tmp/antigravity-proxy-root RELEASE_TEST_MODE=1`.
`RELEASE_TEST_MODE=1` rejects a missing, relative, root, or root-resolving `ROOT_PREFIX`
before it writes anything. Never point `ROOT_PREFIX` at a live filesystem root.

### Post-cutover verification

The installer checks that the exact systemd `MainPID` owns the configured listener, `/health`,
unauthenticated admin rejection, and enabled/active state under the dedicated service user. Re-run
the same checks after a manual rollback:

```bash
systemctl is-enabled --quiet antigravity-proxy.service
systemctl is-active --quiet antigravity-proxy.service
ss -ltn '( sport = :8045 )'                         # expect 127.0.0.1:8045 by default
curl --fail --silent --show-error http://127.0.0.1:8045/health
curl --silent --output /dev/null --write-out '%{http_code}\n' http://127.0.0.1:8045/admin/status
# expect 401 or 403 without an admin credential
journalctl -u antigravity-proxy.service -n 100 --no-pager
```

The unit enables filesystem, device, privilege, namespace, process, and kernel hardening while
leaving outbound IPv4/IPv6 HTTPS available for OAuth and upstream requests. It deliberately omits
`MemoryDenyWriteExecute`, restrictive syscall filters, and network-deny settings because they can
break Node JIT/native addons or required outbound HTTPS.

Uninstall only the system unit and helper (not releases, state, or environment):

```bash
sudo ./scripts/uninstall-systemd.sh
```

## Secure Migration

Export accounts from Antigravity Manager with tokens, then import without committing the export.
The service must be running because import goes through the admin API. The installed helper reads
the export from stdin and runs under the restricted service account:

```bash
sudo /usr/local/sbin/antigravity-proxy-import < ./cloud-accounts-export.json
shred -u ./cloud-accounts-export.json 2>/dev/null || rm -f ./cloud-accounts-export.json
```

For a zero-file cutover, run these commands from the old AntigravityManager checkout and pipe the
exporter directly over SSH:

```powershell
npm run package
npm run --silent export:cloud-accounts:tokens:stdout |
  ssh your-wsl-host 'sudo -n /usr/local/sbin/antigravity-proxy-import'
```

The exporter launches its packaged Electron main process without a window so the original
safeStorage/DPAPI key remains available. Do not insert `tee` or another file-writing command into
the pipeline.

The import command validates the export schema and stores tokens encrypted. It does not keep the
plaintext JSON.

## API

> [!WARNING]
> **HTTP compatibility API routes (`/v1/*`, `/v1beta/*`) are disabled by default** (`http_api_enabled: false`)
> and **must not be used as a general API** — routing non-native API traffic through Antigravity OAuth
> accounts can result in **account bans / ToS suspensions**. Only admin endpoints (`/admin/*`) and
> native Antigravity CONNECT traffic are intended for normal operation.

Proxy requests use `AG_PROXY_API_KEY` (only when `http_api_enabled` / `AG_PROXY_HTTP_API_ENABLED=true` is explicitly enabled at your own risk):

```bash
curl http://127.0.0.1:8045/v1/models \
  -H "Authorization: Bearer $AG_PROXY_API_KEY"
```

Native speech transcription supports batch uploads and live PCM streaming. See the
[native speech API guide](docs/native-speech-api.md) for usage and current limitations.

Admin requests use `AG_PROXY_ADMIN_API_KEY`:

```bash
curl http://127.0.0.1:8045/admin/status \
  -H "Authorization: Bearer $AG_PROXY_ADMIN_API_KEY"
```

Refresh the cached account quota/model catalog without exporting tokens:

```bash
antigravity-proxy accounts refresh-quota --force
```

Inspect the cached quota and current account/model availability without triggering a refresh. This
admin-key-only read returns a request-local ordinal label (for example, `account-1`) for each active
account, freshness, advertised public/physical model IDs, remaining percentages, reset times, and
temporary blocks. Labels are not stable across requests and cannot identify an account. The response
never returns account IDs, tokens, personal account metadata, proxy URLs, project/session IDs, raw
quota payloads, or configuration values.

```bash
antigravity-proxy accounts quota-diagnostics
```

Read or manage the durable proxy-only preferred account with the separate admin key. The response
contains only the account id, provider, display metadata, and status; it never includes email or
token fields. Setting an unknown account id returns `404` without changing the saved config.

```bash
antigravity-proxy accounts preferred get
antigravity-proxy accounts preferred set --id <account-id>
antigravity-proxy accounts preferred clear
```

Headless deployments can set `AG_PROXY_UPSTREAM_VERSION` to the verified installed
Antigravity client version in exact `major.minor.patch` form, then restart the service.
A nonblank setting pins that exact version, including versions older than the built-in
fallback, and skips remote version discovery. Malformed pins fail resolution rather
than silently selecting another version. Without a pin, existing discovery and fallback
behavior applies. Google filters the available model catalog by client version;
refreshing quotas with an outdated version can still return an older catalog. Keep this deployment setting aligned with the client
used to validate upstream access. It does not create model aliases or bypass
account capability checks.

OpenAI-compatible request:

```bash
curl http://127.0.0.1:8045/v1/chat/completions \
  -H "Authorization: Bearer $AG_PROXY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"gemini-2.5-flash","messages":[{"role":"user","content":"ping"}]}'
```

Compatibility generation keeps the selected credential's `project` in the CloudCode JSON body
and does not synthesize an `x-goog-user-project` quota header. Streaming uploads use serialized
JSON with a known content length. Native CONNECT forwarding retains its original request bytes
and headers while substituting credentials.

When a streaming endpoint has not returned response headers after four seconds, the proxy starts
one backup endpoint request using the same credential, model and body. The original continues;
the first successful response wins, and the losing request is cancelled. Fast requests make one
upstream call, and a single configured endpoint is never duplicated. This bounds simultaneous
upstream work to two calls per attempt but can consume additional upstream quota on slow starts.
Permanent request/authentication errors stop the race; explicit ToS restrictions remain terminal.
After a response wins, streams are never combined or replayed. Client cancellation stops all
remaining work. This reduces slow-start failures; it does not bound model inference time or
override a client's first-answer deadline.

Transient failures before streaming starts, including upstream HTTP 499, follow the account retry
policy directly instead of first attempting a complete non-stream response on the failed account.
A journal status of 499 with `client_cancelled` means the downstream client closed its connection;
retrying after that closure cannot deliver an answer to it.

## Tailscale Binding

Default bind is loopback. To expose on a Tailscale address, set the bind host explicitly and keep
both API keys secret:

```bash
AG_PROXY_HOST=100.110.245.111
AG_PROXY_PORT=8045
AG_PROXY_API_KEY=replace-with-32-byte-random-secret
AG_PROXY_ADMIN_API_KEY=replace-with-different-32-byte-random-secret
```

Do not bind to `0.0.0.0` unless a host firewall restricts access.
Wildcard binds (`0.0.0.0` and `::`) are rejected. Other non-Tailscale addresses are rejected unless
`AG_PROXY_ALLOW_NON_TAILSCALE_BIND=true` is set explicitly. For the WSL2 deployment, keeping the
service on `127.0.0.1` and publishing it through Windows Tailscale forwarding/firewall is the
recommended path.

## Projects, application ports and dashboard

`proxy.projects` accepts separate application credentials while preserving the original
`proxy.api_key`. Each project has an `id`, `name`, `api_key`, `enabled` flag and optional
`model_mapping`. Disabled project keys reject authentication. Project keys never authorize
administration. Exact aliases take precedence over wildcard mappings; project mappings
apply only within that request. Catalogs advertise explicit aliases only when their
upstream target is available.

In the separated deployment, the primary port is 8317 for native Antigravity CONNECT,
administration and `/dashboard`. Set `proxy.compatibility_ports` to `[8045]` for the
existing `/v1/` and `/v1beta/` application APIs on loopback. They retain the same authentication
and streaming behavior, but reject administration, dashboard, upgrades and CONNECT.

The management console adapts the MIT-licensed CPA Panel LTS frontend, pinned in
`web/UPSTREAM.json`; the original license is retained and shipped with the built panel.
It has separate overview, accounts, models, projects, requests, statistics and settings pages.
The browser signs in with the existing `AG_PROXY_ADMIN_API_KEY`; remembering the session
uses an HttpOnly, SameSite cookie for up to seven days. The management key is not kept in
browser storage. Cookie-authenticated mutations require a same-origin CSRF token.

On Accounts, **Проверить доступ** runs a small generation request with that exact account,
including disabled accounts. **Проверить доступ всех** checks accounts sequentially and can
stop after the current account. Checks consume a small amount of model quota. A successful
generation, an explicit Google ToS restriction, and an inconclusive result are distinct;
generic 403, revoked OAuth, rate limits and network failures do not establish an account ban.
The last result, time, model and comparison with the preceding result survive restart.
Successful checks preserve disabled/review state; enabling an account remains a separate action.

Accounts support Google OAuth through a copyable sign-in link: open it in the browser profile
with the desired Google account. The console detects the local callback automatically;
if it cannot, paste the full return address (even if the page fails to load) or authorization code.
Links expire after ten minutes. Accounts also support JSON import,
reviewed enable/disable, removal and manual quota refresh. Explicit ToS
suspensions stop generation retries and fence the account while its inactive state is
persisted. Imports preserve existing suspension/disabled state; reactivation requires
explicit review. Project keys can
be created, disabled and rotated without changing existing application addresses. The panel
edits only supported scheduling, timeout and model-alias settings; arbitrary environment or
provider-proxy editing is unavailable.

Request metadata is retained locally in `request-history.db` for seven days, capped at
100,000 requests. Per-account statistics distinguish upstream attempts from final request
outcomes, including failed attempts before a successful account failover. Prompts, response
bodies and credentials are never recorded. Token/cache/TTFT fields are unknown when the
upstream protocol did not provide trustworthy measurements; unknown does not mean zero.
Overview and statistics offer minute, five-minute, hourly or daily buckets aligned to
Europe/Samara (UTC+4), including empty intervals. The overview defaults to five minutes.
Chart points, errors, totals and measured account/model statistics open their contributing
requests with the selected period and filters; exclusive interval ends prevent boundary
double-counting. Request filters are editable to the second in Samara time, and separate
attempt counts explain retries within one logical request.
The request journal labels native service operations separately from inference and distinguishes
client authorization from managed pool accounts. Native JSON/SSE usage (including gzip,
deflate and Brotli) is observed without changing relayed bytes; binary protocols and absent
counters remain unmeasured. Service/root probes display non-applicable metrics separately
from failed responses and missing saved metadata. Bounded RPC method names are retained
without query values or resource identifiers. Older opaque `other` records retain an explicit
missing-operation label; their original operation cannot be reconstructed.
Old in-memory request history cannot be reconstructed after the upgrade.

`npm ci` installs the pinned frontend dependencies when the `web/` source is present.
`npm run build` builds both server and the self-contained frontend and copies the HTML and
license into `dist/dashboard`. Production releases need only the built files; no frontend
server, external CDN or third-party control plane runs alongside the proxy.

The offline `migration import-easycli --stdin` command accepts a validated version-1 JSON
payload with `projects`, raw Antigravity `accounts`, and `model_mapping`. Every account
requires an explicit `migration_status`: `active`, `blocked`, or `disabled`. This makes
source-app shutdown distinct from upstream bans. OAuth tokens are encrypted in the
existing account database; unsupported Codex credentials are counted and skipped.
Back up the destination configuration and encrypted database before migration: configuration
and account updates use separate persistence operations. Do not store the payload in Git.

Native login/setup operations preserve the caller's original OAuth and project and work
without a generation pool. Native audio keeps its original Google authorization and
unmodified TLS tunnel; it requires a valid native sign-in, independently of the generation pool. Explicit
ToS suspension stops the request and excludes that credential; it does not trigger a
cross-account retry. These safeguards do not establish immunity from provider restrictions.
