/** Compiles src to dist, which is all that gets published. */
import { build } from 'esbuild';
import { copyFileSync, rmSync } from 'node:fs';

rmSync('dist', { recursive: true, force: true });
await build({
  entryPoints: ['src/cli.ts', 'src/child.ts'],
  outdir: 'dist',
  bundle: true,
  // The child process may only read this one package, so what it needs has to be in here.
  external: ['esbuild', 'zod'],
  platform: 'node',
  format: 'esm',
  target: 'node22',
});
copyFileSync('node_modules/acorn/LICENSE', 'dist/acorn.LICENSE');
