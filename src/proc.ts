import { readdir, readFile, realpath, stat } from 'node:fs/promises';

/**
 * Reading pm2's state from files and /proc, without running pm2.
 *
 * Every pm2 subcommand STARTS the pm2 daemon when none is running, so a read-only tool must never
 * invoke pm2. And pm2 is per-user: the daemon an app runs under belongs to whichever account started
 * it. /proc is the one source that is true regardless of who started a process and who is asking,
 * and each pm2 home's files (dump.pm2, pids/) say the rest.
 */

/**
 * One pm2 process. An app has one per instance: cluster mode runs several under one name, each with
 * its own pm2 id, its own pid file and its own pid.
 */
export interface Pm2Instance {
  /** pm2's id for it, from the pid file's name `<name>-<id>.pid`. */
  id: number;
  /** The live process. null when the one recorded is not running, or the pid now belongs to something else. */
  pid: number | null;
  /** When that process started, in ms since the epoch. null when it is not running or could not be read. */
  startedAt: number | null;
}

/** What pm2 records about one app, read from its own files rather than from pm2 itself. */
export interface Pm2App {
  name: string;
  status: string;
  /** The first live instance's pid: what a check that looks at "the" process of an app reads. */
  pid: number | null;
  /** null when the source could not say. Never 0 as a stand-in — that would be a claim. */
  restarts: number | null;
  errLog: string | null;
  /** Every instance pm2 has under this name, by id. Never empty. */
  instances: Pm2Instance[];
  /** The real path of the pm2 home it was read from. */
  home: string;
}

/**
 * Where the reads are rooted. '/' on a server, always: nothing a person runs sets anything
 * else. The tests root it in a scratch tree that holds a /proc, homes and /etc made of files, which is
 * how a machine with two daemons, stale pid files and a symlinked /home is built without one.
 */
export const inRoot = (root: string, path: string): string => (root === '/' ? path : `${root.replace(/[\\/]+$/, '')}${path}`);

/** The kernel's boot time in ms since the epoch, from /proc/stat's btime. null when unreadable. */
export async function bootTimeMs(root = '/'): Promise<number | null> {
  const raw = await readFile(inRoot(root, '/proc/stat'), 'utf8').catch(() => null);
  const btime = Number(/^btime\s+(\d+)/m.exec(raw ?? '')?.[1]);
  return Number.isFinite(btime) && btime > 0 ? btime * 1000 : null;
}

/**
 * When a process started, in ms since the epoch: /proc/<pid>/stat field 22 (clock ticks since boot)
 * on top of the boot time. processStartedAt below says why the fields are read after the LAST `)`,
 * and why a tick is taken as 10 ms (USER_HZ 100). One boot-time read serves every pid asked about, so
 * a run reading thirty instances reads /proc/stat once rather than thirty times.
 */
export async function startedAtMs(pid: number, boot: number | null, root = '/'): Promise<number | null> {
  if (boot === null || !Number.isInteger(pid) || pid <= 0) return null;
  const stat = await readFile(inRoot(root, `/proc/${pid}/stat`), 'utf8').catch(() => null);
  if (!stat) return null;
  const ticks = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]);
  return Number.isFinite(ticks) && ticks >= 0 ? Math.round(boot + ticks * 10) : null;
}

/** A pm2 God Daemon seen on the process table: its pid, the home its title names, and when it started. */
export interface Pm2DaemonSeen { pid: number; home: string; startedAt: number | null }

/** A home as a daemon's title names it: absolute, printable, no NUL, of sane length. Anything else is not a path to read. */
const TITLE_HOME = /^\/[^\0\n]{0,1023}$/;

/**
 * Every pm2 daemon on the machine, from one walk of /proc.
 *
 * pm2's daemon puts its own home directory in its process title — it appears on the process table as
 * "PM2 v6.0.5: God Daemon (/home/ubuntu/.pm2)". Reading it from there is exact, and beats guessing at
 * /root/.pm2 and each home directory in turn, which is wrong the moment someone runs their app as a
 * user nobody thought of. It is the ONLY way this tool finds a pm2 home: there is no second rule
 * (no default paths, no environ, no cwd) through which the same home could be reached twice.
 */
/**
 * `fn` over every item, at most `limit` at a time, results in input order. A server with a
 * thousand processes is a thousand small reads; one after another they took about a second
 * (measured on a 1,028-process Linux box), and none of them depends on another.
 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const READ_CONCURRENCY = 64;

export async function findPm2Daemons(
  root = '/',
  boot?: number | null,
  /** Shown every other process's command line on the same walk (the doctor's systemd apps), so /proc is walked once. */
  visit?: (pid: number, argv: string[]) => Promise<void>,
): Promise<Pm2DaemonSeen[]> {
  const entries = await readdir(inRoot(root, '/proc')).catch(() => null);
  if (!entries) return [];
  const started = boot === undefined ? await bootTimeMs(root) : boot;
  const seen = await mapLimit(entries.filter((e) => /^\d+$/.test(e)), READ_CONCURRENCY, async (entry): Promise<Pm2DaemonSeen | null> => {
    const argv = (await readFile(inRoot(root, `/proc/${entry}/cmdline`), 'utf8').catch(() => '')).split('\0').filter(Boolean);
    const home = /God Daemon \(([^)]+)\)/.exec(argv.join(' '))?.[1];
    if (!home || !TITLE_HOME.test(home)) {
      if (visit && argv.length > 0) await visit(Number(entry), argv);
      return null;
    }
    return { pid: Number(entry), home, startedAt: await startedAtMs(Number(entry), started, root) };
  });
  return seen.filter((d): d is Pm2DaemonSeen => d !== null);
}

/** Every pm2 home a daemon's title names, each once. */
export async function findPm2Homes(): Promise<string[]> {
  return [...new Set((await findPm2Daemons()).map((d) => d.home))];
}

/**
 * The first pm2 home found. Kept for callers that only need somewhere to point a person at.
 *
 * ALL of them is the right answer for anything that has to be correct: a machine can have a daemon
 * under /home/ubuntu and another under /root, and reading only the first misses every app in the
 * second.
 */
export async function findPm2Home(): Promise<string | null> {
  return (await findPm2Homes())[0] ?? null;
}

/**
 * How much earlier than its daemon a pid file may be written and still be that daemon's. pm2 writes
 * an app's pid file just after it forks it, which is always after the daemon started; the daemon's
 * start is read in clock ticks on top of a boot time the kernel rounds to the second, so a few
 * seconds absorbs that and nothing a real stale file could ever be.
 */
const STALE_SLACK_MS = 5_000;

/** What one home's pid directory held: the apps, and how many pid files were left over from before. */
interface PidsRead { apps: Pm2App[]; stale: number }

/**
 * Read pm2's process list from the pid directory.
 *
 * This is the preferred route, and the reason is worth stating plainly: `$PM2_HOME/pids` gives the
 * names and the pids and CONTAINS NO ENVIRONMENT VALUES. Every filename is `<name>-<id>.pid` and
 * every file is a number. dump.pm2 answers the same question but carries every service's full
 * environment — database URLs, API keys — in the same read.
 *
 * That is why the pid files, not dump.pm2, are the source for what is running: two directories
 * that cannot leak a credential, rather than a file that is nothing but credentials with a process
 * list attached.
 *
 * Two things in that directory are not one app each, and both used to be reported as if they were —
 * which is why a shared box's fifteen apps came back as thirty:
 *
 *   - Cluster mode. `instances: 2` is one app with two pm2 ids, so two files, `api-0.pid` and
 *     `api-1.pid`. They are one app here, with both instances under it.
 *   - Files from before. pm2 deletes an app's pid file when the process exits under a daemon that is
 *     running — but a reboot, or a daemon killed outright, exits nothing, so every file stays. The
 *     next daemon resurrects the saved list and numbers it afresh from 0, so an app that was id 15 is
 *     id 0 now: `api-0.pid` is written and `api-15.pid` is still there. Its pid, from the last boot,
 *     can by now belong to any process at all, which the old read took as the app being "online".
 *     A pid file written before the daemon that reads this home started cannot describe anything it
 *     runs, so it is not read as an app; it is counted, so the doctor can say they are there.
 *
 * `since` is that daemon's start (the earliest, if two name the same home), or the boot time when no
 * daemon's start could be read. And a pid whose process started well after its pid file was written
 * is a different process that was given the same number: not this app, so not running.
 */
async function readPm2Pids(home: string, since: number | null, boot: number | null, root: string): Promise<PidsRead | null> {
  const dir = inRoot(root, `${home}/pids`);
  const files = await readdir(dir).catch(() => null);
  if (!files) return null;

  const byName = new Map<string, Array<{ id: number; pid: number | null; startedAt: number | null }>>();
  let stale = 0;
  // The reads in parallel, then the fold in sorted order exactly as before.
  const pidFiles = files.sort().filter((f) => /^(.+)-(\d+)\.pid$/.test(f));
  const reads = await mapLimit(pidFiles, READ_CONCURRENCY, async (file) => {
    const written = (await stat(`${dir}/${file}`).catch(() => null))?.mtimeMs ?? null;
    if (written !== null && since !== null && written < since - STALE_SLACK_MS) return { file, written, stale: true as const };
    const raw = await readFile(`${dir}/${file}`, 'utf8').catch(() => null);
    const recorded = raw === null ? NaN : Number(raw.trim());
    const startedAt = Number.isInteger(recorded) && recorded > 0 ? await startedAtMs(recorded, boot, root) : null;
    return { file, written, stale: false as const, recorded, startedAt };
  });
  for (const read of reads) {
    const [, name, idText] = /^(.+)-(\d+)\.pid$/.exec(read.file)!;
    if (!name || !idText) continue;
    if (read.stale) { stale += 1; continue; }
    const { written, recorded, startedAt } = read;
    // pm2 leaves the pid file behind when a process dies unexpectedly, so the file existing is
    // "pm2 knows this app" and the pid being alive is "it is running". Reporting the first as the
    // second is the false green this check exists to prevent. A process that started after the file
    // was written is another process with a recycled number.
    const reused = startedAt !== null && written !== null && startedAt > written + STALE_SLACK_MS;
    const live = startedAt !== null && !reused;
    const list = byName.get(name) ?? [];
    list.push({ id: Number(idText), pid: live ? recorded : null, startedAt: live ? startedAt : null });
    byName.set(name, list);
  }

  const apps: Pm2App[] = [];
  for (const [name, instances] of byName) {
    instances.sort((a, b) => a.id - b.id);
    const first = instances.find((i) => i.pid !== null) ?? null;
    apps.push({
      name,
      status: first ? 'online' : 'not running',
      pid: first?.pid ?? null,
      // Not knowable from the pid directory. null, never 0 — "it has never restarted" is a claim,
      // and this route cannot make it.
      restarts: null,
      // pm2's default layout. Derived rather than read from dump.pm2, so the log tail costs no
      // access to anything holding a value.
      errLog: `${home}/logs/${name}-error-${(first ?? instances[0]!).id}.log`,
      instances,
      home,
    });
  }
  return { apps, stale };
}

/**
 * dump.pm2, when the pid directory cannot be read: names, ids, pids, status, restart count and the
 * log path. Deliberately NOT read from it: `env`, which pm2 stores in full alongside everything else.
 * This tool never holds the value of an environment variable, and a file being
 * readable is not a reason to read it. A parse error's message is never used: in current Node it
 * quotes the text around the fault, which here is somebody's environment.
 */
async function readPm2Dump(home: string, boot: number | null, root: string): Promise<Pm2App[] | null> {
  const raw = await readFile(inRoot(root, `${home}/dump.pm2`), 'utf8').catch(() => null);
  if (raw === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;

  const byName = new Map<string, Pm2App>();
  for (const item of parsed) {
    const app = item as { name?: unknown; pid?: unknown; pm2_env?: Record<string, unknown> };
    if (typeof app?.name !== 'string') continue;
    const env = app.pm2_env ?? {};
    const pid = typeof app.pid === 'number' && Number.isInteger(app.pid) && app.pid > 0 ? app.pid : null;
    const id = typeof env.pm_id === 'number' && Number.isInteger(env.pm_id) ? env.pm_id : 0;
    const instance: Pm2Instance = { id, pid, startedAt: pid === null ? null : await startedAtMs(pid, boot, root) };
    const known = byName.get(app.name);
    if (known) {
      known.instances.push(instance);
      continue;
    }
    byName.set(app.name, {
      name: app.name,
      status: typeof env.status === 'string' ? env.status : 'unknown',
      pid,
      restarts: Number(env.restart_time ?? 0) || 0,
      errLog: typeof env.pm_err_log_path === 'string' ? env.pm_err_log_path : null,
      instances: [instance],
      home,
    });
  }
  return [...byName.values()];
}

/**
 * One pm2 home as the tool read it, for the doctor: its real path, how it was found, by how many
 * daemons and under which other spellings, whose it is, and what came out of it. Names and numbers
 * and the path pm2's own title prints — nothing read from inside a file.
 */
export interface Pm2HomeRead {
  path: string;
  /** The rule that found it. There is one: a God Daemon's process title (findPm2Daemons). */
  via: 'daemon-title' | 'given';
  /** Other spellings daemon titles used for this same directory (a symlink, a trailing slash). */
  aliases: string[];
  /** How many daemons name it. More than one is two pm2s fighting over one home. */
  daemons: number;
  uid: number | null;
  /** Apps read from it; null when it could not be read at all. */
  apps: number | null;
  instances: number;
  /** Pid files ignored as written before its daemon started (readPm2Pids). */
  stale: number;
}

export interface Pm2Read {
  /** Every app, from every home. null when not one home could be read. */
  apps: Pm2App[] | null;
  homes: Pm2HomeRead[];
}

/** A path inside `root`, resolved through every symlink, as the machine would name it; null when it cannot be. */
async function realPathIn(root: string, path: string): Promise<string | null> {
  const real = await realpath(inRoot(root, path)).catch(() => null);
  if (real === null || root === '/') return real;
  const base = await realpath(root).catch(() => root);
  return real.startsWith(base) ? (real.slice(base.length).replace(/\\/g, '/') || '/') : null;
}

/**
 * Read every pm2 on the machine: each home once, by its real path, however many daemon titles name
 * it and however they spell it.
 *
 * `daemons` is the walk the caller already did (the doctor walks /proc once for this and the
 * doctor); left out, it is done here. `home` reads one home and nothing else.
 */
export async function readPm2(opts: { home?: string; root?: string; daemons?: Pm2DaemonSeen[] } = {}): Promise<Pm2Read> {
  const root = opts.root ?? '/';
  const boot = await bootTimeMs(root);
  const daemons = opts.home
    ? [{ pid: 0, home: opts.home, startedAt: null }]
    : opts.daemons ?? await findPm2Daemons(root, boot);

  // Every pm2 on the machine, not the first one found. A server with a daemon under /root and
  // another under /home/ubuntu is ordinary — one for services installed as root, one for a user's
  // own — and reading only one reports the other's services as absent. One home read once, however
  // many daemon command lines name it.
  const byReal = new Map<string, { named: Set<string>; daemons: number; starts: Array<number | null> }>();
  for (const daemon of daemons) {
    const real = (await realPathIn(root, daemon.home)) ?? daemon.home;
    const entry = byReal.get(real) ?? { named: new Set<string>(), daemons: 0, starts: [] };
    entry.named.add(daemon.home);
    if (daemon.pid > 0) entry.daemons += 1;
    entry.starts.push(daemon.startedAt);
    byReal.set(real, entry);
  }

  const apps: Pm2App[] = [];
  const homes: Pm2HomeRead[] = [];
  let readAny = false;
  for (const [path, entry] of byReal) {
    // The oldest daemon's start, so a second daemon cannot make the first one's files look stale; the
    // boot time when any start is unknown, which only ever reads more files, never fewer.
    const known = entry.starts.filter((s): s is number => s !== null);
    const since = known.length === entry.starts.length && known.length > 0 ? Math.min(...known) : boot;
    const fromPids = await readPm2Pids(path, since, boot, root);
    const read = fromPids ?? (await readPm2Dump(path, boot, root).then((list) => (list ? { apps: list, stale: 0 } : null)));
    const uid = (await stat(inRoot(root, path)).catch(() => null))?.uid ?? null;
    homes.push({
      path,
      via: opts.home ? 'given' : 'daemon-title',
      aliases: [...entry.named].filter((n) => n !== path).slice(0, 3),
      daemons: entry.daemons,
      uid: typeof uid === 'number' ? uid : null,
      apps: read ? read.apps.length : null,
      instances: read ? read.apps.reduce((n, a) => n + a.instances.length, 0) : 0,
      stale: read?.stale ?? 0,
    });
    if (!read) continue;
    readAny = true;
    apps.push(...read.apps);
  }

  // null still means "could not read any of them", which is what the caller turns into an honest
  // "I was unable to look" rather than "it is not running".
  return { apps: readAny ? apps : null, homes };
}

/**
 * Read pm2's process list, preferring the route that cannot expose a secret.
 *
 * The tool must never invoke pm2 itself, for the reasons at the top of this file. So it reads
 * pm2's own files: the pid directory first, and dump.pm2 only if that is unavailable.
 *
 * Returns null when pm2's state cannot be read at all — usually because home directories are 0750
 * on Ubuntu and this tool is a different user. That is a permissions fact to report to an operator
 * verbatim, never something to paper over with a guess.
 */
export async function readPm2Apps(opts: { home?: string; root?: string } = {}): Promise<Pm2App[] | null> {
  return (await readPm2(opts)).apps;
}

