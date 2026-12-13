// macOS (Seatbelt) backend. sandbox-exec exists only on macOS, so these tests
// cover profile generation and launch planning through --dry-run, which works
// on any host, plus the profile builder directly.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { buildSeatbeltProfile, canonicalPath, sbplString } = require('../dist/seatbelt.js');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'devcon-seatbelt-test-')));
const home = path.join(root, 'home');
const workspace = path.join(home, 'work', 'project');
const shared = path.join(home, 'work', 'shared-data');
const fakeBin = path.join(root, 'bin');
const cliEntry = path.join(__dirname, '..', 'dist', 'index.js');

for (const dir of [path.join(workspace, '.git', 'hooks'), shared, fakeBin]) {
  fs.mkdirSync(dir, { recursive: true });
}
fs.writeFileSync(path.join(workspace, '.git', 'HEAD'), 'ref: refs/heads/main\n');
fs.writeFileSync(path.join(workspace, '.git', 'config'), '[core]\n');
fs.writeFileSync(path.join(workspace, '.env'), 'SECRET=1\n');
// A docker that fails proves the macOS backend never calls it.
fs.writeFileSync(path.join(fakeBin, 'docker'), '#!/bin/sh\necho "docker must not be called" >&2\nexit 99\n', { mode: 0o755 });
fs.writeFileSync(path.join(fakeBin, 'tmux'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

function devcon(args, extraEnv = {}) {
  return spawnSync(process.execPath, [cliEntry, ...args], {
    cwd: workspace,
    env: {
      PATH: `${fakeBin}:${process.env.PATH}`,
      HOME: home,
      DEVCON_COORD_ROOT: path.join(root, 'coord'),
      DEVCON_TEST_SECRET: 's3cret',
      ...extraEnv,
    },
    encoding: 'utf8',
  });
}

function dryRun(args, extraEnv) {
  const result = devcon(['--backend', 'macos', '--dry-run', ...args], extraEnv);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const profile = result.stdout.split('Seatbelt profile:\n')[1]?.split('\n/usr/bin/env -i ')[0];
  const command = result.stdout.split('\n').find((line) => line.startsWith('/usr/bin/env -i '));
  assert.ok(profile && command, `no profile/command in:\n${result.stdout}`);
  return { profile, command, stdout: result.stdout, stderr: result.stderr };
}

// The lines of the block that starts with `header`, e.g. "(deny file-write*".
function block(profile, header) {
  const blocks = [];
  const lines = profile.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i] !== header) continue;
    const entries = [];
    for (i += 1; i < lines.length && lines[i] !== ')'; i += 1) entries.push(lines[i].trim());
    blocks.push(entries);
  }
  return blocks.flat();
}

const sub = (p) => `(subpath ${JSON.stringify(p)})`;
const lit = (p) => `(literal ${JSON.stringify(p)})`;
const SENSITIVE = '(deny file-read-data file-read-xattr file-write*';
const HIDDEN = '(deny file-read-data file-read-xattr';
const READABLE = '(allow file-read-data file-read-metadata file-read-xattr';
const WRITABLE = `${READABLE} file-write*`;
const PROTECTED = '(deny file-write*';

try {
  // Default launch: workspace writable, home hidden, sensitive files denied,
  // .git read-only with a readable (not writable) config, agents in macOS storage.
  {
    const { profile, command, stdout, stderr } = dryRun(['--pass-env', 'DEVCON_TEST_SECRET', 'claude']);
    if (process.platform !== 'darwin') {
      assert.match(stderr, /runs only on macOS/);
    }
    assert.ok(block(profile, HIDDEN).includes(sub(home)));
    assert.ok(block(profile, WRITABLE).includes(sub(workspace)));
    assert.ok(block(profile, WRITABLE).includes(sub(path.join(home, '.claude'))));
    assert.ok(block(profile, WRITABLE).includes(lit(path.join(home, '.claude.json'))));
    assert.ok(block(profile, WRITABLE).some((entry) => entry.includes('/.local/share/devcon/agents-macos')));
    assert.ok(block(profile, WRITABLE).some((entry) => entry.includes('/.local/share/devcon/environments-macos/')));
    assert.ok(block(profile, PROTECTED).includes(sub(path.join(workspace, '.git'))));
    assert.ok(block(profile, PROTECTED).includes(lit(path.join(workspace, '.git', 'config'))));
    assert.ok(block(profile, SENSITIVE).includes(lit(path.join(workspace, '.env'))));
    assert.ok(block(profile, SENSITIVE).includes(sub(path.join(workspace, '.git', 'hooks'))));
    assert.ok(!block(profile, SENSITIVE).includes(lit(path.join(workspace, '.git', 'config'))), 'git cannot run without its config');
    // Sensitive denies come last so they win over the writable workspace.
    assert.ok(profile.lastIndexOf(SENSITIVE) > profile.lastIndexOf(WRITABLE));
    // claude has no ~/.agents/skills support and Seatbelt cannot overlay it.
    assert.ok(!block(profile, WRITABLE).includes(sub(path.join(home, '.agents', 'skills'))));

    assert.ok(command.includes(' /usr/bin/sandbox-exec -f '), command);
    assert.ok(command.includes("'DEVCON_TTY=/dev/null'"));
    assert.ok(command.includes(`'DEVCON_WORKSPACE=${workspace}'`));
    assert.ok(command.includes("'DEVCON_BACKEND=macos'"));
    assert.ok(command.includes("'xcrun_nocache=1'"), 'xcrun shims must not write their shared cache');
    assert.ok(command.includes("'BASH_SILENCE_DEPRECATION_WARNING=1'"));
    assert.match(command, /'PATH=[^']*devcon-sandbox-[^/:']+\/bin:/, 'session bin with the mktemp wrapper is on PATH');
    assert.ok(profile.includes('(global-name "com.apple.TrustEvaluationAgent")'), 'TLS falls back to the trust store');
    assert.ok(block(profile, READABLE).includes(lit(path.join(home, '.CFUserTextEncoding'))));
    assert.ok(command.includes(' claude --append-system-prompt '));
    assert.ok(command.includes('${DEVCON_TEST_SECRET+"DEVCON_TEST_SECRET=$DEVCON_TEST_SECRET"}'));
    assert.ok(!stdout.includes('s3cret'), 'pass-env values never appear in the command');
    assert.doesNotMatch(command, /'(DEVCON_ENV|VIRTUAL_ENV|JAVA_HOME|NPM_CONFIG_PREFIX)=\/opt\/devcon/, 'no container paths in the environment');
    const envRoot = /'DEVCON_ENV=([^']+)'/.exec(command)[1];
    assert.match(envRoot, /\/environments-macos\//);
    for (const expected of [`UV_PYTHON_INSTALL_DIR=${envRoot}/uv/python`, `GOBIN=${envRoot}/bin`, `NVM_DIR=${envRoot}/nvm`, `PIPX_HOME=${envRoot}/pipx`]) {
      assert.ok(command.includes(`'${expected}'`), `missing ${expected}`);
    }
    assert.ok(block(profile, WRITABLE).includes(sub(envRoot)), 'installs into the environment are writable');
    // The instructions span several lines of the printed command.
    assert.match(stdout, /Install the runtimes, packages, and tools you need yourself/);
    assert.doesNotMatch(stdout, /devcon-env (python|java) ensure/);
    assert.match(stdout, /Would install the macOS build of @anthropic-ai\/claude-code@latest/);
  }

  // Harnesses that discover ~/.agents/skills natively share it.
  {
    const { profile, command } = dryRun(['--no-env', 'codex']);
    assert.ok(block(profile, WRITABLE).includes(sub(path.join(home, '.agents', 'skills'))));
    assert.ok(command.includes(`'DEVCON_SKILLS_DIR=${path.join(home, '.agents', 'skills')}'`));
    assert.ok(!command.includes('DEVCON_ENV='), '--no-env drops the persistent environment');
  }

  // Git modes.
  {
    const none = dryRun(['--no-env', '--no-git', 'run']).profile;
    assert.ok(block(none, SENSITIVE).includes(sub(path.join(workspace, '.git'))));

    const writable = dryRun(['--no-env', '--with-git', 'run']).profile;
    assert.ok(!writable.includes(path.join(workspace, '.git')));

    const local = dryRun(['--no-env', '--local-git', 'run']).profile;
    assert.ok(!block(local, PROTECTED).includes(sub(path.join(workspace, '.git'))));
    assert.ok(block(local, PROTECTED).includes(lit(path.join(workspace, '.git', 'config'))));
    assert.ok(block(local, SENSITIVE).includes(sub(path.join(workspace, '.git', 'hooks'))));

    const temp = dryRun(['--no-env', '--temp-git', 'run']);
    assert.ok(block(temp.profile, SENSITIVE).includes(sub(path.join(workspace, '.git'))));
    assert.match(temp.command, /'GIT_DIR=[^']*devcon-temp-git-[^']*'/);
    assert.match(temp.command, /source [^ ]*init\.sh/);
  }

  // Extra paths, home sharing, SSH agent, keychain and coordination.
  {
    const socket = path.join(root, 'agent.sock');
    fs.writeFileSync(socket, '');
    const { profile, command, stdout } = dryRun(
      ['--no-env', '--mount', '../shared-data:data:ro', '--ssh-agent', '--keychain', '--coord=bench', 'run'],
      { SSH_AUTH_SOCK: socket },
    );
    assert.ok(block(profile, READABLE).includes(sub(shared)));
    assert.ok(block(profile, PROTECTED).includes(sub(shared)));
    assert.match(stdout, /name "data" does not apply/);
    assert.ok(profile.includes(`(remote unix-socket (path-literal ${JSON.stringify(socket)}))`));
    assert.ok(command.includes(`'SSH_AUTH_SOCK=${socket}'`));
    assert.ok(block(profile, WRITABLE).includes(sub(path.join(home, 'Library', 'Keychains'))));
    assert.ok(profile.includes('(global-name "com.apple.securityd.xpc")'));
    const groupDir = path.join(root, 'coord', 'bench');
    const coordRoot = profile.indexOf(sub(path.join(root, 'coord')));
    assert.ok(block(profile, SENSITIVE).includes(sub(path.join(root, 'coord'))), 'other groups stay private');
    assert.ok(block(profile, READABLE).includes(sub(path.join(groupDir, 'sessions'))));
    assert.ok(!block(profile, WRITABLE).includes(sub(path.join(groupDir, 'sessions'))), 'session records stay read-only');
    assert.ok(block(profile, WRITABLE).includes(sub(path.join(groupDir, 'locks'))));
    assert.ok(profile.indexOf(sub(path.join(groupDir, 'sessions'))) > coordRoot, 'own group re-allowed after the private root');
    assert.ok(profile.indexOf(sub(path.join(groupDir, 'locks'))) > coordRoot);
    assert.ok(command.includes(`'DEVCON_COORD_DIR=${groupDir}'`));

    const homeShared = dryRun(['--no-env', '--home', 'run']).profile;
    assert.ok(block(homeShared, WRITABLE).includes(sub(home)));
    const keychainOff = dryRun(['--no-env', 'run']).profile;
    assert.ok(!keychainOff.includes('Keychains'));
    assert.ok(!keychainOff.includes('com.apple.securityd.xpc'));
  }

  // Container-only flags are rejected or ignored with a note.
  for (const flags of [['--gpu'], ['--cgroup'], ['--memory', '4g'], ['--cpus', '2'], ['--image', 'x'], ['--strict']]) {
    const result = devcon(['--backend', 'macos', '--dry-run', '--no-env', ...flags, 'run']);
    assert.notEqual(result.status, 0, flags.join(' '));
    assert.match(result.stderr, /Not supported with the macOS backend/);
  }
  {
    const result = devcon(['--backend', 'macos', '--dry-run', '--no-env', '--publish', '3000', 'run']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /Ignoring --publish/);
    const keychain = devcon(['--dry-run', '--no-env', '--keychain', 'run']);
    assert.notEqual(keychain.status, 0);
    assert.match(keychain.stderr, /--keychain applies only to the macOS backend/);
  }

  // On macOS, launch for real: re-allowed paths inside a hidden directory must be
  // readable (an exact-operation deny beats a later wildcard allow, so the
  // profile must name exact operations), and the denies must still hold.
  if (process.platform === 'darwin') {
    fs.writeFileSync(path.join(workspace, 'probe.txt'), 'probe\n');
    const sandboxed = (...command) => devcon(['--backend', 'macos', '--no-env', 'run', '--', ...command]);
    const read = sandboxed('/bin/cat', 'probe.txt');
    assert.equal(read.status, 0, read.stderr);
    assert.match(read.stdout, /^probe$/m);
    const absolute = sandboxed('/bin/cat', path.join(workspace, 'probe.txt'));
    assert.equal(absolute.status, 0, absolute.stderr);
    const pwd = sandboxed('/bin/pwd');
    assert.equal(pwd.status, 0, pwd.stderr);
    assert.match(pwd.stdout, new RegExp(`^${workspace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    const shell = sandboxed('/bin/bash', '-c', 'echo ok > written.txt && cat written.txt');
    assert.equal(shell.status, 0, shell.stderr);
    assert.doesNotMatch(shell.stderr, /getcwd/);
    assert.notEqual(sandboxed('/bin/cat', '.env').status, 0, '.env must stay denied');
    assert.notEqual(sandboxed('/bin/ls', home).status, 0, 'home must stay hidden');
    assert.notEqual(sandboxed('/usr/bin/touch', path.join(home, 'nope')).status, 0, 'home must not be writable');
    assert.notEqual(sandboxed('/usr/bin/touch', path.join(workspace, '.git', 'nope')).status, 0, '.git must stay read-only');
    assert.equal(sandboxed('/bin/cat', '.git/config').status, 0, 'git needs its config');
    // HTTPS with the system curl, which may need the macOS trust store. Only
    // checked when the same request works outside the sandbox (i.e. online).
    const url = 'https://example.com';
    const outside = spawnSync('/usr/bin/curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', url], {
      env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8',
    });
    if (outside.stdout === '200') {
      const inside = sandboxed('/usr/bin/curl', '-s', '-o', '/dev/null', '-w', '%{http_code}', url);
      // devcon prints its own launch messages first; curl's status code is the last line.
      assert.equal(inside.stdout.trim().split('\n').pop(), '200', `HTTPS fails in the sandbox: status ${inside.status}, stdout ${JSON.stringify(inside.stdout)}, stderr ${JSON.stringify(inside.stderr)}`);
    }
    // Apple's mktemp ignores $TMPDIR; the wrapper must keep it inside the sandbox's temp.
    const tmpDirResult = sandboxed('/bin/sh', '-c', 'd=$(mktemp -d) && case "$d" in "$TMPDIR"/*) echo inside ;; *) echo "outside $d" ;; esac');
    assert.equal(tmpDirResult.stdout.trim().split('\n').pop(), 'inside', tmpDirResult.stderr);
        // /usr/bin/git is an xcrun shim (when the command-line tools are installed).
    const git = sandboxed('/usr/bin/git', 'status', '--short');
    if (git.status === 0) {
      assert.doesNotMatch(git.stderr, /couldn't create cache file/);
    }
  }

  // A real launch on a non-macOS host fails clearly instead of calling docker.
  if (process.platform !== 'darwin') {
    const result = devcon(['--backend', 'macos', '--no-env', 'run']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /runs only on macOS/);
  }

  // Backend selection through DEVCON_BACKEND and .devcon.json.
  {
    assert.ok(devcon(['--dry-run', '--no-env', 'run'], { DEVCON_BACKEND: 'macos' }).stdout.includes('Seatbelt profile:'));
    const bad = devcon(['--dry-run', 'run'], { DEVCON_BACKEND: 'vm' });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /Unsupported DEVCON_BACKEND value "vm"/);
    fs.writeFileSync(path.join(workspace, '.devcon.json'), JSON.stringify({ backend: 'macos', env: false }));
    assert.ok(devcon(['--dry-run', 'run']).stdout.includes('Seatbelt profile:'));
    fs.rmSync(path.join(workspace, '.devcon.json'));
  }

  // Web mode runs the same sandbox command, reading the tmux pane's tty at run time.
  {
    const result = devcon(['--backend', 'macos', '--dry-run', '--no-env', '--web', 'run']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\[dry-run\] Sandbox command: \/usr\/bin\/env -i .* \/usr\/bin\/sandbox-exec -f \S+ -D "DEVCON_TTY=\$\(tty /);
  }

  // `devcon update` installs macOS builds; Docker images are left alone.
  {
    const result = devcon(['update', '--backend', 'macos', '--dry-run', 'codex']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Would install the macOS build of @openai\/codex@latest into .*agents-macos/);
    const bare = devcon(['update', '--backend', 'macos', '--dry-run']);
    assert.equal(bare.status, 0, bare.stderr);
    assert.match(bare.stdout, /Skipping codex: not installed/);
  }

  // Environments keep per-backend storage; delete removes both.
  {
    assert.equal(devcon(['env', 'create', 'both']).status, 0);
    const registry = JSON.parse(fs.readFileSync(path.join(home, '.config', 'devcon', 'environments.json'), 'utf8'));
    const { id } = registry.environments.find((entry) => entry.name === 'both');
    const dockerPath = path.join(home, '.local', 'share', 'devcon', 'environments', id);
    assert.ok(fs.existsSync(path.join(dockerPath, 'nvm')), "nvm's installer needs NVM_DIR to exist");
    assert.ok(!fs.existsSync(path.join(dockerPath, 'sdkman')), "SDKMAN's installer refuses an existing SDKMAN_DIR");
    const macosPath = path.join(home, '.local', 'share', 'devcon', 'environments-macos', id);
    fs.mkdirSync(macosPath, { recursive: true });
    assert.match(devcon(['env', 'inspect', 'both']).stdout, /macOS path: /);
    assert.equal(devcon(['env', 'delete', 'both']).status, 0);
    assert.ok(!fs.existsSync(macosPath));
  }

  // Doctor checks sandbox-exec instead of docker.
  if (process.platform !== 'darwin') {
    const doctor = devcon(['doctor', '--backend', 'macos']);
    assert.equal(doctor.status, 1);
    assert.match(doctor.stdout, /^FAIL +sandbox-exec: /m);
    assert.doesNotMatch(doctor.stdout, /docker:/);
  }

  // devcon-env: the removed ensure commands explain the replacement.
  {
    const helper = path.join(__dirname, '..', 'docker', 'devcon', 'devcon-env');
    const removed = spawnSync('/bin/sh', [helper, 'python', 'ensure'], { encoding: 'utf8' });
    assert.equal(removed.status, 2);
    assert.match(removed.stderr, /python3 -m venv "\$VIRTUAL_ENV"/);
    const info = spawnSync('/bin/sh', [helper, 'info', '--json'], { encoding: 'utf8', env: { ...process.env, DEVCON_ENV: root } });
    assert.equal(info.status, 0, info.stderr);
    assert.equal(JSON.parse(info.stdout).root, root);
  }

  // Host PATH entries the sandbox hides are dropped; visible and granted ones stay.
  {
    // /Volumes is always hidden; the test home may sit under a granted /tmp.
    const hidden = '/Volumes/devcon-test-disk/miniconda3/bin';
    const granted = path.join(workspace, 'tools', 'bin');
    const { command } = dryRun(['run'], { PATH: [hidden, granted, '/opt/homebrew/bin', fakeBin, process.env.PATH].join(':') });
    const pathValue = /'PATH=([^']*)'/.exec(command)[1].split(':');
    assert.ok(!pathValue.includes(hidden), 'hidden home entry dropped');
    assert.ok(pathValue.includes(granted) && pathValue.includes('/opt/homebrew/bin'));
  }

  // mktemp wrapper: default and -t templates go under $TMPDIR; explicit
  // templates pass through unchanged.
  {
    const helper = path.join(__dirname, '..', 'docker', 'devcon', 'devcon-mktemp');
    const tmp = fs.mkdtempSync(path.join(root, 'mktemp-'));
    const run = (...args) => {
      const result = spawnSync('/bin/sh', [helper, ...args], { encoding: 'utf8', env: { ...process.env, TMPDIR: tmp } });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const made = run('-d');
    assert.ok(made.startsWith(`${tmp}/tmp.`) && fs.statSync(made).isDirectory(), made);
    assert.ok(run('-t', 'foo').startsWith(`${tmp}/foo.`));
    const explicit = path.join(root, 'explicit.XXXXXX');
    assert.ok(run(explicit).startsWith(path.join(root, 'explicit.')));
  }

  // Profile builder.
  {
    assert.equal(sbplString('/a "b"\\c'), '"/a \\"b\\"\\\\c"');
    assert.throws(() => sbplString('/a\nb'), /control characters/);
    const profile = buildSeatbeltProfile({
      hiddenRoots: ['/Users/me'],
      readable: [{ path: '/Users/me/ro', type: 'dir' }],
      writable: [{ path: '/Users/me/ws', type: 'dir' }, { path: '/Users/me/ws', type: 'dir' }],
      writeProtected: [{ path: '/Users/me/ws/.git', type: 'dir' }],
      privateRoots: [],
      readableOverrides: [],
      writableOverrides: [],
      denied: [{ path: '/Users/me/ws/.env', type: 'file' }],
      unixSockets: [],
      unixSocketDirs: ['/private/tmp/x.y'],
      keychain: false,
    });
    assert.ok(profile.startsWith('(version 1)\n'));
    assert.equal(profile.split('(subpath "/Users/me/ws")').length, 2, 'duplicates are dropped');
    assert.ok(profile.includes('(path-regex #"^/private/tmp/x\\.y/")'));
    const order = ['(allow file-read*)', HIDDEN, READABLE, WRITABLE, PROTECTED, SENSITIVE]
      .map((header) => profile.lastIndexOf(`\n${header}\n`));
    assert.ok(order.every((index) => index > 0));
    assert.deepEqual([...order].sort((a, b) => a - b), order, 'later rules take precedence, so denies come last');
    assert.equal(canonicalPath(path.join(root, 'missing', 'child')), path.join(root, 'missing', 'child'));
  }

  console.log('macOS backend: profile generation, git modes, rejected flags, backend selection, web mode, update, and environments passed');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
