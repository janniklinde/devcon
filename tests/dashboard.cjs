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
  const historyDir = path.join(tmpRoot, 'history', 'default');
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
        DEVCON_DASHBOARD_HISTORY_DIR: historyDir,
        DEVCON_DASHBOARD_HISTORY_DAYS: '30',
        DEVCON_DASHBOARD_HISTORY_MAX_MB: '50',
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
      assert.strictEqual(stateAfterRename.historySummary.totalEntries, 4, 'all 4 cards should be archived in history');

      // Download active plot card with Content-Disposition attachment
      const cardDownloadRes = await httpRequest(`${info.url}/api/cards/${plotCard.id}/download`);
      assert.strictEqual(cardDownloadRes.status, 200);
      assert.strictEqual(cardDownloadRes.headers['content-type'], 'image/svg+xml');
      assert.ok(String(cardDownloadRes.headers['content-disposition'] || '').includes('attachment; filename="'));
      assert.ok(String(cardDownloadRes.headers['content-disposition'] || '').includes('.svg"'));
      assert.ok(cardDownloadRes.body.toString('utf8').includes('<svg'));

      // Pin/save plot card from active scratchpad (cross-origin rejected, same-origin allowed)
      const csrfSave = await httpRequest(`${info.url}/api/cards/${plotCard.id}/save`, {
        method: 'POST',
        headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
        body: JSON.stringify({ saved: true }),
      });
      assert.strictEqual(csrfSave.status, 403);

      const savePlotRes = await httpRequest(`${info.url}/api/cards/${plotCard.id}/save`, {
        method: 'POST',
        headers: { Origin: info.url, 'Content-Type': 'application/json' },
        body: JSON.stringify({ saved: true }),
      });
      assert.strictEqual(savePlotRes.status, 200);
      const savedPlotInfo = JSON.parse(savePlotRes.body.toString('utf8'));
      assert.strictEqual(savedPlotInfo.saved, true);
      assert.ok(savedPlotInfo.entryId);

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

      // Same-origin delete removes active card and active asset, while preserving persistent history & history asset
      const delRes = await httpRequest(`${info.url}/api/cards/${plotCard.id}`, {
        method: 'DELETE',
        headers: { Origin: info.url },
      });
      assert.strictEqual(delRes.status, 200);
      assert.strictEqual(fs.existsSync(path.join(coordDir, 'ui', 'assets', plotCard.asset)), false, 'active asset should be deleted');
      assert.strictEqual(fs.existsSync(path.join(historyDir, 'assets', plotCard.asset)), true, 'history plot asset should be preserved');

      // Clear all remaining active cards — history retains all 4 entries
      const clearRes = await httpRequest(`${info.url}/api/cards/clear`, {
        method: 'POST',
        headers: { Origin: info.url, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.strictEqual(clearRes.status, 200);
      assert.strictEqual(JSON.parse(clearRes.body.toString('utf8')).removed, 3);

      // Query persistent history: all 4 items remain, renamed agent name reflected, HTML content lazy-omitted in list
      const histRes = await httpRequest(`${info.url}/api/history`);
      assert.strictEqual(histRes.status, 200);
      const histJson = JSON.parse(histRes.body.toString('utf8'));
      assert.strictEqual(histJson.summary.totalEntries, 4);
      assert.strictEqual(histJson.summary.savedEntries, 1);
      assert.strictEqual(histJson.entries.length, 4);
      assert.strictEqual(histJson.agents[0].name, 'User Custom Name');

      const histHtmlSummary = histJson.entries.find((e) => e.type === 'html');
      assert.ok(histHtmlSummary && histHtmlSummary.contentOmitted === true, 'HTML content should be lazy-omitted in history list');
      const histHtmlFullRes = await httpRequest(`${info.url}/api/history/${histHtmlSummary.entryId}`);
      assert.strictEqual(histHtmlFullRes.status, 200);
      assert.strictEqual(JSON.parse(histHtmlFullRes.body.toString('utf8')).entry.content, '<div>Hello</div>');

      // Filter by saved=1 and download historical plot asset
      const savedHistRes = await httpRequest(`${info.url}/api/history?saved=1`);
      const savedHistJson = JSON.parse(savedHistRes.body.toString('utf8'));
      assert.strictEqual(savedHistJson.entries.length, 1);
      assert.strictEqual(savedHistJson.entries[0].entryId, savedPlotInfo.entryId);

      const histDownloadRes = await httpRequest(`${info.url}/api/history/${savedPlotInfo.entryId}/download`);
      assert.strictEqual(histDownloadRes.status, 200);
      assert.strictEqual(histDownloadRes.headers['content-type'], 'image/svg+xml');
      assert.ok(String(histDownloadRes.headers['content-disposition'] || '').includes('attachment; filename="'));
      assert.ok(histDownloadRes.body.toString('utf8').includes('<svg'));

      const histAssetRes = await httpRequest(`${info.url}/api/history/assets/${plotCard.asset}`);
      assert.strictEqual(histAssetRes.status, 200);
      assert.ok(String(histAssetRes.headers['content-security-policy'] || '').includes('sandbox'));

      // Clear unsaved history preserves saved item and cleans up unsaved items
      const clearHistRes = await httpRequest(`${info.url}/api/history/clear`, {
        method: 'POST',
        headers: { Origin: info.url, 'Content-Type': 'application/json' },
        body: JSON.stringify({ includeSaved: false }),
      });
      assert.strictEqual(clearHistRes.status, 200);
      assert.strictEqual(JSON.parse(clearHistRes.body.toString('utf8')).removed, 3);

      const histAfterClear = JSON.parse((await httpRequest(`${info.url}/api/history`)).body.toString('utf8'));
      assert.strictEqual(histAfterClear.entries.length, 1);
      assert.strictEqual(histAfterClear.entries[0].entryId, savedPlotInfo.entryId);

      // 5a. Immutable snapshots, past-snapshot saving, auto-save inheritance, and agent-only --meta
      const snapSvg1 = path.join(tmpRoot, 'snap1.svg');
      const snapSvg2 = path.join(tmpRoot, 'snap2.svg');
      const snapSvg3 = path.join(tmpRoot, 'snap3.svg');
      const metaFile2 = path.join(tmpRoot, 'meta2.json');
      fs.writeFileSync(snapSvg1, '<svg xmlns="http://www.w3.org/2000/svg"><text>v1</text></svg>', 'utf8');
      fs.writeFileSync(snapSvg2, '<svg xmlns="http://www.w3.org/2000/svg"><text>v2</text></svg>', 'utf8');
      fs.writeFileSync(snapSvg3, '<svg xmlns="http://www.w3.org/2000/svg"><text>v3</text></svg>', 'utf8');
      fs.writeFileSync(metaFile2, JSON.stringify({ commit: 'def456', log: '/workspace/runs/v2.log', batch: 64 }), 'utf8');

      // Invalid --meta (non-object JSON) rejected
      assert.notStrictEqual(runUi(['plot', snapSvg1, '--meta', '[1,2,3]'], baseEnv).status, 0);

      // Publish v1 with inline --meta & sync
      assert.strictEqual(
        runUi(['plot', snapSvg1, '--id', 'evolving-plot', '--title', 'Plot v1', '--meta', '{"commit":"abc123","log":"/workspace/runs/v1.log"}'], baseEnv).status,
        0
      );
      const stateV1 = JSON.parse((await httpRequest(`${info.url}/api/state`)).body.toString('utf8'));
      const cardV1 = stateV1.cards.find((c) => c.id === 'evolving-plot');
      assert.ok(cardV1 && cardV1.snapshotCount === 1);
      assert.deepStrictEqual(cardV1.meta, { commit: 'abc123', log: '/workspace/runs/v1.log' });
      const v1EntryId = cardV1.historyEntryId;

      // Save v1 (currently most recent)
      const saveV1Res = await httpRequest(`${info.url}/api/history/${v1EntryId}/save`, {
        method: 'PUT',
        headers: { Origin: info.url, 'Content-Type': 'application/json' },
        body: JSON.stringify({ saved: true }),
      });
      assert.strictEqual(saveV1Res.status, 200);

      // Update --id evolving-plot to v2 with --meta-file -> v1 stays immutable, v2 auto-inherits saved=true!
      await new Promise((r) => setTimeout(r, 15));
      assert.strictEqual(
        runUi(['plot', snapSvg2, '--id', 'evolving-plot', '--title', 'Plot v2', '--meta-file', metaFile2], baseEnv).status,
        0
      );
      const stateV2 = JSON.parse((await httpRequest(`${info.url}/api/state`)).body.toString('utf8'));
      const cardV2 = stateV2.cards.find((c) => c.id === 'evolving-plot');
      assert.strictEqual(cardV2.snapshotCount, 2, 'v1 and v2 should both exist as immutable snapshots');
      assert.strictEqual(cardV2.saved, true, 'v2 should auto-inherit saved=true because previous latest (v1) was saved');
      assert.deepStrictEqual(cardV2.meta, { commit: 'def456', log: '/workspace/runs/v2.log', batch: 64 });
      const v2EntryId = cardV2.historyEntryId;
      assert.notStrictEqual(v2EntryId, v1EntryId);

      // Verify v1 stayed immutable (title, SVG asset content, and agent meta unchanged)
      const v1Detail = JSON.parse((await httpRequest(`${info.url}/api/history/${v1EntryId}`)).body.toString('utf8')).entry;
      assert.strictEqual(v1Detail.title, 'Plot v1');
      assert.strictEqual(v1Detail.saved, true);
      assert.deepStrictEqual(v1Detail.meta, { commit: 'abc123', log: '/workspace/runs/v1.log' });
      const v1AssetDownload = await httpRequest(`${info.url}/api/history/${v1EntryId}/download`);
      assert.ok(v1AssetDownload.body.toString('utf8').includes('<text>v1</text>'), 'v1 plot asset must remain immutable');

      // Agent can inspect past snapshot meta via `devcon-ui history` and `devcon-ui show` (read-only)
      const uiHistEnv = { ...baseEnv, DEVCON_UI_HISTORY_DIR: historyDir };
      const uiHistRes = runUi(['history', '--search', 'abc123', '--json'], uiHistEnv);
      assert.strictEqual(uiHistRes.status, 0, `devcon-ui history failed: ${uiHistRes.stderr}`);
      const uiHistList = JSON.parse(uiHistRes.stdout);
      assert.strictEqual(uiHistList.length, 1);
      assert.strictEqual(uiHistList[0].entryId, v1EntryId);
      assert.strictEqual(uiHistList[0].meta.commit, 'abc123');

      const uiShowV1 = runUi(['show', v1EntryId, '--json'], uiHistEnv);
      assert.strictEqual(uiShowV1.status, 0, `devcon-ui show failed: ${uiShowV1.stderr}`);
      const shownV1 = JSON.parse(uiShowV1.stdout);
      assert.strictEqual(shownV1.entryId, v1EntryId);
      assert.deepStrictEqual(shownV1.meta, { commit: 'abc123', log: '/workspace/runs/v1.log' });
      assert.strictEqual(shownV1.snapshots.length, 2);

      // Unsave v2 (most recent), keep v1 saved, then publish v3 -> v3 must NOT auto-save
      await httpRequest(`${info.url}/api/history/${v2EntryId}/save`, {
        method: 'PUT',
        headers: { Origin: info.url, 'Content-Type': 'application/json' },
        body: JSON.stringify({ saved: false }),
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.strictEqual(runUi(['plot', snapSvg3, '--id', 'evolving-plot', '--title', 'Plot v3'], baseEnv).status, 0);
      const stateV3 = JSON.parse((await httpRequest(`${info.url}/api/state`)).body.toString('utf8'));
      const cardV3 = stateV3.cards.find((c) => c.id === 'evolving-plot');
      assert.strictEqual(cardV3.snapshotCount, 3);
      assert.strictEqual(cardV3.saved, false, 'v3 should not auto-save because previous latest (v2) was unsaved');
      assert.deepStrictEqual(cardV3.snapshots.map((s) => s.saved), [true, false, false]);

      // Save past snapshot v2 specifically -> only v2 toggles, v3 stays unsaved
      await httpRequest(`${info.url}/api/history/${v2EntryId}/save`, {
        method: 'PUT',
        headers: { Origin: info.url, 'Content-Type': 'application/json' },
        body: JSON.stringify({ saved: true }),
      });
      const stateAfterPastSave = JSON.parse((await httpRequest(`${info.url}/api/state`)).body.toString('utf8'));
      const cardAfterPastSave = stateAfterPastSave.cards.find((c) => c.id === 'evolving-plot');
      assert.deepStrictEqual(cardAfterPastSave.snapshots.map((s) => s.saved), [true, true, false]);
    } finally {
      serverProc.kill('SIGTERM');
      await new Promise((resolve) => serverProc.once('exit', resolve));
    }

    // 5b. Retention policy checks: age pruning + tiered max-bytes pruning (superseded snapshots pruned FIRST, saved EXCLUDED from max-bytes cap!)
    const pruneHistoryDir = path.join(tmpRoot, 'history-prune');
    const pruneEntriesDir = path.join(pruneHistoryDir, 'entries');
    const pruneAssetsDir = path.join(pruneHistoryDir, 'assets');
    fs.mkdirSync(pruneEntriesDir, { recursive: true });
    fs.mkdirSync(pruneAssetsDir, { recursive: true });

    const oldIso = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
    const seriesBOldIso = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString();
    const seriesAV1Iso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const seriesAV2Iso = new Date(Date.now() - 1 * 60 * 60 * 1000).toISOString();
    const bigPayload = 'x'.repeat(3000);
    const hugeSavedPayload = 's'.repeat(12000);

    // Expired unsaved entry (45d old -> pruned by 30d window)
    fs.writeFileSync(path.join(pruneEntriesDir, '1111111111111111.json'), JSON.stringify({
      entryId: '1111111111111111', seriesKey: 'aaaa000000000001', revision: 1, cardId: 'old-unsaved', type: 'cmd', title: 'Old unsaved',
      content: 'echo old', createdAt: oldIso, recordedAt: oldIso, sessionId: 's1', displayName: 'Agent A', saved: false,
    }));
    // Huge expired SAVED entry (12 KiB > 8 KiB cap, 45d old -> MUST be kept AND MUST NOT count against the 8 KiB unsaved cap!)
    fs.writeFileSync(path.join(pruneEntriesDir, '2222222222222222.json'), JSON.stringify({
      entryId: '2222222222222222', seriesKey: 'aaaa000000000002', revision: 1, cardId: 'old-saved', type: 'markdown', title: 'Old huge saved',
      content: hugeSavedPayload, createdAt: oldIso, recordedAt: oldIso, sessionId: 's1', displayName: 'Agent A', saved: true, savedAt: oldIso,
    }));
    // Series B latest snapshot (~3.3 KiB, OLDER than Series A v1, but it is Series B's LATEST snapshot -> survives Tier 1!)
    fs.writeFileSync(path.join(pruneEntriesDir, '3333333333333333.json'), JSON.stringify({
      entryId: '3333333333333333', seriesKey: 'bbbb000000000001', revision: 1, cardId: 'series-b', type: 'markdown', title: 'Series B Latest',
      content: bigPayload, createdAt: seriesBOldIso, recordedAt: seriesBOldIso, sessionId: 's1', displayName: 'Agent A', saved: false,
    }));
    // Series A superseded snapshot v1 (~3.3 KiB, NEWER than Series B, but superseded by A v2 -> pruned FIRST in Tier 1!)
    fs.writeFileSync(path.join(pruneEntriesDir, '4444444444444444.json'), JSON.stringify({
      entryId: '4444444444444444', seriesKey: 'aaaa000000000099', revision: 1, cardId: 'series-a', type: 'markdown', title: 'Series A v1',
      content: bigPayload, createdAt: seriesAV1Iso, recordedAt: seriesAV1Iso, sessionId: 's2', displayName: 'Agent B', saved: false,
    }));
    // Series A latest snapshot v2 (~3.3 KiB -> kept; together with Series B = ~6.6 KiB <= 8 KiB unsaved cap!)
    fs.writeFileSync(path.join(pruneEntriesDir, '5555555555555555.json'), JSON.stringify({
      entryId: '5555555555555555', seriesKey: 'aaaa000000000099', revision: 2, cardId: 'series-a', type: 'markdown', title: 'Series A v2',
      content: bigPayload, createdAt: seriesAV1Iso, updatedAt: seriesAV2Iso, recordedAt: seriesAV2Iso, sessionId: 's2', displayName: 'Agent B', saved: false,
    }));
    // Legacy entry (no seriesKey, no revision) + duplicate snapshot with identical content -> must deduplicate to 1 and preserve saved=true
    fs.writeFileSync(path.join(pruneEntriesDir, '6666666666666666.json'), JSON.stringify({
      entryId: '6666666666666666', cardId: 'dup-card', type: 'cmd', title: 'Same cmd',
      content: 'echo same', createdAt: seriesAV1Iso, recordedAt: seriesAV1Iso, sessionId: 's3', displayName: 'Agent C', saved: true, savedAt: seriesAV1Iso,
    }));
    fs.writeFileSync(path.join(pruneEntriesDir, '7777777777777777.json'), JSON.stringify({
      entryId: '7777777777777777', revision: 2, cardId: 'dup-card', type: 'cmd', title: 'Same cmd',
      content: 'echo same', createdAt: seriesAV1Iso, recordedAt: seriesAV2Iso, sessionId: 's3', displayName: 'Agent C', saved: false,
    }));
    // Orphan asset that should be garbage-collected on startup prune
    fs.writeFileSync(path.join(pruneAssetsDir, 'orphan-123.png'), 'stale');

    const pruneServerProc = spawn(process.execPath, [DASHBOARD_SERVER], {
      env: {
        ...process.env,
        DEVCON_DASHBOARD_HOST: '127.0.0.1',
        DEVCON_DASHBOARD_PORT: '0',
        DEVCON_DASHBOARD_GROUP: 'default',
        DEVCON_COORD_DIR: path.join(tmpRoot, 'coord-empty'),
        DEVCON_DASHBOARD_HISTORY_DIR: pruneHistoryDir,
        DEVCON_DASHBOARD_HISTORY_DAYS: '30',
        DEVCON_DASHBOARD_HISTORY_MAX_BYTES: '8000',
        DEVCON_SSH_REGISTRY: sshRegistryPath,
        DEVCON_DASHBOARD_DISABLE_DOCKER: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const serverInfoFile = path.join(tmpRoot, 'coord-empty', 'dashboard', 'server.json');
      const pruneInfo = await waitForServerInfo(serverInfoFile);
      const prunedHist = JSON.parse((await httpRequest(`${pruneInfo.url}/api/history`)).body.toString('utf8'));
      const keptIds = prunedHist.entries.map((e) => e.entryId).sort();
      const dupEntries = prunedHist.entries.filter((e) => e.cardId === 'dup-card');
      assert.strictEqual(dupEntries.length, 1, 'identical legacy + upgraded snapshots must deduplicate into 1');
      assert.strictEqual(dupEntries[0].saved, true, 'deduplication must preserve saved=true');
      assert.deepStrictEqual(
        keptIds.filter((id) => !dupEntries.some((d) => d.entryId === id)),
        ['2222222222222222', '3333333333333333', '5555555555555555'],
        'huge saved entry must be excluded from unsaved cap, and superseded snapshot (4444...) pruned first while keeping latest snapshots (3333..., 5555...)'
      );
      assert.ok(prunedHist.summary.savedBytes >= 12000, 'savedBytes should reflect huge saved item');
      assert.ok(prunedHist.summary.unsavedBytes <= 8000, 'unsavedBytes should stay within 8 KiB cap');
      assert.strictEqual(fs.existsSync(path.join(pruneAssetsDir, 'orphan-123.png')), false, 'orphan history asset should be removed');
    } finally {
      pruneServerProc.kill('SIGTERM');
      await new Promise((resolve) => pruneServerProc.once('exit', resolve));
    }

    // After clean shutdown, server.json is removed and status is stopped again
    const afterStopRes = runUi(['status'], baseEnv);
    assert.strictEqual(afterStopRes.status, 1, 'status should return 1 after dashboard exits');

    // 6. CLI dry-run integration checks (default 1 GiB max + explicit overrides)
    const defaultDashDryRun = spawnSync(process.execPath, [DIST_CLI, '--dry-run', 'dashboard'], {
      encoding: 'utf8',
      env: { ...process.env, DEVCON_COORD_ROOT: path.join(tmpRoot, 'coord-cli') },
    });
    assert.strictEqual(defaultDashDryRun.status, 0, `default dashboard dry-run failed: ${defaultDashDryRun.stderr}`);
    assert.ok(defaultDashDryRun.stdout.includes('retention: 30d, max: 1024 MiB'), 'default max should be 1024 MiB (1 GiB)');

    const dashDryRun = spawnSync(
      process.execPath,
      [DIST_CLI, '--dry-run', 'dashboard', '--port', '7699', '--group', 'bench', '--history-days', '14', '--history-max-mb', '100'],
      {
        encoding: 'utf8',
        env: { ...process.env, DEVCON_COORD_ROOT: path.join(tmpRoot, 'coord-cli') },
      }
    );
    assert.strictEqual(dashDryRun.status, 0, `dashboard dry-run failed: ${dashDryRun.stderr}`);
    assert.ok(dashDryRun.stdout.includes('http://127.0.0.1:7699'));
    assert.ok(dashDryRun.stdout.includes('Coordination group: bench'));
    assert.ok(dashDryRun.stdout.includes('retention: 14d, max: 100 MiB'));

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
    assert.ok(runDryRun.stdout.includes('/run/devcon/coord/history,readonly'), 'coord/history readonly mount missing');

    console.log('Dashboard tests passed.');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
