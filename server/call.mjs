// One tool call from the command line, for an agent whose session cannot load the tools, such as a session that began
// before the install. It runs the installed adapter over stdio, as a harness does, makes the one call and prints what
// an agent would read. Each run is a session of its own, so a tab it opened is taken over by the next run that acts on
// it, and is closed by the usual cleanup if nothing does.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { adapterPath } from './install.mjs';
import { schemaOf } from './tools.mjs';

export async function callTool(tool, args) {
  if (!existsSync(adapterPath)) return { ok: false, text: `easy-browser-use is not installed in ${adapterPath.replace(/\\server\\adapter\.mjs$/i, '')}. Run the install first.` };
  const child = spawn(process.execPath, [adapterPath], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const answers = new Map();
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
      try { const message = JSON.parse(line); answers.get(message.id)?.(message); } catch {}
    }
  });
  const ended = new Promise(resolve => child.once('exit', () => resolve(undefined)));
  const request = (id, method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return Promise.race([new Promise(resolve => answers.set(id, resolve)), ended]);
  };
  try {
    await request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'command line', version: '1' } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const answer = await request(2, 'tools/call', { name: tool, arguments: args });
    if (!answer) return { ok: false, text: 'The easy-browser-use adapter stopped before it answered. Run check.' };
    if (answer.error) return { ok: false, text: answer.error.message ?? 'The call was refused.' };
    const text = (answer.result?.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n');
    return { ok: !answer.result?.isError, text };
  } finally {
    child.stdin.end();
    setTimeout(() => child.kill(), 2000).unref();
  }
}

// The arguments of a call: name=value pairs, each value read as the type the tool declares for that argument (text
// stays text, and a boolean, number, array or object is read as JSON), or one JSON object. Undefined when they are
// neither.
export function argumentsOf(tool, pairs) {
  if (pairs.length === 1 && pairs[0].trim().startsWith('{')) {
    try { const value = JSON.parse(pairs[0]); return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined; } catch { return undefined; }
  }
  const declared = schemaOf(tool)?.args ?? {};
  const result = {};
  for (const pair of pairs) {
    const at = pair.indexOf('=');
    if (at < 1) return undefined;
    const name = pair.slice(0, at);
    const raw = pair.slice(at + 1);
    const type = declared[name]?.type;
    let value = raw;
    if (type && type !== 'string') { try { value = JSON.parse(raw); } catch {} }
    result[name] = value;
  }
  return result;
}
