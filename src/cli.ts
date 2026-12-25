/**
 * reboot-doctor: will each app on this server come back after a reboot?
 *
 *   reboot-doctor            read pm2 and systemd, print one line per app
 *   reboot-doctor --docker   also read Docker restart policies (needs read access to the Docker socket)
 *   reboot-doctor --json     the report as JSON
 *
 * Read-only. It never runs pm2, docker or systemctl, and it changes nothing. Every fix it prints is a
 * command for a person to run after reading it.
 *
 * Exit: 0 every app found will come back, 1 at least one will not, 2 none will not but at least one
 * could not be answered, 3 not a Linux machine, 64 bad arguments.
 */

import { readDoctor, type BootReason, type DoctorApp, type DoctorReport } from './doctor.js';
import { listContainers, type ContainerList } from './docker.js';

const WHY: Record<BootReason, string> = {
  'saved': 'pm2 startup is enabled for this home and the app is in its saved list (dump.pm2)',
  'no-startup': 'no enabled pm2 startup unit for the user who owns this pm2 home',
  'startup-other-home': 'the enabled pm2 startup unit resurrects a different PM2_HOME',
  'startup-home-unclear': 'a pm2 startup unit is enabled but which home it resurrects could not be read',
  'no-dump': 'this pm2 home has no saved list (dump.pm2), so a resurrect brings back nothing',
  'not-saved': 'running now, but not in the saved list (dump.pm2), so a resurrect will not start it',
  'saved-stopped': 'it was stopped when the list (dump.pm2) was last saved, so a resurrect brings it back stopped',
  'dump-unreadable': 'the saved list (dump.pm2) could not be read by this user',
  'dump-too-large': 'the saved list (dump.pm2) is over the size this tool reads',
  'dump-unparseable': 'the saved list (dump.pm2) is not valid JSON',
  'owner-unknown': 'the owner of this pm2 home could not be matched to a user in /etc/passwd',
  'unit-enabled': 'its systemd unit is enabled',
  'unit-not-enabled': 'its systemd unit is not enabled, so systemd will not start it at boot',
  'restart-always': 'restart policy "always" and docker.service enabled',
  'restart-unless-stopped': 'restart policy "unless-stopped" and docker.service enabled',
  'restart-no': 'restart policy "no": Docker will not start it again',
  'restart-on-failure': 'restart policy "on-failure": Docker\'s documentation does not say whether these return when the daemon starts',
  'docker-not-enabled': 'docker.service is not enabled, so no container starts at boot',
  'inspect-failed': 'its restart policy could not be read',
  'no-systemd': 'this machine did not boot with systemd, which every answer here is read from',
  'units-unreadable': 'the systemd unit directories could not be read',
};

/** A command a person can check and run. Always names the app; never acts on "all". */
function fixFor(app: DoctorApp): string | null {
  switch (app.why) {
    case 'not-saved': case 'saved-stopped': case 'no-dump':
      return `pm2 ls  (as this home's user; confirm every app that should come back is online, ${app.name} included), then pm2 save`;
    case 'no-startup':
      return 'pm2 startup  (as the home\'s user; it prints one sudo command to run), then pm2 ls and pm2 save';
    case 'startup-other-home':
      return 'pm2 startup  as the user who owns this pm2 home, so a unit resurrects this home too';
    case 'unit-not-enabled':
      return `systemctl cat ${app.name}.service  (check it), then sudo systemctl enable ${app.name}.service`;
    case 'restart-no': case 'restart-on-failure':
      return `docker update --restart unless-stopped ${app.name}`;
    case 'docker-not-enabled':
      return 'sudo systemctl enable docker.service';
    default:
      return null;
  }
}

const MARK = { 'survives': 'OK  ', 'will-not-return': 'FAIL', 'unknown': '??  ' } as const;

export function formatReport(report: DoctorReport, docker: ContainerList['kind'] | 'skipped'): string {
  const lines: string[] = [];
  if (!report.systemd) lines.push('This machine did not boot with systemd; reboot answers are unknown.');
  if (report.apps.length === 0) lines.push('No apps found under pm2, systemd' + (docker === 'ok' ? ' or Docker.' : '.'));
  const width = Math.max(4, ...report.apps.map((a) => a.name.length));
  for (const app of report.apps) {
    lines.push(`${MARK[app.boot]}  ${app.runtime.padEnd(7)}  ${app.name.padEnd(width)}  ${WHY[app.why]}`);
    const fix = app.boot === 'survives' ? null : fixFor(app);
    if (fix) lines.push(`${' '.repeat(17 + width)}fix: ${fix}`);
  }
  for (const home of report.homes) {
    if (home.apps === null) lines.push(`pm2 home ${home.path}: could not be read by this user, so its apps are not listed.`);
  }
  if (report.truncated) lines.push('Some apps or pm2 homes are not listed: this server has more than reboot-doctor reads in one run.');
  if (docker === 'skipped') lines.push('Docker not checked (add --docker).');
  if (docker === 'absent') lines.push('Docker: no socket at /var/run/docker.sock or /run/docker.sock, so no containers checked.');
  if (docker === 'denied') lines.push('Docker: the socket is there but this user cannot read it, so containers are not listed.');
  const count = (b: DoctorApp['boot']) => report.apps.filter((a) => a.boot === b).length;
  lines.push('', `${count('survives')} will come back, ${count('will-not-return')} will not, ${count('unknown')} unknown.`);
  return `${lines.join('\n')}\n`;
}

export function exitCode(report: DoctorReport): number {
  if (report.apps.some((a) => a.boot === 'will-not-return')) return 1;
  if (report.apps.some((a) => a.boot === 'unknown')) return 2;
  return 0;
}

const HELP = `reboot-doctor: will each app on this server come back after a reboot?

  reboot-doctor            check pm2 and systemd apps
  reboot-doctor --docker   also check Docker restart policies (needs read access to the Docker socket)
  reboot-doctor --json     print the report as JSON

Read-only: never runs pm2, docker or systemctl. Exit 0 all OK, 1 some will not return, 2 some unknown.
`;

export interface Io { out: (s: string) => void; err: (s: string) => void }

const STDIO: Io = { out: (s) => { process.stdout.write(s); }, err: (s) => { process.stderr.write(s); } };

export async function main(argv: string[], io: Io = STDIO, root = '/'): Promise<number> {
  const flags = new Set(argv);
  if (flags.has('-h') || flags.has('--help') || flags.has('help')) { io.out(HELP); return 0; }
  const unknown = argv.filter((a) => !['--docker', '--json'].includes(a));
  if (unknown.length > 0) { io.err(`Unknown argument: ${unknown[0]}\n\n${HELP}`); return 64; }
  if (process.platform !== 'linux' && root === '/') { io.err('reboot-doctor reads /proc and systemd, so it runs on Linux only.\n'); return 3; }

  const docker: ContainerList = flags.has('--docker') ? await listContainers() : { kind: 'absent' };
  const { report } = await readDoctor(docker, root);
  if (flags.has('--json')) io.out(`${JSON.stringify(report, null, 2)}\n`);
  else io.out(formatReport(report, flags.has('--docker') ? docker.kind : 'skipped'));
  return exitCode(report);
}
