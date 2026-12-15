// Folders and files on the user's side of a transfer: the Downloads folder Windows records, safe and unique names,
// moving a finished download, and confirming that a file is really there.
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';

let downloads;
export async function downloadsDir() {
  if (downloads) return downloads;
  if (process.env.EBU_DOWNLOADS) return (downloads = process.env.EBU_DOWNLOADS); // tests never touch the real one
  const fallback = join(homedir(), 'Downloads');
  if (process.platform !== 'win32') return (downloads = fallback);
  const out = await new Promise(done => execFile(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe'),
    ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders', '/v', '{374DE290-123F-4565-9164-39C4925E467B}'],
    { windowsHide: true, timeout: 15000 }, (error, stdout) => done(error ? undefined : String(stdout))));
  // A query that failed or timed out under load is not an answer, so it is asked again next time
  if (out === undefined) return fallback;
  const match = /REG_(?:EXPAND_)?SZ\s+(.+)/.exec(out);
  downloads = match ? match[1].trim().replace(/%([^%]+)%/g, (_, name) => process.env[name] ?? `%${name}%`) : fallback;
  return downloads;
}

export class FileError extends Error {
  constructor(code, detail) { super(detail); this.code = code; this.detail = detail; }
}

export async function resolveFolder(folder) {
  const target = folder ? resolve(folder) : await downloadsDir();
  if (folder && !isAbsolute(folder)) throw new FileError('INVALID_ARGUMENT', `folder must be a full path, not ${folder}.`);
  try { mkdirSync(target, { recursive: true }); } catch (error) {
    throw new FileError('DOWNLOAD_FAILED', `Could not create the folder ${target}: ${error.message}.`);
  }
  return target;
}

// Windows refuses these characters and names. A name from a page or a header is made safe, never trusted.
export function safeName(name, fallback = 'download') {
  let clean = basename(String(name ?? '').replace(/\\/g, '/')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').trim();
  if (!clean || /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(clean)) clean = fallback;
  return clean.slice(0, 200);
}

// A name in the folder that is not taken yet, the way Chrome numbers them: report.pdf, report (1).pdf, ...
export function uniquePath(folder, name) {
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = join(folder, name);
  for (let n = 1; existsSync(candidate); n++) candidate = join(folder, `${stem} (${n})${ext}`);
  return candidate;
}

export function moveFile(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  try { renameSync(from, to); } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    copyFileSync(from, to);
    unlinkSync(from);
  }
  return to;
}

// The file exists, is a file, and, when the size is known, has that size
export function confirmFile(path, expectedBytes) {
  let stats;
  try { stats = statSync(path); } catch { throw new FileError('DOWNLOAD_FAILED', `No file was found at ${path}.`); }
  if (!stats.isFile()) throw new FileError('DOWNLOAD_FAILED', `${path} is not a file.`);
  if (expectedBytes !== undefined && expectedBytes !== null && stats.size !== expectedBytes) {
    throw new FileError('DOWNLOAD_FAILED', `${path} has ${stats.size} bytes where ${expectedBytes} were expected.`);
  }
  return { path, bytes: stats.size };
}
