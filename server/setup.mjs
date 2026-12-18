#!/usr/bin/env node
// Installs easy-browser-use for the current Windows user, says what is missing, or removes it.
//   install     the default: copy the runtime into the installed folder, register it with Chrome, Claude Code and
//               Codex, and restart what runs the old files
//   check       change nothing, and say in one line each what is missing
//   uninstall   remove the extension when it is connected, the server, the helper, every registration and every file
import { check, install, uninstall } from './install.mjs';

const USAGE = 'Usage: easy-browser-use [install | check | uninstall]';
const [command = 'install', ...rest] = process.argv.slice(2);

if (['-h', '--help', 'help'].includes(command)) { console.log(USAGE); process.exit(0); }
if (!['install', 'check', 'uninstall'].includes(command) || rest.some(a => a !== '--update' || command !== 'install')) {
  console.log(`${USAGE}\nUnknown arguments: ${process.argv.slice(2).join(' ')}`);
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
process.exit(result.ok ? 0 : 1);
