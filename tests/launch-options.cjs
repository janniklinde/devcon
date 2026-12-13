const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Resolve symlinks (macOS: /var -> /private/var) so paths match what devcon sees as its cwd.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'devcon-launch-options-test-')));
const home = path.join(root, 'home');
const workspace = path.join(home, 'work', 'project');
const shared = path.join(home, 'work', 'shared-data');
const fakeBin = path.join(root, 'bin');
const agentSocket = path.join(root, 'agent.sock');
const cliEntry = path.join(__dirname, '..', 'dist', 'index.js');

for (const dir of [workspace, shared, fakeBin]) {
  fs.mkdirSync(dir, { recursive: true });
}
fs.writeFileSync(agentSocket, '');
// Every docker call succeeds; --dry-run prints the final `docker run` command.
fs.writeFileSync(path.join(fakeBin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

function devcon(args, extraEnv = {}) {
  return spawnSync(process.execPath, [cliEntry, ...args], {
    cwd: workspace,
    env: {
      PATH: `${fakeBin}:${process.env.PATH}`,
      HOME: home,
      SSH_AUTH_SOCK: agentSocket,
      DEVCON_TEST_SECRET: 's3cret',
      ...extraEnv,
    },
    encoding: 'utf8',
  });
}

function dockerRunArgs(result) {
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const line = result.stdout.split('\n').find((candidate) => candidate.startsWith('docker run '));
  assert.ok(line, `no docker run line in:\n${result.stdout}`);
  return line.split(' ');
}

function flagValues(args, flag) {
  return args.flatMap((arg, index) => (arg === flag ? [args[index + 1]] : []));
}

try {
  // Resource flags map onto docker arguments.
  {
    const args = dockerRunArgs(devcon([
      '--dry-run', '--no-env',
      '--publish', '3000', '--publish=0.0.0.0:8080:80/udp',
      '--memory', '8G', '--cpus=2.5',
      '--pass-env', 'DEVCON_TEST_SECRET,DEVCON_TEST_UNSET',
      '--ssh-agent',
      '--mount', '../shared-data:data:ro',
      'run',
    ]));
    assert.deepEqual(flagValues(args, '-p'), ['127.0.0.1:3000:3000', '0.0.0.0:8080:80/udp']);
    assert.deepEqual(flagValues(args, '--memory'), ['8g']);
    assert.deepEqual(flagValues(args, '--memory-swap'), ['8g']);
    assert.deepEqual(flagValues(args, '--cpus'), ['2.5']);
    const env = flagValues(args, '-e');
    assert.ok(env.includes('DEVCON_TEST_SECRET'), 'passed by name so the value stays out of argv');
    assert.ok(!env.some((entry) => entry.includes('s3cret')));
    assert.ok(!env.includes('DEVCON_TEST_UNSET'));
    assert.ok(env.includes('SSH_AUTH_SOCK=/run/devcon/ssh-agent.sock'));
    const mounts = flagValues(args, '--mount');
    // On macOS the Docker backend forwards Docker Desktop's fixed agent socket instead.
    const expectedSocket = process.platform === 'darwin' ? '/run/host-services/ssh-auth.sock' : agentSocket;
    assert.ok(mounts.includes(`type=bind,source=${expectedSocket},target=/run/devcon/ssh-agent.sock`));
    assert.ok(mounts.includes(`type=bind,source=${shared},target=/workspace/data,readonly`));
  }

  // The persistent environment redirects common installers into itself, but
  // leaves the XDG data/config directories (agent logins) alone.
  {
    const args = dockerRunArgs(devcon(['--dry-run', 'run']));
    const env = flagValues(args, '-e');
    for (const expected of [
      'VIRTUAL_ENV=/opt/devcon/env/python',
      'UV_PYTHON_INSTALL_DIR=/opt/devcon/env/uv/python',
      'UV_TOOL_BIN_DIR=/opt/devcon/env/bin',
      'UV_UNMANAGED_INSTALL=/opt/devcon/env/bin',
      'INSTALLER_NO_MODIFY_PATH=1',
      'PIPX_HOME=/opt/devcon/env/pipx',
      'GOPATH=/opt/devcon/env/go',
      'GOBIN=/opt/devcon/env/bin',
      'BUN_INSTALL=/opt/devcon/env/bun',
      'NVM_DIR=/opt/devcon/env/nvm',
      'SDKMAN_DIR=/opt/devcon/env/sdkman',
      'CARGO_HOME=/opt/devcon/env/cargo',
      'NPM_CONFIG_PREFIX=/opt/devcon/env/npm',
    ]) {
      assert.ok(env.includes(expected), `missing ${expected}`);
    }
    assert.ok(!env.some((entry) => /^XDG_(DATA|CONFIG|STATE|CACHE)_HOME=/.test(entry)));
    const pathEntry = env.find((entry) => entry.startsWith('PATH='));
    assert.ok(pathEntry.includes('/opt/devcon/env/bun/bin') && pathEntry.includes('/opt/devcon/env/bin'));
  }

  // Invalid values fail before anything launches.
  for (const [args, message] of [
    [['--publish', 'abc', 'run'], /Invalid --publish/],
    [['--publish', '70000', 'run'], /between 1 and 65535/],
    [['--memory', 'lots', 'run'], /Invalid --memory/],
    [['--cpus', '0', 'run'], /Invalid --cpus/],
    [['--pass-env', 'BAD-NAME', 'run'], /Invalid --pass-env/],
    [['--env'], /--env requires a value/],
    [['--dry-run=yes', 'run'], /does not take a value/],
  ]) {
    const result = devcon(args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
  }

  // SSH agent forwarding needs an agent (Linux only: on macOS Docker Desktop provides it).
  if (process.platform !== 'darwin') {
    const result = devcon(['--dry-run', '--no-env', '--ssh-agent', 'run'], { SSH_AUTH_SOCK: '' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /SSH_AUTH_SOCK is not set/);
  }

  // Subcommands reject runtime flags they would ignore, but env-var defaults do not trip them.
  {
    const rejected = devcon(['--memory', '4g', '--gpu', 'sensitive', 'list']);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /--memory, --gpu cannot be used with "devcon sensitive"/);
    const allowed = devcon(['sensitive', 'list'], { DEVCON_CGROUP: '1' });
    assert.equal(allowed.status, 0, allowed.stderr);
  }

  // .devcon.json supplies defaults; CLI flags override them per group; lists accumulate.
  {
    fs.writeFileSync(path.join(workspace, '.devcon.json'), JSON.stringify({
      publish: ['5173'],
      memory: '4g',
      git: 'temp',
      env: false,
      mounts: ['../shared-data:data:ro'],
    }));
    const args = dockerRunArgs(devcon(['--dry-run', '--memory', '6g', '--with-git', '--publish', '9000', 'run']));
    assert.deepEqual(flagValues(args, '--memory'), ['6g']);
    assert.deepEqual(flagValues(args, '-p'), ['127.0.0.1:5173:5173', '127.0.0.1:9000:9000']);
    const env = flagValues(args, '-e');
    assert.ok(!env.some((entry) => entry.startsWith('GIT_DIR=')), 'CLI --with-git replaces config git=temp');
    assert.ok(flagValues(args, '--mount').includes(`type=bind,source=${shared},target=/workspace/data,readonly`));

    const ignored = dockerRunArgs(devcon(['--dry-run', '--no-env', '--no-project-config', 'run']));
    assert.deepEqual(flagValues(ignored, '-p'), []);

    // A real (non-dry-run) launch without a TTY refuses an untrusted config.
    const untrusted = devcon(['--no-env', 'run']);
    assert.notEqual(untrusted.status, 0);
    assert.match(untrusted.stderr, /must be approved interactively/);

    // Once trusted, the same content is applied without asking; editing it revokes trust.
    const configPath = path.join(workspace, '.devcon.json');
    const hash = require('node:crypto').createHash('sha256').update(fs.readFileSync(configPath)).digest('hex');
    fs.mkdirSync(path.join(home, '.config', 'devcon'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'devcon', 'trusted-project-configs.json'), JSON.stringify({ [configPath]: hash }));
    const trusted = devcon(['--dry-run', 'run']);
    assert.match(trusted.stdout, /^Project config .*\.devcon\.json: /m);
    fs.appendFileSync(configPath, '\n');
    assert.match(devcon(['--dry-run', 'run']).stdout, /not yet trusted/);

    fs.writeFileSync(configPath, JSON.stringify({ bogus: 1 }));
    const bad = devcon(['--dry-run', 'run']);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /unknown key "bogus"/);
    fs.rmSync(configPath);
  }

  // --version and doctor work against the fake docker.
  {
    const version = devcon(['--version']);
    assert.equal(version.stdout.trim(), require('../package.json').version);
    const doctor = devcon(['doctor']);
    assert.equal(doctor.status, 0, doctor.stderr + doctor.stdout);
    assert.match(doctor.stdout, /^ok +docker:/m);
    assert.match(doctor.stdout, /^ok +project config: none$/m);
    assert.notEqual(devcon(['--memory', '1g', 'doctor']).status, 0);
  }

  console.log('launch option tests passed');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
