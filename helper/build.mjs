// Builds the desktop helper on first need with the C# compiler that ships with Windows.

import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const sourceDir = path.join(here, 'src');

// Every Windows 10 and 11 ships the .NET Framework 4.x with this compiler. Prefer the 64-bit one.
export function findCompiler() {
  const windir = process.env.WINDIR || 'C:\\Windows';
  for (const fw of ['Framework64', 'Framework']) {
    const dir = path.join(windir, 'Microsoft.NET', fw, 'v4.0.30319');
    const csc = path.join(dir, 'csc.exe');
    if (fs.existsSync(csc) && fs.existsSync(path.join(dir, 'WPF', 'UIAutomationClient.dll'))) return { csc, dir };
  }
  return null;
}

function sources() {
  return fs.readdirSync(sourceDir).filter((f) => f.endsWith('.cs')).sort().map((f) => path.join(sourceDir, f));
}

// The compiler's arguments for the helper's sources into out, with any further arguments after them
export function compileArgs(compiler, out, extra = []) {
  const wpf = path.join(compiler.dir, 'WPF');
  return [
    '-nologo', '-target:exe', '-optimize+', `-out:${out}`,
    '-r:System.Web.Extensions.dll', '-r:System.Core.dll',
    `-r:${path.join(wpf, 'UIAutomationClient.dll')}`, `-r:${path.join(wpf, 'UIAutomationTypes.dll')}`, `-r:${path.join(wpf, 'WindowsBase.dll')}`,
    ...sources(), ...extra,
  ];
}

// The compiled helper lives in the state folder, in a folder named for a hash of its source, so an
// updated source builds a new helper and a running one is never overwritten.
export function helperPath() {
  const hash = createHash('sha256');
  for (const f of sources()) hash.update(path.basename(f)).update('\0').update(fs.readFileSync(f)).update('\0');
  const state = process.env.EBU_STATE_DIR
    || path.join(process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || here, 'AppData', 'Local'), 'easy-browser-use');
  return path.join(state, 'helper', hash.digest('hex').slice(0, 16), 'ebu-helper.exe');
}

// Compiles the helper unless it is already built. Resolves to the path of the exe.
export async function ensureHelper() {
  if (process.platform !== 'win32') throw Object.assign(new Error('The desktop helper runs only on Windows'), { code: 'UNSUPPORTED' });
  const exe = helperPath();
  if (fs.existsSync(exe)) return exe;
  const compiler = findCompiler();
  if (!compiler) {
    throw Object.assign(new Error('The .NET Framework 4 compiler (csc.exe) and its UI Automation libraries were not found under %WINDIR%\\Microsoft.NET. The desktop helper cannot be built on this machine.'), { code: 'NO_COMPILER' });
  }
  const dir = path.dirname(exe);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  // Build in a private folder, then rename it into place, so two servers building at once never
  // leave a half-written exe where the other would run it.
  const tmp = `${dir}.${randomUUID().slice(0, 8)}.tmp`;
  fs.mkdirSync(tmp, { recursive: true });
  const args = compileArgs(compiler, path.join(tmp, 'ebu-helper.exe'));
  try {
    await new Promise((resolve, reject) => {
      execFile(compiler.csc, args, { windowsHide: true, timeout: 120000 }, (err, stdout, stderr) => {
        if (err) reject(Object.assign(new Error(`Building the desktop helper failed: ${(stdout + stderr).trim() || err.message}`), { code: 'BUILD_FAILED' }));
        else resolve();
      });
    });
    try {
      fs.renameSync(tmp, dir);
    } catch (e) {
      // The folder exists already: another build won, or the exe was removed from it, for
      // example by antivirus. Move the new exe in under a unique name, then rename it into place.
      if (!fs.existsSync(exe)) {
        fs.mkdirSync(dir, { recursive: true });
        const part = path.join(dir, `ebu-helper.${randomUUID().slice(0, 8)}.part`);
        fs.copyFileSync(path.join(tmp, 'ebu-helper.exe'), part);
        for (let i = 0; ; i++) {
          try { fs.renameSync(part, exe); break; } catch (err) {
            if (fs.existsSync(exe)) { fs.rmSync(part, { force: true }); break; }
            if (i >= 5) { fs.rmSync(part, { force: true }); throw err; }
            await new Promise((r) => setTimeout(r, 200));
          }
        }
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  prune(path.dirname(dir), path.basename(dir));
  return exe;
}

// Removes builds of older sources and folders left by a build that was killed. A build still
// running holds its exe open, so deleting it fails and it is left for next time.
function prune(base, keep) {
  for (const name of fs.readdirSync(base)) {
    if (name === keep) continue;
    const full = path.join(base, name);
    try {
      // A build in progress, or another version's build still in use, is left alone: a stale
      // .tmp after an hour, an older build after a day
      const age = Date.now() - fs.statSync(full).mtimeMs;
      if (age < (name.endsWith('.tmp') ? 3600000 : 86400000)) continue;
      // Deleting a running exe fails, while renaming one would succeed, so delete the exe first
      // and leave the folder when that fails
      const exe = path.join(full, 'ebu-helper.exe');
      if (fs.existsSync(exe)) fs.unlinkSync(exe);
      fs.rmSync(full, { recursive: true, force: true });
    } catch {}
  }
}
