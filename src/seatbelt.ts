// macOS Seatbelt (sandbox-exec) profile generation for devcon's native macOS backend.
//
// Docker isolates by giving the agent a different filesystem. Seatbelt cannot
// remap paths: the agent sees the real host filesystem, and the profile decides
// which of those paths it may read or write. Devcon's profile therefore:
//
//   - denies everything by default and allows only what CLI tools need
//     (process execution, sysctl reads, a short list of system services, ptys);
//   - allows reading the system, but hides the contents of the home directory,
//     /Users, /Volumes and the per-user temp area, then re-allows the specific
//     paths a session needs (workspace, persistent environment, agent install,
//     writable agent config paths, ...);
//   - allows writes only to an explicit list of paths;
//   - denies writes to protected paths inside those (e.g. a read-only .git),
//     and denies reads and writes of sensitive paths (e.g. .env files).
//
// Precedence (verified on macOS): a rule naming an exact operation such as
// file-read-data beats a wildcard such as file-read*, whatever their order;
// between rules of equal specificity the later one wins. Every rule that must
// override another therefore names the exact read operations (READ_OPS,
// HIDE_OPS), and the profile is emitted broad allows first, narrower denies
// last. Writes use file-write* throughout, so order alone decides them.

import { existsSync, realpathSync } from 'fs';
import * as path from 'path';

export interface SeatbeltPath {
  path: string;
  type: 'file' | 'dir';
}

export interface SeatbeltProfileSpec {
  // Directories whose file contents are unreadable unless re-allowed below.
  // Metadata (stat, path traversal) stays readable so realpath() keeps working.
  hiddenRoots: string[];
  // Paths re-allowed for reading.
  readable: SeatbeltPath[];
  // Paths allowed for reading and writing.
  writable: SeatbeltPath[];
  // Paths that may not be written even when inside a writable path.
  writeProtected: SeatbeltPath[];
  // Directories neither readable nor writable even inside a readable or
  // writable path (e.g. other sessions' state under a writable /tmp).
  privateRoots: string[];
  // Paths readable, or readable and writable, even inside the protected and
  // private paths above.
  readableOverrides: SeatbeltPath[];
  writableOverrides: SeatbeltPath[];
  // Paths whose contents can be neither read nor written. Applied last.
  denied: SeatbeltPath[];
  // Unix-domain sockets the sandbox may connect to (e.g. an SSH agent).
  unixSockets: string[];
  // Directories in which the sandbox may create and connect to its own unix sockets.
  unixSocketDirs: string[];
  // Allow access to the user's login keychain.
  keychain: boolean;
}

// Global names of system services the sandbox may look up. Everything else
// (LaunchServices, Apple Events, the window server, ...) stays blocked: those
// would let sandboxed code start unsandboxed processes such as Terminal.
const MACH_SERVICES = [
  'com.apple.bsd.dirhelper',
  'com.apple.cfprefsd.agent',
  'com.apple.cfprefsd.daemon',
  'com.apple.diagnosticd',
  'com.apple.FSEvents',
  'com.apple.logd',
  'com.apple.networkd',
  'com.apple.ocspd',
  'com.apple.PowerManagement.control',
  'com.apple.SecurityServer',
  'com.apple.system.logger',
  'com.apple.system.notification_center',
  'com.apple.system.opendirectoryd.libinfo',
  'com.apple.system.opendirectoryd.membership',
  // Certificate checks against the macOS trust store (e.g. Apple's curl when
  // /etc/ssl/cert.pem lacks the issuer).
  'com.apple.TrustEvaluationAgent',
  'com.apple.SystemConfiguration.configd',
  'com.apple.SystemConfiguration.DNSConfiguration',
  'com.apple.trustd',
  'com.apple.trustd.agent',
];

const KEYCHAIN_MACH_SERVICES = [
  'com.apple.security.agent',
  'com.apple.securityd.xpc',
  'com.apple.secd',
];

const DNS_SOCKETS = ['/private/var/run/mDNSResponder', '/var/run/mDNSResponder'];

// The TTY parameter names the terminal the sandboxed process was started on.
// Granting only that one (plus ptys the sandbox opens itself) keeps sandboxed
// code from reading keystrokes typed into other terminal windows.
export const SEATBELT_TTY_PARAM = 'DEVCON_TTY';

const HIDE_OPS = 'file-read-data file-read-xattr';
const READ_OPS = 'file-read-data file-read-metadata file-read-xattr';

export function sbplString(value: string): string {
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`Path ${JSON.stringify(value)} contains control characters and cannot be used in a sandbox profile.`);
  }
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function regexEscape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\"]/g, '\\$&');
}

function pathFilter(entry: SeatbeltPath): string {
  return entry.type === 'dir' ? `(subpath ${sbplString(entry.path)})` : `(literal ${sbplString(entry.path)})`;
}

function rule(action: 'allow' | 'deny', operations: string, entries: SeatbeltPath[]): string[] {
  if (entries.length === 0) {
    return [];
  }
  return [`(${action} ${operations}`, ...entries.map((entry) => `  ${pathFilter(entry)}`), ')'];
}

// Resolves symlinks (e.g. /tmp -> /private/tmp) because Seatbelt matches the
// real path. Paths that do not exist yet are resolved through their nearest
// existing ancestor.
export function canonicalPath(input: string): string {
  const resolved = path.resolve(input);
  const missing: string[] = [];
  let current = resolved;
  for (;;) {
    if (existsSync(current)) {
      try {
        return path.join(realpathSync.native(current), ...missing.reverse());
      } catch {
        return resolved;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return resolved;
    }
    missing.push(path.basename(current));
    current = parent;
  }
}

function dedupe(entries: SeatbeltPath[]): SeatbeltPath[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const key = `${entry.type}\0${entry.path}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

export function buildSeatbeltProfile(spec: SeatbeltProfileSpec): string {
  const dirs = (paths: string[]): SeatbeltPath[] => dedupe(paths.map((entry) => ({ path: entry, type: 'dir' })));
  const lines: string[] = [
    '(version 1)',
    ';; Generated by devcon for one session. Exact operations beat wildcards;',
    ';; among equally specific rules the later one wins.',
    '(deny default)',
    '',
    ';; Processes. Children inherit this sandbox.',
    '(allow process-exec process-fork)',
    '(allow file-map-executable)',
    '(allow signal (target same-sandbox))',
    '(allow process-info* (target same-sandbox))',
    '(allow sysctl-read)',
    // Free disk space queries (statfs-style), which many tools make.
    '(allow system-info)',
    '(allow sysctl-write (sysctl-name "kern.grade_cputype"))',
    '(allow user-preference-read)',
    '(allow iokit-open (iokit-registry-entry-class "RootDomainUserClient"))',
    '(allow ipc-posix-sem)',
    '(allow ipc-posix-shm)',
    '(allow mach-lookup',
    ...[...MACH_SERVICES, ...(spec.keychain ? KEYCHAIN_MACH_SERVICES : [])].map((name) => `  (global-name ${sbplString(name)})`),
    ')',
    '',
    ';; Terminal: the launching tty and ptys opened inside the sandbox.',
    '(allow pseudo-tty)',
    '(allow file-read* file-write* file-ioctl',
    '  (literal "/dev/ptmx")',
    '  (literal "/dev/tty")',
    `  (literal (param ${sbplString(SEATBELT_TTY_PARAM)}))`,
    ')',
    '(allow file-read* file-write*',
    '  (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))',
    '(allow file-ioctl (regex #"^/dev/ttys[0-9]+$"))',
    '(allow file-ioctl (literal "/dev/dtracehelper"))',
    '(allow file-write-data',
    '  (literal "/dev/null")',
    '  (literal "/dev/zero")',
    '  (literal "/dev/dtracehelper")',
    '  (subpath "/dev/fd")',
    ')',
    '',
    ';; Network. Unix sockets are limited to DNS and the paths listed here, so the',
    ';; sandbox cannot reach host daemons such as Docker or a tmux server.',
    '(allow system-socket)',
    '(allow network-outbound)',
    '(allow network-inbound)',
    '(allow network-bind)',
    '(deny network-outbound (remote unix-socket (path-regex #"^/")))',
    '(allow network-outbound',
    ...[...DNS_SOCKETS, ...spec.unixSockets].map((socket) => `  (remote unix-socket (path-literal ${sbplString(socket)}))`),
    ...spec.unixSocketDirs.map((dir) => `  (remote unix-socket (path-regex #"^${regexEscape(dir)}/"))`),
    ')',
    '',
    ';; Files: read the system, but not the contents of private areas.',
    '(allow file-read*)',
    ...rule('deny', HIDE_OPS, dirs(spec.hiddenRoots)),
    '',
    ';; Re-allowed for reading.',
    ...rule('allow', READ_OPS, dedupe(spec.readable)),
    '',
    ';; Readable and writable.',
    ...rule('allow', `${READ_OPS} file-write*`, dedupe(spec.writable)),
    '',
    ';; Write-protected.',
    ...rule('deny', 'file-write*', dedupe(spec.writeProtected)),
    ...rule('deny', `${HIDE_OPS} file-write*`, dirs(spec.privateRoots)),
    ...rule('allow', READ_OPS, dedupe(spec.readableOverrides)),
    ...rule('allow', `${READ_OPS} file-write*`, dedupe(spec.writableOverrides)),
    '',
    ';; Sensitive paths: neither readable nor writable.',
    ...rule('deny', `${HIDE_OPS} file-write*`, dedupe(spec.denied)),
    '',
  ];
  return lines.join('\n');
}
