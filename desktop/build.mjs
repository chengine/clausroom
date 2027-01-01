/** Bundles the app into dist/. Needs the root `npm ci && npm run build` first. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const at = (...p) => path.join(here, ...p);
const web = at('..', 'apps', 'web');

fs.rmSync(at('dist'), { recursive: true, force: true });
const common = { bundle: true, logLevel: 'warning', legalComments: 'none', nodePaths: [at('..', 'node_modules')] };
await build({
  ...common,
  entryPoints: [at('src', 'main.ts')],
  outfile: at('dist', 'main.mjs'),
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['electron', 'bufferutil', 'utf-8-validate'],
  banner: { js: "import { createRequire as _cr } from 'node:module'; const require = _cr(import.meta.url);" },
});
await build({
  ...common,
  entryPoints: [at('src', 'preload.ts')],
  outfile: at('dist', 'preload.cjs'),
  platform: 'node',
  format: 'cjs',
  external: ['electron'],
});
await build({
  ...common,
  entryPoints: [at('src', 'ui.tsx')],
  outfile: at('dist', 'ui', 'ui.js'),
  platform: 'browser',
  format: 'iife',
  minify: true,
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
});
fs.copyFileSync(at('src', 'index.html'), at('dist', 'ui', 'index.html'));
fs.copyFileSync(path.join(web, 'public', 'claus.png'), at('dist', 'ui', 'claus.png'));
fs.cpSync(path.join(web, 'public', 'fonts'), at('dist', 'ui', 'fonts'), { recursive: true });
// The web app serves its fonts from the root; here they sit next to the page.
const fonts = fs.readFileSync(path.join(web, 'public', 'fonts.css'), 'utf8');
fs.writeFileSync(at('dist', 'ui', 'fonts.css'), fonts.replaceAll("url('/fonts/", "url('fonts/"));
fs.mkdirSync(at('dist', 'bridge'));
fs.copyFileSync(at('..', 'apps', 'bridge', 'dist-npm', 'cli.mjs'), at('dist', 'bridge', 'cli.mjs'));
