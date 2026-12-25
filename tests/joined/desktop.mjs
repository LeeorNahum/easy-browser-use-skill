// Watches the windows of a test Chrome on this desktop, and keeps the ones that stand for the user's out of sight
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export async function watchDesktop() {
  const proc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(import.meta.dirname, 'desktop.ps1')], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const waiting = [];
  createInterface({ input: proc.stdout }).on('line', line => waiting.shift()?.(JSON.parse(line)));
  const ask = line => new Promise(done => { waiting.push(done); proc.stdin.write(`${line}\n`); });
  await ask('ready');
  return {
    // Makes the next windows Chrome creates fully transparent, click-through and absent from the taskbar
    hideNext: (pid, count) => ask(`hide ${pid} ${count}`),
    // Each stretch since the last question in which Windows counted a window of that Chrome as shown and opaque:
    // { title, ms, covered, painted, at }. covered: one window in front of it hid all of it the whole time. painted: the
    // screen showed something of it.
    shown: () => ask('shown'),
    // Each time since the last question that a window of that Chrome was in front, and for how long: { title, clear, ms, at }
    front: () => ask('front'),
    windows: pid => ask(`list ${pid}`),
    close: () => proc.kill(),
  };
}
