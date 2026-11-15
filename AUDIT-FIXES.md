# Phase 01.1 — Independent Audit Fixes

Release: `0.1.1`

## Applied changes

1. **Fatal shutdown exit status** — `uncaughtException` and `unhandledRejection` now request exit code `1`. A fatal event arriving while a signal-triggered shutdown is already running upgrades the eventual exit status to `1`; it cannot be overwritten by the normal-shutdown success path.
2. **Process-handler testability** — `registerProcessHandlers` accepts an optional process target, allowing tests to exercise signal/fatal paths without emitting fatal events on the Vitest process itself.
3. **Regression coverage** — `tests/server.test.ts` covers normal SIGTERM exit status, fatal rejection exit status, and the signal-then-fatal race.
4. **TypeScript 6 type discovery** — `tsconfig.json` explicitly sets `compilerOptions.types` to `["node"]`.
5. **Protocol compatibility documentation** — README now distinguishes the stateful `2025-11-25` initialize handshake from the newer `2026-07-28` `server/discover` entry point. It explicitly marks Codex connectivity as pending target-device verification rather than claiming compatibility based only on SDK package versions.
6. **Release version** — package and lockfile versions are both `0.1.1`.

## Verification boundary

The original Phase 01 report's x86_64 build/test/runtime results are historical results for release `0.1.0`. This audit-fix environment did not have a populated npm cache and could not complete `npm ci` because package-registry access timed out. Therefore, no new TypeScript, Vitest, build, or runtime pass is claimed for `0.1.1` here.

Run the following on the target Acode Alpine environment before using the server:

```sh
npm ci
npm run check
npm run verify:runtime
```

Then verify the actual Codex client handshake and `codex mcp list` integration. Android ARM64 / Alpine musl compatibility remains unverified until those commands pass on the device.
