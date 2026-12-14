// Static build: bundles src/main.tsx (and the SDK via the `@meshcore/sdk` alias to the SDK's
// public entry sdks/typescript/src/index.ts) into dist/. `--dev` watches and serves on 127.0.0.1.
import * as esbuild from 'esbuild';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, 'dist');
const dev = process.argv.includes('--dev');

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
for (const f of ['index.html', 'styles.css']) await copyFile(join(here, 'static', f), join(dist, f));

const options = {
  entryPoints: [join(here, 'src/main.tsx')],
  outfile: join(dist, 'app.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  jsxImportSource: 'preact',
  alias: { '@meshcore/sdk': join(here, '../../sdks/typescript/src/index.ts') },
  // The SDK's own dependencies (@noble/*) resolve from this app's node_modules, so the SDK
  // package does not need its own install.
  nodePaths: [join(here, 'node_modules')],
  minify: !dev,
  sourcemap: dev ? 'inline' : false,
  legalComments: 'none',
  logLevel: 'info',
};

if (dev) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  const port = Number(process.env.PORT ?? 5173);
  const { hosts } = await ctx.serve({ servedir: dist, host: '127.0.0.1', port });
  console.log(`dev server: http://${hosts[0]}:${port}/ (watching src/; static files are copied once)`);
} else {
  const r = await esbuild.build({ ...options, metafile: true });
  const out = r.metafile.outputs[Object.keys(r.metafile.outputs)[0]];
  console.log(`built dist/app.js (${(out.bytes / 1024).toFixed(1)} KiB) + index.html + styles.css`);
}
