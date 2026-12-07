# antigravity-proxy

Headless local CONNECT-relay proxy for Antigravity IDE / Language Server with encrypted SQLite token storage, per-account Go 1.26 HTTP/2 transport isolation, EDF quota scheduling, and a self-hosted web admin console.

> [!WARNING]
> **Do not use this proxy as an HTTP API.**
> Calling the HTTP compatibility endpoints (`/v1/*`, `/v1beta/*`, OpenAI/Anthropic/Gemini-compatible routes) from external scripts, bots, or third-party apps can trigger **Google account bans (`TOS_VIOLATION`) or verification locks (`VALIDATION_REQUIRED`)**.
>
> Use `antigravity-proxy` strictly in **native Antigravity IDE / Language Server CONNECT-relay mode**.
> For this reason, the HTTP compatibility API is **disabled by default** (`http_api_enabled: false`, `AG_PROXY_HTTP_API_ENABLED=false`). Do not re-enable it unless you fully understand and accept the ban risk.

This repository is independent of Electron, OpenClaw, and the desktop Antigravity database. Accounts are added via copyable OAuth sign-in links in the web console or imported via encrypted stdin pipelines.

---

## Key Capabilities

- **Transparent Native CONNECT Gateway**: Relays Antigravity's native CloudCode HTTPS/HTTP2 traffic while swapping only `Authorization` (and optionally aligning `project` / `x-goog-user-project` to the selected account).
- **Go 1.26 HTTP/2 Upstream Transport (`transport-go/`)**: Isolates `*http.Transport` connection pools per `account:<id>` with authentic Go `crypto/tls` + HTTP/2 fingerprints and per-account `http`/`https`/`socks5`/`socks5h` proxy support.
- **Anti-Ban Defaults & Protection**:
  - `http_api_enabled: false` (CONNECT-only by default)
  - `native_align_project_context: true` (prevents cross-account project/token mismatches)
  - `scheduling_mode: "earliest-reset"` (drains expiring weekly/5h quotas, caps concurrent sessions per account, and protects the active IDE sign-in account with a `+36h` penalty + `20%` reserve)
  - Subagent inheritance via `request.labels.root_cascade_id`
  - Control-plane & telemetry isolation (`loadCodeAssist`, `fetchUserInfo`, `fetchCredits`, native audio, and telemetry RPCs stay on the IDE's own credential)
  - Staggered/jittered quota refresh (`11–16m` cycle, `3–8s` inter-account delay) and zero-quota Speech-to-Text access checks
  - Persistent `TOS_VIOLATION` fencing and `30m` non-suspending cooldown on `VALIDATION_REQUIRED` with clickable Google verification links
- **Web Admin Console (`/dashboard`)**: Overview, accounts, weekly/5h quota analytics (Europe/Samara UTC+4), live request journal, models/aliases, and settings protected by `AG_PROXY_ADMIN_API_KEY` (`HttpOnly` + `SameSite` cookie + CSRF).
- **Encrypted State**: `accounts.db` (AES-GCM encrypted OAuth/quota fields using `AG_PROXY_MASTER_KEY` or strict-permission `.master-key`) and `request-history.db` (metadata only; prompts, responses, and credentials are never stored).

> See **[Stealth, Anti-Ban Architecture & Settings Reference](docs/stealth-and-settings.md)** for full documentation of every setting, trade-off (including `native_session_pinning`), and live audit findings.

---

## Antigravity IDE / Language Server (WSL Mode)

When Antigravity runs in WSL mode, the desktop app launches `language_server` under `~/.antigravity-server/bin/<version>/language_server`.

```bash
# Check status of installed server versions
antigravity-proxy ide status
# Or:
./scripts/patch-antigravity-server.sh status

# Patch installed language_server binaries with managed wrappers
antigravity-proxy ide patch

# Revert wrappers back to native binaries
antigravity-proxy ide unpatch
```

The wrapper routes CloudCode traffic through the local proxy and trusts the managed local CA (`agy-trust.pem`), while keeping `127.0.0.1` (`host_bridge_url`) and native Google OAuth sign-in direct via `NO_PROXY`.

---

## Development & Build (Bun + oxlint + Go + Node)

Day-to-day development and CI use **Bun** and **oxlint** (Rust linter), while `package-lock.json` and Node.js remain supported for `better-sqlite3` and atomic `systemd` releases.

```bash
# Install dependencies (Bun)
bun install
bun install --cwd web

# Type-check, build (server + single-file web console + Go transport), lint, and test
bun run type-check
bun run build
bun run lint
bun run test
bun --cwd web run test:agp
(cd transport-go && go test ./...)

# Or run the full CI composite pipeline:
bun run check
```

> Equivalent `npm run ...` commands (`npm ci`, `npm run build`, `npm run check`) remain supported for `systemd` release tooling.

---

## Administration & CLI

Default bind is `127.0.0.1:8045` (or `127.0.0.1:8317` on systemd installs). Admin endpoints require `AG_PROXY_ADMIN_API_KEY`:

```bash
curl http://127.0.0.1:8317/health
curl http://127.0.0.1:8317/admin/status -H "Authorization: Bearer $AG_PROXY_ADMIN_API_KEY"
```

Common CLI commands:

```bash
antigravity-proxy accounts refresh-quota --force
antigravity-proxy accounts quota-diagnostics
antigravity-proxy accounts preferred get
antigravity-proxy accounts preferred set --id <account-id>
antigravity-proxy accounts preferred clear
```

### API Surface (Disabled Compatibility Routes)

> [!WARNING]
> **HTTP compatibility routes (`/v1/*`, `/v1beta/*`) are disabled by default** (`http_api_enabled: false`) and **must not be used as an API** due to upstream account ban risk. Only `/health`, `/dashboard`, `/admin/*`, and native Antigravity CONNECT traffic are enabled in default operation.

Core endpoints:
- `GET /health` — listener and CONNECT readiness
- `GET /dashboard` — self-contained management console
- `GET /admin/status`, `/admin/accounts/*`, `/admin/console/*` — authenticated management & diagnostics (`AG_PROXY_ADMIN_API_KEY`)
- `POST /v1/models`, `/v1/chat/completions`, `/v1beta/models/*` — **disabled (`403`) unless `http_api_enabled: true`**

---

## Tailscale / Remote Binding

Default bind is loopback (`127.0.0.1`). Wildcard binds (`0.0.0.0`, `::`) are rejected. To bind to a Tailscale interface explicitly, keep both keys secret:

```bash
AG_PROXY_HOST=100.64.0.10
AG_PROXY_PORT=8317
AG_PROXY_API_KEY=replace-with-32-byte-random-secret
AG_PROXY_ADMIN_API_KEY=replace-with-different-32-byte-random-secret
```

Non-Tailscale non-loopback binds are rejected unless `AG_PROXY_ALLOW_NON_TAILSCALE_BIND=true` is explicitly set. For WSL2 deployments, keeping the service on `127.0.0.1` and forwarding via Windows Tailscale/firewall is recommended.

---

## Ubuntu 24.04 / WSL2 systemd Releases

The service runs as the unprivileged `antigravity-proxy` user. Each release is staged as an immutable directory under `/opt/antigravity-proxy/releases/<release-id>` and atomically activated via `/opt/antigravity-proxy/current`. Persistent state lives in `/var/lib/antigravity-proxy`, and restricted environment variables stay in `/etc/antigravity-proxy/antigravity-proxy.env` (`0640 root:antigravity-proxy`).

```bash
cd /path/to/antigravity-proxy
npm ci
npm run build
RELEASE_OPERATOR="$(id -un)" sudo -E ./scripts/install-systemd.sh install
```

### Update, Rollback & Migration

- `./scripts/update-systemd.sh` (or `./apply-fix.sh`) invokes the root updater, archives and builds strictly from committed `HEAD`, swaps `/opt/antigravity-proxy/current` atomically, runs post-start smoke checks, and automatically rolls back on failure.
- Manual update / rollback:

```bash
RELEASE_OPERATOR="$(id -un)" RELEASE_ID=20261207-release sudo -E ./scripts/install-systemd.sh update
sudo ./scripts/rollback-systemd.sh                 # recorded previous release
sudo ./scripts/rollback-systemd.sh <release-id>    # explicit release
```

- Legacy user-unit migration:

```bash
LEGACY_SERVICE_USER=<your-user> \
LEGACY_DATA_DIR=/home/<your-user>/.local/share/antigravity-proxy \
LEGACY_ENV_FILE=/home/<your-user>/.config/antigravity-proxy/antigravity-proxy.env \
LEGACY_USER_UNIT=antigravity-proxy.service \
RELEASE_ID=20261207-release \
RELEASE_OPERATOR="$(id -un)" \
sudo -E ./scripts/install-systemd.sh migrate
```

- Non-live test mode: `DRY_RUN=1` or `ROOT_PREFIX=/tmp/antigravity-proxy-root RELEASE_TEST_MODE=1`.

### Post-Cutover Verification

```bash
systemctl is-enabled --quiet antigravity-proxy.service
systemctl is-active --quiet antigravity-proxy.service
curl --fail --silent --show-error http://127.0.0.1:8317/health
curl --silent --output /dev/null --write-out '%{http_code}\n' http://127.0.0.1:8317/admin/status # expect 401/403
journalctl -u antigravity-proxy.service -n 100 --no-pager
```

### Account Import

Import encrypted-at-rest accounts from stdin without storing plaintext JSON in Git:

```bash
sudo /usr/local/sbin/antigravity-proxy-import < ./cloud-accounts-export.json
shred -u ./cloud-accounts-export.json 2>/dev/null || rm -f ./cloud-accounts-export.json
```

---

## Documentation

- [Stealth, Anti-Ban Architecture & Settings Reference](docs/stealth-and-settings.md)
- [Architecture & Design Notes](DESIGN.md)
- [Native Speech API Guide](docs/native-speech-api.md)
- [Model Probe Guide](docs/model-probe.md)
- [Native Release Admission](docs/native-release-admission.md)
- [Release Ownership](docs/release-ownership.md)
- [ADR 0001: Two-Plane Account Ownership](docs/adr/0001-two-plane-account-ownership.md)
