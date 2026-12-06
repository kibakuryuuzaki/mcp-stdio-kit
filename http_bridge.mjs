#!/usr/bin/env node
// http_bridge.mjs — expose a remote Streamable HTTP MCP server as a local stdio
// MCP server. For clients that only speak stdio, or that drop the session when
// the remote server restarts.
//
// What it does:
//   - forwards each JSON-RPC line from stdin to the remote endpoint (POST);
//   - accepts JSON and SSE (text/event-stream) responses, multi-line events included;
//   - keeps the mcp-session-id and MCP-Protocol-Version headers between calls;
//   - if the remote session expires (HTTP 404), re-initializes with the client's
//     own initialize params and retries the request once;
//   - every request with an id always gets exactly one answer: the server's, or a
//     JSON-RPC error (-32603) on HTTP errors, timeouts, dropped connections or
//     an empty/unparseable body. Nothing hangs.
//
// Config (environment, or a .env loaded by env_launcher.mjs):
//   MCP_BRIDGE_URL      remote endpoint, e.g. https://example.com/mcp   (required)
//   MCP_BRIDGE_TOKEN    optional; sent as ?token=... unless MCP_BRIDGE_AUTH=bearer
//   MCP_BRIDGE_AUTH     "query" (default) or "bearer" (Authorization: Bearer <token>)
//   MCP_BRIDGE_TIMEOUT  per-request timeout in seconds (default 120)
import { createInterface } from 'node:readline';

const BASE = process.env.MCP_BRIDGE_URL;
const TOKEN = process.env.MCP_BRIDGE_TOKEN || '';
const AUTH = (process.env.MCP_BRIDGE_AUTH || 'query').toLowerCase();
const TIMEOUT_MS = (Number(process.env.MCP_BRIDGE_TIMEOUT) || 120) * 1000;
const DEFAULT_PROTOCOL = '2025-03-26';
// Methods with no side effects: safe to replay after a dropped connection.
const SAFE_TO_RETRY = new Set(['ping', 'tools/list', 'resources/list', 'resources/templates/list', 'prompts/list']);

if (!BASE) {
  console.error('http_bridge: set MCP_BRIDGE_URL to the remote MCP endpoint');
  process.exit(2);
}

function endpoint() {
  if (!TOKEN || AUTH === 'bearer') return BASE;
  const u = new URL(BASE);
  u.searchParams.set('token', TOKEN);
  return u.toString();
}

let sessionId = null;
let protocolVersion = null; // negotiated in initialize, sent on every later POST
let clientInit = null; // the client's own initialize, reused when we re-initialize

/** Parses an SSE body into JSON-RPC messages: events are split by blank lines,
 *  and all data: lines of one event are joined with \n (per the SSE spec). */
function parseSse(raw) {
  const out = [];
  for (const chunk of raw.split(/\r?\n\r?\n/)) {
    const data = [];
    for (const line of chunk.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue; // empty line or comment/keep-alive
      const i = line.indexOf(':');
      if ((i < 0 ? line : line.slice(0, i)) !== 'data') continue;
      let v = i < 0 ? '' : line.slice(i + 1);
      if (v.startsWith(' ')) v = v.slice(1); // exactly one optional space
      data.push(v);
    }
    if (!data.length) continue;
    try { out.push(JSON.parse(data.join('\n'))); } catch { /* not JSON: skip this event */ }
  }
  return out;
}

/** Flattens a response (object, array, or array of batches) into single messages. */
function flatten(resp) {
  return (Array.isArray(resp) ? resp : [resp])
    .flatMap((m) => (Array.isArray(m) ? m : [m]))
    .filter((m) => m && typeof m === 'object');
}

/** POSTs one message. Returns the list of JSON-RPC messages in the reply (may be empty).
 *  Throws on HTTP errors, timeouts and network failures. */
async function forwardRpc(msg, retry = true) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  const sentSession = sessionId;
  if (sentSession) headers['mcp-session-id'] = sentSession;
  if (sentSession && protocolVersion) headers['MCP-Protocol-Version'] = protocolVersion;
  if (TOKEN && AUTH === 'bearer') headers.Authorization = `Bearer ${TOKEN}`;

  let res;
  try {
    res = await fetch(endpoint(), {
      method: 'POST', headers, body: JSON.stringify(msg), signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    sessionId = null; // the connection dropped: assume the session is gone too
    throw new Error(err?.name === 'TimeoutError' ? `no answer in ${TIMEOUT_MS / 1000}s` : `connection failed: ${err?.cause?.code || err?.message || err}`);
  }

  if (res.status === 404 && sentSession && retry) {
    // Remote session expired (server restarted): open a new one and replay once.
    await res.body?.cancel();
    sessionId = null;
    if (!(await initRemoteSession())) throw new Error('session expired and re-initialize failed');
    return forwardRpc(msg, false);
  }

  let raw;
  try {
    raw = await res.text();
  } catch (err) {
    sessionId = null;
    throw new Error(err?.name === 'TimeoutError' ? `response stream still open after ${TIMEOUT_MS / 1000}s` : `response stream broke: ${err?.message || err}`);
  }

  if (!res.ok) {
    // A JSON-RPC error in the body is a real answer; anything else becomes an error.
    try {
      const parsed = JSON.parse(raw);
      if (parsed && (parsed.jsonrpc || Array.isArray(parsed))) return flatten(parsed);
    } catch { /* not JSON */ }
    throw new Error(`HTTP ${res.status}: ${raw.trim().slice(0, 200) || res.statusText}`);
  }

  // Only a successful response may set the session.
  const newSid = res.headers.get('mcp-session-id');
  if (newSid) sessionId = newSid;

  if (!raw.trim()) return [];
  if ((res.headers.get('content-type') || '').includes('text/event-stream')) return flatten(parseSse(raw));
  try { return flatten(JSON.parse(raw)); } catch { throw new Error(`invalid JSON from server: ${raw.slice(0, 200)}`); }
}

/** Opens a new remote session with the client's own initialize params.
 *  Returns true only if the server answered initialize without error and gave a session. */
async function initRemoteSession() {
  const init = clientInit ?? {
    jsonrpc: '2.0', method: 'initialize',
    params: { protocolVersion: DEFAULT_PROTOCOL, capabilities: {}, clientInfo: { name: 'mcp-stdio-http-bridge', version: '2.0.0' } },
  };
  sessionId = null;
  let reply;
  try {
    reply = (await forwardRpc({ ...init, id: '__bridge_init__' }, false)).find((m) => m.id === '__bridge_init__');
  } catch {
    sessionId = null;
    return false;
  }
  if (!reply || reply.error) { sessionId = null; return false; }
  protocolVersion = reply.result?.protocolVersion || init.params?.protocolVersion || DEFAULT_PROTOCOL;
  try {
    await forwardRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, false);
  } catch {
    sessionId = null;
    return false;
  }
  return true;
}

const write = (obj) => {
  try { process.stdout.write(JSON.stringify(obj) + '\n'); } catch { /* stdout closed */ }
};
const fail = (id, message) => write({ jsonrpc: '2.0', id, error: { code: -32603, message } });

async function handle(msg) {
  const ids = (Array.isArray(msg) ? msg : [msg]).map((m) => m?.id).filter((id) => id !== undefined);
  const isInit = !Array.isArray(msg) && msg.method === 'initialize';
  try {
    if (isInit) {
      clientInit = msg;
      sessionId = null;
    } else if (!sessionId && !(await initRemoteSession())) {
      throw new Error('remote initialize failed');
    }

    let list;
    try {
      list = await forwardRpc(msg);
    } catch (err) {
      // After a dropped connection, replay once only if it can't cause a side effect.
      if (!Array.isArray(msg) && SAFE_TO_RETRY.has(msg.method) && !sessionId && (await initRemoteSession())) list = await forwardRpc(msg);
      else throw err;
    }

    if (isInit) {
      const reply = list.find((m) => m.id === msg.id);
      if (reply?.result?.protocolVersion) protocolVersion = reply.result.protocolVersion;
    }
    for (const m of list) write(m);
    for (const id of ids) {
      if (!list.some((m) => m.id === id)) fail(id, 'server ended the response without an answer for this request');
    }
  } catch (err) {
    for (const id of ids) fail(id, String(err?.message || err));
  }
}

const rl = createInterface({ input: process.stdin, terminal: false });
let queue = Promise.resolve();

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch {
    write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
    return;
  }
  // One message at a time; a failure never breaks the chain for later lines.
  queue = queue.then(() => handle(msg)).catch(() => {});
});
