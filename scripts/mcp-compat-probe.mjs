#!/usr/bin/env node
/**
 * Live MCP compatibility probe for the Acode MCP Server.
 *
 * Exercises the MCP protocol surface over Streamable HTTP against an already
 * running server: lifecycle, capabilities, tools, logging, and every
 * capability this server intentionally does not implement (resources, prompts,
 * sampling, roots, elicitation, completion). Prints a PASS/FAIL/SKIP matrix so
 * client compatibility can be judged without guesswork.
 *
 * Usage:
 *   node scripts/mcp-compat-probe.mjs                       # auto: 127.0.0.1:3333, OPENCODE_TOKEN
 *   node scripts/mcp-compat-probe.mjs --url http://127.0.0.1:3333/mcp --token <token>
 *   node scripts/mcp-compat-probe.mjs --client codex        # token from .mcp-tokens.txt CODEX_TOKEN
 *   node scripts/mcp-compat-probe.mjs --verbose             # show protocol detail per check
 *
 * Token resolution order: --token, MCP_BEARER_TOKEN, .mcp-tokens.txt
 * (<CLIENT>_TOKEN, default OPENCODE_TOKEN).
 *
 * Exit code: 0 when no FAIL, 1 otherwise. SKIP never fails the run.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];

function parseArgs(argv) {
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) continue;
    const name = arg.slice(2);
    if (name === 'verbose' || name === 'help') {
      flags[name] = true;
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`flag --${name} requires a value`);
    }
    flags[name] = value;
    index += 1;
  }
  return flags;
}

function readTokenFile(path, clientId) {
  if (!existsSync(path)) return undefined;
  const wanted = `${clientId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_TOKEN`;
  let fallback;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.+)$/.exec(line.trim());
    if (!match) continue;
    if (!fallback) fallback = match[2].trim();
    if (match[1] === wanted) return match[2].trim();
  }
  return fallback;
}

function parseMcpBody(contentType, text) {
  if (contentType.includes('application/json')) {
    try {
      return { json: JSON.parse(text), frames: [] };
    } catch {
      return { json: undefined, frames: [], raw: text };
    }
  }
  if (contentType.includes('text/event-stream')) {
    const frames = text
      .split(/\r?\n\r?\n/)
      .map((block) =>
        block
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .join('\n')
      )
      .filter((payload) => payload.length > 0)
      .map((payload) => {
        try {
          return JSON.parse(payload);
        } catch {
          return { unparsed: payload };
        }
      });
    return { json: frames.at(-1), frames };
  }
  return { json: undefined, frames: [], raw: text };
}

class Probe {
  constructor({ url, token, verbose }) {
    this.url = url;
    this.token = token;
    this.verbose = verbose;
    this.base = url.replace(/\/mcp\/?$/, '');
    this.results = [];
    this.notes = [];
    this.nextId = 1;
  }

  headers(sessionId, extra = {}) {
    return {
      Authorization: `Bearer ${this.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
      ...extra
    };
  }

  async postRaw({ body, sessionId, headers = {}, signal }) {
    const response = await fetch(this.url, {
      method: 'POST',
      headers: this.headers(sessionId, headers),
      body,
      ...(signal ? { signal } : {})
    });
    const text = await response.text();
    const parsed = parseMcpBody(response.headers.get('content-type') ?? '', text);
    return {
      status: response.status,
      headers: response.headers,
      text,
      ...parsed
    };
  }

  async rpc(method, params, { sessionId, id = this.nextId++, headers, meta } = {}) {
    const payload = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined || meta ? { params: { ...(params ?? {}), ...(meta ? { _meta: meta } : {}) } } : {})
    };
    return this.postRaw({ body: JSON.stringify(payload), sessionId, headers });
  }

  async notify(method, params, { sessionId, headers } = {}) {
    return this.postRaw({
      body: JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }),
      sessionId,
      headers
    });
  }

  async initialize({ protocolVersion = '2025-11-25', clientName = 'acode-compat-probe', token } = {}) {
    const saved = this.token;
    if (token) this.token = token;
    try {
      const response = await this.postRaw({
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: this.nextId++,
          method: 'initialize',
          params: {
            protocolVersion,
            capabilities: { roots: { listChanged: true }, sampling: {}, elicitation: {} },
            clientInfo: { name: clientName, version: '1.0.0' }
          }
        })
      });
      return {
        ...response,
        sessionId: response.headers.get('mcp-session-id') ?? undefined
      };
    } finally {
      this.token = saved;
    }
  }

  async deleteSession(sessionId, token = this.token) {
    const saved = this.token;
    this.token = token;
    try {
      const response = await fetch(this.url, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Mcp-Session-Id': sessionId
        }
      });
      return { status: response.status, text: await response.text() };
    } finally {
      this.token = saved;
    }
  }

  check(group, name, expectation, fn) {
    return async () => {
      try {
        const outcome = await fn();
        const status = outcome.skip ? 'SKIP' : outcome.ok ? 'PASS' : 'FAIL';
        this.results.push({ group, name, expectation, status, detail: outcome.detail ?? '' });
      } catch (error) {
        this.results.push({
          group,
          name,
          expectation,
          status: 'FAIL',
          detail: `threw: ${error instanceof Error ? error.message : String(error)}`
        });
      }
    };
  }

  note(text) {
    this.notes.push(text);
    if (this.verbose) process.stdout.write(`  note: ${text}\n`);
  }

  report() {
    const groups = [...new Set(this.results.map((entry) => entry.group))];
    let width = 0;
    for (const entry of this.results) width = Math.max(width, entry.name.length);

    for (const group of groups) {
      process.stdout.write(`\n${group}\n${'-'.repeat(group.length)}\n`);
      for (const entry of this.results.filter((item) => item.group === group)) {
        const mark = entry.status === 'PASS' ? 'PASS' : entry.status === 'SKIP' ? 'SKIP' : 'FAIL';
        process.stdout.write(`  [${mark}] ${entry.name.padEnd(width)}  ${entry.detail}\n`);
        if (entry.status !== 'PASS' && entry.expectation) {
          process.stdout.write(`         expected: ${entry.expectation}\n`);
        }
      }
    }

    const summary = {
      PASS: this.results.filter((entry) => entry.status === 'PASS').length,
      SKIP: this.results.filter((entry) => entry.status === 'SKIP').length,
      FAIL: this.results.filter((entry) => entry.status === 'FAIL').length
    };

    if (this.notes.length > 0) {
      process.stdout.write('\nNotes\n-----\n');
      for (const note of this.notes) process.stdout.write(`  - ${note}\n`);
    }

    process.stdout.write(
      `\nSummary: ${summary.PASS} passed, ${summary.SKIP} skipped, ${summary.FAIL} failed ` +
        `(${this.results.length} checks)\n`
    );
    return summary.FAIL === 0 ? 0 : 1;
  }
}

function summarizeCapabilities(result) {
  const capabilities = result?.capabilities ?? {};
  const present = Object.keys(capabilities);
  const absent = ['resources', 'prompts', 'completions', 'sampling', 'roots', 'elicitation'].filter(
    (name) => !present.includes(name)
  );
  return { present, absent };
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.help) {
    process.stdout.write(
      'usage: node scripts/mcp-compat-probe.mjs [--url URL] [--token TOKEN] [--client ID] [--verbose]\n'
    );
    return 0;
  }

  const url = flags.url ?? process.env.MCP_URL ?? 'http://127.0.0.1:3333/mcp';
  const clientId = flags.client ?? process.env.MCP_CLIENT_ID ?? 'opencode';
  const token =
    flags.token ??
    process.env.MCP_BEARER_TOKEN ??
    readTokenFile(resolve(process.cwd(), '.mcp-tokens.txt'), clientId);

  if (!token) {
    process.stderr.write(
      'mcp-compat-probe: no token found. Pass --token, set MCP_BEARER_TOKEN, ' +
        `or add ${clientId.toUpperCase()}_TOKEN to .mcp-tokens.txt\n`
    );
    return 1;
  }

  const probe = new Probe({ url, token, verbose: Boolean(flags.verbose) });
  process.stdout.write(`MCP compatibility probe\nEndpoint: ${url}\nClient:   ${clientId}\n`);

  let sessionId;
  let initResult;

  const checks = [];
  const add = (group, name, expectation, fn) => checks.push(probe.check(group, name, expectation, fn));
  const expectStatus = (response, expected) => {
    const list = Array.isArray(expected) ? expected : [expected];
    return list.includes(response.status);
  };

  // --- Transport / HTTP layer -------------------------------------------
  add('Transport & HTTP', 'health endpoint', 'GET /health returns 200 with status=ok', async () => {
    const response = await fetch(`${probe.base}/health`);
    const body = await response.json();
    if (response.status !== 200 || body.status !== 'ok') {
      return { ok: false, detail: `status=${response.status} body=${JSON.stringify(body)}` };
    }
    return { ok: true, detail: `service=${body.service} version=${body.version} transport=${body.transport}` };
  });

  add('Transport & HTTP', 'missing bearer token', '401 + WWW-Authenticate + OAuth-style error body', async () => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })
    });
    const body = await response.json().catch(() => ({}));
    const challenge = response.headers.get('www-authenticate') ?? '';
    return {
      ok: response.status === 401 && body.error === 'invalid_token' && challenge.includes('Bearer'),
      detail: `status=${response.status} error=${body.error ?? '-'} challenge="${challenge || '-'}"`
    };
  });

  add('Transport & HTTP', 'wrong Content-Type', '415', async () => {
    const response = await probe.postRaw({ body: '{}', headers: { 'Content-Type': 'text/plain' } });
    return { ok: response.status === 415, detail: `status=${response.status}` };
  });

  add('Transport & HTTP', 'missing SSE Accept header', '406', async () => {
    const response = await probe.postRaw({
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      headers: { Accept: 'application/json' }
    });
    return { ok: response.status === 406, detail: `status=${response.status}` };
  });

  add('Transport & HTTP', 'unsupported method PUT', '405 + Allow header', async () => {
    const response = await fetch(url, { method: 'PUT', headers: { Authorization: `Bearer ${token}` } });
    const allow = response.headers.get('allow') ?? '';
    return {
      ok: response.status === 405 && allow.includes('POST'),
      detail: `status=${response.status} allow="${allow}"`
    };
  });

  add('Transport & HTTP', 'DNS-rebinding Origin guard', 'foreign Origin rejected', async () => {
    const response = await probe.postRaw({
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      headers: { Origin: 'http://evil.example' }
    });
    return {
      ok: response.status === 403,
      detail: `status=${response.status}`
    };
  });

  add('Transport & HTTP', 'malformed JSON', 'HTTP 400 + JSON-RPC -32700', async () => {
    const response = await probe.postRaw({ body: '{"jsonrpc": "2.0", broken' });
    const error = response.json?.error;
    return {
      ok: response.status === 400 && error?.code === -32700,
      detail: `status=${response.status} code=${error?.code ?? '-'}`
    };
  });

  add('Transport & HTTP', 'invalid JSON-RPC envelope', 'error -32600 or 400', async () => {
    const response = await probe.postRaw({ body: JSON.stringify({ jsonrpc: '1.0', id: 1, method: 'ping' }) });
    return {
      ok: expectStatus(response, [200, 400]) && (response.json?.error?.code === -32600 || response.status === 400),
      detail: `status=${response.status} code=${response.json?.error?.code ?? '-'}`
    };
  });

  add('Transport & HTTP', 'JSON-RPC batch array', 'documented MCP batch behavior', async () => {
    const response = await probe.postRaw({
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', id: 2, method: 'ping' }
      ])
    });
    probe.note(
      `JSON-RPC batch -> HTTP ${response.status}` +
        (response.json?.error ? ` (code ${response.json.error.code})` : response.json ? ' (accepted)' : '')
    );
    return {
      ok: true,
      detail: `status=${response.status} ${response.json?.error ? `code=${response.json.error.code}` : 'accepted'}`
    };
  });

  // --- Lifecycle ---------------------------------------------------------
  add('Lifecycle', 'initialize', '200 + Mcp-Session-Id + serverInfo', async () => {
    const response = await probe.initialize();
    sessionId = response.sessionId;
    initResult = response.json?.result;
    const info = initResult?.serverInfo;
    const ok =
      response.status === 200 &&
      typeof sessionId === 'string' &&
      response.json?.jsonrpc === '2.0' &&
      typeof initResult?.protocolVersion === 'string' &&
      typeof info?.name === 'string';
    return {
      ok,
      detail: ok
        ? `session=${sessionId.slice(0, 8)}… protocol=${initResult.protocolVersion} server=${info.name}@${info.version}`
        : `status=${response.status} body=${response.text.slice(0, 200)}`
    };
  });

  add('Lifecycle', 'advertised capabilities', 'tools + logging; no fake capabilities', async () => {
    if (!initResult) return { ok: false, detail: 'initialize did not return a result' };
    const { present, absent } = summarizeCapabilities(initResult);
    const ok = present.includes('tools') && present.includes('logging');
    probe.note(`capabilities advertised: [${present.join(', ')}]`);
    probe.note(`capabilities not advertised: [${absent.join(', ')}]`);
    return { ok, detail: `[${present.join(', ')}]` };
  });

  add('Lifecycle', 'initialize instructions field', 'documented presence/absence', async () => {
    const hasInstructions = typeof initResult?.instructions === 'string' && initResult.instructions.length > 0;
    probe.note(`initialize.instructions ${hasInstructions ? 'is present' : 'is absent (client may show no guidance)'}`);
    return { ok: true, detail: hasInstructions ? `present (${initResult.instructions.length} chars)` : 'absent' };
  });

  add('Lifecycle', 'notifications/initialized', '200 or 202', async () => {
    if (!sessionId) return { ok: false, detail: 'no session' };
    const response = await probe.notify('notifications/initialized', undefined, { sessionId });
    return { ok: expectStatus(response, [200, 202]), detail: `status=${response.status}` };
  });

  add('Lifecycle', 'ping', 'result {}', async () => {
    if (!sessionId) return { ok: false, detail: 'no session' };
    const response = await probe.rpc('ping', undefined, { sessionId });
    const ok = response.status === 200 && response.json?.result && Object.keys(response.json.result).length === 0;
    return { ok, detail: `status=${response.status} result=${JSON.stringify(response.json?.result)}` };
  });

  const versionChecks = [];
  for (const version of PROTOCOL_VERSIONS) {
    versionChecks.push(
      probe.check('Protocol Versions', `${version}`, 'negotiates a supported version', async () => {
        const response = await probe.initialize({ protocolVersion: version });
        if (response.sessionId) {
          await probe.deleteSession(response.sessionId).catch(() => undefined);
        }
        const negotiated = response.json?.result?.protocolVersion;
        return {
          ok: response.status === 200 && typeof negotiated === 'string',
          detail: `requested=${version} negotiated=${negotiated ?? '-'}`
        };
      })
    );
  }
  add('Protocol Versions', 'unknown future version', 'falls back to latest supported', async () => {
    const response = await probe.initialize({ protocolVersion: '9999-12-31' });
    if (response.sessionId) await probe.deleteSession(response.sessionId).catch(() => undefined);
    const negotiated = response.json?.result?.protocolVersion;
    return {
      ok: response.status === 200 && typeof negotiated === 'string' && negotiated !== '9999-12-31',
      detail: `requested=9999-12-31 negotiated=${negotiated ?? '-'}`
    };
  });

  // --- Tools -------------------------------------------------------------
  let toolNames = [];
  add('Tools', 'tools/list', 'non-empty array with valid schemas', async () => {
    const response = await probe.rpc('tools/list', {}, { sessionId });
    const tools = response.json?.result?.tools;
    if (!Array.isArray(tools) || tools.length === 0) {
      return { ok: false, detail: `status=${response.status} tools=${JSON.stringify(tools)?.slice(0, 120)}` };
    }
    toolNames = tools.map((tool) => tool.name);
    const invalid = tools.filter(
      (tool) => typeof tool.name !== 'string' || typeof tool.description !== 'string' || tool.inputSchema?.type !== 'object'
    );
    return {
      ok: invalid.length === 0,
      detail: `${tools.length} tools: ${toolNames.join(', ')}${invalid.length ? ` | invalid: ${invalid.length}` : ''}`
    };
  });

  add('Tools', 'tools/list pagination cursor', 'documented cursor behavior', async () => {
    const response = await probe.rpc('tools/list', { cursor: 'not-a-real-cursor' }, { sessionId });
    const tools = response.json?.result?.tools;
    probe.note(
      `tools/list with bogus cursor -> status=${response.status} ` +
        (response.json?.error ? `error ${response.json.error.code}` : `${tools?.length ?? 0} tools, nextCursor=${response.json?.result?.nextCursor ?? 'none'}`)
    );
    return { ok: true, detail: response.json?.error ? `rejected code=${response.json.error.code}` : 'cursor ignored' };
  });

  add('Tools', 'tools/call workspace_list', 'text content with authorized workspaces', async () => {
    const response = await probe.rpc('tools/call', { name: 'workspace_list', arguments: {} }, { sessionId });
    const result = response.json?.result;
    const text = result?.content?.find((part) => part.type === 'text')?.text;
    let parsed;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = undefined;
    }
    const ok = response.status === 200 && result?.isError !== true && Array.isArray(parsed?.workspaces) && parsed.workspaces.length > 0;
    return { ok, detail: ok ? `workspaces=${JSON.stringify(parsed.workspaces)}` : `body=${JSON.stringify(response.json)?.slice(0, 200)}` };
  });

  add('Tools', 'tools/call read tool', 'workspace_read_file returns file text', async () => {
    if (!toolNames.includes('workspace_read_file')) return { ok: false, detail: 'tool not registered for this client' };
    const response = await probe.rpc(
      'tools/call',
      { name: 'workspace_read_file', arguments: { workspace: 'default', path: 'package.json', maxBytes: 4096 } },
      { sessionId }
    );
    const result = response.json?.result;
    const text = result?.content?.find((part) => part.type === 'text')?.text ?? '';
    return {
      ok: response.status === 200 && result?.isError !== true && text.includes('acode-mcp-server'),
      detail: `status=${response.status} isError=${result?.isError ?? false} bytes=${text.length}`
    };
  });

  add('Tools', 'tools/call progressToken', 'request accepted with _meta.progressToken', async () => {
    const response = await probe.rpc(
      'tools/call',
      { name: 'workspace_list', arguments: {} },
      { sessionId, meta: { progressToken: 'probe-progress-1' } }
    );
    const progressFrames = (response.frames ?? []).filter((frame) => frame?.method === 'notifications/progress');
    probe.note(
      `progressToken -> status=${response.status}, progress notifications=${progressFrames.length} ` +
        '(server-side progress is optional in MCP)'
    );
    return { ok: response.status === 200 && response.json?.result !== undefined, detail: `status=${response.status}` };
  });

  add('Tools', 'unknown tool name', 'JSON-RPC error or isError result', async () => {
    const response = await probe.rpc('tools/call', { name: 'does_not_exist', arguments: {} }, { sessionId });
    const error = response.json?.error;
    const isError = response.json?.result?.isError === true;
    return {
      ok: Boolean(error) || isError,
      detail: error ? `error code=${error.code}` : `result.isError=${isError}`
    };
  });

  add('Tools', 'invalid tool arguments', 'validation error surfaced to client', async () => {
    const response = await probe.rpc('tools/call', { name: 'workspace_list_files', arguments: {} }, { sessionId });
    const result = response.json?.result;
    const error = response.json?.error;
    return {
      ok: result?.isError === true || Boolean(error),
      detail: error ? `error code=${error.code}` : `result.isError=${result?.isError}`
    };
  });

  // --- Logging capability ------------------------------------------------
  add('Logging', 'logging/setLevel', 'accepted (200 + empty result)', async () => {
    const response = await probe.rpc('logging/setLevel', { level: 'debug' }, { sessionId });
    await probe.rpc('logging/setLevel', { level: 'info' }, { sessionId }).catch(() => undefined);
    return {
      ok: response.status === 200 && response.json?.error === undefined,
      detail: `status=${response.status} ${response.json?.error ? `code=${response.json.error.code}` : 'ok'}`
    };
  });

  add('Logging', 'logging/setLevel invalid level', 'error surfaced', async () => {
    const response = await probe.rpc('logging/setLevel', { level: 'banana' }, { sessionId });
    return {
      ok: Boolean(response.json?.error),
      detail: response.json?.error ? `error code=${response.json.error.code}` : `result=${JSON.stringify(response.json?.result)}`
    };
  });

  // --- Client -> server requests for unsupported capabilities ------------
  const unsupported = [
    ['resources/list', 'resources capability absent'],
    ['resources/templates/list', 'resources capability absent'],
    ['resources/read', 'resources capability absent'],
    ['resources/subscribe', 'resources capability absent'],
    ['prompts/list', 'prompts capability absent'],
    ['prompts/get', 'prompts capability absent'],
    ['completion/complete', 'completions capability absent'],
    ['sampling/createMessage', 'sampling is server -> client only'],
    ['roots/list', 'roots is server -> client only'],
    ['elicitation/create', 'elicitation is server -> client only'],
    ['custom/unknown_method', 'unknown method']
  ];

  for (const [method, reason] of unsupported) {
    add('Unsupported Capabilities', method, `graceful JSON-RPC rejection (${reason})`, async () => {
      const response = await probe.rpc(method, {}, { sessionId });
      const error = response.json?.error;
      return {
        ok: Number.isInteger(error?.code) && typeof error?.message === 'string',
        detail: error ? `code=${error.code} "${error.message}"` : `status=${response.status} result=${JSON.stringify(response.json?.result)}`
      };
    });
  }

  // --- Session management ------------------------------------------------
  add('Sessions', 'GET SSE stream', '200 + text/event-stream', async () => {
    if (!sessionId) return { ok: false, detail: 'no session' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'text/event-stream',
          'Mcp-Session-Id': sessionId
        },
        signal: controller.signal
      });
      const type = response.headers.get('content-type') ?? '';
      await response.body?.cancel().catch(() => undefined);
      return { ok: response.status === 200 && type.includes('text/event-stream'), detail: `status=${response.status} type=${type}` };
    } finally {
      clearTimeout(timer);
    }
  });

  add('Sessions', 'unknown session id', '404', async () => {
    const response = await probe.rpc('ping', undefined, { sessionId: '00000000-0000-4000-8000-000000000000' });
    return { ok: response.status === 404, detail: `status=${response.status}` };
  });

  add('Sessions', 'concurrent sessions', '3 independent session ids', async () => {
    const responses = await Promise.all([
      probe.initialize({ clientName: 'probe-a' }),
      probe.initialize({ clientName: 'probe-b' }),
      probe.initialize({ clientName: 'probe-c' })
    ]);
    const ids = responses.map((response) => response.sessionId).filter(Boolean);
    await Promise.all(ids.map((id) => probe.deleteSession(id).catch(() => undefined)));
    return {
      ok: ids.length === 3 && new Set(ids).size === 3,
      detail: `sessions=${ids.length} unique=${new Set(ids).size}`
    };
  });

  add('Sessions', 'cross-client session isolation', 'second client cannot reuse session', async () => {
    const otherToken = readTokenFile(resolve(process.cwd(), '.mcp-tokens.txt'), clientId === 'codex' ? 'opencode' : 'codex');
    if (!sessionId || !otherToken || otherToken === token) {
      return { ok: true, skip: true, detail: 'no second client token available' };
    }
    const response = await (async () => {
      const saved = probe.token;
      probe.token = otherToken;
      try {
        return await probe.rpc('ping', undefined, { sessionId });
      } finally {
        probe.token = saved;
      }
    })();
    return { ok: response.status === 404, detail: `status=${response.status}` };
  });

  add('Sessions', 'DELETE session', '200/204 then 404 for reused session', async () => {
    if (!sessionId) return { ok: false, detail: 'no session' };
    const deleted = await probe.deleteSession(sessionId);
    const after = await probe.rpc('ping', undefined, { sessionId });
    const ok = [200, 204].includes(deleted.status) && after.status === 404;
    if (ok) sessionId = undefined;
    return { ok, detail: `delete=${deleted.status} reuse=${after.status}` };
  });

  // Run sequentially: checks share session state.
  for (const check of checks) await check();
  for (const check of versionChecks) await check();

  // Cleanup: only delete sessions this probe created; never touch other sessions.
  if (sessionId) await probe.deleteSession(sessionId).catch(() => undefined);

  return probe.report();
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    process.stderr.write(`mcp-compat-probe: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
