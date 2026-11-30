# Command Center

The Command Center is the interactive terminal front end used by the **HTTP CLI** (`npm start` / `npm run dev`). It is implemented in `src/ui/command-center.ts` and wired to live server state by `src/logging/runtime.ts`. It renders the real `ToolRegistry`, `ExecutionMonitor`, session snapshot, event store, and `AppConfig`; it does not generate synthetic tool activity.

STDIO mode (`npm run start:stdio`, `src/stdio.ts`) never starts this UI: stdout is the MCP protocol stream and all logs go to stderr.

## Activation

`src/logging/runtime.ts` selects the interactive front end when all of these are true:

- `MCP_TUI=auto` (default) with an interactive TTY and a viewport of at least 60 columns × 18 rows, or `MCP_TUI=on` explicitly.
- `NODE_ENV` is not `test` and `MCP_LOG_FORMAT` is not `json`, unless `MCP_TUI=on` forces it.
- The HTTP CLI is running (not the STDIO entrypoint).

`MCP_TUI=off`, non-TTY output, CI/piped output, `TERM=dumb`, and `MCP_LOG_FORMAT=json` fall back to pretty or NDJSON logging. Terminal display switches such as `NO_COLOR=1`, `MCP_ASCII=1`, `CI=1`, `COLUMNS`, and `LINES` are read by the terminal layer; they are not Zod-validated application config.

On start the UI enters the alternate screen (when supported), hides the cursor, attaches raw-mode key input when stdin is a TTY, and redraws only changed rows every `MCP_TUI_REFRESH_MS` (default `150`). `SIGWINCH` and `SIGCONT` trigger a full redraw. Stopping restores cursor/screen state and removes the input listeners.

## Views

The navigation bar lists five views. Keys `1`–`5` jump directly to one.

| Key | View | Content from live state |
| :--- | :--- | :--- |
| `1` | **Overview** | Bound address and transport, configured clients with permission counts and session counts, active sessions with short ids and idle time, authorized web egress host count, and the recent sanitized activity feed (`MCP_TUI_LOG_LINES` rows). |
| `2` | **Tools** | Count of registered tools by category and a selectable list of every tool in this process: name, category, permission, and a `!confirm` marker when the tool requires explicit confirmation (currently `file_delete`). |
| `3` | **Operations** | Active and recent invocation snapshots with status, duration, client id, and a detail line for the selected operation (id, status, duration/error/detail when available). |
| `4` | **Events** | Lifecycle counters and the newest sanitized events from `ExecutionMonitor`, reversed newest-first: registrations, invocations, progress, completion/failure, client connect/disconnect, and system transitions. |
| `5` | **System** | Node/V8 versions, OS/arch/kernel, PID/uptime/CPU count, RSS and heap usage, host memory, registered/active tool counts, authorized destinations, session limits and TTL, request body limit, and log file path. |

The header shows service name, version, environment, status (`starting`, `active (running)`, `stopping (graceful shutdown)`, `stopped`), uptime, PID, and session usage. The footer shows the active view, current keys, and the server log path. Long rows are truncated to the terminal width so ANSI styling cannot wrap and corrupt the frame.

## Keys

| Input | Action |
| :--- | :--- |
| `1` … `5` | Jump to Overview, Tools, Operations, Events, or System. |
| `←` / `→` or `Tab` | Cycle to the previous/next view (wraps around). |
| `↑` / `↓` | Move the selection within a list view (Tools, Operations, Events); resets to the top on view change. |
| `r` / `R` | Force an immediate refresh. |
| `q` / `Q` | Request graceful shutdown through `onQuit`; the HTTP CLI calls `shutdown('tui_quit')`. |
| `Ctrl+C` / `SIGINT` | Stop the server through its normal signal handler. |

`press(key)` is also exposed for tests and custom front ends; it returns `true` when a key was consumed.

## Relationship to file logging

The Command Center never replaces the durable logs. `MCP_LOG_FILE` receives all structured records and `MCP_AUDIT_FILE` receives records marked `audit: true`, both as NDJSON with mode `0600` and rotation. The UI only summarizes the in-memory event store, which is bounded and sanitized; full ids, error codes, and audit entries stay in the files.

## Source references

- `src/ui/command-center.ts` — views, frame generation, key handling, terminal lifecycle.
- `src/logging/runtime.ts` — activation rules, live data assembly, `tui_quit` callback.
- `src/core/registry.ts`, `src/core/monitor.ts`, `src/ui/event-store.ts` — tool descriptors, operation/event snapshots, bounded activity feed.
