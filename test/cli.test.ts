import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exitCode, formatReport, main } from '../src/cli';
import type { DoctorApp, DoctorReport } from '../src/doctor';

const report = (apps: DoctorApp[], systemd = true): DoctorReport => ({ apps, homes: [], docker: 'absent', systemd, truncated: false });
const app = (name: string, runtime: DoctorApp['runtime'], boot: DoctorApp['boot'], why: DoctorApp['why']): DoctorApp => ({ name, runtime, boot, why });

describe('exit codes', () => {
  it('is 0 when every app comes back, 1 when one will not, 2 when one is unknown', () => {
    expect(exitCode(report([app('shop-api', 'pm2', 'survives', 'saved')]))).toBe(0);
    expect(exitCode(report([app('shop-api', 'pm2', 'survives', 'saved'), app('worker', 'pm2', 'will-not-return', 'not-saved')]))).toBe(1);
    expect(exitCode(report([app('web', 'docker', 'unknown', 'inspect-failed')]))).toBe(2);
    expect(exitCode(report([app('web', 'docker', 'unknown', 'inspect-failed'), app('x', 'systemd', 'will-not-return', 'unit-not-enabled')]))).toBe(1);
  });
});

describe('the printed report', () => {
  it('gives each app that will not come back a fix that names it, and never one that acts on all', () => {
    const out = formatReport(report([
      app('shop-api', 'pm2', 'will-not-return', 'not-saved'),
      app('billing', 'systemd', 'will-not-return', 'unit-not-enabled'),
      app('cache', 'docker', 'will-not-return', 'restart-no'),
    ]), 'ok');
    expect(out).toContain('FAIL  pm2      shop-api');
    expect(out).toContain('sudo systemctl enable billing.service');
    expect(out).toContain('docker update --restart unless-stopped cache');
    expect(out).not.toMatch(/\ball\b/);
    expect(out).not.toMatch(/pm2 (kill|resurrect|delete|stop)/);
    expect(out).toContain('0 will come back, 3 will not, 0 unknown.');
  });

  it('prints no fix for an app that will come back', () => {
    const out = formatReport(report([app('shop-api', 'pm2', 'survives', 'saved')]), 'skipped');
    expect(out).not.toContain('fix:');
    expect(out).toContain('Docker not checked (add --docker).');
  });

  it('says Docker was not found, rather than nothing, when --docker finds no socket', () => {
    expect(formatReport(report([]), 'absent')).toContain('Docker: no socket');
  });

  it('says so when there was nothing to find, and when systemd is absent', () => {
    expect(formatReport(report([], false), 'skipped')).toMatch(/did not boot with systemd[\s\S]*No apps found/);
  });
});

describe('arguments', () => {
  const io = () => { const o = { out: '', err: '' }; return { o, io: { out: (s: string) => { o.out += s; }, err: (s: string) => { o.err += s; } } }; };
  let root = '';
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); root = ''; });

  it('rejects an unknown flag with 64', async () => {
    const { o, io: x } = io();
    expect(await main(['--fix'], x)).toBe(64);
    expect(o.err).toContain('Unknown argument: --fix');
  });

  it('prints help with 0', async () => {
    const { o, io: x } = io();
    expect(await main(['--help'], x)).toBe(0);
    expect(o.out).toContain('Read-only');
  });

  it('reads an empty machine as no apps, as JSON', async () => {
    root = mkdtempSync(join(tmpdir(), 'reboot-doctor-cli-'));
    const { o, io: x } = io();
    expect(await main(['--json'], x, root)).toBe(0);
    expect(JSON.parse(o.out)).toMatchObject({ apps: [], docker: 'absent' });
  });
});
