# Tool Catalog

This page enumerates the MCP tools registered by the current source tree. Tools are installed for each client by `src/core/services.ts` → `installAllTools()` and are filtered by that client's permissions **before registration**: a client without a permission does not see the tool in `tools/list` at all. The Command Center **Tools** view (`2`) shows the actual registry of the running process.

The catalog currently defines **98 tools**:

| Group | Count | Permissions |
| :--- | ---: | :--- |
| Workspace & project | 16 | `filesystem.read`, `filesystem.search`, `filesystem.write`, `project.inspect` |
| Git | 8 | `git.read`, `git.write` |
| Developer commands & processes | 13 | `terminal.execute`, `filesystem.read`, `system.inspect` |
| Web targets | 9 | `web.inspect`, `web.session`, `web.register` |
| Web diagnostics | 15 | `web.diagnostics` |
| Security assessments | 13 | `security.assess` |
| System | 10 | `system.inspect` |
| Self-test | 1 | `pentest.self` |
| Connectivity | 1 | none (`seeker` is ungated) |
| Seeker geolocation, consent & editable sites | 6 | `web.inspect` |
| Lab fingerprint & phishing simulation | 6 | `web.inspect` |

`database.inspect` appears in the permission vocabulary (`src/types/index.ts`) but no database tools are registered in this build. HTTP clients default to `filesystem.read`, `filesystem.search`, `project.inspect`; STDIO defaults are listed in `.env.example`. The legacy `MCP_BEARER_TOKEN` client is always read-only.

## Input notation

- `workspace` — id from `MCP_WORKSPACE_ROOTS`; paths are workspace-relative and cannot escape via `..` or symlinks.
- `path` — workspace-relative path; `''` denotes the workspace root.
- `url` / `host` — must pass the destination policy (configured web targets, `MCP_WEB_ALLOWED_HOSTS`, or the fixed `api.osv.dev` exception). Private, loopback, link-local, and metadata addresses are rejected.
- `arg?` — optional; `arg = value` — default value.
- Ranges/Zod limits shown below are enforced by each tool's input schema; additional command/destination policy is enforced by the services.

---

## 1. Workspace & project (16)

| Tool | Permission | Inputs | What it does |
| :--- | :--- | :--- | :--- |
| `workspace_list` | `filesystem.read` | none | Lists workspace ids authorized for this client. |
| `workspace_list_files` | `filesystem.read` | `workspace`, `path = ''`, `maxEntries?` (1–500) | Lists one directory inside a workspace. |
| `workspace_read_file` | `filesystem.read` | `workspace`, `path`, `maxBytes?` (1–1 MiB) | Reads a bounded UTF-8 text file. |
| `workspace_search` | `filesystem.search` | `workspace`, `query` (1–200), `path = ''`, `maxResults?` (1–100) | Searches filenames and UTF-8 text content. |
| `project_inspect` | `project.inspect` | `workspace` | Lists top-level entries and package metadata. |
| `workspace_write_file` | `filesystem.write` | `workspace`, `path`, `content` | Writes a bounded UTF-8 file. |
| `file_create` | `filesystem.write` | `workspace`, `path`, `content` (≤ 262144 chars) | Creates a new file; fails if it already exists. |
| `file_delete` | `filesystem.write` | `workspace`, `path`, `confirm: true` | Deletes one regular file. Requires the literal `confirm: true`; symlinks and directories are refused. |
| `project_structure` | `project.inspect` | `workspace` | Bounded project tree, skipping `node_modules`, `.git`, and symlinks. |
| `project_package` | `project.inspect` | `workspace` | Package name, version, type, scripts, and dependency declarations. |
| `project_dependencies` | `project.inspect` | `workspace` | Declared runtime and development dependencies. |
| `project_tsconfig` | `project.inspect` | `workspace` | Parsed `tsconfig.json` compiler options (comments allowed). |
| `project_env_validate` | `project.inspect` | `workspace` | Lists `.env` files and key names with configured flags; never returns values. |
| `project_imports` | `project.inspect` | `workspace` | Scans source files for relative imports and reports resolution. |
| `project_build_config` | `project.inspect` | `workspace` | Package scripts, `tsconfig.json` presence, recognized build config files. |
| `project_health` | `project.inspect` | `workspace` | Combined package/dependency/TypeScript/environment warnings and summary. |

## 2. Git (8)

| Tool | Permission | Inputs | What it does |
| :--- | :--- | :--- | :--- |
| `git_status` | `git.read` | `workspace` | Fixed read-only `git status`. |
| `git_diff` | `git.read` | `workspace`, `stat = false` | Working-tree diff, optionally `--stat`. |
| `git_log` | `git.read` | `workspace`, `limit = 5` (1–20) | Recent commits via `git log --oneline -n <limit>`. |
| `git_branches` | `git.read` | `workspace` | Local and remote branches. |
| `git_diagnostics` | `git.read` | `workspace` | Repository presence, current branch, and configured remotes. |
| `git_commit` | `git.write` | `workspace`, `message` (1–200) | Commits staged changes with a fixed message. |
| `git_pull` | `git.write` | `workspace` | Runs `git pull` in the workspace. |
| `git_push` | `git.write` | `workspace` | Runs `git push` in the workspace. |

## 3. Developer commands & processes (13)

| Tool | Permission | Inputs | What it does |
| :--- | :--- | :--- | :--- |
| `file_metadata` | `filesystem.read` | `workspace`, `path` (1–500) | Type, size, mode, and mtime; no file contents. |
| `dir_inspect` | `filesystem.read` | `workspace`, `path = ''` | Counts files, directories, symlinks, and bytes directly inside a directory. |
| `terminal_exec` | `terminal.execute` | `workspace`, `command` (`git` \| `npm` \| `bun` \| `node` \| `tsc` \| `vitest`), `args` (1–24 strings), `timeoutMs?` (1000–180000) | Runs one allowlisted command with fixed argument policy, no shell, bounded output. |
| `npm_run` | `terminal.execute` | `workspace`, `script` (`[A-Za-z0-9._-]{1,64}`), `timeoutMs?` | Runs a package script via `npm run <script>`. |
| `bun_run` | `terminal.execute` | `workspace`, `script`, `timeoutMs?` | Runs a package script via `bun run <script>`. |
| `tsc_run` | `terminal.execute` | `workspace`, `args = ['--noEmit']` (max 2) | Runs the workspace TypeScript compiler with allowlisted args. |
| `test_run` | `terminal.execute` | `workspace`, `runner = 'auto'` (`auto` \| `npm` \| `bun`) | Runs the `test` script if defined; `auto` prefers Bun when available. |
| `build_run` | `terminal.execute` | `workspace`, `runner = 'auto'` | Runs the `build` script if defined. |
| `devserver_start` | `terminal.execute` | `workspace`, `script = 'dev'`, `runner = 'npm'` (`npm` \| `bun`) | Starts a managed background process with an operation id. |
| `devserver_status` | `terminal.execute` | `id?` (UUID) | Lists this client's background processes or one by id. |
| `devserver_stop` | `terminal.execute` | `id` (UUID) | Terminates one background process started by this client. |
| `process_status` | `terminal.execute` | none | Counts and lists PIDs of server-managed foreground commands. |
| `node_runtime` | `system.inspect` | none | Live Node/npm/Bun availability, platform, architecture, and memory. |

## 4. Web targets (9)

Registered only when a web targets file is loaded (`MCP_WEB_TARGETS_FILE` or auto-detected `./.mcp-web-targets.json`). Without targets, none of these tools appear.

| Tool | Permission | Inputs | What it does |
| :--- | :--- | :--- | :--- |
| `web_targets` | `web.inspect` | none | Lists allowed targets with login/session status. |
| `web_probe` | `web.inspect` | `target`, `path = '/'` | Single read-only GET with status, headers, redirects, bounded preview. |
| `web_security_headers` | `web.inspect` | `target`, `path = '/'` | Reviews TLS, headers, cookies, CORS, and disclosure; returns findings and score. |
| `web_check_exposure` | `web.inspect` | `target` | Requests only configured `exposurePaths` (max 32); never returns bodies. |
| `web_login` | `web.session` | `target`, `account?` | Submits stored credentials; keeps cookies/token in memory. Max 5 attempts per 10 minutes. |
| `web_fetch` | `web.session` | `target`, `path`, `includeBody = true` | Authenticated GET using the stored session; bounded preview. |
| `web_logout` | `web.session` | `target` | Clears the stored session and rate window. |
| `web_register` | `web.register` | `target`, `profile?`, `username?`, `password?`, `displayName?` (`username` and `password` must be supplied together or omitted) | Creates one configured test account; stores credentials in a `0600` file. Daily/hourly caps apply. |
| `web_accounts` | `web.register` | `target?` | Lists stored test accounts by id without passwords. |

## 5. Web diagnostics (15)

All perform real, bounded requests or DNS/TCP checks against authorized destinations; no arbitrary undeclared host can be supplied.

| Tool | Permission | Inputs | What it does |
| :--- | :--- | :--- | :--- |
| `website_check` | `web.diagnostics` | `url` | GET with status, duration, final URL, redirects, response size. |
| `http_status` | `web.diagnostics` | `url`, `method = 'GET'` (`GET` \| `HEAD` \| `OPTIONS`) | Status, status text, and duration for one request. |
| `dns_lookup` | `web.diagnostics` | `host` | Resolves A/AAAA/MX/NS/TXT; private addresses filtered. |
| `ssl_certificate` | `web.diagnostics` | `host` | Live TLS peer certificate and trust status. |
| `http_headers` | `web.diagnostics` | `url` | Response headers from one HEAD request. |
| `redirect_analyze` | `web.diagnostics` | `url` | Manually follows and validates each redirect hop (policy max 3). |
| `response_time` | `web.diagnostics` | `url`, `samples = 3` (1–5) | Up to five measured latency/status samples with min/max/average. |
| `website_metadata` | `web.diagnostics` | `url` | Title and common meta tags from a real HTML response. |
| `robots_txt` | `web.diagnostics` | `url` | Bounded `robots.txt` body; no crawling. |
| `sitemap_inspect` | `web.diagnostics` | `url` | Fetches `/sitemap.xml` and counts `<loc>` entries. |
| `domain_info` | `web.diagnostics` | `host` | Real DNS records and resolved public addresses (no WHOIS). |
| `api_health` | `web.diagnostics` | `url` | Endpoint status, latency, content type, and JSON validity. |
| `api_request` | `web.diagnostics` | `url`, `method = 'GET'` (`GET` \| `HEAD` \| `POST` \| `PUT` \| `PATCH` \| `DELETE` \| `OPTIONS`), `headers = {}` (values ≤ 500), `body?` (≤ 65536) | One request with safe-header allowlist; authentication headers rejected and body bounded. |
| `json_validate` | `web.diagnostics` | `url` | Fetches and validates JSON, reporting root type/top-level keys or parse error. |
| `web_connectivity` | `web.diagnostics` | `host`, `port = 443` | DNS resolution plus TCP connection attempt to an authorized host. |

## 6. Security assessments (13)

Read-only, severity-ranked findings; no exploit payload, credential, or arbitrary path argument is accepted.

| Tool | Permission | Inputs | What it does |
| :--- | :--- | :--- | :--- |
| `security_http_assess` | `security.assess` | `url` | Read-only HTTP assessment with classified findings. |
| `security_headers_inspect` | `security.assess` | `url` | HSTS, CSP, sniffing, framing, and referrer headers. |
| `security_web_config` | `security.assess` | `url` | Transport, content type, and framework disclosure. |
| `security_exposed_config` | `security.assess` | `url` | Requests only configured exposure paths. |
| `security_sensitive_files` | `security.assess` | `url` | Checks only configured sensitive paths; no guessing/brute force. |
| `security_cookies_inspect` | `security.assess` | `url` | Set-Cookie attributes; values are not used or stored. |
| `security_cors_inspect` | `security.assess` | `url` | One safe cross-origin probe reporting the CORS policy. |
| `security_endpoints_assess` | `security.assess` | `url` | Root, `robots.txt`, and `sitemap.xml` with read-only requests. |
| `security_findings_report` | `security.assess` | `url` | Combined header/cookie/CORS/config findings ranked by severity. |
| `security_tls_check` | `security.assess` | `host` | Certificate trust, protocol, and validity. |
| `security_dns_inspect` | `security.assess` | `host` | DNS records with SPF policy characteristics. |
| `security_dependencies_check` | `security.assess` | `workspace` | Queries OSV with installed npm versions from a workspace. |
| `security_active_pentest` | `security.assess` | `url`, `confirmOwnership: true`, `modules?` (`stress` \| `fuzz` \| `auth_rate`), `profile?` (`light` \| `balanced`), `loginPath?`, `usernameField?`, `passwordField?` | Authorized, capped active test against an allowlisted target: controlled load, non-destructive reflection/error probes, and an invalid-credential rate-limit probe. Requires `confirmOwnership: true`; no exploit payloads or data corruption. |

## 7. System (10)

All values come from the live process, configured services, or bounded local file reads; no arbitrary command or undeclared network destination is used.

| Tool | Permission | Inputs | What it does |
| :--- | :--- | :--- | :--- |
| `system_runtime` | `system.inspect` | none | Node/V8 versions, platform/arch/kernel, CPU summary, service config. |
| `system_memory` | `system.inspect` | none | Process heap/RSS and host total/free memory. |
| `system_tools` | `system.inspect` | none | Availability of allowlisted developer binaries. |
| `system_processes` | `system.inspect` | none | Foreground and background processes managed by this server. |
| `system_workspaces` | `system.inspect` | none | Workspace ids visible to this client; no file contents. |
| `system_connectivity` | `system.inspect` | `maxHosts = 3` (1–10), `port = 443` | Resolves/connects to configured public targets only. |
| `system_mcp_health` | `system.inspect` | none | Endpoint config, registered tool count, monitor counters, active operations. |
| `system_dependencies` | `system.inspect` | `workspace` | Declared vs installed dependencies and lockfiles; no network request. |
| `system_events` | `system.inspect` | `limit = 30` (1–100) | Newest sanitized lifecycle events and counters. |
| `system_report` | `system.inspect` | none | Combines runtime, memory, tools, processes, workspaces, and MCP health. |

## 8. Self-test (1)

| Tool | Permission | Inputs | What it does |
| :--- | :--- | :--- | :--- |
| `pentest_self` | `pentest.self` | `detail = 'summary'` (`summary` \| `full`) | Boots a temporary instance of this server on a random loopback port and runs the adversarial hardening suite against it. No URL/host/credential argument; limited to 3 runs per 10 minutes per client. |

## 9. Connectivity (1)

| Tool | Permission | Inputs | What it does |
| :--- | :--- | :--- | :--- |
| `seeker` | none | `message = 'ping'` (1–1000) | Echoes a short message with client id, session id, and timestamp. Read-only, no filesystem or network access; for MCP connectivity tests. |

## 10. Seeker geolocation, consent & editable sites (6)

| Tool | Permission | Inputs | What it does |
| :--- | :--- | :--- | :--- |
| `seeker_geo` | `web.inspect` | `address` (1–300) | Geocodes an address/text query through Geoapify and returns bounded coordinates, formatted address, and a `https://www.google.com/maps?q=...` link. Without `MCP_GEOAPIFY_API_KEY`, returns a Maps search link only. API key is server-side only; results are read-only and audited. |
| `seeker_link_create` | `web.inspect` | `label?` (1–120), `pageTitle?` (1–80), `message?` (1–280), `buttonLabel?` (1–60), `ttlMs = 600000` (60s–1h) | Creates a short-lived `/seeker/<token>` link owned by this client. Optional fields customize the consent page text. The page always states that location is sent only after button click + browser permission. |
| `seeker_link_status` | `web.inspect` | `token` (16–64 url-safe chars) | Returns `pending` or `completed` with coordinates, accuracy, capture time, optional device summary, and share/edit/map URLs. Only the creating client can read a result. |
| `seeker_site_publish` | `web.inspect` | `label?` (1–120), `ttlMs = 86400000` (60s–7d), `site?` (header/nav/theme/device settings) | Publishes an editable seeker page with escaped plain-text fields, a validated hex accent color, and up to 8 nav items restricted to `http(s)`, root-relative, or `#` links. Returns `shareUrl` plus a private `editUrl`; the edit key is never shown on the public page or written to logs. |
| `seeker_site_update` | `web.inspect` | `token` (16–64 url-safe chars), `site` (partial config) | Updates only the supplied header/nav/theme/device fields for a site owned by this client. The share URL stays the same and the edit key remains private. |
| `seeker_link_list` | `web.inspect` | none | Lists every seeker link owned by this client with share/edit URLs, status, location, device summary, and Maps link. Intended for a terminal recap after configuration. |

Public endpoints are token-capability only: `GET /seeker/<token>` renders the consent/result page, `POST /seeker/<token>/location` accepts coordinates (4 KB), and `POST /seeker/<token>/device` accepts the optional device summary (8 KB, only when `collectDeviceInfo` is enabled). The editor is `GET /seeker/<token>/edit?key=<editKey>` and saves through `POST /seeker/<token>/edit` (16 KB). Write endpoints have a per-address rate limit and use strict schema validation; all site text is escaped and nav URLs reject `javascript:` and protocol-relative escapes. Links are single-use for location, expire with the link, and clear on server shutdown.

Set `MCP_PUBLIC_BASE_URL` (HTTPS tunnel/domain) so generated URLs are reachable from a phone; browser geolocation requires a secure context (`127.0.0.1`/localhost or HTTPS). After publish/update and whenever location/device data arrives, the server logs a terminal-ready recap with the share URL, Maps link, and collected summary. Intended for your own device or explicitly authorized pentest targets.

## 11. Lab fingerprint & phishing simulation (6)

| Tool | Permission | Inputs | What it does |
| :--- | :--- | :--- | :--- |
| `lab_fingerprint_publish` | `web.inspect` | `label?` (1–120), `ttlMs = 3600000` (60s–24h) | Creates a short-lived `/lab/fp/<token>` page that reports browser-exposed data in three tiers: tier 1 automatic (UA/UA-CH, screen, hardware, network, fonts, canvas/WebGL hashes, storage, voices), tier 2 on click/permission (geolocation, media devices, audio fingerprint, local WebRTC candidates, sensors), tier 3 behavior (keystroke timing, mouse, clicks, scroll, touch). Use only on your own devices. |
| `lab_fingerprint_status` | `web.inspect` | `token` (16–64 url-safe chars) | Returns collected tiers plus server-side request metadata for one page owned by this client. |
| `lab_fingerprint_list` | `web.inspect` | none | Lists every fingerprint page owned by this client with status and URLs. |
| `lab_phish_publish` | `web.inspect` | `label?` (1–120), `ttlMs = 3600000` (60s–24h), `page?` (brand/headline/labels/success copy/accent/theme) | Creates a generic, realistic-looking login page at `/lab/phish/<token>` with a visible simulation notice. It records opened/clicked/submitted events and input **lengths** only; credential values are never accepted or stored. |
| `lab_phish_status` | `web.inspect` | `token` (16–64 url-safe chars) | Returns events, input lengths, device summaries, and server metadata for one simulation owned by this client. No credential values exist to return. |
| `lab_phish_list` | `web.inspect` | none | Lists every simulation owned by this client with event counts and URLs. |

Public endpoints: `GET /lab/fp/<token>`, `POST /lab/fp/<token>/data` (96 KB), `GET /lab/phish/<token>`, `GET /lab/phish/<token>/success`, `POST /lab/phish/<token>/event` (32 KB). Tokens are capabilities, records are client-scoped, in-memory, and cleared on shutdown. Lab data is separate from seeker. See [LAB.md](LAB.md) for the field list and safety boundary.

## Enforcement boundaries

- **Workspace** roots are canonicalized with `realpath`; absolute paths, `..` escapes, and symlink escapes are rejected. Writes use mode `0600`; `file_delete` requires `confirm: true`.
- **Commands** are restricted to `git`, `npm`, `bun`, `node`, `tsc`, and `vitest` with fixed argument policies, `shell: false`, timeouts, and bounded output.
- **Destinations** come from web targets, `MCP_WEB_ALLOWED_HOSTS`, and the fixed `api.osv.dev` exemption. Redirects are revalidated; HTTPS→HTTP downgrades are refused; private/reserved DNS answers are blocked. Target clients follow at most 5 redirects, diagnostics at most 3.
- **Sessions** are per-client Bearer identity over HTTP; STDIO uses `MCP_STDIO_CLIENT_ID` / `MCP_STDIO_PERMISSIONS` and no token. Every tool invocation is audited and wrapped by the execution monitor.
