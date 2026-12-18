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
      if (message && typeof message === 'object') answers.get(message.id)?.(message);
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
    if (!start || typeof start !== 'object' || start.error || !start.result) return { ok: false, text: `The easy-browser-use adapter refused to start: ${start.error?.message ?? 'no answer'}. Run check.` };
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const answer = await request(2, 'tools/call', { name: tool, arguments: args }, CALL_MS, tool);
    if (answer.failed) return { ok: false, text: answer.failed };
    if (answer.error) return { ok: false, text: String(answer.error.message ?? 'The call was refused.') };
    const content = Array.isArray(answer.result?.content) ? answer.result.content : [];
    const text = content.filter(c => c && c.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n');
    if (!text) return { ok: false, text: `The easy-browser-use adapter answered ${tool} with nothing readable. Run check.` };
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

const typeLabel = s => s.enum ? `one of ${s.enum.join(', ')}` : s.type === 'array' ? (s.items?.type === 'string' ? 'a list, by repeating the name' : 'only through a JSON file, --json path') : s.type === 'integer' ? 'a whole number' : s.type === 'boolean' ? 'true or false' : 'text';

// Whether a value fits what the tool declares for that argument. Undefined when it fits, otherwise the problem.
function misfit(name, value, declared) {
  const { type } = declared;
  if (type === 'boolean') return typeof value === 'boolean' ? undefined : `${name} takes true or false.`;
  if (type === 'integer') return Number.isInteger(value) ? undefined : `${name} takes a whole number.`;
  if (type === 'array') {
    if (!Array.isArray(value) || !value.length) return `${name} takes a list.`;
    if (declared.items?.type === 'string') return value.every(v => typeof v === 'string') ? undefined : `${name} takes a list of text.`;
    // A list of objects is checked against the item's own fields, every required one present and nothing else
    const item = declared.items ?? {};
    for (const entry of value) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return `${name} takes a list of objects.`;
      for (const key of item.required ?? []) if (!Object.hasOwn(entry, key)) return `Each item of ${name} needs ${key}.`;
      for (const [key, v] of Object.entries(entry)) {
        const field = Object.hasOwn(item.properties ?? {}, key) ? item.properties[key] : undefined;
        if (!field) return `An item of ${name} has ${key}, which it does not take.`;
        const types = [].concat(field.type ?? 'string');
        if (typeof v === 'number' && !Number.isFinite(v)) return `${key} in ${name} takes a finite number.`;
        const kind = typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v;
        if (!types.includes(kind) && !(kind === 'integer' && types.includes('number'))) return `${key} in ${name} takes ${types.join(' or ')}.`;
      }
    }
    return undefined;
  }
  if (typeof value !== 'string') return `${name} takes text.`;
  if (declared.enum && !declared.enum.includes(value)) return `${name} takes one of ${declared.enum.join(', ')}.`;
  return undefined;
}

// A JSON file as Windows tools write it: UTF-8 with or without a byte order mark, or UTF-16 with one, which Windows
// PowerShell 5.1 writes by default
function readJsonFile(path) {
  const bytes = readFileSync(path);
  const text = bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.subarray(2).toString('utf16le')
    : bytes[0] === 0xfe && bytes[1] === 0xff ? Buffer.from(bytes.subarray(2)).swap16().toString('utf16le')
    : bytes.toString('utf8').replace(/^\uFEFF/, '');
  return JSON.parse(text);
}

// The arguments of a call. name=value pairs, each read as the type the tool declares: text stays text, true or false
// for a switch, a whole number where one is asked for, and a list by repeating its name (name=a name=b). Arguments that
// need more, such as fill's fields, come from a JSON file given as --json path. Either way every argument must be one
// the tool has and fit its type. Returns { args } or { problem }.
export function argumentsOf(tool, pairs) {
  const schema = Object.hasOwn(Object.fromEntries(toolList().map(t => [t.name, 1])), tool) ? schemaOf(tool) : undefined;
  if (!schema) return { problem: `There is no tool named ${tool}. Run call with no tool for the list.` };
  let args = {};
  if (pairs[0] === '--json') {
    if (pairs.length !== 2) return { problem: '--json takes one file path and nothing else.' };
    try { args = readJsonFile(pairs[1]); } catch (error) { return { problem: `Could not read the arguments from ${pairs[1]}: ${error.message}` }; }
    if (!args || typeof args !== 'object' || Array.isArray(args)) return { problem: `${pairs[1]} must hold one JSON object of arguments.` };
  } else {
    for (const pair of pairs) {
      const at = pair.indexOf('=');
      if (at < 1) return { problem: `${pair} is not name=value.` };
      const name = pair.slice(0, at);
      const raw = pair.slice(at + 1);
      const declared = Object.hasOwn(schema.args, name) ? schema.args[name] : undefined;
      if (!declared) break; // reported below with the rest
      if (declared.type === 'array') {
        if (declared.items?.type !== 'string') return { problem: `${name} needs a JSON file: put all the arguments in one JSON object in a file and pass --json and its path.` };
        (args[name] ??= []).push(raw);
        continue;
      }
      if (Object.hasOwn(args, name)) return { problem: `${name} is given twice.` };
      args[name] = declared.type === 'boolean' && /^(true|false)$/i.test(raw) ? raw.toLowerCase() === 'true'
        : declared.type === 'integer' && /^-?\d+$/.test(raw) ? Number(raw)
        : raw;
    }
    for (const pair of pairs) {
      const name = pair.slice(0, pair.indexOf('='));
      if (!Object.hasOwn(schema.args, name)) return { problem: `${tool} has no argument named ${name}. Its arguments: ${Object.keys(schema.args).join(', ') || 'none'}.` };
    }
  }
  for (const [name, value] of Object.entries(args)) {
    const declared = Object.hasOwn(schema.args, name) ? schema.args[name] : undefined;
    if (!declared) return { problem: `${tool} has no argument named ${name}. Its arguments: ${Object.keys(schema.args).join(', ') || 'none'}.` };
    const problem = misfit(name, value, declared);
    if (problem) return { problem };
  }
  return { args };
}
