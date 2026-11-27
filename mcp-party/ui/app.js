import { renderMarkdown, escapeHtml, stripAttributionTags } from './markdown.js';

// ---------- Auth token ----------
const params = new URLSearchParams(location.search);
const token = params.get('t') || sessionStorage.getItem('party-token') || '';
if (token) {
  try { sessionStorage.setItem('party-token', token); } catch {}
}

// ---------- DOM refs ----------
const connDot = document.getElementById('connDot');
const projectNameEl = document.getElementById('projectName');
const fakeBadge = document.getElementById('fakeBadge');
const seatPillsEl = document.getElementById('seatPills');
const hudPill = document.getElementById('hudPill');
const themeToggle = document.getElementById('themeToggle');
const paletteBtn = document.getElementById('paletteBtn');
const stage = document.getElementById('stage');
const stageInner = document.getElementById('stageInner');
const emptyState = document.getElementById('emptyState');
const targetGroup = document.getElementById('targetGroup');
const offlineHint = document.getElementById('offlineHint');
const jumpLatestBtn = document.getElementById('jumpLatestBtn');
const composerForm = document.getElementById('composerForm');
const promptInput = document.getElementById('promptInput');
const sendBtn = document.getElementById('sendBtn');
const stopBtn = document.getElementById('stopBtn');
const palette = document.getElementById('palette');
const paletteInput = document.getElementById('paletteInput');
const paletteList = document.getElementById('paletteList');

// ---------- State ----------
const state = {
  target: 'both', // 'both' | 'claude' | 'gemini'
  projectRoot: '',
  seats: new Map(),
  usage: {},
  groups: new Map(), // turn_group -> { el, gridEl, mode, sourceGroup, turns: Map, convergeBarEl }
  turns: new Map(),  // turn_id -> { el, seat, kind, groupId, text, streaming, startedAt, timerId, bodyEl, proseEl, toolsEl, footEl, tools: Map }
  autoScroll: true,
  hasUnreadBelow: false,
  sending: false,
  lastSeq: 0,
};

// ---------- Helpers ----------
function fmtTokens(n) {
  if (!n) return '0 tok';
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k tok`;
  return `${n} tok`;
}

function fmtTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function anyStreaming() {
  for (const t of state.turns.values()) {
    if (t.streaming) return true;
  }
  return false;
}

function updateStopVisibility() {
  const busy = anyStreaming();
  stopBtn.hidden = !busy;
  composerForm.classList.toggle('busy', busy);
  renderSeatPills();
}

function updateJumpPill() {
  if (state.autoScroll) {
    state.hasUnreadBelow = false;
    jumpLatestBtn.hidden = true;
    jumpLatestBtn.classList.remove('has-new');
    jumpLatestBtn.textContent = 'Jump to latest ↓';
    return;
  }
  const hasOverflow = stage.scrollHeight - stage.clientHeight > 64;
  jumpLatestBtn.hidden = !hasOverflow;
  jumpLatestBtn.classList.toggle('has-new', state.hasUnreadBelow);
  jumpLatestBtn.textContent = state.hasUnreadBelow ? 'New output ↓' : 'Jump to latest ↓';
}

function scrollToBottomIfPinned(isNewOutput = false) {
  if (!state.autoScroll) {
    if (isNewOutput) {
      state.hasUnreadBelow = true;
      updateJumpPill();
    }
    return;
  }
  stage.scrollTop = stage.scrollHeight;
}

stage.addEventListener('scroll', () => {
  const gap = stage.scrollHeight - stage.scrollTop - stage.clientHeight;
  state.autoScroll = gap < 48;
  updateJumpPill();
});

jumpLatestBtn.addEventListener('click', () => {
  state.autoScroll = true;
  state.hasUnreadBelow = false;
  stage.scrollTo({ top: stage.scrollHeight, behavior: 'smooth' });
  updateJumpPill();
});

async function apiCmd(body) {
  let res;
  try {
    res = await fetch('/api/cmd', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Party-Token': token,
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    const msg = err?.message || 'Network error — could not reach Studio server';
    showNotice('error', msg);
    return { ok: false, error: msg };
  }
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || data.ok === false) {
    showNotice('error', data.error || `Command failed (HTTP ${res.status})`);
  }
  return data;
}

function seatHasStreamingTurn(seatId) {
  for (const t of state.turns.values()) {
    if (t.streaming && t.seat === seatId) return true;
  }
  return false;
}

function updateOfflineHint() {
  const targets = state.target === 'both' ? ['claude', 'gemini'] : [state.target];
  const down = targets.map((id) => state.seats.get(id)).filter((s) => s && s.state === 'offline');
  if (!down.length) {
    offlineHint.hidden = true;
    return;
  }
  const names = down.map((s) => s.label || s.id).join(' & ');
  offlineHint.textContent = `${names} offline — click header pill to restart`;
  offlineHint.hidden = false;
}

// ---------- Header rendering ----------
function renderSeatPills() {
  seatPillsEl.innerHTML = '';
  for (const seat of state.seats.values()) {
    const busy = seat.state === 'busy' || seatHasStreamingTurn(seat.id);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `seat-pill ${busy ? 'streaming' : seat.state === 'offline' ? 'error' : 'ready'}`;
    btn.dataset.seat = seat.id;
    btn.title = seat.detail || `${seat.label}: ${busy ? 'busy' : seat.state}${seat.state === 'offline' ? ' (click to restart)' : ''}`;
    btn.innerHTML = `<span class="dot" aria-hidden="true"></span><span>${escapeHtml(seat.label || seat.id)}</span>`;
    if (seat.state === 'offline') {
      btn.addEventListener('click', () => apiCmd({ cmd: 'restart', seat: seat.id }));
    }
    seatPillsEl.appendChild(btn);
  }
  updateOfflineHint();
}

function renderHud() {
  // C7: Never show a fake $0 for Gemini (agy doesn't report USD cost)
  const parts = [];
  const claude = state.usage.claude;
  const gemini = state.usage.gemini;
  if (claude && (claude.cost_usd > 0 || claude.input_tokens > 0 || claude.output_tokens > 0)) {
    const cTot = (claude.input_tokens || 0) + (claude.output_tokens || 0);
    parts.push(claude.cost_usd > 0 ? `$${claude.cost_usd.toFixed(2)} Claude` : `${fmtTokens(cTot)} Claude`);
  }
  if (gemini && (gemini.input_tokens > 0 || gemini.output_tokens > 0)) {
    const gTot = (gemini.input_tokens || 0) + (gemini.output_tokens || 0);
    parts.push(`${fmtTokens(gTot)} Gemini`);
  }
  if (parts.length) {
    hudPill.textContent = parts.join(' · ');
    hudPill.hidden = false;
  } else {
    hudPill.hidden = true;
  }
}

function showNotice(level, text) {
  emptyState.hidden = true;
  const div = document.createElement('div');
  div.className = 'error-banner';
  div.role = 'alert';
  div.innerHTML = `<span>${escapeHtml(text)}</span><button type="button" class="code-copy" aria-label="Dismiss">✕</button>`;
  div.querySelector('button').addEventListener('click', () => div.remove());
  stageInner.appendChild(div);
  scrollToBottomIfPinned();
}

// ---------- Turn & Group rendering ----------
function ensureGroup(turnGroup, { userText, to, mode, ts, sourceGroup } = {}) {
  if (state.groups.has(turnGroup)) return state.groups.get(turnGroup);
  emptyState.hidden = true;

  // If this is a converge group, attach it inside its source group for visual continuity
  if (sourceGroup && state.groups.has(sourceGroup)) {
    const parent = state.groups.get(sourceGroup);
    const wrap = document.createElement('div');
    wrap.className = 'responses-grid single';
    parent.el.appendChild(wrap);
    const entry = { el: parent.el, gridEl: wrap, mode: 'converge', sourceGroup, turns: new Map(), convergeBarEl: null };
    state.groups.set(turnGroup, entry);
    return entry;
  }

  const section = document.createElement('section');
  section.className = 'turn-group';
  section.dataset.group = turnGroup;

  if (userText) {
    const promptEl = document.createElement('div');
    promptEl.className = 'prompt-card';
    const targetLabel = mode === 'compare' ? '@both · blind' : `@${(to || []).join(', ')}`;
    promptEl.innerHTML = `
      <div class="prompt-meta">
        <span>You</span>
        <span class="prompt-target">${escapeHtml(targetLabel)}</span>
        <span>${escapeHtml(fmtTime(ts))}</span>
      </div>
      <div class="prompt-text">${escapeHtml(userText)}</div>
    `;
    section.appendChild(promptEl);
  }

  const gridEl = document.createElement('div');
  gridEl.className = `responses-grid${mode === 'compare' ? '' : ' single'}`;
  section.appendChild(gridEl);
  stageInner.appendChild(section);

  const entry = { el: section, gridEl, mode: mode || 'chat', turns: new Map(), convergeBarEl: null };
  state.groups.set(turnGroup, entry);
  scrollToBottomIfPinned();
  return entry;
}

function createTurnCard(ev) {
  if (state.turns.has(ev.turn_id)) return state.turns.get(ev.turn_id);
  const group = ensureGroup(ev.turn_group, {
    mode: ev.kind === 'compare' ? 'compare' : ev.kind === 'converge' ? 'converge' : 'chat',
    sourceGroup: ev.source_group,
  });
  // If converging a parent compare group (including during SSE replay), remove its Converge action bar & dim source cards
  if (ev.kind === 'converge' && ev.source_group && state.groups.has(ev.source_group)) {
    const parent = state.groups.get(ev.source_group);
    parent.converged = true;
    parent.convergeBarEl?.remove();
    parent.convergeBarEl = null;
    parent.gridEl?.classList.add('converged-source');
  }

  const isConverge = ev.kind === 'converge';
  const card = document.createElement('article');
  card.className = 'agent-card streaming';
  card.dataset.seat = isConverge ? 'converged' : ev.seat;
  card.dataset.turn = ev.turn_id;

  const seatObj = state.seats.get(ev.seat);
  const displayName = isConverge
    ? `Synthesized Answer (via ${seatObj?.label || ev.seat})`
    : (seatObj?.label || ev.seat);
  const badgeHtml = ev.kind === 'compare'
    ? '<span class="badge blind">Blind · independent</span>'
    : isConverge
      ? `<span class="attr-legend" aria-label="Attribution key">
           <span><span class="attr-dot" data-src="claude"></span>Claude</span>
           <span><span class="attr-dot" data-src="gemini"></span>Gemini</span>
           <span><span class="attr-dot" data-src="both"></span>Both</span>
         </span>`
      : '';

  card.innerHTML = `
    <div class="agent-card-head">
      <span class="agent-name">${escapeHtml(displayName)}</span>
      <span class="card-badges">${badgeHtml}</span>
    </div>
    <div class="agent-card-body">
      <div class="tool-list"></div>
      <div class="thinking-row">
        <div class="thinking-shimmer" aria-hidden="true"></div>
        <span class="thinking-elapsed">Thinking… 0s</span>
      </div>
      <div class="prose" hidden></div>
    </div>
    <div class="agent-card-foot"></div>
  `;

  group.gridEl.appendChild(card);

  const startedAt = Date.now();
  const thinkingEl = card.querySelector('.thinking-row');
  const elapsedEl = card.querySelector('.thinking-elapsed');
  const timerId = setInterval(() => {
    const s = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
    elapsedEl.textContent = `Thinking… ${s}s`;
  }, 1000);

  const turn = {
    el: card,
    seat: ev.seat,
    kind: ev.kind,
    groupId: ev.turn_group,
    text: '',
    streaming: true,
    startedAt,
    timerId,
    thinkingEl,
    bodyEl: card.querySelector('.agent-card-body'),
    proseEl: card.querySelector('.prose'),
    toolsEl: card.querySelector('.tool-list'),
    footEl: card.querySelector('.agent-card-foot'),
    badgeWrap: card.querySelector('.card-badges'),
    tools: new Map(),
  };

  state.turns.set(ev.turn_id, turn);
  group.turns.set(ev.turn_id, turn);
  updateStopVisibility();
  if (isConverge) {
    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } else {
    scrollToBottomIfPinned();
  }
  return turn;
}

function renderTurnProse(turn) {
  if (turn.thinkingEl && !turn.thinkingEl.hidden) {
    turn.thinkingEl.hidden = true;
    clearInterval(turn.timerId);
  }
  turn.proseEl.hidden = false;
  turn.proseEl.innerHTML = renderMarkdown(turn.text, { projectRoot: state.projectRoot });
  scrollToBottomIfPinned(true);
}

function applyCapIfNeeded(turn) {
  // C8: Cap long compare columns at 70vh with soft fade + Expand button
  if (turn.kind !== 'compare') return;
  const maxPx = Math.round(window.innerHeight * 0.7);
  if (turn.bodyEl.scrollHeight > maxPx + 40 && !turn.el.querySelector('.expand-btn')) {
    turn.el.classList.add('capped');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'expand-btn';
    btn.textContent = 'Expand full answer';
    btn.addEventListener('click', () => {
      const capped = turn.el.classList.toggle('capped');
      btn.textContent = capped ? 'Expand full answer' : 'Collapse';
    });
    turn.el.insertBefore(btn, turn.footEl);
  }
}

function renderToolChip(ev) {
  const turn = state.turns.get(ev.turn_id);
  if (!turn) return;
  let chip = turn.tools.get(ev.tool_id);
  if (!chip) {
    chip = document.createElement('details');
    chip.className = 'tool-chip running';
    chip.innerHTML = `
      <summary>
        <span class="tool-glyph" aria-hidden="true">●</span>
        <span class="tool-summary">${escapeHtml(ev.summary || ev.name)}</span>
      </summary>
      <pre class="tool-chip-detail"></pre>
    `;
    turn.toolsEl.appendChild(chip);
    turn.tools.set(ev.tool_id, chip);
  }

  chip.querySelector('.tool-summary').textContent = ev.summary || ev.name;
  const glyph = chip.querySelector('.tool-glyph');
  if (ev.phase === 'end') {
    chip.classList.remove('running');
    chip.classList.add(ev.is_error ? 'error' : 'done');
    glyph.textContent = ev.is_error ? '✕' : '✓';
  }
  const detailLines = [];
  if (ev.input !== undefined) detailLines.push(`input: ${typeof ev.input === 'string' ? ev.input : JSON.stringify(ev.input, null, 2)}`);
  if (ev.output !== undefined) detailLines.push(`output: ${typeof ev.output === 'string' ? ev.output : JSON.stringify(ev.output, null, 2)}`);
  if (detailLines.length) {
    chip.querySelector('.tool-chip-detail').textContent = detailLines.join('\n\n');
  }
  scrollToBottomIfPinned();
}

function showConvergeBar(turnGroup) {
  const group = state.groups.get(turnGroup);
  if (!group || group.mode !== 'compare' || group.convergeBarEl || group.converged) return;

  const bar = document.createElement('div');
  bar.className = 'converge-bar';
  bar.innerHTML = `
    <button type="button" class="converge-btn" title="Merge both answers into one, with attribution">Converge</button>
    <button type="button" class="subtle-btn" data-copy-both>Copy both</button>
  `;
  const btn = bar.querySelector('.converge-btn');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = 'Converging…';
    const res = await apiCmd({ cmd: 'converge', turn_group: turnGroup });
    if (!res?.ok) {
      btn.disabled = false;
      btn.textContent = 'Converge';
    } else {
      bar.remove();
    }
  });
  bar.querySelector('[data-copy-both]').addEventListener('click', (e) => {
    const combined = [...group.turns.values()]
      .map((t) => `## ${t.seat}\n\n${stripAttributionTags(t.text)}`)
      .join('\n\n---\n\n');
    navigator.clipboard?.writeText(combined).then(() => {
      e.target.textContent = 'Copied';
      setTimeout(() => { e.target.textContent = 'Copy both'; }, 1200);
    });
  });

  group.el.appendChild(bar);
  group.convergeBarEl = bar;
  scrollToBottomIfPinned();
}

// ---------- Event dispatcher ----------
function handleEvent(ev) {
  if (!ev || typeof ev !== 'object') return;
  if (ev.seq && ev.seq <= state.lastSeq) return;
  if (ev.seq) state.lastSeq = ev.seq;

  switch (ev.type) {
    case 'seat':
      if (ev.seat) {
        state.seats.set(ev.seat.id, ev.seat);
        renderSeatPills();
      }
      break;

    case 'user':
      ensureGroup(ev.turn_group, { userText: ev.text, to: ev.to, mode: ev.mode, ts: ev.ts });
      break;

    case 'converge_start':
      ensureGroup(ev.turn_group, { mode: 'converge', sourceGroup: ev.source_group });
      break;

    case 'turn_start':
      createTurnCard(ev);
      break;

    case 'delta': {
      const turn = state.turns.get(ev.turn_id);
      if (!turn) break;
      turn.text += ev.text || '';
      renderTurnProse(turn);
      break;
    }

    case 'tool':
      renderToolChip(ev);
      break;

    case 'turn_end': {
      const turn = state.turns.get(ev.turn_id);
      if (!turn) break;
      clearInterval(turn.timerId);
      turn.streaming = false;
      turn.elapsed_s = ev.elapsed_s ?? null;
      turn.el.classList.remove('streaming');
      if (turn.thinkingEl) turn.thinkingEl.hidden = true;
      if (ev.ok === false && ev.error) {
        turn.proseEl.hidden = false;
        turn.proseEl.innerHTML = `<div class="error-banner">${escapeHtml(ev.error)}</div>`;
      } else if (typeof ev.text === 'string') {
        turn.text = ev.text;
        renderTurnProse(turn);
      }
      if (!turn.footEl.innerHTML) {
        const meta = turn.elapsed_s != null ? `${Number(turn.elapsed_s).toFixed(1)}s` : '';
        turn.footEl.innerHTML = `<span>${escapeHtml(meta)}</span><button type="button" class="code-copy" data-copy-turn="${escapeHtml(ev.turn_id)}">Copy</button>`;
      }
      applyCapIfNeeded(turn);
      updateStopVisibility();
      break;
    }

    case 'usage': {
      if (ev.totals) {
        state.usage = ev.totals;
        renderHud();
      }
      const turn = state.turns.get(ev.turn_id);
      if (turn) {
        const meta = [];
        const dur = ev.duration_s ?? turn.elapsed_s;
        if (dur != null) meta.push(`${Number(dur).toFixed(1)}s`);
        const tot = (ev.input_tokens || 0) + (ev.output_tokens || 0);
        if (tot > 0) meta.push(fmtTokens(tot));
        if (ev.cost_usd != null && ev.cost_usd > 0) meta.push(`$${Number(ev.cost_usd).toFixed(2)}`);
        turn.footEl.innerHTML = `<span>${escapeHtml(meta.join(' · '))}</span><button type="button" class="code-copy" data-copy-turn="${escapeHtml(ev.turn_id)}">Copy</button>`;
      }
      break;
    }

    case 'reset': {
      for (const t of state.turns.values()) clearInterval(t.timerId);
      state.groups.clear();
      state.turns.clear();
      state.usage = {};
      renderHud();
      for (const node of [...stageInner.children]) {
        if (node !== emptyState) node.remove();
      }
      emptyState.hidden = false;
      updateStopVisibility();
      break;
    }

    case 'reveal': {
      const group = state.groups.get(ev.turn_group);
      if (group) {
        for (const t of group.turns.values()) {
          const b = t.badgeWrap?.querySelector('.badge.blind');
          if (b) b.textContent = 'Independent';
        }
      }
      break;
    }

    case 'group_end':
      if (ev.kind === 'compare') showConvergeBar(ev.turn_group);
      scrollToBottomIfPinned(true);
      break;

    case 'notice':
      showNotice(ev.level || 'info', ev.text || '');
      break;
  }
}

// Delegated copy handlers (code blocks, file chips, turn footer copy)
stageInner.addEventListener('click', (e) => {
  const fileChip = e.target.closest('[data-copy-text]');
  if (fileChip) {
    const val = fileChip.dataset.copyText;
    navigator.clipboard?.writeText(val).then(() => {
      const prev = fileChip.textContent;
      fileChip.textContent = 'Copied';
      setTimeout(() => { fileChip.textContent = prev; }, 1000);
    });
    return;
  }
  const codeBtn = e.target.closest('[data-copy]');
  if (codeBtn) {
    const code = codeBtn.closest('.code-block')?.querySelector('pre code')?.textContent ?? '';
    navigator.clipboard?.writeText(code).then(() => {
      codeBtn.textContent = 'Copied';
      setTimeout(() => { codeBtn.textContent = 'Copy'; }, 1200);
    });
    return;
  }
  const turnBtn = e.target.closest('[data-copy-turn]');
  if (turnBtn) {
    const t = state.turns.get(turnBtn.dataset.copyTurn);
    if (t) {
      navigator.clipboard?.writeText(stripAttributionTags(t.text)).then(() => {
        turnBtn.textContent = 'Copied';
        setTimeout(() => { turnBtn.textContent = 'Copy'; }, 1200);
      });
    }
  }
});

// ---------- Composer & target pills (C5) ----------
function setTarget(target) {
  state.target = target;
  for (const btn of targetGroup.querySelectorAll('button')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.target === target));
  }
  updateOfflineHint();
}

targetGroup.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-target]');
  if (btn) {
    setTarget(btn.dataset.target);
    promptInput.focus();
  }
});

function resizeTextarea() {
  promptInput.style.height = 'auto';
  promptInput.style.height = `${Math.min(180, promptInput.scrollHeight)}px`;
  sendBtn.disabled = state.sending || !promptInput.value.trim();
}

promptInput.addEventListener('input', () => {
  // C5: @claude / @gemini / @both at start flips the pill and strips prefix
  const m = promptInput.value.match(/^@(claude|gemini|both)\s+/i);
  if (m) {
    setTarget(m[1].toLowerCase());
    promptInput.value = promptInput.value.slice(m[0].length);
  }
  resizeTextarea();
});

promptInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    if (!sendBtn.disabled) composerForm.requestSubmit();
  }
});

composerForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (state.sending) return;
  const text = promptInput.value.trim();
  if (!text) return;

  // P1: Keep prompt text until apiCmd succeeds; on failure preserve text & focus for 1-key retry
  state.sending = true;
  sendBtn.disabled = true;
  const to = state.target === 'both' ? ['claude', 'gemini'] : [state.target];
  try {
    const res = await apiCmd({ cmd: 'say', text, to });
    if (res?.ok) {
      promptInput.value = '';
      state.autoScroll = true;
      updateJumpPill();
    } else {
      promptInput.focus();
    }
  } finally {
    state.sending = false;
    resizeTextarea();
  }
});

stopBtn.addEventListener('click', () => apiCmd({ cmd: 'interrupt' }));

// Starter buttons
for (const btn of document.querySelectorAll('[data-starter]')) {
  btn.addEventListener('click', () => {
    setTarget('both');
    promptInput.value = btn.dataset.starter;
    resizeTextarea();
    composerForm.requestSubmit();
  });
}

// ---------- Two-state Dark Mode Toggle (modern-web-guidance: dark-mode-toggle) ----------
const colorSchemeMeta = document.querySelector('meta[name="color-scheme"]');
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');

function applyStoredTheme() {
  let stored = null;
  try { stored = localStorage.getItem('color-scheme'); } catch {}
  colorSchemeMeta.content = stored || 'light dark';
}

function toggleTheme() {
  let stored = null;
  try { stored = localStorage.getItem('color-scheme'); } catch {}
  const system = darkQuery.matches ? 'dark' : 'light';
  const rendered = stored || system;
  const target = rendered === 'dark' ? 'light' : 'dark';
  try {
    if (target === system) {
      localStorage.removeItem('color-scheme');
    } else {
      localStorage.setItem('color-scheme', target);
    }
  } catch {}
  colorSchemeMeta.content = target === system ? 'light dark' : target;
}

themeToggle.addEventListener('click', toggleTheme);
window.addEventListener('storage', (e) => {
  if (e.key === 'color-scheme') applyStoredTheme();
});

// ---------- Command Palette (<dialog closedby="any"> + fallback) ----------
const COMMANDS = [
  { label: 'Target: Both (Blind Compare)', hint: '@both', run: () => setTarget('both') },
  { label: 'Target: Claude only', hint: '@claude', run: () => setTarget('claude') },
  { label: 'Target: Gemini only', hint: '@gemini', run: () => setTarget('gemini') },
  { label: 'Stop active turns', hint: 'Esc', run: () => apiCmd({ cmd: 'interrupt' }) },
  { label: 'Toggle light / dark theme', hint: '', run: toggleTheme },
  { label: 'Copy full room transcript (Markdown)', hint: '', run: copyFullTranscript },
  { label: 'Reset room (archive & fresh sessions)', hint: '', run: resetRoom },
];

function copyFullTranscript() {
  const parts = [];
  for (const g of state.groups.values()) {
    if (g.mode === 'converge') continue;
    const p = g.el.querySelector('.prompt-text')?.textContent;
    if (p) parts.push(`### You\n\n${p}`);
    for (const t of g.turns.values()) {
      parts.push(`#### ${t.seat}\n\n${stripAttributionTags(t.text)}`);
    }
  }
  navigator.clipboard?.writeText(parts.join('\n\n---\n\n'));
}

async function resetRoom() {
  const res = await apiCmd({ cmd: 'reset' });
  if (res?.ok) location.reload();
}

let paletteIdx = 0;
let confirmReset = false;

function renderPalette(filter = '') {
  const q = filter.trim().toLowerCase();
  const items = COMMANDS.filter((c) => c.label.toLowerCase().includes(q));
  paletteIdx = Math.min(paletteIdx, Math.max(0, items.length - 1));
  paletteList.innerHTML = '';
  items.forEach((c, i) => {
    const isReset = c.run === resetRoom;
    const confirming = isReset && confirmReset;
    const label = confirming ? 'Confirm: press Enter again to reset room' : c.label;
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `palette-item${confirming ? ' danger' : ''}`;
    btn.setAttribute('aria-selected', String(i === paletteIdx));
    btn.innerHTML = `<span>${escapeHtml(label)}</span>${c.hint ? `<kbd>${escapeHtml(c.hint)}</kbd>` : ''}`;
    btn.addEventListener('click', () => {
      if (isReset && !confirmReset) {
        confirmReset = true;
        renderPalette(paletteInput.value);
        paletteInput.focus();
        return;
      }
      confirmReset = false;
      palette.close();
      c.run();
    });
    li.appendChild(btn);
    paletteList.appendChild(li);
  });
}

function openPalette() {
  paletteInput.value = '';
  paletteIdx = 0;
  confirmReset = false;
  renderPalette('');
  palette.showModal();
  paletteInput.focus();
}

paletteBtn.addEventListener('click', openPalette);
paletteInput.addEventListener('input', () => {
  paletteIdx = 0;
  confirmReset = false;
  renderPalette(paletteInput.value);
});
paletteInput.addEventListener('keydown', (e) => {
  const items = paletteList.querySelectorAll('.palette-item');
  if (!items.length) return;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    paletteIdx = (paletteIdx + 1) % items.length;
    renderPalette(paletteInput.value);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    paletteIdx = (paletteIdx - 1 + items.length) % items.length;
    renderPalette(paletteInput.value);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    items[paletteIdx]?.click();
  }
});

// Fallback for browsers without <dialog closedby="any"> support (e.g. Safari)
if (!('closedBy' in HTMLDialogElement.prototype)) {
  palette.addEventListener('click', (event) => {
    if (event.target !== palette) return;
    const rect = palette.getBoundingClientRect();
    const inside =
      rect.top <= event.clientY &&
      event.clientY <= rect.top + rect.height &&
      rect.left <= event.clientX &&
      event.clientX <= rect.left + rect.width;
    if (!inside) palette.close();
  });
}

// Global keyboard shortcuts
window.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (palette.open) palette.close();
    else openPalette();
    return;
  }
  if (e.key === 'Escape' && !palette.open && anyStreaming()) {
    e.preventDefault();
    apiCmd({ cmd: 'interrupt' });
  }
});

// ---------- Bootstrap & SSE connection ----------
async function boot() {
  if (!token) {
    showNotice('error', 'Missing room token in URL (?t=…). Open the URL printed by mcp-party-studio.');
    return;
  }

  try {
    const res = await fetch(`/api/state?t=${encodeURIComponent(token)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const snap = await res.json();
    if (snap.room?.project) state.projectRoot = snap.room.project;
    if (snap.room?.name) {
      projectNameEl.textContent = snap.room.name;
      document.title = `${snap.room.name} — The Room`;
    }
    if (snap.room?.fake) fakeBadge.hidden = false;
    for (const s of snap.seats || []) state.seats.set(s.id, s);
    renderSeatPills();
    if (snap.usage) {
      state.usage = snap.usage;
      renderHud();
    }
  } catch (e) {
    connDot.classList.add('disconnected');
    showNotice('error', `Could not connect to Studio server: ${e.message}`);
    return;
  }

  const es = new EventSource(`/api/events?t=${encodeURIComponent(token)}&since=0`);
  es.onopen = () => connDot.classList.remove('disconnected');
  es.onerror = () => connDot.classList.add('disconnected');
  es.onmessage = (msg) => {
    try {
      handleEvent(JSON.parse(msg.data));
    } catch {}
  };
}

boot();
