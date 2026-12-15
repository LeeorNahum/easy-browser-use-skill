// Plays the desktop helper. When the file EBU_FAKE_DIALOG_TRIGGER appears, it reports a Save As in the Chrome window
// that file describes as JSON ({ id, title, rect }), the way a click that downloads would raise one.
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const send = m => process.stdout.write(`${JSON.stringify(m)}\n`);
send({ type: 'ready', version: '3.0.0' });

const trigger = process.env.EBU_FAKE_DIALOG_TRIGGER;
if (trigger) setInterval(() => {
  if (!existsSync(trigger)) return;
  const { kind = 'save', ...window } = JSON.parse(readFileSync(trigger, 'utf8'));
  unlinkSync(trigger);
  const prompt = kind === 'prompt' ? { title: 'http://127.0.0.1:47391 wants to', text: ['http://127.0.0.1:47391 wants to', 'Download multiple files', 'Download multiple files'], buttons: ['Block', 'Allow'] } : { title: 'Save As' };
  send({ type: 'event', event: 'dialog.appeared', data: { id: 9001, kind, ...prompt, firstSeen: Date.now(), window, answering: false } });
}, 100).unref();

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf('\n')) >= 0) {
    const { id, op, params } = JSON.parse(buffer.slice(0, nl));
    buffer = buffer.slice(nl + 1);
    process.stderr.write(`fake helper got ${op}\n`);
    if (op === 'file_dialog.save') {
      const path = params.path ?? join(params.folder, 'suggested.bin');
      writeFileSync(path, 'saved by the fake helper');
      send({ type: 'response', id, ok: true, result: { saved: path } });
    } else if (op === 'input.click') {
      send({ type: 'response', id, ok: true, result: { clicked: true, clicks: 1, point: [10, 10], broughtForward: true, restoredFocus: true } });
    } else if (op === 'prompts.list') {
      const file = process.env.EBU_FAKE_PROMPTS;
      const prompts = file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
      send({ type: 'response', id, ok: true, result: { prompts } });
    }
    else send({ type: 'response', id, ok: false, error: { code: 'UNSUPPORTED', message: `fake has no ${op}` } });
  }
});
process.stdin.on('end', () => process.exit(0));
