// Starts the desktop helper with this process's stdin, stdout and stderr, building it first when
// needed. The server runs this through helper/launch.json and restarts it when it exits.
// When the build fails, it prints one response-shaped line explaining why, so the server can say it.
import { spawn } from 'node:child_process';
import { ensureHelper } from './build.mjs';

let exe;
try {
  exe = await ensureHelper();
} catch (e) {
  const known = ['NO_COMPILER', 'BUILD_FAILED', 'UNSUPPORTED'].includes(e.code);
  const message = known ? e.message : `The desktop helper could not be built: ${e.message.replace(/^[A-Z]+: /, '')}`;
  process.stdout.write(JSON.stringify({ type: 'unavailable', code: known ? e.code : 'BUILD_FAILED', message }) + '\n');
  process.exit(3);
}
// The helper ends when this launcher or the server that started it ends, or when its input closes
const child = spawn(exe, ['--parent', String(process.pid), '--parent', String(process.ppid), ...process.argv.slice(2)], { stdio: 'inherit', windowsHide: true });
child.on('error', (e) => {
  process.stdout.write(JSON.stringify({ type: 'unavailable', code: 'START_FAILED', message: `The desktop helper could not start: ${e.message}` }) + '\n');
  process.exit(3);
});
child.on('exit', (code) => process.exit(code ?? 1));
