// Bundles the editors into one script the test page loads
import { join } from 'node:path';
import { build } from 'esbuild';

const here = import.meta.dirname;
await build({
  entryPoints: [join(here, 'editors.js')],
  outfile: join(here, 'editors.bundle.js'),
  bundle: true, format: 'iife', platform: 'browser', define: { 'process.env.NODE_ENV': '"production"', global: 'window' }, logLevel: 'warning',
});
