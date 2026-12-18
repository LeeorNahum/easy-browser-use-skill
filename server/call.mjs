// One tool call from the command line, for an agent whose session cannot load the tools, such as a session that began
// before the install. It runs the installed adapter over stdio, as a harness does, makes the one call and prints what
// an agent would read. Each run is a session of its own.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { adapterPath } from './install.mjs';
import { schemaOf, toolList } from './tools.mjs';

// The adapter answers initialize at once and every call within its own limit, at most 150 s for a transfer, so these
// only catch an adapter that stopped answering
const START_MS = 15000;
const CALL_MS = 180000;

export async function callTool(tool, args) {
  if (!existsSync(adapterPath)) return { ok: false, text: `easy-browser-use is not installed in ${adapterPath.replace(/\\server\\adapter\.mjs$/i, '')}. Run the install first.` };
  let child;
  try {
    child = spawn(process.execPath, [adapterPath], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  } catch (error) {
    return { ok: false, text: `The easy-browser-use adapter did not start: ${error.message}` };
  }
  const answers = new Map();
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      answers.get(message.id)?.(message);
    }
  });
  const ended = new Promise(resolve => {
    child.once('error', error => resolve({ failed: `The easy-browser-use adapter did not start: ${error.message}` }));
    child.once('exit', () => resolve({ failed: 'The easy-browser-use adapter stopped before it answered. Run check.' }));
  });
  const request = (id, method, params, ms, what) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    let timer;
    const late = new Promise(resolve => { timer = setTimeout(() => resolve({ failed: `The easy-browser-use adapter did not answer ${what} within ${ms / 1000} s. Run check.` }), ms); });
    return Promise.race([new Promise(resolve => answers.set(id, resolve)), ended, late]).finally(() => clearTimeout(timer));
  };
  try {
    const start = await request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'command line', version: '1' } }, START_MS, 'its start');
    if (start.failed) return { ok: false, text: start.failed };
    if (start.error || !start.result) return { ok: false, text: `The easy-browser-use adapter refused to start: ${start.error?.message ?? 'no answer'}. Run check.` };
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const answer = await request(2, 'tools/call', { name: tool, arguments: args }, CALL_MS, tool);
    if (answer.failed) return { ok: false, text: answer.failed };
    if (answer.error) return { ok: false, text: answer.error.message ?? 'The call was refused.' };
    const text = (answer.result?.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n');
    if (!answer.result || !text) return { ok: false, text: `The easy-browser-use adapter answered ${tool} with nothing readable. Run check.` };
    return { ok: !answer.result.isError, text };
  } finally {
    child.stdin.end();
    setTimeout(() => child.kill(), 2000).unref();
  }
}

// What a shell-only agent needs in place of a tool list: each tool's name, what it does, and its arguments
export function toolCatalog() {
  return toolList().map(t => {
    const props = t.inputSchema.properties ?? {};
    const required = new Set(t.inputSchema.required ?? []);
    const args = Object.entries(props).map(([name, s]) => `    ${name}${required.has(name) ? '' : ' (optional)'}: ${typeLabel(s)}${s.description ? '. ' + s.description : ''}`);
    return [`${t.name}: ${t.description}`, ...args].join('\n');
  }).join('\n\n');
}

const typeLabel = s => s.enum ? `one of ${s.enum.join(', ')}` : s.type === 'array' ? (s.items?.type === 'string' ? 'a list, by repeating the name' : 'only through a JSON file, @path') : s.type === 'integer' ? 'a whole number' : s.type === 'boolean' ? 'true or false' : 'text';

// The arguments of a call. name=value pairs, each read as the type the tool declares: text stays text, true or false
// for a switch, a whole number where one is asked for, and a list by repeating its name (name=a name=b). Arguments that
// need more, such as fill's fields, come from a JSON file given as @path. Returns { args } or { problem }.
export function argumentsOf(tool, pairs) {
  const schema = schemaOf(tool);
  if (!schema) return { problem: `There is no tool named ${tool}. Run call with no tool for the list.` };
  if (pairs.length === 1 && pairs[0].startsWith('@')) {
    let value;
    try { value = JSON.parse(readFileSync(pairs[0].slice(1), 'utf8').replace(/^\uFEFF/, '')); } catch (error) { return { problem: `Could not read the arguments from ${pairs[0].slice(1)}: ${error.message}` }; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { problem: `${pairs[0].slice(1)} must hold one JSON object of arguments.` };
    return { args: value };
  }
  const args = {};
  for (const pair of pairs) {
    const at = pair.indexOf('=');
    if (at < 1) return { problem: `${pair} is not name=value.` };
    const name = pair.slice(0, at);
    const raw = pair.slice(at + 1);
    const declared = schema.args[name];
    if (!declared) return { problem: `${tool} has no argument named ${name}. Its arguments: ${Object.keys(schema.args).join(', ') || 'none'}.` };
    if (declared.type === 'array') {
      if (declared.items?.type !== 'string') return { problem: `${name} needs a JSON file: put all the arguments in one JSON object in a file and pass @path.` };
      (args[name] ??= []).push(raw);
      continue;
    }
    if (name in args) return { problem: `${name} is given twice.` };
    if (declared.type === 'boolean') {
      if (!/^(true|false)$/i.test(raw)) return { problem: `${name} takes true or false, not ${raw}.` };
      args[name] = raw.toLowerCase() === 'true';
    } else if (declared.type === 'integer') {
      if (!/^-?\d+$/.test(raw)) return { problem: `${name} takes a whole number, not ${raw}.` };
      args[name] = Number(raw);
    } else if (declared.type === 'string' || !declared.type) {
      if (declared.enum && !declared.enum.includes(raw)) return { problem: `${name} takes one of ${declared.enum.join(', ')}, not ${raw}.` };
      args[name] = raw;
    } else {
      return { problem: `${name} needs a JSON file: put all the arguments in one JSON object in a file and pass @path.` };
    }
  }
  return { args };
}
