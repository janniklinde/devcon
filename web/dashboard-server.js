'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const HOST = process.env.DEVCON_DASHBOARD_HOST || '127.0.0.1';
const PORT = Number(process.env.DEVCON_DASHBOARD_PORT ?? 7695);
const GROUP = process.env.DEVCON_DASHBOARD_GROUP || 'default';
const STATIC_DIR = path.join(__dirname, 'dashboard');
const DISABLE_DOCKER = process.env.DEVCON_DASHBOARD_DISABLE_DOCKER === '1';

function parseNonNegativeIntEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

function resolveHistoryDir() {
  if (process.env.DEVCON_DASHBOARD_HISTORY_DIR && process.env.DEVCON_DASHBOARD_HISTORY_DIR.trim()) {
    return path.resolve(process.env.DEVCON_DASHBOARD_HISTORY_DIR.trim());
  }
  return path.join(os.homedir(), '.local', 'share', 'devcon', 'dashboard-history', GROUP);
}

const HISTORY_RETENTION_DAYS = parseNonNegativeIntEnv('DEVCON_DASHBOARD_HISTORY_DAYS', 30);
const HISTORY_MAX_BYTES = (() => {
  if (process.env.DEVCON_DASHBOARD_HISTORY_MAX_BYTES !== undefined && String(process.env.DEVCON_DASHBOARD_HISTORY_MAX_BYTES).trim() !== '') {
    return parseNonNegativeIntEnv('DEVCON_DASHBOARD_HISTORY_MAX_BYTES', 1024 * 1024 * 1024);
  }
  const mb = parseNonNegativeIntEnv('DEVCON_DASHBOARD_HISTORY_MAX_MB', 1024);
  return mb * 1024 * 1024;
})();

function resolveCoordDir() {
  if (process.env.DEVCON_COORD_DIR && process.env.DEVCON_COORD_DIR.trim()) {
    return path.resolve(process.env.DEVCON_COORD_DIR.trim());
  }
  const configuredRoot = process.env.DEVCON_COORD_ROOT && process.env.DEVCON_COORD_ROOT.trim();
  let root;
  if (configuredRoot) {
    root = path.resolve(configuredRoot);
  } else if (process.env.XDG_RUNTIME_DIR && fs.existsSync(process.env.XDG_RUNTIME_DIR)) {
    root = path.join(path.resolve(process.env.XDG_RUNTIME_DIR), 'devcon', 'coord');
  } else {
    const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
    root = path.join(os.tmpdir(), `devcon-coord-${uid}`);
  }
  return path.join(root, GROUP);
}

const COORD_DIR = resolveCoordDir();
const SESSIONS_DIR = path.join(COORD_DIR, 'sessions');
const STATUS_DIR = path.join(COORD_DIR, 'status');
const BOARD_DIR = path.join(COORD_DIR, 'board');
const BOARD_FILE = path.join(BOARD_DIR, 'messages.jsonl');
const LOCKS_DIR = path.join(COORD_DIR, 'locks');
const UI_DIR = path.join(COORD_DIR, 'ui');
const CARDS_DIR = path.join(UI_DIR, 'cards');
const ASSETS_DIR = path.join(UI_DIR, 'assets');
const NAMES_DIR = path.join(UI_DIR, 'names');
const DASHBOARD_DIR = path.join(COORD_DIR, 'dashboard');
const SERVER_INFO_FILE = path.join(DASHBOARD_DIR, 'server.json');
const HISTORY_DIR = resolveHistoryDir();
const HISTORY_ENTRIES_DIR = path.join(HISTORY_DIR, 'entries');
const HISTORY_ASSETS_DIR = path.join(HISTORY_DIR, 'assets');
const SSH_REGISTRY_FILE = process.env.DEVCON_SSH_REGISTRY
  ? path.resolve(process.env.DEVCON_SSH_REGISTRY)
  : path.join(os.homedir(), '.config', 'devcon', 'ssh.json');

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const sseClients = new Set();
const remoteProbeCache = new Map();
let cachedMetrics = { ts: 0, host: null, containers: [] };
let metricsInFlight = null;
let serverInfo = null;
let heartbeatTimer = null;
let historyPruneTimer = null;
let watchers = [];
let notifyTimer = null;

function ensureDirs() {
  for (const dir of [
    COORD_DIR, SESSIONS_DIR, STATUS_DIR, BOARD_DIR, LOCKS_DIR,
    UI_DIR, CARDS_DIR, ASSETS_DIR, NAMES_DIR, DASHBOARD_DIR,
    HISTORY_DIR, HISTORY_ENTRIES_DIR, HISTORY_ASSETS_DIR,
  ]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

function safeReadJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function isHostPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function execCapture(command, args, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch {}
      resolve({ code: 124, stdout, stderr: stderr || 'Timed out' });
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      if (stdout.length < 256 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: err.message || String(err) });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function readLinuxMemInfo() {
  try {
    const raw = fs.readFileSync('/proc/meminfo', 'utf8');
    const values = {};
    for (const line of raw.split('\n')) {
      const m = /^([A-Za-z0-9_()]+):\s+(\d+)\s+kB/.exec(line);
      if (m) values[m[1]] = Number(m[2]) * 1024;
    }
    if (Number.isFinite(values.MemTotal)) {
      const available = Number.isFinite(values.MemAvailable) ? values.MemAvailable : os.freemem();
      return {
        totalBytes: values.MemTotal,
        availableBytes: available,
        usedBytes: Math.max(0, values.MemTotal - available),
      };
    }
  } catch {
    // non-Linux fallback below
  }
  const totalBytes = os.totalmem();
  const availableBytes = os.freemem();
  return { totalBytes, availableBytes, usedBytes: Math.max(0, totalBytes - availableBytes) };
}

async function collectGpus() {
  const res = await execCapture(
    'nvidia-smi',
    ['--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'],
    2500
  );
  if (res.code !== 0 || !res.stdout.trim()) return [];
  const gpus = [];
  for (const line of res.stdout.trim().split('\n')) {
    const parts = line.split(',').map((s) => s.trim());
    if (parts.length < 6) continue;
    gpus.push({
      index: Number(parts[0]),
      name: parts[1],
      utilizationPct: Number(parts[2]),
      memoryUsedMiB: Number(parts[3]),
      memoryTotalMiB: Number(parts[4]),
      temperatureC: Number(parts[5]),
    });
  }
  return gpus;
}

function parseDockerLabels(raw) {
  const out = {};
  if (!raw || typeof raw !== 'string') return out;
  for (const entry of raw.split(',')) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    out[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return out;
}

async function collectContainers() {
  if (DISABLE_DOCKER) return [];
  const psRes = await execCapture('docker', ['ps', '--format', '{{json .}}'], 3000);
  if (psRes.code !== 0 || !psRes.stdout.trim()) return [];

  const containers = [];
  for (const line of psRes.stdout.trim().split('\n')) {
    if (!line.trim()) continue;
    try {
      const item = JSON.parse(line);
      const labels = parseDockerLabels(item.Labels || '');
      const isDevcon = labels['devcon.managed'] === '1'
        || String(item.Image || '').startsWith('devcon:')
        || String(item.Names || '').startsWith('devcon-');
      if (!isDevcon) continue;
      containers.push({
        id: item.ID,
        name: item.Names,
        image: item.Image,
        status: item.Status,
        runningFor: item.RunningFor,
        sessionId: labels['devcon.session'] || null,
        group: labels['devcon.group'] || null,
        tool: labels['devcon.tool'] || null,
        workspace: labels['devcon.workspace'] || null,
        cpuPct: null,
        memUsage: null,
        memPct: null,
        pids: null,
      });
    } catch {
      // ignore malformed line
    }
  }
  if (containers.length === 0) return [];

  const statsRes = await execCapture(
    'docker',
    ['stats', '--no-stream', '--format', '{{json .}}', ...containers.map((c) => c.id)],
    4000
  );
  if (statsRes.code === 0 && statsRes.stdout.trim()) {
    const byId = new Map();
    for (const line of statsRes.stdout.trim().split('\n')) {
      if (!line.trim()) continue;
      try {
        const s = JSON.parse(line);
        byId.set(s.ID, s);
      } catch {
        // ignore
      }
    }
    for (const c of containers) {
      const s = byId.get(c.id);
      if (!s) continue;
      c.cpuPct = s.CPUPerc || null;
      c.memUsage = s.MemUsage || null;
      c.memPct = s.MemPerc || null;
      c.pids = s.PIDs || null;
    }
  }
  return containers;
}

async function collectLiveMetrics(force = false) {
  const now = Date.now();
  if (!force && cachedMetrics.host && (now - cachedMetrics.ts) < 3000) {
    return cachedMetrics;
  }
  if (metricsInFlight) return metricsInFlight;
  metricsInFlight = (async () => {
    try {
      const [gpus, containers] = await Promise.all([collectGpus(), collectContainers()]);
      const mem = readLinuxMemInfo();
      const host = {
        hostname: os.hostname(),
        cpus: os.cpus().length,
        loadavg: os.loadavg().map((n) => Number(n.toFixed(2))),
        uptimeSec: Math.floor(os.uptime()),
        memory: mem,
        gpus,
      };
      cachedMetrics = { ts: Date.now(), host, containers };
      return cachedMetrics;
    } finally {
      metricsInFlight = null;
    }
  })();
  return metricsInFlight;
}

function readSessionNames() {
  const map = new Map();
  if (!fs.existsSync(NAMES_DIR)) return map;
  for (const name of fs.readdirSync(NAMES_DIR)) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const data = safeReadJson(path.join(NAMES_DIR, name));
    if (!data || typeof data.sessionId !== 'string' || typeof data.name !== 'string') continue;
    const trimmed = data.name.trim();
    if (!trimmed) continue;
    map.set(data.sessionId, data);
  }
  return map;
}

function normalizeDisplayName(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length > 80 ? `${cleaned.slice(0, 79).trimEnd()}…` : cleaned;
}

function setUserSessionName(sessionId, rawName) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(sessionId)) {
    throw new Error('Invalid session ID');
  }
  const filePath = path.join(NAMES_DIR, `${sessionId}.json`);
  const cleaned = normalizeDisplayName(rawName);
  if (!cleaned) {
    try { fs.rmSync(filePath, { force: true }); } catch {}
    updateHistoryDisplayNamesForSession(sessionId, null);
    return null;
  }
  const record = {
    sessionId,
    name: cleaned,
    setBy: 'user',
    updatedAt: new Date().toISOString(),
  };
  atomicWriteJson(filePath, record);
  updateHistoryDisplayNamesForSession(sessionId, cleaned);
  return record;
}

function resolveDisplayName(sessionId, meta, sessionNames) {
  const custom = sessionNames.get(sessionId);
  if (custom && custom.setBy === 'user' && custom.name) return custom.name;
  if (meta && meta.label) return meta.label;
  if (custom && custom.name) return custom.name;
  if (meta && meta.sessionName) return meta.sessionName;
  const fallback = [meta && meta.workspace, meta && meta.tool].filter(Boolean).join(' · ');
  return fallback || sessionId || 'unknown';
}

function readCoordState(sessionNames) {
  const sessions = [];
  const activeIds = new Set();
  const sessionMeta = new Map();
  if (fs.existsSync(SESSIONS_DIR)) {
    for (const name of fs.readdirSync(SESSIONS_DIR)) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const data = safeReadJson(path.join(SESSIONS_DIR, name));
      if (!data || typeof data.sessionId !== 'string') continue;
      if (Number.isInteger(data.hostPid) && !isHostPidAlive(data.hostPid)) continue;
      sessions.push(data);
      activeIds.add(data.sessionId);
      sessionMeta.set(data.sessionId, data);
    }
  }
  sessions.sort((a, b) => String(a.startedAt || '').localeCompare(String(b.startedAt || '')));

  const statuses = new Map();
  if (fs.existsSync(STATUS_DIR)) {
    for (const name of fs.readdirSync(STATUS_DIR)) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const data = safeReadJson(path.join(STATUS_DIR, name));
      if (!data || typeof data.sessionId !== 'string') continue;
      if (!activeIds.has(data.sessionId)) continue;
      statuses.set(data.sessionId, data);
    }
  }

  const locks = [];
  if (fs.existsSync(LOCKS_DIR)) {
    const now = Date.now();
    for (const name of fs.readdirSync(LOCKS_DIR)) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const lock = safeReadJson(path.join(LOCKS_DIR, name));
      if (!lock || typeof lock.resource !== 'string') continue;
      const exp = Date.parse(lock.expiresAt);
      if (!Number.isFinite(exp) || exp <= now) continue;
      if (lock.ownerSessionId !== 'host' && !activeIds.has(lock.ownerSessionId)) continue;
      const ownerMeta = sessionMeta.get(lock.ownerSessionId) || { label: lock.ownerLabel, tool: lock.ownerTool, workspace: lock.ownerWorkspace };
      locks.push({
        ...lock,
        ownerDisplayName: resolveDisplayName(lock.ownerSessionId, ownerMeta, sessionNames),
      });
    }
  }
  locks.sort((a, b) => String(a.resource).localeCompare(String(b.resource)));

  const board = [];
  if (fs.existsSync(BOARD_FILE)) {
    try {
      const lines = fs.readFileSync(BOARD_FILE, 'utf8').split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg && typeof msg.text === 'string') {
            const msgMeta = sessionMeta.get(msg.sessionId) || { label: msg.label, tool: msg.tool, workspace: msg.workspace };
            board.push({
              ...msg,
              displayName: resolveDisplayName(msg.sessionId, msgMeta, sessionNames),
            });
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  const enrichedSessions = sessions.map((s) => {
    const custom = sessionNames.get(s.sessionId);
    return {
      ...s,
      displayName: resolveDisplayName(s.sessionId, s, sessionNames),
      nameSource: custom ? custom.setBy : (s.label ? 'label' : 'fallback'),
      status: statuses.get(s.sessionId) || null,
      locks: locks.filter((l) => l.ownerSessionId === s.sessionId),
    };
  });

  return {
    sessions: enrichedSessions,
    sessionMeta,
    locks,
    board: board.slice(-30).reverse(),
  };
}

function computeSeriesKey(card) {
  const cardId = card.cardId || card.id || '';
  const key = `${card.sessionId || 'unknown'}\0${cardId}\0${card.createdAt || ''}`;
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
}

function computeContentFingerprint(card) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([
      card.type || '',
      card.title || '',
      card.note || '',
      card.target || '',
      card.content || '',
      card.asset || '',
      card.originalName || '',
      card.height || null,
      card.meta !== undefined ? card.meta : null,
      card.createdAt || '',
      card.updatedAt || '',
      card.tool || '',
      card.workspace || '',
    ]))
    .digest('hex');
}

function computeSnapshotEntryId(seriesKey, contentFingerprint) {
  return crypto.createHash('sha256').update(`${seriesKey}\0${contentFingerprint}`).digest('hex').slice(0, 16);
}

function computeHistoryEntryId(card) {
  const seriesKey = computeSeriesKey(card);
  return computeSnapshotEntryId(seriesKey, computeContentFingerprint(card));
}

function historyEntryTimestamp(entry) {
  return String(entry.updatedAt || entry.createdAt || entry.recordedAt || '');
}

function compareSnapshotsAsc(a, b) {
  const tsCmp = historyEntryTimestamp(a).localeCompare(historyEntryTimestamp(b));
  if (tsCmp !== 0) return tsCmp;
  const ra = Number.isInteger(a.revision) && a.revision > 0 ? a.revision : 0;
  const rb = Number.isInteger(b.revision) && b.revision > 0 ? b.revision : 0;
  if (ra !== rb) return ra - rb;
  const recCmp = String(a.recordedAt || '').localeCompare(String(b.recordedAt || ''));
  if (recCmp !== 0) return recCmp;
  return String(a.entryId).localeCompare(String(b.entryId));
}

function buildSeriesIndex(entries) {
  const bySeries = new Map();
  for (const entry of entries) {
    const sk = entry.seriesKey || computeSeriesKey(entry);
    if (!bySeries.has(sk)) bySeries.set(sk, []);
    bySeries.get(sk).push(entry);
  }
  for (const list of bySeries.values()) {
    list.sort(compareSnapshotsAsc);
  }
  return bySeries;
}

function summarizeSeriesSnapshots(snapshots) {
  return snapshots.map((s, idx) => ({
    entryId: s.entryId,
    revision: Number.isInteger(s.revision) && s.revision > 0 ? s.revision : idx + 1,
    index: idx + 1,
    timestamp: historyEntryTimestamp(s),
    saved: Boolean(s.saved),
    title: s.title || null,
    sizeBytes: s.sizeBytes || 0,
    asset: s.asset || null,
    type: s.type,
  }));
}

function readCards(sessionNames, sessionMeta, historyEntries) {
  if (!fs.existsSync(CARDS_DIR)) return [];
  const entries = Array.isArray(historyEntries) ? historyEntries : [];
  const historyById = new Map(entries.map((e) => [e.entryId, e]));
  const seriesIndex = buildSeriesIndex(entries);
  const cards = [];
  for (const name of fs.readdirSync(CARDS_DIR)) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const data = safeReadJson(path.join(CARDS_DIR, name));
    if (!data || typeof data.id !== 'string' || typeof data.type !== 'string') continue;
    const meta = (sessionMeta && sessionMeta.get(data.sessionId)) || data;
    const seriesKey = computeSeriesKey(data);
    const historyEntryId = computeHistoryEntryId(data);
    const seriesSnaps = seriesIndex.get(seriesKey) || [];
    const histEntry = historyById.get(historyEntryId) || seriesSnaps[seriesSnaps.length - 1] || null;
    const snapshots = summarizeSeriesSnapshots(seriesSnaps);
    cards.push({
      ...data,
      displayName: resolveDisplayName(data.sessionId, { ...meta, sessionName: data.sessionName }, sessionNames || new Map()),
      seriesKey,
      historyEntryId: histEntry ? histEntry.entryId : historyEntryId,
      saved: Boolean(histEntry && histEntry.saved),
      savedAt: (histEntry && histEntry.savedAt) || null,
      revision: (histEntry && histEntry.revision) || snapshots.length || 1,
      snapshotCount: snapshots.length || 1,
      snapshots,
    });
  }
  cards.sort((a, b) => {
    const ta = String(a.updatedAt || a.createdAt || '');
    const tb = String(b.updatedAt || b.createdAt || '');
    return tb.localeCompare(ta) || String(b.id).localeCompare(String(a.id));
  });
  return cards;
}

function getFileSizeSafe(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function atomicCopyFile(src, dst) {
  const dir = path.dirname(dst);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.copyFileSync(src, tmp);
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, dst);
}

function readAllHistoryEntries() {
  if (!fs.existsSync(HISTORY_ENTRIES_DIR)) return [];
  const entries = [];
  for (const name of fs.readdirSync(HISTORY_ENTRIES_DIR)) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const entryPath = path.join(HISTORY_ENTRIES_DIR, name);
    const data = safeReadJson(entryPath);
    if (!data || typeof data.entryId !== 'string' || typeof data.type !== 'string') continue;
    const jsonSize = getFileSizeSafe(entryPath);
    const assetSize = data.asset && /^[A-Za-z0-9._-]+$/.test(data.asset)
      ? getFileSizeSafe(path.join(HISTORY_ASSETS_DIR, data.asset))
      : 0;
    const seriesKey = data.seriesKey || computeSeriesKey(data);
    entries.push({
      ...data,
      seriesKey,
      saved: Boolean(data.saved),
      savedAt: data.savedAt || null,
      sizeBytes: jsonSize + assetSize,
    });
  }
  entries.sort((a, b) => (
    historyEntryTimestamp(b).localeCompare(historyEntryTimestamp(a))
    || (Number(b.revision || 0) - Number(a.revision || 0))
    || String(b.entryId).localeCompare(String(a.entryId))
  ));
  return entries;
}

function cleanupOrphanHistoryAssets(remainingEntries) {
  if (!fs.existsSync(HISTORY_ASSETS_DIR)) return;
  const referenced = new Set();
  for (const entry of remainingEntries) {
    if (entry.asset && /^[A-Za-z0-9._-]+$/.test(entry.asset)) {
      referenced.add(entry.asset);
    }
  }
  for (const name of fs.readdirSync(HISTORY_ASSETS_DIR)) {
    if (name.startsWith('.')) continue;
    if (!referenced.has(name)) {
      try { fs.rmSync(path.join(HISTORY_ASSETS_DIR, name), { force: true }); } catch {}
    }
  }
}

function pruneHistory() {
  const entries = readAllHistoryEntries();
  if (entries.length === 0) {
    cleanupOrphanHistoryAssets([]);
    return { removed: 0 };
  }

  const nowMs = Date.now();
  const cutoffMs = HISTORY_RETENTION_DAYS > 0
    ? nowMs - (HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000)
    : null;

  const toDelete = new Set();
  const kept = [];

  // Tier 0: Age-based expiration (saved snapshots are exempt)
  for (const entry of entries) {
    if (!entry.saved && cutoffMs !== null) {
      const tsMs = Date.parse(historyEntryTimestamp(entry));
      if (Number.isFinite(tsMs) && tsMs < cutoffMs) {
        toDelete.add(entry.entryId);
        continue;
      }
    }
    kept.push(entry);
  }

  if (HISTORY_MAX_BYTES > 0) {
    // Saved items are excluded from the max-size budget; only unsaved snapshots count toward HISTORY_MAX_BYTES.
    let unsavedBytes = kept.reduce((acc, e) => acc + (e.saved ? 0 : (e.sizeBytes || 0)), 0);
    if (unsavedBytes > HISTORY_MAX_BYTES) {
      const seriesIndex = buildSeriesIndex(kept);
      const latestBySeries = new Map();
      for (const [sk, list] of seriesIndex.entries()) {
        if (list.length > 0) {
          latestBySeries.set(sk, list[list.length - 1].entryId);
        }
      }

      // Tier 1: Prune older superseded (non-latest) unsaved snapshots FIRST (oldest first)
      for (let i = kept.length - 1; i >= 0 && unsavedBytes > HISTORY_MAX_BYTES; i -= 1) {
        const candidate = kept[i];
        if (candidate.saved || toDelete.has(candidate.entryId)) continue;
        if (latestBySeries.get(candidate.seriesKey) === candidate.entryId) continue;
        toDelete.add(candidate.entryId);
        unsavedBytes -= (candidate.sizeBytes || 0);
      }

      // Tier 2: If still over budget, prune oldest remaining unsaved latest snapshots
      for (let i = kept.length - 1; i >= 0 && unsavedBytes > HISTORY_MAX_BYTES; i -= 1) {
        const candidate = kept[i];
        if (candidate.saved || toDelete.has(candidate.entryId)) continue;
        toDelete.add(candidate.entryId);
        unsavedBytes -= (candidate.sizeBytes || 0);
      }
    }
  }

  if (toDelete.size > 0) {
    for (const entryId of toDelete) {
      try { fs.rmSync(path.join(HISTORY_ENTRIES_DIR, `${entryId}.json`), { force: true }); } catch {}
    }
  }

  const remaining = kept.filter((e) => !toDelete.has(e.entryId));
  cleanupOrphanHistoryAssets(remaining);
  return { removed: toDelete.size };
}

function deduplicateHistorySnapshots() {
  const entries = readAllHistoryEntries();
  if (entries.length === 0) return false;
  const seriesIndex = buildSeriesIndex(entries);
  let changed = false;

  for (const [seriesKey, list] of seriesIndex.entries()) {
    const byFp = new Map();
    const unique = [];
    for (const entry of list) {
      const fp = computeContentFingerprint(entry);
      const prev = byFp.get(fp);
      if (!prev) {
        byFp.set(fp, entry);
        unique.push({ entry, fp });
      } else {
        // Merge duplicate snapshot (e.g. from legacy entryId format upgrade)
        const canonicalId = computeSnapshotEntryId(seriesKey, fp);
        const keep = entry.entryId === canonicalId ? entry : prev;
        const drop = keep === entry ? prev : entry;
        const mergedSaved = Boolean(prev.saved || entry.saved);
        const mergedSavedAt = keep.savedAt || drop.savedAt || null;
        const mergedRecordedAt = [prev.recordedAt, entry.recordedAt].filter(Boolean).sort()[0] || keep.recordedAt;
        const merged = {
          ...keep,
          seriesKey,
          saved: mergedSaved,
          savedAt: mergedSaved ? mergedSavedAt : null,
          recordedAt: mergedRecordedAt,
          fingerprint: fp,
        };
        delete merged.sizeBytes;
        atomicWriteJson(path.join(HISTORY_ENTRIES_DIR, `${merged.entryId}.json`), merged);
        try { fs.rmSync(path.join(HISTORY_ENTRIES_DIR, `${drop.entryId}.json`), { force: true }); } catch {}
        byFp.set(fp, merged);
        const idx = unique.findIndex((u) => u.fp === fp);
        if (idx >= 0) unique[idx] = { entry: merged, fp };
        changed = true;
      }
    }
    // Normalize revision numbers if duplicates were removed or legacy entries lacked revision
    unique.forEach((u, idx) => {
      const expectedRev = idx + 1;
      if (changed && u.entry.revision !== expectedRev) {
        const updated = { ...u.entry, seriesKey, revision: expectedRev };
        delete updated.sizeBytes;
        atomicWriteJson(path.join(HISTORY_ENTRIES_DIR, `${updated.entryId}.json`), updated);
      }
    });
  }
  return changed;
}

function syncCardsToHistory(sessionNamesArg, sessionMetaArg) {
  if (!fs.existsSync(CARDS_DIR)) return false;
  const sessionNames = sessionNamesArg || readSessionNames();
  const sessionMeta = sessionMetaArg || readCoordState(sessionNames).sessionMeta;
  const existingEntries = readAllHistoryEntries();
  const seriesIndex = buildSeriesIndex(existingEntries);
  let changed = false;

  for (const name of fs.readdirSync(CARDS_DIR)) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const card = safeReadJson(path.join(CARDS_DIR, name));
    if (!card || typeof card.id !== 'string' || typeof card.type !== 'string') continue;

    const seriesKey = computeSeriesKey(card);
    const contentFingerprint = computeContentFingerprint(card);
    const entryId = computeSnapshotEntryId(seriesKey, contentFingerprint);
    const entryPath = path.join(HISTORY_ENTRIES_DIR, `${entryId}.json`);
    const existing = safeReadJson(entryPath);
    const meta = (sessionMeta && sessionMeta.get(card.sessionId)) || card;
    const displayName = resolveDisplayName(card.sessionId, { ...meta, sessionName: card.sessionName }, sessionNames);

    if (card.asset && /^[A-Za-z0-9._-]+$/.test(card.asset)) {
      const srcAsset = path.join(ASSETS_DIR, card.asset);
      const dstAsset = path.join(HISTORY_ASSETS_DIR, card.asset);
      if (!fs.existsSync(dstAsset) && fs.existsSync(srcAsset)) {
        try {
          atomicCopyFile(srcAsset, dstAsset);
          changed = true;
        } catch {
          // ignore transient copy error
        }
      }
    }

    if (existing) {
      // Immutable snapshot already exists; only sync displayName if session was renamed
      if (existing.displayName !== displayName || !existing.seriesKey) {
        existing.displayName = displayName;
        existing.seriesKey = existing.seriesKey || seriesKey;
        atomicWriteJson(entryPath, existing);
        changed = true;
      }
      continue;
    }

    // Check if an existing snapshot in this series already has the exact same content (e.g. legacy entryId)
    const seriesList = seriesIndex.get(seriesKey) || [];
    const identicalLegacy = seriesList.find((e) => computeContentFingerprint(e) === contentFingerprint);
    if (identicalLegacy) {
      const legacyPath = path.join(HISTORY_ENTRIES_DIR, `${identicalLegacy.entryId}.json`);
      const legacyRecord = safeReadJson(legacyPath);
      if (legacyRecord && (legacyRecord.displayName !== displayName || !legacyRecord.seriesKey)) {
        legacyRecord.displayName = displayName;
        legacyRecord.seriesKey = seriesKey;
        atomicWriteJson(legacyPath, legacyRecord);
        changed = true;
      }
      continue;
    }

    // Create a brand-new immutable snapshot for this revision.
    // If the previous most recent snapshot in this series is saved, auto-save the new snapshot as well.
    const prevLatest = seriesList.length > 0 ? seriesList[seriesList.length - 1] : null;
    const nextRevision = prevLatest
      ? (Number.isInteger(prevLatest.revision) && prevLatest.revision > 0 ? prevLatest.revision : seriesList.length) + 1
      : 1;
    const inheritSaved = Boolean(prevLatest && prevLatest.saved);

    const now = new Date().toISOString();
    const record = {
      entryId,
      seriesKey,
      revision: nextRevision,
      cardId: card.id,
      type: card.type,
      title: card.title || undefined,
      note: card.note || undefined,
      target: card.target || undefined,
      content: card.content !== undefined ? card.content : undefined,
      asset: card.asset || undefined,
      mimeType: card.mimeType || undefined,
      bytes: card.bytes !== undefined ? card.bytes : undefined,
      originalName: card.originalName || undefined,
      height: card.height !== undefined ? card.height : undefined,
      meta: card.meta !== undefined ? card.meta : undefined,
      createdAt: card.createdAt || now,
      updatedAt: card.updatedAt || undefined,
      recordedAt: now,
      sessionId: card.sessionId || 'unknown',
      sessionName: card.sessionName || undefined,
      displayName,
      tool: card.tool || undefined,
      workspace: card.workspace || undefined,
      label: card.label || undefined,
      group: card.group || GROUP,
      saved: inheritSaved,
      savedAt: inheritSaved ? now : null,
      fingerprint: contentFingerprint,
    };
    for (const k of Object.keys(record)) {
      if (record[k] === undefined) delete record[k];
    }
    atomicWriteJson(entryPath, record);
    seriesList.push(record);
    seriesIndex.set(seriesKey, seriesList);
    changed = true;
  }

  if (changed) {
    pruneHistory();
  }
  return changed;
}

function updateHistoryDisplayNamesForSession(sessionId, newName) {
  if (!fs.existsSync(HISTORY_ENTRIES_DIR)) return;
  const sessionNames = readSessionNames();
  const { sessionMeta } = readCoordState(sessionNames);
  for (const name of fs.readdirSync(HISTORY_ENTRIES_DIR)) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const entryPath = path.join(HISTORY_ENTRIES_DIR, name);
    const entry = safeReadJson(entryPath);
    if (!entry || entry.sessionId !== sessionId) continue;
    const meta = sessionMeta.get(sessionId) || entry;
    const nextDisplayName = newName || resolveDisplayName(sessionId, { ...meta, sessionName: entry.sessionName }, sessionNames);
    if (entry.displayName === nextDisplayName) continue;
    entry.displayName = nextDisplayName;
    atomicWriteJson(entryPath, entry);
  }
}

function buildHistorySummary(entries) {
  let savedEntries = 0;
  let totalBytes = 0;
  let savedBytes = 0;
  let unsavedBytes = 0;
  for (const e of entries) {
    const sz = e.sizeBytes || 0;
    totalBytes += sz;
    if (e.saved) {
      savedEntries += 1;
      savedBytes += sz;
    } else {
      unsavedBytes += sz;
    }
  }
  return {
    totalEntries: entries.length,
    savedEntries,
    totalBytes,
    savedBytes,
    unsavedBytes,
    maxBytes: HISTORY_MAX_BYTES,
    retentionDays: HISTORY_RETENTION_DAYS,
    historyDir: HISTORY_DIR,
  };
}

function isValidHistoryEntryId(id) {
  return typeof id === 'string' && /^[a-f0-9]{16}$/.test(id);
}

function setHistoryEntrySaved(entryId, saved) {
  if (!isValidHistoryEntryId(entryId)) return null;
  const entryPath = path.join(HISTORY_ENTRIES_DIR, `${entryId}.json`);
  const entry = safeReadJson(entryPath);
  if (!entry) return null;
  entry.saved = Boolean(saved);
  entry.savedAt = entry.saved ? new Date().toISOString() : null;
  atomicWriteJson(entryPath, entry);
  if (!entry.saved) {
    pruneHistory();
  }
  return entry;
}

function deleteHistoryEntry(entryId) {
  if (!isValidHistoryEntryId(entryId)) return false;
  const entryPath = path.join(HISTORY_ENTRIES_DIR, `${entryId}.json`);
  if (!fs.existsSync(entryPath)) return false;
  try { fs.rmSync(entryPath, { force: true }); } catch {}
  cleanupOrphanHistoryAssets(readAllHistoryEntries());
  return true;
}

function clearHistoryEntries(includeSaved = false) {
  const entries = readAllHistoryEntries();
  let removed = 0;
  for (const entry of entries) {
    if (!includeSaved && entry.saved) continue;
    try {
      fs.rmSync(path.join(HISTORY_ENTRIES_DIR, `${entry.entryId}.json`), { force: true });
      removed += 1;
    } catch {}
  }
  cleanupOrphanHistoryAssets(readAllHistoryEntries());
  return removed;
}

function sanitizeFilenameSlug(raw, fallback) {
  const cleaned = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 72);
  return cleaned || fallback;
}

function buildDownloadMeta(item) {
  const datePrefix = String(item.updatedAt || item.createdAt || item.recordedAt || new Date().toISOString()).slice(0, 10);
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(datePrefix) ? datePrefix : 'item';
  const baseLabel = item.title || item.cardId || item.id || item.entryId || 'card';

  if (item.type === 'plot' && item.asset) {
    const ext = path.extname(item.asset).toLowerCase() || '.png';
    const rawName = item.title
      ? `${safeDate}-${sanitizeFilenameSlug(item.title, 'plot')}${ext}`
      : (item.originalName
        ? `${safeDate}-${sanitizeFilenameSlug(path.basename(item.originalName, path.extname(item.originalName)), 'plot')}${ext}`
        : `${safeDate}-${sanitizeFilenameSlug(baseLabel, 'plot')}${ext}`);
    return {
      filename: rawName,
      contentType: item.mimeType || CONTENT_TYPES[ext] || 'application/octet-stream',
      isAsset: true,
    };
  }
  if (item.type === 'html') {
    return {
      filename: `${safeDate}-${sanitizeFilenameSlug(baseLabel, 'widget')}.html`,
      contentType: 'text/html; charset=utf-8',
      isAsset: false,
    };
  }
  if (item.type === 'markdown') {
    return {
      filename: `${safeDate}-${sanitizeFilenameSlug(baseLabel, 'note')}.md`,
      contentType: 'text/markdown; charset=utf-8',
      isAsset: false,
    };
  }
  return {
    filename: `${safeDate}-${sanitizeFilenameSlug(baseLabel, 'command')}.sh`,
    contentType: 'text/plain; charset=utf-8',
    isAsset: false,
  };
}

function sendItemDownload(res, item, assetDir) {
  const meta = buildDownloadMeta(item);
  const commonHeaders = {
    'Content-Type': meta.contentType,
    'Content-Disposition': `attachment; filename="${meta.filename}"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
  if (meta.isAsset) {
    const safeAsset = path.basename(String(item.asset || ''));
    if (!/^[A-Za-z0-9._-]+$/.test(safeAsset)) {
      sendJson(res, 404, { error: 'Asset not found' });
      return;
    }
    const assetPath = path.join(assetDir, safeAsset);
    if (!fs.existsSync(assetPath)) {
      sendJson(res, 404, { error: 'Asset file missing' });
      return;
    }
    res.writeHead(200, {
      ...commonHeaders,
      'Content-Length': getFileSizeSafe(assetPath),
    });
    fs.createReadStream(assetPath).pipe(res);
    return;
  }
  const content = String(item.content || '');
  const body = content.endsWith('\n') ? content : `${content}\n`;
  res.writeHead(200, {
    ...commonHeaders,
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

function removeCardById(id) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(id)) return false;
  syncCardsToHistory();
  const cardPath = path.join(CARDS_DIR, `${id}.json`);
  const card = safeReadJson(cardPath);
  if (!card) return false;
  try { fs.rmSync(cardPath, { force: true }); } catch {}
  if (card.asset && /^[A-Za-z0-9._-]+$/.test(card.asset)) {
    try { fs.rmSync(path.join(ASSETS_DIR, card.asset), { force: true }); } catch {}
  }
  return true;
}

function clearCards(filterType) {
  syncCardsToHistory();
  const cards = readCards();
  let removed = 0;
  for (const card of cards) {
    if (filterType && card.type !== filterType) continue;
    if (removeCardById(card.id)) removed += 1;
  }
  return removed;
}

function readSshProfiles() {
  const registry = safeReadJson(SSH_REGISTRY_FILE);
  if (!registry || !registry.profiles || typeof registry.profiles !== 'object') return [];
  return Object.values(registry.profiles)
    .filter((p) => p && typeof p.name === 'string')
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((p) => ({
      name: p.name,
      hostName: p.hostName,
      user: p.user,
      port: p.port || 22,
      proxyJump: p.proxyJump || null,
      sandbox: p.sandbox ? {
        image: p.sandbox.image,
        cgroup: Boolean(p.sandbox.cgroup),
        gpu: Boolean(p.sandbox.gpu),
        memory: p.sandbox.memory || null,
        cpus: p.sandbox.cpus || null,
        shmSize: p.sandbox.shmSize || null,
        mounts: Array.isArray(p.sandbox.mounts) ? p.sandbox.mounts : [],
      } : null,
      probe: remoteProbeCache.get(p.name) || null,
    }));
}

function buildSshBaseArgs(profile, knownHostsPath) {
  const args = [
    '-i', profile.keyPath,
    '-o', 'IdentitiesOnly=yes',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=5',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${knownHostsPath}`,
  ];
  if (profile.proxyJump) {
    args.push('-J', profile.proxyJump);
  }
  if (profile.port && profile.port !== 22) {
    args.push('-p', String(profile.port));
  }
  args.push(`${profile.user}@${profile.hostName}`);
  return args;
}

function parseRemoteProbeOutput(raw) {
  const sections = {};
  let current = null;
  for (const line of String(raw || '').split('\n')) {
    const m = /^===DEVCON_PROBE:([A-Z_]+)===$/.exec(line.trim());
    if (m) {
      current = m[1];
      sections[current] = [];
      continue;
    }
    if (current) sections[current].push(line);
  }
  const uptime = (sections.UPTIME || []).join('\n').trim();
  const memRaw = (sections.MEM || []).join('\n');
  let memory = null;
  const memValues = {};
  for (const line of memRaw.split('\n')) {
    const m = /^([A-Za-z0-9_()]+):\s+(\d+)\s+kB/.exec(line);
    if (m) memValues[m[1]] = Number(m[2]) * 1024;
  }
  if (Number.isFinite(memValues.MemTotal)) {
    const avail = Number.isFinite(memValues.MemAvailable) ? memValues.MemAvailable : (memValues.MemFree || 0);
    memory = {
      totalBytes: memValues.MemTotal,
      availableBytes: avail,
      usedBytes: Math.max(0, memValues.MemTotal - avail),
    };
  }
  const disk = (sections.DISK || []).join('\n').trim();
  const loadavgRaw = (sections.LOAD || []).join(' ').trim();
  const loadParts = loadavgRaw.split(/\s+/).slice(0, 3).map(Number).filter(Number.isFinite);
  const cpus = Number((sections.CPUS || []).join('').trim()) || null;
  let locks = [];
  const locksText = (sections.LOCKS || []).join('\n').trim();
  if (locksText) {
    try {
      const parsed = JSON.parse(locksText);
      if (Array.isArray(parsed)) locks = parsed;
    } catch {
      // ignore
    }
  }
  return {
    uptime,
    cpus,
    loadavg: loadParts.length === 3 ? loadParts : null,
    memory,
    disk,
    locks,
  };
}

async function probeRemoteProfile(profile) {
  const checkedAt = new Date().toISOString();
  if (!profile.keyPath || !fs.existsSync(profile.keyPath)) {
    const result = { ok: false, checkedAt, error: 'Dedicated Devcon SSH key missing.' };
    remoteProbeCache.set(profile.name, result);
    return result;
  }
  if (!Array.isArray(profile.knownHosts) || profile.knownHosts.length === 0) {
    const result = { ok: false, checkedAt, error: 'No pinned host keys in profile.' };
    remoteProbeCache.set(profile.name, result);
    return result;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcon-dash-ssh-'));
  const knownHostsPath = path.join(tmpDir, 'known_hosts');
  try {
    fs.writeFileSync(knownHostsPath, `${profile.knownHosts.join('\n')}\n`, { mode: 0o600 });
    const probeScript = [
      'echo "===DEVCON_PROBE:UPTIME==="; (uptime 2>/dev/null || true)',
      'echo "===DEVCON_PROBE:LOAD==="; (cat /proc/loadavg 2>/dev/null || true)',
      'echo "===DEVCON_PROBE:CPUS==="; (nproc 2>/dev/null || true)',
      'echo "===DEVCON_PROBE:MEM==="; (cat /proc/meminfo 2>/dev/null | head -n 5 || true)',
      'echo "===DEVCON_PROBE:DISK==="; (df -h /workspace 2>/dev/null | tail -n 1 || true)',
      'echo "===DEVCON_PROBE:LOCKS==="; (command -v devcon-coord >/dev/null 2>&1 && devcon-coord locks --json 2>/dev/null || echo "[]")',
    ].join('; ');

    const baseArgs = buildSshBaseArgs(profile, knownHostsPath);
    const tasks = [execCapture('ssh', [...baseArgs, probeScript], 12000)];
    if (profile.sandbox && profile.sandbox.cgroup) {
      tasks.push(execCapture('ssh', [...baseArgs, '@bg status'], 10000));
    }
    const [mainRes, bgRes] = await Promise.all(tasks);
    if (mainRes.code !== 0) {
      const errText = (mainRes.stderr || mainRes.stdout || `SSH exited with code ${mainRes.code}`).trim().split('\n')[0];
      const result = { ok: false, checkedAt, error: errText };
      remoteProbeCache.set(profile.name, result);
      return result;
    }
    const parsed = parseRemoteProbeOutput(mainRes.stdout);
    const bgStatus = bgRes && bgRes.code === 0 ? bgRes.stdout.trim() : null;
    const result = {
      ok: true,
      checkedAt,
      ...parsed,
      bgStatus,
    };
    remoteProbeCache.set(profile.name, result);
    return result;
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

async function refreshRemotes(targetName) {
  const registry = safeReadJson(SSH_REGISTRY_FILE);
  if (!registry || !registry.profiles) return {};
  const list = Object.values(registry.profiles).filter((p) => p && typeof p.name === 'string');
  const selected = targetName ? list.filter((p) => p.name === targetName) : list;
  const results = {};
  await Promise.all(selected.map(async (profile) => {
    results[profile.name] = await probeRemoteProfile(profile);
  }));
  return results;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}

function isSameOriginMutation(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers.host;
  if (!host) return false;
  return origin === `http://${host}` || origin === `https://${host}`;
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function broadcastEvent(type, payload = {}) {
  const frame = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(frame);
    } catch {
      sseClients.delete(res);
    }
  }
}

function scheduleUpdateBroadcast(reason) {
  if (notifyTimer) return;
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    if (reason === 'cards' || reason === 'names') {
      try { syncCardsToHistory(); } catch {}
    }
    broadcastEvent('update', { reason, ts: Date.now() });
  }, 120);
}

function setupWatchers() {
  for (const dir of [CARDS_DIR, NAMES_DIR, SESSIONS_DIR, STATUS_DIR, LOCKS_DIR, BOARD_DIR]) {
    try {
      const watcher = fs.watch(dir, () => {
        scheduleUpdateBroadcast(path.basename(dir));
      });
      watcher.on('error', () => {});
      watchers.push(watcher);
    } catch {
      // fs.watch may be unavailable on some filesystems; client polling covers it
    }
  }
}

function writeServerInfo(actualPort) {
  const hostForUrl = HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST;
  const urlHost = hostForUrl.includes(':') && !hostForUrl.startsWith('[') ? `[${hostForUrl}]` : hostForUrl;
  const now = new Date().toISOString();
  serverInfo = {
    pid: process.pid,
    host: HOST,
    port: actualPort,
    group: GROUP,
    url: `http://${urlHost}:${actualPort}`,
    startedAt: serverInfo ? serverInfo.startedAt : now,
    heartbeatAt: now,
  };
  atomicWriteJson(SERVER_INFO_FILE, serverInfo);
}

function cleanupServerInfo() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (historyPruneTimer) {
    clearInterval(historyPruneTimer);
    historyPruneTimer = null;
  }
  for (const w of watchers) {
    try { w.close(); } catch {}
  }
  watchers = [];
  const current = safeReadJson(SERVER_INFO_FILE);
  if (current && current.pid === process.pid) {
    try { fs.rmSync(SERVER_INFO_FILE, { force: true }); } catch {}
  }
}

async function handleRequest(req, res) {
  const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  const pathname = parsedUrl.pathname;

  if (pathname === '/api/health' && req.method === 'GET') {
    sendJson(res, 200, { ok: true, group: GROUP, url: serverInfo ? serverInfo.url : null });
    return;
  }

  if (pathname === '/api/state' && req.method === 'GET') {
    const force = parsedUrl.searchParams.get('force') === '1';
    const metrics = await collectLiveMetrics(force);
    const sessionNames = readSessionNames();
    const coord = readCoordState(sessionNames);
    syncCardsToHistory(sessionNames, coord.sessionMeta);
    const historyEntries = readAllHistoryEntries();
    const cards = readCards(sessionNames, coord.sessionMeta, historyEntries);
    const sshProfiles = readSshProfiles();
    sendJson(res, 200, {
      server: {
        group: GROUP,
        url: serverInfo ? serverInfo.url : null,
        startedAt: serverInfo ? serverInfo.startedAt : null,
      },
      host: metrics.host,
      containers: metrics.containers,
      sessions: coord.sessions,
      locks: coord.locks,
      board: coord.board,
      cards,
      historySummary: buildHistorySummary(historyEntries),
      sshProfiles,
    });
    return;
  }

  if (pathname === '/api/cards' && req.method === 'GET') {
    const sessionNames = readSessionNames();
    const coord = readCoordState(sessionNames);
    syncCardsToHistory(sessionNames, coord.sessionMeta);
    const historyEntries = readAllHistoryEntries();
    sendJson(res, 200, { cards: readCards(sessionNames, coord.sessionMeta, historyEntries) });
    return;
  }

  if (pathname.startsWith('/api/cards/') && pathname.endsWith('/download') && req.method === 'GET') {
    const id = decodeURIComponent(pathname.slice('/api/cards/'.length, -'/download'.length));
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(id)) {
      sendJson(res, 400, { error: 'Invalid card ID' });
      return;
    }
    const card = safeReadJson(path.join(CARDS_DIR, `${id}.json`));
    if (!card) {
      sendJson(res, 404, { error: 'Card not found' });
      return;
    }
    sendItemDownload(res, card, ASSETS_DIR);
    return;
  }

  if (pathname.startsWith('/api/cards/') && pathname.endsWith('/save') && req.method === 'POST') {
    if (!isSameOriginMutation(req)) {
      sendJson(res, 403, { error: 'Forbidden cross-origin request' });
      return;
    }
    const id = decodeURIComponent(pathname.slice('/api/cards/'.length, -'/save'.length));
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(id)) {
      sendJson(res, 400, { error: 'Invalid card ID' });
      return;
    }
    const card = safeReadJson(path.join(CARDS_DIR, `${id}.json`));
    if (!card) {
      sendJson(res, 404, { error: 'Card not found' });
      return;
    }
    let body = {};
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'Invalid JSON' }); return; }
    syncCardsToHistory();
    const entryId = computeHistoryEntryId(card);
    const saved = body.saved !== undefined ? Boolean(body.saved) : true;
    const updated = setHistoryEntrySaved(entryId, saved);
    if (!updated) {
      sendJson(res, 500, { error: 'Failed to save card in history' });
      return;
    }
    scheduleUpdateBroadcast('history');
    sendJson(res, 200, { ok: true, entryId, saved: updated.saved, savedAt: updated.savedAt });
    return;
  }

  if (pathname === '/api/history' && req.method === 'GET') {
    const sessionNames = readSessionNames();
    const coord = readCoordState(sessionNames);
    syncCardsToHistory(sessionNames, coord.sessionMeta);
    const allEntries = readAllHistoryEntries();
    const seriesIndex = buildSeriesIndex(allEntries);
    const summary = buildHistorySummary(allEntries);

    const agentMap = new Map();
    for (const e of allEntries) {
      const name = e.displayName || e.sessionName || e.label || e.sessionId || 'unknown';
      agentMap.set(name, (agentMap.get(name) || 0) + 1);
    }
    const agents = Array.from(agentMap.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

    const typeFilter = parsedUrl.searchParams.get('type') || '';
    const savedOnly = parsedUrl.searchParams.get('saved') === '1' || parsedUrl.searchParams.get('saved') === 'true';
    const agentFilter = parsedUrl.searchParams.get('agent') || '';
    const q = (parsedUrl.searchParams.get('q') || '').trim().toLowerCase();
    const limitParam = Number.parseInt(parsedUrl.searchParams.get('limit') || '', 10);

    let filtered = allEntries.filter((e) => {
      if (savedOnly && !e.saved) return false;
      if (typeFilter === 'cmd' && e.type !== 'cmd') return false;
      if (typeFilter === 'plot' && e.type !== 'plot') return false;
      if (typeFilter === 'visual' && e.type === 'cmd') return false;
      if (typeFilter && !['all', 'cmd', 'plot', 'visual'].includes(typeFilter) && e.type !== typeFilter) return false;
      const agentName = e.displayName || e.sessionName || e.label || e.sessionId || 'unknown';
      if (agentFilter && agentName !== agentFilter) return false;
      if (q) {
        const hay = `${e.title || ''} ${e.target || ''} ${e.note || ''} ${e.content || ''} ${e.workspace || ''} ${e.tool || ''} ${agentName} ${e.cardId || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (Number.isFinite(limitParam) && limitParam > 0) {
      filtered = filtered.slice(0, limitParam);
    }

    const serialized = filtered.map((e) => {
      const seriesSnaps = seriesIndex.get(e.seriesKey) || [e];
      const snapshots = summarizeSeriesSnapshots(seriesSnaps);
      const latestId = seriesSnaps[seriesSnaps.length - 1]?.entryId || e.entryId;
      const meta = {
        seriesKey: e.seriesKey,
        revision: Number.isInteger(e.revision) && e.revision > 0 ? e.revision : (snapshots.find((s) => s.entryId === e.entryId)?.revision || 1),
        isLatest: e.entryId === latestId,
        snapshotCount: snapshots.length,
        snapshots,
      };
      if (e.type === 'html' && typeof e.content === 'string') {
        const { content, fingerprint, ...rest } = e;
        return {
          ...rest,
          ...meta,
          contentBytes: Buffer.byteLength(content, 'utf8'),
          contentOmitted: true,
        };
      }
      const { fingerprint, ...rest } = e;
      return { ...rest, ...meta };
    });

    sendJson(res, 200, { summary, agents, entries: serialized });
    return;
  }

  if (pathname === '/api/history/clear' && req.method === 'POST') {
    if (!isSameOriginMutation(req)) {
      sendJson(res, 403, { error: 'Forbidden cross-origin request' });
      return;
    }
    let body = {};
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'Invalid JSON' }); return; }
    const removed = clearHistoryEntries(Boolean(body.includeSaved));
    scheduleUpdateBroadcast('history');
    sendJson(res, 200, { removed });
    return;
  }

  if (pathname.startsWith('/api/history/assets/') && req.method === 'GET') {
    const filename = path.basename(decodeURIComponent(pathname.slice('/api/history/assets/'.length)));
    if (!/^[A-Za-z0-9._-]+$/.test(filename)) {
      sendJson(res, 400, { error: 'Invalid asset name' });
      return;
    }
    const filePath = path.join(HISTORY_ASSETS_DIR, filename);
    if (!fs.existsSync(filePath)) {
      sendJson(res, 404, { error: 'Asset not found' });
      return;
    }
    const ext = path.extname(filename).toLowerCase();
    const contentType = CONTENT_TYPES[ext] || 'application/octet-stream';
    const headers = {
      'Content-Type': contentType,
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    };
    if (ext === '.svg') {
      headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
    }
    if (parsedUrl.searchParams.get('download') === '1') {
      headers['Content-Disposition'] = `attachment; filename="${filename}"`;
    }
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  if (pathname.startsWith('/api/history/') && pathname.endsWith('/download') && req.method === 'GET') {
    const entryId = decodeURIComponent(pathname.slice('/api/history/'.length, -'/download'.length));
    if (!isValidHistoryEntryId(entryId)) {
      sendJson(res, 400, { error: 'Invalid history entry ID' });
      return;
    }
    const entry = safeReadJson(path.join(HISTORY_ENTRIES_DIR, `${entryId}.json`));
    if (!entry) {
      sendJson(res, 404, { error: 'History entry not found' });
      return;
    }
    sendItemDownload(res, entry, HISTORY_ASSETS_DIR);
    return;
  }

  if (pathname.startsWith('/api/history/') && pathname.endsWith('/save') && req.method === 'PUT') {
    if (!isSameOriginMutation(req)) {
      sendJson(res, 403, { error: 'Forbidden cross-origin request' });
      return;
    }
    const entryId = decodeURIComponent(pathname.slice('/api/history/'.length, -'/save'.length));
    if (!isValidHistoryEntryId(entryId)) {
      sendJson(res, 400, { error: 'Invalid history entry ID' });
      return;
    }
    let body = {};
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'Invalid JSON' }); return; }
    const saved = body.saved !== undefined ? Boolean(body.saved) : true;
    const updated = setHistoryEntrySaved(entryId, saved);
    if (!updated) {
      sendJson(res, 404, { error: 'History entry not found' });
      return;
    }
    scheduleUpdateBroadcast('history');
    sendJson(res, 200, { ok: true, entryId, saved: updated.saved, savedAt: updated.savedAt });
    return;
  }

  if (pathname.startsWith('/api/history/') && req.method === 'GET') {
    const entryId = decodeURIComponent(pathname.slice('/api/history/'.length));
    if (!isValidHistoryEntryId(entryId)) {
      sendJson(res, 400, { error: 'Invalid history entry ID' });
      return;
    }
    const entryPath = path.join(HISTORY_ENTRIES_DIR, `${entryId}.json`);
    const entry = safeReadJson(entryPath);
    if (!entry) {
      sendJson(res, 404, { error: 'History entry not found' });
      return;
    }
    const allEntries = readAllHistoryEntries();
    const seriesKey = entry.seriesKey || computeSeriesKey(entry);
    const seriesSnaps = buildSeriesIndex(allEntries).get(seriesKey) || [entry];
    const snapshots = summarizeSeriesSnapshots(seriesSnaps);
    const latestId = seriesSnaps[seriesSnaps.length - 1]?.entryId || entry.entryId;
    const jsonSize = getFileSizeSafe(entryPath);
    const assetSize = entry.asset && /^[A-Za-z0-9._-]+$/.test(entry.asset)
      ? getFileSizeSafe(path.join(HISTORY_ASSETS_DIR, entry.asset))
      : 0;
    const { fingerprint, ...rest } = entry;
    sendJson(res, 200, {
      entry: {
        ...rest,
        seriesKey,
        saved: Boolean(entry.saved),
        savedAt: entry.savedAt || null,
        sizeBytes: jsonSize + assetSize,
        isLatest: entry.entryId === latestId,
        snapshotCount: snapshots.length,
        snapshots,
      },
    });
    return;
  }

  if (pathname.startsWith('/api/history/') && req.method === 'DELETE') {
    if (!isSameOriginMutation(req)) {
      sendJson(res, 403, { error: 'Forbidden cross-origin request' });
      return;
    }
    const entryId = decodeURIComponent(pathname.slice('/api/history/'.length));
    if (!isValidHistoryEntryId(entryId)) {
      sendJson(res, 400, { error: 'Invalid history entry ID' });
      return;
    }
    const removed = deleteHistoryEntry(entryId);
    if (!removed) {
      sendJson(res, 404, { error: 'History entry not found' });
      return;
    }
    scheduleUpdateBroadcast('history');
    sendJson(res, 200, { ok: true, entryId });
    return;
  }

  if (pathname.startsWith('/api/sessions/') && pathname.endsWith('/name') && req.method === 'PUT') {
    if (!isSameOriginMutation(req)) {
      sendJson(res, 403, { error: 'Forbidden cross-origin request' });
      return;
    }
    const sessionId = decodeURIComponent(pathname.slice('/api/sessions/'.length, -'/name'.length));
    let body = {};
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'Invalid JSON' }); return; }
    try {
      const record = setUserSessionName(sessionId, typeof body.name === 'string' ? body.name : '');
      scheduleUpdateBroadcast('names');
      sendJson(res, 200, { ok: true, sessionId, record });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid request' });
    }
    return;
  }

  if (pathname === '/api/cards/clear' && req.method === 'POST') {
    if (!isSameOriginMutation(req)) {
      sendJson(res, 403, { error: 'Forbidden cross-origin request' });
      return;
    }
    let body = {};
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'Invalid JSON' }); return; }
    const removed = clearCards(typeof body.type === 'string' ? body.type : undefined);
    scheduleUpdateBroadcast('cards');
    sendJson(res, 200, { removed });
    return;
  }

  if (pathname.startsWith('/api/cards/') && req.method === 'DELETE') {
    if (!isSameOriginMutation(req)) {
      sendJson(res, 403, { error: 'Forbidden cross-origin request' });
      return;
    }
    const id = decodeURIComponent(pathname.slice('/api/cards/'.length));
    const removed = removeCardById(id);
    if (!removed) {
      sendJson(res, 404, { error: 'Card not found' });
      return;
    }
    scheduleUpdateBroadcast('cards');
    sendJson(res, 200, { ok: true, id });
    return;
  }

  if (pathname === '/api/remotes/refresh' && req.method === 'POST') {
    if (!isSameOriginMutation(req)) {
      sendJson(res, 403, { error: 'Forbidden cross-origin request' });
      return;
    }
    let body = {};
    try { body = await readJsonBody(req); } catch { sendJson(res, 400, { error: 'Invalid JSON' }); return; }
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined;
    const results = await refreshRemotes(name);
    sendJson(res, 200, { results, sshProfiles: readSshProfiles() });
    return;
  }

  if (pathname === '/api/events' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Content-Type-Options': 'nosniff',
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ group: GROUP, ts: Date.now() })}\n\n`);
    sseClients.add(res);
    req.on('close', () => {
      sseClients.delete(res);
    });
    return;
  }

  if (pathname.startsWith('/api/assets/') && req.method === 'GET') {
    const filename = path.basename(decodeURIComponent(pathname.slice('/api/assets/'.length)));
    if (!/^[A-Za-z0-9._-]+$/.test(filename)) {
      sendJson(res, 400, { error: 'Invalid asset name' });
      return;
    }
    const filePath = path.join(ASSETS_DIR, filename);
    if (!fs.existsSync(filePath)) {
      sendJson(res, 404, { error: 'Asset not found' });
      return;
    }
    const ext = path.extname(filename).toLowerCase();
    const contentType = CONTENT_TYPES[ext] || 'application/octet-stream';
    const headers = {
      'Content-Type': contentType,
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    };
    if (ext === '.svg') {
      headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
    }
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  // Static dashboard frontend
  if (req.method === 'GET' || req.method === 'HEAD') {
    const relPath = pathname === '/' ? '/index.html' : pathname;
    const safeRel = path.posix.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
    const fullPath = path.join(STATIC_DIR, safeRel);
    if (!fullPath.startsWith(STATIC_DIR) || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': CONTENT_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    if (req.method === 'HEAD') {
      res.end();
    } else {
      fs.createReadStream(fullPath).pipe(res);
    }
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
}

ensureDirs();
deduplicateHistorySnapshots();
syncCardsToHistory();
pruneHistory();
setupWatchers();

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    if (!res.headersSent) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : 'Internal server error' });
    }
  });
});

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
  writeServerInfo(actualPort);
  heartbeatTimer = setInterval(() => {
    try {
      writeServerInfo(actualPort);
    } catch {
      // ignore transient errors
    }
  }, 15000);
  heartbeatTimer.unref();

  historyPruneTimer = setInterval(() => {
    try {
      pruneHistory();
    } catch {
      // ignore transient errors
    }
  }, 60 * 60 * 1000);
  historyPruneTimer.unref();

  const maxMbLabel = HISTORY_MAX_BYTES > 0 ? `${Math.round(HISTORY_MAX_BYTES / (1024 * 1024))} MiB` : 'unlimited';
  const daysLabel = HISTORY_RETENTION_DAYS > 0 ? `${HISTORY_RETENTION_DAYS}d` : 'unlimited';
  console.log(`Devcon dashboard listening on ${serverInfo.url}`);
  console.log(`Coordination group: ${GROUP} (${COORD_DIR})`);
  console.log(`History archive: ${HISTORY_DIR} (retention: ${daysLabel}, max: ${maxMbLabel})`);
  console.log('Press Ctrl+C to stop.');
});

server.on('error', (err) => {
  cleanupServerInfo();
  console.error(`Devcon dashboard error: ${err.message}`);
  process.exit(1);
});

const shutdown = () => {
  cleanupServerInfo();
  for (const res of sseClients) {
    try { res.end(); } catch {}
  }
  sseClients.clear();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', cleanupServerInfo);
