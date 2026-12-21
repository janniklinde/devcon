const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devcon-ssh-test-'));
const home = path.join(root, 'home');
const workspace = path.join(home, 'work', 'project');
const fakeBin = path.join(root, 'bin');
const hostSshDir = path.join(home, '.ssh');
const cliEntry = path.join(__dirname, '..', 'dist', 'index.js');
const proxyHelper = path.join(__dirname, '..', 'docker', 'devcon', 'devcon-ssh-proxy');

for (const dir of [workspace, fakeBin, hostSshDir]) {
  fs.mkdirSync(dir, { recursive: true });
}
fs.writeFileSync(path.join(fakeBin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

// Generate synthetic remote host public keys for known_hosts fixtures.
function createKnownHostsFixture(entries) {
  const khPath = path.join(root, `known_hosts_${Math.random().toString(36).slice(2)}`);
  const lines = [];
  for (const hostToken of entries) {
    const tmpKey = path.join(root, `hk_${Math.random().toString(36).slice(2)}`);
    const gen = spawnSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', tmpKey], { encoding: 'utf8' });
    assert.equal(gen.status, 0, gen.stderr);
    const pubParts = fs.readFileSync(`${tmpKey}.pub`, 'utf8').trim().split(/\s+/);
    lines.push(`${hostToken} ${pubParts[0]} ${pubParts[1]}`);
  }
  fs.writeFileSync(khPath, `${lines.join('\n')}\n`, 'utf8');
  return khPath;
}

function devcon(args, extraEnv = {}) {
  return spawnSync(process.execPath, [cliEntry, ...args], {
    cwd: workspace,
    env: {
      PATH: `${fakeBin}:${process.env.PATH}`,
      HOME: home,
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

async function testProxyHelperBridging() {
  const sockPath = path.join(root, 'echo.sock');
  const server = net.createServer((conn) => {
    conn.on('data', (chunk) => {
      conn.write(Buffer.from(`echo:${chunk.toString()}`));
      conn.end();
    });
  });

  // Start the server 300ms AFTER launching devcon-ssh-proxy to verify retry-on-ENOENT.
  const child = spawn(process.execPath, [proxyHelper, sockPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  const stdoutChunks = [];
  const stderrChunks = [];
  child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
  child.stderr.on('data', (chunk) => stderrChunks.push(chunk));

  await new Promise((resolve) => setTimeout(resolve, 300));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, resolve);
  });

  child.stdin.write('hello-su02');
  child.stdin.end();

  const exitCode = await new Promise((resolve) => child.once('close', resolve));
  server.close();
  assert.equal(exitCode, 0, Buffer.concat(stderrChunks).toString());
  assert.equal(Buffer.concat(stdoutChunks).toString(), 'echo:hello-su02');
}

async function main() {
  try {
    const khSu02 = createKnownHostsFixture(['su02.internal']);
    const khDirect = createKnownHostsFixture(['[direct.internal]:2222']);

    // 1. Add a ProxyJump profile (su02 via so001) and a direct profile.
    {
      const add = devcon([
        'ssh', 'add', 'su02',
        '--host', 'su02.internal',
        '--user', 'jannik',
        '--jump', 'so001',
        '--known-hosts-file', khSu02,
      ]);
      assert.equal(add.status, 0, add.stderr + add.stdout);
      assert.match(add.stdout, /Saved SSH profile "su02"/);
      assert.match(add.stdout, /restrict ssh-ed25519 /);
      assert.match(add.stdout, /ProxyJump "so001" runs on the host/);

      const keyPath = path.join(home, '.config', 'devcon', 'ssh', 'keys', 'su02');
      assert.ok(fs.existsSync(keyPath), 'dedicated key should be created');
      assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600, 'dedicated private key should be mode 0600');
      const originalPub = fs.readFileSync(`${keyPath}.pub`, 'utf8');

      // Duplicate add fails without --force.
      const dup = devcon(['ssh', 'add', 'su02', '--host', 'su02.internal', '--known-hosts-file', khSu02]);
      assert.notEqual(dup.status, 0);
      assert.match(dup.stderr, /already exists/);

      // --force updates settings while reusing the managed key by default.
      const updated = devcon([
        'ssh', 'add', 'su02',
        '--host', 'su02.internal',
        '--user', 'jannik',
        '--jump', 'so001',
        '--known-hosts-file', khSu02,
        '--force',
      ]);
      assert.equal(updated.status, 0, updated.stderr + updated.stdout);
      assert.equal(fs.readFileSync(`${keyPath}.pub`, 'utf8'), originalPub, '--force without --rotate-key keeps existing key');

      // --rotate-key generates a fresh keypair.
      const rotated = devcon([
        'ssh', 'add', 'su02',
        '--host', 'su02.internal',
        '--user', 'jannik',
        '--jump', 'so001',
        '--known-hosts-file', khSu02,
        '--force', '--rotate-key',
      ]);
      assert.equal(rotated.status, 0, rotated.stderr + rotated.stdout);
      assert.notEqual(fs.readFileSync(`${keyPath}.pub`, 'utf8'), originalPub, '--rotate-key should rotate the keypair');

      const addDirect = devcon([
        'ssh', 'add', 'directbox',
        '--host', 'direct.internal',
        '--user', 'alice',
        '--port', '2222',
        '--no-jump',
        '--known-hosts-file', khDirect,
      ]);
      assert.equal(addDirect.status, 0, addDirect.stderr + addDirect.stdout);

      const list = devcon(['ssh', 'list']);
      assert.equal(list.status, 0, list.stderr);
      assert.match(list.stdout, /su02\s+jannik@su02\.internal\s+jump=so001\s+1 host key/);
      assert.match(list.stdout, /directbox\s+alice@direct\.internal:2222\s+direct\s+1 host key/);

      const show = devcon(['ssh', 'show', 'su02']);
      assert.equal(show.status, 0, show.stderr);
      assert.match(show.stdout, /ProxyJump:\s+so001/);
      assert.match(show.stdout, /restrict ssh-ed25519 /);
    }

    // 2. Reject invalid / injection inputs.
    for (const [args, pattern] of [
      [['ssh', 'add', 'bad name'], /Invalid SSH profile name/],
      [['ssh', 'add', 'x', '--host', 'a b', '--no-keyscan'], /Invalid host/],
      [['ssh', 'add', 'x', '--host', '-oProxyCommand=evil', '--no-keyscan'], /must not start with "-"/],
      [['ssh', 'add', 'x', '--jump', '-oProxyCommand=evil', '--no-keyscan'], /must not start with "-"/],
      [['--dry-run', '--no-env', '--ssh', 'unknown-box', 'run'], /Unknown SSH profile "unknown-box"/],
      [['--dry-run', '--no-env', '--ssh', 'su02', '--ssh-agent', 'run'], /Cannot combine --ssh with --ssh-agent/],
    ]) {
      const res = devcon(args);
      assert.notEqual(res.status, 0, `expected failure for ${args.join(' ')}`);
      assert.match(res.stderr, pattern);
    }

    // 3. Dry-run launch mounts for ProxyJump profile vs direct profile.
    {
      const jumpArgs = dockerRunArgs(devcon(['--dry-run', '--no-env', '--ssh', 'su02', 'run']));
      const mounts = flagValues(jumpArgs, '--mount');
      const env = flagValues(jumpArgs, '-e');
      assert.ok(env.includes('SSH_AUTH_SOCK=/run/devcon/ssh-agent.sock'));
      assert.ok(mounts.some((m) => m.endsWith(',target=/run/devcon/ssh-agent.sock')));
      assert.ok(mounts.some((m) => m.endsWith(',target=/etc/ssh/ssh_config.d/00-devcon.conf,readonly')));
      assert.ok(mounts.some((m) => m.endsWith(',target=/run/devcon/ssh/config,readonly')));
      assert.ok(mounts.some((m) => m.endsWith(',target=/run/devcon/ssh/known_hosts,readonly')));
      assert.ok(mounts.some((m) => m.endsWith(',target=/run/devcon/ssh/keys,readonly')));
      assert.ok(mounts.some((m) => m.endsWith(',target=/run/devcon/ssh/sockets')));
      assert.ok(mounts.some((m) => m.endsWith(',target=/usr/local/bin/devcon-ssh-proxy,readonly')));

      // Direct profile does not mount sockets or devcon-ssh-proxy.
      const directArgs = dockerRunArgs(devcon(['--dry-run', '--no-env', '--ssh', 'directbox', 'run']));
      const directMounts = flagValues(directArgs, '--mount');
      assert.ok(directMounts.some((m) => m.endsWith(',target=/etc/ssh/ssh_config.d/00-devcon.conf,readonly')));
      assert.ok(!directMounts.some((m) => m.includes('/run/devcon/ssh/sockets')));
      assert.ok(!directMounts.some((m) => m.includes('/usr/local/bin/devcon-ssh-proxy')));

      // --home + --ssh masks host ~/.ssh.
      const homeArgs = dockerRunArgs(devcon(['--dry-run', '--no-env', '--home', '--ssh', 'directbox', 'run']));
      const homeMounts = flagValues(homeArgs, '--mount');
      assert.ok(homeMounts.some((m) => m.endsWith(`,target=${hostSshDir},readonly`)), 'host ~/.ssh should be masked readonly');
    }

    // 4. .devcon.json supports "ssh", and --no-ssh overrides it for a single run.
    {
      const cfgPath = path.join(workspace, '.devcon.json');
      fs.writeFileSync(cfgPath, JSON.stringify({ env: false, ssh: ['su02'] }));
      const args = dockerRunArgs(devcon(['--dry-run', 'run']));
      const mounts = flagValues(args, '--mount');
      assert.ok(mounts.some((m) => m.endsWith(',target=/etc/ssh/ssh_config.d/00-devcon.conf,readonly')));
      assert.ok(mounts.some((m) => m.endsWith(',target=/usr/local/bin/devcon-ssh-proxy,readonly')));

      const disabledArgs = dockerRunArgs(devcon(['--dry-run', '--no-ssh', 'run']));
      const disabledMounts = flagValues(disabledArgs, '--mount');
      assert.ok(!disabledMounts.some((m) => m.includes('/etc/ssh/ssh_config.d/00-devcon.conf')));
      assert.ok(!flagValues(disabledArgs, '-e').includes('SSH_AUTH_SOCK=/run/devcon/ssh-agent.sock'));
      fs.rmSync(cfgPath);
    }

    // 5. Missing pinned host keys blocks launch with clear guidance, and refresh-keys fixes it.
    {
      const noKeys = devcon(['ssh', 'add', 'unpinned', '--host', 'su02.internal', '--no-keyscan']);
      assert.equal(noKeys.status, 0, noKeys.stderr);
      const blocked = devcon(['--dry-run', '--no-env', '--ssh', 'unpinned', 'run']);
      assert.notEqual(blocked.status, 0);
      assert.match(blocked.stderr, /no pinned host keys/);

      const refreshed = devcon(['ssh', 'refresh-keys', 'unpinned', '--known-hosts-file', khSu02]);
      assert.equal(refreshed.status, 0, refreshed.stderr);
      const allowed = devcon(['--dry-run', '--no-env', '--ssh', 'unpinned', 'run']);
      assert.equal(allowed.status, 0, allowed.stderr);
    }

    // 6. Real ephemeral ssh-agent + destination constraints + generated ssh config verification.
    {
      const prevHome = process.env.HOME;
      process.env.HOME = home;
      try {
        const sshMod = require('../dist/ssh.js');
        const [directProfile] = sshMod.resolveSshProfiles(['directbox']);
        const session = await sshMod.prepareScopedSshSession([directProfile], {
          dryRun: false,
          webMode: false,
          containerMode: false,
        });
        try {
          assert.ok(fs.existsSync(session.agentSocketPath), 'ephemeral ssh-agent socket should exist');
          const listed = spawnSync('ssh-add', ['-L'], {
            env: { ...process.env, SSH_AUTH_SOCK: session.agentSocketPath },
            encoding: 'utf8',
          });
          assert.equal(listed.status, 0, listed.stderr);
          const expectedPub = fs.readFileSync(`${directProfile.keyPath}.pub`, 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
          assert.ok(listed.stdout.includes(expectedPub), 'ephemeral agent should contain only the profile key');
          assert.equal(listed.stdout.trim().split('\n').length, 1, 'ephemeral agent should have exactly 1 identity');

          const inspected = spawnSync('ssh', ['-F', session.configPath, '-G', 'directbox'], { encoding: 'utf8' });
          assert.equal(inspected.status, 0, inspected.stderr);
          assert.match(inspected.stdout, /^hostname direct\.internal$/m);
          assert.match(inspected.stdout, /^user alice$/m);
          assert.match(inspected.stdout, /^port 2222$/m);
          assert.match(inspected.stdout, /^identitiesonly yes$/m);
          assert.match(inspected.stdout, /^stricthostkeychecking (yes|true)$/m);
          assert.match(inspected.stdout, /^forwardagent no$/m);
          assert.match(inspected.stdout, /^clearallforwardings yes$/m);
        } finally {
          session.cleanup();
        }
        assert.ok(!fs.existsSync(session.sessionDir), 'cleanup should remove temporary ssh session dir');

        // Also test on-demand ProxyJump bridge: starts without calling ssh, handles VPN-off
        // failures cleanly, and succeeds automatically once the jump host becomes reachable.
        const [jumpProfile] = sshMod.resolveSshProfiles(['su02']);
        const jumpFakeBin = path.join(root, 'jump-bin');
        const vpnFlag = path.join(root, 'vpn-online');
        const callLog = path.join(root, 'jump-calls.log');
        fs.mkdirSync(jumpFakeBin, { recursive: true });
        fs.writeFileSync(path.join(jumpFakeBin, 'ssh'), `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(args) + '\\n');
if (!fs.existsSync(${JSON.stringify(vpnFlag)})) {
  process.stderr.write('ssh: Could not resolve hostname so001: Name or service not known\\n');
  process.exit(255);
}
const wIdx = args.indexOf('-W');
const target = wIdx !== -1 ? args[wIdx + 1] : 'unknown';
process.stdin.on('data', (chunk) => {
  process.stdout.write('via-so001(' + target + '):' + chunk.toString());
  process.stdout.end();
});
`, { mode: 0o755 });
        const prevPath = process.env.PATH;
        process.env.PATH = `${jumpFakeBin}:${prevPath}`;
        try {
          // Launching succeeds immediately even though VPN is OFF (vpnFlag does not exist).
          const jumpSession = await sshMod.prepareScopedSshSession([jumpProfile], {
            dryRun: false,
            webMode: false,
            containerMode: false,
          });
          try {
            const expectedSock = path.join(jumpSession.sessionDir, 'sockets', 'su02.sock');
            assert.ok(fs.existsSync(expectedSock), 'on-demand ProxyJump Unix socket should exist immediately');
            assert.ok(!fs.existsSync(callLog), 'on-demand bridge must not invoke ssh until a client connects');
            const cfgText = fs.readFileSync(jumpSession.configPath, 'utf8');
            assert.match(cfgText, /ProxyCommand .*devcon-ssh-proxy .*\/sockets\/su02\.sock/);

            const runProxy = (input) => new Promise((resolve, reject) => {
              const child = spawn(process.execPath, [proxyHelper, expectedSock], { stdio: ['pipe', 'pipe', 'pipe'] });
              let stdout = '';
              let stderr = '';
              child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
              child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
              child.once('error', reject);
              child.once('close', (status) => resolve({ status, stdout, stderr }));
              child.stdin.end(input);
            });

            // Attempt 1 (VPN off): fails cleanly and surfaces the jump-host stderr.
            const offline = await runProxy('ping');
            assert.notEqual(offline.status, 0);
            assert.match(offline.stderr, /jump host connection failed \(is VPN connected\?\):.*Could not resolve hostname so001/);

            // Attempt 2 (VPN turns on mid-session): works immediately without restarting the session.
            fs.writeFileSync(vpnFlag, '1');
            const online = await runProxy('ping');
            assert.equal(online.status, 0, online.stderr);
            assert.equal(online.stdout, 'via-so001(su02.internal:22):ping');
          } finally {
            jumpSession.cleanup();
          }
          assert.ok(!fs.existsSync(jumpSession.sessionDir), 'jump session cleanup should remove temp dir');
        } finally {
          process.env.PATH = prevPath;
        }
      } finally {
        process.env.HOME = prevHome;
      }
    }

    // 7. devcon-ssh-proxy bridges stdin/stdout to Unix socket and retries briefly while tunnel starts.
    await testProxyHelperBridging();

    // 8. doctor reports configured SSH profiles.
    {
      const doctor = devcon(['doctor']);
      assert.equal(doctor.status, 0, doctor.stderr + doctor.stdout);
      assert.match(doctor.stdout, /^ok +ssh profiles: 3 configured/m);
    }

    // 9. Automated remote Docker sandbox provisioning (add --sandbox, setup-sandbox, reset-sandbox, remove --revoke).
    {
      const remoteHome = path.join(root, 'remote-home');
      const remoteSsh = path.join(remoteHome, '.ssh');
      const remoteFakeBin = path.join(root, 'remote-bin');
      const remoteDockerLog = path.join(root, 'remote-docker.log');
      const allowNnpFlag = path.join(root, 'allow-nnp');
      fs.mkdirSync(remoteSsh, { recursive: true });
      fs.mkdirSync(remoteFakeBin, { recursive: true });

      const personalKeyLine = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA7cpeu1gdD3dxJmzhoIr3HHr0bfPXb720dgP6dy3mMq server access';
      fs.writeFileSync(path.join(remoteSsh, 'authorized_keys'), `${personalKeyLine}\n`, { mode: 0o600 });

      // Fake remote docker: logs invocations, rejects --security-opt=no-new-privileges unless allowNnpFlag exists.
      fs.writeFileSync(path.join(remoteFakeBin, 'docker'), `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(remoteDockerLog)}, JSON.stringify(args) + '\\n');
if (args[0] === 'info' || args[0] === 'rm' || args[0] === 'build') process.exit(0);
if (args[0] === 'ps') {
  if (args.includes('-aq')) process.exit(0);
  console.log('NAMES\\tSTATUS\\tCREATED');
  console.log('devcon-job-sbox-lindemann-sweep1\\tUp 5 seconds\\t5 seconds ago');
  process.exit(0);
}
if (args[0] === 'logs') {
  console.log('log-line-for:' + args[args.length - 1]);
  process.exit(0);
}
if (args[0] === 'image') {
  // Simulate devcon:latest missing so remote setup exercises bundled Dockerfile build.
  process.exit(args[2] === 'devcon:latest' ? 1 : 0);
}
if (args[0] === 'inspect') {
  if (args.includes('-f')) { console.log('false'); process.exit(0); }
  process.exit(1);
}
if (args[0] === 'run' && args.includes('--security-opt=no-new-privileges:true') && !fs.existsSync(${JSON.stringify(allowNnpFlag)})) {
  process.stderr.write('exec /usr/bin/true: operation not permitted\\n');
  process.exit(255);
}
if (args[0] === 'exec') {
  console.log('remote-exec:' + args[args.length - 1]);
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });

      // Fake host ssh: for `-G` delegates to real ssh; for `bash -s` runs the piped script locally against remoteHome + remoteFakeBin.
      const realSsh = spawnSync('which', ['ssh'], { encoding: 'utf8' }).stdout.trim();
      const adminSshBin = path.join(root, 'admin-ssh-bin');
      fs.mkdirSync(adminSshBin, { recursive: true });
      fs.writeFileSync(path.join(adminSshBin, 'ssh'), `#!/usr/bin/env node
const { spawnSync } = require('child_process');
const args = process.argv.slice(2);
if (args.includes('-G')) {
  const r = spawnSync(${JSON.stringify(realSsh)}, args, { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
if (args[args.length - 1] === 'bash -s') {
  const r = spawnSync('bash', ['-s'], {
    env: {
      ...process.env,
      HOME: ${JSON.stringify(remoteHome)},
      PATH: ${JSON.stringify(remoteFakeBin)} + ':' + process.env.PATH,
    },
    stdio: 'inherit',
  });
  process.exit(r.status ?? 1);
}
process.exit(2);
`, { mode: 0o755 });

      const adminEnv = { PATH: `${adminSshBin}:${fakeBin}:${process.env.PATH}` };

      // 9a. Validation errors on bad remote container flags; flags before `ssh` are still rejected.
      for (const [args, pattern] of [
        [['--memory', '4g', 'ssh', 'list'], /--memory cannot be used with "devcon ssh"/],
        [['ssh', 'add', 'bad', '--host', 'su02.internal', '--no-keyscan', '--image', 'bad image'], /Invalid --image/],
        [['ssh', 'add', 'bad', '--host', 'su02.internal', '--no-keyscan', '--dir', 'relative/path'], /Invalid --dir/],
        [['ssh', 'add', 'bad', '--host', 'su02.internal', '--no-keyscan', '--mount', '/a:/'], /Invalid --mount/],
        [['ssh', 'add', 'bad', '--host', 'su02.internal', '--no-keyscan', '--mount', '/a,b:/c'], /Invalid --mount/],
      ]) {
        const res = devcon(args, adminEnv);
        assert.notEqual(res.status, 0);
        assert.match(res.stderr, pattern);
      }

      // 9b. Add with normal devcon flags (--image, --memory, --cpus, --shm, --gpu, --mount) automatically sets up remote sandbox.
      const addSb = devcon([
        'ssh', 'add', 'sbox',
        '--host', 'su02.internal',
        '--user', 'lindemann',
        '--jump', 'so001',
        '--known-hosts-file', khSu02,
        '--image', 'debian:bookworm',
        '--memory', '16g',
        '--cpus', '4',
        '--shm', '8g',
        '--gpu',
        '--mount', '/data:/data:ro',
        '--skip-test',
      ], adminEnv);
      assert.equal(addSb.status, 0, addSb.stderr + addSb.stdout);
      assert.match(addSb.stdout, /AppArmor blocks --security-opt=no-new-privileges/);
      assert.match(addSb.stdout, /Installed remote sandbox gate/);

      const gatePath = path.join(remoteHome, 'devcon', 'gate-sbox.sh');
      const envHelperRemote = path.join(remoteHome, 'devcon', 'devcon-env');
      const coordHelperRemote = path.join(remoteHome, 'devcon', 'devcon-coord');
      assert.ok(fs.existsSync(gatePath), 'remote gate script should be created');
      assert.ok(fs.existsSync(envHelperRemote), 'remote devcon-env helper should be uploaded');
      assert.ok(fs.existsSync(coordHelperRemote), 'remote devcon-coord helper should be uploaded');
      assert.equal(fs.statSync(gatePath).mode & 0o777, 0o700, 'gate script should be mode 0700');
      const syntaxCheck = spawnSync('bash', ['-n', gatePath], { encoding: 'utf8' });
      assert.equal(syntaxCheck.status, 0, syntaxCheck.stderr);

      const gateText1 = fs.readFileSync(gatePath, 'utf8');
      assert.ok(!gateText1.includes('no-new-privileges'), 'AppArmor-blocked no-new-privileges should be omitted');
      assert.ok(gateText1.includes('--memory=16g --memory-swap=16g'));
      assert.ok(gateText1.includes('--cpus=4'));
      assert.ok(gateText1.includes('--shm-size=8g'));
      assert.ok(gateText1.includes('--gpus all'));
      assert.ok(gateText1.includes("--mount 'type=bind,source=/data,target=/data,readonly'"));
      assert.ok(!gateText1.includes('mkdir -p /data'), 'read-only mounts must not be auto-created');
      assert.ok(gateText1.includes('--mount "type=bind,source=$ENV_DIR,target=/opt/devcon/env"'));
      assert.ok(gateText1.includes('--mount "type=bind,source=$ENV_HELPER,target=/usr/local/bin/devcon-env,readonly"'));
      assert.ok(gateText1.includes('--mount "type=bind,source=$COORD_DIR,target=/run/devcon/coord"'));
      assert.ok(gateText1.includes('--mount "type=bind,source=$COORD_HELPER,target=/usr/local/bin/devcon-coord,readonly"'));
      assert.ok(gateText1.includes('DEVCON_COORD_REMOTE=1'));
      assert.ok(gateText1.includes('--pids-limit=512'));

      // Execute the generated gate script against fake docker.
      const gateRun = spawnSync(gatePath, [], {
        env: {
          ...process.env,
          HOME: remoteHome,
          PATH: `${remoteFakeBin}:${process.env.PATH}`,
          SSH_ORIGINAL_COMMAND: 'echo hello',
        },
        encoding: 'utf8',
      });
      assert.equal(gateRun.status, 0, gateRun.stderr + gateRun.stdout);
      assert.match(gateRun.stdout, /remote-exec:echo hello/);

      // authorized_keys preserves personal key and appends single-line gated entry.
      const akPath = path.join(remoteSsh, 'authorized_keys');
      const akLines1 = fs.readFileSync(akPath, 'utf8').trim().split('\n');
      assert.equal(akLines1.length, 2, `expected 2 authorized_keys lines, got:\n${akLines1.join('\n')}`);
      assert.equal(akLines1[0], personalKeyLine);
      assert.match(akLines1[1], new RegExp(`^restrict,command="${gatePath}" ssh-ed25519 `));

      // Create a file in remote work dir to verify revoke preserves workspace data.
      fs.writeFileSync(path.join(remoteHome, 'devcon', 'work', 'keep.txt'), 'important');

      // 9c. Re-running configure updates gate (with no-new-privileges now allowed) without duplicating authorized_keys.
      fs.writeFileSync(allowNnpFlag, '1');
      const updateSb = devcon([
        'ssh', 'configure', 'sbox',
        '--network', 'none',
        '--no-gpu',
        '--skip-test',
      ], adminEnv);
      assert.equal(updateSb.status, 0, updateSb.stderr + updateSb.stdout);
      const gateText2 = fs.readFileSync(gatePath, 'utf8');
      assert.ok(gateText2.includes('--security-opt=no-new-privileges:true'));
      assert.ok(gateText2.includes('--network=none'));
      assert.ok(!gateText2.includes('--gpus all'));
      const akLines2 = fs.readFileSync(akPath, 'utf8').trim().split('\n');
      assert.equal(akLines2.length, 2, 're-running configure must not duplicate authorized_keys lines');

      // 9d. Enable --cgroup + --work + shorthand --mount with AppArmor blocking no-new-privileges (like dams-su2):
      // installs cgroup bootstrap, pre-creates writable mount sources (e.g. tmpfs /dev/shm paths), and uses --mount type=bind.
      fs.rmSync(allowNnpFlag, { force: true });
      const customRemoteWork = path.join(root, 'nvme-work');
      const customWritableMount = path.join(root, 'fake-shm', 'devcon-agent');
      assert.ok(!fs.existsSync(customWritableMount));
      const cgroupSb = devcon([
        'ssh', 'configure', 'sbox',
        '--image', 'devcon:latest',
        '--cgroup',
        '--work', customRemoteWork,
        '--mount', '/mnt/nvme/datasets:ro',
        '--mount', `${customWritableMount}:/mnt/ramdisk:rw`,
        '--skip-test',
      ], adminEnv);
      assert.equal(cgroupSb.status, 0, cgroupSb.stderr + cgroupSb.stdout);
      assert.ok(fs.existsSync(customWritableMount), 'configure should pre-create missing :rw mount source as non-root user');
      assert.match(cgroupSb.stdout, /Building devcon:latest on .* from Devcon's bundled Dockerfile/);
      assert.match(cgroupSb.stdout, /blocks --security-opt=no-new-privileges on cgroup bootstrap/);
      assert.match(fs.readFileSync(remoteDockerLog, 'utf8'), /\["build","-t","devcon:latest",/);
      assert.match(cgroupSb.stdout, /Installed cgroup-delegated remote sandbox gate/);
      const bootstrapPath = path.join(remoteHome, 'devcon', 'cgroup-bootstrap-sbox.sh');
      assert.ok(fs.existsSync(bootstrapPath), 'cgroup bootstrap script should be installed');
      assert.equal(spawnSync('sh', ['-n', bootstrapPath], { encoding: 'utf8' }).status, 0);
      assert.equal(spawnSync('bash', ['-n', gatePath], { encoding: 'utf8' }).status, 0);
      const gateTextCg = fs.readFileSync(gatePath, 'utf8');
      assert.ok(!gateTextCg.includes('--security-opt=no-new-privileges:true'), 'cgroup gate should omit blocked no-new-privileges flag');
      assert.ok(gateTextCg.includes(`WORK='${customRemoteWork}'`), 'custom --sandbox-work path should be used for /workspace');
      assert.ok(gateTextCg.includes("--mount 'type=bind,source=/mnt/nvme/datasets,target=/mnt/nvme/datasets,readonly'"), 'shorthand :ro mount should map to --mount readonly');
      assert.ok(gateTextCg.includes(`--mount 'type=bind,source=${customWritableMount},target=/mnt/ramdisk'`), 'writable mount should use --mount type=bind');
      assert.ok(gateTextCg.includes('exec docker run --rm -i'));
      assert.ok(gateTextCg.includes('--cgroupns=private'));
      assert.ok(gateTextCg.includes('--cap-add=SYS_ADMIN'));
      assert.ok(gateTextCg.includes('DEVCON_CGROUP_DIR=/sys/fs/cgroup/devcon'));
      assert.ok(gateTextCg.includes('--entrypoint /tmp/devcon-cgroup-bootstrap.sh'));
      assert.ok(!gateTextCg.includes('docker exec'), 'cgroup mode must not use docker exec (avoids cgroup v2 EBUSY)');

      const bootstrapText = fs.readFileSync(bootstrapPath, 'utf8');
      assert.ok(bootstrapText.includes("echo '+memory +io +pids +cpu' > \"$root/cgroup.subtree_control\""));
      assert.ok(bootstrapText.includes('setpriv --reuid="$UID_NUM" --regid="$GID_NUM" --clear-groups --bounding-set=-all'));

      // Verify @bg start/status/logs/stop, reboot-resilient writable mount recreation, and invalid job name rejection.
      fs.rmSync(customWritableMount, { recursive: true, force: true });
      const runGate = (cmd) => spawnSync(gatePath, [], {
        env: {
          ...process.env,
          HOME: remoteHome,
          PATH: `${remoteFakeBin}:${process.env.PATH}`,
          SSH_ORIGINAL_COMMAND: cmd,
        },
        encoding: 'utf8',
      });
      const bgStart = runGate('@bg start sweep1 echo hello && ls');
      assert.equal(bgStart.status, 0, bgStart.stderr + bgStart.stdout);
      assert.ok(fs.existsSync(customWritableMount), 'gate must recreate missing :rw mount source (e.g. tmpfs /dev/shm after reboot) as user');
      assert.match(bgStart.stdout, /Started detached job sweep1/);
      const dockerLogAfterBg = fs.readFileSync(remoteDockerLog, 'utf8');
      assert.match(dockerLogAfterBg, /"run","-d","--name","devcon-job-sbox-lindemann-sweep1","--cgroupns=private"/);
      assert.match(dockerLogAfterBg, /"echo hello && ls"/);

      const bgStatus = runGate('@bg status');
      assert.equal(bgStatus.status, 0, bgStatus.stderr);
      assert.match(bgStatus.stdout, /^sweep1\tUp 5 seconds/m);

      const bgLogs = runGate('@bg logs sweep1 50');
      assert.equal(bgLogs.status, 0, bgLogs.stderr);
      assert.match(bgLogs.stdout, /log-line-for:devcon-job-sbox-lindemann-sweep1/);

      const bgStop = runGate('@bg stop sweep1');
      assert.equal(bgStop.status, 0, bgStop.stderr);
      assert.match(bgStop.stdout, /Stopped job sweep1/);

      const bgBad = runGate('@bg start ../evil ls');
      assert.notEqual(bgBad.status, 0);
      assert.match(bgBad.stderr, /Usage: @bg start/);

      // list, show, and agent instructions reflect cgroup, mounts, and @bg detached job workflow.
      assert.match(devcon(['ssh', 'list']).stdout, /sbox.*sandbox=devcon:latest/);
      assert.match(devcon(['ssh', 'show', 'sbox']).stdout, /Sandbox:\s+per-command cgroup v2.*cgroup=v2/);
      {
        const prevHome = process.env.HOME;
        process.env.HOME = home;
        try {
          const sshMod = require('../dist/ssh.js');
          const [sboxProf] = sshMod.resolveSshProfiles(['sbox']);
          const instr = sshMod.buildScopedSshAgentInstructions([sboxProf]);
          assert.match(instr, /cgroup v2 delegated at `\$DEVCON_CGROUP_DIR`/);
          assert.match(instr, /persistent environment lives at `\/opt\/devcon\/env`/);
          assert.match(instr, /Extra mounts inside `sbox`: .*\/mnt\/nvme\/datasets:\/mnt\/nvme\/datasets:ro/);
          assert.match(instr, /ssh sbox '@bg start <job-name> <command>'/);
          assert.match(instr, /ssh sbox 'devcon-coord lock benchmark/);
          assert.match(instr, /POSIX_FADV_DONTNEED/);
        } finally {
          process.env.HOME = prevHome;
        }
      }

      // 9e. reset invokes docker rm -f on the remote container.
      const resetSb = devcon(['ssh', 'reset', 'sbox'], adminEnv);
      assert.equal(resetSb.status, 0, resetSb.stderr + resetSb.stdout);
      assert.match(fs.readFileSync(remoteDockerLog, 'utf8'), /\["rm","-f","devcon-box-sbox-lindemann"\]/);

      // 9f. remove --revoke removes the devcon key line, gate script & bootstrap while keeping personal key & work files.
      const revoke = devcon(['ssh', 'remove', 'sbox', '--revoke'], adminEnv);
      assert.equal(revoke.status, 0, revoke.stderr + revoke.stdout);
      const akLinesAfter = fs.readFileSync(akPath, 'utf8').trim().split('\n');
      assert.deepEqual(akLinesAfter, [personalKeyLine], 'revoke must remove only the devcon key');
      assert.ok(!fs.existsSync(gatePath), 'revoke should delete remote gate script');
      assert.ok(!fs.existsSync(bootstrapPath), 'revoke should delete remote cgroup bootstrap script');
      assert.ok(fs.existsSync(path.join(remoteHome, 'devcon', 'work', 'keep.txt')), 'revoke must keep workspace data');
    }

    // 10. Remove deletes managed keys, but preserves external --key files.
    {
      const externalKey = path.join(root, 'external_key');
      spawnSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', externalKey], { stdio: 'ignore' });
      const addExt = devcon(['ssh', 'add', 'extbox', '--host', 'su02.internal', '--key', externalKey, '--known-hosts-file', khSu02]);
      assert.equal(addExt.status, 0, addExt.stderr);

      const rmManaged = devcon(['ssh', 'remove', 'su02']);
      assert.equal(rmManaged.status, 0, rmManaged.stderr);
      assert.ok(!fs.existsSync(path.join(home, '.config', 'devcon', 'ssh', 'keys', 'su02')));

      const rmExt = devcon(['ssh', 'remove', 'extbox']);
      assert.equal(rmExt.status, 0, rmExt.stderr);
      assert.ok(fs.existsSync(externalKey), 'external user-supplied key must not be deleted');
    }

    console.log('scoped SSH tests passed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
