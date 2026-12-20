import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A stand-in for Docker: its Engine API, served over a named pipe on Windows or a unix socket in a
 * temporary folder on Linux, and a stand-in `docker` CLI. Never the real daemon — nothing here opens
 * /var/run/docker.sock or runs a real `docker`.
 *
 * The API answers the four requests a Docker client makes — list, inspect, restart, and
 * nothing else — and RECORDS EVERY REQUEST, so a test can say exactly which calls were made: only GETs
 * to discover, exactly one POST to act. Anything else is answered 404 and still recorded, so an
 * unexpected call shows up as a call, not as silence.
 *
 * The CLI is a node script that appends its argv (and the three environment variables a caller
 * sets) to a log, answers `config --hash=<service>` from a file, and on `up` writes a marker that
 * makes the API replace the service's container with a new id — what a real recreate looks like from
 * the API's side.
 *
 * Not a test file (no .test.ts), so vitest runs only what imports it.
 */

export interface StandInContainer {
  Id: string;
  name: string;
  State: 'running' | 'exited';
  Labels: Record<string, string>;
  /** Host port → container port. */
  ports: Array<{ host: number; container: number; type?: 'tcp' | 'udp' }>;
  /** `KEY=value` strings, as Docker returns Config.Env. */
  Env?: string[];
  StartedAt?: string;
  Pid?: number;
  WorkingDir?: string;
  Mounts?: Array<{ Type: string; Source: string; Destination: string }>;
  /** What inspect says its labels are, when that differs from the list: a container that changed between the two reads. */
  inspectLabels?: Record<string, string>;
  /** The answer to a restart, when it is not 204. */
  restartStatus?: number;
  /** The answer to an inspect, when it is not 200. */
  inspectStatus?: number;
  /** HostConfig.RestartPolicy.Name; Docker writes "" for a container created without one. */
  RestartPolicy?: string;
}

export interface StandInOptions {
  /** A Docker that ignores the label filter and lists everything: a label check must still hold. */
  ignoreFilters?: boolean;
}

export interface DockerStandIn {
  socket: string;
  /** Every request, in order: "GET /containers/json?...", "POST /containers/<id>/restart?t=10". */
  requests: string[];
  containers: StandInContainer[];
  /** The stand-in CLI's folder: argv.log, hash, exit-code, recreated. */
  state: string;
  cli: string;
  /** Every argv the stand-in CLI ran with, in order. */
  cliCalls(): string[][];
  /** The environment each CLI call saw (DOCKER_HOST, HOME, PATH only). */
  cliEnvs(): Array<Record<string, string>>;
  close(): Promise<void>;
}

export const containerId = (): string => randomBytes(32).toString('hex');

/** The labels Compose writes on a service's container. */
export function composeLabels(project: string, service: string, dir: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    'com.docker.compose.project': project,
    'com.docker.compose.service': service,
    'com.docker.compose.project.working_dir': dir,
    'com.docker.compose.project.config_files': `${dir}/compose.yaml`,
    'com.docker.compose.config-hash': 'a'.repeat(64),
    'com.docker.compose.oneoff': 'False',
    'com.docker.compose.container-number': '1',
    ...extra,
  };
}

function listEntry(c: StandInContainer) {
  return {
    Id: c.Id,
    Names: [`/${c.name}`],
    State: c.State,
    Labels: c.Labels,
    Ports: c.ports.map((p) => ({ IP: '0.0.0.0', PrivatePort: p.container, PublicPort: p.host, Type: p.type ?? 'tcp' })),
  };
}

function inspectBody(c: StandInContainer) {
  const ports: Record<string, Array<{ HostIp: string; HostPort: string }>> = {};
  for (const p of c.ports) (ports[`${p.container}/${p.type ?? 'tcp'}`] ??= []).push({ HostIp: '0.0.0.0', HostPort: String(p.host) });
  return {
    Id: c.Id,
    Name: `/${c.name}`,
    State: { Running: c.State === 'running', Pid: c.Pid ?? 4242, StartedAt: c.StartedAt ?? '2026-10-01T00:00:00.000000000Z' },
    Config: { Env: c.Env ?? ['PATH=/usr/local/bin:/usr/bin'], WorkingDir: c.WorkingDir ?? '/app', Labels: c.inspectLabels ?? c.Labels },
    Mounts: c.Mounts ?? [],
    NetworkSettings: { Ports: ports },
    HostConfig: { RestartPolicy: { Name: c.RestartPolicy ?? '', MaximumRetryCount: 0 } },
  };
}

const CLI_SCRIPT = [
  "import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';",
  "import { join } from 'node:path';",
  'const state = process.env.STANDIN_STATE;',
  'const argv = process.argv.slice(2);',
  "appendFileSync(join(state, 'argv.log'), JSON.stringify(argv) + '\\n');",
  "appendFileSync(join(state, 'env.log'), JSON.stringify({ DOCKER_HOST: process.env.DOCKER_HOST, HOME: process.env.HOME, PATH: process.env.PATH }) + '\\n');",
  "const exit = existsSync(join(state, 'exit-code')) ? Number(readFileSync(join(state, 'exit-code'), 'utf8')) : 0;",
  "const hash = argv.find((a) => a.startsWith('--hash='));",
  "if (hash) process.stdout.write(hash.slice(7) + ' ' + readFileSync(join(state, 'hash'), 'utf8').trim() + '\\n');",
  "if (argv.includes('up') && exit === 0) writeFileSync(join(state, 'recreated'), argv[argv.length - 1]);",
  'process.exit(exit);',
  '',
].join('\n');

/**
 * Start the stand-in. `containers` is the daemon's state; the test may change it between calls.
 */
export async function startDockerStandIn(containers: StandInContainer[], options: StandInOptions = {}): Promise<DockerStandIn> {
  const state = mkdtempSync(join(tmpdir(), 'reboot-doctor-standin-'));
  writeFileSync(join(state, 'hash'), 'a'.repeat(64));
  const cli = join(state, 'docker-standin.mjs');
  writeFileSync(cli, CLI_SCRIPT);
  const requests: string[] = [];

  // A recreate, as the API sees one: the service's container is replaced by a new one, new id.
  const applyRecreate = () => {
    const marker = join(state, 'recreated');
    if (!existsSync(marker)) return;
    const service = readFileSync(marker, 'utf8');
    unlinkSync(marker);
    for (const c of containers) {
      if (c.Labels['com.docker.compose.service'] === service && c.State === 'running') {
        c.Id = containerId();
        c.StartedAt = new Date().toISOString();
      }
    }
  };

  const server: HttpServer = createServer((req, res) => {
    applyRecreate();
    const url = new URL(req.url ?? '/', 'http://docker');
    requests.push(`${req.method} ${req.url}`);
    const send = (status: number, body?: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (req.method === 'GET' && url.pathname === '/containers/json') {
      const all = url.searchParams.get('all') === '1' || url.searchParams.get('all') === 'true';
      let list = containers.filter((c) => all || c.State === 'running');
      const filters = url.searchParams.get('filters');
      if (filters && !options.ignoreFilters) {
        const wanted = (JSON.parse(filters) as { label?: string[] }).label ?? [];
        list = list.filter((c) => wanted.every((w) => { const at = w.indexOf('='); return c.Labels[w.slice(0, at)] === w.slice(at + 1); }));
      }
      return send(200, list.map(listEntry));
    }
    const inspect = /^\/containers\/([0-9a-f]{64})\/json$/.exec(url.pathname);
    if (req.method === 'GET' && inspect) {
      const c = containers.find((x) => x.Id === inspect[1]);
      if (c?.inspectStatus) return send(c.inspectStatus, { message: 'stand-in told to fail' });
      return c ? send(200, inspectBody(c)) : send(404, { message: 'No such container' });
    }
    const restart = /^\/containers\/([0-9a-f]{64})\/restart$/.exec(url.pathname);
    if (req.method === 'POST' && restart) {
      const c = containers.find((x) => x.Id === restart[1]);
      if (!c) return send(404, { message: 'No such container' });
      if (c.restartStatus) return send(c.restartStatus, { message: 'stand-in told to fail' });
      c.StartedAt = new Date().toISOString();
      res.writeHead(204);
      return res.end();
    }
    return send(404, { message: 'not a call the stand-in answers' });
  });

  const socket = process.platform === 'win32'
    ? `\\\\.\\pipe\\reboot-doctor-docker-${randomBytes(8).toString('hex')}`
    : join(state, 'docker.sock');
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, () => resolve());
  });

  const lines = (file: string) => (existsSync(join(state, file)) ? readFileSync(join(state, file), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return {
    socket,
    requests,
    containers,
    state,
    cli,
    cliCalls: () => lines('argv.log') as string[][],
    cliEnvs: () => lines('env.log') as Array<Record<string, string>>,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}
