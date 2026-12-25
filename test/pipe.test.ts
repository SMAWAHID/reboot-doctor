import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { beforeAll, describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
let entry = '';

beforeAll(async () => {
  entry = join(mkdtempSync(join(tmpdir(), 'pipe-test-')), 'bin.mjs');
  await build({
    entryPoints: [resolve(here, '..', 'src', 'bin.ts')], outfile: entry,
    bundle: true, platform: 'node', target: 'node20', format: 'esm', logLevel: 'warning',
  });
}, 60_000);

describe('a reader that closes the pipe early', () => {
  it('keeps the exit code and does not crash with EPIPE', async () => {
    const run = (stdout: 'pipe-closed' | 'ignore') => new Promise<{ code: number | null; stderr: string }>((done) => {
      const child = spawn(process.execPath, [entry, '--help'], { stdio: ['ignore', stdout === 'ignore' ? 'ignore' : 'pipe', 'pipe'] });
      if (stdout === 'pipe-closed') child.stdout!.destroy();
      let stderr = '';
      child.stderr!.on('data', (d: Buffer) => { stderr += d.toString(); });
      child.on('close', (code) => done({ code, stderr }));
    });
    const normal = await run('ignore');
    const closed = await run('pipe-closed');
    expect(closed.stderr).not.toMatch(/EPIPE/);
    expect(closed.code).toBe(normal.code);
  });
});
