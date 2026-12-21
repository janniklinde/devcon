import { ChildProcess, spawn, spawnSync } from 'child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import {
  buildJumpSshTargetArgs,
  JumpBridgeHandle,
  startOnDemandJumpBridge,
} from './ssh-bridge';

export interface SshSandboxConfig {
  image: string;
  dir: string;
  workDir?: string;
  containerName: string;
  memory?: string;
  cpus?: string;
  shmSize?: string;
  pidsLimit: number;
  gpu: boolean;
  cgroup: boolean;
  network?: string;
  mounts: string[];
}

export interface SshProfile {
  name: string;
  hostName: string;
  user: string;
  port: number;
  proxyJump?: string;
  keyPath: string;
  knownHosts: string[];
  sandbox?: SshSandboxConfig;
  createdAt: string;
}

export interface SshRegistry {
  version: 1;
  profiles: Record<string, SshProfile>;
}

export interface ScopedSshMount {
  source: string;
  target: string;
  readOnly?: boolean;
}

export interface ScopedSshSession {
  profiles: SshProfile[];
  sessionDir: string;
  configPath: string;
  agentSocketPath: string;
  mounts: ScopedSshMount[];
  env: Record<string, string>;
  agentInstructions: string;
  cleanupTargets: string[];
  cleanupProcessGroups: number[];
  cleanup: () => void;
}

export const SSH_AGENT_CONTAINER_SOCKET = '/run/devcon/ssh-agent.sock';
export const SSH_CONTAINER_DIR = '/run/devcon/ssh';
export const SSH_CONTAINER_CONFIG_D_PATH = '/etc/ssh/ssh_config.d/00-devcon.conf';
export const SSH_PROXY_HELPER_HOST_PATH = path.resolve(__dirname, '..', 'docker', 'devcon', 'devcon-ssh-proxy');
export const SSH_PROXY_HELPER_CONTAINER_PATH = '/usr/local/bin/devcon-ssh-proxy';
const ENV_HELPER_HOST_PATH = path.resolve(__dirname, '..', 'docker', 'devcon', 'devcon-env');
const COORD_HELPER_HOST_PATH = path.resolve(__dirname, '..', 'docker', 'devcon', 'devcon-coord');
const DEFAULT_IMAGE_DOCKERFILE_PATH = path.resolve(__dirname, '..', 'docker', 'devcon', 'Dockerfile');
const DEFAULT_DEVCON_IMAGE = 'devcon:latest';
const SSH_BRIDGE_SCRIPT_PATH = path.resolve(__dirname, 'ssh-bridge.js');
const REMOTE_CGROUP_CONTROLLERS = ['memory', 'io', 'pids', 'cpu'];
const REMOTE_CGROUP_DELEGATED_DIR = '/sys/fs/cgroup/devcon';

const PERSONAL_DEFAULT_KEY_NAMES = new Set(['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'id_xmss', 'id_ed25519_sk', 'id_ecdsa_sk']);

export function sshRegistryPath(): string {
  return path.join(os.homedir(), '.config', 'devcon', 'ssh.json');
}

export function sshKeysDir(): string {
  return path.join(os.homedir(), '.config', 'devcon', 'ssh', 'keys');
}

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_\-./:@]+$/.test(arg)) {
    return arg;
  }
  return `'${arg.replace(/'/g, `'"'"'`)}'`;
}

export function validateSshProfileName(name: string): string {
  const trimmed = name.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(trimmed)) {
    throw new Error(`Invalid SSH profile name "${name}". Use 1-64 characters: letters, numbers, dot, underscore, or dash.`);
  }
  return trimmed;
}

export function parseSshTargets(raw: string): string[] {
  const names = raw.split(',').map((entry) => entry.trim()).filter(Boolean);
  if (names.length === 0) {
    throw new Error('--ssh requires a profile name, e.g. --ssh su02');
  }
  return names.map((name) => validateSshProfileName(name));
}

function validateSshToken(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${label} must not be empty.`);
  }
  if (/[\s\x00-\x1f\x7f"'`\\;]/.test(trimmed)) {
    throw new Error(`Invalid ${label} "${value}": whitespace, quotes, and control characters are not allowed.`);
  }
  if (trimmed.startsWith('-')) {
    throw new Error(`Invalid ${label} "${value}": must not start with "-".`);
  }
  return trimmed;
}

export function validateProxyJump(raw: string): string {
  const hops = raw.split(',').map((hop) => hop.trim()).filter(Boolean);
  if (hops.length === 0) {
    throw new Error('ProxyJump must not be empty.');
  }
  return hops.map((hop) => validateSshToken(hop, 'ProxyJump hop')).join(',');
}

function parseSshPort(raw: string, flag: string): number {
  const parsed = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
    throw new Error(`${flag} must be a port number between 1 and 65535, got "${raw}".`);
  }
  return parsed;
}

function expandHomePath(rawPath: string): string {
  const home = os.homedir();
  if (rawPath === '~') {
    return home;
  }
  if (rawPath.startsWith('~/')) {
    return path.join(home, rawPath.substring(2));
  }
  return path.resolve(rawPath);
}

export function formatKnownHostsTarget(hostName: string, port: number): string {
  return port === 22 ? hostName : `[${hostName}]:${port}`;
}

export function formatDestinationConstraint(user: string, hostName: string, port: number): string {
  return `${user}@${formatKnownHostsTarget(hostName, port)}`;
}

export function loadSshRegistry(): SshRegistry {
  const filePath = sshRegistryPath();
  if (!existsSync(filePath)) {
    return { version: 1, profiles: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(`Failed to parse ${filePath}: ${error instanceof Error ? error.message : error}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${filePath} must contain a JSON object.`);
  }
  const rawProfiles = (parsed as { profiles?: unknown }).profiles;
  if (!rawProfiles || typeof rawProfiles !== 'object' || Array.isArray(rawProfiles)) {
    return { version: 1, profiles: {} };
  }
  const profiles: Record<string, SshProfile> = {};
  for (const [name, entry] of Object.entries(rawProfiles as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }
    const obj = entry as Record<string, unknown>;
    if (
      typeof obj.hostName !== 'string'
      || typeof obj.user !== 'string'
      || typeof obj.keyPath !== 'string'
    ) {
      continue;
    }
    const port = typeof obj.port === 'number' && Number.isInteger(obj.port) && obj.port > 0 && obj.port <= 65535
      ? obj.port
      : 22;
    const knownHosts = Array.isArray(obj.knownHosts)
      ? obj.knownHosts.filter((line): line is string => typeof line === 'string' && line.trim().length > 0)
      : [];
    const rawSandbox = obj.sandbox && typeof obj.sandbox === 'object' && !Array.isArray(obj.sandbox)
      ? obj.sandbox as Record<string, unknown>
      : undefined;
    const sandbox: SshSandboxConfig | undefined = rawSandbox
      && typeof rawSandbox.image === 'string'
      && typeof rawSandbox.dir === 'string'
      && typeof rawSandbox.containerName === 'string'
      ? {
        image: rawSandbox.image,
        dir: rawSandbox.dir,
        workDir: typeof rawSandbox.workDir === 'string' && rawSandbox.workDir ? rawSandbox.workDir : undefined,
        containerName: rawSandbox.containerName,
        memory: typeof rawSandbox.memory === 'string' && rawSandbox.memory ? rawSandbox.memory : undefined,
        cpus: typeof rawSandbox.cpus === 'string' && rawSandbox.cpus ? rawSandbox.cpus : undefined,
        shmSize: typeof rawSandbox.shmSize === 'string' && rawSandbox.shmSize ? rawSandbox.shmSize : undefined,
        pidsLimit: typeof rawSandbox.pidsLimit === 'number' && Number.isInteger(rawSandbox.pidsLimit) && rawSandbox.pidsLimit > 0
          ? rawSandbox.pidsLimit
          : 512,
        gpu: rawSandbox.gpu === true,
        cgroup: rawSandbox.cgroup === true,
        network: typeof rawSandbox.network === 'string' && rawSandbox.network ? rawSandbox.network : undefined,
        mounts: Array.isArray(rawSandbox.mounts)
          ? rawSandbox.mounts.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
          : [],
      }
      : undefined;
    profiles[name] = {
      name,
      hostName: obj.hostName,
      user: obj.user,
      port,
      proxyJump: typeof obj.proxyJump === 'string' && obj.proxyJump.trim() ? obj.proxyJump.trim() : undefined,
      keyPath: obj.keyPath,
      knownHosts,
      sandbox,
      createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : new Date().toISOString(),
    };
  }
  return { version: 1, profiles };
}

export function saveSshRegistry(registry: SshRegistry): void {
  const filePath = sshRegistryPath();
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  writeFileSync(filePath, `${JSON.stringify(registry, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

export function resolveSshProfiles(names: string[]): SshProfile[] {
  const registry = loadSshRegistry();
  const seen = new Set<string>();
  const resolved: SshProfile[] = [];
  for (const rawName of names) {
    const name = validateSshProfileName(rawName);
    if (seen.has(name)) {
      continue;
    }
    seen.add(name);
    const profile = registry.profiles[name];
    if (!profile) {
      throw new Error(`Unknown SSH profile "${name}". Create it with "devcon ssh add ${name}" or list profiles with "devcon ssh list".`);
    }
    validateSshToken(profile.hostName, `SSH profile "${name}" hostName`);
    validateSshToken(profile.user, `SSH profile "${name}" user`);
    if (profile.proxyJump) {
      validateProxyJump(profile.proxyJump);
    }
    resolved.push(profile);
  }
  return resolved;
}

interface HostSshInspection {
  hostName?: string;
  user?: string;
  port?: number;
  proxyJump?: string;
}

function inspectHostSshConfig(alias: string): HostSshInspection {
  const result = spawnSync('ssh', ['-G', '--', alias], { encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    return {};
  }
  const inspected: HostSshInspection = {};
  for (const line of result.stdout.split('\n')) {
    const idx = line.indexOf(' ');
    if (idx <= 0) {
      continue;
    }
    const key = line.substring(0, idx).trim().toLowerCase();
    const val = line.substring(idx + 1).trim();
    if (!val) {
      continue;
    }
    if (key === 'hostname') {
      inspected.hostName = val;
    } else if (key === 'user') {
      inspected.user = val;
    } else if (key === 'port') {
      const parsed = Number(val);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        inspected.port = parsed;
      }
    } else if (key === 'proxyjump' && val.toLowerCase() !== 'none') {
      inspected.proxyJump = val;
    }
  }
  return inspected;
}

function normalizeKnownHostLines(rawOutput: string, expectedTarget: string, rewriteHostField: boolean): string[] {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of rawOutput.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts.length < 3) {
      continue;
    }
    const normalized = rewriteHostField && !parts[0].startsWith('|1|')
      ? `${expectedTarget} ${parts.slice(1).join(' ')}`
      : line;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      lines.push(normalized);
    }
  }
  return lines;
}

function lookupLocalKnownHosts(hostName: string, port: number, alias: string, explicitFile?: string): string[] {
  const target = formatKnownHostsTarget(hostName, port);
  const fileArgs = explicitFile ? ['-f', explicitFile] : [];

  const direct = spawnSync('ssh-keygen', ['-F', target, ...fileArgs], { encoding: 'utf8' });
  if (direct.status === 0 && direct.stdout.trim()) {
    const found = normalizeKnownHostLines(direct.stdout, target, false);
    if (found.length > 0) {
      return found;
    }
  }

  if (alias !== hostName) {
    const aliasTarget = formatKnownHostsTarget(alias, port);
    const byAlias = spawnSync('ssh-keygen', ['-F', aliasTarget, ...fileArgs], { encoding: 'utf8' });
    if (byAlias.status === 0 && byAlias.stdout.trim()) {
      // Only reuse alias-matched lines if they are not hashed, so we can re-key
      // them to the actual HostName used by StrictHostKeyChecking and ssh-add -h.
      const unhashed = byAlias.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#') && !line.startsWith('|1|'));
      const found = normalizeKnownHostLines(unhashed.join('\n'), target, true);
      if (found.length > 0) {
        return found;
      }
    }
  }

  return [];
}

function scanRemoteKnownHosts(hostName: string, port: number, proxyJump?: string): string[] {
  const target = formatKnownHostsTarget(hostName, port);
  if (!proxyJump) {
    const res = spawnSync('ssh-keyscan', ['-T', '5', '-p', String(port), hostName], { encoding: 'utf8' });
    if (res.status !== 0 || !res.stdout.trim()) {
      return [];
    }
    return normalizeKnownHostLines(res.stdout, target, true);
  }

  const { jumpFlags, targetHost } = buildJumpSshTargetArgs(proxyJump);
  const remoteCmd = `ssh-keyscan -T 5 -p ${port} ${shellQuote(hostName)}`;
  const res = spawnSync(
    'ssh',
    ['-o', 'ConnectTimeout=10', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', ...jumpFlags, '--', targetHost, remoteCmd],
    { encoding: 'utf8' },
  );
  if (res.status !== 0 || !res.stdout.trim()) {
    return [];
  }
  return normalizeKnownHostLines(res.stdout, target, true);
}

export function readPublicKey(keyPath: string): string {
  const pubPath = `${keyPath}.pub`;
  if (existsSync(pubPath)) {
    const content = readFileSync(pubPath, 'utf8').trim();
    if (content) {
      return content;
    }
  }
  const derived = spawnSync('ssh-keygen', ['-y', '-f', keyPath], { encoding: 'utf8' });
  if (derived.error || derived.status !== 0 || !derived.stdout.trim()) {
    throw new Error(`Failed to read public key for ${keyPath}: ${(derived.stderr || derived.error?.message || 'ssh-keygen failed').trim()}`);
  }
  return derived.stdout.trim();
}

function generateManagedKey(alias: string, rotate: boolean): { keyPath: string; created: boolean } {
  const keysDir = sshKeysDir();
  mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(keysDir, alias);
  if (existsSync(keyPath)) {
    if (!rotate) {
      return { keyPath, created: false };
    }
    rmSync(keyPath, { force: true });
    rmSync(`${keyPath}.pub`, { force: true });
  }
  const result = spawnSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', `devcon-${alias}`, '-f', keyPath], {
    encoding: 'utf8',
  });
  if (result.error || result.status !== 0) {
    throw new Error(`Failed to generate SSH key at ${keyPath}: ${(result.stderr || result.error?.message || 'ssh-keygen failed').trim()}`);
  }
  chmodSync(keyPath, 0o600);
  if (existsSync(`${keyPath}.pub`)) {
    chmodSync(`${keyPath}.pub`, 0o644);
  }
  return { keyPath, created: true };
}

function isPersonalDefaultKey(keyPath: string): boolean {
  const sshDir = path.resolve(os.homedir(), '.ssh');
  const resolved = path.resolve(keyPath);
  return path.dirname(resolved) === sshDir && PERSONAL_DEFAULT_KEY_NAMES.has(path.basename(resolved));
}

function isManagedKeyPath(keyPath: string): boolean {
  const managedDir = path.resolve(sshKeysDir());
  const resolved = path.resolve(keyPath);
  return path.dirname(resolved) === managedDir;
}

function formatAuthorizedKeysGuidance(profile: SshProfile, publicKey: string): string {
  const lines = [
    `Authorize this dedicated key on ${profile.user}@${profile.hostName} (~/.ssh/authorized_keys):`,
    `  restrict ${publicKey}`,
    '  (Add ",pty" -> "restrict,pty ..." only if the agent needs an interactive TTY,',
    '   or "restrict,command=\\"...\\"" to limit allowed remote commands.)',
  ];
  if (profile.proxyJump) {
    lines.push(
      `Note: ProxyJump "${profile.proxyJump}" runs on the host as a raw port forward to ${profile.hostName}:${profile.port};`,
      `      no key changes on "${profile.proxyJump}" are needed.`,
    );
  }
  return lines.join('\n');
}

export function buildScopedSshAgentInstructions(profiles: SshProfile[]): string {
  const aliases = profiles.map((p) => p.name);
  const lines: string[] = [
    `Devcon scoped SSH access is enabled for: ${aliases.join(', ')}.`,
    'Use standard `ssh <alias> \'<command>\'`, `scp`, or `rsync` directly (no `-F`, `-i`, or jump flags needed; host-side routing and isolated key authentication are preconfigured).',
    'Do not attempt to SSH to hosts outside this allowlist; authentication is host-restricted to these targets.',
  ];

  for (const p of profiles) {
    const via = p.proxyJump ? ` (via host jump ${p.proxyJump})` : '';
    lines.push(`- \`${p.name}\` (${p.user}@${p.hostName}${p.port !== 22 ? `:${p.port}` : ''}${via})`);
    if (p.sandbox) {
      lines.push(
        `  - Commands on \`${p.name}\` run inside an isolated non-root Docker sandbox (no interactive TTY shells; always pass a command).`,
        `  - Default workdir is \`/workspace\`${p.sandbox.workDir ? ` (remote path: ${p.sandbox.workDir})` : ''}; persistent environment lives at \`/opt/devcon/env\` (run \`ssh ${p.name} 'devcon-env info'\`; do not use sudo/apt).`,
      );
      if (p.sandbox.mounts.length > 0) {
        lines.push(`  - Extra mounts inside \`${p.name}\`: ${p.sandbox.mounts.join(', ')}.`);
      }
      if (p.sandbox.gpu) {
        lines.push(`  - NVIDIA GPUs are exposed inside \`${p.name}\`.`);
      }
      if (p.sandbox.cgroup) {
        lines.push(
          `  - Each \`ssh ${p.name} '...'\` call runs in a fresh disposable container with cgroup v2 delegated at \`$DEVCON_CGROUP_DIR\` (${REMOTE_CGROUP_DELEGATED_DIR}; controllers: memory, io, pids, cpu). \`/workspace\`, \`/opt/devcon/env\`, and extra mounts persist across calls.`,
          '  - Inside a command, create a child cgroup under `$DEVCON_CGROUP_DIR/<run>`, set `memory.max` and `memory.swap.max` (0), and migrate `( echo "$BASHPID" > "$DEVCON_CGROUP_DIR/<run>/cgroup.procs"; exec ... )`. Use per-file `POSIX_FADV_DONTNEED` for page-cache eviction (`/proc/sys/vm/drop_caches` is unavailable without root).',
        );
      }
      lines.push(
        `  - For long-running jobs that must survive SSH/VPN disconnects (never rely on \`nohup ... &\` over a normal ssh call), use the gate's detached job commands:`,
        `    - \`ssh ${p.name} '@bg start <job-name> <command>'\` (starts a detached remote container with the same mounts${p.sandbox.cgroup ? ' and cgroup delegation' : ''})`,
        `    - \`ssh ${p.name} '@bg status'\` | \`ssh ${p.name} '@bg logs <job-name> [lines]'\` | \`ssh ${p.name} '@bg stop <job-name>'\``,
        `  - Before starting heavy benchmarks on \`${p.name}\`, check \`ssh ${p.name} '@bg status'\`, \`ssh ${p.name} 'devcon-coord locks'\`, and \`ssh ${p.name} 'uptime'\`, and acquire an advisory remote lock with \`ssh ${p.name} 'devcon-coord lock benchmark --ttl 2h --reason "..."'\` (unlock when done; remote locks live in \`/run/devcon/coord\` on \`${p.name}\` and survive disconnects).`,
      );
    }
  }

  return lines.join('\n');
}

export function buildScopedSshConfig(
  profiles: SshProfile[],
  paths: {
    keysDir: string;
    knownHostsPath: string;
    socketsDir: string;
    proxyHelperPath: string;
  },
): string {
  const blocks: string[] = [
    '# Generated by devcon (--ssh). Read-only scoped SSH configuration.',
  ];
  for (const profile of profiles) {
    const lines = [
      `Host ${profile.name}`,
      `  HostName ${profile.hostName}`,
      `  User ${profile.user}`,
      `  Port ${profile.port}`,
    ];
    if (profile.proxyJump) {
      const sockPath = path.posix.join(paths.socketsDir, `${profile.name}.sock`);
      lines.push(`  ProxyCommand ${paths.proxyHelperPath} ${sockPath}`);
    }
    lines.push(
      `  IdentityFile ${path.posix.join(paths.keysDir, `${profile.name}.pub`)}`,
      '  IdentitiesOnly yes',
      `  UserKnownHostsFile ${paths.knownHostsPath}`,
      '  GlobalKnownHostsFile /dev/null',
      '  StrictHostKeyChecking yes',
      '  ForwardAgent no',
      '  ForwardX11 no',
      '  ClearAllForwardings yes',
    );
    blocks.push(lines.join('\n'));
  }
  return `${blocks.join('\n\n')}\n`;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFile(
  filePath: string,
  timeoutMs: number,
  checkAlive?: () => string | undefined,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      return;
    }
    const deadReason = checkAlive?.();
    if (deadReason !== undefined) {
      throw new Error(deadReason);
    }
    await sleepMs(40);
  }
  const deadReason = checkAlive?.();
  if (deadReason !== undefined) {
    throw new Error(deadReason);
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

function killProcessSafe(child: ChildProcess | undefined): void {
  if (!child || child.killed || child.exitCode !== null) {
    return;
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // Process already exited.
  }
}

function killProcessGroupSafe(pid: number): void {
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Process already exited.
    }
  }
}

export async function prepareScopedSshSession(
  profiles: SshProfile[],
  options: {
    dryRun: boolean;
    webMode: boolean;
    containerMode?: boolean;
  },
): Promise<ScopedSshSession> {
  const containerMode = options.containerMode ?? true;
  if (profiles.length === 0) {
    throw new Error('prepareScopedSshSession requires at least one SSH profile.');
  }

  const needsProxyHelper = profiles.some((p) => Boolean(p.proxyJump));
  if (needsProxyHelper && !existsSync(SSH_PROXY_HELPER_HOST_PATH)) {
    throw new Error(`Devcon SSH proxy helper is missing at ${SSH_PROXY_HELPER_HOST_PATH}. Reinstall Devcon.`);
  }

  const publicKeys = new Map<string, string>();
  const allKnownHostLines: string[] = [];
  const seenKnownHostLines = new Set<string>();

  for (const profile of profiles) {
    if (!existsSync(profile.keyPath)) {
      throw new Error(`SSH key for profile "${profile.name}" does not exist at ${profile.keyPath}. Run "devcon ssh add ${profile.name} --force" to recreate it.`);
    }
    if (profile.knownHosts.length === 0) {
      throw new Error(`SSH profile "${profile.name}" has no pinned host keys. Run "devcon ssh refresh-keys ${profile.name}" first.`);
    }
    publicKeys.set(profile.name, readPublicKey(profile.keyPath));
    for (const line of profile.knownHosts) {
      if (!seenKnownHostLines.has(line)) {
        seenKnownHostLines.add(line);
        allKnownHostLines.push(line);
      }
    }
  }

  const sessionDir = mkdtempSync(path.join(os.tmpdir(), 'devcon-ssh-'));
  chmodSync(sessionDir, 0o700);
  const keysDir = path.join(sessionDir, 'keys');
  const socketsDir = path.join(sessionDir, 'sockets');
  const knownHostsPath = path.join(sessionDir, 'known_hosts');
  const configPath = path.join(sessionDir, 'config');
  const agentSocketPath = path.join(sessionDir, 'agent.sock');

  const cleanupTargets = [sessionDir];
  const cleanupProcessGroups: number[] = [];
  const activeChildren = new Set<ChildProcess>();
  const activeBridges = new Set<JumpBridgeHandle>();
  let cleanedUp = false;

  const cleanup = (): void => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    for (const bridge of activeBridges) {
      bridge.close();
    }
    activeBridges.clear();
    for (const child of activeChildren) {
      killProcessSafe(child);
    }
    activeChildren.clear();
    for (const pgid of cleanupProcessGroups) {
      killProcessGroupSafe(pgid);
    }
    for (const target of cleanupTargets) {
      try {
        rmSync(target, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors.
      }
    }
  };

  try {
    mkdirSync(keysDir, { mode: 0o700 });
    mkdirSync(socketsDir, { mode: 0o700 });

    for (const profile of profiles) {
      const pubFile = path.join(keysDir, `${profile.name}.pub`);
      writeFileSync(pubFile, `${publicKeys.get(profile.name)}\n`, { encoding: 'utf8', mode: 0o644 });
    }
    writeFileSync(knownHostsPath, `${allKnownHostLines.join('\n')}\n`, { encoding: 'utf8', mode: 0o644 });

    const configContent = buildScopedSshConfig(profiles, containerMode
      ? {
        keysDir: `${SSH_CONTAINER_DIR}/keys`,
        knownHostsPath: `${SSH_CONTAINER_DIR}/known_hosts`,
        socketsDir: `${SSH_CONTAINER_DIR}/sockets`,
        proxyHelperPath: SSH_PROXY_HELPER_CONTAINER_PATH,
      }
      : {
        keysDir,
        knownHostsPath,
        socketsDir,
        proxyHelperPath: SSH_PROXY_HELPER_HOST_PATH,
      });
    writeFileSync(configPath, configContent, { encoding: 'utf8', mode: 0o644 });

    if (!options.dryRun) {
      // 1. Start ephemeral, isolated ssh-agent.
      let agentExitError: string | undefined;
      const agentChild = spawn('ssh-agent', ['-D', '-a', agentSocketPath], {
        detached: options.webMode,
        stdio: 'ignore',
      });
      agentChild.once('error', (err) => {
        agentExitError = `Failed to start ssh-agent: ${err.message}`;
      });
      agentChild.once('exit', (code, signal) => {
        agentExitError = `ssh-agent exited before creating socket (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
      });

      if (options.webMode) {
        if (agentChild.pid) {
          cleanupProcessGroups.push(agentChild.pid);
        }
        agentChild.unref();
      } else {
        activeChildren.add(agentChild);
      }

      await waitForFile(agentSocketPath, 5000, () => agentExitError);

      // 2. Load each profile's dedicated key with OpenSSH destination constraints.
      let warnedNoDestinationConstraint = false;
      for (const profile of profiles) {
        const dest = formatDestinationConstraint(profile.user, profile.hostName, profile.port);
        const addEnv = { ...process.env, SSH_AUTH_SOCK: agentSocketPath };
        const constrained = spawnSync('ssh-add', ['-H', knownHostsPath, '-h', dest, profile.keyPath], {
          env: addEnv,
          stdio: ['inherit', 'pipe', 'pipe'],
          encoding: 'utf8',
        });
        if (constrained.error) {
          throw new Error(`Failed to run ssh-add for "${profile.name}": ${constrained.error.message}`);
        }
        if (constrained.status !== 0) {
          const stderr = (constrained.stderr || '').trim();
          if (/(unknown|illegal|invalid) option/i.test(stderr)) {
            if (!warnedNoDestinationConstraint) {
              console.warn('Host OpenSSH does not support destination constraints (ssh-add -h requires OpenSSH 8.9+); loading key into the isolated agent without -h.');
              warnedNoDestinationConstraint = true;
            }
            const fallback = spawnSync('ssh-add', [profile.keyPath], {
              env: addEnv,
              stdio: ['inherit', 'pipe', 'pipe'],
              encoding: 'utf8',
            });
            if (fallback.status !== 0) {
              throw new Error(`Failed to load SSH key for "${profile.name}": ${(fallback.stderr || '').trim()}`);
            }
          } else {
            throw new Error(`Failed to load destination-constrained SSH key for "${profile.name}" (${dest}): ${stderr || 'ssh-add failed'}`);
          }
        }
      }

      // 3. Start host-side on-demand Unix-socket ProxyJump bridges.
      // Bridges open `ssh -W <host>:<port> <proxyJump>` lazily per connection,
      // so launching devcon never blocks or fails when a VPN is disconnected.
      for (const profile of profiles) {
        if (!profile.proxyJump) {
          continue;
        }
        const tunnelSocketPath = path.join(socketsDir, `${profile.name}.sock`);

        if (options.webMode) {
          let bridgeExit: string | undefined;
          const bridgeChild = spawn(
            process.execPath,
            [SSH_BRIDGE_SCRIPT_PATH, tunnelSocketPath, profile.hostName, String(profile.port), profile.proxyJump],
            {
              detached: true,
              stdio: 'ignore',
            },
          );
          bridgeChild.once('error', (err) => {
            bridgeExit = `Failed to start SSH jump bridge for "${profile.name}": ${err.message}`;
          });
          bridgeChild.once('exit', (code) => {
            bridgeExit = `SSH jump bridge for "${profile.name}" exited unexpectedly (code=${code ?? 'null'})`;
          });
          if (bridgeChild.pid) {
            cleanupProcessGroups.push(bridgeChild.pid);
          }
          bridgeChild.unref();

          await waitForFile(tunnelSocketPath, 5000, () => bridgeExit);
        } else {
          const bridge = await startOnDemandJumpBridge({
            socketPath: tunnelSocketPath,
            hostName: profile.hostName,
            port: profile.port,
            proxyJump: profile.proxyJump,
          });
          activeBridges.add(bridge);
        }
      }
    }

    const mounts: ScopedSshMount[] = containerMode
      ? [
        { source: agentSocketPath, target: SSH_AGENT_CONTAINER_SOCKET },
        { source: configPath, target: SSH_CONTAINER_CONFIG_D_PATH, readOnly: true },
        { source: configPath, target: `${SSH_CONTAINER_DIR}/config`, readOnly: true },
        { source: knownHostsPath, target: `${SSH_CONTAINER_DIR}/known_hosts`, readOnly: true },
        { source: keysDir, target: `${SSH_CONTAINER_DIR}/keys`, readOnly: true },
        ...(needsProxyHelper
          ? [
            { source: socketsDir, target: `${SSH_CONTAINER_DIR}/sockets` },
            { source: SSH_PROXY_HELPER_HOST_PATH, target: SSH_PROXY_HELPER_CONTAINER_PATH, readOnly: true },
          ]
          : []),
      ]
      : [];

    return {
      profiles,
      sessionDir,
      configPath,
      agentSocketPath,
      mounts,
      env: {
        SSH_AUTH_SOCK: containerMode ? SSH_AGENT_CONTAINER_SOCKET : agentSocketPath,
      },
      agentInstructions: buildScopedSshAgentInstructions(profiles),
      cleanupTargets,
      cleanupProcessGroups,
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

const DEFAULT_SANDBOX_IMAGE = DEFAULT_DEVCON_IMAGE;
const DEFAULT_SANDBOX_DIR = '~/devcon';
const DEFAULT_SANDBOX_PIDS_LIMIT = 512;

interface SandboxOptionOverrides {
  image?: string;
  dir?: string;
  workDir?: string;
  memory?: string;
  cpus?: string;
  shmSize?: string;
  pidsLimit?: number;
  gpu?: boolean;
  cgroup?: boolean;
  network?: string;
  mounts: string[];
  clearMounts?: boolean;
}

function validateSandboxImage(raw: string): string {
  const trimmed = raw.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,255}$/.test(trimmed)) {
    throw new Error(`Invalid --image "${raw}".`);
  }
  return trimmed;
}

function validateSandboxDir(raw: string, flag = '--dir'): string {
  const trimmed = raw.trim().replace(/\/+$/, '') || '/';
  if (!(trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('/'))) {
    throw new Error(`Invalid ${flag} "${raw}". Use an absolute path or ~/... (e.g. ~/devcon).`);
  }
  if (/[\s\x00-\x1f\x7f"'`\\$;]/.test(trimmed) || trimmed === '/') {
    throw new Error(`Invalid ${flag} "${raw}".`);
  }
  return trimmed;
}

function validateSandboxMemory(raw: string, flag = '--memory'): string {
  const trimmed = raw.trim().toLowerCase();
  if (!/^\d+(\.\d+)?[bkmg]?$/.test(trimmed)) {
    throw new Error(`Invalid ${flag} "${raw}". Use a size like 16g or 512m.`);
  }
  return trimmed;
}

function validateSandboxCpus(raw: string): string {
  const trimmed = raw.trim();
  const num = Number(trimmed);
  if (!/^\d+(\.\d+)?$/.test(trimmed) || !(num > 0)) {
    throw new Error(`Invalid --cpus "${raw}". Use a positive number like 4 or 1.5.`);
  }
  return trimmed;
}

function validateSandboxPids(raw: string): number {
  const parsed = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(parsed) || parsed < 16 || parsed > 1000000) {
    throw new Error(`Invalid --pids "${raw}". Use an integer between 16 and 1000000.`);
  }
  return parsed;
}

function validateSandboxNetwork(raw: string): string {
  const trimmed = raw.trim();
  if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    throw new Error(`Invalid --network "${raw}".`);
  }
  return trimmed;
}

function validateSandboxMount(raw: string): string {
  const trimmed = raw.trim();
  if (/[\s\x00-\x1f\x7f"'`\\$;,]/.test(trimmed)) {
    throw new Error(`Invalid --mount "${raw}": whitespace, commas, quotes, and shell metacharacters are not allowed.`);
  }
  const parts = trimmed.split(':');
  // Shorthand: /mnt/nvme/exp[:ro|:rw] mounts at the same path inside the container.
  if (parts.length === 1) {
    const src = parts[0];
    if (!src.startsWith('/') || src === '/') {
      throw new Error(`Invalid --mount "${raw}". Use HOST_PATH[:ro|:rw] (absolute) or HOST_PATH:CONTAINER_PATH[:ro|:rw].`);
    }
    return `${src}:${src}`;
  }
  if (parts.length === 2 && (parts[1] === 'ro' || parts[1] === 'rw')) {
    const [src, mode] = parts;
    if (!src.startsWith('/') || src === '/') {
      throw new Error(`Invalid --mount "${raw}". Shorthand HOST_PATH:${mode} requires an absolute non-root path.`);
    }
    return `${src}:${src}:${mode}`;
  }
  if (parts.length < 2 || parts.length > 3) {
    throw new Error(`Invalid --mount "${raw}". Use HOST_PATH[:ro|:rw] or HOST_PATH:CONTAINER_PATH[:ro|:rw].`);
  }
  const [src, dst, mode] = parts;
  if (!src || !dst || !dst.startsWith('/') || dst === '/') {
    throw new Error(`Invalid --mount "${raw}". Container target must be an absolute non-root path.`);
  }
  if (mode !== undefined && mode !== 'ro' && mode !== 'rw') {
    throw new Error(`Invalid --mount "${raw}": mode must be "ro" or "rw".`);
  }
  return trimmed;
}

function parseSandboxMountSpec(spec: string): { source: string; target: string; readOnly: boolean } {
  const parts = spec.split(':');
  const source = parts[0];
  const target = parts[1];
  const readOnly = parts[2] === 'ro';
  return { source, target, readOnly };
}

function resolveSandboxConfig(profile: SshProfile, overrides: SandboxOptionOverrides): SshSandboxConfig {
  const existing = profile.sandbox;
  const safeAlias = profile.name.replace(/[^A-Za-z0-9_.-]/g, '-');
  const safeUser = profile.user.replace(/[^A-Za-z0-9_.-]/g, '-');
  const mounts = overrides.clearMounts
    ? [...overrides.mounts]
    : [...new Set([...(existing?.mounts ?? []), ...overrides.mounts])];

  return {
    image: overrides.image ?? existing?.image ?? DEFAULT_SANDBOX_IMAGE,
    dir: overrides.dir ?? existing?.dir ?? DEFAULT_SANDBOX_DIR,
    workDir: overrides.workDir ?? existing?.workDir,
    containerName: existing?.containerName ?? `devcon-box-${safeAlias}-${safeUser}`,
    memory: overrides.memory ?? existing?.memory,
    cpus: overrides.cpus ?? existing?.cpus,
    shmSize: overrides.shmSize ?? existing?.shmSize,
    pidsLimit: overrides.pidsLimit ?? existing?.pidsLimit ?? DEFAULT_SANDBOX_PIDS_LIMIT,
    gpu: overrides.gpu ?? existing?.gpu ?? false,
    cgroup: overrides.cgroup ?? existing?.cgroup ?? false,
    network: overrides.network ?? existing?.network,
    mounts,
  };
}

function buildRemoteBaseDirExpr(dir: string): string {
  if (dir === '~') {
    return '"$HOME"';
  }
  if (dir.startsWith('~/')) {
    return `"$HOME/${dir.substring(2)}"`;
  }
  return shellQuote(dir);
}

function extractPublicKeyPair(publicKey: string): string {
  const parts = publicKey.trim().split(/\s+/);
  if (parts.length < 2) {
    throw new Error('Invalid SSH public key format.');
  }
  return `${parts[0]} ${parts[1]}`;
}

function buildHostAdminSshArgs(profile: SshProfile): string[] {
  return [
    '-o', 'ConnectTimeout=15',
    '-o', `HostName=${profile.hostName}`,
    '-o', `User=${profile.user}`,
    '-o', `Port=${profile.port}`,
    ...(profile.proxyJump ? ['-J', profile.proxyJump] : []),
    '--',
    profile.name,
    'bash -s',
  ];
}

function runHostAdminSshScript(profile: SshProfile, script: string, actionLabel: string): void {
  const res = spawnSync('ssh', buildHostAdminSshArgs(profile), {
    input: script,
    encoding: 'utf8',
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (res.error) {
    throw new Error(`Failed to run ssh for ${actionLabel} on "${profile.name}": ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`Remote ${actionLabel} on "${profile.name}" failed (exit ${res.status ?? 'null'}).`);
  }
}

function buildRemoteCgroupBootstrapScript(): string {
  const enableList = REMOTE_CGROUP_CONTROLLERS.map((c) => `+${c}`).join(' ');
  return [
    '#!/bin/sh',
    'set -eu',
    'fail() { echo "[devcon cgroup] DELEGATION FAILED: $*" >&2; exit 78; }',
    'UID_NUM="$1"',
    'GID_NUM="$2"',
    'shift 2',
    'for cmd in mount awk setpriv; do command -v "$cmd" >/dev/null || fail "missing $cmd in image"; done',
    '[ "$(cat /proc/self/cgroup)" = \'0::/\' ] || fail "unexpected cgroup namespace"',
    'root=/sys/fs/cgroup',
    'awk \'$5 == "/sys/fs/cgroup" && $4 == "/" { for (i=7;i<=NF;i++) if ($i == "-" && $(i+1) == "cgroup2") ok=1 } END { exit !ok }\' /proc/self/mountinfo || fail "unexpected cgroup2 mount root"',
    'mount -o remount,bind,rw,nosuid,nodev,noexec "$root" || fail "cannot make private cgroup2 mount writable"',
    '[ -w "$root/cgroup.subtree_control" ] || fail "private cgroup2 mount is still read-only"',
    `for c in ${REMOTE_CGROUP_CONTROLLERS.join(' ')}; do`,
    '  grep -qw "$c" "$root/cgroup.controllers" || fail "controller $c unavailable"',
    'done',
    'mkdir "$root/devcon"',
    'mkdir "$root/devcon/holding"',
    'for p in $(cat "$root/cgroup.procs"); do',
    '  if ! echo "$p" > "$root/devcon/holding/cgroup.procs" 2>/dev/null; then',
    '    [ ! -d "/proc/$p" ] || fail "cannot migrate bootstrap process"',
    '  fi',
    'done',
    '[ -z "$(cat "$root/cgroup.procs")" ] || fail "namespace root is populated"',
    `echo '${enableList}' > "$root/cgroup.subtree_control"`,
    `echo '${enableList}' > "$root/devcon/cgroup.subtree_control"`,
    'chown -R "${UID_NUM}:${GID_NUM}" "$root/devcon"',
    'exec setpriv --reuid="$UID_NUM" --regid="$GID_NUM" --clear-groups --bounding-set=-all --inh-caps=-all --ambient-caps=-all --no-new-privs /bin/bash -c -- "$@"',
    '',
  ].join('\n');
}

function buildRemoteSandboxSetupScript(
  profile: SshProfile,
  sandbox: SshSandboxConfig,
  publicKey: string,
): string {
  const baseDirExpr = buildRemoteBaseDirExpr(sandbox.dir);
  const workDirExpr = sandbox.workDir ? buildRemoteBaseDirExpr(sandbox.workDir) : '"$BASE_DIR/work"';
  const gateFilename = `gate-${profile.name}.sh`;
  const bootstrapFilename = `cgroup-bootstrap-${profile.name}.sh`;
  const keyPair = extractPublicKeyPair(publicKey);
  const envHelperB64 = existsSync(ENV_HELPER_HOST_PATH)
    ? readFileSync(ENV_HELPER_HOST_PATH).toString('base64')
    : '';
  const coordHelperB64 = existsSync(COORD_HELPER_HOST_PATH)
    ? readFileSync(COORD_HELPER_HOST_PATH).toString('base64')
    : '';
  const defaultDockerfileB64 = sandbox.image === DEFAULT_DEVCON_IMAGE && existsSync(DEFAULT_IMAGE_DOCKERFILE_PATH)
    ? readFileSync(DEFAULT_IMAGE_DOCKERFILE_PATH).toString('base64')
    : '';
  const bootstrapB64 = sandbox.cgroup
    ? Buffer.from(buildRemoteCgroupBootstrapScript(), 'utf8').toString('base64')
    : '';

  const extraDockerFlags: string[] = [];
  if (sandbox.memory) {
    extraDockerFlags.push(`--memory=${shellQuote(sandbox.memory)}`, `--memory-swap=${shellQuote(sandbox.memory)}`);
  }
  if (sandbox.cpus) {
    extraDockerFlags.push(`--cpus=${shellQuote(sandbox.cpus)}`);
  }
  if (sandbox.shmSize) {
    extraDockerFlags.push(`--shm-size=${shellQuote(sandbox.shmSize)}`);
  }
  if (sandbox.gpu) {
    extraDockerFlags.push('--gpus', 'all');
  }
  if (sandbox.network) {
    extraDockerFlags.push(`--network=${shellQuote(sandbox.network)}`);
  }
  const ensureWritableMountLines: string[] = [];
  for (const mount of sandbox.mounts) {
    const parsed = parseSandboxMountSpec(mount);
    const srcExpr = parsed.source === '~' || parsed.source.startsWith('~/')
      ? `"$HOME${parsed.source.substring(1)}"`
      : shellQuote(parsed.source);
    const mountSpec = `type=bind,source=${parsed.source === '~' || parsed.source.startsWith('~/') ? `$HOME${parsed.source.substring(1)}` : parsed.source},target=${parsed.target}${parsed.readOnly ? ',readonly' : ''}`;
    extraDockerFlags.push('--mount', parsed.source === '~' || parsed.source.startsWith('~/') ? `"${mountSpec}"` : shellQuote(mountSpec));
    if (!parsed.readOnly) {
      // Pre-create writable mount sources as the non-root SSH user (never let dockerd create root:root dirs,
      // especially on tmpfs paths like /dev/shm/... that reset on reboot).
      ensureWritableMountLines.push(`[ -e ${srcExpr} ] || mkdir -p ${srcExpr}`);
    }
  }
  const extraFlagsSnippet = extraDockerFlags.length > 0
    ? ` \\\n    ${extraDockerFlags.join(' ')}`
    : '';

  const envFlagsLines = [
    '    -e HOME=/workspace \\',
    '    -e DEVCON_ENV=/opt/devcon/env \\',
    `    -e DEVCON_ENV_NAME=${shellQuote(`remote-${profile.name}`)} \\`,
    '    -e DEVCON_COORD_DIR=/run/devcon/coord \\',
    `    -e DEVCON_COORD_GROUP=${shellQuote(`remote-${profile.name}`)} \\`,
    `    -e DEVCON_SESSION_ID=${shellQuote(`remote-${profile.name}`)} \\`,
    '    -e DEVCON_COORD_REMOTE=1 \\',
    '    -e VIRTUAL_ENV=/opt/devcon/env/python \\',
    '    -e PIP_CACHE_DIR=/opt/devcon/env/cache/pip \\',
    '    -e UV_CACHE_DIR=/opt/devcon/env/cache/uv \\',
    '    -e GRADLE_USER_HOME=/opt/devcon/env/gradle \\',
    '    -e MAVEN_OPTS=-Dmaven.repo.local=/opt/devcon/env/maven/repository \\',
    '    -e CARGO_HOME=/opt/devcon/env/cargo \\',
    '    -e RUSTUP_HOME=/opt/devcon/env/rustup \\',
    '    -e PATH=/opt/devcon/env/python/bin:/opt/devcon/env/bin:/opt/devcon/env/npm/bin:/opt/devcon/env/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \\',
  ];

  const setupLines: string[] = [
    'set -euo pipefail',
    '',
    `BASE_DIR=${baseDirExpr}`,
    `WORK_DIR=${workDirExpr}`,
    'ENV_DIR="$BASE_DIR/env"',
    'ENV_HELPER_PATH="$BASE_DIR/devcon-env"',
    'COORD_DIR="$BASE_DIR/coord"',
    'COORD_HELPER_PATH="$BASE_DIR/devcon-coord"',
    `GATE_PATH="$BASE_DIR/${gateFilename}"`,
    `BOOTSTRAP_PATH="$BASE_DIR/${bootstrapFilename}"`,
    `CONTAINER=${shellQuote(sandbox.containerName)}`,
    `IMAGE=${shellQuote(sandbox.image)}`,
    `PIDS_LIMIT=${shellQuote(String(sandbox.pidsLimit))}`,
    `PUBLIC_KEY=${shellQuote(publicKey.trim())}`,
    `KEY_PAIR=${shellQuote(keyPair)}`,
    '',
    'command -v docker >/dev/null 2>&1 || {',
    '  echo "Error: docker is not installed on $(hostname)." >&2',
    '  exit 1',
    '}',
    'docker info >/dev/null 2>&1 || {',
    '  echo "Error: docker daemon is not accessible for user $USER on $(hostname)." >&2',
    '  exit 1',
    '}',
    '',
    'if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then',
    ...(defaultDockerfileB64
      ? [
        '  echo "Building $IMAGE on $(hostname) from Devcon\'s bundled Dockerfile..."',
        '  BUILD_TMP="$(mktemp -d)"',
        `  printf '%s' ${shellQuote(defaultDockerfileB64)} | base64 -d > "$BUILD_TMP/Dockerfile"`,
        '  docker build -t "$IMAGE" "$BUILD_TMP"',
        '  rm -rf "$BUILD_TMP"',
      ]
      : [
        '  echo "Pulling sandbox image $IMAGE on $(hostname)..."',
        '  docker pull "$IMAGE"',
      ]),
    'fi',
    '',
    'mkdir -p "$BASE_DIR" "$WORK_DIR" "$ENV_DIR" "$COORD_DIR/sessions" "$COORD_DIR/status" "$COORD_DIR/board" "$COORD_DIR/locks"',
    ...ensureWritableMountLines,
  ];

  if (envHelperB64) {
    setupLines.push(
      `printf '%s' ${shellQuote(envHelperB64)} | base64 -d > "$ENV_HELPER_PATH.devcon.$$.tmp"`,
      'chmod 755 "$ENV_HELPER_PATH.devcon.$$.tmp"',
      'mv "$ENV_HELPER_PATH.devcon.$$.tmp" "$ENV_HELPER_PATH"',
    );
  }
  if (coordHelperB64) {
    setupLines.push(
      `printf '%s' ${shellQuote(coordHelperB64)} | base64 -d > "$COORD_HELPER_PATH.devcon.$$.tmp"`,
      'chmod 755 "$COORD_HELPER_PATH.devcon.$$.tmp"',
      'mv "$COORD_HELPER_PATH.devcon.$$.tmp" "$COORD_HELPER_PATH"',
    );
  }

  if (sandbox.cgroup) {
    setupLines.push(
      '',
      `printf '%s' ${shellQuote(bootstrapB64)} | base64 -d > "$BOOTSTRAP_PATH.devcon.$$.tmp"`,
      'chmod 755 "$BOOTSTRAP_PATH.devcon.$$.tmp"',
      'mv "$BOOTSTRAP_PATH.devcon.$$.tmp" "$BOOTSTRAP_PATH"',
      '',
      'echo "Verifying cgroup v2 delegation on $(hostname)..."',
      'NNP_LINE=""',
      'NNP_LINE_2=""',
      'if docker run --rm --cgroupns=private --cap-add=SYS_ADMIN --security-opt=seccomp=unconfined --security-opt=apparmor=unconfined --security-opt=no-new-privileges:true -u 0:0 \\',
      '  -e HOME=/workspace \\',
      `  -e DEVCON_CGROUP_DIR=${REMOTE_CGROUP_DELEGATED_DIR} \\`,
      '  -v "$BOOTSTRAP_PATH:/tmp/devcon-cgroup-bootstrap.sh:ro" \\',
      '  --entrypoint /tmp/devcon-cgroup-bootstrap.sh \\',
      '  "$IMAGE" "$(id -u)" "$(id -g)" \'test -w "$DEVCON_CGROUP_DIR/cgroup.procs" && echo "cgroup v2 delegation verified on $(hostname)"\' >/dev/null 2>&1; then',
      "  NNP_LINE='    --security-opt=no-new-privileges:true \\'",
      "  NNP_LINE_2='  --security-opt=no-new-privileges:true \\'",
      '  echo "cgroup v2 delegation verified on $(hostname)"',
      'else',
      '  echo "Note: remote Docker blocks --security-opt=no-new-privileges on cgroup bootstrap; relying on setpriv --no-new-privs inside bootstrap."',
      '  docker run --rm --cgroupns=private --cap-add=SYS_ADMIN --security-opt=seccomp=unconfined --security-opt=apparmor=unconfined -u 0:0 \\',
      '    -e HOME=/workspace \\',
      `    -e DEVCON_CGROUP_DIR=${REMOTE_CGROUP_DELEGATED_DIR} \\`,
      '    -v "$BOOTSTRAP_PATH:/tmp/devcon-cgroup-bootstrap.sh:ro" \\',
      '    --entrypoint /tmp/devcon-cgroup-bootstrap.sh \\',
      '    "$IMAGE" "$(id -u)" "$(id -g)" \'test -w "$DEVCON_CGROUP_DIR/cgroup.procs" && echo "cgroup v2 delegation verified on $(hostname)"\'',
      'fi',
    );
  } else {
    setupLines.push(
      'rm -f "$BOOTSTRAP_PATH"',
      '',
      'NNP_LINE=""',
      'if docker run --rm -u "$(id -u):$(id -g)" --cap-drop=ALL --security-opt=no-new-privileges:true "$IMAGE" true >/dev/null 2>&1; then',
      "  NNP_LINE='    --security-opt=no-new-privileges:true \\'",
      'else',
      '  echo "Note: remote Docker AppArmor blocks --security-opt=no-new-privileges; using --cap-drop=ALL + non-root UID + default AppArmor/seccomp."',
      'fi',
    );
  }

  const safeAlias = profile.name.replace(/[^A-Za-z0-9_.-]/g, '-');
  const safeUser = profile.user.replace(/[^A-Za-z0-9_.-]/g, '-');
  const jobPrefix = `devcon-job-${safeAlias}-${safeUser}-`;

  const bgDispatchPrelude = [
    'if [[ "$SSH_ORIGINAL_COMMAND" == "@bg" || "$SSH_ORIGINAL_COMMAND" == "@bg "* ]]; then',
    '  bg_rest="${SSH_ORIGINAL_COMMAND#@bg}"',
    '  bg_rest="${bg_rest#"${bg_rest%%[![:space:]]*}"}"',
    '  bg_action="${bg_rest%%[[:space:]]*}"',
    '  if [ "$bg_action" = "$bg_rest" ]; then',
    '    bg_tail=""',
    '  else',
    '    bg_tail="${bg_rest#"$bg_action"}"',
    '    bg_tail="${bg_tail#"${bg_tail%%[![:space:]]*}"}"',
    '  fi',
    '  case "$bg_action" in',
    '    status|ls)',
    '      docker ps -a --filter "name=^/${JOB_PREFIX}" --format \'table {{.Names}}\\t{{.Status}}\\t{{.RunningFor}}\' | sed "s/^${JOB_PREFIX}//"',
    '      exit 0',
    '      ;;',
    '    logs)',
    '      bg_job="${bg_tail%%[[:space:]]*}"',
    '      if [ "$bg_job" = "$bg_tail" ]; then',
    '        bg_lines="100"',
    '      else',
    '        bg_lines="${bg_tail#"$bg_job"}"',
    '        bg_lines="${bg_lines#"${bg_lines%%[![:space:]]*}"}"',
    '        bg_lines="${bg_lines%%[[:space:]]*}"',
    '      fi',
    '      [[ "$bg_job" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$ ]] || { echo "Invalid job name: $bg_job" >&2; exit 2; }',
    '      [[ "$bg_lines" =~ ^[0-9]+$ ]] || { echo "Invalid line count: $bg_lines" >&2; exit 2; }',
    '      exec docker logs --tail "$bg_lines" "${JOB_PREFIX}${bg_job}"',
    '      ;;',
    '    stop|rm)',
    '      bg_job="${bg_tail%%[[:space:]]*}"',
    '      [[ "$bg_job" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$ ]] || { echo "Invalid job name: $bg_job" >&2; exit 2; }',
    '      docker rm -f "${JOB_PREFIX}${bg_job}" >/dev/null && echo "Stopped job $bg_job"',
    '      exit 0',
    '      ;;',
    '    start)',
    '      bg_job="${bg_tail%%[[:space:]]*}"',
    '      if [ "$bg_job" = "$bg_tail" ]; then',
    '        bg_cmd=""',
    '      else',
    '        bg_cmd="${bg_tail#"$bg_job"}"',
    '        bg_cmd="${bg_cmd#"${bg_cmd%%[![:space:]]*}"}"',
    '      fi',
    '      [[ "$bg_job" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$ ]] || { echo "Usage: @bg start <job-name> <command>" >&2; exit 2; }',
    '      [ -n "$bg_cmd" ] || { echo "Usage: @bg start <job-name> <command>" >&2; exit 2; }',
    '      if docker inspect "${JOB_PREFIX}${bg_job}" >/dev/null 2>&1; then',
    '        if docker inspect -f \'{{.State.Running}}\' "${JOB_PREFIX}${bg_job}" 2>/dev/null | grep -qx true; then',
    '          echo "Job \\"$bg_job\\" is already running. Stop it first with: @bg stop $bg_job" >&2',
    '          exit 1',
    '        fi',
    '        docker rm -f "${JOB_PREFIX}${bg_job}" >/dev/null 2>&1 || true',
    '      fi',
    '      run_sandbox_detached "${JOB_PREFIX}${bg_job}" "$bg_cmd"',
    '      echo "Started detached job $bg_job"',
    '      exit 0',
    '      ;;',
    '    *)',
    '      echo "Usage: @bg <start <job> <cmd> | status | logs <job> [lines] | stop <job>>" >&2',
    '      exit 2',
    '      ;;',
    '  esac',
    'fi',
  ];

  setupLines.push(
    '',
    'GATE_TMP="$GATE_PATH.devcon.$$.tmp"',
    '{',
    "  cat <<'DEVCON_GATE_HEAD'",
    '#!/bin/bash',
    'set -euo pipefail',
    'DEVCON_GATE_HEAD',
    `  printf 'CONTAINER=%s\\n' ${shellQuote(shellQuote(sandbox.containerName))}`,
    `  printf 'JOB_PREFIX=%s\\n' ${shellQuote(shellQuote(jobPrefix))}`,
    `  printf 'IMAGE=%s\\n' ${shellQuote(shellQuote(sandbox.image))}`,
    '  printf \'WORK=%s\\n\' "$(printf "\'%s\'" "$(printf \'%s\' "$WORK_DIR" | sed "s/\'/\'\\\\\'\'/g")")"',
    '  printf \'ENV_DIR=%s\\n\' "$(printf "\'%s\'" "$(printf \'%s\' "$ENV_DIR" | sed "s/\'/\'\\\\\'\'/g")")"',
    '  printf \'ENV_HELPER=%s\\n\' "$(printf "\'%s\'" "$(printf \'%s\' "$ENV_HELPER_PATH" | sed "s/\'/\'\\\\\'\'/g")")"',
    '  printf \'COORD_DIR=%s\\n\' "$(printf "\'%s\'" "$(printf \'%s\' "$COORD_DIR" | sed "s/\'/\'\\\\\'\'/g")")"',
    '  printf \'COORD_HELPER=%s\\n\' "$(printf "\'%s\'" "$(printf \'%s\' "$COORD_HELPER_PATH" | sed "s/\'/\'\\\\\'\'/g")")"',
  );

  if (sandbox.cgroup) {
    setupLines.push(
      '  printf \'BOOTSTRAP=%s\\n\' "$(printf "\'%s\'" "$(printf \'%s\' "$BOOTSTRAP_PATH" | sed "s/\'/\'\\\\\'\'/g")")"',
      "  cat <<'DEVCON_GATE_CGROUP_FN_HEAD'",
      'mkdir -p "$WORK" "$ENV_DIR" "$COORD_DIR/sessions" "$COORD_DIR/status" "$COORD_DIR/board" "$COORD_DIR/locks"',
      ...ensureWritableMountLines,
      '',
      'if [ -z "${SSH_ORIGINAL_COMMAND:-}" ]; then',
      '  echo "Interactive shells are disabled; pass a command." >&2',
      '  exit 1',
      'fi',
      '',
      'run_sandbox_detached() {',
      '  local name="$1"',
      '  local cmd="$2"',
      '  docker run -d \\',
      '    --name "$name" \\',
      '    --cgroupns=private \\',
      '    --cap-add=SYS_ADMIN \\',
      '    --security-opt=seccomp=unconfined \\',
      '    --security-opt=apparmor=unconfined \\',
      'DEVCON_GATE_CGROUP_FN_HEAD',
      '  if [ -n "$NNP_LINE" ]; then',
      "    printf '%s\\n' \"$NNP_LINE\"",
      '  fi',
      "  cat <<'DEVCON_GATE_CGROUP_FN_MID'",
      '    -u 0:0 \\',
      `    -e DEVCON_CGROUP_DIR=${REMOTE_CGROUP_DELEGATED_DIR} \\`,
      '    --mount "type=bind,source=$BOOTSTRAP,target=/tmp/devcon-cgroup-bootstrap.sh,readonly" \\',
      '    --entrypoint /tmp/devcon-cgroup-bootstrap.sh \\',
      ...envFlagsLines,
      'DEVCON_GATE_CGROUP_FN_MID',
      `  printf '    --pids-limit=%s%s \\\\\\n' "$PIDS_LIMIT" ${shellQuote(extraFlagsSnippet)}`,
      "  cat <<'DEVCON_GATE_CGROUP_FN_TAIL'",
      ...(envHelperB64 ? ['    --mount "type=bind,source=$ENV_HELPER,target=/usr/local/bin/devcon-env,readonly" \\'] : []),
      ...(coordHelperB64 ? ['    --mount "type=bind,source=$COORD_HELPER,target=/usr/local/bin/devcon-coord,readonly" \\'] : []),
      '    --mount "type=bind,source=$COORD_DIR,target=/run/devcon/coord" \\',
      '    --mount "type=bind,source=$ENV_DIR,target=/opt/devcon/env" \\',
      '    --mount "type=bind,source=$WORK,target=/workspace" \\',
      '    -w /workspace \\',
      '    "$IMAGE" "$(id -u)" "$(id -g)" "$cmd" >/dev/null',
      '}',
      '',
      ...bgDispatchPrelude,
      '',
      'exec docker run --rm -i \\',
      '  --cgroupns=private \\',
      '  --cap-add=SYS_ADMIN \\',
      '  --security-opt=seccomp=unconfined \\',
      '  --security-opt=apparmor=unconfined \\',
      'DEVCON_GATE_CGROUP_FN_TAIL',
      '  if [ -n "$NNP_LINE_2" ]; then',
      "    printf '%s\\n' \"$NNP_LINE_2\"",
      '  fi',
      "  cat <<'DEVCON_GATE_CGROUP_RUN_MID'",
      '  -u 0:0 \\',
      `  -e DEVCON_CGROUP_DIR=${REMOTE_CGROUP_DELEGATED_DIR} \\`,
      '  --mount "type=bind,source=$BOOTSTRAP,target=/tmp/devcon-cgroup-bootstrap.sh,readonly" \\',
      '  --entrypoint /tmp/devcon-cgroup-bootstrap.sh \\',
      ...envFlagsLines.map((line) => line.replace(/^    /, '  ')),
      'DEVCON_GATE_CGROUP_RUN_MID',
      `  printf '  --pids-limit=%s%s \\\\\\n' "$PIDS_LIMIT" ${shellQuote(extraFlagsSnippet.replace(/\n    /g, '\n  '))}`,
      "  cat <<'DEVCON_GATE_CGROUP_TAIL'",
      ...(envHelperB64 ? ['  --mount "type=bind,source=$ENV_HELPER,target=/usr/local/bin/devcon-env,readonly" \\'] : []),
      ...(coordHelperB64 ? ['  --mount "type=bind,source=$COORD_HELPER,target=/usr/local/bin/devcon-coord,readonly" \\'] : []),
      '  --mount "type=bind,source=$COORD_DIR,target=/run/devcon/coord" \\',
      '  --mount "type=bind,source=$ENV_DIR,target=/opt/devcon/env" \\',
      '  --mount "type=bind,source=$WORK,target=/workspace" \\',
      '  -w /workspace \\',
      '  "$IMAGE" "$(id -u)" "$(id -g)" "$SSH_ORIGINAL_COMMAND"',
      'DEVCON_GATE_CGROUP_TAIL',
    );
  } else {
    setupLines.push(
      "  cat <<'DEVCON_GATE_FN_HEAD'",
      'mkdir -p "$WORK" "$ENV_DIR" "$COORD_DIR/sessions" "$COORD_DIR/status" "$COORD_DIR/board" "$COORD_DIR/locks"',
      ...ensureWritableMountLines,
      '',
      'if [ -z "${SSH_ORIGINAL_COMMAND:-}" ]; then',
      '  echo "Interactive shells are disabled; pass a command." >&2',
      '  exit 1',
      'fi',
      '',
      'run_sandbox_detached() {',
      '  local name="$1"',
      '  local cmd="$2"',
      '  docker run -d \\',
      '    --name "$name" \\',
      '    -u "$(id -u):$(id -g)" \\',
      '    --cap-drop=ALL \\',
      'DEVCON_GATE_FN_HEAD',
      '  if [ -n "$NNP_LINE" ]; then',
      "    printf '%s\\n' \"$NNP_LINE\"",
      '  fi',
      `  printf '    --pids-limit=%s%s \\\\\\n' "$PIDS_LIMIT" ${shellQuote(extraFlagsSnippet)}`,
      "  cat <<'DEVCON_GATE_MID'",
      ...envFlagsLines,
      ...(envHelperB64 ? ['    --mount "type=bind,source=$ENV_HELPER,target=/usr/local/bin/devcon-env,readonly" \\'] : []),
      ...(coordHelperB64 ? ['    --mount "type=bind,source=$COORD_HELPER,target=/usr/local/bin/devcon-coord,readonly" \\'] : []),
      '    --mount "type=bind,source=$COORD_DIR,target=/run/devcon/coord" \\',
      '    --mount "type=bind,source=$ENV_DIR,target=/opt/devcon/env" \\',
      '    --mount "type=bind,source=$WORK,target=/workspace" \\',
      '    -w /workspace \\',
      '    "$IMAGE" /bin/bash -lc -- "$cmd" >/dev/null',
      '}',
      '',
      ...bgDispatchPrelude,
      '',
      'if ! docker inspect -f \'{{.State.Running}}\' "$CONTAINER" 2>/dev/null | grep -qx true; then',
      '  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true',
      '  docker run -d \\',
      '    --name "$CONTAINER" \\',
      '    -u "$(id -u):$(id -g)" \\',
      '    --cap-drop=ALL \\',
      'DEVCON_GATE_MID',
      '  if [ -n "$NNP_LINE" ]; then',
      "    printf '%s\\n' \"$NNP_LINE\"",
      '  fi',
      `  printf '    --pids-limit=%s%s \\\\\\n' "$PIDS_LIMIT" ${shellQuote(extraFlagsSnippet)}`,
      "  cat <<'DEVCON_GATE_TAIL'",
      ...envFlagsLines,
      ...(envHelperB64 ? ['    --mount "type=bind,source=$ENV_HELPER,target=/usr/local/bin/devcon-env,readonly" \\'] : []),
      ...(coordHelperB64 ? ['    --mount "type=bind,source=$COORD_HELPER,target=/usr/local/bin/devcon-coord,readonly" \\'] : []),
      '    --mount "type=bind,source=$COORD_DIR,target=/run/devcon/coord" \\',
      '    --mount "type=bind,source=$ENV_DIR,target=/opt/devcon/env" \\',
      '    --mount "type=bind,source=$WORK,target=/workspace" \\',
      '    -w /workspace \\',
      '    "$IMAGE" sleep infinity >/dev/null',
      'fi',
      '',
      'exec docker exec -i "$CONTAINER" /bin/bash -lc -- "$SSH_ORIGINAL_COMMAND"',
      'DEVCON_GATE_TAIL',
    );
  }

  setupLines.push(
    '} > "$GATE_TMP"',
    'chmod 700 "$GATE_TMP"',
    'mv "$GATE_TMP" "$GATE_PATH"',
    '',
    '# Recreate any existing sandbox container on next SSH command so new settings apply.',
    'docker rm -f "$CONTAINER" >/dev/null 2>&1 || true',
    '',
    '# Idempotently update ~/.ssh/authorized_keys for this dedicated key only.',
    'mkdir -p "$HOME/.ssh"',
    'chmod 700 "$HOME/.ssh"',
    'AK="$HOME/.ssh/authorized_keys"',
    'AK_TMP="$AK.devcon.$$.tmp"',
    'touch "$AK"',
    'awk -v kp="$KEY_PAIR" \'index($0, kp) == 0 { print }\' "$AK" > "$AK_TMP"',
    'printf \'restrict,command="%s" %s\\n\' "$GATE_PATH" "$PUBLIC_KEY" >> "$AK_TMP"',
    'chmod 600 "$AK_TMP"',
    'mv "$AK_TMP" "$AK"',
    '',
    sandbox.cgroup
      ? 'echo "Installed cgroup-delegated remote sandbox gate at $GATE_PATH (workspace: $WORK_DIR, env: $ENV_DIR)."'
      : 'echo "Installed remote sandbox gate at $GATE_PATH (container: $CONTAINER, workspace: $WORK_DIR, env: $ENV_DIR)."',
    '',
  );

  return setupLines.join('\n');
}

function buildRemoteSandboxResetScript(sandbox: SshSandboxConfig): string {
  return `set -euo pipefail
CONTAINER=${shellQuote(sandbox.containerName)}
if docker rm -f "$CONTAINER" >/dev/null 2>&1; then
  echo "Removed remote sandbox container $CONTAINER (will be recreated on next ssh)."
else
  echo "Remote sandbox container $CONTAINER was not running."
fi
`;
}

function buildRemoteRevokeScript(profile: SshProfile, publicKey: string): string {
  const keyPair = extractPublicKeyPair(publicKey);
  const safeAlias = profile.name.replace(/[^A-Za-z0-9_.-]/g, '-');
  const safeUser = profile.user.replace(/[^A-Za-z0-9_.-]/g, '-');
  const jobPrefix = `devcon-job-${safeAlias}-${safeUser}-`;
  const sandboxCleanup = profile.sandbox
    ? `
BASE_DIR=${buildRemoteBaseDirExpr(profile.sandbox.dir)}
GATE_PATH="$BASE_DIR/gate-${profile.name}.sh"
BOOTSTRAP_PATH="$BASE_DIR/cgroup-bootstrap-${profile.name}.sh"
CONTAINER=${shellQuote(profile.sandbox.containerName)}
JOB_PREFIX=${shellQuote(jobPrefix)}
rm -f "$GATE_PATH" "$BOOTSTRAP_PATH"
docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
for cid in $(docker ps -aq --filter "name=^/\${JOB_PREFIX}" 2>/dev/null || true); do
  docker rm -f "$cid" >/dev/null 2>&1 || true
done
echo "Removed remote gate $GATE_PATH and containers (kept workspace/env data in $BASE_DIR)."
`
    : '';
  return `set -euo pipefail
KEY_PAIR=${shellQuote(keyPair)}
AK="$HOME/.ssh/authorized_keys"
if [ -f "$AK" ]; then
  AK_TMP="$AK.devcon.$$.tmp"
  awk -v kp="$KEY_PAIR" 'index($0, kp) == 0 { print }' "$AK" > "$AK_TMP"
  chmod 600 "$AK_TMP"
  mv "$AK_TMP" "$AK"
  echo "Removed devcon key from $AK."
fi
${sandboxCleanup}`;
}

function promptYesNo(question: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(question, (answer) => {
      rl.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    });
  });
}

function printSshHelp(): void {
  console.log('Usage:');
  console.log('  devcon ssh list');
  console.log('  devcon ssh add <alias> [--host HOST] [--user USER] [--port PORT] [--jump JUMP|--no-jump] [--key PATH] [--known-hosts-file PATH] [--no-keyscan] [--rotate-key] [--force] [--no-sandbox] [remote container flags]');
  console.log('  devcon ssh configure <alias> [--image IMG] [--memory SIZE] [--cpus N] [--shm SIZE] [--pids N] [--gpu|--no-gpu] [--cgroup|--no-cgroup] [--network NET] [--mount SRC[:DST][:ro]] [--clear-mounts] [--work DIR] [--dir DIR] [--skip-test]');
  console.log('  devcon ssh reset <alias>');
  console.log('  devcon ssh show <alias>');
  console.log('  devcon ssh refresh-keys <alias> [--known-hosts-file PATH]');
  console.log('  devcon ssh test <alias>');
  console.log('  devcon ssh remove <alias> [--revoke]');
}

function tryParseSandboxFlag(
  args: string[],
  index: number,
  overrides: SandboxOptionOverrides,
): { consumed: number; matched: boolean } {
  const rawArg = args[index];
  // Accept both normal devcon flags (--cgroup, --gpu, --memory, --mount, ...)
  // and legacy --sandbox-* aliases.
  const arg = rawArg.startsWith('--sandbox-') ? `--${rawArg.substring('--sandbox-'.length)}` : rawArg;
  const nextVal = (flag: string): string => {
    const val = args[index + 1];
    if (val === undefined) {
      throw new Error(`${flag} requires a value.`);
    }
    return val;
  };

  if (arg === '--image') {
    overrides.image = validateSandboxImage(nextVal(rawArg));
    return { consumed: 2, matched: true };
  }
  if (arg.startsWith('--image=')) {
    overrides.image = validateSandboxImage(arg.substring('--image='.length));
    return { consumed: 1, matched: true };
  }
  if (arg === '--dir') {
    overrides.dir = validateSandboxDir(nextVal(rawArg), '--dir');
    return { consumed: 2, matched: true };
  }
  if (arg.startsWith('--dir=')) {
    overrides.dir = validateSandboxDir(arg.substring('--dir='.length), '--dir');
    return { consumed: 1, matched: true };
  }
  if (arg === '--work') {
    overrides.workDir = validateSandboxDir(nextVal(rawArg), '--work');
    return { consumed: 2, matched: true };
  }
  if (arg.startsWith('--work=')) {
    overrides.workDir = validateSandboxDir(arg.substring('--work='.length), '--work');
    return { consumed: 1, matched: true };
  }
  if (arg === '--memory') {
    overrides.memory = validateSandboxMemory(nextVal(rawArg), '--memory');
    return { consumed: 2, matched: true };
  }
  if (arg.startsWith('--memory=')) {
    overrides.memory = validateSandboxMemory(arg.substring('--memory='.length), '--memory');
    return { consumed: 1, matched: true };
  }
  if (arg === '--cpus') {
    overrides.cpus = validateSandboxCpus(nextVal(rawArg));
    return { consumed: 2, matched: true };
  }
  if (arg.startsWith('--cpus=')) {
    overrides.cpus = validateSandboxCpus(arg.substring('--cpus='.length));
    return { consumed: 1, matched: true };
  }
  if (arg === '--shm') {
    overrides.shmSize = validateSandboxMemory(nextVal(rawArg), '--shm');
    return { consumed: 2, matched: true };
  }
  if (arg.startsWith('--shm=')) {
    overrides.shmSize = validateSandboxMemory(arg.substring('--shm='.length), '--shm');
    return { consumed: 1, matched: true };
  }
  if (arg === '--pids') {
    overrides.pidsLimit = validateSandboxPids(nextVal(rawArg));
    return { consumed: 2, matched: true };
  }
  if (arg.startsWith('--pids=')) {
    overrides.pidsLimit = validateSandboxPids(arg.substring('--pids='.length));
    return { consumed: 1, matched: true };
  }
  if (arg === '--gpu') {
    overrides.gpu = true;
    return { consumed: 1, matched: true };
  }
  if (arg === '--no-gpu') {
    overrides.gpu = false;
    return { consumed: 1, matched: true };
  }
  if (arg === '--cgroup') {
    overrides.cgroup = true;
    return { consumed: 1, matched: true };
  }
  if (arg === '--no-cgroup') {
    overrides.cgroup = false;
    return { consumed: 1, matched: true };
  }
  if (arg === '--network') {
    overrides.network = validateSandboxNetwork(nextVal(rawArg));
    return { consumed: 2, matched: true };
  }
  if (arg.startsWith('--network=')) {
    overrides.network = validateSandboxNetwork(arg.substring('--network='.length));
    return { consumed: 1, matched: true };
  }
  if (arg === '--mount') {
    overrides.mounts.push(validateSandboxMount(nextVal(rawArg)));
    return { consumed: 2, matched: true };
  }
  if (arg.startsWith('--mount=')) {
    overrides.mounts.push(validateSandboxMount(arg.substring('--mount='.length)));
    return { consumed: 1, matched: true };
  }
  if (arg === '--clear-mounts') {
    overrides.clearMounts = true;
    return { consumed: 1, matched: true };
  }
  return { consumed: 0, matched: false };
}

async function provisionRemoteSandbox(
  alias: string,
  overrides: SandboxOptionOverrides,
  skipTest: boolean,
): Promise<void> {
  const registry = loadSshRegistry();
  const profile = registry.profiles[alias];
  if (!profile) {
    throw new Error(`Unknown SSH profile "${alias}". Create it first with "devcon ssh add ${alias}".`);
  }
  if (!existsSync(profile.keyPath)) {
    throw new Error(`SSH key for profile "${alias}" is missing at ${profile.keyPath}.`);
  }
  const publicKey = readPublicKey(profile.keyPath);
  const sandbox = resolveSandboxConfig(profile, overrides);

  console.log(`Provisioning remote Docker sandbox on "${profile.name}" (${profile.user}@${profile.hostName}${profile.proxyJump ? ` via ${profile.proxyJump}` : ''})...`);
  const script = buildRemoteSandboxSetupScript(profile, sandbox, publicKey);
  runHostAdminSshScript(profile, script, 'sandbox setup');

  profile.sandbox = sandbox;
  saveSshRegistry(registry);

  if (!skipTest && profile.knownHosts.length > 0) {
    await handleSshTest([alias]);
  }
}

async function handleSshAdd(args: string[]): Promise<void> {
  let alias: string | undefined;
  let hostOverride: string | undefined;
  let userOverride: string | undefined;
  let portOverride: number | undefined;
  let jumpOverride: string | undefined;
  let noJump = false;
  let keyOverride: string | undefined;
  let knownHostsFile: string | undefined;
  let noKeyscan = false;
  let rotateKey = false;
  let force = false;
  let sandboxMode: 'auto' | 'yes' | 'no' = 'auto';
  let skipTest = false;
  const sandboxOverrides: SandboxOptionOverrides = { mounts: [] };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const sandboxFlag = tryParseSandboxFlag(args, i, sandboxOverrides);
    if (sandboxFlag.matched) {
      sandboxMode = 'yes';
      i += sandboxFlag.consumed - 1;
      continue;
    }
    const nextValue = (flag: string): string => {
      const value = args[i + 1];
      if (value === undefined) {
        throw new Error(`${flag} requires a value.`);
      }
      i += 1;
      return value;
    };

    if (arg === '--sandbox') {
      sandboxMode = 'yes';
    } else if (arg === '--no-sandbox') {
      sandboxMode = 'no';
    } else if (arg === '--skip-test') {
      skipTest = true;
    } else if (arg === '--host') {
      hostOverride = nextValue('--host');
    } else if (arg.startsWith('--host=')) {
      hostOverride = arg.substring('--host='.length);
    } else if (arg === '--user') {
      userOverride = nextValue('--user');
    } else if (arg.startsWith('--user=')) {
      userOverride = arg.substring('--user='.length);
    } else if (arg === '--port') {
      portOverride = parseSshPort(nextValue('--port'), '--port');
    } else if (arg.startsWith('--port=')) {
      portOverride = parseSshPort(arg.substring('--port='.length), '--port');
    } else if (arg === '--jump') {
      jumpOverride = nextValue('--jump');
    } else if (arg.startsWith('--jump=')) {
      jumpOverride = arg.substring('--jump='.length);
    } else if (arg === '--no-jump') {
      noJump = true;
    } else if (arg === '--key') {
      keyOverride = nextValue('--key');
    } else if (arg.startsWith('--key=')) {
      keyOverride = arg.substring('--key='.length);
    } else if (arg === '--known-hosts-file') {
      knownHostsFile = expandHomePath(nextValue('--known-hosts-file'));
    } else if (arg.startsWith('--known-hosts-file=')) {
      knownHostsFile = expandHomePath(arg.substring('--known-hosts-file='.length));
    } else if (arg === '--no-keyscan') {
      noKeyscan = true;
    } else if (arg === '--rotate-key') {
      rotateKey = true;
    } else if (arg === '--force') {
      force = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option "${arg}" for "devcon ssh add".`);
    } else if (!alias) {
      alias = validateSshProfileName(arg);
    } else {
      throw new Error(`Unexpected extra argument "${arg}" for "devcon ssh add".`);
    }
  }

  if (!alias) {
    throw new Error('Usage: devcon ssh add <alias> [--host HOST] [--user USER] [--port PORT] [--jump JUMP|--no-jump] [--key PATH] [--sandbox ...]');
  }

  const registry = loadSshRegistry();
  const existingProfile = registry.profiles[alias];
  if (existingProfile && !force) {
    throw new Error(`SSH profile "${alias}" already exists. Pass --force to update it or remove it first with "devcon ssh remove ${alias}".`);
  }

  const inspected = inspectHostSshConfig(alias);
  const hostName = validateSshToken(hostOverride ?? inspected.hostName ?? alias, 'host');
  const defaultUser = (() => {
    try {
      return os.userInfo().username;
    } catch {
      return process.env.USER || 'root';
    }
  })();
  const user = validateSshToken(userOverride ?? inspected.user ?? defaultUser, 'user');
  const port = portOverride ?? inspected.port ?? 22;
  const rawJump = noJump ? undefined : (jumpOverride ?? inspected.proxyJump);
  const proxyJump = rawJump ? validateProxyJump(rawJump) : undefined;

  let keyPath: string;
  let keyNote: string;
  if (keyOverride) {
    keyPath = expandHomePath(keyOverride);
    if (!existsSync(keyPath)) {
      throw new Error(`SSH key not found at ${keyPath}.`);
    }
    if (isPersonalDefaultKey(keyPath)) {
      console.warn(`Warning: ${keyPath} looks like a personal default SSH key. Prefer a dedicated keypair for Devcon.`);
    }
    keyNote = `Using existing key: ${keyPath}`;
  } else {
    const generated = generateManagedKey(alias, rotateKey);
    keyPath = generated.keyPath;
    keyNote = generated.created
      ? `Generated dedicated key: ${keyPath}`
      : `Reusing existing Devcon key: ${keyPath} (pass --rotate-key to generate a new one)`;
  }

  const publicKey = readPublicKey(keyPath);

  let knownHosts = lookupLocalKnownHosts(hostName, port, alias, knownHostsFile);
  let knownHostsSource = knownHostsFile ? knownHostsFile : '~/.ssh/known_hosts';
  if (knownHosts.length === 0 && !noKeyscan && !knownHostsFile) {
    console.log(`Host key for ${formatKnownHostsTarget(hostName, port)} not found in ~/.ssh/known_hosts; scanning${proxyJump ? ` via ${proxyJump}` : ''}...`);
    knownHosts = scanRemoteKnownHosts(hostName, port, proxyJump);
    knownHostsSource = proxyJump ? `ssh-keyscan via ${proxyJump}` : 'ssh-keyscan';
  }

  const profile: SshProfile = {
    name: alias,
    hostName,
    user,
    port,
    proxyJump,
    keyPath,
    knownHosts,
    sandbox: existingProfile?.sandbox,
    createdAt: new Date().toISOString(),
  };

  registry.profiles[alias] = profile;
  saveSshRegistry(registry);

  console.log(`Saved SSH profile "${alias}" (${user}@${hostName}${port !== 22 ? `:${port}` : ''}${proxyJump ? ` via host jump ${proxyJump}` : ''}).`);
  console.log(`  ${keyNote}`);
  if (knownHosts.length > 0) {
    console.log(`  Pinned ${knownHosts.length} host key(s) from ${knownHostsSource}.`);
  } else {
    console.warn(`  Warning: no host keys were pinned for ${formatKnownHostsTarget(hostName, port)}.`);
    console.warn(`  Run "devcon ssh refresh-keys ${alias}" (or pass --known-hosts-file) before using --ssh ${alias}.`);
  }

  let shouldSetupSandbox = sandboxMode === 'yes';
  if (sandboxMode === 'auto' && process.stdin.isTTY && process.stdout.isTTY) {
    console.log('');
    const dirHint = sandboxOverrides.dir ?? DEFAULT_SANDBOX_DIR;
    shouldSetupSandbox = await promptYesNo(
      `Set up a remote Docker sandbox on "${alias}" now? (installs ${dirHint}/gate-${alias}.sh and updates remote ~/.ssh/authorized_keys) [y/N] `,
    );
  }

  if (shouldSetupSandbox) {
    console.log('');
    await provisionRemoteSandbox(alias, sandboxOverrides, skipTest);
    console.log('');
    console.log(`Ready! Launch with: devcon --ssh ${alias} <tool>`);
    return;
  }

  console.log('');
  console.log(formatAuthorizedKeysGuidance(profile, publicKey));
  console.log('');
  console.log('Next steps:');
  console.log(`  - Automatic Docker sandbox setup: devcon ssh configure ${alias}`);
  console.log(`  - Or manually add the line above to ${user}@${hostName}:~/.ssh/authorized_keys and run: devcon ssh test ${alias}`);
  console.log(`  - Launch with: devcon --ssh ${alias} <tool>`);
}

async function handleSshSetupSandbox(args: string[]): Promise<void> {
  let alias: string | undefined;
  let skipTest = false;
  const overrides: SandboxOptionOverrides = { mounts: [] };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const parsed = tryParseSandboxFlag(args, i, overrides);
    if (parsed.matched) {
      i += parsed.consumed - 1;
      continue;
    }
    if (arg === '--skip-test') {
      skipTest = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option "${arg}" for "devcon ssh configure".`);
    } else if (!alias) {
      alias = validateSshProfileName(arg);
    } else {
      throw new Error(`Unexpected extra argument "${arg}" for "devcon ssh configure".`);
    }
  }

  if (!alias) {
    throw new Error('Usage: devcon ssh configure <alias> [--image IMG] [--memory SIZE] [--cpus N] [--shm SIZE] [--gpu] [--cgroup] [--mount SRC[:DST][:ro]] [--work DIR]');
  }

  await provisionRemoteSandbox(alias, overrides, skipTest);
}

function handleSshResetSandbox(args: string[]): void {
  if (args.length !== 1) {
    throw new Error('Usage: devcon ssh reset <alias>');
  }
  const [profile] = resolveSshProfiles([args[0]]);
  if (!profile.sandbox) {
    throw new Error(`SSH profile "${profile.name}" does not have a managed remote sandbox. Run "devcon ssh configure ${profile.name}" first.`);
  }
  runHostAdminSshScript(profile, buildRemoteSandboxResetScript(profile.sandbox), 'sandbox reset');
}

function handleSshList(): void {
  const registry = loadSshRegistry();
  const entries = Object.values(registry.profiles).sort((a, b) => a.name.localeCompare(b.name));
  if (entries.length === 0) {
    console.log('No scoped SSH profiles configured. Add one with: devcon ssh add <alias>');
    return;
  }
  for (const profile of entries) {
    const target = `${profile.user}@${profile.hostName}${profile.port !== 22 ? `:${profile.port}` : ''}`;
    const route = profile.proxyJump ? `jump=${profile.proxyJump}` : 'direct';
    const keysStatus = profile.knownHosts.length > 0 ? `${profile.knownHosts.length} host key(s)` : 'NO host keys';
    const sandboxStatus = profile.sandbox ? `sandbox=${profile.sandbox.image}` : '';
    console.log(`${profile.name.padEnd(16)} ${target.padEnd(32)} ${route.padEnd(18)} ${keysStatus.padEnd(14)} ${sandboxStatus}`.trimEnd());
  }
}

function handleSshShow(args: string[]): void {
  if (args.length !== 1) {
    throw new Error('Usage: devcon ssh show <alias>');
  }
  const [profile] = resolveSshProfiles([args[0]]);
  console.log(`Name:       ${profile.name}`);
  console.log(`Target:     ${profile.user}@${profile.hostName}:${profile.port}`);
  console.log(`ProxyJump:  ${profile.proxyJump ?? '(direct)'}`);
  console.log(`Key path:   ${profile.keyPath}`);
  console.log(`Host keys:  ${profile.knownHosts.length} pinned`);
  if (profile.sandbox) {
    const sb = profile.sandbox;
    const mode = sb.cgroup ? 'per-command cgroup v2' : `container=${sb.containerName}`;
    console.log(`Sandbox:    ${mode} (image=${sb.image}, dir=${sb.dir}${sb.workDir ? `, work=${sb.workDir}` : ''}, pids=${sb.pidsLimit}${sb.memory ? `, memory=${sb.memory}` : ''}${sb.cpus ? `, cpus=${sb.cpus}` : ''}${sb.shmSize ? `, shm=${sb.shmSize}` : ''}${sb.gpu ? ', gpu=all' : ''}${sb.cgroup ? ', cgroup=v2' : ''}${sb.network ? `, network=${sb.network}` : ''})`);
    if (sb.mounts.length > 0) {
      console.log(`  Mounts:   ${sb.mounts.join(', ')}`);
    }
  }
  if (existsSync(profile.keyPath)) {
    console.log('');
    console.log(formatAuthorizedKeysGuidance(profile, readPublicKey(profile.keyPath)));
  } else {
    console.warn(`Warning: key file is missing at ${profile.keyPath}`);
  }
}

function handleSshRefreshKeys(args: string[]): void {
  let alias: string | undefined;
  let knownHostsFile: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--known-hosts-file') {
      const value = args[i + 1];
      if (!value) {
        throw new Error('--known-hosts-file requires a path.');
      }
      knownHostsFile = expandHomePath(value);
      i += 1;
    } else if (arg.startsWith('--known-hosts-file=')) {
      knownHostsFile = expandHomePath(arg.substring('--known-hosts-file='.length));
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option "${arg}" for "devcon ssh refresh-keys".`);
    } else if (!alias) {
      alias = validateSshProfileName(arg);
    } else {
      throw new Error(`Unexpected extra argument "${arg}" for "devcon ssh refresh-keys".`);
    }
  }
  if (!alias) {
    throw new Error('Usage: devcon ssh refresh-keys <alias> [--known-hosts-file PATH]');
  }

  const registry = loadSshRegistry();
  const profile = registry.profiles[alias];
  if (!profile) {
    throw new Error(`Unknown SSH profile "${alias}".`);
  }

  let knownHosts = lookupLocalKnownHosts(profile.hostName, profile.port, profile.name, knownHostsFile);
  if (knownHosts.length === 0 && !knownHostsFile) {
    knownHosts = scanRemoteKnownHosts(profile.hostName, profile.port, profile.proxyJump);
  }
  if (knownHosts.length === 0) {
    throw new Error(`Could not find or scan host keys for ${formatKnownHostsTarget(profile.hostName, profile.port)}.`);
  }

  profile.knownHosts = knownHosts;
  saveSshRegistry(registry);
  console.log(`Updated SSH profile "${alias}" with ${knownHosts.length} pinned host key(s).`);
}

function handleSshRemove(args: string[]): void {
  let alias: string | undefined;
  let revoke = false;
  for (const arg of args) {
    if (arg === '--revoke') {
      revoke = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option "${arg}" for "devcon ssh remove".`);
    } else if (!alias) {
      alias = validateSshProfileName(arg);
    } else {
      throw new Error(`Unexpected extra argument "${arg}" for "devcon ssh remove".`);
    }
  }
  if (!alias) {
    throw new Error('Usage: devcon ssh remove <alias> [--revoke]');
  }
  const registry = loadSshRegistry();
  const profile = registry.profiles[alias];
  if (!profile) {
    throw new Error(`Unknown SSH profile "${alias}".`);
  }

  if (revoke) {
    if (!existsSync(profile.keyPath)) {
      throw new Error(`Cannot --revoke "${alias}": local key file is missing at ${profile.keyPath}.`);
    }
    const publicKey = readPublicKey(profile.keyPath);
    runHostAdminSshScript(profile, buildRemoteRevokeScript(profile, publicKey), 'key/sandbox revoke');
  }

  delete registry.profiles[alias];
  saveSshRegistry(registry);

  let removedKey = false;
  if (isManagedKeyPath(profile.keyPath)) {
    rmSync(profile.keyPath, { force: true });
    rmSync(`${profile.keyPath}.pub`, { force: true });
    removedKey = true;
  }

  console.log(`Removed SSH profile "${alias}".`);
  if (removedKey) {
    console.log(`Deleted managed keypair ${profile.keyPath}(.pub).`);
  } else {
    console.log(`Kept external key file at ${profile.keyPath}.`);
  }
  if (!revoke) {
    console.log(`Remember to also remove its public key from ${profile.user}@${profile.hostName}:~/.ssh/authorized_keys (or pass --revoke next time).`);
  }
}

async function handleSshTest(args: string[]): Promise<void> {
  if (args.length !== 1) {
    throw new Error('Usage: devcon ssh test <alias>');
  }
  const [profile] = resolveSshProfiles([args[0]]);
  console.log(`Testing scoped SSH profile "${profile.name}" (${profile.user}@${profile.hostName}:${profile.port}${profile.proxyJump ? ` via host jump ${profile.proxyJump}` : ''})...`);

  const session = await prepareScopedSshSession([profile], {
    dryRun: false,
    webMode: false,
    containerMode: false,
  });

  try {
    const res = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(
        'ssh',
        ['-F', session.configPath, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '--', profile.name, 'echo devcon-ssh-ok'],
        {
          env: { ...process.env, ...session.env },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer | string) => { stdout += chunk.toString(); });
      child.stderr.on('data', (chunk: Buffer | string) => { stderr += chunk.toString(); });
      child.once('error', reject);
      child.once('close', (status) => resolve({ status, stdout, stderr }));
    });
    if (res.status !== 0) {
      throw new Error(`SSH test failed for "${profile.name}" (exit ${res.status ?? 'null'}): ${(res.stderr || res.stdout || '').trim()}`);
    }
    console.log(`OK: scoped SSH access to "${profile.name}" succeeded (${res.stdout.trim()}).`);
  } finally {
    session.cleanup();
  }
}

export async function handleSshCommand(args: string[]): Promise<void> {
  const [subcommand, ...rest] = args;
  if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    printSshHelp();
    return;
  }
  switch (subcommand) {
    case 'list':
    case 'ls':
      if (rest.length > 0) {
        throw new Error('Usage: devcon ssh list');
      }
      handleSshList();
      return;
    case 'add':
      await handleSshAdd(rest);
      return;
    case 'configure':
    case 'setup-sandbox':
      await handleSshSetupSandbox(rest);
      return;
    case 'reset':
    case 'reset-sandbox':
      handleSshResetSandbox(rest);
      return;
    case 'show':
    case 'inspect':
      handleSshShow(rest);
      return;
    case 'refresh-keys':
      handleSshRefreshKeys(rest);
      return;
    case 'test':
      await handleSshTest(rest);
      return;
    case 'remove':
    case 'rm':
    case 'delete':
      handleSshRemove(rest);
      return;
    default:
      throw new Error(`Unknown "devcon ssh" subcommand "${subcommand}". Run "devcon ssh help".`);
  }
}
