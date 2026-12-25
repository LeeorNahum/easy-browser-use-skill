// Plays the claude and codex commands for the install tests: mcp get, add and remove. Claude Code's registrations live in
// a JSON file, and Codex's in CODEX_HOME's config.toml, written the way codex writes a server's table. Without both
// test variables it refuses, so it can never touch a real configuration.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [tool, group, action, ...args] = process.argv.slice(2);
const storeFile = process.env.EBU_FAKE_CLI_STORE;
if (!storeFile || (tool === 'codex' && !process.env.CODEX_HOME)) { console.error('fake cli: test variables missing'); process.exit(9); }
const store = existsSync(storeFile) ? JSON.parse(readFileSync(storeFile, 'utf8')) : { claude: {}, calls: [] };
store.calls.push([tool, group, action, ...args]);
const save = () => writeFileSync(storeFile, JSON.stringify(store, null, 2));
const done = (code, text = '') => { save(); if (text) (code ? console.error : console.log)(text); process.exit(code); };
if (group !== 'mcp') done(2, `unknown command ${group}`);
// A test's harness command that fails whatever it is asked
if (process.env.EBU_FAKE_CLI_FAIL === tool) done(1, `${tool} failed`);

if (tool === 'claude') {
  const name = args.filter(a => !a.startsWith('-') && a !== 'user')[0];
  const server = store.claude[name];
  if (action === 'get') {
    if (!server) done(1, `No MCP server named "${name}".`);
    done(0, `${name}:\n  Scope: User config (available in all your projects)\n  Type: stdio\n  Command: ${server.command}\n  Args: ${server.args.join(' ')}\n`);
  }
  if (action === 'add') {
    const at = args.indexOf('--');
    if (server) done(1, `MCP server ${name} already exists in user config`);
    store.claude[name] = { command: args[at + 1], args: args.slice(at + 2) };
    done(0, `Added stdio MCP server ${name}`);
  }
  if (action === 'remove') {
    // A test's agent session that starts the server while the uninstall runs
    if (process.env.EBU_FAKE_CLI_ON_REMOVE) spawnSync(process.execPath, JSON.parse(process.env.EBU_FAKE_CLI_ON_REMOVE), { stdio: 'ignore', timeout: 20000 });
    if (!server) done(1, `No user-scoped MCP server found with name: ${name}`);
    delete store.claude[name];
    done(0, `Removed MCP server ${name}`);
  }
}

if (tool === 'codex') {
  const file = join(process.env.CODEX_HOME, 'config.toml');
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const name = args[0];
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex(l => l.trim() === `[mcp_servers.${name}]`);
  let end = start + 1;
  while (start >= 0 && end < lines.length && !lines[end].trim().startsWith('[')) end++;
  if (action === 'get') {
    if (start < 0) done(1, `Error: No MCP server named '${name}' found.`);
    const body = lines.slice(start + 1, end).join('\n');
    const command = /^command = ["'](.*)["']$/m.exec(body)?.[1];
    const list = /^args = \[(.*)\]$/m.exec(body)?.[1] ?? '';
    done(0, JSON.stringify({ name, enabled: true, transport: { type: 'stdio', command, args: [...list.matchAll(/["']([^"']*)["']/g)].map(m => m[1]) } }));
  }
  if (action === 'add') {
    const at = args.indexOf('--');
    const table = [`[mcp_servers.${name}]`, `command = "${args[at + 1]}"`, `args = [${args.slice(at + 2).map(a => `'${a}'`).join(', ')}]`];
    // codex replaces the whole table, with no line it did not write itself
    if (start >= 0) lines.splice(start, end - start, ...table, '');
    else lines.push(...(lines.at(-1) === '' ? [] : ['']), ...table, '');
    writeFileSync(file, lines.join(eol));
    done(0, `Added global MCP server '${name}'.`);
  }
  if (action === 'remove') {
    if (start < 0) done(0, `No MCP server named '${name}' found.`);
    lines.splice(start, end - start);
    writeFileSync(file, lines.join(eol));
    done(0, `Removed global MCP server '${name}'.`);
  }
}
done(2, `unknown command ${action}`);
