// Plays the desktop helper. When the file EBU_FAKE_DIALOG_TRIGGER appears, it reports a Save As in the Chrome window
// that file describes as JSON ({ id, title, rect }), the way a click that downloads would raise one. An optional dialog
// field gives the dialog's own id.
// Every request and every mouse press it would make goes to EBU_FAKE_HELPER_LOG, one JSON line each. Before a press it
// asks the server to confirm, as the real helper does. EBU_FAKE_CLICK_MS holds a click that long before it answers.
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const send = m => process.stdout.write(`${JSON.stringify(m)}\n`);
const record = entry => { if (process.env.EBU_FAKE_HELPER_LOG) appendFileSync(process.env.EBU_FAKE_HELPER_LOG, `${JSON.stringify(entry)}\n`); };
send({ type: 'ready', version: '3.0.0', pid: process.pid });

const trigger = process.env.EBU_FAKE_DIALOG_TRIGGER;
if (trigger) setInterval(() => {
  if (!existsSync(trigger)) return;
  const { kind = 'save', dialog = 9001, ...window } = JSON.parse(readFileSync(trigger, 'utf8'));
  unlinkSync(trigger);
  const prompt = kind === 'prompt' ? { title: 'http://127.0.0.1:47391 wants to', text: ['http://127.0.0.1:47391 wants to', 'Download multiple files', 'Download multiple files'], buttons: ['Block', 'Allow'] } : { title: 'Save As' };
  send({ type: 'event', event: 'dialog.appeared', data: { id: dialog, kind, ...prompt, firstSeen: Date.now(), window, answering: false } });
}, 100).unref();

// Answers to this helper's confirmations, by request id
const confirmations = new Map();
function confirm(id, point) {
  return new Promise(resolve => { confirmations.set(id, resolve); send({ type: 'confirm', id, point }); });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// The focus outcome the server is to report, from EBU_FAKE_FOCUS as JSON, else focus moved and came back
const focus = () => JSON.parse(process.env.EBU_FAKE_FOCUS ?? '{"broughtForward":true,"restoredFocus":true,"restored":true}');

async function handle({ id, op, params }) {
  record({ op, params, pid: process.pid });
  if (op === 'file_dialog.save') {
    const path = params.path ?? join(params.folder, 'suggested.bin');
    writeFileSync(path, 'saved by the fake helper');
    return send({ type: 'response', id, ok: true, result: { saved: path } });
  }
  // Chrome's list offers one saved login, ada@example.com
  if (op === 'saved_login.pick' && params.account !== 'ada@example.com') {
    return send({ type: 'response', id, ok: false, error: { code: 'SAVED_LOGIN_NOT_FOUND', message: `Chrome's list has no saved login for '${params.account}'`, data: { shown: ['ada@example.com'] } } });
  }
  if (op === 'input.click' || op === 'saved_login.pick') {
    if (process.env.EBU_FAKE_CLICK_MS) await sleep(Number(process.env.EBU_FAKE_CLICK_MS));
    const answer = await confirm(id, { x: 58, y: 50 });
    if (!answer.go) {
      record({ refused: op, code: answer.code });
      return send({ type: 'response', id, ok: false, error: { code: answer.code ?? 'NOT_INTERACTABLE', message: `${answer.message} No click was sent.` } });
    }
    record({ pressed: op });
    if (op === 'saved_login.pick') return send({ type: 'response', id, ok: true, result: { picked: params.account ?? 'ada@example.com', ...focus() } });
    return send({ type: 'response', id, ok: true, result: { clicked: true, clicks: 1, point: [10, 10], ...focus() } });
  }
  if (op === 'prompts.list') {
    const file = process.env.EBU_FAKE_PROMPTS;
    const prompts = file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
    return send({ type: 'response', id, ok: true, result: { prompts } });
  }
  if (op === 'prompts.press') return send({ type: 'response', id, ok: true, result: { pressed: params.button, closed: true } });
  send({ type: 'response', id, ok: false, error: { code: 'UNSUPPORTED', message: `fake has no ${op}` } });
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf('\n')) >= 0) {
    const message = JSON.parse(buffer.slice(0, nl));
    buffer = buffer.slice(nl + 1);
    if (message.type === 'confirm') { confirmations.get(message.id)?.(message); confirmations.delete(message.id); continue; }
    process.stderr.write(`fake helper got ${message.op}\n`);
    handle(message);
  }
});
process.stdin.on('end', () => process.exit(0));
