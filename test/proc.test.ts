import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mapLimit, readPm2Apps } from '../src/proc';

/**
 * What the doctor is allowed to learn about a machine, and what it must not.
 *
 * pm2 stores every app's full environment in the same file as its process list; a test that only
 * checked the names would pass while the tool quietly printed a database password.
 */

let dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'reboot-doctor-proc-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
  vi.restoreAllMocks();
});

describe('reading pm2 state without invoking pm2', () => {
  it('never returns the environment, even though pm2 stores it right next to the name', async () => {
    const dir = scratch();
    writeFileSync(join(dir, 'dump.pm2'), JSON.stringify([{
      name: 'shop-api',
      pid: 1041,
      pm2_env: {
        status: 'online',
        restart_time: 2,
        pm_err_log_path: '/var/log/shop-api-error.log',
        env: { DATABASE_URL: 'postgres://user:hunter2@db/app', STRIPE_KEY: 'sk_live_xxx' },
      },
    }]));

    const apps = await readPm2Apps({ home: dir });
    expect(apps).toHaveLength(1);
    expect(apps![0]!.name).toBe('shop-api');
    expect(apps![0]!.status).toBe('online');
    expect(apps![0]!.restarts).toBe(2);

    // The whole point. Nothing anywhere in what came back may carry a value.
    const serialised = JSON.stringify(apps);
    expect(serialised).not.toContain('hunter2');
    expect(serialised).not.toContain('sk_live');
    expect(serialised).not.toContain('DATABASE_URL');
  });

  it('returns null rather than a guess when pm2 state cannot be read', async () => {
    // Home directories are 0750 on current Ubuntu and this tool is a different user, so this is
    // the ordinary case, not an edge one. "I could not look" and "it is not running" must not be
    // the same answer.
    expect(await readPm2Apps({ home: join(scratch(), 'nope') })).toBeNull();
  });

  it('survives a truncated dump file instead of throwing inside a check', async () => {
    const dir = scratch();
    writeFileSync(join(dir, 'dump.pm2'), '[{"name":"shop-api",');
    expect(await readPm2Apps({ home: dir })).toBeNull();
  });
});

describe('reading many files at once', () => {
  it('keeps input order and never runs more than the limit at a time', async () => {
    let running = 0; let peak = 0;
    const out = await mapLimit(Array.from({ length: 200 }, (_, i) => i), 8, async (i) => {
      running += 1; peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, (i * 7) % 5));
      running -= 1;
      return i * 2;
    });
    expect(out).toEqual(Array.from({ length: 200 }, (_, i) => i * 2));
    expect(peak).toBeLessThanOrEqual(8);
    expect(await mapLimit([], 8, async (x: number) => x)).toEqual([]);
  });
});
