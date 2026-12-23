# devcon

`devcon` is a Linux-only CLI that launches AI coding agents like Codex CLI, Claude Code, OpenCode, Pi, or Antigravity CLI in fresh Docker containers that already have your working directory wired up. Install globally (`npm install -g devcon`) and run `devcon codex` (or `devcon claude`, `devcon opencode`, `devcon pi`, or `devcon agy`) from any project to get a locked-down shell. If no image is configured, Devcon defaults to a local `devcon:latest` base image; the first time you run a bundled tool, the CLI offers to build the image and installs that agent into persistent storage.

## What it does

- Spin up a disposable Docker container per invocation.
- Bind-mount the current working directory at `/workspace/<current-folder-name>` and run as your host UID/GID so file permissions stay intact.
- Optionally bind-mount extra host directories for a single run via `--mount PATH[:NAME]` (repeatable), mounted under `/workspace/<folder-name>` by default or `/workspace/NAME` when an alias is supplied.
- Optionally expose all host NVIDIA GPUs to a tool container with `--gpu`.
- Opt into cgroup v2 controller delegation (`--cgroup`) so agents can run memory- and I/O-bounded experiments without root inside the container.
- Enable cooperative peer coordination by default (`--coord[=GROUP]`, opt out with `--no-coord`) so concurrent agent containers can inspect active peer sessions, share status notes/messages, and claim advisory resource locks before running heavy experiments.
- Keep the host home directory private by default. Opt in with `--home` or `DEVCON_SHARE_HOME=1`, or whitelist individual directories via `writablePaths` so credentials like `~/.codex` can still be shared.
- Share global agent skills across all bundled harnesses through the host's `~/.agents/skills` directory, without requiring the persistent development environment.
- Automatically attach a persistent, non-root development environment to each workspace so agents can retain Python environments, user binaries, and build caches without retaining the container root filesystem.
- Hide `.env*`, `.git-credentials`, and private local Git metadata. A standard repository's `.git` is exposed read-only by default for history/status/diff inspection, with local config, hooks, reflogs, submodule metadata, and linked-worktree metadata masked.
- Detect when the default `devcon:latest` docker image is missing and (after a `y` confirmation) build it automatically from `docker/devcon/Dockerfile`.
- Provide a simple tool registry (`codex`, `claude`, `opencode`, `pi`, `agy` by default) allowing you to define which Docker image and command should run for each agent.
- Built-in `codex` launches with `--sandbox danger-full-access --ask-for-approval never` by default because Devcon already provides the outer container boundary.

## Installation

You need Docker installed and running. Only Linux hosts are supported for now because the CLI relies on Unix-specific APIs such as `getuid`/`getgid`.

If you're working from a clone (like this repo), build and install the CLI locally:

```bash
npm install
npm run build
npm install -g .
```

To upgrade an existing Devcon install from the upstream repo and rebuild the base image:

```bash
devcon upgrade
devcon upgrade --branch main
```

`devcon upgrade` defaults to the `main` branch. It runs the same local build/install commands shown above, then runs `devcon rebuild` so the bundled Docker image is rebuilt from the upgraded Dockerfile and package contents. You only need `sudo` if your npm global install location or Devcon package directory is owned by root; a user-writable npm prefix does not require it.

## Usage

```bash
devcon <tool> [flags] [-- tool arguments]
devcon resume             # choose a recent startup command used in this directory

# Update agents or rebuild the base image
devcon upgrade
devcon upgrade --branch main
devcon update
devcon update codex
devcon rebuild         # full no-cache rebuild for all auto-build tools
devcon rebuild codex   # full no-cache rebuild of a single tool/image
devcon webhub --allow ~/work/project-a --allow ~/work/project-b
devcon sensitive list          # show effective sensitive patterns and matches
devcon sensitive add secrets/** # add a custom sensitive pattern
devcon sensitive remove secrets/**
devcon skip-scan list          # show skip-scan directories (defaults + custom)
devcon skip-scan add .cache    # add a directory name to skip during scans
devcon skip-scan remove .cache
devcon env list               # list persistent development environments
devcon env create java-21 --size 15G
devcon env use java-21        # make it this workspace's default
devcon --env java-21 pi       # select one environment for a run
devcon --no-env codex         # run without persistent environment state
devcon --mount ../shared codex # add one extra host directory for this run only
devcon --mount ../other/devcon:reference codex # mount a same-named directory as /workspace/reference
devcon run -- git log --oneline # inspect history using the default read-only Git access
devcon --cgroup pi              # delegate cgroup v2 controllers for resource-limit experiments
devcon --coord --label exp1 claude # opt into cooperative peer coordination (roster, board, locks)
devcon coord status             # inspect active peer sessions, statuses, and resource locks from the host
devcon ssh add su02             # register a host-scoped SSH profile (supports ProxyJump on the host)
devcon --ssh su02 codex         # grant container scoped SSH access to su02 only
```

`devcon resume` shows the latest successful startup commands recorded for the exact current directory. Use ↑/↓ to choose one and ←/→ to scroll through a command that is wider than the terminal; the most recent command is selected by default. Press Enter once to edit the selected command and Enter again to execute it. Devcon keeps up to 20 distinct startup commands per directory in `~/.config/devcon/startup-history.json`. Administrative commands, help, invalid launches, and dry runs are not recorded.

Examples:

```bash
# Show the docker command without running it
devcon codex --dry-run

# Launch Claude Code but keep your home directory out of the container
devcon claude --no-home

# Force IPv4 inside the container (disable IPv6)
devcon -ipv4 codex

# Use host networking (helpful with VPNs that block Docker bridge DNS/NAT)
devcon --network-host codex

# Give the container access to all NVIDIA GPUs
devcon --gpu codex
# Equivalent explicit provider spelling
devcon --gpu=nvidia codex

# Override the docker image just for this run
devcon codex --image ghcr.io/my/codex:latest -- --trace

# Temporarily share the entire home directory (default is no home mount)
devcon codex --home

# Mount another host directory for this run only
devcon --mount ../shared codex
devcon --mount ~/work/notes --mount /tmp/datasets codex

# Choose its name inside /workspace (useful when its folder name collides with the current project)
devcon --mount ../other/devcon:reference codex

# Mount it read-only (also works together with a name: ../datasets:data:ro)
devcon --mount ../datasets:ro codex
```

### Host resources

These flags grant a single run access to host resources. Each is off by default.

```bash
devcon --publish 3000 claude            # dev server reachable at http://127.0.0.1:3000 on the host
devcon --publish 8080:80 run            # host port 8080 -> container port 80
devcon --publish 0.0.0.0:3000:3000 run  # deliberately expose on all interfaces
devcon --memory 16g --cpus 4 codex      # cap the whole container
devcon --pass-env HF_TOKEN,WANDB_API_KEY pi  # copy host env vars in by name
devcon --ssh su02 codex                 # host-scoped SSH with isolated key + host-side ProxyJump
devcon --ssh-agent --with-git claude    # git push / ssh with your loaded keys
```

- `--publish` (repeatable) binds to `127.0.0.1` unless you give an address, so dev servers are not exposed to your network by accident. It is ignored with `--network-host`, where container ports already are host ports.
- `--memory` also sets the swap limit to the same value, so it is a real ceiling. `--cpus` accepts fractions. This caps the whole container; `--cgroup` is the separate tool for limits *inside* it.
- `--pass-env` (repeatable, comma-separated) passes variables by name, so their values never appear in the `docker` command line or `--dry-run` output. Variables not set on the host are skipped with a warning.
- `--ssh ALIAS[,ALIAS]` (repeatable) grants host-scoped SSH access to one or more profiles created with `devcon ssh add <alias>`. Unlike `--ssh-agent`, it never exposes your personal SSH agent or `~/.ssh`: Devcon starts an ephemeral, per-session `ssh-agent` containing only the profile's dedicated key (destination-constrained via `ssh-add -h` on OpenSSH 8.9+), mounts a read-only OpenSSH config with pinned `known_hosts` at `/etc/ssh/ssh_config.d/00-devcon.conf`, and — when the profile uses `ProxyJump` — listens on an on-demand host-side Unix socket that runs `ssh -W` per connection so jump-host credentials and VPN routing stay on the host. Use `--no-ssh` to override `"ssh"` from `.devcon.json` for a single run. Cannot be combined with `--ssh-agent`.
- `--ssh-agent` mounts the host agent socket (`$SSH_AUTH_SOCK`; Docker Desktop's built-in socket on macOS) and points `SSH_AUTH_SOCK` at it. Code in the container can *use* your loaded keys for as long as it runs, but cannot read them. Prefer `--ssh` for remote hosts, or `ssh-add -c` (confirm each use) / a dedicated key when running untrusted agents.

### Scoped SSH profiles (`devcon ssh` / `--ssh`)

Use `devcon ssh` to give an agent container access to specific remote hosts without exposing your personal SSH keys, `~/.ssh/config`, or jump-host credentials:

```bash
# One-time setup: inherits HostName/User/Port/ProxyJump from host `ssh -G su02`,
# generates a dedicated keypair under ~/.config/devcon/ssh/keys/su02, pins host keys,
# and asks whether to set up a remote Docker sandbox automatically
devcon ssh add su02

# Or configure the remote Docker sandbox directly using normal devcon flags:
devcon ssh add su02 --jump so001 --cgroup --memory 32g --cpus 8 --shm 8g \
  --work /mnt/nvme/work --mount /mnt/nvme/datasets:ro

# Update remote sandbox settings later (re-runs remote gate + authorized_keys + test):
devcon ssh configure su02 --gpu --mount /mnt/nvme/experiments

# Launch a container with scoped SSH access (plain `ssh su02`, `scp`, `rsync` work directly)
devcon --ssh su02 codex

# Manage profiles & remote sandboxes
devcon ssh list
devcon ssh show su02
devcon ssh test su02
devcon ssh refresh-keys su02
devcon ssh reset su02              # recreate remote sandbox container (keeps work/env)
devcon ssh remove su02 --revoke    # remove local profile + revoke remote key & gate
```

- When `su02` uses a `ProxyJump` (e.g. `so001`), Devcon runs an **on-demand** host-side Unix-socket bridge that opens `ssh -W <su02>:<port> -- so001` only when the container connects via `/usr/local/bin/devcon-ssh-proxy`. Launching Devcon never blocks or fails if your VPN is currently off; if the agent tries `ssh su02` while off-VPN it gets a clear jump-host error, and once you connect to the VPN mid-session `ssh su02` works automatically without restarting the container. The container never sees `so001`'s keys, config, or network route, and no `authorized_keys` changes on `so001` are required.
- When you answer yes during `devcon ssh add` (or pass any remote container flag, or run `devcon ssh configure`), Devcon provisions a forced-command gate script on the remote host (`~/devcon/gate-<alias>.sh`, `chmod 700`) and idempotently adds `restrict,command=".../gate-<alias>.sh" <pubkey>` to remote `~/.ssh/authorized_keys` without touching your other keys. Every `ssh <alias>` from the agent lands inside a non-root Docker container mounted to `~/devcon/work` (`/workspace`) and a persistent `~/devcon/env` (`/opt/devcon/env` with `devcon-env`), keeping your remote `$HOME`, `~/.ssh`, and Docker socket hidden. Pass `--no-sandbox` to `devcon ssh add` to skip the prompt.
- Remote container flags match local Devcon terminology: `--image`, `--memory` (caps memory + swap equally), `--cpus`, `--shm` (e.g. `16g` for `/dev/shm`), `--pids`, `--gpu` / `--no-gpu`, `--cgroup` / `--no-cgroup`, `--network`, `--mount SRC[:DST][:ro|:rw]` (repeatable; omitting `DST` mounts at the same path inside the container), `--clear-mounts`, `--work` (remote host path for `/workspace`), and `--dir` (where `gate-<alias>.sh` and `env/` live on the remote).
- With `--cgroup`, Devcon installs a fail-closed cgroup v2 delegation bootstrap (`~/devcon/cgroup-bootstrap-<alias>.sh`), verifies cgroup v2 delegation on the remote host during setup, and runs each SSH command in a disposable `docker run --rm -i` container (avoiding `docker exec` `EBUSY` on cgroup v2) that delegates `memory`, `io`, `pids`, and `cpu` to `$DEVCON_CGROUP_DIR` (`/sys/fs/cgroup/devcon`) and drops all privileges via `setpriv` before running user code. Without `--cgroup`, it uses a fast persistent container with `--cap-drop=ALL` and automatically probes `--security-opt=no-new-privileges:true` compatibility.
- For long-running jobs that must survive SSH or VPN disconnects, the remote gate supports detached job commands (automatically documented in the agent's system instructions): `ssh <alias> '@bg start <job> <cmd>'`, `ssh <alias> '@bg status'`, `ssh <alias> '@bg logs <job> [lines]'`, and `ssh <alias> '@bg stop <job>'`.
- When `--image devcon:latest` is requested and missing on the remote host, `devcon ssh configure` / `add` automatically builds `devcon:latest` on the remote from Devcon's bundled Dockerfile.
- If `--home` is combined with `--ssh`, Devcon masks host `~/.ssh` read-only so personal keys and config stay hidden.

### Project defaults (`.devcon.json`)

Put launch defaults in a `.devcon.json` in the project directory (or any parent, up to your home directory) to stop repeating flags:

```json
{
  "publish": ["5173"],
  "mounts": ["../datasets:data:ro"],
  "passEnv": ["HF_TOKEN"],
  "memory": "16g",
  "cpus": 4,
  "sshAgent": true,
  "env": "java-21",
  "git": "local",
  "coord": "bench"
}
```

Supported keys: `image`, `env` (name, or `false` for `--no-env`), `home`, `strict`, `git` (`with`, `local`, `none` or `temp`), `mounts`, `publish`, `passEnv`, `memory`, `cpus`, `ssh`, `sshAgent`, `gpu`, `cgroup`, `networkHost`, `ipv4`, `coord` (`true`, `false` or a group name) and `label`. Relative `mounts` paths are resolved from the config file's directory.

Each key maps onto the matching flag and is validated the same way. Flags on the command line win: `--memory 32g` replaces the config's `memory`, `--no-git` replaces its `git` mode, and list flags (`--publish`, `--mount`, `--pass-env`) add to the config's lists. The config applies only to launches, not to commands like `devcon env` or `devcon update`.

Because a cloned repository can ship a `.devcon.json` that grants mounts, keys or secrets, devcon shows its flags and asks before using a config for the first time and again whenever its content changes. Approvals are stored in `~/.config/devcon/trusted-project-configs.json`. Without a terminal to ask in, an unapproved config is an error. `--dry-run` shows the config without asking. `--no-project-config` ignores it for one run.

## Web mode (phone + desktop)

Use `--web` to launch a tool in a tmux-backed session and immediately expose it through the built-in web terminal:

```bash
devcon --web codex
```

You can also set explicit connection settings:

```bash
devcon --web --web-host 0.0.0.0 --web-port 7682 --web-password 'strong-password' codex
```

Notes:

- `--web` requires `tmux` on the host.
- The browser terminal uses `xterm.js` over a websocket-backed PTY attachment to the tmux session, so full-screen TUIs, ANSI colors, cursor movement, and interactive prompts render much closer to a native terminal.
- If no password is provided (`--web-password` or `WEB_PASSWORD`), devcon generates one-time credentials and prints them.
- When binding to `0.0.0.0` or `::`, the printed local-network URLs include `?pwd=...` so opening the link on another device logs in automatically once and then removes the password from the address bar.
- By default devcon auto-generates a tmux session name. Override via `--web-session NAME`.
- The container keeps running in tmux until it exits or you stop it (`tmux kill-session -t <name>`).

Manual mode is still available via `npm run web` if you want to attach the web UI to an existing tmux session (`TMUX_TARGET=...`).

Security note: do not expose the web terminal directly to the public internet without TLS and upstream access control.

## Webhub (multi-session launcher)

`webhub` gives you a single browser UI that can launch and manage multiple tmux-backed devcon web sessions, each in a whitelisted directory.

Launch:

```bash
devcon webhub --allow ~/work/project-a --allow ~/work/project-b
```

Optional host/port/password:

```bash
devcon webhub --allow /workspace --host 0.0.0.0 --port 7690 --password 'strong-password'
```

Behavior:

- Webhub only allows launching sessions inside directories passed with `--allow` (repeatable).
- It launches sessions via internal `devcon --web --web-no-server ...` and streams tmux output directly.
- When webhub exits (`Ctrl+C`), it stops hub-managed tmux sessions.

Environment alternatives:

- `DEVCON_WEBHUB_ALLOWLIST=/path/a:/path/b`
- `DEVCON_WEBHUB_HOST=0.0.0.0`
- `DEVCON_WEBHUB_PORT=7690`
- `DEVCON_WEBHUB_PASSWORD=strong-password`

Useful flags (place before `--` that separates devcon flags from tool args):

- `--dry-run` – Print the assembled `docker run` invocation instead of executing it.
- `--strict` – Use Docker's stricter default seccomp/AppArmor sandbox instead of Devcon's bwrap-friendly default.
- `--home` / `--no-home` – Force-enable or force-disable home-directory sharing for this run.
- `--image=NAME` – Override the docker image configured for the tool.
- `--with-git` – Make the host `.git` writable for staging/committing, including its local configuration; a sandboxed global identity (`devcon-bot <devcon@example.com>`) is injected.
- `--local-git` – Make local Git state writable for staging, committing, and checking out already-fetched branches while masking repository configuration, credentials, hooks, and linked metadata. This prevents normal remote pushes because no remote URL is exposed.
- `--no-git` – Fully mask the host `.git`, including repository history.
- `--temp-git` – Keep host `.git` masked but mount a temporary git repo/worktree in the container (sandboxed identity pre-configured).
- `--env NAME` – Use an existing named persistent development environment for this run instead of the workspace default.
- `--no-env` – Disable persistent development state for this run.
- `--mount PATH[:NAME]` – Add an extra bind mount for the current run only (repeatable). By default it is mounted under `/workspace/<folder-name>`; append `:NAME` to choose another name (e.g. `--mount ../other/devcon:reference` => `/workspace/reference`). Extra mounts are scanned/masked with the same sensitive-path rules as the main project mount.
- `--export-patch[=PATH]` – With `--temp-git`, export patches after the run to PATH (or `.devcon/drafts/<timestamp>.patch`).
- `--network-host` / `-network-host` – Use host networking (often required on VPNs that block Docker bridge DNS/NAT).
  Agent installs and image builds use host networking by default; see `DEVCON_BUILD_NETWORK` below.
- `--ipv4` / `-ipv4` – Force IPv4-only networking by disabling IPv6 inside the container.
- `--gpu` / `--gpu=nvidia` – Give the container access to all NVIDIA GPUs. Requires an NVIDIA driver, Docker 19.03+, and NVIDIA Container Toolkit configured on the host.
- `--coord` / `--coord=GROUP` – Set the cooperative peer coordination group (enabled by default in group `default`; pass `--no-coord` or set `DEVCON_COORD=0` to disable, or `DEVCON_COORD=GROUP` to change the default group).
- `--label TEXT` – Attach a short human-readable label to a coordinated session.
- `--web` – Run the tool inside tmux and expose it through the built-in web terminal.
- `--web-host HOST` – Override web server bind host (default: `0.0.0.0`).
- `--web-port PORT` – Override web server port (default: `7682`).
- `--web-password PASS` – Set web terminal login password (auto-generated if omitted).
- `--web-session NAME` – Set tmux session name for web mode.
- `--help` / `--list` – Show usage plus the registered tools.
- Startup preflight: when bridge networking cannot resolve `api.openai.com` but host networking can, Devcon prompts to switch this run to `--network-host`.
- Startup preflight timeout defaults to 2500ms per probe and can be adjusted with `DEVCON_NETWORK_PROBE_TIMEOUT_MS`.

### Terminal appearance

Devcon attaches a Docker pseudo-TTY and passes the host's common terminal color settings (`COLORTERM`, `NO_COLOR`, `CLICOLOR`, `CLICOLOR_FORCE`, `FORCE_COLOR`, and `COLORFGBG`). It passes portable `TERM` values directly and uses `xterm-256color` for host-specific values whose terminfo may be absent from the image. Direct terminal sessions also receive `TERM_PROGRAM` and `TERM_PROGRAM_VERSION`. The browser terminal uses its own xterm.js and tmux settings.

Your terminal emulator still controls the font, font size, and window theme. The agent's full-screen interface also has its own layout. Devcon does not mount shell startup files by default, so an interactive shell inside the container may have a different prompt or aliases than your host shell.

### NVIDIA GPU access

GPU access is opt-in and currently supports NVIDIA GPUs on Linux. Both spellings expose all host NVIDIA GPUs:

```bash
devcon --gpu codex
devcon --gpu=nvidia run -- nvidia-smi
```

Host requirements:

- A working NVIDIA driver (`nvidia-smi -L` should list the GPU).
- Docker 19.03 or newer.
- [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html) installed and configured for Docker. A typical toolkit configuration is `nvidia-ctk runtime configure --runtime=docker`, followed by restarting Docker.

`--gpu` controls device exposure only. The bundled `devcon:latest` image does not include a CUDA toolkit. Python packages that bundle CUDA userspace libraries can be installed in the persistent Python environment; CUDA compilation or other specialized workloads should use a suitable custom image through `--image` or `tools.json`.

GPU access broadens the host kernel-driver interface available to code inside the container and allows that code to consume GPU memory and compute resources. Enable it only for workloads you trust.

## Cgroup delegation (`--cgroup`)

`--cgroup` delegates cgroup v2 controllers into the container so agents can run resource-isolated experiments — bounded memory, page-cache accounting, I/O throttling — as a normal user, without root:

```bash
devcon --cgroup pi
```

Host requirements: a cgroup v2 (unified hierarchy) host and Docker 20.10 or newer. `--no-cgroup` disables it for one run; `DEVCON_CGROUP=1` in the environment makes it the default.

Devcon starts a trusted root bootstrap in a private cgroup namespace. It checks Docker’s namespace-scoped cgroup2 mount and makes that mount writable with a bind remount (never the host cgroup tree or the shared filesystem superblock), moves bootstrap processes into `devcon/holding`, enables memory, io, pids and cpu, and assigns the `devcon` subtree to your UID. Missing controllers or setup failures stop the session before agent startup. A preflight runs as your UID and must trigger an OOM kill under a 64 MiB cap before startup proceeds.

The bootstrap needs `SYS_ADMIN`, but the agent starts through `setpriv` with your UID/GID, no supplementary groups, an empty capability bounding set, and `no_new_privs`. `SYS_PTRACE`, privileged mode, host PID namespaces, host cgroup binds, and Docker socket access are not needed. The root bootstrap still broadens the kernel interface during setup; use a trusted image. Custom images need `mount`, `setpriv`, Node.js, and `/usr/bin/tini`. `--strict-sandbox` is incompatible with the bootstrap mount. Launch as a non-root host user.

Rebuild the bundled image to obtain `sysstat` (`iostat`) and `util-linux` (`setpriv`). Inside the session:

```bash
D=$DEVCON_CGROUP_DIR
mkdir "$D/exp1"
echo 536870912 > "$D/exp1/memory.max"
echo 0 > "$D/exp1/memory.swap.max"
# BASHPID identifies the subshell; $$ still identifies the parent shell in Bash.
( echo "$BASHPID" > "$D/exp1/cgroup.procs"; exec ./my_experiment )
cat "$D/exp1/memory.events" "$D/exp1/memory.peak"
cat "$D/exp1/io.stat"
rmdir "$D/exp1" # succeeds once processes and child cgroups are gone
```

`memory.current` includes charged page cache. Removing a cgroup does **not** evict cached file data: use per-file `POSIX_FADV_DONTNEED` when appropriate, and disclose that cache control is best effort. `/proc/sys/vm/drop_caches` affects the whole host and is not exposed for writing.

`io.stat` reports I/O attributed to the experiment; `iostat -dx 1` reports device-wide activity, which can include other host workloads. Neither requires raw block-device mounts. `io.max` supports device-specific throttling, but filesystem, storage driver, and writeback support affect accounting; verify the counters on your workload before relying on them. Standard `/proc` device counters can reveal aggregate host activity, so this option does not promise private host I/O telemetry.

Only the delegated subtree is user-owned; the agent cannot change the container's outer limits. Docker cleans up its cgroups at exit. Once controllers are enabled at the namespace root, runtimes that place `docker exec` processes there may reject exec with EBUSY; devcon uses no post-start exec bootstrap. A failed preflight exits with status 78 (other setup commands may return their own nonzero status). Container behavior and OOM enforcement should also be checked on each target Docker/runtime version.

## Peer coordination (`--coord`)

Peer coordination is **enabled by default** in group `default`. When running multiple agent CLIs concurrently on the same machine, containers can see basic info about active peer sessions, post notes to a shared board, and acquire advisory resource locks (e.g. `benchmark`, `gpu`, `build`) so experiments do not compete for CPU, memory, disk, or GPU:

```bash
# Join the default coordination group (automatic) with an optional label
devcon --label ooc-bench claude
devcon --label reviewer codex

# Or isolate a subset of sessions in a named group
devcon --coord=benchmarks pi

# Opt out for one run
devcon --no-coord codex
```

Set `DEVCON_COORD=0` in your shell to disable coordination by default, or `DEVCON_COORD=<group>` to choose another default group. Remote SSH Docker sandboxes provisioned with `devcon ssh configure` also mount `/usr/local/bin/devcon-coord` backed by `~/devcon/coord` (`DEVCON_COORD_REMOTE=1`), so remote TTL-based advisory locks (`ssh su02 'devcon-coord lock benchmark --ttl 2h'`) persist across disconnects and across workstations.

Inside a coordinated container, Devcon mounts host-verified session metadata read-only at `/run/devcon/coord/sessions`, writable `status/`, `board/`, and `locks/` subdirectories under `/run/devcon/coord/`, and the `devcon-coord` helper at `/usr/local/bin/devcon-coord`. Bundled agents automatically receive instructions with their `DEVCON_SESSION_ID` to check peer status and take a lock before heavy runs.

```bash
# Inside a container
devcon-coord status [--json]
devcon-coord set-status "running OOC benchmark (~40 GiB RAM)"
devcon-coord clear-status
devcon-coord lock benchmark --ttl 1h --reason "SystemDS OOC run"
devcon-coord unlock benchmark
devcon-coord locks [--json]
devcon-coord post --topic bench "Starting 30m run, please avoid heavy CPU/disk"
devcon-coord messages --since 2h --limit 20

# From the host terminal
devcon coord status
devcon coord --group benchmarks locks
devcon coord post "Host maintenance in 10m"
devcon coord unlock benchmark
```

Notes:

- Host state lives in `$XDG_RUNTIME_DIR/devcon/coord/<group>/` (falling back to `/tmp/devcon-coord-<uid>/<group>/`, mode `0700`).
- Session records contain only the workspace folder basename (not full host paths), tool name, persistent environment name, active flags (`gpu`, `cgroup`, `networkHost`), label, start time, and host wrapper PID.
- When a container exits (including in `--web` / `webhub` mode), Devcon removes its session record, status file, and any resource locks it held. Stale sessions from killed host wrappers are pruned automatically on subsequent host launches or `devcon coord` calls.
- Peer status notes and board messages are shared across containers in the same group; treat them as untrusted informational text and only share a group across workloads within the same trust boundary.

## Local Dashboard & Agent Scratchpad (`devcon dashboard` / `devcon-ui`)

Start a lightweight, localhost-only dashboard (`http://127.0.0.1:7695`) to monitor local and remote resources and give agents a clean web scratchpad for copyable commands and rich visualizations:

```bash
# Start on 127.0.0.1:7695 (default group "default")
devcon dashboard

# Custom port, coordination group, or history retention limits
devcon dashboard --port 7699 --group benchmarks --history-days 30 --history-max-mb 1024
```

What the dashboard shows:

- **Scratchpad tab (live SSE updates):**
  - **Copyable command cards:** stored verbatim with target badges (`host`, `su02`, `so014`, …) and a one-click **Copy command** button (no terminal wrapping or stray spaces; copy-only, never auto-executed).
  - **Visual cards:** rendered Markdown tables/diffs, PNG/SVG/JPG/WebP plots, and interactive HTML widgets rendered inside a locked-down `<iframe sandbox="allow-scripts">` (no `allow-same-origin`, strict CSP).
  - **Save, Snapshots & Download:** every update to an `--id` card creates an immutable snapshot in history, with `◀ / ▶` arrows right on the card to step through past versions. **☆ Save / ★ Saved** applies to the specific snapshot you are viewing (so you can save a past version independently; if the latest snapshot is saved, subsequent updates to that card auto-save as well). **Download** saves the viewed plot (`.png`/`.svg`/`.jpg`/`.webp`), HTML widget (`.html`), Markdown (`.md`), or command (`.sh`) directly to disk.
- **History tab (persistent archive):**
  - Automatically archives immutable snapshots of published scratchpad cards and plot assets on the host under `~/.local/share/devcon/dashboard-history/<group>/`, surviving card dismissals, clears, and host reboots.
  - Browse grouped by **Date → Agent**, **Agent → Date**, or **Newest first**, with filters for **Saved ★**, **Plots**, **Visuals**, **Commands**, agent name, and full-text search, plus `◀ / ▶` arrows to step through a card's snapshot history.
  - Automatic retention prunes unsaved entries older than 30 days (`--history-days` / `DEVCON_DASHBOARD_HISTORY_DAYS`) or exceeding 1 GiB (`--history-max-mb` / `DEVCON_DASHBOARD_HISTORY_MAX_MB`, default `1024`). When unsaved storage gets tight, older superseded unsaved snapshots are pruned **first** before dropping latest card snapshots; **★ Saved** snapshots are exempt from auto-pruning and excluded from the size cap.
  - **Agent-only metadata (`--meta` / `--meta-file`):** agents can attach structured provenance JSON (e.g. git commits, log paths, parameters) to any card or plot. It is kept hidden from the human UI, preserved on every immutable snapshot, and mounted read-only at `/run/devcon/coord/history` so agents can answer follow-up questions later via `devcon-ui history` and `devcon-ui show <id>`.
- **Resources & Remotes tab:**
  - Local host CPU load, RAM, and NVIDIA GPUs (`nvidia-smi` if present).
  - Active Devcon sessions merged with live `docker stats` (CPU %, memory, PIDs), advisory locks, and coordination board messages.
  - Configured `--ssh` remote profiles (`su02`, `so014`, …) with on-demand **Refresh** buttons showing remote load/RAM/disk, remote locks, and `@bg` background jobs (never auto-probed when off-VPN).

Inside any coordinated container (no `--network-host` needed — file-backed via `/run/devcon/coord/ui`), agents have `devcon-ui`:

```bash
# Check if devcon dashboard is currently running (exit 0 = running, 1 = stopped)
devcon-ui status [--json]

# Always publish clean copyable commands (works even before you open the dashboard)
devcon-ui cmd --title "Configure so014" --target host <<'EOF'
devcon ssh configure so014 --image devcon:latest --cgroup
EOF

# Publish visual cards only when `devcon-ui status` reports the dashboard is running
# Pass --id <slug> to update a card in place instead of creating duplicates
devcon-ui markdown --id ooc-summary --title "Benchmark summary" --file summary.md
devcon-ui plot --id ooc-plot --title "Throughput vs RAM" --meta '{"commit":"abc123","log":"/workspace/runs/r1.log"}' ./throughput.png
devcon-ui html --title "Interactive chart" --height 480 --file report.html

# Inspect archived snapshots & agent-only metadata (read-only)
devcon-ui history --type plot --search "Throughput" --json
devcon-ui show <card-id-or-entry-id> --json

# Session display name (auto-detected from conversation title when available; editable in UI)
devcon-ui get-name
devcon-ui set-name "OOC sweep debugging"

# Inspect or clean up temporary cards
devcon-ui list [--type cmd|markdown|plot|html]
devcon-ui delete <card-id>
devcon-ui clear [--session]
```

Bundled agents automatically receive instructions to **always** publish non-trivial commands via `devcon-ui cmd` (so they are waiting cleanly whenever you open the dashboard), to publish Markdown/plot/HTML visual cards **only** when `devcon-ui status` reports the dashboard is running, to update live cards in place with `--id <slug>`, and to clean up temporary visualizations with `devcon-ui delete <id>` once they are no longer needed. Session names default to the harness conversation title when available (or `--label` / `<workspace> · <tool>`) and can be renamed anytime directly in the dashboard UI.

Pass tool arguments after `--` so they are not parsed by devcon. Examples:

```bash
devcon codex -- git status
# Opt in only when the agent needs to stage or commit:
devcon codex --with-git -- git add src/index.ts
devcon codex -- --dry-run "my prompt"
```

## Persistent development environments

Devcon automatically creates one persistent environment for each workspace on its first tool launch. The container itself remains disposable; the dedicated environment directory under `~/.local/share/devcon/environments/` persists. Workspace-to-environment assignments are stored in `~/.config/devcon/environments.json`.

Inside the container, the environment is mounted at `/opt/devcon/env`. Devcon configures `PATH`, `VIRTUAL_ENV`, and Python, uv, Maven, Gradle, Cargo, and Rustup cache/install locations to use it. Bundled agents use a separate shared npm prefix described below; custom tools continue to use the workspace environment's npm prefix. Built-in agents receive explicit system instructions to run `devcon-env info` before installing project dependencies and not to retry `sudo`, `apt`, or system `pip`. `sudo`, `apt`, and `apt-get` are replaced with explanatory shims that point agents back to `devcon-env` instead of returning an ambiguous permission error.

Common flows:

```bash
# Inspect exact paths, current usage, and installation instructions (inside a tool container)
devcon-env info
devcon-env info --json       # machine-readable status for agents/scripts

# Persistent Python using the image's Python version
devcon-env python ensure
python -m pip install pytest

# Manage environments from the host
devcon env list
devcon env create java-21 --size 15G
devcon env use java-21
devcon env clone java-21 java-experiment
devcon env attach java-21 /path/to/another/workspace
devcon env set-size java-21 20G
devcon env inspect java-21
devcon env delete java-experiment
```

Use `--env NAME` to select another environment for one run, `devcon env use NAME` to change the current workspace default, or `--no-env` for a fully disposable run. Sharing an environment with another workspace also shares executable package state; clone it instead when the workspaces do not share the same trust boundary.

The default budget is 10 GiB, configurable for newly auto-created environments with `DEVCON_ENV_MAX_GB`. `--size` controls explicitly created environments. This is currently a **soft limit** because portable Docker bind-mount quotas are not available: Devcon blocks future launches when an environment is over budget and warns after a session that crosses it, but it cannot prevent a running process from temporarily exceeding the limit.

The environment runs as the host UID/GID but has no `sudo` and does not receive the host home or Docker socket. Persistent package state is executable and therefore trusted state: a malicious dependency can affect later sessions using that environment. The shared agent install directory is also executable trusted state across workspaces. Authentication mounts and the writable workspace retain their existing security implications.

## Shared agent skills

Devcon uses the host's `~/.agents/skills` as the global skills directory for all bundled agent harnesses. Codex, OpenCode, and Pi discover this location natively. For Claude Code, Devcon mounts the same directory at `~/.claude/skills` inside the container because Claude does not currently provide a separate global skills-path setting. For Antigravity CLI it is mounted the same way at `~/.gemini/config/skills`. The original host `~/.claude/skills` directory is left unchanged but is hidden for the duration of a Devcon Claude session.

The shared directory is mounted read/write even when the rest of the host home is unavailable or read-only, and is exposed as `DEVCON_SKILLS_DIR` inside supported tool containers. On startup, Devcon also instructs each bundled harness to use this directory rather than a harness-specific legacy directory when creating, installing, updating, or removing global skills. Legacy global skill directories under `~/.codex`, `~/.config/opencode`, and `~/.pi/agent` are masked with empty read-only directories inside their respective tool containers to prevent duplicate-name conflicts; existing host files are not changed, and Devcon warns when they should be migrated. Consequently, every bundled harness discovers global skills from the same store. Treat these skills as trusted executable state: a skill can contain scripts and can instruct an agent to run commands.

This only centralizes global skills. Repository-local discovery remains harness-native: Codex, OpenCode, and Pi use `.agents/skills`, while Claude Code continues to use `.claude/skills`. Antigravity CLI uses `.agents/skills`.

## Default image (`devcon:latest`)

The bundled tools (`codex`, `claude`, `opencode`, `pi`, `agy`) use an image named `devcon:latest` with Node.js 22 and common system utilities. Agent CLIs are installed separately, on first use, into `~/.local/share/devcon/agents/` on the host. This directory is mounted at `/opt/devcon/agents` and shared across workspaces, including sessions started with `--no-env`. The bundled agent executable in that directory is first on `PATH`, and global npm installs made inside bundled agent sessions use the same persistent prefix. The image no longer includes general Python data science packages; use `devcon-env python ensure` and install the packages a project needs in its environment.

On the first run Devcon checks whether the image exists locally; if not, you’ll see a `Build it now? [y/N]` prompt. Answer `y` and the CLI builds the base image. It then installs the selected agent once. Later launches use the stored executable without an image rebuild.

```bash
docker build -f docker/devcon/Dockerfile -t devcon:latest docker/devcon
```

The build context lives inside the npm package, so everything works even if you run `devcon codex` from a random project. If you prefer a custom image, pass `--image my/tag` or set `image` in `~/.config/devcon/tools.json`—auto-build only triggers for the default image.

To refresh the bundled agents, run:

```bash
devcon upgrade       # upgrade Devcon itself and rebuild the base image
devcon update        # update the agents you have installed, then rebuild the image
devcon update codex  # update (or install) only Codex, without rebuilding the image
```

`devcon upgrade [--branch main]` updates the Devcon package from the GitHub repo, runs `npm install`, `npm run build`, and `npm install -g .`, then runs `devcon rebuild` to refresh the base image. It does not update already installed agents; run `devcon update` for those. In a Git checkout it uses `git pull --ff-only` and refuses to continue over uncommitted changes. In a packaged install without `.git`, it builds a temporary clone first, then replaces the installed package after the build succeeds.

`devcon update` runs npm (or Google's install script for `agy`) inside a short-lived container with the shared agent directory mounted. A bare `devcon update` skips agents that were never installed; agents install on first launch or when named explicitly. The npm cache lives only inside the install container, so it does not grow persistent storage. Agent update prompts inside Codex and Claude can also update this writable prefix; restart the agent to use the new version. Use `command -v codex` or `command -v claude` in the container to confirm that the executable comes from `/opt/devcon/agents/npm/bin`. Custom tools with an `autoBuild` configuration still use an image rebuild when selected by `devcon update`.

Agent installs and image builds use host networking by default so package downloads work on VPNs that break Docker bridge DNS/NAT. Override it with `DEVCON_BUILD_NETWORK=<mode>` (for example `DEVCON_BUILD_NETWORK=default`), or `DEVCON_BUILD_NETWORK=off` to omit the flag entirely. Passing `--network-host` to `devcon upgrade` is accepted but redundant.

When you need a clean slate (ignore every cached layer), use:

```bash
devcon rebuild         # fully rebuilds every tool with an auto-build config
devcon rebuild codex   # fully rebuild the shared base image; installed agents persist
```

Additional handy invocations:

```bash
devcon run -- git log --oneline # inspect host history (host .git is read-only)
devcon run --with-git           # open a shell with writable host git metadata
devcon run --temp-git           # open a shell with a temp git repo (host .git stays masked)
devcon run --temp-git --export-patch   # auto-export patch to .devcon/drafts on exit
```

Notes on `--temp-git`:

- Host `.git` stays masked; `GIT_DIR`/`GIT_WORK_TREE` are set in the container and a sandboxed identity is pre-configured.
- On first use, Devcon seeds an initial commit inside the temp repo so you can format-patch changes without specifying a range.
- Combine with `--export-patch[=PATH]` to write patches automatically after the run; baseline commit is omitted from the patch. Uncommitted changes are snapshotted into a temp commit before export.

## Tool registry

Devcon merges the built-in tools with an optional JSON file. Create `~/.config/devcon/tools.json` (or point `DEVCON_TOOLS_FILE` somewhere else) to declare images, commands, and optional environment variables per tool:

```json
{
  "codex": {
    "image": "devcon:latest",
    "command": ["codex", "--sandbox", "danger-full-access", "--ask-for-approval", "never"],
    "writablePaths": ["~/.codex"]
  },
  "claude": {
    "image": "devcon:latest",
    "command": ["claude", "--dangerously-skip-permissions"],
    "writablePaths": ["~/.config/claude", "~/.claude", "~/.claude.json"]
  },
  "opencode": {
    "image": "devcon:latest",
    "command": ["opencode"],
    "writablePaths": [
      "~/.config/opencode",
      "~/.local/share/opencode",
      "~/.local/state/opencode",
      "~/.cache/opencode"
    ]
  },
  "pi": {
    "image": "devcon:latest",
    "command": ["pi"],
    "writablePaths": ["~/.pi/agent"]
  },
  "agy": {
    "image": "devcon:latest",
    "command": ["agy", "--dangerously-skip-permissions"],
    "env": { "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1" },
    "writablePaths": ["~/.gemini/antigravity-cli", "~/.gemini/config", "~/.config/antigravity", "~/.cache/antigravity"]
  },
  "custom-codex": {
    "image": "ghcr.io/my-org/codex-cli:latest",
    "command": ["/bin/bash", "-lc", "codex --full-auto"],
    "shareHome": true,
    "homeReadOnly": true,
    "writablePaths": ["~/.codex"],
    "env": {
      "CODEX_CONFIG": "/home/jannik/.config/codex/config.toml"
    }
  }
}
```

Fields per tool:

- `image` (**required**) – Docker image tag to run.
- `command` – Array describing the command to execute inside the container. Omit it to rely on the image entrypoint.
- `env` – Additional environment variables to inject.
- `workdir` – Alternative container working directory (defaults to `/workspace/<current-folder-name>`).
- `shareHome` – Override the CLI default for sharing the host home directory (default is `false`).
- `homeReadOnly` – When `true`, the home directory mount is forced read-only; pair with `writablePaths` to selectively re-enable write access to specific paths.
- `writablePaths` – Array of paths (absolute or `~/`-prefixed) that should remain mounted read/write even if the home directory is not mounted. The paths must live under your host home directory; missing directories are created automatically, and missing file-looking paths (for example `~/.tool.json`) are created as empty files.
- Built-in Claude passes `--dangerously-skip-permissions` by default because it already runs inside the Devcon container. Override the `claude` command in `tools.json` to restore permission prompts.
- Built-in Claude mounts `~/.config/claude`, `~/.claude`, and `~/.claude.json` by default so it can reuse its host auth/config and writable state without sharing your entire home directory.
- Built-in OpenCode mounts `~/.config/opencode`, `~/.local/share/opencode`, `~/.local/state/opencode`, and `~/.cache/opencode` by default so it can reuse your host config, auth, local state, and cache without sharing your entire home directory.
- Built-in Pi mounts `~/.pi/agent` by default so `/login` credentials, settings, sessions, and installed Pi packages persist without sharing your entire home directory.
- Built-in Antigravity (`agy`) mounts `~/.gemini/antigravity-cli`, `~/.gemini/config`, `~/.config/antigravity`, and `~/.cache/antigravity`, leaving the rest of `~/.gemini` (such as Gemini CLI credentials) unmounted. It sets `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` because the container has no OS keyring. Sign in once inside Devcon; a keyring login on the host is not reused. Concurrent sessions share one token file, and upstream reports that simultaneous refreshes can corrupt it ([#2098](https://github.com/google-antigravity/antigravity-cli/issues/2098)). Devcon's agent instructions are supplied as an always-on rule mounted at `~/.gemini/config/rules/devcon.md`.

Environment toggles:

- `DEVCON_SHARE_HOME=1` – Make home-directory sharing the default for all tools (equivalent to passing `--home` every time).
- `DEVCON_HOME_READONLY=1` – When the home directory is shared, mount it read-only by default. Individual tools can override via `homeReadOnly: false` or expose specific `writablePaths`.

## Security defaults

- Every run masks `.env`, `.env.*`, `.git-credentials`, and `.git/credentials` from the container by mounting empty placeholders after the workspace volume is attached.
- Devcon mounts its own documentation read-only at `/run/devcon/README.md` (`$DEVCON_DOCS`) and a sanitized summary of the container's active capabilities at `/run/devcon/session.json` (`$DEVCON_SESSION_INFO` — never including host paths, `--web-password`, or env values) so agents can accurately explain how to configure or relaunch Devcon.
- For a standard checkout with a `.git` directory, Git metadata is mounted read-only by default so `git status`, `git diff`, `git log`, `git blame`, and similar inspection commands work without allowing changes to the host index, refs, or objects. Local `.git/config`, `config.worktree`, hooks, reflogs, submodule metadata, and linked-worktree metadata remain masked.
- Git receives an isolated global config, no system config, no credential helper, disabled terminal prompting, and the identity `devcon-bot <devcon@example.com>`. The host home remains unmounted unless explicitly shared.
- Use `--no-git` to hide `.git` completely, `--temp-git` for disposable writable metadata, `--local-git` for writable local commits and checkouts without repository remote configuration, or `--with-git` to expose all host Git metadata.
- `--local-git` exposes local refs and objects, so `git checkout branch` works for any branch already fetched into the host repository, including a private repository. It cannot fetch new branches because the remote URL is masked.
- `--local-git` is not a general network or credential boundary: do not share a home directory or pass tokens to an agent that must not be able to authenticate to a remote it already knows.
- Linked worktrees use a `.git` pointer file rather than a self-contained directory; Devcon masks that file by default because safely remapping its external metadata is not currently supported.
- Read-only does not mean non-sensitive: commit objects can expose author names/emails and files (including secrets) deleted from the current tree. Reflogs and local config are masked, but use `--no-git` when repository history itself is outside the agent's allowed data scope.
- Containers inherit your host UID/GID so they have no more privileges than you already do.
- Each invocation runs with `--rm` and without Docker daemon side-effects, ensuring there is no long-lived state.
- The host home directory is unmounted by default; opt in explicitly and/or keep it read-only (`DEVCON_HOME_READONLY=1`) while allowing write access only to trusted locations via `writablePaths`.
- The default bundled agent image builds locally and never ships secrets to a registry.

### Sensitive file patterns

- Default sensitive patterns: `.env`, `.env.*`, `**/.env`, `**/.env.*`, `.git`, selected private `.git/*` metadata, and `.git-credentials`. Devcon selectively exposes the non-private parts of a standard `.git` read-only unless `--no-git` is used.
- Manage additional patterns in `~/.config/devcon/sensitive.json` via `devcon sensitive`:
  - `devcon sensitive list` – show defaults, custom patterns, and what matches in the current workspace.
  - `devcon sensitive add "<pattern>"` – add a glob-style pattern (e.g. `secrets/**`).
  - `devcon sensitive remove "<pattern>"` – remove a custom pattern.
- The pattern scan skips common heavy directories (`node_modules`, `.git`, `dist`, `build`, `.next`, `.turbo`, `.cache`, `tmp`, `temp`, `.venv`, `venv`, `target`, `out`, `.yarn`, `.pnpm-store`, `coverage`) to stay fast. Add or remove skip entries via `~/.config/devcon/skip-scan.json` or `devcon skip-scan` commands.
- Masking is decided at container startup. New sensitive files created after `devcon` launches won’t be auto-masked; create placeholders (e.g., `touch path/.env`) before starting or restart the session after adding secrets.

## Development

- `npm run dev` – Execute the TypeScript entry point directly with `ts-node`.
- `npm run build` – Compile into `dist/`.
- `npm run clean` – Remove build artifacts.

Feel free to open issues or PRs for additional agents or tighter security defaults.
