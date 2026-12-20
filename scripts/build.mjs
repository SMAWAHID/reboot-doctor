import { build } from 'esbuild';

await build({
  entryPoints: ['src/bin.ts'],
  outfile: 'bin/reboot-doctor.mjs',
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  banner: { js: '#!/usr/bin/env node' },
  logLevel: 'info',
});
