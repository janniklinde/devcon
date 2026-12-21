const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devcon-launch-options-test-'));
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
    assert.ok(env.includes('DEVCON_DOCS=/run/devcon/README.md'));
    assert.ok(env.includes('DEVCON_SESSION_INFO=/run/devcon/session.json'));
    const mounts = flagValues(args, '--mount');
    assert.ok(mounts.includes(`type=bind,source=${agentSocket},target=/run/devcon/ssh-agent.sock`));
    assert.ok(mounts.includes(`type=bind,source=${shared},target=/workspace/data,readonly`));
    assert.ok(mounts.includes(`type=bind,source=${path.join(__dirname, '..', 'README.md')},target=/run/devcon/README.md,readonly`));
    assert.ok(mounts.some((m) => m.endsWith(',target=/run/devcon/session.json,readonly')));
  }

  // Sanitized session.json exposes active flags without leaking secrets or host paths.
  {
    const captureBin = path.join(root, 'capture-bin');
    const capturedSession = path.join(root, 'captured-session.json');
    fs.mkdirSync(captureBin, { recursive: true });
    fs.writeFileSync(path.join(captureBin, 'docker'), `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
for (const arg of args) {
  if (arg.endsWith(',target=/run/devcon/session.json,readonly')) {
    const src = arg.slice('type=bind,source='.length, -',target=/run/devcon/session.json,readonly'.length);
    fs.copyFileSync(src, ${JSON.stringify(capturedSession)});
  }
}
`, { mode: 0o755 });
    const run = devcon([
      '--no-env',
      '--memory', '8G', '--cpus', '2',
      '--pass-env', 'DEVCON_TEST_SECRET',
      '--mount', '../shared-data:data:ro',
      '--local-git',
      '--network-host',
      'run', '--', 'echo', 'secret-tool-arg',
    ], { PATH: `${captureBin}:${process.env.PATH}` });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    const rawJson = fs.readFileSync(capturedSession, 'utf8');
    const info = JSON.parse(rawJson);
    assert.equal(info.tool, 'run');
    assert.equal(info.git, 'local');
    assert.equal(info.networkHost, true);
    assert.equal(info.memory, '8g');
    assert.equal(info.cpus, '2');
    assert.deepEqual(info.passEnvNames, ['DEVCON_TEST_SECRET']);
    assert.deepEqual(info.mounts, [{ target: '/workspace/data', readOnly: true }]);
    assert.equal(info.docsPath, '/run/devcon/README.md');
    // Must never leak env values, host paths, or raw tool args.
    assert.ok(!rawJson.includes('s3cret'), 'session.json must not contain env var values');
    assert.ok(!rawJson.includes(shared), 'session.json must not contain host mount source paths');
    assert.ok(!rawJson.includes(workspace), 'session.json must not contain host cwd path');
    assert.ok(!rawJson.includes('secret-tool-arg'), 'session.json must not contain raw tool args');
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

  // SSH agent forwarding needs an agent.
  {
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
