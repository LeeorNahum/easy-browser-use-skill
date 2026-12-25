// Plays the desktop helper. When the file EBU_FAKE_DIALOG_TRIGGER appears, it reports a Save As in the Chrome window
// that file describes as JSON ({ id, title, rect }), the way a click that downloads would raise one. An optional dialog
// field gives the dialog's own id.
// When the file EBU_FAKE_PRESS_DIALOG is there at a press, the press raises the dialog it describes the same way.
// Every request and every mouse press it would make goes to EBU_FAKE_HELPER_LOG, one JSON line each. Before a press it
// asks the server to confirm, as the real helper does. EBU_FAKE_REFUSE_AFTER_YES names a code it refuses the press with after
// the server's yes. EBU_FAKE_CLICK_MS holds a click that long before it answers.
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const send = m => process.stdout.write(`${JSON.stringify(m)}\n`);
const record = entry => { if (process.env.EBU_FAKE_HELPER_LOG) appendFileSync(process.env.EBU_FAKE_HELPER_LOG, `${JSON.stringify(entry)}\n`); };
// The milliseconds a helper takes to start, in the file EBU_FAKE_SLOW_START, while that is there
if (existsSync(process.env.EBU_FAKE_SLOW_START ?? '')) await new Promise(r => setTimeout(r, Number(readFileSync(process.env.EBU_FAKE_SLOW_START, 'utf8'))));
send({ type: 'ready', version: '3.0.0', pid: process.pid });

const trigger = process.env.EBU_FAKE_DIALOG_TRIGGER;
if (trigger) setInterval(() => raise(trigger), 100).unref();
// Node's clock can read a few milliseconds behind the program's
function raise(trigger) {
  if (!trigger || !existsSync(trigger)) return;
  const { kind = 'save', dialog = 9001, ...window } = JSON.parse(readFileSync(trigger, 'utf8'));
  unlinkSync(trigger);
  const prompt = kind === 'prompt' ? { title: 'http://127.0.0.1:47391 wants to', text: ['http://127.0.0.1:47391 wants to', 'Download multiple files', 'Download multiple files'], buttons: ['Block', 'Allow'] } : { title: kind === 'open' ? 'Open' : 'Save As' };
  send({ type: 'event', event: 'dialog.appeared', data: { id: dialog, kind, ...prompt, firstSeen: Date.now() + 20, window, answering: false } });
}

// Answers to this helper's confirmations, by request id
const confirmations = new Map();
function confirm(id, point) {
  return new Promise(resolve => { confirmations.set(id, resolve); send({ type: 'confirm', id, point }); });
}
// EBU_FAKE_BUSY_MS plays a user who types in Chrome for that long from the start
const busyUntil = Date.now() + Number(process.env.EBU_FAKE_BUSY_MS ?? 0);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function handle({ id, op, params }) {
  record({ op, params, pid: process.pid });
  if (op === 'file_dialog.save') {
    const path = params.path ?? join(params.folder, 'suggested.bin');
    writeFileSync(path, 'saved by the fake helper');
    return send({ type: 'response', id, ok: true, result: { saved: path } });
  }
  if (op === 'file_dialog.open') {
    await sleep(Number(process.env.EBU_FAKE_OPEN_MS ?? 0));
    record({ opened: params.paths });
    return send({ type: 'response', id, ok: true, result: { opened: params.paths.length } });
  }
  // Chrome's list offers one saved login, ada@example.com
  if (op === 'saved_login.pick' && params.account !== 'ada@example.com') {
    return send({ type: 'response', id, ok: false, error: { code: 'SAVED_LOGIN_NOT_FOUND', message: `Chrome's list has no saved login for '${params.account}'`, data: { shown: ['ada@example.com'] } } });
  }
  if (op === 'input.post' || op === 'saved_login.pick') {
    if (Date.now() < busyUntil) return send({ type: 'response', id, ok: false, error: { code: 'USER_BUSY', message: 'The user was typing. No click was sent.' } });
    if (process.env.EBU_FAKE_CLICK_MS) await sleep(Number(process.env.EBU_FAKE_CLICK_MS));
    const answer = await confirm(id, { x: 58, y: 50 });
    if (!answer.go) {
      record({ refused: op, code: answer.code });
      return send({ type: 'response', id, ok: false, error: { code: answer.code ?? 'NOT_INTERACTABLE', message: `${answer.message} No click was sent.` } });
    }
    if (process.env.EBU_FAKE_REFUSE_AFTER_YES) {
      raise(process.env.EBU_FAKE_PRESS_DIALOG);
      await sleep(700);
      return send({ type: 'response', id, ok: false, error: { code: process.env.EBU_FAKE_REFUSE_AFTER_YES, message: 'The page moved. No click was sent.' } });
    }
    record({ pressed: op });
    send({ type: 'pressing', id, at: Date.now() - 20 });
    raise(process.env.EBU_FAKE_PRESS_DIALOG);
    // Windows asks the user to confirm, once Chrome has taken the login
    if (op === 'saved_login.pick' && process.env.EBU_FAKE_VERIFY) return send({ type: 'response', id, ok: false, error: { code: 'USER_ONLY_PROMPT', message: `Chrome took the saved login '${params.account}' from its list, and Windows now asks the user to confirm.`, data: { picked: params.account, prompt: { kind: 'windows_security', title: 'Windows Security', id: 9 } } } });
    if (op === 'saved_login.pick') return send({ type: 'response', id, ok: true, result: { picked: params.account ?? 'ada@example.com' } });
    return send({ type: 'response', id, ok: true, result: { clicked: true, point: [10, 10] } });
  }
  // While the file EBU_FAKE_HANG is there, it hangs as it draws a window
  if (op === 'window.light' && existsSync(process.env.EBU_FAKE_HANG ?? '')) return;
  if (op === 'window.light') return send({ type: 'response', id, ok: true, result: { token: params.window?.id ?? 4000 + Number(/\d+$/.exec(params.window?.title ?? '0')) } });
  if (['window.claim', 'window.which'].includes(op)) return send({ type: 'response', id, ok: true, result: { id: 7001 } });
  if (op === 'window.give') return send({ type: 'response', id, ok: process.env.EBU_FAKE_GIVE !== 'no', ...(process.env.EBU_FAKE_GIVE === 'no' ? { error: { code: 'NOT_VISIBLE', message: 'The popup\'s window did not show.' } } : { result: {} }) });
  if (['window.unlight', 'window.expect', 'window.free'].includes(op)) return send({ type: 'response', id, ok: true, result: {} });
  if (op === 'window.front') return send({ type: 'response', id, ok: true, result: { front: process.env.EBU_FAKE_FRONT !== 'no' } });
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
