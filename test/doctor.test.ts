import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readPm2, readPm2Apps } from '../src/proc';
import { doctorReport, dumpNames, MAX_DUMP_BYTES, readDoctor, serviceUnitOf, walkForDoctor } from '../src/doctor';
import { listContainers } from '../src/docker';
import { containerId, startDockerStandIn } from './docker-standin';

/**
 * The server doctor's reads, against a machine built out of files: a /proc with daemons, app
 * processes and their start times, pm2 homes, /etc/systemd/system and /etc/passwd, rooted in a
 * scratch folder (proc.ts inRoot). The same code reads the real ones on a server.
 *
 * Above all, why a pm2 home's apps came back twice, reproduced — and what the doctor must never let
 * out of dump.pm2, which holds every app's environment.
 */

const isLinux = process.platform === 'linux';
/** chmod means nothing to root, and nothing on Windows. */
const canDeny = isLinux && typeof process.getuid === 'function' && process.getuid() !== 0;
const myUid = typeof process.getuid === 'function' ? process.getuid() : 0;

/** A value shaped like a credential, built at run time so no file holds one. */
const SECRET = ['pg', 'pass', 'w0rd', 'must-never-leave'].join('-');

/** The boot time every fake machine shares, in seconds since the epoch. */
const BOOT = Math.floor(Date.now() / 1000) - 86_400;

let roots: string[] = [];
afterEach(() => {
  for (const root of roots) {
    try { chmodSync(join(root, 'home/u/.pm2/dump.pm2'), 0o644); } catch { /* not every root has one */ }
    rmSync(root, { recursive: true, force: true });
  }
  roots = [];
});

function machine(): { root: string; put: (path: string, text: string, mtimeSec?: number) => void; proc: (pid: number, argv: string[], startSec: number, cgroup?: string) => void } {
  const root = mkdtempSync(join(tmpdir(), 'reboot-doctor-'));
  roots.push(root);
  const put = (path: string, text: string, mtimeSec?: number) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    if (mtimeSec !== undefined) utimesSync(file, mtimeSec, mtimeSec);
  };
  put('/proc/stat', `cpu  1 2 3 4\nbtime ${BOOT}\nprocesses 100\n`);
  // A process: its command line, and a stat whose field 22 puts its start `startSec` after boot.
  const proc = (pid: number, argv: string[], startSec: number, cgroup = '0::/user.slice/user-1000.slice/session-1.scope\n') => {
    put(`/proc/${pid}/cmdline`, `${argv.join('\0')}\0`);
    put(`/proc/${pid}/stat`, `${pid} (${(argv[0] ?? 'x').slice(0, 15)}) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${startSec * 100} 0 0\n`);
    put(`/proc/${pid}/cgroup`, cgroup);
  };
  return { root, put, proc };
}

const daemonTitle = (home: string) => [`PM2 v6.0.5: God Daemon (${home})`];

describe('why a pm2 home\'s apps came back twice', () => {
  it('ignores pid files left from before the daemon started: a reboot renumbers every app and leaves the old files', async () => {
    // The shape of a shared box after a reboot: the daemon resurrected fifteen apps whose ids had been
    // 15-29 as 0-14. pm2 never got to delete the old files (nothing exits cleanly in a reboot), so the
    // pid directory holds api-0.pid AND api-15.pid — and api-15.pid's pid, from the last boot, is now
    // some other process entirely.
    const m = machine();
    m.proc(100, daemonTitle('/home/u/.pm2'), 60);
    m.proc(200, ['node /srv/api/index.js'], 70);
    m.proc(300, ['sshd: someone'], 500);
    m.put('/home/u/.pm2/pids/api-0.pid', '200', BOOT + 71);
    m.put('/home/u/.pm2/pids/api-15.pid', '300', BOOT - 3600);

    const read = await readPm2({ root: m.root });
    expect(read.apps).toHaveLength(1);
    expect(read.apps![0]).toMatchObject({ name: 'api', status: 'online', pid: 200, instances: [{ id: 0, pid: 200 }] });
    expect(read.homes).toEqual([expect.objectContaining({ path: '/home/u/.pm2', via: 'daemon-title', daemons: 1, apps: 1, instances: 1, stale: 1 })]);
  });

  it('does not call a recycled pid the app: a process that started after its pid file was written is another one', async () => {
    const m = machine();
    m.proc(100, daemonTitle('/home/u/.pm2'), 60);
    // Written at 100 s after boot; the process now holding pid 300 started at 4000 s.
    m.proc(300, ['postgres'], 4000);
    m.put('/home/u/.pm2/pids/worker-3.pid', '300', BOOT + 100);
    const [app] = (await readPm2Apps({ root: m.root }))!;
    expect(app).toMatchObject({ name: 'worker', status: 'not running', pid: null, instances: [{ id: 3, pid: null, startedAt: null }] });
  });

  it('reads a cluster-mode app as one app with its instances, not one app per pm2 id', async () => {
    const m = machine();
    m.proc(100, daemonTitle('/home/u/.pm2'), 60);
    m.proc(201, ['node /srv/api/index.js'], 70);
    m.proc(202, ['node /srv/api/index.js'], 71);
    m.put('/home/u/.pm2/pids/api-0.pid', '201', BOOT + 70);
    m.put('/home/u/.pm2/pids/api-1.pid', '202', BOOT + 71);

    const apps = (await readPm2Apps({ root: m.root }))!;
    expect(apps).toHaveLength(1);
    expect(apps[0]!.instances.map((i) => [i.id, i.pid, i.startedAt])).toEqual([
      [0, 201, (BOOT + 70) * 1000],
      [1, 202, (BOOT + 71) * 1000],
    ]);
  });

  it('reads a home once when two daemons name it with the same title', async () => {
    const m = machine();
    m.proc(100, daemonTitle('/home/u/.pm2'), 60);
    m.proc(101, daemonTitle('/home/u/.pm2'), 61);
    m.proc(200, ['node /srv/api/index.js'], 70);
    m.put('/home/u/.pm2/pids/api-0.pid', '200', BOOT + 70);
    const read = await readPm2({ root: m.root });
    expect(read.apps).toHaveLength(1);
    expect(read.homes).toEqual([expect.objectContaining({ path: '/home/u/.pm2', daemons: 2, aliases: [] })]);
  });

  it('reads a home once when a title spells it with a trailing slash', async () => {
    const m = machine();
    m.proc(100, daemonTitle('/home/u/.pm2/'), 60);
    m.proc(101, daemonTitle('/home/u/.pm2'), 61);
    m.proc(200, ['node /srv/api/index.js'], 70);
    m.put('/home/u/.pm2/pids/api-0.pid', '200', BOOT + 70);
    const read = await readPm2({ root: m.root });
    expect(read.apps).toHaveLength(1);
    expect(read.homes).toHaveLength(1);
    expect(read.homes[0]!.aliases).toEqual(['/home/u/.pm2/']);
  });

  it.skipIf(!isLinux)('reads a home once when it is reached through a symlinked /home', async () => {
    const m = machine();
    m.proc(100, daemonTitle('/home/u/.pm2'), 60);
    m.proc(101, daemonTitle('/srv/home/u/.pm2'), 61);
    m.proc(200, ['node /srv/api/index.js'], 70);
    m.put('/srv/home/u/.pm2/pids/api-0.pid', '200', BOOT + 70);
    symlinkSync(join(m.root, 'srv/home'), join(m.root, 'home'));
    const read = await readPm2({ root: m.root });
    expect(read.apps).toHaveLength(1);
    expect(read.homes).toEqual([expect.objectContaining({ path: '/srv/home/u/.pm2', daemons: 2, aliases: ['/home/u/.pm2'] })]);
  });

  it('keeps two real homes apart, each app with the home it came from', async () => {
    const m = machine();
    m.proc(100, daemonTitle('/home/u/.pm2'), 60);
    m.proc(101, daemonTitle('/root/.pm2'), 61);
    m.proc(200, ['node /srv/api/index.js'], 70);
    m.proc(201, ['node /srv/api/index.js'], 71);
    m.put('/home/u/.pm2/pids/api-0.pid', '200', BOOT + 70);
    m.put('/root/.pm2/pids/api-0.pid', '201', BOOT + 71);
    const read = await readPm2({ root: m.root });
    expect(read.apps!.map((a) => [a.name, a.home])).toEqual([['api', '/home/u/.pm2'], ['api', '/root/.pm2']]);
  });
});

/** A machine with systemd, a user `u` owning /home/u/.pm2, and pm2's startup unit for u. */
function bootable(opts: { enabled?: boolean; unitHome?: string | null; dump?: unknown; systemd?: boolean } = {}) {
  const m = machine();
  if (opts.systemd !== false) mkdirSync(join(m.root, 'run/systemd/system'), { recursive: true });
  // u first: the first line for a uid wins, and on Windows (or as root) every file's uid is 0.
  m.put('/etc/passwd', `u:x:${myUid}:${myUid}::/home/u:/bin/bash\nroot:x:0:0:root:/root:/bin/bash\n`);
  const unitHome = opts.unitHome === undefined ? '/home/u/.pm2' : opts.unitHome;
  m.put('/etc/systemd/system/pm2-u.service', [
    '[Service]', 'User=u', 'Environment=PATH=/usr/bin:/bin',
    ...(unitHome ? [`Environment=PM2_HOME=${unitHome}`] : []),
    `Environment=DATABASE_URL=${SECRET}`, 'ExecStart=/usr/lib/node_modules/pm2/bin/pm2 resurrect', '',
  ].join('\n'));
  if (opts.enabled !== false) m.put('/etc/systemd/system/multi-user.target.wants/pm2-u.service', '');
  else mkdirSync(join(m.root, 'etc/systemd/system/multi-user.target.wants'), { recursive: true });
  m.proc(100, daemonTitle('/home/u/.pm2'), 60);
  m.proc(200, ['node /srv/api/index.js'], 70);
  m.proc(201, ['node /srv/web/index.js'], 80);
  m.put('/home/u/.pm2/pids/api-0.pid', '200', BOOT + 70);
  m.put('/home/u/.pm2/pids/web-1.pid', '201', BOOT + 80);
  const dump = opts.dump === undefined
    ? [{ name: 'api', pm2_env: { env: { DATABASE_URL: SECRET }, DATABASE_URL: SECRET } }]
    : opts.dump;
  if (dump !== null) m.put('/home/u/.pm2/dump.pm2', typeof dump === 'string' ? dump : JSON.stringify(dump));
  return m;
}

const report = async (root: string) => (await readDoctor({ kind: 'absent' }, root)).report;

describe('will each app come back after a reboot', () => {
  it('survives only with the startup unit enabled AND the name saved; the rest will not return', async () => {
    const m = bootable();
    const out = await report(m.root);
    expect(out.systemd).toBe(true);
    expect(out.apps).toEqual([
      { runtime: 'pm2', name: 'api', boot: 'survives', why: 'saved', home: 0, starts: [[0, 200, BOOT + 70]] },
      { runtime: 'pm2', name: 'web', boot: 'will-not-return', why: 'not-saved', home: 0, starts: [[1, 201, BOOT + 80]] },
    ]);
  });

  it('says no app returns when pm2 has no enabled startup unit for the home\'s user', async () => {
    const out = await report(bootable({ enabled: false }).root);
    expect(out.apps.map((a) => [a.name, a.boot, a.why])).toEqual([['api', 'will-not-return', 'no-startup'], ['web', 'will-not-return', 'no-startup']]);
  });

  it('says no app returns when the startup unit resurrects a different home', async () => {
    const out = await report(bootable({ unitHome: '/home/other/.pm2' }).root);
    expect(out.apps.every((a) => a.why === 'startup-other-home' && a.boot === 'will-not-return')).toBe(true);
  });

  it('falls back to ~/.pm2 when the unit names no PM2_HOME', async () => {
    const out = await report(bootable({ unitHome: null }).root);
    expect(out.apps[0]).toMatchObject({ boot: 'survives', why: 'saved' });
  });

  it('says an app saved as stopped will not return, though it runs now and its name is saved', async () => {
    const out = await report(bootable({ dump: [{ name: 'api', status: 'stopped' }, { name: 'web', status: 'online' }] }).root);
    expect(out.apps.map((a) => [a.name, a.boot, a.why])).toEqual([['api', 'will-not-return', 'saved-stopped'], ['web', 'survives', 'saved']]);
  });

  it('counts an app as returning when any saved instance starts, and when it was saved errored: pm2 skips only stopped', async () => {
    const m = bootable({ dump: [{ name: 'api', status: 'stopped' }, { name: 'api', status: 'online' }, { name: 'web', status: 'errored' }] });
    const first = await report(m.root);
    expect(first.apps.map((a) => a.why)).toEqual(['saved', 'saved']);
  });

  it('gives the same stopped answer from the cached names on the next read', async () => {
    const m = bootable({ dump: [{ name: 'api', status: 'stopped' }] });
    expect((await report(m.root)).apps).toEqual((await report(m.root)).apps);
    const again = await dumpNames('/home/u/.pm2', m.root);
    expect(again.kind === 'ok' && [...again.stopped]).toEqual(['api']);
  });

  it('says nothing was saved when there is no dump.pm2 at all', async () => {
    const out = await report(bootable({ dump: null }).root);
    expect(out.apps.every((a) => a.why === 'no-dump' && a.boot === 'will-not-return')).toBe(true);
  });

  it('is unknown, never a pass, on a machine that did not boot with systemd', async () => {
    const out = await report(bootable({ systemd: false }).root);
    expect(out.systemd).toBe(false);
    expect(out.apps.every((a) => a.boot === 'unknown' && a.why === 'no-systemd')).toBe(true);
  });

  it.skipIf(!canDeny)('is unknown, with the reason, when dump.pm2 cannot be read', async () => {
    const m = bootable();
    chmodSync(join(m.root, 'home/u/.pm2/dump.pm2'), 0o000);
    const out = await report(m.root);
    expect(out.apps.every((a) => a.boot === 'unknown' && a.why === 'dump-unreadable')).toBe(true);
  });
});

describe('dump.pm2 is read for names, and which are stopped, and nothing else', () => {
  it('never lets a value from the dump or the unit file into the report', async () => {
    const m = bootable();
    const body = JSON.stringify(await report(m.root));
    expect(body).toContain('"apps"');
    expect(body).not.toContain(SECRET);
    expect(body).not.toContain('DATABASE_URL');
  });

  it('keeps nothing from a dump it cannot parse — not even the parser\'s message, which quotes the file', async () => {
    const m = bootable({ dump: `[{"name":"api","pm2_env":{"DATABASE_URL":"${SECRET}" oops` });
    const names = await dumpNames('/home/u/.pm2', m.root);
    expect(names).toEqual({ kind: 'unparseable' });
    const out = await report(m.root);
    expect(out.apps.every((a) => a.why === 'dump-unparseable' && a.boot === 'unknown')).toBe(true);
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  it('does not read a dump over its size cap', async () => {
    const m = bootable({ dump: `[${' '.repeat(MAX_DUMP_BYTES)}]` });
    expect(await dumpNames('/home/u/.pm2', m.root)).toEqual({ kind: 'too-large' });
  });

  it('takes only names in the tool\'s character class', async () => {
    const m = bootable({ dump: [{ name: 'api' }, { name: 'has space' }, { name: SECRET.repeat(4) }, { nope: 1 }, null] });
    const names = await dumpNames('/home/u/.pm2', m.root);
    expect(names.kind === 'ok' && [...names.names]).toEqual(['api']);
  });
});

describe('apps systemd runs', () => {
  it('finds an app runtime in a .service of its own, and answers from its .wants link', async () => {
    const m = bootable();
    m.proc(400, ['/usr/bin/node', '/srv/billing/index.js'], 90, '0::/system.slice/billing.service\n');
    m.proc(401, ['/usr/bin/python3', '-m', 'reports'], 91, '1:name=systemd:/system.slice/reports.service\n');
    m.proc(402, ['/usr/sbin/sshd', '-D'], 5, '0::/system.slice/ssh.service\n');
    m.proc(403, ['/usr/bin/node', '/usr/lib/node_modules/pm2/lib/ProcessContainerFork.js'], 92, '0::/system.slice/pm2-u.service\n');
    m.put('/etc/systemd/system/multi-user.target.wants/billing.service', '');

    const walk = await walkForDoctor(m.root);
    expect([...walk.units].sort()).toEqual(['billing.service', 'reports.service']);
    const out = await report(m.root);
    expect(out.apps.filter((a) => a.runtime === 'systemd')).toEqual([
      { runtime: 'systemd', name: 'billing', boot: 'survives', why: 'unit-enabled' },
      { runtime: 'systemd', name: 'reports', boot: 'will-not-return', why: 'unit-not-enabled' },
    ]);
  });

  it('reads the unit from a cgroup line, v1 or v2, and nothing that is not a .service', () => {
    expect(serviceUnitOf('0::/system.slice/api.service\n')).toBe('api.service');
    expect(serviceUnitOf('12:pids:/x\n1:name=systemd:/system.slice/app.slice/api@1.service/sub\n')).toBe('api@1.service');
    expect(serviceUnitOf('0::/user.slice/user-1000.slice/session-3.scope\n')).toBeNull();
    expect(serviceUnitOf('0::/system.slice/$(boom).service\n')).toBeNull();
  });
});

describe('Docker, only through the opt-in read', () => {
  it('says nothing about containers it cannot read', async () => {
    const out = (await readDoctor({ kind: 'denied', socket: '/var/run/docker.sock' }, bootable().root)).report;
    expect(out.docker).toBe('denied');
    expect(out.apps.some((a) => a.runtime === 'docker')).toBe(false);
  });

  it('answers from each running container\'s restart policy, and keeps nothing else from inspect', async () => {
    const m = bootable();
    m.put('/etc/systemd/system/multi-user.target.wants/docker.service', '');
    const standin = await startDockerStandIn([
      { Id: containerId(), name: 'db', State: 'running', Labels: {}, ports: [], RestartPolicy: 'unless-stopped', Env: [`POSTGRES_PASSWORD=${SECRET}`] },
      { Id: containerId(), name: 'once', State: 'running', Labels: {}, ports: [], RestartPolicy: '' },
      { Id: containerId(), name: 'flaky', State: 'running', Labels: {}, ports: [], RestartPolicy: 'on-failure' },
      { Id: containerId(), name: 'gone', State: 'exited', Labels: {}, ports: [], RestartPolicy: 'always' },
    ]);
    try {
      const list = await listContainers({ socket: standin.socket });
      const out = (await readDoctor(list, m.root)).report;
      expect(out.docker).toBe('ok');
      expect(out.apps.filter((a) => a.runtime === 'docker')).toEqual([
        { runtime: 'docker', name: 'db', boot: 'survives', why: 'restart-unless-stopped' },
        { runtime: 'docker', name: 'once', boot: 'will-not-return', why: 'restart-no' },
        { runtime: 'docker', name: 'flaky', boot: 'unknown', why: 'restart-on-failure' },
      ]);
      expect(JSON.stringify(out)).not.toContain(SECRET);
      expect(standin.requests.every((r) => r.startsWith('GET '))).toBe(true);
    } finally {
      await standin.close();
    }
  });
});

describe('doctorReport on its own', () => {
  it('reports pm2 apps only from homes it could read', async () => {
    const out = await doctorReport({ pm2: { apps: null, homes: [{ path: '/home/x/.pm2', via: 'daemon-title', aliases: [], daemons: 1, uid: null, apps: null, instances: 0, stale: 0 }] }, units: new Set(), docker: { kind: 'absent' }, root: bootable().root });
    expect(out.apps).toEqual([]);
    expect(out.homes).toEqual([{ path: '/home/x/.pm2', via: 'daemon-title', aliases: [], daemons: 1, uid: null, apps: null, instances: 0, stale: 0 }]);
  });
});

describe('at the size of a real shared server', () => {
  it('reports 500 pm2 apps and 200 systemd services, every one, quickly', async () => {
    const m = bootable();
    for (let i = 0; i < 500; i += 1) {
      m.proc(1000 + i, [`node /srv/app-${i}/index.js`], 90);
      m.put(`/home/u/.pm2/pids/app-${i}-${i + 2}.pid`, String(1000 + i), BOOT + 90);
    }
    for (let i = 0; i < 200; i += 1) {
      m.proc(5000 + i, ['python3', `/opt/svc-${i}/main.py`], 90, `0::/system.slice/svc-${i}.service\n`);
      if (i % 2 === 0) m.put(`/etc/systemd/system/multi-user.target.wants/svc-${i}.service`, '');
    }
    const t = performance.now();
    const out = await report(m.root);
    const ms = performance.now() - t;
    expect(out.apps.filter((a) => a.runtime === 'pm2')).toHaveLength(502);
    expect(out.apps.filter((a) => a.runtime === 'systemd')).toHaveLength(200);
    expect(out.apps.filter((a) => a.runtime === 'systemd' && a.boot === 'survives')).toHaveLength(100);
    expect(out.truncated).toBe(false);
    console.log(`700 apps read in ${ms.toFixed(0)} ms`);
    expect(ms).toBeLessThan(10_000);
  }, 60_000);
});
