# mcp-stdio-kit

Small, dependency-free helpers for running [MCP](https://modelcontextprotocol.io) servers from desktop AI clients (Claude Desktop, Claude Code, Antigravity, Cursor, Grok Build and others) without putting secrets in config files.

| File | What it does | Needs |
|---|---|---|
| `env_launcher.mjs` | Starts any MCP server with variables loaded from a `.env` file, so API keys stay out of `mcp_config.json`. Supports aliases (`FOO_FROM=BAR`). | Node 18+ |
| `http_bridge.mjs` | Turns a remote **Streamable HTTP** MCP server into a local **stdio** one. Parses JSON and SSE (multi-line events included), keeps the session and protocol-version headers, re-initializes with the client's own params when the remote server restarts, and guarantees every request gets an answer: never a silent hang. | Node 18+ |
| `n8n_mcp.py` | stdio MCP server for the [n8n](https://n8n.io) public API: list/inspect workflows, turn them on or off, read executions. | Python 3.8+, standard library only |

## Why

- **Secrets:** most clients want API keys inline in their JSON config, which tends to end up in backups, sync folders and git. `env_launcher.mjs` reads them from one file outside all of that.
- **Remote servers:** some clients only speak stdio, and many drop the connection for good when a self-hosted server restarts. `http_bridge.mjs` sits in between and recovers the session without the client noticing.
- **n8n:** a single file you can read in five minutes, with nothing to install.

## Setup

1. Put your secrets in `~/.mcp-secrets/.env` (or point `MCP_ENV_FILE` somewhere else):

   ```env
   N8N_URL=https://n8n.example.com
   N8N_API_KEY=your-n8n-api-key
   REMOTE_MCP_TOKEN=your-token
   ```

2. Add the servers to your client's config. See [`mcp_config.example.json`](mcp_config.example.json):

   ```json
   {
     "mcpServers": {
       "n8n": {
         "command": "node",
         "args": ["/path/to/env_launcher.mjs", "python", "/path/to/n8n_mcp.py"]
       },
       "my-remote-server": {
         "command": "node",
         "args": ["/path/to/env_launcher.mjs", "node", "/path/to/http_bridge.mjs"],
         "env": {
           "MCP_BRIDGE_URL": "https://example.com/mcp",
           "MCP_BRIDGE_TOKEN_FROM": "REMOTE_MCP_TOKEN"
         }
       }
     }
   }
   ```

3. Restart the client.

## Configuration

### env_launcher.mjs

| Variable | Default | Meaning |
|---|---|---|
| `MCP_ENV_FILE` | `~/.mcp-secrets/.env` | The `.env` file to load |
| `X_FROM=Y` | — | Alias: `X` gets the value of `Y` |

Variables already set (e.g. in the client's `env` block) are never overwritten by the file.

### http_bridge.mjs

| Variable | Default | Meaning |
|---|---|---|
| `MCP_BRIDGE_URL` | — (required) | Remote Streamable HTTP endpoint |
| `MCP_BRIDGE_TOKEN` | — | Optional auth token |
| `MCP_BRIDGE_AUTH` | `query` | `query` sends `?token=…`; `bearer` sends `Authorization: Bearer …` |
| `MCP_BRIDGE_TIMEOUT` | `120` | Seconds before a request without an answer is failed |

How it fails, on purpose:

| Situation | What the client gets |
|---|---|
| Remote session expired (HTTP 404) | New session with the client's own `initialize` params, request replayed once |
| HTTP 4xx/5xx, timeout, empty or invalid body | A JSON-RPC error (`-32603`) for that request id; the queue keeps going |
| Server sends a JSON-RPC error with a 4xx | That error, as is |
| SSE stream ends without the answer (e.g. only progress) | The notifications, then a `-32603` for the request |
| Connection dropped | Read-only methods (`ping`, `*/list`) are replayed once; `tools/call` is never run twice |

**Known limitation:** the bridge only POSTs. It does not open the optional GET stream, so messages the server sends on its own (e.g. `notifications/tools/list_changed`, sampling, elicitation) don't reach the client, and progress notifications arrive together with the final answer.

### n8n_mcp.py

| Variable | Default | Meaning |
|---|---|---|
| `N8N_URL` | — (required) | Base URL of your n8n instance |
| `N8N_API_KEY` | — (required) | n8n API key (Settings → n8n API) |
| `N8N_INSECURE_TLS` | off | Set to `1` only for a self-signed certificate on a host you control |

## Quick test

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
              '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' | python n8n_mcp.py
```

## Credits

The failure handling above came out of a code review run with Grok (xAI) in December 2026.

## License

[MIT](LICENSE)
