import { build } from 'esbuild';

// Sandboxed preloads cannot load local CommonJS modules: bundle each entry in full.
await build({
  entryPoints: ['electron/main.ts', 'electron/preload.ts'],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  external: ['electron'],
  outdir: 'dist/electron',
  outExtension: { '.js': '.cjs' },
  sourcemap: false,
  logLevel: 'info',
});
