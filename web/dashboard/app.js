'use strict';

const state = {
  data: null,
  activeTab: 'scratchpad',
  filterType: 'all',
  filterSession: '',
  search: '',
  refreshingRemotes: new Set(),
  collapsedCards: new Set(),
  lastCardsSignature: '',
  history: null,
  historyFilter: 'all',
  historyGroupMode: 'date-agent',
  historyAgent: '',
  historySearch: '',
  collapsedHistory: new Set(),
  loadedHistoryHtml: new Map(),
  snapshotCache: new Map(),
  selectedCardSnapshot: new Map(),
  selectedHistorySnapshot: new Map(),
  lastHistorySignature: '',
};

const els = {
  groupBadge: document.getElementById('groupBadge'),
  liveIndicator: document.getElementById('liveIndicator'),
  tabScratchCount: document.getElementById('tabScratchCount'),
  tabHistoryCount: document.getElementById('tabHistoryCount'),
  tabSessionCount: document.getElementById('tabSessionCount'),
  refreshAllBtn: document.getElementById('refreshAllBtn'),
  sumHost: document.getElementById('sumHost'),
  sumLoad: document.getElementById('sumLoad'),
  sumMem: document.getElementById('sumMem'),
  sumGpuWrap: document.getElementById('sumGpuWrap'),
  sumGpu: document.getElementById('sumGpu'),
  sumSessions: document.getElementById('sumSessions'),
  sumLocks: document.getElementById('sumLocks'),
  sessionFilter: document.getElementById('sessionFilter'),
  searchInput: document.getElementById('searchInput'),
  clearCardsBtn: document.getElementById('clearCardsBtn'),
  cardsList: document.getElementById('cardsList'),
  historyStatsBar: document.getElementById('historyStatsBar'),
  historyGroupMode: document.getElementById('historyGroupMode'),
  historyAgentFilter: document.getElementById('historyAgentFilter'),
  historySearchInput: document.getElementById('historySearchInput'),
  clearHistoryBtn: document.getElementById('clearHistoryBtn'),
  historyList: document.getElementById('historyList'),
  hostUptime: document.getElementById('hostUptime'),
  hostDetails: document.getElementById('hostDetails'),
  locksCount: document.getElementById('locksCount'),
  locksList: document.getElementById('locksList'),
  containersNote: document.getElementById('containersNote'),
  sessionsList: document.getElementById('sessionsList'),
  refreshRemotesBtn: document.getElementById('refreshRemotesBtn'),
  remotesList: document.getElementById('remotesList'),
  boardCount: document.getElementById('boardCount'),
  boardList: document.getElementById('boardList'),
};

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let v = bytes;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u += 1;
  }
  return `${v >= 10 || u === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[u]}`;
}

function formatAge(iso) {
  const ms = Date.now() - Date.parse(iso || '');
  if (!Number.isFinite(ms) || ms < 0) return 'just now';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h${m % 60 ? `${m % 60}m` : ''} ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function formatRemaining(iso) {
  const ms = Date.parse(iso || '') - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return 'expired';
  const s = Math.ceil(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.ceil(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h${m % 60}m` : `${h}h`;
}

function formatUptime(sec) {
  if (!Number.isFinite(sec)) return '';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `up ${d}d ${h}h`;
  if (h > 0) return `up ${h}h ${m}m`;
  return `up ${m}m`;
}

async function copyText(text, buttonEl) {
  let ok = false;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      ok = false;
    }
  }
  if (!ok) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    document.body.removeChild(ta);
  }
  if (buttonEl && ok) {
    const prev = buttonEl.textContent;
    buttonEl.textContent = 'Copied ✓';
    buttonEl.classList.add('copied');
    setTimeout(() => {
      buttonEl.textContent = prev;
      buttonEl.classList.remove('copied');
    }, 1400);
  }
}

function renderInlineMarkdown(escapedLine) {
  let out = escapedLine;
  // Inline code first (store placeholders so bold/italic doesn't touch inside code)
  const codes = [];
  out = out.replace(/`([^`]+)`/g, (_, code) => {
    const idx = codes.length;
    codes.push(`<code>${code}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });
  // Links [label](https://...)
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  out = out.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codes[Number(i)]);
  return out;
}

function renderMarkdown(md) {
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  const html = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    const fence = /^```([A-Za-z0-9_-]*)\s*$/.exec(line);
    if (fence) {
      const lang = fence[1].toLowerCase();
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1; // skip closing fence
      const rawCode = codeLines.join('\n');
      let renderedCode;
      if (lang === 'diff') {
        renderedCode = codeLines.map((l) => {
          const esc = escapeHtml(l);
          if (l.startsWith('+') && !l.startsWith('+++')) return `<span class="diff-add">${esc}</span>`;
          if (l.startsWith('-') && !l.startsWith('---')) return `<span class="diff-del">${esc}</span>`;
          if (l.startsWith('@@')) return `<span class="diff-hunk">${esc}</span>`;
          return `${esc}\n`;
        }).join('');
      } else {
        renderedCode = escapeHtml(rawCode);
      }
      const encoded = encodeURIComponent(rawCode);
      html.push(
        `<div class="md-code-wrap"><button class="btn btn-copy md-code-copy" data-copy="${encoded}">Copy</button><pre><code>${renderedCode}</code></pre></div>`
      );
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Heading
    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      html.push(`<h${level}>${renderInlineMarkdown(escapeHtml(heading[2]))}</h${level}>`);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^(\*{3,}|-{3,}|_{3,})\s*$/.test(line)) {
      html.push('<hr />');
      i += 1;
      continue;
    }

    // GFM Table
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const splitRow = (r) => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      const headers = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(splitRow(lines[i]));
        i += 1;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInlineMarkdown(escapeHtml(h))}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${rows.map((r) => `<tr>${headers.map((_, idx) => `<td>${renderInlineMarkdown(escapeHtml(r[idx] || ''))}</td>`).join('')}</tr>`).join('')}</tbody>`;
      html.push(`<table>${thead}${tbody}</table>`);
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^>\s?/, ''));
        i += 1;
      }
      html.push(`<blockquote>${quoteLines.map((l) => renderInlineMarkdown(escapeHtml(l))).join('<br />')}</blockquote>`);
      continue;
    }

    // Collapsible details block: :::details Summary ... :::
    const detailsOpen = /^:::details(?:\s+(.*))?$/.exec(line);
    if (detailsOpen) {
      const summaryText = (detailsOpen[1] || 'Details').trim();
      const innerLines = [];
      i += 1;
      while (i < lines.length && !/^:::\s*$/.test(lines[i])) {
        innerLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      html.push(
        `<details class="md-details"><summary>${renderInlineMarkdown(escapeHtml(summaryText))}</summary><div class="md-details-body">${renderMarkdown(innerLines.join('\n'))}</div></details>`
      );
      continue;
    }

    // Unordered list (with optional GFM task checkboxes)
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const rawItem = lines[i].replace(/^\s*[-*+]\s+/, '');
        const task = /^\[([ xX])\]\s+(.*)$/.exec(rawItem);
        if (task) {
          const checked = task[1].toLowerCase() === 'x';
          items.push(`<li class="task-item"><input type="checkbox" disabled${checked ? ' checked' : ''} /> <span>${renderInlineMarkdown(escapeHtml(task[2]))}</span></li>`);
        } else {
          items.push(`<li>${renderInlineMarkdown(escapeHtml(rawItem))}</li>`);
        }
        i += 1;
      }
      html.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
        i += 1;
      }
      html.push(`<ol>${items.map((it) => `<li>${renderInlineMarkdown(escapeHtml(it))}</li>`).join('')}</ol>`);
      continue;
    }

    // Paragraph
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i]) &&
      !/^:::details/.test(lines[i]) &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^>\s?/.test(lines[i])
    ) {
      para.push(lines[i]);
      i += 1;
    }
    html.push(`<p>${para.map((l) => renderInlineMarkdown(escapeHtml(l))).join('<br />')}</p>`);
  }

  return html.join('\n');
}

function buildSandboxedSrcdoc(rawHtml) {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;">`;
  if (/<head[^>]*>/i.test(rawHtml)) {
    return rawHtml.replace(/<head[^>]*>/i, (m) => `${m}\n${cspMeta}`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${cspMeta}<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:12px;color:#111;background:#fff;}</style></head><body>${rawHtml}</body></html>`;
}

function renderSummaryStrip(data) {
  const host = data.host;
  els.groupBadge.textContent = `group: ${data.server?.group || 'default'}`;
  if (host) {
    els.sumHost.textContent = `${host.hostname} (${host.cpus}c)`;
    els.sumLoad.textContent = host.loadavg.join(' / ');
    const pct = host.memory.totalBytes > 0
      ? Math.round((host.memory.usedBytes / host.memory.totalBytes) * 100)
      : 0;
    els.sumMem.textContent = `${formatBytes(host.memory.usedBytes)} / ${formatBytes(host.memory.totalBytes)} (${pct}%)`;
    if (host.gpus && host.gpus.length > 0) {
      els.sumGpuWrap.classList.remove('hidden');
      els.sumGpu.textContent = host.gpus
        .map((g) => `#${g.index} ${g.utilizationPct}% · ${g.memoryUsedMiB}/${g.memoryTotalMiB} MiB`)
        .join(' | ');
    } else {
      els.sumGpuWrap.classList.add('hidden');
    }
  }
  const activeCount = Math.max((data.sessions || []).length, (data.containers || []).length);
  els.sumSessions.textContent = String(activeCount);
  els.sumLocks.textContent = String((data.locks || []).length);
  els.tabSessionCount.textContent = String(activeCount);
  els.tabScratchCount.textContent = String((data.cards || []).length);
  if (els.tabHistoryCount && data.historySummary) {
    els.tabHistoryCount.textContent = String(data.historySummary.totalEntries || 0);
  }
}

async function promptRenameSession(sessionId, currentName) {
  const next = window.prompt(
    `Display name for session "${sessionId}" (leave empty to reset to default):`,
    currentName || ''
  );
  if (next === null) return;
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/name`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: next }),
  });
  if (res.ok) {
    state.lastCardsSignature = '';
    state.lastHistorySignature = '';
    await loadState();
    if (state.activeTab === 'history') await loadHistory(true);
  }
}

function updateSessionFilterOptions(cards) {
  const prev = state.filterSession;
  const seen = new Map();
  for (const c of cards) {
    if (!c.sessionId) continue;
    if (!seen.has(c.sessionId)) {
      seen.set(c.sessionId, c.displayName || c.sessionName || c.label || c.sessionId);
    }
  }
  const opts = ['<option value="">All sessions</option>'];
  for (const [id, label] of seen.entries()) {
    const selected = id === prev ? ' selected' : '';
    opts.push(`<option value="${escapeHtml(id)}"${selected}>${escapeHtml(label)}</option>`);
  }
  els.sessionFilter.innerHTML = opts.join('');
  if (prev && !seen.has(prev)) {
    state.filterSession = '';
  }
}

async function fetchSnapshotEntry(entryId, force = false) {
  if (!entryId) return null;
  if (!force && state.snapshotCache.has(entryId)) {
    return state.snapshotCache.get(entryId);
  }
  try {
    const res = await fetch(`/api/history/${encodeURIComponent(entryId)}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const payload = await res.json();
    if (payload && payload.entry) {
      state.snapshotCache.set(entryId, payload.entry);
      if (payload.entry.type === 'html' && typeof payload.entry.content === 'string') {
        state.loadedHistoryHtml.set(entryId, payload.entry.content);
      }
      return payload.entry;
    }
  } catch {
    // ignore transient network errors
  }
  return null;
}

function buildSnapshotNavHtml(snapshots, currentIndex, isViewingPast) {
  if (!Array.isArray(snapshots) || snapshots.length <= 1) return '';
  const total = snapshots.length;
  const cur = snapshots[currentIndex] || snapshots[total - 1];
  const hasPrev = currentIndex > 0;
  const hasNext = currentIndex < total - 1;
  const star = cur && cur.saved ? ' ★' : '';
  const posLabel = `${currentIndex + 1}/${total}${star}`;
  const tip = cur
    ? `Snapshot ${currentIndex + 1} of ${total} (v${cur.revision || currentIndex + 1}) · ${formatDateTimeShort(cur.timestamp)}${cur.saved ? ' · Saved' : ''}`
    : `Snapshot ${currentIndex + 1} of ${total}`;
  return `<div class="snapshot-nav${isViewingPast ? ' snapshot-past' : ''}" title="${escapeHtml(tip)}">
    <button type="button" class="btn btn-ghost btn-snap" data-action="snap-prev" title="Older snapshot" ${hasPrev ? '' : 'disabled'}>◀</button>
    <span class="snapshot-pos">${escapeHtml(posLabel)}</span>
    <button type="button" class="btn btn-ghost btn-snap" data-action="snap-next" title="Newer snapshot" ${hasNext ? '' : 'disabled'}>▶</button>
    ${isViewingPast ? '<button type="button" class="btn btn-ghost snapshot-latest-btn" data-action="snap-latest" title="Jump back to latest">Latest</button>' : ''}
  </div>`;
}

function computeCardsSignature(filtered) {
  return JSON.stringify([
    state.filterType,
    state.filterSession,
    state.search.trim().toLowerCase(),
    filtered.map((c) => {
      const selId = state.selectedCardSnapshot.get(c.id) || '';
      const snaps = Array.isArray(c.snapshots) ? c.snapshots : [];
      const cached = selId && state.snapshotCache.has(selId) ? 1 : 0;
      return [
        c.id,
        c.updatedAt || c.createdAt || '',
        c.displayName || '',
        c.saved ? 1 : 0,
        snaps.map((s) => `${s.entryId}:${s.saved ? 1 : 0}`).join(','),
        selId,
        cached,
        state.collapsedCards.has(c.id) ? 1 : 0,
      ];
    }),
  ]);
}

function downloadLabelForItem(item) {
  if (item.type === 'plot') {
    const ext = String(item.asset || item.originalName || '').split('.').pop();
    return ext && ext.length <= 5 ? `Download ${ext.toUpperCase()}` : 'Download plot';
  }
  if (item.type === 'html') return 'Download HTML';
  if (item.type === 'markdown') return 'Download MD';
  return 'Download';
}

function renderCards(data, forceRender = false) {
  const allCards = data.cards || [];
  updateSessionFilterOptions(allCards);

  const q = state.search.trim().toLowerCase();
  const filtered = allCards.filter((card) => {
    if (state.filterType === 'cmd' && card.type !== 'cmd') return false;
    if (state.filterType === 'visual' && card.type === 'cmd') return false;
    if (state.filterSession && card.sessionId !== state.filterSession) return false;
    if (q) {
      const hay = `${card.title || ''} ${card.target || ''} ${card.note || ''} ${card.content || ''} ${card.workspace || ''} ${card.displayName || ''} ${card.sessionId || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const sig = computeCardsSignature(filtered);
  if (!forceRender && sig === state.lastCardsSignature) {
    // Update relative timestamps in place without flickering iframes or text selection.
    for (const card of filtered) {
      if (state.selectedCardSnapshot.has(card.id)) continue;
      const timeEl = els.cardsList.querySelector(`[data-card-id="${CSS.escape(card.id)}"] [data-role="card-time"]`);
      if (timeEl) {
        const ts = card.updatedAt || card.createdAt;
        timeEl.textContent = card.updatedAt ? `updated ${formatAge(ts)}` : formatAge(ts);
      }
    }
    return;
  }
  state.lastCardsSignature = sig;

  if (filtered.length === 0) {
    els.cardsList.innerHTML = `
      <div class="empty-state">
        <p><strong>No scratchpad cards${allCards.length > 0 ? ' match the current filter' : ' yet'}.</strong></p>
        <p class="small">Inside any Devcon container, agents publish copyable commands with:<br />
        <code>devcon-ui cmd --title "Configure remote" --target host &lt;&lt;'EOF' ... EOF</code></p>
        <p class="small">And rich visuals (when this dashboard is running) with <code>devcon-ui markdown</code>, <code>devcon-ui plot</code>, or <code>devcon-ui html</code>.</p>
      </div>
    `;
    return;
  }

  els.cardsList.innerHTML = '';
  for (const card of filtered) {
    const collapsed = state.collapsedCards.has(card.id);
    const snapshots = Array.isArray(card.snapshots) ? card.snapshots : [];
    const selectedSnapId = state.selectedCardSnapshot.get(card.id) || null;
    let activeSnapIdx = snapshots.length > 0 ? snapshots.length - 1 : 0;
    if (selectedSnapId && snapshots.length > 0) {
      const foundIdx = snapshots.findIndex((s) => s.entryId === selectedSnapId);
      if (foundIdx >= 0) {
        activeSnapIdx = foundIdx;
      } else {
        state.selectedCardSnapshot.delete(card.id);
      }
    }
    const isViewingPast = snapshots.length > 1 && activeSnapIdx < snapshots.length - 1;
    const activeSnapSummary = snapshots[activeSnapIdx] || null;
    const activeEntryId = (activeSnapSummary && activeSnapSummary.entryId) || card.historyEntryId || null;
    const cachedPastSnap = isViewingPast && activeEntryId ? state.snapshotCache.get(activeEntryId) : null;
    const viewItem = (isViewingPast && cachedPastSnap) ? cachedPastSnap : card;
    const activeSaved = activeSnapSummary ? Boolean(activeSnapSummary.saved) : Boolean(card.saved);

    const el = document.createElement('article');
    el.className = `card card-${viewItem.type}${activeSaved ? ' card-saved' : ''}${isViewingPast ? ' card-past-snapshot' : ''}${collapsed ? ' card-collapsed' : ''}`;
    el.dataset.cardId = card.id;

    const typePill = viewItem.type === 'cmd'
      ? '<span class="pill pill-cmd">CMD</span>'
      : `<span class="pill pill-visual">${escapeHtml(viewItem.type.toUpperCase())}</span>`;
    const targetPill = viewItem.target
      ? `<span class="pill pill-target">${escapeHtml(viewItem.target)}</span>`
      : '';
    const pastPill = isViewingPast
      ? `<span class="pill pill-target" title="Viewing an immutable past snapshot">snapshot v${escapeHtml(String((activeSnapSummary && activeSnapSummary.revision) || (activeSnapIdx + 1)))}</span>`
      : '';
    const displayName = card.displayName || card.sessionName || card.label || card.sessionId;
    const sessionTooltip = `Session ${card.sessionId || 'unknown'}${card.workspace ? ` · ${card.workspace}` : ''}${card.tool ? ` · ${card.tool}` : ''} (click to rename)`;
    const sessionPill = displayName
      ? `<button type="button" class="pill pill-muted pill-clickable" data-action="rename-session" title="${escapeHtml(sessionTooltip)}">${escapeHtml(displayName)} <span class="rename-glyph">✎</span></button>`
      : '';
    const titleHtml = viewItem.title ? `<span class="card-title">${escapeHtml(viewItem.title)}</span>` : '';

    let actionButtons = '';
    actionButtons += buildSnapshotNavHtml(snapshots, activeSnapIdx, isViewingPast);
    if (viewItem.type === 'cmd') {
      actionButtons += `<button class="btn btn-copy" data-action="copy-cmd">Copy command</button>`;
    } else if (viewItem.type === 'markdown') {
      actionButtons += `<button class="btn btn-ghost" data-action="copy-raw">Copy MD</button>`;
    } else if (viewItem.type === 'html' && !collapsed) {
      actionButtons += `<button class="btn btn-ghost" data-action="toggle-height">Resize</button>`;
    }
    const saveLabel = activeSaved ? '★ Saved' : '☆ Save';
    const saveTitle = activeSaved
      ? (isViewingPast
        ? 'This past snapshot is saved (exempt from auto-pruning) — click to unsave'
        : 'Saved (updates to this card will also auto-save) — click to unsave')
      : (isViewingPast
        ? 'Save this specific past snapshot permanently'
        : 'Save this snapshot (future updates will also auto-save)');
    actionButtons += `<button class="btn btn-save${activeSaved ? ' saved' : ''}" data-action="toggle-save" title="${escapeHtml(saveTitle)}">${saveLabel}</button>`;
    const downloadHref = activeEntryId
      ? `/api/history/${encodeURIComponent(activeEntryId)}/download`
      : `/api/cards/${encodeURIComponent(card.id)}/download`;
    actionButtons += `<a class="btn btn-download" href="${downloadHref}" download title="Save file to disk">${escapeHtml(downloadLabelForItem(viewItem))}</a>`;
    const ts = viewItem.updatedAt || viewItem.createdAt || (activeSnapSummary && activeSnapSummary.timestamp);
    const ageLabel = isViewingPast
      ? formatDateTimeShort(ts)
      : (viewItem.updatedAt ? `updated ${formatAge(ts)}` : formatAge(ts));
    actionButtons += `<span class="muted small" data-role="card-time" title="${escapeHtml(ts || '')}">${escapeHtml(ageLabel)}</span>`;
    actionButtons += `<button class="btn btn-ghost btn-icon" data-action="toggle-collapse" title="${collapsed ? 'Expand card' : 'Collapse card'}">${collapsed ? '▸' : '▾'}</button>`;
    actionButtons += `<button class="btn btn-danger-ghost btn-icon" data-action="delete" title="Dismiss card (preserved in History)">×</button>`;

    const header = document.createElement('div');
    header.className = 'card-header';
    header.innerHTML = `
      <div class="card-title-group">${typePill}${targetPill}${pastPill}${titleHtml}${sessionPill}</div>
      <div class="card-actions">${actionButtons}</div>
    `;
    el.appendChild(header);

    if (!collapsed) {
      if (isViewingPast && !cachedPastSnap) {
        const loading = document.createElement('div');
        loading.className = 'card-body muted small';
        loading.textContent = 'Loading snapshot…';
        el.appendChild(loading);
        if (activeEntryId) {
          fetchSnapshotEntry(activeEntryId).then((loaded) => {
            if (loaded && state.selectedCardSnapshot.get(card.id) === activeEntryId) {
              state.lastCardsSignature = '';
              renderCards(state.data || { cards: [] }, true);
            }
          });
        }
      } else {
        if (viewItem.note) {
          const note = document.createElement('div');
          note.className = 'card-note';
          note.textContent = viewItem.note;
          el.appendChild(note);
        }

        const body = document.createElement('div');
        body.className = 'card-body';

        if (viewItem.type === 'cmd') {
          const pre = document.createElement('pre');
          pre.className = 'cmd-pre';
          const code = document.createElement('code');
          code.textContent = viewItem.content || '';
          pre.appendChild(code);
          body.appendChild(pre);
        } else if (viewItem.type === 'markdown') {
          const mdDiv = document.createElement('div');
          mdDiv.className = 'md-body';
          mdDiv.innerHTML = renderMarkdown(viewItem.content || '');
          body.appendChild(mdDiv);
        } else if (viewItem.type === 'plot' && viewItem.asset) {
          const url = isViewingPast
            ? `/api/history/assets/${encodeURIComponent(viewItem.asset)}`
            : `/api/assets/${encodeURIComponent(viewItem.asset)}`;
          const wrap = document.createElement('div');
          wrap.className = 'plot-frame';
          const img = document.createElement('img');
          img.className = 'plot-img';
          img.src = url;
          img.alt = viewItem.title || viewItem.originalName || 'Plot';
          const meta = document.createElement('div');
          meta.className = 'small muted';
          meta.innerHTML = `${escapeHtml(viewItem.originalName || viewItem.asset)} (${escapeHtml(formatBytes(viewItem.bytes || viewItem.sizeBytes))}) · <a href="${url}" target="_blank" rel="noopener noreferrer" style="color: var(--accent)">Open full size</a>`;
          wrap.appendChild(img);
          wrap.appendChild(meta);
          body.appendChild(wrap);
        } else if (viewItem.type === 'html') {
          const iframe = document.createElement('iframe');
          iframe.className = 'html-sandbox';
          iframe.setAttribute('sandbox', 'allow-scripts');
          iframe.setAttribute('referrerpolicy', 'no-referrer');
          iframe.style.height = `${viewItem.height || 420}px`;
          iframe.srcdoc = buildSandboxedSrcdoc(viewItem.content || '');
          body.appendChild(iframe);
        }

        el.appendChild(body);

        const toggleBtn = header.querySelector('[data-action="toggle-height"]');
        if (toggleBtn) {
          const heights = [viewItem.height || 420, 680, 260];
          let idx = 0;
          toggleBtn.addEventListener('click', () => {
            idx = (idx + 1) % heights.length;
            const frame = body.querySelector('iframe');
            if (frame) frame.style.height = `${heights[idx]}px`;
          });
        }
        body.querySelectorAll('.md-code-copy').forEach((btn) => {
          btn.addEventListener('click', () => {
            copyText(decodeURIComponent(btn.dataset.copy || ''), btn);
          });
        });
      }
    }

    // Wire header actions
    const selectCardSnap = async (targetIdx) => {
      if (targetIdx < 0 || targetIdx >= snapshots.length) return;
      if (targetIdx === snapshots.length - 1) {
        state.selectedCardSnapshot.delete(card.id);
        state.lastCardsSignature = '';
        renderCards(state.data || { cards: [] }, true);
        return;
      }
      const targetId = snapshots[targetIdx].entryId;
      state.selectedCardSnapshot.set(card.id, targetId);
      if (!state.snapshotCache.has(targetId)) {
        state.lastCardsSignature = '';
        renderCards(state.data || { cards: [] }, true);
        await fetchSnapshotEntry(targetId);
      }
      state.lastCardsSignature = '';
      renderCards(state.data || { cards: [] }, true);
    };
    const prevBtn = header.querySelector('[data-action="snap-prev"]');
    if (prevBtn) prevBtn.addEventListener('click', () => selectCardSnap(activeSnapIdx - 1));
    const nextBtn = header.querySelector('[data-action="snap-next"]');
    if (nextBtn) nextBtn.addEventListener('click', () => selectCardSnap(activeSnapIdx + 1));
    const latestBtn = header.querySelector('[data-action="snap-latest"]');
    if (latestBtn) latestBtn.addEventListener('click', () => selectCardSnap(snapshots.length - 1));

    const copyCmdBtn = header.querySelector('[data-action="copy-cmd"]');
    if (copyCmdBtn) {
      copyCmdBtn.addEventListener('click', () => copyText(viewItem.content || '', copyCmdBtn));
    }
    const copyRawBtn = header.querySelector('[data-action="copy-raw"]');
    if (copyRawBtn) {
      copyRawBtn.addEventListener('click', () => copyText(viewItem.content || '', copyRawBtn));
    }
    const collapseBtn = header.querySelector('[data-action="toggle-collapse"]');
    if (collapseBtn) {
      collapseBtn.addEventListener('click', () => {
        if (state.collapsedCards.has(card.id)) {
          state.collapsedCards.delete(card.id);
        } else {
          state.collapsedCards.add(card.id);
        }
        renderCards(state.data || { cards: [] }, true);
      });
    }
    const saveBtn = header.querySelector('[data-action="toggle-save"]');
    if (saveBtn) {
      saveBtn.addEventListener('click', async () => {
        saveBtn.disabled = true;
        try {
          if (activeEntryId) {
            await fetch(`/api/history/${encodeURIComponent(activeEntryId)}/save`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ saved: !activeSaved }),
            });
            state.snapshotCache.delete(activeEntryId);
          } else {
            await fetch(`/api/cards/${encodeURIComponent(card.id)}/save`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ saved: !activeSaved }),
            });
          }
          state.lastCardsSignature = '';
          state.lastHistorySignature = '';
          await loadState();
          if (state.activeTab === 'history') await loadHistory(true);
        } finally {
          saveBtn.disabled = false;
        }
      });
    }
    const renameBtn = header.querySelector('[data-action="rename-session"]');
    if (renameBtn && card.sessionId) {
      renameBtn.addEventListener('click', () => promptRenameSession(card.sessionId, displayName));
    }
    const delBtn = header.querySelector('[data-action="delete"]');
    if (delBtn) {
      delBtn.addEventListener('click', async () => {
        state.collapsedCards.delete(card.id);
        state.selectedCardSnapshot.delete(card.id);
        await fetch(`/api/cards/${encodeURIComponent(card.id)}`, { method: 'DELETE' });
        state.lastCardsSignature = '';
        state.lastHistorySignature = '';
        await loadState();
      });
    }

    els.cardsList.appendChild(el);
  }
}

function localDateKey(iso) {
  const d = new Date(iso || '');
  if (Number.isNaN(d.getTime())) return 'unknown';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatDateHeading(dateKey) {
  if (dateKey === 'unknown') return 'Unknown date';
  const now = new Date();
  const todayKey = localDateKey(now.toISOString());
  const yest = new Date(now.getTime() - 86400000);
  const yesterdayKey = localDateKey(yest.toISOString());
  if (dateKey === todayKey) return `Today · ${dateKey}`;
  if (dateKey === yesterdayKey) return `Yesterday · ${dateKey}`;
  const d = new Date(`${dateKey}T12:00:00`);
  if (!Number.isNaN(d.getTime())) {
    const weekday = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    return `${weekday} · ${dateKey}`;
  }
  return dateKey;
}

function formatTimeShort(iso) {
  const d = new Date(iso || '');
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function formatDateTimeShort(iso) {
  const key = localDateKey(iso);
  const t = formatTimeShort(iso);
  return key === 'unknown' ? t : `${key} ${t}`;
}

function historyAgentName(entry) {
  return entry.displayName || entry.sessionName || entry.label || entry.sessionId || 'unknown';
}

function renderHistoryStatsBar(summary) {
  if (!els.historyStatsBar || !summary) return;
  const maxBytes = summary.maxBytes || 0;
  const unsavedBytes = summary.unsavedBytes !== undefined ? summary.unsavedBytes : (summary.totalBytes || 0);
  const savedBytes = summary.savedBytes || 0;
  const pct = maxBytes > 0 ? Math.min(100, Math.round((unsavedBytes / maxBytes) * 100)) : 0;
  const retentionText = summary.retentionDays > 0 ? `Last ${summary.retentionDays} days` : 'No age limit';
  const usageText = maxBytes > 0
    ? `${formatBytes(unsavedBytes)} / ${formatBytes(maxBytes)} unsaved (${pct}%)`
    : `${formatBytes(unsavedBytes)} unsaved`;
  const savedMeta = savedBytes > 0 ? ` · ${formatBytes(savedBytes)} excluded from cap` : '';
  els.historyStatsBar.innerHTML = `
    <div class="history-stats-metrics">
      <span><strong>${summary.totalEntries || 0}</strong> archived snapshot(s)</span>
      <span class="pill pill-warn" title="Saved snapshots are exempt from age and size limits">★ ${summary.savedEntries || 0} saved${escapeHtml(savedMeta)}</span>
      <span class="muted">Retention: ${escapeHtml(retentionText)}</span>
    </div>
    <div class="history-usage-wrap">
      <span class="mono muted">${escapeHtml(usageText)}</span>
      ${maxBytes > 0 ? `<div class="history-usage-track"><div class="bar-fill ${barClass(pct)}" style="width:${pct}%"></div></div>` : ''}
    </div>
  `;
}

function updateHistoryAgentOptions(agents) {
  if (!els.historyAgentFilter) return;
  const prev = state.historyAgent;
  const opts = ['<option value="">All agents</option>'];
  for (const a of (agents || [])) {
    const selected = a.name === prev ? ' selected' : '';
    opts.push(`<option value="${escapeHtml(a.name)}"${selected}>${escapeHtml(a.name)} (${a.count})</option>`);
  }
  els.historyAgentFilter.innerHTML = opts.join('');
  if (prev && !(agents || []).some((a) => a.name === prev)) {
    state.historyAgent = '';
  }
}

function buildHistoryCardElement(baseEntry, opts = {}) {
  const showAgentPill = opts.showAgentPill !== false;
  const showFullDate = Boolean(opts.showFullDate);
  const slotKey = opts.slotKey || baseEntry.seriesKey || baseEntry.entryId;
  const snapshots = Array.isArray(baseEntry.snapshots) && baseEntry.snapshots.length > 0
    ? baseEntry.snapshots
    : [{ entryId: baseEntry.entryId, revision: baseEntry.revision || 1, timestamp: baseEntry.updatedAt || baseEntry.createdAt || baseEntry.recordedAt, saved: Boolean(baseEntry.saved) }];
  const entriesById = opts.entriesById || new Map();

  const selectedId = state.selectedHistorySnapshot.get(slotKey) || baseEntry.entryId;
  let activeSnapIdx = snapshots.findIndex((s) => s.entryId === selectedId);
  if (activeSnapIdx < 0) {
    activeSnapIdx = snapshots.findIndex((s) => s.entryId === baseEntry.entryId);
    if (activeSnapIdx < 0) activeSnapIdx = snapshots.length - 1;
    state.selectedHistorySnapshot.delete(slotKey);
  }
  const activeSnapSummary = snapshots[activeSnapIdx] || snapshots[snapshots.length - 1];
  const activeEntryId = activeSnapSummary.entryId;
  const isViewingPast = snapshots.length > 1 && activeSnapIdx < snapshots.length - 1;
  const resolvedEntry = state.snapshotCache.get(activeEntryId)
    || entriesById.get(activeEntryId)
    || (activeEntryId === baseEntry.entryId ? baseEntry : null);
  const entry = resolvedEntry || baseEntry;
  const activeSaved = Boolean(activeSnapSummary.saved);
  const otherSavedSnap = snapshots.find((s) => s.saved && s.entryId !== activeEntryId);
  const savedCountInSeries = snapshots.filter((s) => s.saved).length;

  const collapsed = state.collapsedHistory.has(slotKey);
  const el = document.createElement('article');
  el.className = `card card-${entry.type}${activeSaved ? ' card-saved' : ''}${isViewingPast ? ' card-past-snapshot' : ''}${collapsed ? ' card-collapsed' : ''}`;
  el.dataset.historyId = activeEntryId;

  const typePill = entry.type === 'cmd'
    ? '<span class="pill pill-cmd">CMD</span>'
    : `<span class="pill pill-visual">${escapeHtml(entry.type.toUpperCase())}</span>`;
  const targetPill = entry.target
    ? `<span class="pill pill-target">${escapeHtml(entry.target)}</span>`
    : '';
  const savedJumpPill = (!activeSaved && otherSavedSnap)
    ? `<button type="button" class="pill pill-warn pill-clickable" data-action="snap-jump-saved" title="Jump to saved snapshot in this series">★ ${savedCountInSeries} saved</button>`
    : '';
  const agentName = historyAgentName(entry);
  const agentPill = showAgentPill
    ? `<span class="pill pill-muted" title="Session ${escapeHtml(entry.sessionId || '')}${entry.workspace ? ` · ${entry.workspace}` : ''}${entry.tool ? ` · ${entry.tool}` : ''}">${escapeHtml(agentName)}</span>`
    : '';
  const titleHtml = entry.title ? `<span class="card-title">${escapeHtml(entry.title)}</span>` : '';

  let actionButtons = '';
  actionButtons += buildSnapshotNavHtml(snapshots, activeSnapIdx, isViewingPast);
  if (entry.type === 'cmd') {
    actionButtons += `<button class="btn btn-copy" data-action="copy-cmd">Copy command</button>`;
  } else if (entry.type === 'markdown') {
    actionButtons += `<button class="btn btn-ghost" data-action="copy-raw">Copy MD</button>`;
  }
  const saveLabel = activeSaved ? '★ Saved' : '☆ Save';
  const saveTitle = activeSaved
    ? 'This snapshot is saved (exempt from auto-pruning) — click to unsave'
    : 'Save this snapshot permanently';
  actionButtons += `<button class="btn btn-save${activeSaved ? ' saved' : ''}" data-action="toggle-save" title="${escapeHtml(saveTitle)}">${saveLabel}</button>`;
  actionButtons += `<a class="btn btn-download" href="/api/history/${encodeURIComponent(activeEntryId)}/download" download title="Save file to disk">${escapeHtml(downloadLabelForItem(entry))}</a>`;
  const ts = (resolvedEntry && (resolvedEntry.updatedAt || resolvedEntry.createdAt || resolvedEntry.recordedAt)) || activeSnapSummary.timestamp;
  const timeLabel = showFullDate ? formatDateTimeShort(ts) : formatTimeShort(ts);
  actionButtons += `<span class="muted small mono" title="${escapeHtml(ts || '')}">${escapeHtml(timeLabel)}</span>`;
  const sizeVal = (resolvedEntry && resolvedEntry.sizeBytes) || activeSnapSummary.sizeBytes;
  if (sizeVal) {
    actionButtons += `<span class="muted small mono">${escapeHtml(formatBytes(sizeVal))}</span>`;
  }
  actionButtons += `<button class="btn btn-ghost btn-icon" data-action="toggle-collapse" title="${collapsed ? 'Expand' : 'Collapse'}">${collapsed ? '▸' : '▾'}</button>`;
  actionButtons += `<button class="btn btn-danger-ghost btn-icon" data-action="delete" title="Delete this snapshot from history">×</button>`;

  const header = document.createElement('div');
  header.className = 'card-header';
  header.innerHTML = `
    <div class="card-title-group">${typePill}${targetPill}${savedJumpPill}${titleHtml}${agentPill}</div>
    <div class="card-actions">${actionButtons}</div>
  `;
  el.appendChild(header);

  if (!collapsed) {
    if (!resolvedEntry) {
      const loading = document.createElement('div');
      loading.className = 'card-body muted small';
      loading.textContent = 'Loading snapshot…';
      el.appendChild(loading);
      fetchSnapshotEntry(activeEntryId).then((loaded) => {
        if (loaded) {
          state.lastHistorySignature = '';
          renderHistory(true);
        }
      });
    } else {
      if (entry.note) {
        const note = document.createElement('div');
        note.className = 'card-note';
        note.textContent = entry.note;
        el.appendChild(note);
      }

      const body = document.createElement('div');
      body.className = 'card-body';

      if (entry.type === 'cmd') {
        const pre = document.createElement('pre');
        pre.className = 'cmd-pre';
        const code = document.createElement('code');
        code.textContent = entry.content || '';
        pre.appendChild(code);
        body.appendChild(pre);
      } else if (entry.type === 'markdown') {
        const mdDiv = document.createElement('div');
        mdDiv.className = 'md-body';
        mdDiv.innerHTML = renderMarkdown(entry.content || '');
        body.appendChild(mdDiv);
      } else if (entry.type === 'plot' && entry.asset) {
        const url = `/api/history/assets/${encodeURIComponent(entry.asset)}`;
        const wrap = document.createElement('div');
        wrap.className = 'plot-frame';
        const img = document.createElement('img');
        img.className = 'plot-img';
        img.loading = 'lazy';
        img.src = url;
        img.alt = entry.title || entry.originalName || 'Plot';
        const meta = document.createElement('div');
        meta.className = 'small muted';
        meta.innerHTML = `${escapeHtml(entry.originalName || entry.asset)} (${escapeHtml(formatBytes(entry.bytes || entry.sizeBytes))}) · <a href="${url}" target="_blank" rel="noopener noreferrer" style="color: var(--accent)">Open full size</a> · <a href="/api/history/${encodeURIComponent(activeEntryId)}/download" download style="color: var(--accent)">Download file</a>`;
        wrap.appendChild(img);
        wrap.appendChild(meta);
        body.appendChild(wrap);
      } else if (entry.type === 'html') {
        const cachedHtml = state.loadedHistoryHtml.get(activeEntryId)
          ?? (typeof entry.content === 'string' && !entry.contentOmitted ? entry.content : undefined);
        if (cachedHtml !== undefined) {
          const iframe = document.createElement('iframe');
          iframe.className = 'html-sandbox';
          iframe.setAttribute('sandbox', 'allow-scripts');
          iframe.setAttribute('referrerpolicy', 'no-referrer');
          iframe.style.height = `${entry.height || 420}px`;
          iframe.srcdoc = buildSandboxedSrcdoc(cachedHtml);
          body.appendChild(iframe);
        } else {
          const lazyBox = document.createElement('div');
          lazyBox.className = 'html-lazy-box';
          lazyBox.innerHTML = `
            <span class="small muted">Sandboxed HTML widget (${escapeHtml(formatBytes(entry.contentBytes || entry.sizeBytes))}) — click to render preview or download.</span>
            <button type="button" class="btn btn-primary" data-action="load-html">Render preview</button>
          `;
          body.appendChild(lazyBox);
          const loadBtn = lazyBox.querySelector('[data-action="load-html"]');
          if (loadBtn) {
            loadBtn.addEventListener('click', async () => {
              loadBtn.disabled = true;
              loadBtn.textContent = 'Loading…';
              const loaded = await fetchSnapshotEntry(activeEntryId, true);
              if (loaded) {
                state.lastHistorySignature = '';
                renderHistory(true);
              } else {
                loadBtn.disabled = false;
                loadBtn.textContent = 'Render preview';
              }
            });
          }
        }
      }

      el.appendChild(body);
      body.querySelectorAll('.md-code-copy').forEach((btn) => {
        btn.addEventListener('click', () => {
          copyText(decodeURIComponent(btn.dataset.copy || ''), btn);
        });
      });
    }
  }

  const selectHistorySnap = async (targetIdx) => {
    if (targetIdx < 0 || targetIdx >= snapshots.length) return;
    const targetId = snapshots[targetIdx].entryId;
    state.selectedHistorySnapshot.set(slotKey, targetId);
    if (!entriesById.has(targetId) && !state.snapshotCache.has(targetId)) {
      state.lastHistorySignature = '';
      renderHistory(true);
      await fetchSnapshotEntry(targetId);
    }
    state.lastHistorySignature = '';
    renderHistory(true);
  };
  const prevBtn = header.querySelector('[data-action="snap-prev"]');
  if (prevBtn) prevBtn.addEventListener('click', () => selectHistorySnap(activeSnapIdx - 1));
  const nextBtn = header.querySelector('[data-action="snap-next"]');
  if (nextBtn) nextBtn.addEventListener('click', () => selectHistorySnap(activeSnapIdx + 1));
  const latestBtn = header.querySelector('[data-action="snap-latest"]');
  if (latestBtn) latestBtn.addEventListener('click', () => selectHistorySnap(snapshots.length - 1));
  const jumpSavedBtn = header.querySelector('[data-action="snap-jump-saved"]');
  if (jumpSavedBtn && otherSavedSnap) {
    const idx = snapshots.findIndex((s) => s.entryId === otherSavedSnap.entryId);
    jumpSavedBtn.addEventListener('click', () => selectHistorySnap(idx));
  }

  const copyCmdBtn = header.querySelector('[data-action="copy-cmd"]');
  if (copyCmdBtn) {
    copyCmdBtn.addEventListener('click', () => copyText(entry.content || '', copyCmdBtn));
  }
  const copyRawBtn = header.querySelector('[data-action="copy-raw"]');
  if (copyRawBtn) {
    copyRawBtn.addEventListener('click', () => copyText(entry.content || '', copyRawBtn));
  }
  const saveBtn = header.querySelector('[data-action="toggle-save"]');
  if (saveBtn) {
    saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true;
      try {
        await fetch(`/api/history/${encodeURIComponent(activeEntryId)}/save`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ saved: !activeSaved }),
        });
        state.snapshotCache.delete(activeEntryId);
        state.lastCardsSignature = '';
        state.lastHistorySignature = '';
        await Promise.all([loadHistory(true), loadState(false)]);
      } finally {
        saveBtn.disabled = false;
      }
    });
  }
  const collapseBtn = header.querySelector('[data-action="toggle-collapse"]');
  if (collapseBtn) {
    collapseBtn.addEventListener('click', () => {
      if (state.collapsedHistory.has(slotKey)) {
        state.collapsedHistory.delete(slotKey);
      } else {
        state.collapsedHistory.add(slotKey);
      }
      renderHistory(true);
    });
  }
  const delBtn = header.querySelector('[data-action="delete"]');
  if (delBtn) {
    delBtn.addEventListener('click', async () => {
      if (activeSaved && !window.confirm('Delete this ★ Saved snapshot from history?')) return;
      state.snapshotCache.delete(activeEntryId);
      state.loadedHistoryHtml.delete(activeEntryId);
      if (state.selectedHistorySnapshot.get(slotKey) === activeEntryId) {
        state.selectedHistorySnapshot.delete(slotKey);
      }
      await fetch(`/api/history/${encodeURIComponent(activeEntryId)}`, { method: 'DELETE' });
      state.lastCardsSignature = '';
      state.lastHistorySignature = '';
      await Promise.all([loadHistory(true), loadState(false)]);
    });
  }
  return el;
}

function renderHistory(forceRender = false) {
  if (!els.historyList || !state.history) return;
  const { summary, agents, entries } = state.history;
  renderHistoryStatsBar(summary);
  updateHistoryAgentOptions(agents);

  const rawList = entries || [];
  const entriesById = new Map(rawList.map((e) => [e.entryId, e]));

  // In normal views, collapse snapshots of the same card series into one card with ◀/▶ arrows.
  // In "Saved ★" filter mode, show each saved snapshot individually (still with ◀/▶ arrows).
  let displayItems;
  if (state.historyFilter === 'saved') {
    displayItems = rawList.map((e) => ({ entry: e, slotKey: e.entryId }));
  } else {
    const seenSeries = new Set();
    displayItems = [];
    for (const e of rawList) {
      const sk = e.seriesKey || e.entryId;
      if (seenSeries.has(sk)) continue;
      seenSeries.add(sk);
      displayItems.push({ entry: e, slotKey: sk });
    }
  }

  const sig = JSON.stringify([
    state.historyFilter,
    state.historyGroupMode,
    state.historyAgent,
    state.historySearch.trim().toLowerCase(),
    displayItems.map(({ entry: e, slotKey }) => {
      const selId = state.selectedHistorySnapshot.get(slotKey) || e.entryId;
      const snaps = Array.isArray(e.snapshots) ? e.snapshots : [];
      return [
        slotKey,
        selId,
        e.updatedAt || e.createdAt || '',
        e.displayName || '',
        snaps.map((s) => `${s.entryId}:${s.saved ? 1 : 0}`).join(','),
        state.collapsedHistory.has(slotKey) ? 1 : 0,
        state.loadedHistoryHtml.has(selId) ? 1 : 0,
        state.snapshotCache.has(selId) ? 1 : 0,
      ];
    }),
  ]);
  if (!forceRender && sig === state.lastHistorySignature) {
    return;
  }
  state.lastHistorySignature = sig;

  if (displayItems.length === 0) {
    els.historyList.innerHTML = `
      <div class="empty-state">
        <p><strong>No history items${(summary && summary.totalEntries > 0) ? ' match the current filter' : ' recorded yet'}.</strong></p>
        <p class="small">Cards published to the scratchpad are automatically archived here as immutable snapshots (up to ${summary?.retentionDays || 30} days / ${formatBytes(summary?.maxBytes || 1024 * 1024 * 1024)} unsaved).<br />
        Click <strong>☆ Save</strong> on any snapshot to keep it permanently, or <strong>Download</strong> to save the file to disk.</p>
      </div>
    `;
    return;
  }

  els.historyList.innerHTML = '';

  if (state.historyGroupMode === 'flat') {
    const wrap = document.createElement('div');
    wrap.className = 'cards-list';
    for (const { entry, slotKey } of displayItems) {
      wrap.appendChild(buildHistoryCardElement(entry, { slotKey, entriesById, showAgentPill: true, showFullDate: true }));
    }
    els.historyList.appendChild(wrap);
    return;
  }

  if (state.historyGroupMode === 'agent-date') {
    const byAgent = new Map();
    for (const item of displayItems) {
      const name = historyAgentName(item.entry);
      if (!byAgent.has(name)) byAgent.set(name, []);
      byAgent.get(name).push(item);
    }
    for (const [agentName, items] of byAgent.entries()) {
      const group = document.createElement('section');
      group.className = 'history-group';
      const workspaces = Array.from(new Set(items.map((it) => it.entry.workspace).filter(Boolean)));
      const tools = Array.from(new Set(items.map((it) => it.entry.tool).filter(Boolean)));
      const metaTags = [...workspaces, ...tools].map((t) => `<span class="pill pill-muted">${escapeHtml(t)}</span>`).join('');
      const head = document.createElement('div');
      head.className = 'history-group-head';
      head.innerHTML = `
        <div class="history-group-title">${escapeHtml(agentName)} ${metaTags}</div>
        <span class="muted small">${items.length} item(s)</span>
      `;
      group.appendChild(head);

      const cardsWrap = document.createElement('div');
      cardsWrap.className = 'cards-list';
      for (const { entry, slotKey } of items) {
        cardsWrap.appendChild(buildHistoryCardElement(entry, { slotKey, entriesById, showAgentPill: false, showFullDate: true }));
      }
      group.appendChild(cardsWrap);
      els.historyList.appendChild(group);
    }
    return;
  }

  // Default: date-agent (Date descending -> Agent name)
  const byDate = new Map();
  for (const item of displayItems) {
    const ts = item.entry.updatedAt || item.entry.createdAt || item.entry.recordedAt;
    const dk = localDateKey(ts);
    if (!byDate.has(dk)) byDate.set(dk, new Map());
    const agentMap = byDate.get(dk);
    const agentName = historyAgentName(item.entry);
    if (!agentMap.has(agentName)) agentMap.set(agentName, []);
    agentMap.get(agentName).push(item);
  }

  for (const [dateKey, agentMap] of byDate.entries()) {
    const dayCount = Array.from(agentMap.values()).reduce((acc, arr) => acc + arr.length, 0);
    const group = document.createElement('section');
    group.className = 'history-group';

    const head = document.createElement('div');
    head.className = 'history-group-head';
    head.innerHTML = `
      <div class="history-group-title">${escapeHtml(formatDateHeading(dateKey))}</div>
      <span class="muted small">${dayCount} item(s) · ${agentMap.size} agent(s)</span>
    `;
    group.appendChild(head);

    for (const [agentName, items] of agentMap.entries()) {
      const sub = document.createElement('div');
      sub.className = 'history-subgroup';
      const first = (items[0] && items[0].entry) || {};
      const ctx = [first.workspace, first.tool].filter(Boolean).join(' · ');
      const subHead = document.createElement('div');
      subHead.className = 'history-subgroup-head';
      subHead.innerHTML = `
        <div class="history-subgroup-title">
          <span>${escapeHtml(agentName)}</span>
          ${ctx ? `<span class="pill pill-muted">${escapeHtml(ctx)}</span>` : ''}
        </div>
        <span class="small">${items.length} item(s)</span>
      `;
      sub.appendChild(subHead);

      const cardsWrap = document.createElement('div');
      cardsWrap.className = 'cards-list';
      for (const { entry, slotKey } of items) {
        cardsWrap.appendChild(buildHistoryCardElement(entry, { slotKey, entriesById, showAgentPill: false, showFullDate: false }));
      }
      sub.appendChild(cardsWrap);
      group.appendChild(sub);
    }

    els.historyList.appendChild(group);
  }
}

async function loadHistory(forceRender = false) {
  const params = new URLSearchParams();
  if (state.historyFilter === 'saved') {
    params.set('saved', '1');
  } else if (state.historyFilter && state.historyFilter !== 'all') {
    params.set('type', state.historyFilter);
  }
  if (state.historyAgent) params.set('agent', state.historyAgent);
  if (state.historySearch.trim()) params.set('q', state.historySearch.trim());
  try {
    const res = await fetch(`/api/history?${params.toString()}`, { cache: 'no-store' });
    if (!res.ok) return;
    state.history = await res.json();
    if (els.tabHistoryCount && state.history.summary) {
      els.tabHistoryCount.textContent = String(state.history.summary.totalEntries || 0);
    }
    renderHistory(forceRender);
  } catch {
    // ignore transient network errors
  }
}

function barClass(pct) {
  if (pct >= 85) return 'high';
  if (pct >= 65) return 'warn';
  return '';
}

function renderResources(data) {
  // Local Host
  const host = data.host;
  if (host) {
    els.hostUptime.textContent = formatUptime(host.uptimeSec);
    const memPct = host.memory.totalBytes > 0
      ? Math.round((host.memory.usedBytes / host.memory.totalBytes) * 100)
      : 0;
    const loadPct = host.cpus > 0 ? Math.min(100, Math.round((host.loadavg[0] / host.cpus) * 100)) : 0;
    let html = `
      <div class="bar-row">
        <div class="bar-head"><span>CPU Load (${host.cpus} cores)</span><span class="mono">${host.loadavg.join(' / ')}</span></div>
        <div class="bar-track"><div class="bar-fill ${barClass(loadPct)}" style="width:${loadPct}%"></div></div>
      </div>
      <div class="bar-row">
        <div class="bar-head"><span>Memory</span><span class="mono">${formatBytes(host.memory.usedBytes)} / ${formatBytes(host.memory.totalBytes)} (${memPct}%)</span></div>
        <div class="bar-track"><div class="bar-fill ${barClass(memPct)}" style="width:${memPct}%"></div></div>
      </div>
    `;
    if (host.gpus && host.gpus.length > 0) {
      for (const g of host.gpus) {
        const vramPct = g.memoryTotalMiB > 0 ? Math.round((g.memoryUsedMiB / g.memoryTotalMiB) * 100) : 0;
        html += `
          <div class="bar-row">
            <div class="bar-head"><span>GPU ${g.index}: ${escapeHtml(g.name)} (${g.temperatureC}°C)</span><span class="mono">${g.utilizationPct}% · ${g.memoryUsedMiB}/${g.memoryTotalMiB} MiB</span></div>
            <div class="bar-track"><div class="bar-fill ${barClass(vramPct)}" style="width:${vramPct}%"></div></div>
          </div>
        `;
      }
    }
    els.hostDetails.innerHTML = html;
  }

  // Locks
  const locks = data.locks || [];
  els.locksCount.textContent = String(locks.length);
  if (locks.length === 0) {
    els.locksList.innerHTML = '<div class="muted small">No active resource locks.</div>';
  } else {
    els.locksList.innerHTML = `<table class="data-table">
      <thead><tr><th>Resource</th><th>Owner</th><th>Remaining</th><th>Reason</th></tr></thead>
      <tbody>
        ${locks.map((l) => `<tr>
          <td class="mono">${escapeHtml(l.resource)}</td>
          <td title="${escapeHtml(l.ownerSessionId)}">${escapeHtml(l.ownerDisplayName || l.ownerLabel || l.ownerSessionId)}</td>
          <td class="mono">${escapeHtml(formatRemaining(l.expiresAt))}</td>
          <td>${escapeHtml(l.reason || '—')}</td>
        </tr>`).join('')}
      </tbody>
    </table>`;
  }

  // Sessions + Containers merged
  const sessions = data.sessions || [];
  const containers = data.containers || [];
  const containerBySession = new Map();
  const unmatchedContainers = [];
  for (const c of containers) {
    if (c.sessionId) {
      containerBySession.set(c.sessionId, c);
    } else {
      unmatchedContainers.push(c);
    }
  }
  els.containersNote.textContent = `${sessions.length} coord session(s) · ${containers.length} running container(s)`;

  if (sessions.length === 0 && unmatchedContainers.length === 0) {
    els.sessionsList.innerHTML = '<div class="muted small">No active Devcon sessions detected.</div>';
  } else {
    const rows = [];
    for (const s of sessions) {
      const c = containerBySession.get(s.sessionId);
      const flags = [];
      if (s.flags?.gpu) flags.push('<span class="pill pill-visual">gpu</span>');
      if (s.flags?.cgroup) flags.push('<span class="pill pill-target">cgroup</span>');
      if (s.flags?.networkHost) flags.push('<span class="pill pill-muted">host-net</span>');
      if (s.envName) flags.push(`<span class="pill pill-muted">${escapeHtml(s.envName)}</span>`);
      const statsText = c
        ? `<span class="mono">${escapeHtml(c.cpuPct || '—')} CPU · ${escapeHtml(c.memUsage || '—')} · ${escapeHtml(c.pids || '—')} pids</span>`
        : '<span class="muted small">no docker stats</span>';
      const statusText = s.status?.text
        ? `${escapeHtml(s.status.text)} <span class="muted small">(${escapeHtml(formatAge(s.status.updatedAt))})</span>`
        : '<span class="muted">—</span>';
      const displayName = s.displayName || s.label || s.sessionId;
      rows.push(`<tr>
        <td>
          <span title="Session ID: ${escapeHtml(s.sessionId)}"><strong>${escapeHtml(displayName)}</strong></span>
          <button type="button" class="btn btn-ghost btn-tiny" data-rename-id="${escapeHtml(s.sessionId)}" data-rename-current="${escapeHtml(displayName)}" title="Rename session">✎</button>
        </td>
        <td>${escapeHtml(s.workspace || '—')} <span class="muted">· ${escapeHtml(s.tool || '')}</span></td>
        <td>${flags.join(' ') || '<span class="muted">—</span>'}</td>
        <td>${statsText}</td>
        <td>${statusText}</td>
      </tr>`);
    }
    for (const c of unmatchedContainers) {
      rows.push(`<tr>
        <td class="mono">${escapeHtml(c.name || c.id)}</td>
        <td>${escapeHtml(c.workspace || c.image)} <span class="muted small">(container)</span></td>
        <td><span class="pill pill-muted">${escapeHtml(c.tool || 'docker')}</span></td>
        <td class="mono">${escapeHtml(c.cpuPct || '—')} CPU · ${escapeHtml(c.memUsage || '—')} · ${escapeHtml(c.pids || '—')} pids</td>
        <td class="muted small">${escapeHtml(c.status || '')}</td>
      </tr>`);
    }
    els.sessionsList.innerHTML = `<table class="data-table">
      <thead><tr><th>Session</th><th>Workspace / Tool</th><th>Flags</th><th>Usage</th><th>Status</th></tr></thead>
      <tbody>${rows.join('')}</tbody>
    </table>`;
    els.sessionsList.querySelectorAll('[data-rename-id]').forEach((btn) => {
      btn.addEventListener('click', () => promptRenameSession(btn.dataset.renameId, btn.dataset.renameCurrent));
    });
  }

  // Remotes
  const profiles = data.sshProfiles || [];
  if (profiles.length === 0) {
    els.remotesList.innerHTML = '<div class="muted small">No scoped SSH profiles configured yet. Add one with <code>devcon ssh add &lt;alias&gt;</code>.</div>';
  } else {
    els.remotesList.innerHTML = `<div class="remote-grid">${profiles.map((p) => {
      const busy = state.refreshingRemotes.has(p.name);
      const badges = [];
      if (p.proxyJump) badges.push(`<span class="pill pill-muted">via ${escapeHtml(p.proxyJump)}</span>`);
      if (p.sandbox?.cgroup) badges.push('<span class="pill pill-target">cgroup</span>');
      if (p.sandbox?.gpu) badges.push('<span class="pill pill-visual">gpu</span>');
      if (p.sandbox?.image) badges.push(`<span class="pill pill-muted">${escapeHtml(p.sandbox.image)}</span>`);

      let probeBody = '<div class="muted small">Not probed yet. Click Refresh to check status.</div>';
      if (p.probe) {
        if (!p.probe.ok) {
          probeBody = `<div class="small"><span class="pill pill-err">unreachable</span> <span class="muted">${escapeHtml(p.probe.error || 'SSH failed')} (${escapeHtml(formatAge(p.probe.checkedAt))})</span></div>`;
        } else {
          const pr = p.probe;
          const memStr = pr.memory
            ? `${formatBytes(pr.memory.usedBytes)} / ${formatBytes(pr.memory.totalBytes)}`
            : '—';
          const loadStr = pr.loadavg ? `${pr.loadavg.join(' / ')}${pr.cpus ? ` (${pr.cpus}c)` : ''}` : (pr.uptime || '—');
          const locksStr = pr.locks && pr.locks.length > 0
            ? pr.locks.map((l) => `${l.resource} (${l.ownerLabel || l.ownerSessionId}, ${formatRemaining(l.expiresAt)})`).join(', ')
            : 'none';
          probeBody = `
            <div class="small" style="margin-bottom:6px"><span class="pill pill-cmd">online</span> <span class="muted">checked ${escapeHtml(formatAge(pr.checkedAt))}</span></div>
            <div class="small"><strong>Load:</strong> <span class="mono">${escapeHtml(loadStr)}</span></div>
            <div class="small"><strong>RAM:</strong> <span class="mono">${escapeHtml(memStr)}</span></div>
            ${pr.disk ? `<div class="small"><strong>Disk (/workspace):</strong> <span class="mono">${escapeHtml(pr.disk)}</span></div>` : ''}
            <div class="small"><strong>Remote locks:</strong> <span class="mono">${escapeHtml(locksStr)}</span></div>
            ${pr.bgStatus ? `<pre>${escapeHtml(pr.bgStatus)}</pre>` : ''}
          `;
        }
      }

      return `<div class="remote-box">
        <div class="remote-box-head">
          <div>
            <strong>${escapeHtml(p.name)}</strong>
            <span class="muted small mono"> ${escapeHtml(p.user)}@${escapeHtml(p.hostName)}${p.port !== 22 ? `:${p.port}` : ''}</span>
          </div>
          <button class="btn btn-ghost" data-refresh-remote="${escapeHtml(p.name)}" ${busy ? 'disabled' : ''}>${busy ? 'Checking…' : 'Refresh'}</button>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">${badges.join('')}</div>
        ${probeBody}
      </div>`;
    }).join('')}</div>`;

    els.remotesList.querySelectorAll('[data-refresh-remote]').forEach((btn) => {
      btn.addEventListener('click', () => refreshRemote(btn.dataset.refreshRemote));
    });
  }

  // Board messages
  const board = data.board || [];
  els.boardCount.textContent = String(board.length);
  if (board.length === 0) {
    els.boardList.innerHTML = '<div class="muted small">No coordination board messages.</div>';
  } else {
    els.boardList.innerHTML = board.map((m) => `
      <div class="board-item">
        <div class="small muted">
          <span title="${escapeHtml(m.sessionId || '')}">${escapeHtml(m.displayName || m.label || m.sessionId || 'agent')}</span>
          ${m.topic ? ` · <span class="pill pill-muted">${escapeHtml(m.topic)}</span>` : ''}
          · ${escapeHtml(formatAge(m.ts))}
        </div>
        <div>${escapeHtml(m.text)}</div>
      </div>
    `).join('');
  }
}

function renderAll() {
  if (!state.data) return;
  renderSummaryStrip(state.data);
  renderCards(state.data);
  renderResources(state.data);
}

async function loadState(force = false) {
  try {
    const res = await fetch(`/api/state${force ? '?force=1' : ''}`, { cache: 'no-store' });
    if (!res.ok) return;
    state.data = await res.json();
    renderAll();
  } catch {
    // ignore transient network errors
  }
}

async function refreshRemote(name) {
  const names = name ? [name] : (state.data?.sshProfiles || []).map((p) => p.name);
  for (const n of names) state.refreshingRemotes.add(n);
  els.refreshRemotesBtn.disabled = true;
  renderResources(state.data || {});
  try {
    const res = await fetch('/api/remotes/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(name ? { name } : {}),
    });
    if (res.ok) {
      const payload = await res.json();
      if (state.data && Array.isArray(payload.sshProfiles)) {
        state.data.sshProfiles = payload.sshProfiles;
      }
    }
  } finally {
    for (const n of names) state.refreshingRemotes.delete(n);
    els.refreshRemotesBtn.disabled = false;
    renderAll();
  }
}

function connectEvents() {
  const es = new EventSource('/api/events');
  es.addEventListener('connected', () => {
    els.liveIndicator.textContent = 'live';
    els.liveIndicator.className = 'live-dot connected';
  });
  es.addEventListener('update', () => {
    loadState(false);
    if (state.activeTab === 'history') {
      loadHistory(false);
    }
  });
  es.onerror = () => {
    els.liveIndicator.textContent = 'reconnecting';
    els.liveIndicator.className = 'live-dot disconnected';
  };
}

// Tabs
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    state.activeTab = tab.dataset.tab;
    document.querySelectorAll('.tab').forEach((t) => {
      const active = t.dataset.tab === state.activeTab;
      t.classList.toggle('active', active);
      t.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.panel').forEach((p) => {
      p.classList.toggle('active', p.id === `panel-${state.activeTab}`);
    });
    if (state.activeTab === 'history') {
      loadHistory(true);
    }
  });
});

// History filters
document.querySelectorAll('.history-filter-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.historyFilter = btn.dataset.hfilter;
    document.querySelectorAll('.history-filter-btn').forEach((b) => b.classList.toggle('active', b === btn));
    loadHistory(true);
  });
});

if (els.historyGroupMode) {
  els.historyGroupMode.addEventListener('change', () => {
    state.historyGroupMode = els.historyGroupMode.value;
    renderHistory(true);
  });
}

if (els.historyAgentFilter) {
  els.historyAgentFilter.addEventListener('change', () => {
    state.historyAgent = els.historyAgentFilter.value;
    loadHistory(true);
  });
}

if (els.historySearchInput) {
  let historySearchTimer = null;
  els.historySearchInput.addEventListener('input', () => {
    state.historySearch = els.historySearchInput.value;
    if (historySearchTimer) clearTimeout(historySearchTimer);
    historySearchTimer = setTimeout(() => loadHistory(true), 150);
  });
}

if (els.clearHistoryBtn) {
  els.clearHistoryBtn.addEventListener('click', async () => {
    const total = state.history?.summary?.totalEntries || 0;
    const saved = state.history?.summary?.savedEntries || 0;
    const unsaved = Math.max(0, total - saved);
    if (unsaved === 0) return;
    if (!window.confirm(`Clear ${unsaved} unsaved history item(s)? (${saved} ★ Saved item(s) will be kept.)`)) return;
    await fetch('/api/history/clear', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ includeSaved: false }),
    });
    state.lastHistorySignature = '';
    await Promise.all([loadHistory(true), loadState(false)]);
  });
}

// Scratchpad filters
document.querySelectorAll('.filter-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.filterType = btn.dataset.filter;
    document.querySelectorAll('.filter-btn').forEach((b) => b.classList.toggle('active', b === btn));
    renderCards(state.data || { cards: [] });
  });
});

els.sessionFilter.addEventListener('change', () => {
  state.filterSession = els.sessionFilter.value;
  renderCards(state.data || { cards: [] });
});

els.searchInput.addEventListener('input', () => {
  state.search = els.searchInput.value;
  renderCards(state.data || { cards: [] });
});

els.clearCardsBtn.addEventListener('click', async () => {
  const count = (state.data?.cards || []).length;
  if (count === 0) return;
  if (!window.confirm(`Clear all ${count} scratchpad card(s)?`)) return;
  await fetch('/api/cards/clear', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  await loadState();
});

els.refreshAllBtn.addEventListener('click', () => {
  loadState(true);
  if (state.activeTab === 'history') loadHistory(true);
});
els.refreshRemotesBtn.addEventListener('click', () => refreshRemote());

loadState(true);
connectEvents();
setInterval(() => loadState(false), 5000);
