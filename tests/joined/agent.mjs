// One agent session with a program, over MCP as a harness speaks it
import { spawn } from 'node:child_process';

export class Agent {
  constructor(exe, env) {
    let rest = '';
    Object.assign(this, { id: 0, waiting: new Map(), proc: spawn(exe, ['mcp'], { env, stdio: ['pipe', 'pipe', 'inherit'] }) });
    this.proc.stdout.setEncoding('utf8').on('data', data => {
      rest += data;
      for (let i; (i = rest.indexOf('\n')) >= 0; rest = rest.slice(i + 1)) { const m = JSON.parse(rest.slice(0, i)); this.waiting.get(m.id)?.(m); this.waiting.delete(m.id); }
    });
  }
  write(message) { this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); }
  send(method, params) { const id = ++this.id; this.write({ id, method, params }); return new Promise(done => this.waiting.set(id, done)); }
  async start() {
    await this.send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'joined test', version: '1' } });
    this.write({ method: 'notifications/initialized' });
    return this;
  }
  // What the agent reads. ok is false when the tool reported a problem.
  async call(name, args = {}) {
    const m = await this.send('tools/call', { name, arguments: args });
    const content = m.result?.content ?? [];
    return { ok: !m.error && !m.result?.isError, text: content.filter(c => c.type === 'text').map(c => c.text).join('\n') || JSON.stringify(m.error), image: content.find(c => c.type === 'image')?.data };
  }
  async open(url) { const r = await this.call('open_tab', { url }); if (!r.ok) throw new Error(r.text); return /\bt\d+/.exec(r.text)[0]; }
  async ref(tab, words) {
    const { text } = await this.call('read_page', { tab });
    const line = text.split('\n').find(l => l.startsWith('[') && l.includes(words));
    if (!line) throw new Error(`No control with "${words}" in:\n${text}`);
    return /^\[(\w+)\]/.exec(line)[1];
  }
  close() { this.proc.stdin.end(); }
}

// One pixel of a PNG as Chrome writes it
import { inflateSync } from 'node:zlib';
export function pixel(image, x, y) {
  const b = Buffer.from(image, 'base64');
  let width, type;
  const data = [];
  for (let at = 8; at < b.length;) {
    const size = b.readUInt32BE(at), name = b.toString('latin1', at + 4, at + 8), body = b.subarray(at + 8, at + 8 + size);
    if (name === 'IHDR') { width = body.readUInt32BE(0); type = body[9]; }
    if (name === 'IDAT') data.push(body);
    at += 12 + size;
  }
  const step = type === 6 ? 4 : 3, line = width * step, raw = inflateSync(Buffer.concat(data));
  let above = Buffer.alloc(line), row;
  for (let r = 0; r <= y; r++, above = row) {
    const filter = raw[r * (line + 1)];
    row = Buffer.from(raw.subarray(r * (line + 1) + 1, (r + 1) * (line + 1)));
    for (let i = 0; i < line; i++) {
      const a = i >= step ? row[i - step] : 0, u = above[i], c = i >= step ? above[i - step] : 0, q = a + u - c;
      const near = Math.abs(q - a) <= Math.abs(q - u) && Math.abs(q - a) <= Math.abs(q - c) ? a : Math.abs(q - u) <= Math.abs(q - c) ? u : c;
      row[i] += [0, a, u, (a + u) >> 1, near][filter];
    }
  }
  return [...above.subarray(x * step, x * step + 3)];
}
