// Finding Chrome, telling whether it runs, and launching it minimized when it is closed, so his session restores as
// usual without his window jumping in front of what he is doing.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const run = (file, args, timeout = 4000) => new Promise(done =>
  execFile(file, args, { windowsHide: true, timeout }, (error, stdout) => done(error ? '' : String(stdout))));

const regExe = () => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');

export async function chromePath() {
  if (process.env.EBU_CHROME) return process.env.EBU_CHROME;
  for (const hive of ['HKCU', 'HKLM']) {
    const out = await run(regExe(), ['query', `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe`, '/ve']);
    const match = /REG_SZ\s+(.+\.exe)/i.exec(out);
    if (match && existsSync(match[1].trim())) return match[1].trim();
  }
  const guesses = [
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  return guesses.find(file => existsSync(file));
}

// The process ids of running chrome.exe processes. tasklist answers in about a tenth of a second.
export async function chromePids() {
  if (process.platform !== 'win32') return [];
  const name = process.env.EBU_CHROME_IMAGE ?? 'chrome.exe';
  const out = await run(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tasklist.exe'), ['/FI', `IMAGENAME eq ${name}`, '/NH', '/FO', 'CSV']);
  return [...out.matchAll(/^"[^"]+","(\d+)"/gm)].map(m => Number(m[1]));
}

// Launches Chrome minimized with no arguments of ours, so it opens his everyday profile and restores whatever his
// startup setting says. `start /min` gives the new window SW_SHOWMINNOACTIVE, so it does not take focus.
export async function launchChrome(log = () => {}) {
  const exe = await chromePath();
  if (!exe) return { ok: false, reason: 'Chrome is not installed where Windows records it.' };
  const extra = process.env.EBU_CHROME_ARGS ? JSON.parse(process.env.EBU_CHROME_ARGS) : [];
  const child = spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
    ['/d', '/c', 'start', '""', '/min', `"${exe}"`, ...extra.map(a => `"${a}"`)],
    { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true });
  child.on('error', error => log('could not launch Chrome', error.message));
  child.unref();
  log('launched Chrome', exe);
  return { ok: true, exe };
}
