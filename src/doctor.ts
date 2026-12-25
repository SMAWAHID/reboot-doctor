import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { findPm2Daemons, inRoot, mapLimit, readPm2, type Pm2App, type Pm2DaemonSeen, type Pm2HomeRead, type Pm2Read } from './proc.js';
import { restartPolicyOf, type ContainerList } from './docker.js';

/**
 * The server doctor: will each app come back after this machine reboots, and when did each process
 * last start — so a caller can count restarts as start times that change.
 *
 * Read-only, and no pm2: every answer comes from files pm2 and
 * systemd already keep. The questions and where each answer is read:
 *
 *   pm2      a startup unit for the user whose home it is, enabled — the link systemctl enable makes
 *            in /etc/systemd/system/<target>.wants — that resurrects THIS home; and the app in that
 *            home's dump.pm2, which is the list a resurrect brings back, saved while not stopped:
 *            pm2 lists an app saved as stopped again after a reboot, but does not start it.
 *   systemd  an app process (node, python and the like) in a .service of its own, and that unit
 *            linked into a .wants directory.
 *   Docker   only when this tool may read Docker at all (--docker, and the user must be able to read the Docker socket): the container's restart
 *            policy, and docker.service enabled.
 *
 * Every answer is survives, will-not-return or unknown, each with a reason code from a fixed list —
 * codes rather than sentences, so a caller words them and validates a code against its own list,
 * and so thirty apps fit in one report. "unknown" is never a pass: an unreadable dump.pm2 or an
 * unreadable systemd directory says so.
 *
 * dump.pm2 is the one file here that holds secrets: pm2 saves every app's full environment in it. It
 * is read only for each entry's `name` and whether its `status` is stopped. The parsed text exists inside dumpNames and nowhere
 * else; nothing from it but names (and which of them are stopped) is kept, returned, logged or cached, a parse error's message is
 * never used (current Node quotes the text around the fault), and the read is capped in size.
 */

export type BootState = 'survives' | 'will-not-return' | 'unknown';

/** Why, for each runtime. bin/cli.ts words each one. */
export type BootReason =
  // pm2
  | 'saved' | 'no-startup' | 'startup-other-home' | 'startup-home-unclear' | 'no-dump' | 'not-saved' | 'saved-stopped'
  | 'dump-unreadable' | 'dump-too-large' | 'dump-unparseable' | 'owner-unknown'
  // systemd
  | 'unit-enabled' | 'unit-not-enabled'
  // docker
  | 'restart-always' | 'restart-unless-stopped' | 'restart-no' | 'restart-on-failure' | 'docker-not-enabled' | 'inspect-failed'
  // any
  | 'no-systemd' | 'units-unreadable';

export interface DoctorApp {
  runtime: 'pm2' | 'docker' | 'systemd';
  name: string;
  boot: BootState;
  why: BootReason;
  /** pm2 only: which of `homes` it came from, by position. */
  home?: number;
  /** pm2 only: each instance's [pm2 id, pid, start time in whole seconds since the epoch]. */
  starts?: Array<[number, number, number]>;
}

export interface DoctorHome {
  path: string;
  via: Pm2HomeRead['via'];
  aliases: string[];
  daemons: number;
  uid: number | null;
  apps: number | null;
  instances: number;
  stale: number;
}

export interface DoctorReport {
  apps: DoctorApp[];
  homes: DoctorHome[];
  /** Whether this tool could read Docker: the restart policies are reported only when it could. */
  docker: 'ok' | 'denied' | 'absent';
  /** Whether this machine booted with systemd, which every reboot answer here is read from. */
  systemd: boolean;
  /** True when a size cap was reached and some apps or homes are not in this report. */
  truncated: boolean;
}

/** The most of each a report carries. */
export const MAX_DOCTOR_APPS = 5000;
export const MAX_DOCTOR_HOMES = 64;
const MAX_INSTANCES = 8;
const MAX_UNITS = 1000;
/** dump.pm2 larger than this is not read. Fifteen apps with ordinary environments are tens of kilobytes. */
export const MAX_DUMP_BYTES = 8 * 1024 * 1024;
/** A unit file is a few hundred bytes. */
const MAX_UNIT_BYTES = 16 * 1024;
/** /etc/passwd on a big shared box is a few hundred lines. */
const MAX_PASSWD_BYTES = 1024 * 1024;

/** A user name as `pm2 startup` puts one in a unit's name: what useradd accepts, and nothing that could leave the directory. */
const USER_NAME = /^[a-z_][a-z0-9_-]{0,31}$/;
/** A unit name the doctor reports: systemd's own characters for a .service, nothing else. */
const UNIT_NAME = /^[A-Za-z0-9@._-]{1,64}\.service$/;
/** What reports as a name: the rule for a process name. */
const APP_NAME = /^[A-Za-z0-9._-]{1,64}$/;
/** A plain absolute path, as a unit's PM2_HOME is compared. */
const PLAIN_PATH = /^\/[A-Za-z0-9._@+/-]{0,1023}$/;

/**
 * Processes that are an app's runtime rather than the operating system's: what a systemd unit that
 * runs someone's app runs. A daemon of the distribution's own (sshd, cron, nginx) is not an app whose
 * reboot survival this answers; a node or python process in a .service of its own is.
 */
const APP_RUNTIME = /^(node|nodejs|bun|deno|python[0-9.]*|ruby[0-9.]*|php[0-9.]*|java|dotnet|gunicorn|uvicorn|puma|unicorn|hypercorn|daphne)$/;

/** Units that are never "an app" here: pm2's own (the apps under it are answered as pm2's), Docker's, a user's session. */
const NOT_AN_APP_UNIT = /^(pm2-.*|docker|containerd|snap\..*|user@.*|user-runtime-dir@.*|systemd-.*)\.service$/;

/** The .service a process runs in, from /proc/<pid>/cgroup, which anyone can read: cgroup v2 and v1 both. */
export function serviceUnitOf(cgroup: string): string | null {
  const m = /:\/system\.slice\/(?:[^/\n]+\.slice\/)*([^/\n]+\.service)(?:\/|$)/m.exec(cgroup);
  return m?.[1] && UNIT_NAME.test(m[1]) ? m[1] : null;
}

// ── systemd ─────────────────────────────────────────────────────────────────────

/**
 * Every unit linked into a .wants directory under /etc/systemd/system — what `systemctl enable`
 * makes, and what starts a unit at boot. One readdir per .wants directory, at most 64 of them, once
 * per report. null when /etc/systemd/system cannot be listed: "could not look", never "none enabled".
 */
export async function enabledUnits(root = '/'): Promise<Set<string> | null> {
  const base = inRoot(root, '/etc/systemd/system');
  const entries = await readdir(base).catch(() => null);
  if (!entries) return null;
  const units = new Set<string>();
  for (const dir of entries.filter((e) => e.endsWith('.wants')).slice(0, 64)) {
    for (const unit of (await readdir(`${base}/${dir}`).catch(() => [])) as string[]) units.add(unit);
  }
  return units;
}

/** Did this machine boot with systemd? The directory exists exactly then (sd_booted). */
async function systemdBooted(root: string): Promise<boolean> {
  return (await stat(inRoot(root, '/run/systemd/system')).catch(() => null))?.isDirectory() === true;
}

/** uid → user name and home directory, from /etc/passwd (world-readable, names and paths only). */
async function passwd(root: string): Promise<Map<number, { name: string; home: string }>> {
  const users = new Map<number, { name: string; home: string }>();
  const info = await stat(inRoot(root, '/etc/passwd')).catch(() => null);
  if (!info || info.size > MAX_PASSWD_BYTES) return users;
  const text = await readFile(inRoot(root, '/etc/passwd'), 'utf8').catch(() => '');
  for (const line of text.split('\n')) {
    const [name, , uid, , , home] = line.split(':');
    const id = Number(uid);
    if (name && Number.isInteger(id) && home && !users.has(id)) users.set(id, { name, home });
  }
  return users;
}

/**
 * Which pm2 home a `pm2-<user>.service` resurrects: its `Environment=PM2_HOME=` line, which `pm2
 * startup` always writes. The unit file is read capped and only that one line is taken from it; a
 * unit can carry other Environment= lines, and they are never kept. null when there is no such line
 * or the file cannot be read.
 */
async function startupHome(root: string, unit: string): Promise<string | null> {
  const path = inRoot(root, `/etc/systemd/system/${unit}`);
  const info = await stat(path).catch(() => null);
  if (!info || info.size > MAX_UNIT_BYTES) return null;
  const text = await readFile(path, 'utf8').catch(() => null);
  const home = text ? /^\s*Environment\s*=\s*"?PM2_HOME=([^"\s]+)"?\s*$/m.exec(text)?.[1] ?? null : null;
  return home && PLAIN_PATH.test(home) ? home : null;
}

async function realIn(root: string, path: string): Promise<string> {
  const real = await realpath(inRoot(root, path)).catch(() => null);
  if (real === null) return path;
  if (root === '/') return real;
  const base = await realpath(root).catch(() => root);
  return real.startsWith(base) ? (real.slice(base.length).replace(/\\/g, '/') || '/') : path;
}

// ── dump.pm2, names and stopped ones only ────────────────────────────────────────────────────────

export type DumpNames =
  /** `stopped`: the names whose every saved entry is stopped. A subset of `names`. */
  | { kind: 'ok'; names: Set<string>; stopped: Set<string> }
  | { kind: 'absent' | 'unreadable' | 'too-large' | 'unparseable' };

/**
 * The cache is the names of the last dump read for each home, and which are stopped, keyed by its size and mtime, so a dump
 * that has not changed is not parsed again every minute. Nothing else from the file
 * outlives the call that read it.
 */
const dumpCache = new Map<string, { size: number; mtimeMs: number; names: Set<string>; stopped: Set<string> }>();

/**
 * The app names in a pm2 home's dump.pm2 — the list `pm2 resurrect` brings back after a reboot.
 *
 * The file holds every app's full environment. It is read here, capped, parsed, and reduced to
 * each entry's `name` and whether it is stopped before this returns; the parsed array goes out of scope with the call.
 */
export async function dumpNames(home: string, root = '/'): Promise<DumpNames> {
  const path = inRoot(root, `${home}/dump.pm2`);
  let info;
  try {
    info = await stat(path);
  } catch (err) {
    return { kind: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unreadable' };
  }
  if (!info.isFile()) return { kind: 'unreadable' };
  if (info.size > MAX_DUMP_BYTES) return { kind: 'too-large' };
  const cached = dumpCache.get(path);
  if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return { kind: 'ok', names: new Set(cached.names), stopped: new Set(cached.stopped) };

  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return { kind: 'unreadable' };
  }
  if (text.length > MAX_DUMP_BYTES) return { kind: 'too-large' };
  const names = new Set<string>();
  const starts = new Set<string>();
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) return { kind: 'unparseable' };
    for (const entry of parsed.slice(0, 1000)) {
      const { name, status } = (entry ?? {}) as { name?: unknown; status?: unknown };
      if (typeof name !== 'string' || !APP_NAME.test(name)) continue;
      names.add(name);
      // pm2's resurrect starts every entry except one whose status is exactly this (God.prepare).
      if (status !== 'stopped') starts.add(name);
    }
  } catch {
    // The message is deliberately dropped: it can quote the file, and the file is secrets.
    return { kind: 'unparseable' };
  }
  const stopped = new Set([...names].filter((n) => !starts.has(n)));
  if (dumpCache.size > 32) dumpCache.clear();
  dumpCache.set(path, { size: info.size, mtimeMs: info.mtimeMs, names: new Set(names), stopped: new Set(stopped) });
  return { kind: 'ok', names, stopped };
}

// ── the verdicts ────────────────────────────────────────────────────────────────

type Verdict = { boot: BootState; why: BootReason };
type SavedList = Extract<DumpNames, { kind: 'ok' }>;

/**
 * Whether the apps of one pm2 home come back after a reboot: one answer for the home (no startup
 * unit, a dump that cannot be read) or, when the home's part holds, the answer per name from its dump.
 */
async function pm2HomeVerdict(
  home: Pm2HomeRead,
  ctx: { root: string; systemd: boolean; enabled: Set<string> | null; users: Map<number, { name: string; home: string }> },
): Promise<Verdict | SavedList> {
  if (!ctx.systemd) return { boot: 'unknown', why: 'no-systemd' };
  if (ctx.enabled === null) return { boot: 'unknown', why: 'units-unreadable' };
  const user = home.uid === null ? undefined : ctx.users.get(home.uid);
  if (!user || !USER_NAME.test(user.name)) return { boot: 'unknown', why: 'owner-unknown' };

  // `pm2 startup` names its unit after the user and links it into multi-user.target.wants.
  const unit = `pm2-${user.name}.service`;
  if (!ctx.enabled.has(unit)) return { boot: 'will-not-return', why: 'no-startup' };
  const resurrects = await startupHome(ctx.root, unit);
  if (resurrects !== null) {
    if ((await realIn(ctx.root, resurrects)) !== home.path) return { boot: 'will-not-return', why: 'startup-other-home' };
  } else if ((await realIn(ctx.root, `${user.home.replace(/\/+$/, '')}/.pm2`)) !== home.path) {
    // No PM2_HOME line: pm2 then uses ~/.pm2, and this home is somewhere else — or the unit could not be read.
    return { boot: 'unknown', why: 'startup-home-unclear' };
  }

  const dump = await dumpNames(home.path, ctx.root);
  switch (dump.kind) {
    case 'ok': return dump;
    case 'absent': return { boot: 'will-not-return', why: 'no-dump' };
    case 'unreadable': return { boot: 'unknown', why: 'dump-unreadable' };
    case 'too-large': return { boot: 'unknown', why: 'dump-too-large' };
    default: return { boot: 'unknown', why: 'dump-unparseable' };
  }
}

function startsOf(app: Pm2App): Array<[number, number, number]> {
  const out: Array<[number, number, number]> = [];
  for (const i of app.instances.slice(0, MAX_INSTANCES)) {
    if (i.pid !== null && i.startedAt !== null) out.push([i.id, i.pid, Math.round(i.startedAt / 1000)]);
  }
  return out;
}

/**
 * Restart policies, cached by container id for ten minutes: one inspect per container per ten
 * minutes rather than per run. A changed policy shows within ten minutes; a recreated
 * container is a new id and is read at once.
 */
const POLICY_TTL_MS = 10 * 60_000;
const policyCache = new Map<string, { at: number; policy: string | null }>();

async function cachedPolicy(id: string, socket: string, now: number): Promise<string | null> {
  const hit = policyCache.get(id);
  if (hit && now - hit.at < POLICY_TTL_MS) return hit.policy;
  const policy = await restartPolicyOf(id, { socket });
  if (policyCache.size > 256) policyCache.clear();
  policyCache.set(id, { at: now, policy });
  return policy;
}

function dockerVerdict(policy: string | null, dockerEnabled: boolean | null): Verdict {
  if (policy === null) return { boot: 'unknown', why: 'inspect-failed' };
  if (policy === 'no') return { boot: 'will-not-return', why: 'restart-no' };
  // Docker's documentation promises a daemon start brings back always and unless-stopped; for
  // on-failure it does not say, so neither does this.
  if (policy === 'on-failure') return { boot: 'unknown', why: 'restart-on-failure' };
  if (dockerEnabled === null) return { boot: 'unknown', why: 'units-unreadable' };
  // Not enabled, Docker may still be started by its socket when something asks — not something to promise.
  if (!dockerEnabled) return { boot: 'unknown', why: 'docker-not-enabled' };
  return { boot: 'survives', why: policy === 'always' ? 'restart-always' : 'restart-unless-stopped' };
}

/**
 * Everything the doctor reports, from the reads already made: pm2's homes and apps,
 * and Docker's list. Adds the walk of /proc for systemd apps (shared with finding pm2's daemons when
 * the caller lets this do both), the .wants listing, /etc/passwd, each startup unit's one line,
 * each dump's names and each container's policy.
 */
export async function doctorReport(input: {
  pm2: Pm2Read;
  /** The unit of every app-runtime process, from the same /proc walk that found pm2's daemons. */
  units: Set<string>;
  docker: ContainerList;
  root?: string;
  now?: number;
}): Promise<DoctorReport> {
  const root = input.root ?? '/';
  const systemd = await systemdBooted(root);
  const enabled = systemd ? await enabledUnits(root) : null;
  const users = await passwd(root);
  const ctx = { root, systemd, enabled, users };

  const homes = input.pm2.homes.slice(0, MAX_DOCTOR_HOMES);
  let truncated = input.pm2.homes.length > MAX_DOCTOR_HOMES || input.units.size >= MAX_UNITS;
  const apps: DoctorApp[] = [];

  const verdicts = new Map<string, Verdict | SavedList>();
  for (const home of homes) {
    if (home.apps !== null) verdicts.set(home.path, await pm2HomeVerdict(home, ctx));
  }
  for (const app of input.pm2.apps ?? []) {
    if (apps.length >= MAX_DOCTOR_APPS) { truncated = true; break; }
    const index = homes.findIndex((h) => h.path === app.home);
    const verdict = verdicts.get(app.home);
    if (index < 0 || !verdict || !APP_NAME.test(app.name)) continue;
    const boot: Verdict = 'boot' in verdict ? verdict
      : !verdict.names.has(app.name) ? { boot: 'will-not-return', why: 'not-saved' }
        : verdict.stopped.has(app.name) ? { boot: 'will-not-return', why: 'saved-stopped' }
          : { boot: 'survives', why: 'saved' };
    apps.push({ runtime: 'pm2', name: app.name, ...boot, home: index, starts: startsOf(app) });
  }

  for (const unit of [...input.units].sort().slice(0, MAX_UNITS)) {
    if (apps.length >= MAX_DOCTOR_APPS) { truncated = true; break; }
    const name = unit.replace(/\.service$/, '');
    if (!APP_NAME.test(name)) continue;
    const boot: Verdict = !systemd ? { boot: 'unknown', why: 'no-systemd' }
      : enabled === null ? { boot: 'unknown', why: 'units-unreadable' }
        : enabled.has(unit) ? { boot: 'survives', why: 'unit-enabled' } : { boot: 'will-not-return', why: 'unit-not-enabled' };
    apps.push({ runtime: 'systemd', name, ...boot });
  }

  if (input.docker.kind === 'ok') {
    const dockerEnabled = !systemd ? false : enabled === null ? null : enabled.has('docker.service');
    // A container that is not running is not one that has to come back.
    const running = input.docker.containers.filter((c) => c.status === 'running' && APP_NAME.test(c.name));
    const room = Math.max(0, MAX_DOCTOR_APPS - apps.length);
    if (running.length > room) truncated = true;
    const socket = input.docker.socket;
    const policies = await mapLimit(running.slice(0, room), 16, (c) => cachedPolicy(c.id, socket, input.now ?? Date.now()));
    for (const [i, container] of running.slice(0, room).entries()) {
      const policy = policies[i] ?? null;
      apps.push({ runtime: 'docker', name: container.name, ...(systemd ? dockerVerdict(policy, dockerEnabled) : { boot: 'unknown' as const, why: 'no-systemd' as const }) });
    }
  }

  return {
    apps,
    homes: homes.map((h) => ({ path: h.path, via: h.via, aliases: h.aliases, daemons: h.daemons, uid: h.uid, apps: h.apps, instances: h.instances, stale: h.stale })),
    docker: input.docker.kind,
    systemd,
    truncated,
  };
}

/**
 * One walk of /proc for one run: pm2's daemons, and the .service unit of every process that is
 * an app's runtime — read from its cgroup only for those, so the walk costs one cmdline read per
 * process and one cgroup read per node or python process.
 */
export async function walkForDoctor(root = '/'): Promise<{ daemons: Pm2DaemonSeen[]; units: Set<string> }> {
  const units = new Set<string>();
  const daemons = await findPm2Daemons(root, undefined, async (pid, argv) => {
    if (units.size >= MAX_UNITS) return;
    // pm2 sets an app's title to one spaced string ("node /srv/app/index.js"): its first word is the runtime.
    const runtime = (argv[0] ?? '').split(/\s+/)[0]!.split('/').pop() ?? '';
    if (!APP_RUNTIME.test(runtime)) return;
    const cgroup = await readFile(inRoot(root, `/proc/${pid}/cgroup`), 'utf8').catch(() => '');
    const unit = serviceUnitOf(cgroup);
    if (unit && !NOT_AN_APP_UNIT.test(unit)) units.add(unit);
  });
  return { daemons, units };
}

/** The whole doctor read for one run, given Docker's list the caller already has. */
export async function readDoctor(docker: ContainerList, root = '/'): Promise<{ pm2: Pm2Read; report: DoctorReport }> {
  const walk = await walkForDoctor(root);
  const pm2 = await readPm2({ root, daemons: walk.daemons });
  return { pm2, report: await doctorReport({ pm2, units: walk.units, docker, root }) };
}
