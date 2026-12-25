# reboot-doctor

Tells you, before you reboot a Linux server, which apps will come back on their own and which will not.
It reads pm2's saved lists, systemd units and Docker restart policies, and never runs pm2, docker or systemctl.

```console
$ reboot-doctor
FAIL  pm2      report-worker        no enabled pm2 startup unit for the user who owns this pm2 home
                                    fix: pm2 startup  (as the home's user; it prints one sudo command to run), then pm2 ls and pm2 save
FAIL  pm2      shop-api             no enabled pm2 startup unit for the user who owns this pm2 home
                                    fix: pm2 startup  (as the home's user; it prints one sudo command to run), then pm2 ls and pm2 save
OK    systemd  unattended-upgrades  its systemd unit is enabled
Docker not checked (add --docker).

1 will come back, 2 will not, 0 unknown.
$ echo $?
1
```

That is a real run on Ubuntu (WSL 2, systemd) with two pm2 apps started under one `PM2_HOME` and no `pm2 startup` done.

## Install

Linux only. Needs Node 20 or later.

```sh
npm install -g reboot-doctor
reboot-doctor
```

Run it as the user your apps run as (or with sudo, to see every user's pm2 home).

## Usage

| Command | What it does |
|---|---|
| `reboot-doctor` | Check pm2 and systemd apps. |
| `reboot-doctor --docker` | Also check running containers' restart policies. Needs read access to the Docker socket. |
| `reboot-doctor --json` | Print the report as JSON. |

Exit codes: `0` every app found will come back, `1` at least one will not, `2` none will not but at least one could not be answered, `3` not Linux, `64` bad arguments.

Every `fix:` line is a command for a person to read and run. reboot-doctor itself changes nothing.

## Checks

| Runtime | Comes back when | Read from |
|---|---|---|
| pm2 | a `pm2-<user>.service` startup unit is enabled for the user who owns that pm2 home, the unit resurrects that same `PM2_HOME`, and the app is in the home's `dump.pm2` and was not saved as stopped | `/proc/*/cmdline` (pm2 daemons), `<home>/pids/`, `<home>/dump.pm2` (names, and which are stopped), `/etc/systemd/system/*.wants/`, `/etc/passwd` |
| systemd | the app's own `.service` unit (node, python and similar runtimes) is linked into a `.wants` directory | `/proc/*/cgroup`, `/etc/systemd/system/*.wants/` |
| Docker (`--docker`) | restart policy is `always` or `unless-stopped`, and `docker.service` is enabled | `GET /containers/json` and `/containers/<id>/json` on the Docker socket |

Each app gets one answer: **OK** (will come back), **FAIL** (will not) or **??** (could not tell, with the reason). Unknown is never counted as OK.

What each answer can say:

- **pm2:** saved; no startup unit; startup unit for a different home; startup home unclear; no `dump.pm2`; not in `dump.pm2`; saved as stopped; `dump.pm2` unreadable, too large (over 8 MB) or not JSON; owner unknown.
- **systemd:** unit enabled; unit not enabled.
- **Docker:** restart `always`, `unless-stopped`, `no` or `on-failure`; `docker.service` not enabled; could not inspect.
- **Any runtime:** machine did not boot with systemd; unit directories unreadable.

## What it does not do, and known limits

- **Secrets:** `dump.pm2` holds every pm2 app's full environment, database URLs included. reboot-doctor reads only each entry's `name` and whether its `status` is stopped. No other value is kept, printed or logged, and a parse error's message is thrown away because Node quotes the file around the fault. A test checks that a credential planted in the dump never reaches the output.
- **Docker is read-only:** it only issues GET requests to the socket, and a test fails if any other HTTP method appears in `src/docker.ts`. Reading the socket means being in the `docker` group, which is root-equivalent, so `--docker` is opt-in and reboot-doctor never asks for the group.
- **Not a test reboot:** it reads configuration. An app that is saved and enabled can still crash on start (a missing env var, a port already taken).
- **systemd apps are found by runtime:** a process counts as an app when it is node, bun, deno, python, ruby, php, java, dotnet or an app server such as gunicorn, uvicorn or puma, in a `.service` unit of its own. OS services written in those languages show up too (`unattended-upgrades` above).
- **Docker:** only running containers are checked. A stopped container is not one that has to come back. `on-failure` is reported as unknown, because Docker's documentation promises a daemon start brings back `always` and `unless-stopped` containers and does not say either way for `on-failure`.
- **Other supervisors:** supervisord, runit, s6, forever and cron `@reboot` entries are not read.
- **Size:** one run reads up to 5,000 apps, 64 pm2 homes, 1,000 systemd units and 5,000 containers. Past that the report says some are not listed.
- **Permissions:** another user's pm2 home is often unreadable (home directories are 0750 on Ubuntu). It is then reported as unreadable, never as having no apps.

## How it was tested

- `npm test`: 42 tests (vitest). They build fake machines in a temp folder (`/proc`, `/etc/systemd`, pm2 homes, `/etc/passwd`) and run the doctor against them, plus a stand-in Docker API on a socket.
- They cover: stale pid files from before a reboot; recycled pids; cluster-mode apps; one home reached by two titles or through a symlinked `/home`; two real homes kept apart; startup units that resurrect another home; no systemd; an unreadable, oversized or truncated `dump.pm2`; an app saved as stopped; the restart policies; and the CLI's exit codes and fix lines (which never act on "all").
- Run on Linux (Ubuntu in WSL 2): all 42 pass. On Windows, 2 are skipped because they need Linux file permissions and symlinks. CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs lint, typecheck, tests, build, a smoke run and gitleaks on Ubuntu with Node LTS.
- Speed, measured in that WSL 2 Ubuntu with Node 22: with 1,027 processes running, a full run took 243 to 548 ms over three runs. A test fixture of 500 pm2 apps and 200 systemd services is read in under a second.

## Extracted from Muster

reboot-doctor is the server doctor from [Muster](https://muster.thebotss.com), published on its own under the MIT licence.

## Licence

MIT. See [LICENSE](LICENSE).
