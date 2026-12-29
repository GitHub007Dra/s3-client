const { build } = require('esbuild');

// Electron's sandboxed preload cannot require local modules at runtime.
build({
  entryPoints: ['src/main/index.ts', 'src/main/preload.js'],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outdir: 'dist/main',
  external: ['electron'],
}).catch(() => { process.exitCode = 1; });
