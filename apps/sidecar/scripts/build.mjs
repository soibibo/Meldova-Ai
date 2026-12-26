#!/usr/bin/env node
/**
 * Bundles the sidecar into a single CommonJS file, dist/main.cjs.
 *
 * CommonJS is deliberate: the bundled artifact runs from inside a packaged
 * app resource directory that has no package.json, so ESM would be unpredictable.
 */
import { build, context } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const watch = process.argv.includes('--watch');
const bundle = process.argv.includes('--bundle');

/** @type {import('esbuild').BuildOptions} */
const options = {
  entryPoints: [path.join(root, 'src/main.ts')],
  outfile: path.join(root, 'dist/main.cjs'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: 'linked',
  minify: bundle,
  legalComments: bundle ? 'none' : 'inline',
  logLevel: 'info',
  // node:sqlite and friends stay external so the embedded Node runtime provides them.
  external: ['node:*'],
  define: {
    'process.env.NODE_ENV': JSON.stringify(bundle ? 'production' : 'development'),
  },
  banner: {
    js: '/* Meldova sidecar. Generated file - do not edit. */',
  },
};

if (watch) {
  const ctx = await context(options);
  await ctx.watch();
} else {
  await build(options);
}
