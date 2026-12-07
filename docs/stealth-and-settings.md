# Stealth, Anti-Ban Architecture & Settings Reference

> [!WARNING]
> **Never use `antigravity-proxy` as an HTTP API (`/v1/*`, `/v1beta/*`).**
> Routing external scripts, bots, or third-party OpenAI/Anthropic/Gemini clients through Antigravity OAuth accounts creates non-native request fingerprints and triggers **Google account bans (`TOS_VIOLATION`) or verification locks (`VALIDATION_REQUIRED`)**.
> Keep `http_api_enabled: false` (default) and use `antigravity-proxy` strictly in **native Antigravity IDE / Language Server CONNECT-relay mode**.

This document consolidates the configuration reference and the empirical findings from live traffic audits, protocol disassembly, and multi-account testing.

---

## 1. Recommended Anti-Ban Defaults

New installations ship with the following stealth-oriented defaults in `ProxyConfigSchema` ([src/modules/config/types.ts](../src/modules/config/types.ts)):

| Setting | Default | Recommended | Why |
|---|---|---|---|
| `http_api_enabled` | `false` | `false` | Blocks `/v1/*` and `/v1beta/*` with `403` and disables `compatibility_ports`; enforces CONNECT-only mode. |
| `native_align_project_context` | `true` | `true` | Rewrites `x-goog-user-project` and `project` (when present) to the selected pool account's `project_id`, avoiding "Account A project + Account B token" mismatches. |
| `scheduling_mode` | `"earliest-reset"` | `"earliest-reset"` | EDF scheduler that drains accounts closest to weekly/5h reset first, caps concurrent sessions per account at 2, and protects the active IDE sign-in account (`+36h` penalty + `20%` reserve). |
| `native_session_pinning` | `false` | `false` (or `true` for strict 1-account threads) | `false` keeps chats alive on `429` via jittered failover; `true` disables failover and fails calls without a verified `sessionId` (`400`). See trade-offs below. |
| `circuit_breaker_enabled` | `true` | `true` | Applies exponential backoff (`60s, 300s, 1800s, 7200s`) and prevents retry storms against rate-limited or degraded accounts. |

---

## 2. Complete Settings Reference

Settings can be configured in `config.json` (under `"proxy": { ... }`), via the web console (**Настройки / Settings**), or overridden at startup via environment variables.

### 2.1 Network, Ports & Access Control

| Key | Env Var | Default | Description |
|---|---|---|---|
| `enabled` | — | `true` | Enables the proxy server. |
| `host` | `AG_PROXY_HOST` | `"127.0.0.1"` | Bind address. Wildcard binds (`0.0.0.0`, `::`) are rejected. Non-Tailscale non-loopback binds require `AG_PROXY_ALLOW_NON_TAILSCALE_BIND=true`. Keeping `127.0.0.1` and forwarding via Tailscale/SSH is recommended. |
| `port` | `AG_PROXY_PORT` | `8045` (systemd installer defaults to `8317`) | Primary port for native CONNECT tunnel, `/dashboard`, `/health`, and `/admin/*`. |
| `compatibility_ports` | — | `undefined` | Optional extra loopback ports for HTTP compatibility API (`/v1/*`, `/v1beta/*`) **only active when `http_api_enabled: true`**. Cannot include `port`. |
| `api_key` | `AG_PROXY_API_KEY` | `""` | Legacy proxy bearer key (unused while `http_api_enabled` is `false`). |
| `admin_api_key` | `AG_PROXY_ADMIN_API_KEY` | `""` | Admin bearer key for `/admin/*`, CLI admin commands, and `/dashboard` login (stored in `HttpOnly`, `SameSite` cookie with CSRF protection). |
| `projects` | — | `undefined` | Per-application keys (`id`, `name`, `api_key`, `enabled`, `model_mapping`) for HTTP API mode only. Never grant admin access. |

### 2.2 Stealth & Native Protocol Behavior

| Key | Env Var | Default | Description |
|---|---|---|---|
| `http_api_enabled` | `AG_PROXY_HTTP_API_ENABLED` | `false` | Enables `/v1/*` and `/v1beta/*` compatibility routes. Leave `false` to avoid ban risk. |
| `native_align_project_context` | `AG_PROXY_NATIVE_ALIGN_PROJECT_CONTEXT` | `true` | When `true`, replaces `x-goog-user-project` and JSON `project` / `request.project` fields (only if already present in the incoming payload and differing from `account.token.project_id`). Supports `identity`, `gzip`, `deflate`, `br` and preserves 64-bit integer precision. When `false`, bodies are forwarded byte-for-byte with only credentials swapped. |
| `native_session_pinning` | `AG_PROXY_NATIVE_SESSION_PINNING` | `false` | Strict per-session binding mode (see [Section 3](#3-native_session_pinning-trade-off-usability-vs-strictness)). |
| `request_timeout` | — | `120` | Logical request deadline in seconds across upstream attempts. |
| `AG_PROXY_UPSTREAM_VERSION` (env only) | `AG_PROXY_UPSTREAM_VERSION` | auto-detected | Pins the `antigravity/hub/<major.minor.patch>` User-Agent version used by background quota/access checks. When unset, the proxy automatically tracks the highest version observed from live IDE `User-Agent` headers and `~/.antigravity-server/bin`, falling back to `FALLBACK_VERSION` (`2.33.0`). |

### 2.3 Scheduler & Concurrency

| Key | Default | Description |
|---|---|---|
| `scheduling_mode` | `"earliest-reset"` | Account selection strategy:<br>- **`earliest-reset`** *(Recommended)*: Drains accounts whose `weekly` reset is soonest (and within 6h, prefers earliest/active `5h` reset, lower remaining %, higher `healthScore`), enforces a soft limit of **2 concurrent active sessions** per account, holds back `10%` tail quota for new sessions until the final 12h, and protects the auto-detected IDE account (`+36h` deadline penalty + `20%` reserve).<br>- **`cache-first`**: Strongly sticks to the session's bound account (waiting up to `max_wait_seconds` for a slot) to maximize prompt-cache hit rate.<br>- **`balance`**: Even round-robin distribution across eligible accounts.<br>- **`performance-first`**: Prioritizes lowest latency / failure EWMA and highest remaining quota. |
| `max_concurrency_per_account` | `8` | Hard concurrency cap per pool account before spilling or waiting. |
| `max_wait_seconds` | `2` | Wait budget in seconds when a bound account is busy (`cache-first` / slot contention). |
| `preferred_account_id` | `""` | Pins routing to a specific account ID (managed via console or `antigravity-proxy accounts preferred`). |
| `circuit_breaker_enabled` | `true` | Enables progressive cooldowns on upstream errors. |
| `circuit_breaker_backoff_steps` | `[60, 300, 1800, 7200]` | Cooldown progression in seconds for repeated transient/rate-limit failures. |

### 2.4 Outbound Proxy & Per-Account IP Isolation

| Key | Default | Description |
|---|---|---|
| `upstream_proxy.enabled` | `false` | Enables global outbound proxy (`upstream_proxy.url`) for Google upstream traffic when an account has no dedicated proxy. |
| `upstream_proxy.url` | `""` | Global outbound proxy URL (`http://`, `https://`, `socks5://`, `socks5h://`). Standard `HTTPS_PROXY` / `ALL_PROXY` env vars are also respected as fallback. |
| Per-account `upstream_proxy_url` / `proxy_url` | unset | Configured per account in the console or DB. **Recommended for larger multi-account pools** so each account exits through its own residential/sticky IP across CONNECT inference, OAuth refresh, quota polling, speech probes, and access checks via the Go HTTP/2 transport. |

### 2.5 Model Mapping & Internal Flags

| Key | Default | Description |
|---|---|---|
| `custom_mapping` | `{}` | Global model alias map (UI: *Общие сопоставления моделей*). |
| `anthropic_mapping` | `{}` | Anthropic model alias map (UI: *Сопоставления Anthropic*). |
| `auto_start`, `backend_canary_enabled`, `parity_*` | internal | Legacy compatibility/canary controls; do not tune for native CONNECT operation. |
| `experimental.enable_cloud_code_meta` | `false` | Experimental CloudCode metadata flag (keep `false`). |
| `quota_pricing` | built-in defaults | API-equivalent USD pricing catalog used locally by the `/quota` analytics dashboard (never sent upstream). |

---

## 3. `native_session_pinning` Trade-Off (Usability vs. Strictness)

Both modes bind conversations by session key (prioritizing `request.labels.root_cascade_id`, so subagents inherit their parent chat's account) and migrate subagent trees atomically when allowed:

- **`native_session_pinning: false` (Default — Best Balance)**
  - Keeps a chat (and its subagents) sticky to one account as long as that account has quota.
  - If the account hits `429 RESOURCE_EXHAUSTED` mid-conversation, the proxy waits a jittered **250–750 ms** and fails over seamlessly to another eligible account so your chat continues uninterrupted.
  - *Trade-off*: On failover, the second account receives the accumulated conversation context (`contents`), which wouldn't normally happen when manually switching accounts in the IDE.

- **`native_session_pinning: true` (Maximum Strictness)**
  - Persists the session-to-account binding in SQLite before the first upstream send and forces `maxAttempts = 1`.
  - **No failover on `429`**: when quota runs out mid-chat, the request fails and you must open a new chat.
  - **Strict `sessionId` requirement**: any native request without an explicit verified `sessionId` is rejected locally with HTTP `400` (which can break background/pre-tool IDE calls that omit `sessionId`).

---

## 4. What We Investigated & Verified (What Works vs. What Does Not)

### What Works & Is Built Into the Proxy

1. **Native Go 1.26 HTTP/2 Per-Account Transport (`transport-go/`)**
   - `language_server.bin` is compiled with Go 1.26 `crypto/tls`. All outbound Google traffic (CONNECT inference, OAuth token refresh/userinfo, quota refresh, access checks, speech) runs through a dedicated Go 1.26 HTTP/2 helper (`dist/bin/go-upstream-transport`), giving authentic Go TLS 1.3 (`X25519MLKEM768`) + HTTP/2 fingerprints instead of Node.js HTTP/1.1.
   - Each pool account (`account:<id>`) and the IDE passthrough (`client:passthrough`) gets an **isolated `*http.Transport` pool** (never sharing TCP/TLS/HTTP2 connections across accounts; idle pools expire after 15 minutes).

2. **Control-Plane & Telemetry Isolation (`native-control-plane.ts`, `native-operations.ts`)**
   - Auth/control-plane and IDE telemetry/mesh RPCs (`loadCodeAssist`, `onboardUser`, `fetchUserInfo`, `fetchCredits`, `fetchAvailableModels`, `retrieveUserQuotaSummary`, `recordClientEvent`, `recordTrajectoryAnalytics`, `recordCodeAssistMetrics`, `agentPlugins`, `cascadeNuxes`, native audio) bypass pool rotation and stay on the IDE's own authorization.
   - Pool quota totals are projected into `fetchAvailableModels` / `retrieveUserQuotaSummary` responses locally while passively refreshing the cache from live IDE traffic.

3. **Subagent Binding via `root_cascade_id` (`cloudcode-request-adapter.ts`)**
   - Antigravity IDE attaches `request.labels.root_cascade_id` to subagent calls. Extracting `root_cascade_id` first keeps the parent chat and all nested subagents pinned to the same pool account instead of scattering one task across multiple accounts simultaneously.

4. **Header & Metadata Hygiene (`native-upstream-headers.ts`, `native-metadata-audit.ts`)**
   - Outgoing native headers strip `x-ag-proxy-*`, `x-csrf-token`, `ag_console` cookies, and local proxy keys.
   - `NativeMetadataAuditor` monitors outgoing envelopes for mismatched `project` / `x-goog-user-project`, leaked client emails in `systemInstruction`, and cross-account shared signals.

5. **Staggered & Jittered Quota Refresh**
   - Instead of fixed 10-minute bursts (`force: true`) across all accounts at once, background quota refresh runs on a jittered **11–16 minute** timer, shuffles account order, and pauses **3–8 seconds** between accounts.

6. **Zero-Quota Access Checks & Passive Verification**
   - **Passive confirmation**: Accounts succeeding on recent live traffic are marked working automatically and skipped during bulk "Check All" runs.
   - **Zero-quota Speech-to-Text handshake (`native-speech-probe.ts`)**: Opens `BidiGenerateContent` on `aicode.googleapis.com` with only the `setupMessage` (no audio, no text generation, no text quota spend) to verify inference eligibility. Consumer accounts (`!is_gcp_tos`) must **not** send `x-goog-user-project` to `aicode.googleapis.com` (otherwise Google rejects with `PERMISSION_DENIED`).
   - **Automatic fallback**: Legacy/imported OAuth tokens without the `aicode` scope automatically fall back to `:generateContent` so checks remain accurate (re-authorizing via Google OAuth in the console grants `aicode`).
   - **Bulk check stagger**: "Check All" enforces a **2.5–5 second** pause between accounts.

7. **Terminal `TOS_VIOLATION` vs. Recoverable `VALIDATION_REQUIRED`**
   - `TOS_VIOLATION` (`403`) immediately stops retries and persistently fences the account (`banned`).
   - `VALIDATION_REQUIRED` (`403`) is a verification checkpoint, **not** a permanent ban: the proxy applies a **30-minute non-suspending cooldown** (preventing retry storms) and surfaces Google's clickable verification URL in the console.

### What Does NOT Work (Avoid These Pitfalls)

1. **`loadCodeAssist` Does NOT Detect `TOS_VIOLATION` Bans**
   - Confirmed in live testing on banned accounts: Google continues returning `200 OK` on `loadCodeAssist` (and other control-plane endpoints) even after disabling inference with `403 TOS_VIOLATION`. Only inference-plane checks (Speech-to-Text `BidiGenerateContent` handshake or `generateContent`) detect `TOS_VIOLATION` accurately.

2. **Burst Onboarding / Age Verification From One IP Triggers `VALIDATION_REQUIRED` / QR Locks**
   - Creating or signing into multiple fresh Google accounts, running `/age-verification`, activating subscriptions, and adding them to Antigravity in rapid succession from the same IP/browser triggers `VALIDATION_REQUIRED` or phone/QR verification challenges.
   - Automated UA/Client-Hint spoofing (e.g., `idv_xdevice=1` SMS-downgrade tricks on `/v3/signin/challenge/iap`) reliably hits BotGuard RPC failures (`B4hajb [13]` / `"Something went wrong"`).
   - **Practical rule**: Warm up new accounts gradually, keep browser profiles and proxy IPs (`upstream_proxy_url`) separated, verify account age before adding to Antigravity, and avoid rapid repeated retries on `VALIDATION_REQUIRED` accounts.

3. **IDE Sign-In Region Blocks Require Client-Side Login / Patcher**
   - Because `loadCodeAssist` / `onboardUser` / `fetchUserInfo` run with the IDE's own signed-in account, if the account signed into Antigravity IDE itself fails regional eligibility on startup, the proxy cannot bypass the IDE's own login gate (use an eligible IDE account + VPN, or handle IDE eligibility on the client).
