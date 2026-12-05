#!/usr/bin/env node
// env_launcher.mjs — start any MCP server with secrets loaded from a .env file,
// so API keys never have to be written into mcp_config.json.
//
// Usage in mcp_config.json:
//   "command": "node",
//   "args": ["/path/to/env_launcher.mjs", "<command>", "...args"]
//
// The .env file is read from $MCP_ENV_FILE, or ~/.mcp-secrets/.env by default.
// Variables already set in the environment (e.g. in the "env" block of
// mcp_config.json) win over the .env file.
//
// Aliases: FOO_FROM=BAR makes FOO receive the value of BAR. Useful when one
// secret is shared by servers that expect different variable names.
import { spawn } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const envPath = process.env.MCP_ENV_FILE || join(homedir(), '.mcp-secrets', '.env');
const env = { ...process.env };

if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    if (line.trimStart().startsWith('#')) continue;
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    if (!(m[1] in env)) env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}

for (const k of Object.keys(env)) {
  if (k.endsWith('_FROM') && env[env[k]] !== undefined) env[k.slice(0, -5)] = env[env[k]];
}

const [cmd, ...args] = process.argv.slice(2);
if (!cmd) {
  console.error('env_launcher: missing command. Usage: env_launcher.mjs <command> [args...]');
  process.exit(2);
}

const child = spawn(cmd, args, {
  stdio: 'inherit',
  env,
  // .cmd shims (npx.cmd, npm.cmd) need a shell on Windows
  shell: process.platform === 'win32' && /\.cmd$/i.test(cmd),
});
child.on('exit', (code) => process.exit(code ?? 1));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
