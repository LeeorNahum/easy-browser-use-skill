#!/usr/bin/env node
// The command line for install.mjs: install (the default), check and uninstall. An automatic update runs
// `install --update` from the downloaded copy. Exit code 0 means done, 1 failed, 2 a wrong argument, and 75 that
// browser calls or another setup were still running, so nothing was changed.
import { check, install, uninstall } from './install.mjs';

const HELP = `Usage: easy-browser-use [install | check | uninstall]

  install     Install or update easy-browser-use for this Windows user, the default. Copies the extension,
              server and desktop helper into %LOCALAPPDATA%\\easy-browser-use\\app, connects Chrome to the
              server, and registers the tools in Claude Code and Codex when they are on PATH. Run it again to
              update to the version it runs from.
  check       Change nothing, and name what is missing, one line each.
  uninstall   Remove the extension when it is connected, the server, the desktop helper, every registration
              and %LOCALAPPDATA%\\easy-browser-use.

Install and uninstall first let running browser calls finish. When they keep running, nothing changes and
the command says to run it again.`;

const args = process.argv.slice(2);
const [command = 'install', ...rest] = args;

if (['-h', '--help', 'help'].includes(command)) { console.log(HELP); process.exit(0); }
const unknown = !['install', 'check', 'uninstall'].includes(command) ? [command, ...rest]
  : rest.filter(a => !(a === '--update' && command === 'install'));
if (unknown.length) {
  console.log(`Unknown ${unknown.length === 1 ? 'argument' : 'arguments'}: ${unknown.join(' ')}. Run easy-browser-use --help for the commands.`);
  process.exit(2);
}
if (process.platform !== 'win32') {
  console.log('Easy Browser Use runs on Windows. Run this on the Windows computer that runs Chrome.');
  process.exit(1);
}

const result = command === 'install' ? await install({ update: rest.includes('--update') })
  : command === 'check' ? await check()
  : await uninstall();
// An automatic update writes to update.log, where each run is dated
const stamp = rest.includes('--update') ? `${new Date().toISOString()} ` : '';
console.log(result.report.map(line => stamp + line).join('\n'));
process.exit(result.ok ? 0 : result.deferred ? 75 : 1);
