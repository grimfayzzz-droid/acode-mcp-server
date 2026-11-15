# Acode MCP Server (Phase 02 — Hybrid Multi-Client Foundation)

A lightweight, security-hardened local **Model Context Protocol (MCP)** server built with **Node.js 22**, **TypeScript**, and the official **MCP TypeScript SDK v2** using **Streamable HTTP** transport exclusively. It runs locally inside **Acode's Alpine Linux terminal on Android (ARM64 / aarch64, musl libc)** and supports multiple independent MCP clients (for example **OpenAI Codex CLI** and **OpenCode**) over one shared, permission-scoped workspace.

> **Scope Notice (Phase 02):** This release delivers the Hybrid Multi-Client foundation: independent per-client authentication and sessions, a shared workspace layer, a permission model, audited workspace tools, health checks, tests, graceful shutdown, and an optional non-destructive website security-assessment module. Destructive operations, arbitrary shell execution, and exploit payloads are intentionally excluded. The default permission set is read-only.

---

## 1. Architecture

`acode-mcp-server` separates transport, authentication, authorization, workspace access, and lifecycle into focused modules:

- **`src/config/env.ts`** — Loads `.env` (non-overriding) and validates environment variables with **Zod**, including per-client definitions, the clients file, and workspace roots. Fail-fast errors never echo secrets.
- **`src/config/version.ts`** — Reads the service version from `package.json` as the single source of truth (no hardcoded version drift).
- **`src/config/security.ts`** — Enforces loopback host restrictions, parses byte limits (capped at `10mb`), validates token strength, and attaches defensive HTTP headers.
- **`src/auth/tokens.ts`** — SHA-256 token hashing and constant-time digest comparison helpers.
- **`src/auth/client-registry.ts`** — Per-client identity registry keyed by token hash, with in-memory `revoke` and `rotateTokenHash` hooks. Raw tokens are never stored.
- **`src/middleware/auth.ts`** — Bearer authentication middleware that resolves the presented token to a client identity and attaches it to the request. Returns RFC 6750 `WWW-Authenticate` challenges on failure.
- **`src/workspace/workspace-service.ts`** — Shared workspace registry and service. Enforces per-client workspace authorization, lexical + `realpath` containment, symlink-escape checks, bounded reads/listings/searches/writes, project inspection, and fixed-argument read-only `git status`.
- **`src/tools/workspace-tools.ts`** — Registers only the tools a client's permissions allow, so a read-only client never even sees write/git tool definitions. Every call is audited.
- **`src/config/web-targets.ts`** — Loads and validates the optional website targets file (allowlisted hosts, login endpoint, optional registration endpoint, stored credentials, fixed exposure paths). Secrets never appear in validation errors.
- **`src/web/security-client.ts`** — Guard-railed outbound HTTP client for the optional web assessment tools: host allowlist, private-network blocking (with per-target opt-in), redirect/size/timeout/rate bounds, in-memory cookie/bearer sessions, and TLS inspection.
- **`src/web/security-analysis.ts`** — Heuristic, non-destructive review of HTTPS/TLS, security headers, cookie flags, CORS, and version disclosure, plus a weighted score.
- **`src/web/account-store.ts`** — Atomic local `0600` store for test accounts created by `web_register`; passwords are never returned by tools.
- **`src/tools/web-tools.ts`** — Registers the `web_*` tools only for clients holding `web.inspect` / `web.session` / `web.register`; no arbitrary request or write tool exists.
- **`src/audit/audit-logger.ts`** — Structured audit trail recording client identity, session identity, operation, workspace, result, duration, and error code. Tokens, token hashes, and file contents are never logged.
- **`src/utils/logger.ts`** — Structured JSON logging with **Pino** and automatic header/token redaction (`Authorization`, `token`, `tokenHash`, `bearerToken`, `MCP_BEARER_TOKEN`), without worker-thread transports.
- **`src/utils/errors.ts`** — Centralized Express error/404 handlers returning sanitized JSON / JSON-RPC 2.0 errors with zero stack-trace leakage.
- **`src/transport/http.ts`** — One `McpServer` + `NodeStreamableHTTPServerTransport` per session, bound to the authenticated client identity. Enforces session ownership (one client cannot use another client's session id), bounded session capacity, and idle TTL reaping.
- **`src/app.ts`** — Composes `createMcpExpressApp` (localhost `Host`/`Origin` DNS-rebinding guards), request size limits, `/health`, auth middleware, MCP router, and error handlers.
- **`src/server.ts`** — Binds to `127.0.0.1:3333` by default, configures HTTP timeouts, and handles `SIGINT` / `SIGTERM` graceful shutdown.

### Directory Layout

```text
acode-mcp-server/
├── src/
│   ├── app.ts
│   ├── server.ts
│   ├── audit/
│   │   └── audit-logger.ts
│   ├── auth/
│   │   ├── client-registry.ts
│   │   └── tokens.ts
│   ├── config/
│   │   ├── env.ts
│   │   ├── security.ts
│   │   ├── version.ts
│   │   └── web-targets.ts
│   ├── middleware/
│   │   └── auth.ts
│   ├── tools/
│   │   ├── web-tools.ts
│   │   └── workspace-tools.ts
│   ├── transport/
│   │   └── http.ts
│   ├── ui/
│   │   └── startup-animation.ts
│   ├── utils/
│   │   ├── errors.ts
│   │   └── logger.ts
│   ├── web/
│   │   ├── security-analysis.ts
│   │   └── security-client.ts
│   ├── workspace/
│   │   └── workspace-service.ts
│   └── types/
│       └── index.ts
├── tests/
│   ├── auth.test.ts
│   ├── config.test.ts
│   ├── health.test.ts
│   ├── mcp.test.ts
│   ├── multi-client.test.ts
│   ├── multiclient-config.test.ts
│   ├── server.test.ts
│   ├── startup-animation.test.ts
│   ├── support.ts
│   ├── web-tools.test.ts
│   └── workspace.test.ts
├── scripts/
│   ├── client-admin.mjs
│   ├── generate-token.mjs
│   └── verify-runtime.ts
├── .env.example
├── .gitignore
├── .mcp-web-targets.example.json
├── package.json
├── package-lock.json
├── tsconfig.json
├── vitest.config.ts
└── README.md
```

---

## 2. Requirements

- **Runtime:** Node.js `>=22.0.0 <23.0.0` (target `v22.23.4`)
- **Package Manager:** npm `>=10.0.0` (target `v10.9.1`)
- **Target OS:** Alpine Linux 3.21 (`aarch64` / ARM64, `musl` libc) via Acode terminal on Android
- **No External Infrastructure:** No Docker, cloud services, external databases, or background daemons required.

---

## 3. Installation (Alpine Linux in Acode)

```sh
apk update
apk add --no-cache nodejs npm openssl

cd acode-mcp-server
npm ci
```

If `npm ci` cannot use prebuilt optional native binaries on a restricted Android PRoot environment, inspect `npm ci --verbose` and see Section 12.

---

## 4. Environment Configuration

Copy `.env.example` to `.env` (never commit `.env` or the clients file):

```sh
cp .env.example .env
```

| Variable | Default | Description |
| :--- | :--- | :--- |
| `NODE_ENV` | `development` | `development`, `production`, or `test` |
| `MCP_HOST` | `127.0.0.1` | Loopback bind address (`127.0.0.1`, `localhost`, or `::1` only) |
| `MCP_PORT` | `3333` | TCP port (`1`–`65535`; `0` allowed only in `test`) |
| `MCP_ENDPOINT` | `/mcp` | Streamable HTTP endpoint path |
| `MCP_BEARER_TOKEN` | *(optional)* | Legacy single-token secret. Required unless a clients file defines at least one client. |
| `MCP_LEGACY_CLIENT_ID` | `codex-cli` | Client id assigned to the legacy token (always read-only) |
| `MCP_CLIENTS_FILE` | auto-detect | Path to a JSON clients file. If unset, `./.mcp-clients.json` is used when present. |
| `MCP_WEB_TARGETS_FILE` | auto-detect | Path to the optional JSON web targets file. If unset, `./.mcp-web-targets.json` is used when present. No web tools are registered without it. |
| `MCP_ACCOUNTS_FILE` | `./.mcp-accounts.json` | Local `0600` store for accounts created by `web_register`. Contains test passwords so `web_login` can reuse them; never committed or returned by tools. |
| `MCP_WORKSPACE_ROOTS` | `default=.` | Comma-separated `id=path` workspace roots. A single bare path is named `default`. `/` is rejected. |
| `MCP_REQUEST_SIZE_LIMIT` | `1mb` | Max HTTP JSON body size (`b`, `kb`, `mb`, max `10mb`) |
| `MCP_SESSION_TTL_MS` | `1800000` | Idle MCP session expiration in milliseconds (`30 min`) |
| `MCP_MAX_SESSIONS` | `32` | Maximum concurrent MCP sessions |
| `LOG_LEVEL` | `info` | Pino level (`fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`) |
| `MCP_STARTUP_ANIMATION` | `auto` | Cosmetic boot animation by `npm start`: `auto` (TTY only), `on`, or `off` |
| `SHUTDOWN_TIMEOUT_MS` | `5000` | Graceful shutdown force-close timeout in milliseconds |

---

### 4.1 Startup Boot Animation

`npm start` plays a short Linux/Ubuntu-style boot sequence on an interactive terminal: GRUB-style loader lines, kernel timestamps, systemd-like pending/`[  OK  ]` steps, boot targets, an animated progress bar, and a MOTD/neofetch-style banner with Tux, the endpoint, clients, workspaces, and web-egress status.

```text
  GRUB loading ...
  Booting `acode-mcp-server (v0.1.1)'
  Loading Linux 6.6.118-android15 arm64 ...
  Loading initial ramdisk ...

  [    0.000000] acode-mcp-server: initializing v0.1.1 (development)
  [    0.000031] kernel Linux 6.6.118-android15 arm64 · node v22.23.4 · pid 4242
  [    0.000052] acode-init: loopback-only binding enforced
  [    0.000184] [  OK  ] loading configuration & secrets (0.004s)
  [    0.004395] [  OK  ] mounting workspace roots (1) (0.010s)
  ...
  [    0.042404] [  OK  ] Reached target Multi-Client Session Hub.
  [    0.044238] [  OK  ] Started Acode MCP Server.

  Welcome to acode-mcp-server (Linux 6.6.118-android15 arm64)
  Loopback only. Every session is permission-gated and audited.

╭──────────────────────────────────────────────────────────╮
│ ▲ ACODE MCP SERVER                                v0.1.1 │
│ GNU/Linux · security-hardened · multi-client             │
╰──────────────────────────────────────────────────────────╯

  System information as of 2026-11-15 02:09:37 UTC

       .--.       ● acode-mcp-server.service — active (running)
      |o_o |      endpoint   http://127.0.0.1:3333/mcp
      |:_/ |      bound      127.0.0.1:3333  ·  pid 4242
     //   \ \     clients    3  ·  workspaces: default
    (|     | )    web egress 1 target  ·  1 login-enabled
   /'\_   _/`\    mode       development  ·  node v22.23.4
   \___)=(___/    system     Linux 6.6.118-android15 arm64  ·  node v22.23.4

  ready · Ctrl+C to stop · MCP_STARTUP_ANIMATION=off to disable
```

On `SIGINT`/`SIGTERM` the server completes its graceful shutdown first, then prints a matching power-off sequence (`Stopped Acode MCP Server.`, `Reached target Power-Off.`) with uptime. It is cosmetic only and never changes the exit code or shutdown timing.

- `MCP_STARTUP_ANIMATION=auto` (default) — only when stdout is a real TTY; automatically off in CI, tests, `TERM=dumb`, and piped/background output, so structured JSON logs are never polluted.
- `MCP_STARTUP_ANIMATION=on` — force the animation (plain text, no ANSI or `\r`, when not a TTY).
- `MCP_STARTUP_ANIMATION=off` — disable both boot and power-off animations.
- `NO_COLOR=1` keeps the animation but disables ANSI colors.
- The wide neofetch/MOTD banner is used at 66 columns or more; narrower terminals get a compact 4-line layout.

The animation is purely cosmetic and runs before the server binds; it does not change logging, timing, or protocol behavior.

---

## 5. Multi-Client Authentication Model

Each client authenticates with its own Bearer token and receives its own identity, permissions, workspace scope, and MCP sessions. Only **SHA-256 token hashes** are stored; raw tokens are never persisted by the server.

Two ways to define clients:

1. **Legacy single token** — set `MCP_BEARER_TOKEN`. It is mapped to `MCP_LEGACY_CLIENT_ID` (default `codex-cli`) with read-only permissions and access to all workspaces.
2. **Clients file** — a JSON file (auto-detected at `./.mcp-clients.json` or set via `MCP_CLIENTS_FILE`):

```json
{
  "version": 1,
  "clients": [
    {
      "id": "codex",
      "name": "Codex CLI",
      "tokenHash": "sha256:<64-hex-digest>",
      "permissions": ["filesystem.read", "filesystem.search", "project.inspect"],
      "workspaces": ["project"],
      "revoked": false
    },
    {
      "id": "opencode",
      "name": "OpenCode",
      "tokenHash": "<64-hex-digest>",
      "permissions": ["filesystem.read", "filesystem.search", "filesystem.write", "project.inspect", "git.read"],
      "workspaces": ["project"],
      "revoked": false
    }
  ]
}
```

- `permissions` defaults to the read-only set when omitted.
- `workspaces` empty means **all** configured workspaces; otherwise the client is restricted to the listed ids.
- `revoked: true` disables a client without deleting its entry.
- `tokenHash` accepts a bare 64-char hex SHA-256 digest or the `sha256:`-prefixed form.

### Permissions

| Permission | Grants |
| :--- | :--- |
| `filesystem.read` | `workspace_list`, `workspace_list_files`, `workspace_read_file` |
| `filesystem.search` | `workspace_search` |
| `project.inspect` | `project_inspect` |
| `filesystem.write` | `workspace_write_file` (disabled by default) |
| `git.read` | `git_status` (fixed `git status` only) |
| `web.inspect` | `web_targets`, `web_probe`, `web_security_headers`, `web_check_exposure` |
| `web.session` | `web_login`, `web_fetch`, `web_logout` (requires configured credentials or a stored account) |
| `web.register` | `web_register`, `web_accounts` (one account per call, hard caps, `0600` local store) |
| `database.inspect` | Reserved for a future phase (no tool registered yet) |

The default read-only set is `filesystem.read`, `filesystem.search`, and `project.inspect`.

---

## 6. Managing Clients

Use the included helper to create, rotate, revoke, and remove clients without hand-editing hashes:

```sh
# Add a read-only client (prints the raw token once)
node scripts/client-admin.mjs add codex --name "Codex CLI" --workspaces project

# Add a client that may also write, read git status, and assess websites
node scripts/client-admin.mjs add opencode \
  --permissions filesystem.read,filesystem.search,filesystem.write,project.inspect,git.read,web.inspect,web.session,web.register \
  --workspaces project

# Add a dedicated read-only website assessment client
node scripts/client-admin.mjs add web-audit \
  --permissions web.inspect,web.session \
  --workspaces project

# Inspect, update, rotate, revoke, remove
node scripts/client-admin.mjs list
node scripts/client-admin.mjs update opencode --permissions filesystem.read,filesystem.search,filesystem.write,project.inspect,git.read,web.inspect,web.session,web.register
node scripts/client-admin.mjs rotate opencode
node scripts/client-admin.mjs revoke codex
node scripts/client-admin.mjs remove codex
```

`update` changes permissions/workspaces/name in place; existing client tokens remain valid, so no token rotation is needed. Use `rotate` to issue a new token.

Use `--file <path>` to target a specific clients file. The file is written with `0600` permissions and is git-ignored.

Generate a standalone secret (for the legacy `MCP_BEARER_TOKEN`):

```sh
openssl rand -hex 32
# or
node scripts/generate-token.mjs
```

---

## 7. Build and Start the Server

### Development Mode (TypeScript via `tsx`)

```sh
npm run dev
```

### Production Build & Start (Recommended on Mobile Hardware)

```sh
npm run build
NODE_ENV=production npm start
```

The server binds to `http://127.0.0.1:3333` with MCP served at `http://127.0.0.1:3333/mcp`.

Stop cleanly with `Ctrl+C` (`SIGINT`) or `kill -TERM <pid>` (`SIGTERM`).

---

## 8. Type Checks, Tests, and Runtime Verification

```sh
npm run typecheck       # strict TypeScript checking
npm test                # Vitest suite
npm run check           # typecheck + tests + build
npm run verify:runtime  # live end-to-end check against dist/server.js
```

The automated suite covers configuration, authentication, health, MCP session lifecycle, invalid requests, graceful shutdown, multi-client identity/session isolation, permissions, workspace authorization, path traversal and symlink escapes, and audit redaction.

---

## 9. Health Endpoint & Auth Guard

```sh
curl -sS http://127.0.0.1:3333/health
```

Expected (`200 OK`):

```json
{
  "status": "ok",
  "service": "acode-mcp-server",
  "version": "0.1.1",
  "transport": "streamable-http",
  "endpoint": "/mcp",
  "uptimeSeconds": 4,
  "activeSessions": 0,
  "timestamp": "2026-11-13T00:00:00.000Z"
}
```

Missing auth is rejected with `401`; an authenticated `initialize` handshake returns an `mcp-session-id` header:

```sh
curl -i -X POST http://127.0.0.1:3333/mcp \
  -H "Authorization: Bearer $MCP_BEARER_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
      "protocolVersion": "2025-11-25",
      "capabilities": {},
      "clientInfo": { "name": "curl-check", "version": "0.1.1" }
    }
  }'
```

---

## 10. Connecting Clients

### 10.1 OpenAI Codex CLI

Codex reads the token from an environment variable so the secret is not stored in TOML. Configure `~/.codex/config.toml` (or project `.codex/config.toml`):

```toml
experimental_use_rmcp_client = true

[mcp_servers.acode]
url = "http://127.0.0.1:3333/mcp"
bearer_token_env_var = "MCP_BEARER_TOKEN"
```

Then export the matching token in the shell that launches `codex`:

```sh
export MCP_BEARER_TOKEN="<same token configured on the server>"
codex
```

> **Common failure:** if `MCP_BEARER_TOKEN` is not exported, Codex reports
> `Environment variable MCP_BEARER_TOKEN for MCP server 'acode' is not set`
> and never completes `initialize` (the server shows `activeSessions: 0`).
> Export the variable in the same shell session, or place it in your shell profile.

### 10.2 OpenCode (v2)

OpenCode v2 stores remote servers under `mcp.servers`. Add it with the CLI (quote `{env:...}` so the shell writes it literally):

```sh
opencode mcp add acode \
  --url http://127.0.0.1:3333/mcp \
  --header 'Authorization=Bearer {env:MCP_BEARER_TOKEN}'
```

Or configure it by hand in `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "acode": {
        "type": "remote",
        "url": "http://127.0.0.1:3333/mcp",
        "oauth": false,
        "headers": {
          "Authorization": "Bearer {env:MCP_BEARER_TOKEN}"
        }
      }
    }
  }
}
```

OpenCode defaults to the classic `initialize` handshake (`protocol: "legacy"`), which this server supports up to `2025-11-25`. Check the connection with `opencode mcp list`.

---

## 11. Tools

| Tool | Permission | Description |
| :--- | :--- | :--- |
| `workspace_list` | `filesystem.read` | Lists workspace ids the client may access |
| `workspace_list_files` | `filesystem.read` | Lists one directory inside an authorized workspace |
| `workspace_read_file` | `filesystem.read` | Reads a bounded UTF-8 file |
| `workspace_search` | `filesystem.search` | Searches file names and UTF-8 content |
| `project_inspect` | `project.inspect` | Top-level entries and `package.json` metadata |
| `workspace_write_file` | `filesystem.write` | Writes a bounded UTF-8 file (opt-in) |
| `git_status` | `git.read` | Fixed read-only `git status` inside a workspace |
| `web_targets` | `web.inspect` | Lists authorized website targets and session state |
| `web_probe` | `web.inspect` | Single GET; returns status, headers, redirects, bounded preview |
| `web_security_headers` | `web.inspect` | HTTPS/TLS, header, cookie, and CORS review with heuristic score |
| `web_check_exposure` | `web.inspect` | Requests only the fixed sensitive paths configured for the target |
| `web_login` | `web.session` | Posts stored credentials (or a saved account via `account`) to the configured login endpoint; keeps cookies and/or a JSON bearer token in memory |
| `web_fetch` | `web.session` | Authenticated GET using the stored cookie/bearer session |
| `web_logout` | `web.session` | Discards the stored session |
| `web_register` | `web.register` | Creates exactly one account via the configured registration endpoint (generated, profile, or user-provided); stores credentials locally with `0600` and returns only metadata |
| `web_accounts` | `web.register` | Lists locally stored test accounts (no passwords) with ids usable by `web_login` |

Safety properties: paths are confined to authorized workspace roots after `realpath` resolution; absolute paths, `..` traversal, and symlink escapes are rejected; reads/writes/searches are size- and count-bounded; `git` runs with fixed arguments and no shell.

### 11.1 Website Security Assessment (Optional, Non-Destructive)

> **Authorization required.** Only add websites you own or have explicit written
> permission to test. The tools perform passive configuration review and
> authenticated page inspection — not exploitation.

Create `.mcp/web-targets.json` with mode `0600` (see `.mcp-web-targets.example.json`) and point `MCP_WEB_TARGETS_FILE` at it:

```json
{
  "version": 1,
  "targets": [
    {
      "id": "my-site",
      "baseUrl": "https://example.com",
      "allowedHosts": ["example.com", "www.example.com"],
      "allowPrivateNetwork": false,
      "maxRequestsPerMinute": 20,
      "exposurePaths": ["/.env", "/.git/config", "/.DS_Store", "/server-status"],
      "login": {
        "path": "/login",
        "contentType": "application/x-www-form-urlencoded",
        "usernameField": "username",
        "passwordField": "password",
        "successStatuses": [200],
        "successBodyIncludes": "dashboard"
      },
      "credentials": { "username": "audit-account", "password": "..." }
    },
    {
      "id": "spa-api",
      "baseUrl": "https://app.example.com",
      "allowedHosts": ["app.example.com"],
      "allowPrivateNetwork": false,
      "maxRequestsPerMinute": 20,
      "exposurePaths": ["/.env", "/.git/config"],
      "login": {
        "path": "/api/auth/login",
        "contentType": "application/json",
        "usernameField": "email",
        "passwordField": "password",
        "successStatuses": [200],
        "tokenJsonPath": "data.accessToken"
      },
      "credentials": { "username": "audit@example.com", "password": "..." },
      "registration": {
        "path": "/api/auth/register",
        "contentType": "application/json",
        "usernameField": "email",
        "passwordField": "password",
        "displayNameField": "displayName",
        "successStatuses": [200, 201],
        "tokenJsonPath": "data.token",
        "emailDomain": "example.com",
        "emailPrefix": "audit",
        "allowProvidedCredentials": true,
        "autoLogin": true,
        "maxAccountsPerDay": 3,
        "maxAttemptsPerHour": 5,
        "profiles": [
          {
            "id": "audit-profile-1",
            "username": "audit-profile-1@example.com",
            "password": "...",
            "displayName": "Audit Profile 1"
          }
        ]
      }
    }
  ]
}
```

For SPA/API targets that return a **bearer/JWT token** instead of a cookie, set `login.tokenJsonPath` to the dot path of the token in the JSON response (e.g. `data.accessToken`). If omitted, common field names (`accessToken`, `access_token`, `token`, `jwt`, `idToken`, `id_token`) are auto-detected, including inside `data`/`result`/`session`/`auth`. The token is held in memory per client+target and sent as `Authorization: Bearer …` by `web_fetch`; it is never returned by a tool or written to logs.

### 11.2 Account Registration (Optional, One Account per Call)

`web_register` requires the separate `web.register` permission. It creates **exactly one** account per call through the configured `registration` endpoint and stores the credentials in `.mcp-accounts.json` (mode `0600`, git-ignored) so `web_login` can reuse them later:

```jsonc
// 1. Generate a fresh email/password (default; uses emailPrefix + emailDomain)
{ "target": "spa-api" }

// 2. Use a profile defined in registration.profiles
{ "target": "spa-api", "profile": "audit-profile-1" }

// 3. Register credentials supplied by the user (requires allowProvidedCredentials)
{ "target": "spa-api", "username": "new-user@example.com", "password": "..." }
```

- `web_register` returns only metadata: `accountId`, username, display name, source (`generated` / `provided` / `profile`), auth mode, and whether a session was saved. **Passwords are never returned.**
- Generated accounts use `<emailPrefix>+<unique-tag>@<emailDomain>` (a plus-alias on services such as Gmail). Set `emailDomain` explicitly, or the domain is derived from the configured login username.
- `autoLogin: true` reuses a token from the registration response or performs one login automatically. Otherwise call `web_login` with `{ "target": "...", "account": "<accountId>" }` (or `"latest"`).
- `web_accounts` lists saved accounts without passwords. Delete `.mcp-accounts.json` to forget them all.
- Terminal helpers: `node scripts/account-admin.mjs list`, `node scripts/account-admin.mjs show <id|latest>` (prints the password), and `node scripts/account-admin.mjs remove <id>`.
- Hard caps, not configurable from tool arguments: one account per call, `maxAccountsPerDay` (default 3, max 10) and `maxAttemptsPerHour` (default 5, max 10) per client+target.
- Registration is rejected by default for user-provided credentials unless `allowProvidedCredentials: true`. A rejected registration never stores an account and invalidates any previous session for that target.

Hard guardrails (not configurable from tool arguments):

- **Host allowlist:** only `baseUrl`/`allowedHosts` hosts are contacted; tool input can only choose a path.
- **Private network blocked:** loopback/RFC1918/CGNAT/link-local destinations require `allowPrivateNetwork: true` (for LAN staging only). DNS results are re-checked.
- **Read-only methods:** `web_probe`/`web_fetch`/`web_check_exposure` use GET only; POST exists solely for the configured login and registration endpoints. No PUT/PATCH/DELETE, uploads, or arbitrary headers.
- **Bounded:** 10 s timeout, max 5 redirects (no HTTPS→HTTP downgrade), 256 KB response cap, 8 KB text preview, 32 exposure paths, `maxRequestsPerMinute` (default 20, max 60), 5 login attempts per 10 minutes, and the registration caps above.
- **No brute force or payload injection:** exposure checks visit only the fixed configured paths; no directory discovery, fuzzing, or SQLi/XSS payloads. Registration never creates bulk accounts.
- **Secrets stay server-side:** login credentials come from the targets file; registration credentials come from a configured profile, generated locally, or the explicit `web_register` arguments. They are never logged or returned, and cookie/bearer-token **values** are never returned either. Generated/provided passwords are written only to the local `0600` accounts file.
- **Sessions:** cookies and bearer tokens are held in memory per client+target for 30 minutes; `web_logout` clears them and a failed login/registration invalidates any previous session for that target.

`web_security_headers` returns individual findings plus a weighted `score` (0–100) and `grade`. This is a heuristic configuration review, **not** a penetration test and not proof that a site is secure.

Use a dedicated low-privilege test account for `web_login`; avoid real customer/admin credentials. Only register accounts on sites you own or have explicit written permission to test.

---

## 12. Audit & Security Notes

- Every tool call emits a structured audit event (`audit: true`) with `clientId`, optional `sessionId`, `operation`, optional `workspace` or `target`, `result` (`success` / `denied` / `error`), `durationMs`, and optional `errorCode`.
- Bearer tokens, token hashes, and file contents are never written to logs; Pino redaction also covers `Authorization` headers and token fields.
- Sessions are owned by the authenticated client. Presenting another client's `Mcp-Session-Id` returns `404`.
- Authentication compares all candidate token digests with `crypto.timingSafeEqual` and no early exit.
- The server is loopback-only by default and does not implement arbitrary shell execution or destructive operations.

---

## 13. Android / Acode / Alpine Linux ARM64 Limitations

- **PRoot & Process Lifecycle:** Acode runs Alpine in Android user-space (typically PRoot without `systemd`). Android's battery optimizer / Low Memory Killer can suspend or terminate background terminal sessions. Run the compiled `dist/server.js` (lower RAM than `tsx`) and disable battery optimization for Acode when keeping sessions open.
- **Native Addons & `musl` libc:** Runtime dependencies are pure JavaScript/TypeScript with **zero native C++ (`node-gyp`) addons**. Dev tools (`vitest`, `tsx`) publish `linux-arm64-musl` binaries; `typescript` is pure JavaScript.
- **Hardware Verification Status:** Compilation, unit tests, integration tests, and runtime verification pass in this environment (`Node v22.23.4`, `aarch64`, Alpine 3.21). Treat first-run behavior on a specific physical Android device as requiring a smoke test.
- **Protocol Compatibility:** This implementation targets the stateful Streamable HTTP `initialize` handshake and negotiates `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`, and `2024-10-07`. It does not implement the newer `2026-07-28` `server/discover` entry point; a client pinned exclusively to `2026-07-28` will not connect.
- **Loopback Only:** Binding to non-loopback interfaces (`0.0.0.0`) is blocked to avoid exposing local capabilities over untrusted mobile networks.
- **Outbound Egress (Optional):** The web assessment module makes outbound HTTP(S) requests only to allowlisted hosts in the web targets file. With no targets file, the server remains fully local. Mobile data/Wi-Fi must be available for those tools, and Android battery optimisation may delay long scans.
