#!/usr/bin/env node
// http_bridge.mjs — expose a remote Streamable HTTP MCP server as a local stdio
// MCP server. For clients that only speak stdio, or that drop the session when
// the remote server restarts.
//
// What it does:
//   - forwards each JSON-RPC line from stdin to the remote endpoint (POST);
//   - accepts both JSON and SSE (text/event-stream) responses;
//   - keeps the mcp-session-id header between calls;
//   - if the remote session expires (HTTP 404), re-initializes and retries once.
//
// Config (environment, or a .env loaded by env_launcher.mjs):
//   MCP_BRIDGE_URL     remote endpoint, e.g. https://example.com/mcp   (required)
//   MCP_BRIDGE_TOKEN   optional; sent as ?token=... unless MCP_BRIDGE_AUTH=bearer
//   MCP_BRIDGE_AUTH    "query" (default) or "bearer" (Authorization: Bearer <token>)
import { createInterface } from 'node:readline';

const BASE = process.env.MCP_BRIDGE_URL;
const TOKEN = process.env.MCP_BRIDGE_TOKEN || '';
const AUTH = (process.env.MCP_BRIDGE_AUTH || 'query').toLowerCase();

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

async function forwardRpc(msg, retry = true) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  if (TOKEN && AUTH === 'bearer') headers.Authorization = `Bearer ${TOKEN}`;

  const res = await fetch(endpoint(), { method: 'POST', headers, body: JSON.stringify(msg) });

  const newSid = res.headers.get('mcp-session-id');
  if (newSid) sessionId = newSid;

  if (res.status === 404 && sessionId && retry) {
    // Remote session expired (server restarted): start a new one transparently.
    sessionId = null;
    await initRemoteSession();
    return forwardRpc(msg, false);
  }

  const ct = res.headers.get('content-type') || '';
  const raw = await res.text();
  if (!raw.trim()) return null;

  if (ct.includes('text/event-stream')) {
    const responses = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data) continue;
      try { responses.push(JSON.parse(data)); } catch { /* ignore keep-alives */ }
    }
    if (responses.length === 0) return null;
    return responses.length === 1 ? responses[0] : responses;
  }

  try { return JSON.parse(raw); } catch { return null; }
}

async function initRemoteSession() {
  await forwardRpc({
    jsonrpc: '2.0',
    id: '__bridge_init__',
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'mcp-stdio-http-bridge', version: '1.0.0' },
    },
  }, false);
  await forwardRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, false);
}

const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

const rl = createInterface({ input: process.stdin, terminal: false });
let queue = Promise.resolve();

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  queue = queue.then(async () => {
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    try {
      if (msg.method === 'initialize') sessionId = null;
      else if (!sessionId) await initRemoteSession();

      const resp = await forwardRpc(msg);
      if (resp !== null && msg.id !== undefined) {
        for (const r of Array.isArray(resp) ? resp : [resp]) write(r);
      }
    } catch (err) {
      if (msg && msg.id !== undefined) {
        write({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(err?.message || err) } });
      }
    }
  });
});
