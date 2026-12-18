#!/usr/bin/env node
// The command line for install.mjs: install (the default), check and uninstall, and call for one tool call. An automatic update runs
// `install --update` from the downloaded copy. Exit codes: 0 done, 1 failed, 2 a wrong argument, 3 uninstalled with
// Easy Browser Use possibly still listed in Chrome for a person to remove, and 75 that browser calls or another setup
// were still running, so nothing was changed.
import { fileURLToPath } from 'node:url';
import { argumentsOf, callTool, toolCatalog } from './call.mjs';
import { check, install, uninstall } from './install.mjs';

// How this was run, so every command it names can be run the same way: through npx, which sets npm_command, or with
// node and this file
const invocation = process.env.npm_command === 'exec'
  ? 'npx --yes github:LeeorNahum/easy-browser-use-skill'
  : `node "${fileURLToPath(import.meta.url)}"`;

const HELP = `Usage: ${invocation} [install | check | uninstall | call [<tool> name=value ... | <tool> --json file]]

  install     Install or update easy-browser-use for this Windows user, the default. Copies the extension,
              server and desktop helper into %LOCALAPPDATA%\\easy-browser-use\\app, connects Chrome to the
              server, and registers the tools in Claude Code and Codex when they are on PATH. Run it again to
              update to the version it runs from.
  check       Change nothing, and name what is missing, one line each.
  uninstall   Remove the extension when it is connected, the server, the desktop helper, every registration
              and %LOCALAPPDATA%\\easy-browser-use.
  call        Make one tool call and print its result, for a session that cannot load the tools yet, such as
              one that began before the install. With no tool, it lists the tools and their arguments. Give each
              argument as name=value, for example
              ${invocation} call open_tab url=https://example.com/
              Switches take true or false, and a list repeats its name, as in paths=C:\\a.txt paths=C:\\b.txt.
              For fill's fields, put all the arguments in one JSON object in a file and pass --json and its path.
              Each call is a session of its own. Exit code 0 means the tool succeeded, 1 that it reported a
              problem, and 2 that the arguments were wrong.

Install and uninstall first let running browser calls finish. When they keep running, nothing changes and
the command says to run it again.

Exit codes: 0 done, 1 failed (the report says what to do), 2 a wrong argument, 3 uninstalled with Easy
Browser Use possibly still listed in chrome://extensions, where a person removes it, and 75 nothing changed
because browser calls or another install or uninstall were still running, so run it again shortly.`;

const args = process.argv.slice(2);
const [command = 'install', ...rest] = args;

if (['-h', '--help', 'help'].includes(command)) { console.log(HELP); process.exit(0); }
if (command === 'call') {
  const [tool, ...pairs] = rest;
  if (!tool) { console.log(toolCatalog()); process.exit(0); }
  const { args: callArgs, problem } = argumentsOf(tool, pairs);
  if (problem) {
    console.log(`${problem} Run ${invocation} --help for how call takes arguments.`);
    process.exit(2);
  }
  const { ok, text } = await callTool(tool, callArgs);
  console.log(text);
  process.exit(ok ? 0 : 1);
}
const unknown = !['install', 'check', 'uninstall'].includes(command) ? [command, ...rest]
  : rest.filter(a => !(a === '--update' && command === 'install'));
if (unknown.length) {
  console.log(`Unknown ${unknown.length === 1 ? 'argument' : 'arguments'}: ${unknown.join(' ')}. Run ${invocation} --help for the commands.`);
  process.exit(2);
}
if (process.platform !== 'win32') {
  console.log('Easy Browser Use runs on Windows. Run this on the Windows computer that runs Chrome.');
  process.exit(1);
}

const result = command === 'install' ? await install({ update: rest.includes('--update') })
  : command === 'check' ? await check({ installCommand: `${invocation} install` })
  : await uninstall();
// An automatic update writes to update.log, where each run is dated
const stamp = rest.includes('--update') ? `${new Date().toISOString()} ` : '';
console.log(result.report.map(line => stamp + line).join('\n'));
process.exit(result.ok ? 0 : result.deferred ? 75 : result.extensionLeft ? 3 : 1);
