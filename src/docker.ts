import { request } from 'node:http';
import { access } from 'node:fs/promises';
import { isComposeProject, isComposeService } from './compose-names.js';

/**
 * Seeing Docker containers, without running `docker`.
 *
 * Same rule as pm2: the tool asks the daemon what exists, it does not invoke a CLI that could
 * start something. Docker's API is HTTP over a unix socket, so listing containers is a plain GET
 * and there is no way for a bug here to create, stop or modify anything.
 *
 * The permission story is genuinely different from pm2's, and it is worth being blunt about why.
 *
 * /var/run/docker.sock is `srw-rw---- root docker`, so reading it means being in the `docker` group
 * — and membership of that group is equivalent to root. Anyone in it can start a container that
 * mounts the host filesystem and read or write anything on the machine. There is no read-only mode
 * and no narrower grant: Docker's socket is all-or-nothing.
 *
 * So reboot-doctor reads Docker only with --docker, and only when the user running it can already
 * read the socket. It never asks for the group or adds anyone to it.
 *
 * When it has not been granted, every function here reports that it could not look. Never that
 * nothing is running.
 *
 * Everything in this file is a GET. test/docker.test.ts reads this file and fails if any other
 * HTTP method appears in it.
 */

export interface DockerContainer {
  name: string;
  /** running | exited | paused | restarting | created — Docker's own vocabulary, not ours. */
  status: string;
  ports: number[];
}

/**
 * What Compose wrote on a container, each label checked against what Compose itself writes, or left
 * out. Read from Docker, which is to say from whoever could start a container on this machine: a
 * label is text someone chose, so a value that is not exactly Compose's shape is not used at all.
 */
export interface ComposeLabels {
  project: string;
  service: string;
  /** The project's folder: `com.docker.compose.project.working_dir`. Null when absent or not a plain absolute path. */
  workingDir: string | null;
  /** `com.docker.compose.project.config_files`, split on commas. Null when absent or any one is not a plain absolute path. */
  configFiles: string[] | null;
  /** `com.docker.compose.project.environment_file`, as written (absent on older Compose). Null when absent. */
  environmentFile: string | null;
  /** `com.docker.compose.config-hash`: Compose's hash of the service's configuration when the container was made. */
  configHash: string | null;
  /** A `docker compose run` container, not the service's own. */
  oneoff: boolean;
}

/** One container from the list, with what the checks need to name it. Not sent anywhere as it is. */
export interface ContainerEntry {
  id: string;
  name: string;
  status: string;
  ports: number[];
  compose: ComposeLabels | null;
}

export type DockerRead =
  | { kind: 'ok'; containers: DockerContainer[] }
  /** Docker is not installed, or its socket is somewhere else. Nothing to say. */
  | { kind: 'absent' }
  /** The socket is there and we cannot read it. An operator can fix this; a guess cannot. */
  | { kind: 'denied'; socket: string };

export type ContainerList =
  | { kind: 'ok'; socket: string; containers: ContainerEntry[] }
  | { kind: 'absent' }
  | { kind: 'denied'; socket: string };

/**
 * Where to ask. Left empty, the fixed system sockets are looked for, which is all a real run ever
 * does: nothing it is sent can name a socket. Tests name a stand-in Docker API's socket or named pipe.
 */
export interface DockerAccess { socket?: string }

export const DOCKER_SOCKETS = ['/var/run/docker.sock', '/run/docker.sock'] as const;
const TIMEOUT_MS = 5_000;
/**
 * A daemon with thousands of containers must not be able to exhaust this process's memory through a
 * routine observation. A response cut at this length does not parse, and is read as "could not look".
 */
const BODY_LIMIT = 32_000_000;

/** GET a path on the Docker socket. Read-only by construction: this only ever issues GET. */
function getJson(socketPath: string, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath, path, method: 'GET', headers: { Host: 'localhost' }, timeout: TIMEOUT_MS },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => { if (body.length < BODY_LIMIT) body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('timeout', () => { req.destroy(new Error('timed out')); });
    req.on('error', reject);
    req.end();
  });
}

async function findSocket(): Promise<string | null> {
  for (const socket of DOCKER_SOCKETS) {
    try {
      await access(socket);
      return socket;
    } catch {
      continue;
    }
  }
  return null;
}

/** A GET whose answer is JSON, or null for anything else: refused, stopped, unreadable or cut short. */
async function getParsed(socket: string, path: string): Promise<unknown | null> {
  let response: { status: number; body: string };
  try {
    response = await getJson(socket, path);
  } catch {
    // EACCES is the ordinary case — the tool is not in the docker group, by design. Anything else —
    // the daemon is stopped, the socket is stale — is also "could not look".
    return null;
  }
  if (response.status !== 200) return null;
  try {
    return JSON.parse(response.body) as unknown;
  } catch {
    return null;
  }
}

/**
 * A path as a label may give one and this tool will use it: absolute, plain characters, no `.` or
 * `..` segment, no doubled or trailing slash. What Compose writes for a project on disk always is.
 */
export function isPlainPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 2 || value.length > 1024) return false;
  if (!/^\/[A-Za-z0-9._@+/-]+$/.test(value) || value.endsWith('/') || value.includes('//')) return false;
  return value.split('/').slice(1).every((segment) => segment !== '.' && segment !== '..');
}

/** Compose's labels on one container, each to Compose's own shape, or null when it was not made by Compose. */
export function composeLabelsOf(raw: unknown): ComposeLabels | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const labels = raw as Record<string, unknown>;
  const project = labels['com.docker.compose.project'];
  const service = labels['com.docker.compose.service'];
  if (!isComposeProject(project) || !isComposeService(service)) return null;
  const dir = labels['com.docker.compose.project.working_dir'];
  const files = labels['com.docker.compose.project.config_files'];
  const split = typeof files === 'string' ? files.split(',') : [];
  const env = labels['com.docker.compose.project.environment_file'];
  const hash = labels['com.docker.compose.config-hash'];
  return {
    project,
    service,
    workingDir: isPlainPath(dir) ? dir : null,
    configFiles: split.length > 0 && split.length <= 8 && split.every(isPlainPath) ? split : null,
    environmentFile: typeof env === 'string' && env.length <= 4096 ? env : null,
    configHash: typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash) ? hash : null,
    oneoff: labels['com.docker.compose.oneoff'] === 'True',
  };
}

/** The host-side TCP ports one container publishes, from the list's `Ports`. */
function publishedPorts(raw: unknown): number[] {
  const ports = new Set<number>();
  if (Array.isArray(raw)) {
    for (const p of raw) {
      // PublicPort is the host-side port, which is the one anything outside the container can reach
      // and therefore the one worth reporting. PrivatePort is only meaningful inside Docker's network.
      const port = (p as { PublicPort?: unknown }).PublicPort;
      if (typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535) ports.add(port);
    }
  }
  return [...ports].sort((a, b) => a - b);
}

/**
 * Every container Docker knows about, running or not, with its id and Compose labels.
 *
 * `all=1` deliberately: a container that exited is the single most useful thing to report when
 * someone asks why their service is not up, and omitting it would make a crashed container
 * indistinguishable from one that was never deployed.
 */
export async function listContainers(docker: DockerAccess = {}): Promise<ContainerList> {
  const socket = docker.socket ?? await findSocket();
  if (!socket) return { kind: 'absent' };
  const parsed = await getParsed(socket, '/containers/json?all=1');
  if (!Array.isArray(parsed)) return { kind: 'denied', socket };

  const containers: ContainerEntry[] = [];
  for (const item of parsed.slice(0, 5000)) {
    const c = item as { Id?: unknown; Names?: unknown; State?: unknown; Ports?: unknown; Labels?: unknown };
    if (typeof c.Id !== 'string' || !/^[0-9a-f]{64}$/.test(c.Id)) continue;
    // Docker returns names with a leading slash: "/shop-api". The name a person typed has none,
    // so the slash comes off.
    const names = Array.isArray(c.Names) ? c.Names : [];
    const raw = names.find((n): n is string => typeof n === 'string');
    if (!raw) continue;
    const name = raw.replace(/^\//, '');
    if (!name) continue;
    containers.push({
      id: c.Id,
      name,
      status: typeof c.State === 'string' ? c.State : 'unknown',
      ports: publishedPorts(c.Ports),
      compose: composeLabelsOf(c.Labels),
    });
  }
  return { kind: 'ok', socket, containers };
}

/**
 * Every container Docker knows about, as a caller may
 * always seen them: a name, a status and the published ports. Nothing more leaves this function —
 * ids and labels are for the checks that name a container, not for every report.
 */
export async function readDockerContainers(docker: DockerAccess = {}): Promise<DockerRead> {
  const list = await listContainers(docker);
  if (list.kind !== 'ok') return list;
  return { kind: 'ok', containers: list.containers.map(({ name, status, ports }) => ({ name, status, ports })) };
}

/** One bind mount: a folder on this server, and where the container sees it. */
export interface BindMount { source: string; destination: string }

/** What a check needs to know about one container. Environment variable NAMES only. */
export interface ContainerFacts {
  id: string;
  name: string;
  running: boolean;
  /** The container's first process, as this server's /proc numbers it. */
  pid: number | null;
  startedAt: Date | null;
  /** The names in its environment. Never a value: they are dropped in the function that reads them. */
  envKeys: string[];
  workingDir: string | null;
  mounts: BindMount[];
  /** Host-side TCP ports it publishes. */
  ports: number[];
  compose: ComposeLabels | null;
}

/** A variable name as an environment check compares one. Anything else in Config.Env is skipped. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/**
 * The names in a container's Config.Env, which Docker returns as `KEY=value` strings.
 *
 * The value is the part after the first `=`, and it is never kept: each entry is cut at that `=` here,
 * in the one function that sees the array, and only the name survives the call. Nothing in this file
 * logs, and nothing returns the array itself.
 */
export function envKeyNames(env: unknown): string[] {
  if (!Array.isArray(env)) return [];
  const names = new Set<string>();
  for (const entry of env.slice(0, 1000)) {
    if (typeof entry !== 'string') continue;
    const at = entry.indexOf('=');
    const name = at === -1 ? entry : entry.slice(0, at);
    if (ENV_NAME.test(name)) names.add(name);
  }
  return [...names];
}

/** Host ports bound to a container's TCP ports, from inspect's NetworkSettings.Ports. */
function inspectedPorts(raw: unknown): number[] {
  const ports = new Set<number>();
  if (typeof raw !== 'object' || raw === null) return [];
  for (const [spec, bindings] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^\d+\/tcp$/.test(spec) || !Array.isArray(bindings)) continue;
    for (const b of bindings) {
      const port = Number((b as { HostPort?: unknown }).HostPort);
      if (Number.isInteger(port) && port > 0 && port <= 65535) ports.add(port);
    }
  }
  return [...ports].sort((a, b) => a - b);
}

/**
 * One container, inspected, as ContainerFacts. Null when it could not be read.
 *
 * Inspect's answer carries the whole environment, values and all — Docker has no names-only form —
 * so the body exists in this function and is reduced, before it returns, to names (envKeyNames).
 * Nothing else here keeps a reference to it.
 */
export async function inspectContainer(id: string, docker: DockerAccess = {}): Promise<ContainerFacts | null> {
  if (!/^[0-9a-f]{64}$/.test(id)) return null;
  const socket = docker.socket ?? await findSocket();
  if (!socket) return null;
  const parsed = await getParsed(socket, `/containers/${id}/json`);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const c = parsed as {
    Id?: unknown; Name?: unknown; State?: { Running?: unknown; Pid?: unknown; StartedAt?: unknown };
    Config?: { Env?: unknown; WorkingDir?: unknown; Labels?: unknown }; Mounts?: unknown;
    NetworkSettings?: { Ports?: unknown };
  };
  if (c.Id !== id) return null;
  const pid = c.State?.Pid;
  const started = typeof c.State?.StartedAt === 'string' ? new Date(c.State.StartedAt) : null;
  const mounts: BindMount[] = [];
  if (Array.isArray(c.Mounts)) {
    for (const m of c.Mounts.slice(0, 64)) {
      const mount = m as { Type?: unknown; Source?: unknown; Destination?: unknown };
      if (mount.Type === 'bind' && isPlainPath(mount.Source) && isPlainPath(mount.Destination)) {
        mounts.push({ source: mount.Source, destination: mount.Destination });
      }
    }
  }
  return {
    id,
    name: typeof c.Name === 'string' ? c.Name.replace(/^\//, '') : '',
    running: c.State?.Running === true,
    pid: typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : null,
    startedAt: started && Number.isFinite(started.getTime()) && started.getTime() > 0 ? started : null,
    envKeys: envKeyNames(c.Config?.Env),
    workingDir: isPlainPath(c.Config?.WorkingDir) ? c.Config!.WorkingDir as string : null,
    mounts,
    ports: inspectedPorts(c.NetworkSettings?.Ports),
    compose: composeLabelsOf(c.Config?.Labels),
  };
}

/** Docker's restart policies by name. Anything else a daemon answers is not a policy this tool reports. */
const RESTART_POLICIES = new Set(['no', 'always', 'unless-stopped', 'on-failure']);

/**
 * One container's restart policy — `HostConfig.RestartPolicy.Name`, and nothing else from the answer.
 *
 * It comes from inspect, the same GET the checks use, whose body carries the container's whole
 * environment, values and all; the policy name is the only thing taken from it before it is dropped.
 * Docker writes an empty name for a container created without one, which is the same as "no". Null
 * when the container could not be inspected.
 */
export async function restartPolicyOf(id: string, docker: DockerAccess = {}): Promise<string | null> {
  if (!/^[0-9a-f]{64}$/.test(id)) return null;
  const socket = docker.socket ?? await findSocket();
  if (!socket) return null;
  const parsed = await getParsed(socket, `/containers/${id}/json`);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const c = parsed as { Id?: unknown; HostConfig?: { RestartPolicy?: { Name?: unknown } } };
  if (c.Id !== id) return null;
  const policy = c.HostConfig?.RestartPolicy;
  if (typeof policy !== 'object' || policy === null) return null;
  const name = policy.Name;
  if (name === '') return 'no';
  return typeof name === 'string' && RESTART_POLICIES.has(name) ? name : null;
}

/**
 * The running container called `name`, inspected — or why there is not one to read.
 *
 * `absent`, `denied` and `none` all mean "this check has nothing to say about a container", and the
 * caller carries on exactly as it did before containers were looked at. `unreadable` is a container
 * that IS there and could not be inspected: said as such, never as a missing one.
 */
export type RunningContainer =
  | { kind: 'found'; facts: ContainerFacts }
  | { kind: 'unreadable'; name: string }
  | { kind: 'absent' | 'denied' | 'none' };

export async function runningContainer(name: string, docker: DockerAccess = {}): Promise<RunningContainer> {
  const list = await listContainers(docker);
  if (list.kind !== 'ok') return { kind: list.kind };
  const entry = list.containers.find((c) => c.name === name && c.status === 'running');
  if (!entry) return { kind: 'none' };
  const facts = await inspectContainer(entry.id, { socket: list.socket });
  return facts && facts.running ? { kind: 'found', facts } : { kind: 'unreadable', name };
}

/** " (compose project P, service S)" — how a check names a container's Compose identity, or nothing. */
export function composeNote(compose: ComposeLabels | null): string {
  return compose ? ` (compose project ${compose.project}, service ${compose.service})` : '';
}
