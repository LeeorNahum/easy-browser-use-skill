// Builds the desktop helper's own sources with a check program and runs it, on a computer with the .NET Framework
// compiler. The checks cover the helper's choices that need no desktop.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compileArgs, findCompiler } from '../../helper/build.mjs';
import { serverDir } from './fakes.mjs';

const compiler = process.platform === 'win32' ? findCompiler() : null;
const run = (file, args) => new Promise(resolve => execFile(file, args, { windowsHide: true, timeout: 120000 }, (error, stdout, stderr) => resolve({ code: error ? error.code ?? 1 : 0, out: `${stdout}${stderr}` })));

test('the helper picks a saved login only from a row Chrome built for a saved password, by its whole username, and stops only for a sign-in prompt for Chrome', { skip: !compiler && 'no .NET Framework compiler on this computer' }, async () => {
  const base = process.env.EBU_TEST_ROOT ?? tmpdir();
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'ebu-helper-'));
  const exe = join(dir, 'helper-checks.exe');
  try {
    const built = await run(compiler.csc, compileArgs(compiler, exe, ['-langversion:5', join(serverDir, 'test', 'HelperChecks.cs'), '-main:EasyBrowserUse.Helper.HelperChecks']));
    assert.equal(built.code, 0, built.out);
    const checked = await run(exe, []);
    assert.equal(checked.code, 0, checked.out);
    assert.match(checked.out, /^ok/m);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
