// Finding Chrome, telling whether it runs, and launching it minimized when it is closed, so the user's session restores as
// usual without their window jumping in front of what they are doing.
import { execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const run = (file, args, timeout = 4000) => new Promise(done =>
  execFile(file, args, { windowsHide: true, timeout }, (error, stdout) => done(error ? '' : String(stdout))));

const regExe = () => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');

export async function chromePath() {
  if (process.env.EBU_CHROME) return existsSync(process.env.EBU_CHROME) ? process.env.EBU_CHROME : undefined;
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

// The everyday profile's folder, or the one EBU_CHROME_USER_DATA names for a test profile
export const userDataDir = () => process.env.EBU_CHROME_USER_DATA
  ?? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Google', 'Chrome', 'User Data');

// Whether a Chrome is running on that profile. Chrome holds the profile's lockfile open while it runs, so opening it
// for writing fails with EBUSY. This tells the everyday profile apart from any other Chrome, and takes a millisecond.
export function profileInUse(dir = userDataDir()) {
  const lock = join(dir, 'lockfile');
  if (!existsSync(lock)) return false;
  try { closeSync(openSync(lock, 'r+')); return false; } catch (error) { return error.code === 'EBUSY' || error.code === 'EPERM'; }
}

// Launches Chrome with no arguments of ours, so it opens the user's everyday profile and restores whatever their startup
// setting says. Only call this once profileInUse() says the profile is free: with Chrome running, a launch opens a
// new window in it.
export async function launchChrome(log = () => {}) {
  const exe = await chromePath();
  if (!exe) return { ok: false, reason: 'Chrome is not installed where Windows records it.' };
  const extra = process.env.EBU_CHROME_ARGS ? JSON.parse(process.env.EBU_CHROME_ARGS) : [];
  if (!extra.length) {
    // The user's Chrome is started the way the Start menu starts it, through Explorer, so it gets their whole environment
    // rather than the trimmed one this server runs with, and so does everything Chrome starts in turn
    const shell = spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'explorer.exe'), [exe], { detached: true, stdio: 'ignore', windowsHide: true });
    shell.on('error', error => log('could not launch Chrome', error.message));
    shell.unref();
    log('launched Chrome through Explorer', exe);
    return { ok: true, exe };
  }
  // Test profiles, started minimized with their own arguments
  const child = spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
    ['/d', '/c', 'start', '""', '/min', `"${exe}"`, ...extra.map(a => `"${a}"`)],
    { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true, cwd: dirname(exe) });
  child.on('error', error => log('could not launch Chrome', error.message));
  child.unref();
  log('launched Chrome', exe);
  return { ok: true, exe };
}
