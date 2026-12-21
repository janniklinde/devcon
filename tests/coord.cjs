const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devcon-coord-test-'));
const home = path.join(root, 'home');
const workspace = path.join(root, 'secret-parent', 'my-project');
const coordRoot = path.join(root, 'coord-runtime');
const fakeBin = path.join(root, 'bin');
const log = path.join(root, 'docker-log.jsonl');
const coordHelper = path.join(__dirname, '..', 'docker', 'devcon', 'devcon-coord');
const cliEntry = path.join(__dirname, '..', 'dist', 'index.js');

fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(workspace, { recursive: true });
fs.mkdirSync(fakeBin, { recursive: true });

// Fake docker logs every invocation, snapshots live session/instructions during run,
// and optionally executes a callback command inside the host filesystem to simulate
// container-side devcon-coord calls before exit.
const fakeDocker = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify(args) + '\\n');

if (args[0] === 'run' && args.includes('--entrypoint') && args[args.indexOf('--entrypoint') + 1] === 'npm') {
  const mount = args.find((arg) => arg.startsWith('type=bind,source=') && arg.endsWith(',target=/opt/devcon/agents'));
  const source = mount.slice('type=bind,source='.length, -',target=/opt/devcon/agents'.length);
  const packageName = args.at(-1);
  const binary = packageName.startsWith('@openai/') ? 'codex'
    : packageName.startsWith('@anthropic-ai/') ? 'claude'
    : packageName.startsWith('opencode-ai') ? 'opencode' : 'pi';
  const bin = path.join(source, 'npm', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, binary), '#!/bin/sh\\n', { mode: 0o755 });
  process.exit(0);
}

if (args[0] === 'run') {
  const envMap = {};
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === '-e') {
      const pair = args[i + 1];
      const eq = pair.indexOf('=');
      if (eq > 0) envMap[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
  }
  const sessionsMount = args.find((arg) => arg.endsWith(',target=/run/devcon/coord/sessions,readonly'));
  if (sessionsMount && envMap.DEVCON_SESSION_ID) {
    const sessionsDir = sessionsMount.slice('type=bind,source='.length, -',target=/run/devcon/coord/sessions,readonly'.length);
    const groupDir = path.dirname(sessionsDir);
    const sessionFile = path.join(sessionsDir, envMap.DEVCON_SESSION_ID + '.json');
    if (fs.existsSync(sessionFile)) {
      fs.copyFileSync(sessionFile, process.env.FAKE_DOCKER_LOG + '.last-session.json');
    }
    if (process.env.FAKE_DOCKER_ACQUIRE_LOCK) {
      const r = spawnSync(process.execPath, [
        process.env.COORD_HELPER,
        'lock',
        process.env.FAKE_DOCKER_ACQUIRE_LOCK,
        '--ttl',
        '30m',
        '--reason',
        'auto-cleanup-check',
      ], {
        env: {
          ...process.env,
          DEVCON_COORD_DIR: groupDir,
          DEVCON_COORD_GROUP: envMap.DEVCON_COORD_GROUP,
          DEVCON_SESSION_ID: envMap.DEVCON_SESSION_ID,
          DEVCON_TOOL: envMap.DEVCON_TOOL,
          DEVCON_COORD_WORKSPACE: envMap.DEVCON_COORD_WORKSPACE,
          DEVCON_SESSION_LABEL: envMap.DEVCON_SESSION_LABEL || '',
        },
        encoding: 'utf8',
      });
      if (r.status !== 0) {
        console.error(r.stderr);
        process.exit(r.status || 1);
      }
      spawnSync(process.execPath, [
        process.env.COORD_HELPER,
        'set-status',
        'running test experiment',
      ], {
        env: {
          ...process.env,
          DEVCON_COORD_DIR: groupDir,
          DEVCON_COORD_GROUP: envMap.DEVCON_COORD_GROUP,
          DEVCON_SESSION_ID: envMap.DEVCON_SESSION_ID,
          DEVCON_TOOL: envMap.DEVCON_TOOL,
        },
      });
    }
  }
  const instrMount = args.find((arg) => arg.endsWith(',target=/tmp/devcon/environment-instructions.md,readonly'));
  if (instrMount) {
    const src = instrMount.slice('type=bind,source='.length, -',target=/tmp/devcon/environment-instructions.md,readonly'.length);
    fs.copyFileSync(src, process.env.FAKE_DOCKER_LOG + '.instructions.md');
  }
}
`;
fs.writeFileSync(path.join(fakeBin, 'docker'), fakeDocker, { mode: 0o755 });

const baseEnv = {
  ...process.env,
  HOME: home,
  PATH: `${fakeBin}:${process.env.PATH}`,
  FAKE_DOCKER_LOG: log,
  DEVCON_COORD_ROOT: coordRoot,
  COORD_HELPER: coordHelper,
  DEVCON_BUILD_NETWORK: 'host',
};
delete baseEnv.DEVCON_TOOLS_FILE;
delete baseEnv.DEVCON_COORD;
delete baseEnv.DEVCON_CGROUP;

function devcon(args, extraEnv = {}, expectSuccess = true) {
  const result = spawnSync(process.execPath, [cliEntry, ...args], {
    cwd: workspace,
    env: { ...baseEnv, ...extraEnv },
    encoding: 'utf8',
  });
  if (expectSuccess) {
    assert.equal(result.status, 0, `${args.join(' ')} failed:\n${result.stdout}\n${result.stderr}`);
  }
  return result;
}

function runCoordHelper(args, extraEnv = {}, expectSuccess = true) {
  const result = spawnSync(process.execPath, [coordHelper, ...args], {
    cwd: workspace,
    env: { ...baseEnv, ...extraEnv },
    encoding: 'utf8',
  });
  if (expectSuccess) {
    assert.equal(result.status, 0, `devcon-coord ${args.join(' ')} failed:\n${result.stdout}\n${result.stderr}`);
  }
  return result;
}

function loggedRuns() {
  if (!fs.existsSync(log)) return [];
  return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter((args) => args[0] === 'run');
}

try {
  // 1. Coordination is enabled by default in group "default", and dry-run does not create live session files.
  const defaultDry = devcon(['--no-env', '--dry-run', 'run', '--', 'true']);
  assert.match(defaultDry.stdout, /DEVCON_COORD_GROUP=default/);
  assert.match(defaultDry.stdout, /target=\/usr\/local\/bin\/devcon-coord,readonly/);

  const dry = devcon(['--no-env', '--dry-run', '--coord=bench', '--label', 'exp1', 'run', '--', 'true']);
  assert.match(dry.stdout, /target=\/run\/devcon\/coord\/sessions,readonly/);
  assert.match(dry.stdout, /target=\/run\/devcon\/coord\/status/);
  assert.match(dry.stdout, /target=\/run\/devcon\/coord\/board/);
  assert.match(dry.stdout, /target=\/run\/devcon\/coord\/locks/);
  assert.match(dry.stdout, /target=\/usr\/local\/bin\/devcon-coord,readonly/);
  assert.match(dry.stdout, /DEVCON_COORD_GROUP=bench/);
  assert.match(dry.stdout, /DEVCON_SESSION_LABEL=exp1/);
  assert.ok(!fs.existsSync(path.join(coordRoot, 'bench', 'sessions')), 'dry-run must not write session storage');

  // 2. --label with --no-coord (or DEVCON_COORD=0) should fail clearly.
  const badLabel = devcon(['--no-env', '--no-coord', '--label', 'orphan', 'run', '--', 'true'], {}, false);
  assert.notEqual(badLabel.status, 0);
  assert.match(badLabel.stderr, /--label requires peer coordination/);
  const badLabelEnv = devcon(['--no-env', '--label', 'orphan', 'run', '--', 'true'], { DEVCON_COORD: '0' }, false);
  assert.notEqual(badLabelEnv.status, 0);
  assert.match(badLabelEnv.stderr, /--label requires peer coordination/);

  // 3. DEVCON_COORD=1 in environment must not break administrative commands like "devcon env list".
  devcon(['env', 'list'], { DEVCON_COORD: '1' });

  // 4. Live launch registers session with folder basename only (no full host path),
  //    injects instructions, and auto-cleans session, status, and locks on container exit.
  devcon(
    ['--no-env', '--coord', '--label', 'ooc-run', 'claude', '--', '--version'],
    { FAKE_DOCKER_ACQUIRE_LOCK: 'benchmark' },
  );
  const runs = loggedRuns();
  const claudeRun = runs.at(-1);
  assert.ok(claudeRun.includes('DEVCON_COORD_DIR=/run/devcon/coord'));
  assert.ok(claudeRun.includes('DEVCON_COORD_GROUP=default'));
  assert.ok(claudeRun.includes('DEVCON_COORD_WORKSPACE=my-project'));
  assert.ok(claudeRun.includes('DEVCON_SESSION_LABEL=ooc-run'));
  assert.ok(claudeRun.includes(`type=bind,source=${coordHelper},target=/usr/local/bin/devcon-coord,readonly`));

  const liveSession = JSON.parse(fs.readFileSync(`${log}.last-session.json`, 'utf8'));
  assert.equal(liveSession.group, 'default');
  assert.equal(liveSession.tool, 'claude');
  assert.equal(liveSession.workspace, 'my-project');
  assert.ok(!JSON.stringify(liveSession).includes('secret-parent'), 'full host path must not be exposed in session metadata');
  assert.equal(liveSession.label, 'ooc-run');
  assert.equal(typeof liveSession.hostPid, 'number');

  const instructions = fs.readFileSync(`${log}.instructions.md`, 'utf8');
  assert.match(instructions, /Devcon peer coordination is enabled for group "default"/);
  assert.match(instructions, /devcon-coord lock/);
  assert.match(instructions, /untrusted informational text/);
  assert.ok(claudeRun.includes('--append-system-prompt'));

  // After exit, session, status, and lock should all be cleaned up automatically.
  const defaultDir = path.join(coordRoot, 'default');
  assert.deepEqual(fs.readdirSync(path.join(defaultDir, 'sessions')).filter((f) => f.endsWith('.json')), []);
  assert.deepEqual(fs.readdirSync(path.join(defaultDir, 'status')).filter((f) => f.endsWith('.json')), []);
  assert.deepEqual(fs.readdirSync(path.join(defaultDir, 'locks')).filter((f) => f.endsWith('.json')), []);

  // 5. DEVCON_COORD=custom-group, DEVCON_COORD=0, and --no-coord override.
  const fromEnv = devcon(['--no-env', '--dry-run', 'run', '--', 'true'], { DEVCON_COORD: 'gpu-lab' });
  assert.match(fromEnv.stdout, /DEVCON_COORD_GROUP=gpu-lab/);
  const disabled = devcon(['--no-env', '--dry-run', '--no-coord', 'run', '--', 'true'], { DEVCON_COORD: 'gpu-lab' });
  assert.ok(!disabled.stdout.includes('DEVCON_COORD_GROUP='));
  const disabledByEnv = devcon(['--no-env', '--dry-run', 'run', '--', 'true'], { DEVCON_COORD: '0' });
  assert.ok(!disabledByEnv.stdout.includes('DEVCON_COORD_GROUP='));

  // 5b. Remote TTL lock mode (DEVCON_COORD_REMOTE=1) persists locks without a host session file.
  const remoteCoordDir = path.join(coordRoot, 'remote-su02');
  for (const sub of ['sessions', 'status', 'board', 'locks']) {
    fs.mkdirSync(path.join(remoteCoordDir, sub), { recursive: true, mode: 0o700 });
  }
  const remoteEnv = {
    DEVCON_COORD_DIR: remoteCoordDir,
    DEVCON_COORD_GROUP: 'remote-su02',
    DEVCON_SESSION_ID: 'remote-su02',
    DEVCON_COORD_REMOTE: '1',
  };
  assert.match(runCoordHelper(['lock', 'benchmark', '--ttl', '1h', '--reason', 'OOC sweep'], remoteEnv).stdout, /Acquired lock "benchmark"/);
  assert.match(runCoordHelper(['locks'], remoteEnv).stdout, /benchmark.*OOC sweep/);
  assert.match(runCoordHelper(['unlock', 'benchmark'], remoteEnv).stdout, /Released lock "benchmark"/);

  // 6. Multi-peer coordination: roster, status, message board, advisory locks, TTL, stale PID pruning, host CLI.
  const groupDir = path.join(coordRoot, 'multi');
  for (const sub of ['sessions', 'status', 'board', 'locks']) {
    fs.mkdirSync(path.join(groupDir, sub), { recursive: true, mode: 0o700 });
  }
  const nowIso = new Date().toISOString();
  fs.writeFileSync(path.join(groupDir, 'sessions', 'peerA.json'), JSON.stringify({
    sessionId: 'peerA',
    group: 'multi',
    tool: 'claude',
    workspace: 'systemds',
    envName: 'systemds-env',
    flags: { gpu: false, cgroup: true, networkHost: false },
    label: 'bench',
    startedAt: nowIso,
    hostPid: process.pid,
  }));
  fs.writeFileSync(path.join(groupDir, 'sessions', 'peerB.json'), JSON.stringify({
    sessionId: 'peerB',
    group: 'multi',
    tool: 'codex',
    workspace: 'devcon',
    flags: { gpu: true, cgroup: false, networkHost: false },
    label: 'reviewer',
    startedAt: nowIso,
    hostPid: process.pid,
  }));
  // Stale session with a dead PID.
  fs.writeFileSync(path.join(groupDir, 'sessions', 'stale1.json'), JSON.stringify({
    sessionId: 'stale1',
    group: 'multi',
    tool: 'pi',
    workspace: 'old',
    flags: { gpu: false, cgroup: false, networkHost: false },
    startedAt: nowIso,
    hostPid: 999999,
  }));
  fs.writeFileSync(path.join(groupDir, 'locks', 'stale-res.json'), JSON.stringify({
    resource: 'stale-res',
    ownerSessionId: 'stale1',
    tool: 'pi',
    acquiredAt: nowIso,
    expiresAt: new Date(Date.now() + 600000).toISOString(),
  }));

  const envA = {
    DEVCON_COORD_DIR: groupDir,
    DEVCON_COORD_GROUP: 'multi',
    DEVCON_SESSION_ID: 'peerA',
    DEVCON_TOOL: 'claude',
    DEVCON_COORD_WORKSPACE: 'systemds',
    DEVCON_SESSION_LABEL: 'bench',
  };
  const envB = {
    DEVCON_COORD_DIR: groupDir,
    DEVCON_COORD_GROUP: 'multi',
    DEVCON_SESSION_ID: 'peerB',
    DEVCON_TOOL: 'codex',
    DEVCON_COORD_WORKSPACE: 'devcon',
    DEVCON_SESSION_LABEL: 'reviewer',
  };

  // Host CLI status prunes stale1 + stale-res lock and lists peerA & peerB.
  const hostStatus = devcon(['coord', '--group', 'multi', 'status', '--json']);
  const hostStatusJson = JSON.parse(hostStatus.stdout);
  assert.deepEqual(hostStatusJson.sessions.map((s) => s.sessionId), ['peerA', 'peerB']);
  assert.equal(hostStatusJson.locks.length, 0);
  assert.ok(!fs.existsSync(path.join(groupDir, 'sessions', 'stale1.json')), 'stale session should be pruned by host');
  assert.ok(!fs.existsSync(path.join(groupDir, 'locks', 'stale-res.json')), 'stale lock should be pruned by host');

  // Peer A sets status and acquires lock; Peer B sees status and is blocked on lock.
  runCoordHelper(['set-status', 'Running OOC benchmark'], envA);
  runCoordHelper(['lock', 'benchmark', '--ttl', '20m', '--reason', 'OOC memory run'], envA);

  const lockConflict = runCoordHelper(['lock', 'benchmark', '--ttl', '10m', '--reason', 'second run'], envB, false);
  assert.equal(lockConflict.status, 1);
  assert.match(lockConflict.stderr, /held by claude\/systemds\/#bench \(peerA\)/);

  // Peer A can renew its own lock.
  const renewed = runCoordHelper(['lock', 'benchmark', '--ttl', '45m'], envA);
  assert.match(renewed.stdout, /Renewed lock "benchmark"/);

  // Peer B cannot unlock Peer A's lock without --force.
  const deniedUnlock = runCoordHelper(['unlock', 'benchmark'], envB, false);
  assert.equal(deniedUnlock.status, 1);
  assert.match(deniedUnlock.stderr, /--force/);

  // Peer A posts a message, host posts a message, Peer B reads filtered messages.
  runCoordHelper(['post', '--topic', 'bench', 'Starting 20m run'], envA);
  devcon(['--coord=multi', 'coord', 'post', '--topic', 'ops', 'Host note']);
  const filteredMsgs = JSON.parse(runCoordHelper(['messages', '--topic', 'bench', '--json'], envB).stdout);
  assert.equal(filteredMsgs.messages.length, 1);
  assert.equal(filteredMsgs.messages[0].text, 'Starting 20m run');
  assert.equal(filteredMsgs.messages[0].sessionId, 'peerA');

  const peerBStatus = JSON.parse(runCoordHelper(['status', '--json'], envB).stdout);
  const peerARecord = peerBStatus.sessions.find((s) => s.sessionId === 'peerA');
  assert.equal(peerARecord.status, 'Running OOC benchmark');
  assert.equal(peerBStatus.locks.length, 1);
  assert.equal(peerBStatus.locks[0].resource, 'benchmark');
  assert.equal(peerBStatus.recentMessages.length, 2);

  // Host can unlock Peer A's lock directly without --force.
  devcon(['coord', '--group', 'multi', 'unlock', 'benchmark']);
  // Now Peer B can acquire it.
  runCoordHelper(['lock', 'benchmark', '--ttl', '10m', '--reason', 'Peer B turn'], envB);
  runCoordHelper(['unlock', 'benchmark'], envB);

  // Expired TTL lock can be reclaimed by Peer B.
  fs.writeFileSync(path.join(groupDir, 'locks', 'gpu.json'), JSON.stringify({
    resource: 'gpu',
    ownerSessionId: 'peerA',
    tool: 'claude',
    acquiredAt: new Date(Date.now() - 120000).toISOString(),
    expiresAt: new Date(Date.now() - 60000).toISOString(),
  }));
  runCoordHelper(['lock', 'gpu', '--ttl', '5m', '--reason', 'reclaimed expired'], envB);
  const locksAfter = JSON.parse(runCoordHelper(['locks', '--json'], envA).stdout);
  assert.equal(locksAfter.locks.length, 1);
  assert.equal(locksAfter.locks[0].ownerSessionId, 'peerB');

  // Clear status works.
  runCoordHelper(['clear-status'], envA);
  const afterClear = JSON.parse(runCoordHelper(['status', '--json'], envB).stdout);
  assert.equal(afterClear.sessions.find((s) => s.sessionId === 'peerA').status, null);

  // 7. Web mode (--web --web-no-server --coord) updates hostPid to launch.sh PID and cleans up on exit.
  const fakeTmux = `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === '-V') process.exit(0);
if (args[0] === 'has-session') process.exit(1);
if (args[0] === 'set-option') process.exit(0);
if (args[0] === 'new-session') {
  const scriptPath = args.at(-1);
  const r = spawnSync('/bin/bash', [scriptPath], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
process.exit(0);
`;
  fs.writeFileSync(path.join(fakeBin, 'tmux'), fakeTmux, { mode: 0o755 });
  devcon(
    ['--no-env', '--coord=webtest', '--label', 'web-run', '--web', '--web-no-server', 'run', '--', 'true'],
    { FAKE_DOCKER_ACQUIRE_LOCK: 'weblock' },
  );
  const webSession = JSON.parse(fs.readFileSync(`${log}.last-session.json`, 'utf8'));
  assert.equal(webSession.group, 'webtest');
  assert.equal(webSession.label, 'web-run');
  assert.notEqual(webSession.hostPid, process.pid);
  const webDir = path.join(coordRoot, 'webtest');
  assert.deepEqual(fs.readdirSync(path.join(webDir, 'sessions')).filter((f) => f.endsWith('.json')), []);
  assert.deepEqual(fs.readdirSync(path.join(webDir, 'status')).filter((f) => f.endsWith('.json')), []);
  assert.deepEqual(fs.readdirSync(path.join(webDir, 'locks')).filter((f) => f.endsWith('.json')), []);

  console.log('peer coordination: mounts, session privacy, auto-cleanup, web mode, board, locks, TTL, and host CLI passed');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
