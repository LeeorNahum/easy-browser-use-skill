// The whole of easy-browser-use on a disposable Chrome: the program installed into a folder of its own, its server and
// desktop helper, and the real extension in a profile of its own. It touches neither the installed copy nor the
// everyday Chrome, apart from one registry key with a name of its own, which it removes.
//
//   node tests/joined/lab.mjs            starts it, writes how to call the tools, and runs until Enter or its end
//
// EBU_PROGRAM names the program to use, such as a release build.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openChrome, servePages, sleep } from '../extension/chrome.mjs';
import { program, repo, nobody } from '../program/fakes.mjs';
import { watchDesktop } from './desktop.mjs';

// Native host keys left behind by a lab that was killed: those whose file is gone
function sweepKeys() {
  const reg = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');
  const list = spawnSync(reg, ['query', 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts'], { encoding: 'utf8', windowsHide: true }).stdout ?? '';
  for (const key of list.split(/\r?\n/).filter(k => /easy_browser_use_lab_[0-9a-f]+$/.test(k))) {
    const file = /REG_SZ\s+(.+)/.exec(spawnSync(reg, ['query', key, '/ve'], { encoding: 'utf8', windowsHide: true }).stdout ?? '')?.[1]?.trim();
    if (!file || !existsSync(file)) spawnSync(reg, ['delete', key, '/f'], { windowsHide: true });
  }
}

// Nobody at the desktop sees the lab: the window that stands for the user's is made transparent as Chrome creates it.
// EBU_LAB_SHOW=1 leaves it as it is.
// profile names Chrome's folder in place of one of the lab's, and prepare works with that Chrome before the lab's own start
export async function startLab({ env: extra = {}, chrome: options = {}, profile, prepare } = {}) {
  const desktop = process.env.EBU_LAB_SHOW ? null : await watchDesktop();
  sweepKeys();
  const root = mkdtempSync(join(process.env.EBU_TEST_ROOT ?? tmpdir(), 'ebu-lab-'));
  const id = randomBytes(4).toString('hex');
  const host = `easy_browser_use_lab_${id}`;
  const key = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${host}`;
  const state = join(root, 'data');
  const system = process.env.SystemRoot ?? 'C:\\Windows';
  const env = {
    ...process.env, ...nobody,
    EBU_STATE_DIR: state,
    EBU_PIPE: `\\\\.\\pipe\\ebu-lab-${id}`,
    EBU_HOST_KEY: key,
    EBU_CHROME_USER_DATA: profile ?? join(root, 'profile'),
    EBU_CHROME: join(root, 'no-chrome-here.exe'), // it never starts the everyday Chrome
    EBU_DOWNLOADS: join(root, 'Downloads'),
    EBU_UPDATE: 'off',
    EBU_STRUCTURED_CONTENT: '1',
    PATH: `${join(system, 'System32')};${system}`, // with no harness on it to register with
    ...extra,
  };
  for (const folder of [env.EBU_CHROME_USER_DATA, env.EBU_DOWNLOADS]) mkdirSync(folder, { recursive: true });
  // Its downloads stay in the lab
  mkdirSync(join(env.EBU_CHROME_USER_DATA, 'Default'), { recursive: true });
  writeFileSync(join(env.EBU_CHROME_USER_DATA, 'Default', 'Preferences'), JSON.stringify({ download: { default_directory: env.EBU_DOWNLOADS, prompt_for_download: Boolean(options.askWhereToSave) } }));
  const installer = join(root, 'easy-browser-use.exe');
  copyFileSync(program, installer);
  const installed = spawnSync(installer, ['install'], { env, encoding: 'utf8' });
  if (installed.status !== 0) throw new Error(installed.stdout + installed.stderr);
  const exe = join(state, 'app', 'easy-browser-use.exe');

  // The extension asks Chrome for the host by name, so this copy asks for the lab's
  const extension = join(root, 'extension');
  cpSync(join(repo, 'extension'), extension, { recursive: true });
  const worker = join(extension, 'background.js');
  const source = readFileSync(worker, 'utf8');
  writeFileSync(worker, `${source.replace("const HOST = 'easy_browser_use';", `const HOST = '${host}';`)}\n;globalThis.__ops = OPS;\n`);
  if (readFileSync(worker, 'utf8').includes("'easy_browser_use'")) throw new Error('The lab\'s extension would reach the installed copy');
  // hide: how many of its first windows stand for the user's
  const start = async (hide, more = {}) => {
    const before = Object.fromEntries(Object.keys(env).filter(k => k.startsWith('EBU_') || k === 'PATH').map(k => [k, process.env[k]]));
    Object.assign(process.env, env); // Chrome hands its environment to the native host
    try {
      return await openChrome({ headless: false, extension, profile: env.EBU_CHROME_USER_DATA, started: pid => desktop?.hideNext(pid, hide), ...options, ...more });
    } finally {
      for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  };
  // Until the last of its processes has gone, a Chrome holds its folder and no other starts on it
  const released = async () => { for (let i = 0; i < 150 && existsSync(join(env.EBU_CHROME_USER_DATA, 'lockfile')); i++) await sleep(200); await sleep(1000); };
  if (prepare) { await prepare(more => start(10, more)); await released(); }
  let browser = await start(1);
  // The switch a person turns on for run_script
  const page = await browser.link.send('Target.createTarget', { url: 'chrome://extensions/', background: true });
  const session = await browser.link.attach(page.targetId);
  await sleep(1000);
  await browser.link.eval(session, `new Promise(done => chrome.developerPrivate.updateExtensionConfiguration({ extensionId: ${JSON.stringify(browser.id)}, userScriptsAccess: true }, done))`).catch(error => console.error('run_script stays off:', error.message));
  await browser.link.send('Target.closeTarget', { targetId: page.targetId });

  const wrapper = join(root, 'ebu.cmd');
  const own = Object.entries(env).filter(([k]) => k.startsWith('EBU_') && k !== 'EBU_STRUCTURED_CONTENT');
  writeFileSync(wrapper, `@echo off\r\n${own.map(([k, v]) => `set "${k}=${v}"`).join('\r\n')}\r\n"${exe}" %*\r\n`);
  return {
    root, state, env, exe, wrapper, desktop,
    get browser() { return browser; },
    // Chrome gone from one moment to the next, and started again with what its Restore button brings back. Chrome waits
    // for that button only while its settings say that it crashed.
    async crash() {
      const gone = browser;
      const ended = new Promise(done => gone.proc.once('exit', done));
      gone.proc.kill('SIGKILL');
      // On a busy computer it takes seconds to go. Until it has, it holds the session's files, and a new Chrome restores nothing.
      await ended;
      await released();
      const settings = join(env.EBU_CHROME_USER_DATA, 'Default', 'Preferences');
      const said = JSON.parse(readFileSync(settings, 'utf8'));
      (said.profile ??= {}).exit_type = 'Normal';
      writeFileSync(settings, JSON.stringify(said));
      browser = await start(10, { window: false, args: ['--restore-last-session'] });
      gone.forget();
      return browser;
    },
    log: name => { try { return readFileSync(join(state, name), 'utf8'); } catch { return ''; } },
    async stop() {
      desktop?.close();
      await browser.close({ keep: true });
      // Everything that runs from this lab's folder, until nothing does: a session still open starts the server again
      const own = `$own = Get-Process easy-browser-use -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($env:EBU_LAB_ROOT + '\\') }; if ($own) { $own | Stop-Process -Force -ErrorAction SilentlyContinue; 'some' }; exit 0`;
      for (let i = 0; i < 5; i++, await sleep(400)) if (!spawnSync(join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-Command', own], { env: { ...process.env, EBU_LAB_ROOT: root }, encoding: 'utf8', windowsHide: true }).stdout?.includes('some')) break;
      spawnSync(join(system, 'System32', 'reg.exe'), ['delete', key, '/f'], { windowsHide: true });
      await sleep(700);
      for (const folder of [root, browser.root]) for (let i = 0; i < 10; i++) { try { rmSync(folder, { recursive: true, force: true }); break; } catch { await sleep(300); } }
    },
  };
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const lab = await startLab();
  const pages = await servePages([join(repo, 'tests', 'extension', 'pages'), join(repo, 'tests', 'extension', 'editors')]);
  for (let i = 0; i < 50 && !/extension connected/.test(lab.log('server.log')); i++) await sleep(200);
  console.log(`Chrome, the program and its helper are running.
Tools:      "${lab.wrapper}" call <tool> name=value ...   (call alone lists them)
MCP server: "${lab.wrapper}" mcp
Test pages: ${pages.url}/
Logs:       ${lab.state}
Stop it with Enter here, or by creating ${join(lab.root, 'stop')}`);
  await Promise.race([
    new Promise(done => process.stdin.once('data', done)),
    (async () => { while (!existsSync(join(lab.root, 'stop')) && lab.browser.proc.exitCode === null) await sleep(1000); })(),
  ]);
  pages.close();
  await lab.stop();
  process.exit(0);
}
