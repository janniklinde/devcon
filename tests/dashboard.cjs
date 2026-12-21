'use strict';

const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const UI_HELPER = path.join(REPO_ROOT, 'docker', 'devcon', 'devcon-ui');
const DASHBOARD_SERVER = path.join(REPO_ROOT, 'web', 'dashboard-server.js');
const DIST_CLI = path.join(REPO_ROOT, 'dist', 'index.js');

function runUi(args, env, input) {
  return spawnSync(process.execPath, [UI_HELPER, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    input,
  });
}

function runUiAsync(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [UI_HELPER, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function httpRequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function waitForServerInfo(serverInfoFile, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(serverInfoFile)) {
      try {
        const data = JSON.parse(fs.readFileSync(serverInfoFile, 'utf8'));
        if (data && data.url && data.port) return data;
      } catch {
        // wait
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('Timed out waiting for dashboard server.json');
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devcon-dashboard-test-'));
  const coordDir = path.join(tmpRoot, 'coord', 'default');
  const sshRegistryPath = path.join(tmpRoot, 'ssh.json');
  fs.mkdirSync(path.join(coordDir, 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(coordDir, 'status'), { recursive: true });
  fs.mkdirSync(path.join(coordDir, 'locks'), { recursive: true });
  fs.mkdirSync(path.join(coordDir, 'board'), { recursive: true });
  fs.mkdirSync(path.join(coordDir, 'ui', 'cards'), { recursive: true });
  fs.mkdirSync(path.join(coordDir, 'ui', 'assets'), { recursive: true });
  fs.mkdirSync(path.join(coordDir, 'dashboard'), { recursive: true });

  fs.writeFileSync(
    sshRegistryPath,
    JSON.stringify({
      version: 1,
      profiles: {
        su02: {
          name: 'su02',
          hostName: '130.149.237.27',
          user: 'tester',
          port: 22,
          proxyJump: 'so001',
          keyPath: path.join(tmpRoot, 'missing-key'),
          knownHosts: [],
          sandbox: { image: 'devcon:latest', cgroup: true, gpu: false, mounts: [] },
          createdAt: new Date().toISOString(),
        },
      },
    }),
    'utf8'
  );

  const baseEnv = {
    DEVCON_COORD_DIR: coordDir,
    DEVCON_COORD_GROUP: 'default',
    DEVCON_SESSION_ID: 'sess1234',
    DEVCON_TOOL: 'agy',
    DEVCON_COORD_WORKSPACE: 'devcon',
  };

  try {
    // 1. Status when dashboard is not running
    const stoppedRes = runUi(['status'], baseEnv);
    assert.strictEqual(stoppedRes.status, 1, 'status should exit 1 when stopped');
    assert.strictEqual(stoppedRes.stdout.trim(), 'stopped');

    // 2. Always allow publishing copyable commands even when dashboard is stopped
    const multilineCmd = 'devcon ssh configure so014 \\\n  --image devcon:latest \\\n  --cgroup';
    const cmdRes = runUi(
      ['cmd', '--title', 'Configure so014', '--target', 'host', '--note', 'Run on host', '--json'],
      baseEnv,
      `${multilineCmd}\n`
    );
    assert.strictEqual(cmdRes.status, 0, `cmd failed: ${cmdRes.stderr}`);
    const cmdPayload = JSON.parse(cmdRes.stdout);
    assert.strictEqual(cmdPayload.card.type, 'cmd');
    assert.strictEqual(cmdPayload.card.title, 'Configure so014');
    assert.strictEqual(cmdPayload.card.target, 'host');
    assert.strictEqual(cmdPayload.card.content, multilineCmd, 'multiline command should be preserved verbatim');
    assert.strictEqual(cmdPayload.dashboard.running, false);

    // 3. Markdown, plot (PNG + SVG), HTML cards + --id in-place upsert
    const mdRes = runUi(['markdown', '--id', 'ooc-progress', '--title', 'Results v1', '--json'], baseEnv, '| A | B |\n|---|---|\n| 1 | 2 |\n');
    assert.strictEqual(mdRes.status, 0, `markdown failed: ${mdRes.stderr}`);
    const mdV1 = JSON.parse(mdRes.stdout);
    assert.strictEqual(mdV1.replaced, false);
    assert.strictEqual(mdV1.card.id, 'ooc-progress');

    const mdUpdateRes = runUi(['markdown', '--id', 'ooc-progress', '--title', 'Results v2', '--json'], baseEnv, '- [x] Done\n- [ ] Next\n');
    assert.strictEqual(mdUpdateRes.status, 0, `markdown update failed: ${mdUpdateRes.stderr}`);
    const mdV2 = JSON.parse(mdUpdateRes.stdout);
    assert.strictEqual(mdV2.replaced, true, 'expected replaced=true for --id upsert');
    assert.strictEqual(mdV2.card.createdAt, mdV1.card.createdAt, 'createdAt should be preserved on upsert');
    assert.ok(mdV2.card.updatedAt, 'updatedAt should be set on upsert');

    const svgPath = path.join(tmpRoot, 'chart.svg');
    fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>', 'utf8');
    const plotRes1 = runUi(['plot', svgPath, '--id', 'latency-plot', '--title', 'Latency v1', '--json'], baseEnv);
    assert.strictEqual(plotRes1.status, 0, `plot failed: ${plotRes1.stderr}`);
    const firstAsset = JSON.parse(plotRes1.stdout).card.asset;
    assert.ok(firstAsset && firstAsset.endsWith('.svg'));

    const plotRes = runUi(['plot', svgPath, '--id', 'latency-plot', '--title', 'Latency SVG', '--json'], baseEnv);
    assert.strictEqual(plotRes.status, 0, `plot upsert failed: ${plotRes.stderr}`);
    const plotCard = JSON.parse(plotRes.stdout).card;
    assert.ok(plotCard.asset && plotCard.asset.endsWith('.svg'));
    assert.notStrictEqual(plotCard.asset, firstAsset, 'upsert plot should use cache-busted asset filename');
    assert.strictEqual(fs.existsSync(path.join(coordDir, 'ui', 'assets', firstAsset)), false, 'old replaced asset should be cleaned up');

    const badPlotPath = path.join(tmpRoot, 'notes.txt');
    fs.writeFileSync(badPlotPath, 'not an image', 'utf8');
    const badPlotRes = runUi(['plot', badPlotPath], baseEnv);
    assert.notStrictEqual(badPlotRes.status, 0, 'unsupported extension should fail');

    const htmlRes = runUi(['html', '--title', 'Widget', '--height', '360', '--json'], baseEnv, '<div>Hello</div>');
    assert.strictEqual(htmlRes.status, 0, `html failed: ${htmlRes.stderr}`);
    const htmlCard = JSON.parse(htmlRes.stdout).card;
    assert.strictEqual(htmlCard.height, 360);

    // 3b. Auto-detect Antigravity conversation title via mock GetConversation endpoint
    const mockConvServer = http.createServer((req, res) => {
      if (req.url === '/product.v1.ConversationService/GetConversation' && req.headers['x-antigravity-csrf-token'] === 'tok123') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversation: { annotations: { title: 'Auto Detected Chat' } } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => mockConvServer.listen(0, '127.0.0.1', resolve));
    try {
      const mockPort = mockConvServer.address().port;
      const autoEnv = {
        ...baseEnv,
        DEVCON_SESSION_ID: 'auto9999',
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${mockPort}`,
        ANTIGRAVITY_CSRF_TOKEN: 'tok123',
        ANTIGRAVITY_CONVERSATION_ID: 'conv-1',
      };
      const autoNameRes = await runUiAsync(['get-name'], autoEnv);
      assert.strictEqual(autoNameRes.status, 0);
      assert.strictEqual(autoNameRes.stdout.trim(), 'Auto Detected Chat');
    } finally {
      await new Promise((resolve) => mockConvServer.close(resolve));
    }

    // 3c. Explicit set-name for base session
    const setNameRes = runUi(['set-name', 'OOC Bench Session'], baseEnv);
    assert.strictEqual(setNameRes.status, 0);
    assert.strictEqual(runUi(['get-name'], baseEnv).stdout.trim(), 'OOC Bench Session');

    // 4. List & session-scoped filtering
    const listRes = runUi(['list', '--json'], baseEnv);
    assert.strictEqual(listRes.status, 0);
    const listed = JSON.parse(listRes.stdout);
    assert.strictEqual(listed.length, 4);

    // 5. Start dashboard server on ephemeral localhost port
    const serverProc = spawn(process.execPath, [DASHBOARD_SERVER], {
      env: {
        ...process.env,
        DEVCON_DASHBOARD_HOST: '127.0.0.1',
        DEVCON_DASHBOARD_PORT: '0',
        DEVCON_DASHBOARD_GROUP: 'default',
        DEVCON_COORD_DIR: coordDir,
        DEVCON_SSH_REGISTRY: sshRegistryPath,
        DEVCON_DASHBOARD_DISABLE_DOCKER: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      const serverInfoFile = path.join(coordDir, 'dashboard', 'server.json');
      const info = await waitForServerInfo(serverInfoFile);
      assert.ok(info.url.startsWith('http://127.0.0.1:'));

      // devcon-ui status now reports running
      const runningRes = runUi(['status'], baseEnv);
      assert.strictEqual(runningRes.status, 0, `expected status 0, got ${runningRes.status}: ${runningRes.stdout}`);
      assert.strictEqual(runningRes.stdout.trim(), `running ${info.url}`);

      // Static files & API state
      const indexRes = await httpRequest(`${info.url}/`);
      assert.strictEqual(indexRes.status, 200);
      assert.ok(indexRes.body.toString('utf8').includes('Devcon Dashboard'));

      const stateRes = await httpRequest(`${info.url}/api/state`);
      assert.strictEqual(stateRes.status, 200);
      const stateJson = JSON.parse(stateRes.body.toString('utf8'));
      assert.strictEqual(stateJson.cards.length, 4);
      assert.strictEqual(stateJson.cards[0].displayName, 'OOC Bench Session');
      assert.strictEqual(stateJson.sshProfiles.length, 1);
      assert.strictEqual(stateJson.sshProfiles[0].name, 'su02');
      assert.ok(stateJson.host && stateJson.host.cpus >= 1);

      // Rename session from UI (same-origin allowed, cross-origin rejected)
      const csrfRename = await httpRequest(`${info.url}/api/sessions/sess1234/name`, {
        method: 'PUT',
        headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Hijacked' }),
      });
      assert.strictEqual(csrfRename.status, 403);

      const renameRes = await httpRequest(`${info.url}/api/sessions/sess1234/name`, {
        method: 'PUT',
        headers: { Origin: info.url, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'User Custom Name' }),
      });
      assert.strictEqual(renameRes.status, 200);

      // User rename wins over subsequent agent set-name without --force
      const agentTryRename = runUi(['set-name', 'Agent Override'], baseEnv);
      assert.strictEqual(agentTryRename.status, 0);
      assert.strictEqual(runUi(['get-name'], baseEnv).stdout.trim(), 'User Custom Name');

      const stateAfterRename = JSON.parse((await httpRequest(`${info.url}/api/state`)).body.toString('utf8'));
      assert.strictEqual(stateAfterRename.cards[0].displayName, 'User Custom Name');

      // SVG asset served with strict CSP sandbox header
      const assetRes = await httpRequest(`${info.url}/api/assets/${plotCard.asset}`);
      assert.strictEqual(assetRes.status, 200);
      assert.strictEqual(assetRes.headers['content-type'], 'image/svg+xml');
      assert.ok(String(assetRes.headers['content-security-policy'] || '').includes('sandbox'));

      // Cross-origin mutation rejected (CSRF guard)
      const csrfRes = await httpRequest(`${info.url}/api/cards/${htmlCard.id}`, {
        method: 'DELETE',
        headers: { Origin: 'https://evil.example' },
      });
      assert.strictEqual(csrfRes.status, 403);

      // Same-origin delete removes card and asset
      const delRes = await httpRequest(`${info.url}/api/cards/${plotCard.id}`, {
        method: 'DELETE',
        headers: { Origin: info.url },
      });
      assert.strictEqual(delRes.status, 200);
      assert.strictEqual(fs.existsSync(path.join(coordDir, 'ui', 'assets', plotCard.asset)), false, 'asset should be deleted');

      // Clear all remaining cards
      const clearRes = await httpRequest(`${info.url}/api/cards/clear`, {
        method: 'POST',
        headers: { Origin: info.url, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.strictEqual(clearRes.status, 200);
      assert.strictEqual(JSON.parse(clearRes.body.toString('utf8')).removed, 3);
    } finally {
      serverProc.kill('SIGTERM');
      await new Promise((resolve) => serverProc.once('exit', resolve));
    }

    // After clean shutdown, server.json is removed and status is stopped again
    const afterStopRes = runUi(['status'], baseEnv);
    assert.strictEqual(afterStopRes.status, 1, 'status should return 1 after dashboard exits');

    // 6. CLI dry-run integration checks
    const dashDryRun = spawnSync(process.execPath, [DIST_CLI, '--dry-run', 'dashboard', '--port', '7699', '--group', 'bench'], {
      encoding: 'utf8',
      env: { ...process.env, DEVCON_COORD_ROOT: path.join(tmpRoot, 'coord-cli') },
    });
    assert.strictEqual(dashDryRun.status, 0, `dashboard dry-run failed: ${dashDryRun.stderr}`);
    assert.ok(dashDryRun.stdout.includes('http://127.0.0.1:7699'));
    assert.ok(dashDryRun.stdout.includes('Coordination group: bench'));

    const fakeBin = path.join(tmpRoot, 'bin');
    const fakeHome = path.join(tmpRoot, 'home');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.writeFileSync(path.join(fakeBin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const runDryRun = spawnSync(process.execPath, [DIST_CLI, '--dry-run', '--no-project-config', 'run'], {
      encoding: 'utf8',
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        HOME: fakeHome,
        PATH: `${fakeBin}:${process.env.PATH || ''}`,
        DEVCON_COORD_ROOT: path.join(tmpRoot, 'coord-cli'),
      },
    });
    assert.strictEqual(runDryRun.status, 0, `run dry-run failed: ${runDryRun.stderr}`);
    assert.ok(runDryRun.stdout.includes('devcon.managed=1'), 'docker label devcon.managed=1 missing');
    assert.ok(runDryRun.stdout.includes('/usr/local/bin/devcon-ui'), 'devcon-ui helper mount missing');
    assert.ok(runDryRun.stdout.includes('/run/devcon/coord/ui'), 'coord/ui mount missing');
    assert.ok(runDryRun.stdout.includes('/run/devcon/coord/dashboard,readonly'), 'coord/dashboard readonly mount missing');

    console.log('Dashboard tests passed.');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
