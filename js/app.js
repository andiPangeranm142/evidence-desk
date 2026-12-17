/**
 * Evidence Desk - page application.
 *
 * Wires the original browser runtime (js/engine.js) to the page: BYOK model
 * settings, the verification flow, the agent activity timeline, the
 * verdict card, the peer citation audit, and the consent modal.
 *
 * The visitor's API key lives only in localStorage (this origin) and in
 * the LLM client instance; it is never sent anywhere except the selected
 * router, never logged, and never included in any event or trace.
 */

import { AgentEngine, EngineError } from './engine.js';
import { OpenAICompatibleClient, WebLLMClient, WEBLLM_MODEL } from './llm.js';
import { createSiteActions } from './site-actions.js';
import { exampleClaims, exploreClaim, groundVerdict, evidenceStrength } from './coverage.js';

const PROFILE_KEY = 'evidence-desk:llm-profile';
const MODE_KEY = 'evidence-desk:llm-mode';

const PRESETS = {
  openrouter: {
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'nvidia/nemotron-3-ultra-550b-a55b:free',
    keyUrl: 'https://openrouter.ai/keys',
  },
  otari: {
    label: 'Mozilla Otari',
    baseUrl: 'https://api.otari.ai/api/v1',
    model: 'alibaba/qwen3.8-flash',
    keyUrl: 'https://otari.ai',
  },
  custom: { label: 'Custom router', baseUrl: '', model: '', keyUrl: '' },
};

const AGENT_BLURBS = {
  front_desk_coordinator: 'Running the verification',
  source_finder: 'Searching recent coverage',
  cross_checker: 'Comparing sources',
  verdict_writer: 'Writing the verdict',
  citation_mirror: 'Auditing citation behaviour (peer)',
  spot_checker: 'Running the citation spot check (peer)',
  answer_engine: 'Answering a spot-check trial (peer)',
};

const $ = (id) => document.getElementById(id);

const state = {
  manifest: null,
  network: null,
  links: {},
  siteActions: [],
  engine: null,
  webllm: null,
  webllmReady: false,
  snapshot: null, // the full coverage snapshot, loaded once at boot
  snapshotItems: [],
  examples: [], // example claims derived from today's snapshot
  toolItems: [], // snapshot items the agents actually retrieved this run
  sessionConsents: new Set(),
  webllmKeyWarningAcknowledged: false,
  running: false,
  claim: '',
  verdict: null, // parsed verdict JSON
  verdictRaw: '',
  auditText: '',
  activityItems: new Map(), // label -> <li>
  transcriptLength: 0,
};

// ---------------------------------------------------------------------------
// Small DOM helpers (textContent only - agent output is never injected as HTML).
// ---------------------------------------------------------------------------

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Safe markdown subset for peer answers: **bold** and `code` only. HTML is
// escaped first, so model output can never inject markup.
function liteMarkdown(text) {
  return escapeHtml(text)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}

function showNotice(message, kind = 'error') {
  const n = $('notice');
  n.textContent = message;
  n.classList.toggle('info', kind === 'info');
  n.hidden = false;
  n.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function hideNotice() {
  $('notice').hidden = true;
}

function safeLink(href) {
  try {
    const u = new URL(href);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

// 1 for a direct publisher link, 0 for a Google News redirect link.
function isDirectLink(href) {
  try {
    return new URL(href).hostname === 'news.google.com' ? 0 : 1;
  } catch {
    return 0;
  }
}

function fmtDate(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value || 'date unknown');
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function fmtDay(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value || 'date unknown');
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

// ---------------------------------------------------------------------------
// Model profile (BYOK) + mode.
// ---------------------------------------------------------------------------

// A remote router must use HTTPS, because the visitor's key travels in the
// Authorization header. Plain HTTP stays available only for a router on
// the visitor's own machine.
export function validateRouterUrl(value) {
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch {
    return { ok: false, error: 'Enter a valid router base URL (for example https://openrouter.ai/api/v1).' };
  }
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) {
    return { ok: true, url: url.href.replace(/\/+$/, '') };
  }
  return {
    ok: false,
    error: 'Use an HTTPS router URL so your key is encrypted in transit. Plain HTTP is accepted only for localhost.',
  };
}

// The on-device engine is loaded from a CDN and then runs in this page.
// Code in this page can read this origin's localStorage, so a visitor with
// a saved BYOK key gets one explicit warning before that code loads. They
// can delete the key first, or load the model anyway with eyes open.
export function webllmKeyWarning(profile, acknowledged) {
  if (!profile || !profile.apiKey || acknowledged) return null;
  return 'Before the on-device engine loads: it is library code from a CDN running in this page, and code in this page can read the API key saved in this browser. Delete the saved key first if that matters to you, or tap Load on-device model again to continue.';
}

function loadProfile() {
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw);
    if (p && typeof p.baseUrl === 'string' && typeof p.model === 'string') return p;
    return null;
  } catch {
    return null;
  }
}

function saveProfile(profile) {
  localStorage.setItem(PROFILE_KEY, JSON.stringify(profile));
}

function clearProfile() {
  localStorage.removeItem(PROFILE_KEY);
}

function getMode() {
  return localStorage.getItem(MODE_KEY) || 'byok';
}

function setMode(mode) {
  localStorage.setItem(MODE_KEY, mode);
}

function updateModelStatus() {
  const status = $('model-status');
  const mode = getMode();
  if (mode === 'webllm' && state.webllmReady) {
    status.textContent = `On-device · ${WEBLLM_MODEL.split('-')[0]}…`;
    status.classList.add('ok');
    return;
  }
  const profile = loadProfile();
  if (mode === 'byok' && profile && profile.apiKey) {
    let host = '';
    try {
      host = new URL(profile.baseUrl).hostname.replace(/^api\./, '');
    } catch { /* keep host empty */ }
    const model = profile.model.length > 30 ? `${profile.model.slice(0, 30)}…` : profile.model;
    status.textContent = `${host || 'BYOK'} · ${model}`;
    status.classList.add('ok');
    return;
  }
  status.textContent = 'No model configured';
  status.classList.remove('ok');
}

function buildLlmClient() {
  const mode = getMode();
  if (mode === 'webllm') {
    if (!state.webllmReady || !state.webllm) {
      throw new EngineError(
        'The on-device model is selected but not loaded yet. Open Model settings and load it first.',
        'webllm-not-ready',
      );
    }
    return state.webllm;
  }
  const profile = loadProfile();
  if (!profile || !profile.baseUrl || !profile.model) {
    throw new EngineError(
      'No model is configured yet. Open Model settings and add a router, model, and API key.',
      'no-model',
    );
  }
  if (!profile.apiKey) {
    throw new EngineError(
      'No API key is saved. Open Model settings and add your key (free :free models on OpenRouter need a key too).',
      'no-key',
    );
  }
  return new OpenAICompatibleClient({
    baseUrl: profile.baseUrl,
    apiKey: profile.apiKey,
    model: profile.model,
    extraHeaders: profile.baseUrl.includes('openrouter.ai')
      ? { 'HTTP-Referer': 'https://andipangeranm142.github.io/evidence-desk/', 'X-Title': 'Evidence Desk' }
      : {},
  });
}

// True when a verification can actually run: a loaded on-device model,
// or a saved BYOK profile with a key. The page asks this before offering
// an agent run, so a visitor without a key meets the evidence explorer
// first instead of a settings wall.
function hasModel() {
  if (getMode() === 'webllm') return state.webllmReady;
  const profile = loadProfile();
  return Boolean(profile && profile.baseUrl && profile.model && profile.apiKey);
}

// ---------------------------------------------------------------------------
// Consent modal: the runtime asks before any third-party contact.
// ---------------------------------------------------------------------------

let consentResolve = null;

function askConsent({ kind, origin, purpose }) {
  if (state.sessionConsents.has(origin)) return Promise.resolve(true);
  return new Promise((resolve) => {
    consentResolve = resolve;
    $('consent-origin').textContent = origin;
    $('consent-purpose').textContent = purpose;
    const modal = $('consent-modal');
    modal.hidden = false;
    $('consent-once').focus();
  });
}

function closeConsent(decision) {
  $('consent-modal').hidden = true;
  if (consentResolve) {
    const resolve = consentResolve;
    consentResolve = null;
    resolve(decision);
  }
}

// ---------------------------------------------------------------------------
// Engine + activity timeline.
// ---------------------------------------------------------------------------

export function engineLimitsForMode(mode) {
  // A 1.5B model on a phone prefills large prompts far more slowly than a
  // hosted model. Give only the on-device path longer bounds; BYOK keeps
  // the engine defaults.
  return mode === 'webllm'
    ? { llmTimeoutMs: 300000, runTimeoutMs: 1200000 }
    : {};
}

function makeEngine() {
  const llm = buildLlmClient();
  return new AgentEngine({
    llm,
    limits: engineLimitsForMode(getMode()),
    siteActions: state.siteActions,
    links: state.links,
    manifest: state.manifest,
    onConsent: async ({ origin, purpose }) => askConsent({ origin, purpose }),
    onEvent: handleEngineEvent,
  });
}

function resetActivity(heading) {
  $('activity').hidden = false;
  $('activity-list').replaceChildren();
  $('live-transcript').textContent = '';
  state.transcriptLength = 0;
  state.activityItems.clear();
  const status = $('activity-status');
  status.textContent = heading || 'Running…';
  status.className = 'activity-status running';
  $('activity').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function activityItem(label, blurb) {
  let li = state.activityItems.get(label);
  if (li) return li;
  li = el('li', 'running');
  li.appendChild(el('span', 'activity-dot'));
  const agent = el('span', 'activity-agent', label);
  const detail = el('span', 'activity-detail', blurb || 'Working…');
  li.append(agent, detail);
  $('activity-list').appendChild(li);
  state.activityItems.set(label, li);
  return li;
}

function setItemDone(label, note) {
  const li = state.activityItems.get(label);
  if (!li) return;
  li.classList.remove('running');
  li.classList.add('done');
  if (note) li.querySelector('.activity-detail').textContent = note;
}

function setItemFailed(label, note) {
  const li = state.activityItems.get(label);
  if (!li) return;
  li.classList.remove('running');
  li.classList.add('failed');
  if (note) li.querySelector('.activity-detail').textContent = note;
}

function appendTranscript(text) {
  const pre = $('live-transcript');
  const next = `${pre.textContent}${text}`;
  pre.textContent = next.length > 9000 ? next.slice(next.length - 9000) : next;
  pre.scrollTop = pre.scrollHeight;
}

function handleEngineEvent(ev) {
  switch (ev.type) {
    case 'agent_start': {
      const label = ev.origin === 'local' ? ev.agent : `${ev.network}/${ev.agent}`;
      activityItem(label, AGENT_BLURBS[ev.agent] || 'Working…');
      appendTranscript(`\n--- ${label} started ---\n`);
      break;
    }
    case 'agent_end': {
      const label = ev.origin === 'local' ? ev.agent : `${ev.network}/${ev.agent}`;
      setItemDone(label, 'Done.');
      if (ev.agent === 'verdict_writer' && ev.origin === 'local') {
        state.verdictRaw = ev.output || '';
      }
      if (ev.agent === 'citation_mirror') {
        state.auditText = ev.output || '';
      }
      appendTranscript(`\n--- ${label} finished ---\n`);
      break;
    }
    case 'token':
      appendTranscript(ev.text || '');
      break;
    case 'tool_call': {
      appendTranscript(`\n[tool call] ${ev.name}\n`);
      break;
    }
    case 'tool_result': {
      const snippet = String(ev.result || '').replace(/\s+/g, ' ').slice(0, 220);
      appendTranscript(`[tool result] ${ev.name}: ${snippet}\n`);
      // Keep the items the agents really retrieved. Grounding checks
      // citations against the snapshot plus these, so a snapshot rebuilt
      // mid-session cannot orphan an honest citation.
      try {
        const parsed = JSON.parse(ev.result);
        if (parsed && Array.isArray(parsed.results)) {
          for (const r of parsed.results) {
            if (r && r.link && r.title) {
              state.toolItems.push({ ...r, cluster_id: r.story_id || null });
            }
          }
        }
      } catch { /* not every tool result is snapshot JSON */ }
      break;
    }
    case 'peer_manifest_fetch':
      activityItem(`peer ${ev.networkName}`, `Loading the peer network from ${ev.siteBase}`);
      appendTranscript(`\n[peer] loading ${ev.networkName} from ${ev.siteBase}\n`);
      break;
    case 'peer_warning':
      appendTranscript(`\n[peer warning] ${ev.warning}\n`);
      break;
    case 'mcp_error':
      appendTranscript(`\n[MCP unavailable] ${ev.error}\n`);
      break;
    case 'run_end': {
      const status = $('activity-status');
      status.textContent = `Done · ${ev.llmCalls} model call${ev.llmCalls === 1 ? '' : 's'} · ${Math.round(ev.elapsedMs / 1000)}s`;
      status.className = 'activity-status done';
      break;
    }
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Verdict extraction + rendering.
// ---------------------------------------------------------------------------

const VERDICTS = ['supported', 'refuted', 'mixed', 'unverifiable'];

function extractVerdictJson(text) {
  if (!text) return null;
  const fenced = text.match(/```json\s*([\s\S]*?)```/i) || text.match(/```\s*([\s\S]*?)```/);
  const candidates = [];
  if (fenced) candidates.push(fenced[1]);
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(text.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && VERDICTS.includes(parsed.verdict) && typeof parsed.summary === 'string') {
        return {
          verdict: parsed.verdict,
          // The model's own confidence, kept only to show it labelled
          // uncalibrated. Missing stays null, never a made-up 0%.
          confidence: typeof parsed.confidence === 'number' ? Math.min(1, Math.max(0, parsed.confidence)) : null,
          summary: parsed.summary,
          evidence: Array.isArray(parsed.evidence) ? parsed.evidence : [],
          what_would_change_verdict: parsed.what_would_change_verdict || '',
          limitations: parsed.limitations || '',
        };
      }
    } catch { /* try the next candidate */ }
  }
  return null;
}

function verdictToMarkdown() {
  const v = state.verdict;
  if (!v) return '';
  const strength = v.strength || evidenceStrength(v.evidence);
  const lines = [
    `# Verdict: ${v.verdict}`,
    '',
    `Claim: ${state.claim}`,
    '',
    `Evidence strength (computed by code from the surviving sources): ${strength.score}/100. ${strength.reasons.join('; ')}.`,
  ];
  if (typeof v.modelConfidence === 'number') {
    lines.push('', `Model's own uncalibrated confidence: ${Math.round(v.modelConfidence * 100)}%.`);
  }
  if (v.snapshotGeneratedAt) lines.push('', `Coverage snapshot: ${v.snapshotGeneratedAt}`);
  for (const note of v.groundingNotes || []) lines.push('', `Grounding check: ${note}`);
  lines.push('', v.summary, '', '## Evidence');
  if (v.evidence.length === 0) lines.push('', 'No sources found in recent coverage.');
  for (const e of v.evidence) {
    lines.push('', `- [${e.title || 'Untitled'}](${e.link || ''}), ${e.source || ''}, ${e.published || ''} (${e.supports || 'context'}). ${e.note || ''}`);
  }
  lines.push('', `## What would change this verdict`, '', v.what_would_change_verdict || 'Not stated.');
  lines.push('', '## Limitations', '', v.limitations || 'Not stated.');
  if (state.auditText) lines.push('', '## Citation audit (Citation Mirror peer)', '', state.auditText);
  lines.push('', 'Verified by Evidence Desk (https://andipangeranm142.github.io/evidence-desk/)');
  return lines.join('\n');
}

// Counts of evidence by stance, computed from the verdict's own evidence
// array. Anything that is not "supports" or "refutes" counts as context,
// the same normalisation the evidence list uses.
function agreementCounts(evidence) {
  const counts = { supports: 0, refutes: 0, context: 0 };
  for (const e of evidence || []) {
    const key = e && ['supports', 'refutes'].includes(e.supports) ? e.supports : 'context';
    counts[key] += 1;
  }
  return counts;
}

// Source agreement at a glance: a stacked bar whose segments are the share
// of supporting, refuting, and context items, plus the exact counts. With
// no evidence the bar stays empty and says so plainly.
function renderAgreement(evidence) {
  const counts = agreementCounts(evidence);
  const total = counts.supports + counts.refutes + counts.context;
  const wrap = el('div', 'agreement');
  wrap.appendChild(el('p', 'agreement-label', 'Source agreement'));
  const bar = el('div', 'agreement-bar');
  bar.setAttribute('role', 'img');
  bar.setAttribute('aria-label', `Sources: ${counts.supports} supporting, ${counts.refutes} refuting, ${counts.context} context`);
  for (const key of ['supports', 'refutes', 'context']) {
    if (counts[key] === 0) continue;
    const seg = el('div', `agreement-seg agreement-seg-${key}`);
    seg.style.width = `${(counts[key] / total) * 100}%`;
    bar.appendChild(seg);
  }
  wrap.appendChild(bar);
  const legend = el('div', 'agreement-legend');
  for (const key of ['supports', 'refutes', 'context']) {
    const item = el('span', 'agreement-item');
    item.appendChild(el('span', `agreement-dot agreement-dot-${key}`));
    item.append(` ${counts[key]} ${key}`);
    legend.appendChild(item);
  }
  wrap.appendChild(legend);
  if (total === 0) {
    wrap.appendChild(el('p', 'agreement-empty', 'No sources in recent coverage to compare.'));
  }
  return wrap;
}

function renderVerdict() {
  const section = $('verdict');
  const card = $('verdict-card');
  card.replaceChildren();
  section.hidden = false;

  const v = state.verdict;
  if (!v) {
    const box = el('div', 'verdict-card');
    const head = el('div', 'verdict-head');
    head.appendChild(el('span', 'verdict-badge verdict-unverifiable', 'No structured verdict'));
    box.appendChild(head);
    const note = el('p', 'verdict-summary',
      'The agents finished, but the verdict did not come back as structured data. The raw answer is below. It may still be useful, but it was not rendered as a verdict card.');
    box.appendChild(note);
    const raw = el('pre', 'raw-verdict', state.verdictRaw || '(no output)');
    box.appendChild(raw);
    card.appendChild(box);
    section.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }

  const box = el('div', 'verdict-card');

  const head = el('div', 'verdict-head');
  const badge = el('span', `verdict-badge verdict-${v.verdict}`, v.verdict);
  head.appendChild(badge);
  const claimP = el('p', 'verdict-claim');
  claimP.append('Claim: ');
  claimP.appendChild(el('strong', null, state.claim));
  head.appendChild(claimP);
  box.appendChild(head);

  // Evidence strength, computed by code from the sources that survived
  // the grounding check (js/coverage.js). The model's own confidence is
  // shown underneath, labelled for what it is. With no surviving sources
  // there is no meter to draw, and the card says that instead.
  const strength = v.strength || evidenceStrength(v.evidence);
  if (strength.sources > 0) {
    const conf = el('div', `confidence confidence-${v.verdict}`);
    const confLabel = el('div', 'confidence-label');
    confLabel.append(el('span', null, 'Evidence strength, computed by code'), el('span', null, `${strength.score}/100`));
    const bar = el('div', 'confidence-bar');
    bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', `Evidence strength ${strength.score} of 100: ${strength.reasons.join('; ')}`);
    const fill = el('div', 'confidence-fill');
    fill.style.width = `${strength.score}%`;
    bar.appendChild(fill);
    conf.append(confLabel, bar);
    conf.appendChild(el('p', 'strength-reasons', `${strength.reasons.join(' · ')}. A transparent heuristic about the evidence base, not a probability that the verdict is right.`));
    box.appendChild(conf);
  }
  const metaBits = [];
  if (v.snapshotGeneratedAt) metaBits.push(`Coverage snapshot of ${fmtDate(v.snapshotGeneratedAt)}`);
  if (typeof v.modelConfidence === 'number') {
    metaBits.push(`model's own uncalibrated confidence ${Math.round(v.modelConfidence * 100)}%`);
  }
  if (metaBits.length) box.appendChild(el('p', 'verdict-meta', metaBits.join(' · ')));
  for (const note of v.groundingNotes || []) {
    box.appendChild(el('p', 'grounding-note', note));
  }
  if ((v.droppedCitations || []).length) {
    const details = el('details', 'dropped-citations');
    details.appendChild(el('summary', null, `Removed citations (${v.droppedCitations.length})`));
    const list = el('ul');
    for (const d of v.droppedCitations) {
      list.appendChild(el('li', null, d.link ? `${d.title} (${d.link})` : d.title));
    }
    details.appendChild(list);
    details.appendChild(el('p', 'fineprint',
      'These came from the model and match no item in the coverage snapshot, by link or by headline. They are listed as plain text, not links, because the desk cannot vouch for them.'));
    box.appendChild(details);
  }

  box.appendChild(el('p', 'verdict-summary', v.summary));

  const body = el('div', 'verdict-body');
  body.appendChild(el('h3', null, `Evidence (${v.evidence.length})`));
  body.appendChild(renderAgreement(v.evidence));
  if (v.evidence.length === 0) {
    body.appendChild(el('p', 'verdict-note', 'No sources in recent coverage matched this claim. The verdict is unverifiable from the snapshot. That is not proof the claim is false.'));
  } else {
    const list = el('ol', 'evidence-list');
    for (const e of v.evidence) {
      const li = el('li');
      const title = el('span', 'evidence-title');
      const href = safeLink(e.link || '');
      if (href) {
        const a = el('a', null, e.title || 'Untitled');
        a.href = href;
        a.target = '_blank';
        a.rel = 'noopener';
        title.appendChild(a);
      } else {
        title.textContent = e.title || 'Untitled';
      }
      const tag = el('span', `evidence-tag tag-${['supports', 'refutes'].includes(e.supports) ? e.supports : 'context'}`, e.supports || 'context');
      title.appendChild(tag);
      li.appendChild(title);
      li.appendChild(el('div', 'evidence-meta', `${e.source || 'Unknown source'} · ${e.published ? fmtDate(e.published) : 'date unknown'}`));
      if (e.note) li.appendChild(el('div', 'evidence-note', e.note));
      list.appendChild(li);
    }
    body.appendChild(list);
  }
  if (v.what_would_change_verdict) {
    body.appendChild(el('h3', null, 'What would change this verdict'));
    body.appendChild(el('p', 'verdict-note', v.what_would_change_verdict));
  }
  if (v.limitations) {
    body.appendChild(el('h3', null, 'Limitations'));
    body.appendChild(el('p', 'verdict-note', v.limitations));
  }
  box.appendChild(body);

  const actions = el('div', 'verdict-actions');
  const auditBtn = el('button', 'btn btn-secondary', 'Audit this brief’s citations');
  auditBtn.type = 'button';
  auditBtn.id = 'audit-btn';
  auditBtn.addEventListener('click', runAudit);
  const copyBtn = el('button', 'btn btn-ghost', 'Copy brief as Markdown');
  copyBtn.type = 'button';
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(verdictToMarkdown());
      copyBtn.textContent = 'Copied ✓';
      setTimeout(() => { copyBtn.textContent = 'Copy brief as Markdown'; }, 2000);
    } catch {
      showNotice('Could not copy to the clipboard in this browser.', 'error');
    }
  });
  const againBtn = el('button', 'btn btn-ghost', 'Verify another claim');
  againBtn.type = 'button';
  againBtn.addEventListener('click', () => {
    $('claim-input').focus();
    $('claim-input').scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  actions.append(auditBtn, copyBtn, againBtn);
  box.appendChild(actions);

  if (state.auditText) box.appendChild(renderAuditBox(state.auditText));
  card.appendChild(box);
  section.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function renderAuditBox(text) {
  const box = el('div', 'audit-box');
  box.appendChild(el('h3', null, 'Citation audit: Citation Mirror peer network'));
  for (const para of String(text).split(/\n\s*\n/).filter((p) => p.trim())) {
    const p = el('p');
    p.innerHTML = liteMarkdown(para.trim());
    box.appendChild(p);
  }
  box.appendChild(el('p', 'fineprint',
    'This spot check measures the model that wrote the brief: whether it prefers pages written by its own developer’s model, or the page listed first. It is indicative only. The calibrated test runs on the Citation Mirror page.'));
  return box;
}

// ---------------------------------------------------------------------------
// Evidence explorer: the no-key first experience.
//
// Deterministic and instant. It runs the same snapshot search code the
// agents' tool uses (js/coverage.js), shows the detected stories with
// every outlet in them, and says plainly what code cannot tell: whether
// a source supports or refutes the claim is the agents' reading job, so
// this panel is labelled evidence, never a verdict.
// ---------------------------------------------------------------------------

function sourceLine(item) {
  const li = el('li');
  const title = el('span', 'evidence-title');
  const href = safeLink(item.link || '');
  if (href) {
    const a = el('a', null, item.title || 'Untitled');
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener';
    title.appendChild(a);
  } else {
    title.textContent = item.title || 'Untitled';
  }
  li.appendChild(title);
  li.appendChild(el('div', 'evidence-meta',
    `${item.source || 'Unknown source'} · ${item.published ? fmtDate(item.published) : 'date unknown'}${item.category ? ` · ${item.category}` : ''}`));
  if (item.snippet) li.appendChild(el('div', 'evidence-note', item.snippet));
  return li;
}

function renderExplore(result) {
  const section = $('explore');
  const host = $('explore-card');
  host.replaceChildren();
  section.hidden = false;
  const box = el('div', 'verdict-card explore-card');

  const head = el('div', 'verdict-head');
  head.appendChild(el('span', 'explore-badge', 'Evidence, not a verdict'));
  const claimP = el('p', 'verdict-claim');
  claimP.append('Claim: ');
  claimP.appendChild(el('strong', null, result.claim));
  head.appendChild(claimP);
  box.appendChild(head);

  const body = el('div', 'verdict-body');
  const snapLine = result.snapshotGeneratedAt
    ? `Coverage snapshot of ${fmtDate(result.snapshotGeneratedAt)} · ${result.totalInSnapshot} headlines. No key was used and no model ran; this is the same search code the agents' snapshot tool uses, run on your claim as written.`
    : 'No key was used and no model ran.';
  body.appendChild(el('p', 'verdict-meta explore-meta', snapLine));

  if (result.hits.length === 0) {
    body.appendChild(el('h3', null, 'Nothing in today’s coverage matches this claim'));
    body.appendChild(el('p', 'verdict-note',
      `The search that the agents use found no matching headline among ${result.totalInSnapshot} in the snapshot. Run the agents and the honest verdict from this snapshot would be unverifiable. That is not proof the claim is false: the snapshot holds recent headlines and snippets, at most ten days old, and plenty of true things are never in it. What the desk will not do is invent a source to fill the gap.`));
  } else {
    const c = result.coverage;
    const stats = el('div', 'coverage-stats');
    const stat = (value, label) => {
      const d = el('div', 'coverage-stat');
      d.appendChild(el('strong', null, String(value)));
      d.appendChild(el('span', null, label));
      return d;
    };
    stats.append(
      stat(c.items, c.items === 1 ? 'matching item' : 'matching items'),
      stat(c.outlets, c.outlets === 1 ? 'independent outlet' : 'independent outlets'),
      stat(c.stories, c.stories === 1 ? 'detected story' : 'detected stories'),
      stat(c.widestStoryOutlets || 1, 'outlets on the widest story'),
    );
    body.appendChild(stats);
    if (c.newest) {
      body.appendChild(el('p', 'verdict-note', `Newest matching coverage: ${fmtDate(c.newest)}. Stories are detected by headline matching across outlets, so a running story can occasionally gather two angles into one group. Read the headlines, not just the counts.`));
    }

    for (const story of result.stories) {
      const h = el('h3', 'story-title');
      h.append(story.title);
      h.appendChild(el('span', 'story-outlets', `${story.outlets} outlet${story.outlets === 1 ? '' : 's'}`));
      body.appendChild(h);
      const list = el('ol', 'evidence-list');
      for (const member of story.members.slice(0, 6)) list.appendChild(sourceLine(member));
      body.appendChild(list);
      if (story.members.length > 6) {
        // Every outlet is still here, one tap away, without turning the
        // panel into a wall when a story has eleven of them.
        const more = el('details', 'more-sources');
        more.appendChild(el('summary', null, `Show the other ${story.members.length - 6} items on this story`));
        const rest = el('ol', 'evidence-list');
        rest.start = 7;
        for (const member of story.members.slice(6)) rest.appendChild(sourceLine(member));
        more.appendChild(rest);
        body.appendChild(more);
      }
    }
    if (result.loose.length) {
      body.appendChild(el('h3', null, result.stories.length ? 'Also matching, single-outlet' : 'Matching coverage'));
      const list = el('ol', 'evidence-list');
      for (const item of result.loose) list.appendChild(sourceLine(item));
      body.appendChild(list);
    }

    body.appendChild(el('h3', null, 'What the agents would check'));
    const checks = el('ul', 'agent-checks');
    const check = (agent, text) => {
      const li = el('li');
      li.appendChild(el('span', 'step-agent', agent));
      li.append(` ${text}`);
      checks.appendChild(li);
    };
    check('source_finder', 'searches this snapshot again with its own shorter queries, from different angles of the claim, and keeps only items the tool really returned.');
    check('cross_checker', c.outlets >= 2
      ? `compares the ${c.outlets} independent outlets above: where they agree, where they conflict, and whether any of them is repeating the same wire report. Code cannot tell support from refutation; that reading is the model's job.`
      : 'has only one outlet to work with here, so independence is the weak point it must name.');
    check('verdict_writer', 'writes supported, refuted, mixed or unverifiable, with what would change the verdict. Code then checks every citation against this snapshot, removes any that do not match a real item, and downgrades a verdict whose evidence does not survive.');
    check('limits', 'headlines and snippets only, never the full article, and nothing older than ten days. A claim that needs primary documents or older reporting should come back unverifiable from this snapshot.');
    body.appendChild(checks);
  }
  box.appendChild(body);

  const actions = el('div', 'verdict-actions');
  if (hasModel()) {
    const runBtn = el('button', 'btn btn-primary', 'Run the agents on this claim');
    runBtn.type = 'button';
    runBtn.id = 'explore-run-btn';
    runBtn.addEventListener('click', runVerify);
    actions.appendChild(runBtn);
  } else {
    const keyBtn = el('button', 'btn btn-primary', 'Add a model key to run the agents');
    keyBtn.type = 'button';
    keyBtn.id = 'explore-key-btn';
    keyBtn.addEventListener('click', openSettings);
    actions.appendChild(keyBtn);
    actions.appendChild(el('p', 'fineprint',
      'A free OpenRouter key works, and models ending in :free cost nothing. The key stays in this browser. Or use the on-device model from the claim card above; it downloads about 1 GB and is experimental.'));
  }
  box.appendChild(actions);
  host.appendChild(box);
  section.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function runExplore() {
  const claim = $('claim-input').value.trim();
  if (!claim) {
    showNotice('Enter a claim first, or pick one of today’s stories below the box.');
    $('claim-input').focus();
    return;
  }
  hideNotice();
  if (!state.snapshot) await loadSnapshotBadge();
  if (!state.snapshot) {
    showNotice('The coverage snapshot could not be loaded, so there is no evidence to explore right now.');
    return;
  }
  state.claim = claim;
  renderExplore(exploreClaim(state.snapshot, claim));
}

// ---------------------------------------------------------------------------
// Verify + audit flows.
// ---------------------------------------------------------------------------

// After the on-device engine dies (out of memory), the page must forget
// it completely: the next tap reloads the model from cache instead of
// calling a disposed module again. BYOK runs never hit this path.
function resetWebllmAfterEngineLoss(err) {
  if (!err) return;
  // The engine wraps the client error, so the code is lost by the time it
  // reaches this page; match the distinctive message as well as the code.
  const msg = err.message || '';
  if (err.code !== 'webllm-engine-lost' && !msg.includes('ran out of memory on this phone')) return;
  state.webllm = null;
  state.webllmReady = false;
  setMode('byok');
  updateModelStatus();
  updateWebllmStatus();
}

async function runVerify() {
  if (state.running) return;
  const claim = $('claim-input').value.trim();
  if (!claim) {
    showNotice('Enter a claim (or paste article text) first.');
    $('claim-input').focus();
    return;
  }
  let engine;
  try {
    engine = makeEngine();
  } catch (err) {
    showNotice(err.message || String(err));
    openSettings();
    return;
  }
  state.running = true;
  state.claim = claim;
  state.verdict = null;
  state.verdictRaw = '';
  state.auditText = '';
  state.toolItems = [];
  hideNotice();
  $('verify-btn').disabled = true;
  $('verdict').hidden = true;
  resetActivity('Running…');
  try {
    const { text } = await engine.run(state.network, {
      frontMan: state.manifest.networks[0].front_man,
      networkName: state.manifest.networks[0].name,
      input: { claim },
    });
    const parsed = extractVerdictJson(state.verdictRaw) || extractVerdictJson(text);
    if (!state.verdictRaw) state.verdictRaw = text;
    if (parsed) {
      if (!state.snapshot) await loadSnapshotBadge();
      // Grounding is enforced here, in code, before anything is drawn:
      // citations must match the snapshot (or an item the agents really
      // retrieved this run), unmatched ones are removed and reported,
      // and the strength meter is computed from what survived.
      const pool = [...new Map(
        [...state.snapshotItems, ...state.toolItems].map((i) => [i.link, i]),
      ).values()];
      state.verdict = groundVerdict(parsed, {
        items: pool,
        snapshotGeneratedAt: (state.snapshot && state.snapshot.generated_at) || '',
      });
    }
    renderVerdict();
  } catch (err) {
    const status = $('activity-status');
    status.textContent = 'Failed';
    status.className = 'activity-status';
    for (const label of state.activityItems.keys()) setItemFailed(label, 'Stopped.');
    showNotice(`Verification failed: ${err.message || err}`);
    resetWebllmAfterEngineLoss(err);
  } finally {
    state.running = false;
    $('verify-btn').disabled = false;
  }
}

async function runAudit() {
  if (state.running || !state.verdict) return;
  let engine;
  try {
    engine = makeEngine();
  } catch (err) {
    showNotice(err.message || String(err));
    openSettings();
    return;
  }
  state.running = true;
  state.auditText = '';
  hideNotice();
  const btn = $('audit-btn');
  if (btn) btn.disabled = true;
  resetActivity('Auditing citations (peer)…');
  try {
    const { text } = await engine.run(state.network, {
      frontMan: state.manifest.networks[0].front_man,
      networkName: state.manifest.networks[0].name,
      input: {
        claim: state.claim,
        audit_citations: true,
        prior_verdict: JSON.stringify(state.verdict),
      },
    });
    // The audit summary is the coordinator's text with the verdict JSON removed.
    const summary = String(text || '')
      .replace(/```json\s*[\s\S]*?```/gi, '')
      .replace(/```\s*[\s\S]*?```/g, '')
      .trim();
    state.auditText = state.auditText || summary;
    if (!state.auditText) {
      state.auditText = 'The peer network returned no audit summary. The spot check may have been declined or failed; see the activity log above.';
    }
    renderVerdict();
  } catch (err) {
    const status = $('activity-status');
    status.textContent = 'Audit failed';
    status.className = 'activity-status';
    state.auditText = `The citation audit could not run: ${err.message || err}`;
    renderVerdict();
    resetWebllmAfterEngineLoss(err);
  } finally {
    state.running = false;
    if (btn) btn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// One-click on-device trial.
// ---------------------------------------------------------------------------

// Third-party browsers on iPhone share the same constrained web view and
// can run out of memory loading the about 1 GB on-device model, so the tab
// closes. The trial and the Load button refuse to start a load there and
// point the visitor at Safari instead. Pure function of
// the UA string so node tests can use it: when no UA is passed it reads
// navigator, and it stays false when navigator is undefined (node).
export function isChromeOnIOS(ua) {
  const value = typeof ua === 'string'
    ? ua
    : (typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' ? navigator.userAgent : '');
  return /CriOS|FxiOS|EdgiOS|OPiOS/.test(value);
}

const CHROME_IOS_NOTICE = 'This browser on iPhone can run out of memory loading the 1 GB on-device model, so the tab closes. Open this page in Safari on your iPhone and tap "On-device model instead" there.';

// The settings drawer opens at the top (BYOK section) while the on-device
// status and progress live at the bottom; the trial scrolls the drawer to
// them so the visitor sees the load progress without scrolling by hand.
// The plain "Model settings" button keeps opening at the top.
function scrollToWebllmSection() {
  const heading = $('webllm-heading');
  if (heading) heading.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function runWebllmTrial() {
  if (state.running) return;
  if (isChromeOnIOS()) {
    showNotice(CHROME_IOS_NOTICE);
    openSettings();
    scrollToWebllmSection();
    return;
  }
  if (!WebLLMClient.isSupported()) {
    showNotice('This browser does not expose WebGPU, so the on-device model is unavailable here. Add a router and key in Model settings instead.');
    openSettings();
    return;
  }
  const tryBtn = $('webllm-try-btn');
  const originalLabel = tryBtn.textContent;
  tryBtn.disabled = true;
  try {
    if (!state.webllmReady) {
      // The drawer shows the download progress while the model loads.
      tryBtn.textContent = 'Loading on-device model…';
      openSettings();
      scrollToWebllmSection();
      const loaded = await initWebllm();
      if (!loaded) return; // initWebllm already showed the honest error in the drawer
      closeSettings();
    }
    // The model may be loaded while BYOK mode is active; the trial runs
    // on-device, so switch the mode explicitly.
    setMode('webllm');
    updateModelStatus();
    if (!state.snapshot) await loadSnapshotBadge();
    const covered = state.examples.find((e) => e.kind === 'covered');
    const claim = $('claim-input').value.trim() || (covered && covered.claim);
    if (!claim) {
      showNotice('No covered story is available from today’s snapshot. Enter a claim above instead.');
      return;
    }
    $('claim-input').value = claim;
    tryBtn.textContent = 'Running the sample claim…';
    await runVerify();
  } finally {
    tryBtn.disabled = false;
    tryBtn.textContent = originalLabel;
  }
}

// ---------------------------------------------------------------------------
// Settings drawer.
// ---------------------------------------------------------------------------

function fillSettingsFromProfile() {
  const profile = loadProfile();
  const preset = profile && profile.provider && PRESETS[profile.provider] ? profile.provider : null;
  document.querySelectorAll('.preset').forEach((b) => {
    b.classList.toggle('active', b.dataset.preset === preset);
  });
  $('router-url').value = profile ? profile.baseUrl : PRESETS.openrouter.baseUrl;
  $('model-name').value = profile ? profile.model : PRESETS.openrouter.model;
  $('api-key').value = profile && profile.apiKey ? profile.apiKey : '';
  $('profile-status').textContent = profile && profile.apiKey
    ? `Saved model: ${profile.model}`
    : 'No key saved yet.';
  $('profile-status').className = 'profile-status';
}

function applyPreset(name) {
  const preset = PRESETS[name];
  if (!preset) return;
  document.querySelectorAll('.preset').forEach((b) => b.classList.toggle('active', b.dataset.preset === name));
  if (name !== 'custom') {
    $('router-url').value = preset.baseUrl;
    $('model-name').value = preset.model;
  }
  $('api-key').focus();
}

let lastFocused = null;

function openSettings() {
  lastFocused = document.activeElement;
  fillSettingsFromProfile();
  updateWebllmStatus();
  $('settings-drawer').hidden = false;
  $('router-url').focus();
}

function closeSettings() {
  $('settings-drawer').hidden = true;
  if (lastFocused && typeof lastFocused.focus === 'function') lastFocused.focus();
}

// Keep Tab inside whichever modal is open. Both modals declare
// aria-modal, so focus escaping to the page behind them would be a lie.
function trapTab(ev) {
  const open = ['consent-modal', 'settings-drawer'].map($).find((m) => m && !m.hidden);
  if (!open) return;
  const focusable = [...open.querySelectorAll(
    'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
  )].filter((n) => n.offsetParent !== null);
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (ev.shiftKey && document.activeElement === first) {
    ev.preventDefault();
    last.focus();
  } else if (!ev.shiftKey && document.activeElement === last) {
    ev.preventDefault();
    first.focus();
  }
}

function updateWebllmStatus() {
  const status = $('webllm-status');
  const initBtn = $('webllm-init');
  if (isChromeOnIOS()) {
    status.textContent = CHROME_IOS_NOTICE;
    status.className = 'profile-status';
    initBtn.disabled = true;
    return;
  }
  if (!WebLLMClient.isSupported()) {
    status.textContent = 'This browser does not expose WebGPU, so the on-device model is unavailable here. Use a BYOK router instead.';
    status.className = 'profile-status';
    initBtn.disabled = true;
    return;
  }
  initBtn.disabled = false;
  if (state.webllmReady) {
    status.textContent = `On-device model loaded: ${WEBLLM_MODEL}. It is active when “Use BYOK instead” has not been chosen.`;
    status.className = 'profile-status ok';
  } else if (getMode() === 'webllm') {
    status.textContent = 'On-device mode is selected, but the model has not finished loading yet.';
    status.className = 'profile-status';
  } else {
    status.textContent = `Model: ${WEBLLM_MODEL} (about 1 GB download on first use).`;
    status.className = 'profile-status';
  }
}

async function initWebllm() {
  const status = $('webllm-status');
  const progress = $('webllm-progress');
  const initBtn = $('webllm-init');
  if (isChromeOnIOS()) {
    status.textContent = CHROME_IOS_NOTICE;
    status.className = 'profile-status';
    return false;
  }
  const keyWarning = webllmKeyWarning(loadProfile(), state.webllmKeyWarningAcknowledged);
  if (keyWarning) {
    state.webllmKeyWarningAcknowledged = true;
    status.textContent = keyWarning;
    status.className = 'profile-status error';
    showNotice(keyWarning);
    openSettings();
    scrollToWebllmSection();
    return false;
  }
  initBtn.disabled = true;
  progress.hidden = false;
  progress.value = 0;
  status.textContent = 'Loading the on-device engine…';
  status.className = 'profile-status';
  try {
    if (!state.webllm) {
      state.webllm = new WebLLMClient({
        onProgress: (report) => {
          if (report && typeof report.progress === 'number') progress.value = report.progress;
          if (report && report.text) status.textContent = report.text;
        },
      });
    }
    await state.webllm.init();
    state.webllmReady = true;
    setMode('webllm');
    progress.hidden = true;
    status.textContent = 'On-device model loaded and active.';
    status.className = 'profile-status ok';
    updateModelStatus();
    return true;
  } catch (err) {
    progress.hidden = true;
    status.textContent = `Could not load the on-device model: ${err.message || err}`;
    status.className = 'profile-status error';
    initBtn.disabled = false;
    return false;
  }
}

// ---------------------------------------------------------------------------
// Boot.
// ---------------------------------------------------------------------------

async function loadSnapshotBadge() {
  const badge = $('snapshot-badge');
  try {
    const res = await fetch('./data/news-snapshot.json', { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const snap = await res.json();
    state.snapshot = snap;
    state.snapshotItems = Array.isArray(snap.items) ? snap.items : [];
    const quality = snap.quality || {};
    const outlets = quality.outlets
      || new Set(state.snapshotItems.map((i) => i.source).filter(Boolean)).size;
    const stories = quality.stories_multi_outlet
      ?? (snap.clusters || []).filter((c) => (c.outlets || []).length >= 2).length;
    badge.innerHTML = '';
    badge.append(
      'Coverage snapshot: ',
      el('strong', null, `${snap.items.length} headlines`),
      ` · ${outlets} outlets · ${stories} stories covered by 2+ outlets · refreshed ${fmtDate(snap.generated_at)}`,
    );
    renderExamples();
    renderTicker(snap.items || []);
  } catch {
    badge.textContent = 'Coverage snapshot unavailable. The desk will say so rather than invent sources.';
    const host = $('example-chips');
    if (host) host.replaceChildren(el('p', 'fineprint', 'Today’s stories could not be loaded. You can still type a claim above.'));
  }
}

// Example claims rebuilt from the snapshot on every load: real stories
// covered by more than one outlet today, plus one claim that is
// deliberately outside the coverage. A static example list goes stale
// within a day and teaches visitors that the desk finds nothing; this
// list cannot offer a story the snapshot does not hold.
function renderExamples() {
  const host = $('example-chips');
  if (!host || !state.snapshot) return;
  state.examples = exampleClaims(state.snapshot, { max: 4 });
  host.replaceChildren();
  if (state.examples.length === 0) {
    host.appendChild(el('p', 'fineprint',
      'No story in the current snapshot is covered by more than one outlet, so there is no honest example to offer. Type a claim above instead.'));
    return;
  }
  for (const example of state.examples) {
    const btn = el('button', `example-card${example.kind === 'outside' ? ' example-outside' : ''}`);
    btn.type = 'button';
    btn.dataset.claim = example.claim;
    btn.dataset.kind = example.kind;
    btn.appendChild(el('span', 'example-headline', example.kind === 'outside' ? example.claim : example.label));
    btn.appendChild(el('span', 'example-meta', example.kind === 'outside'
      ? 'Outside today’s coverage, on purpose · watch the desk refuse to invent a source'
      : `${example.outlets} outlets covering this story${example.category ? ` · ${example.category}` : ''}`));
    btn.addEventListener('click', () => {
      $('claim-input').value = example.claim;
      // Evidence first, always. With a key saved the panel offers the
      // agent run in one click; without one it is a real result instead
      // of a settings wall.
      runExplore();
    });
    host.appendChild(btn);
  }
}

// Newest headlines from the snapshot, as a scrollable strip. Titles come
// from RSS feeds, so they are added with textContent only - never as HTML.
function renderTicker(items) {
  const section = $('coverage-ticker');
  const strip = $('ticker-strip');
  if (!section || !strip) return;
  const dated = items
    .filter((i) => i && i.title && safeLink(i.link) && i.published)
    .map((i) => ({ ...i, time: Date.parse(i.published) || 0 }))
    // Direct publisher links first (a Google News redirect is a worse
    // destination), then newest first.
    .sort((a, b) => (isDirectLink(b.link) - isDirectLink(a.link)) || (b.time - a.time))
    .slice(0, 6);
  if (dated.length === 0) return;
  strip.replaceChildren();
  for (const item of dated) {
    const a = el('a', 'ticker-item');
    a.href = safeLink(item.link);
    a.target = '_blank';
    a.rel = 'noopener';
    a.setAttribute('role', 'listitem');
    a.appendChild(el('span', 'ticker-title', item.title));
    a.appendChild(el('span', 'ticker-source',
      `${item.source || 'Unknown source'} · ${new Date(item.time).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`));
    strip.appendChild(a);
  }
  section.hidden = false;
}

async function boot() {
  // Load the public spec artifacts (same files other sites fetch).
  try {
    const [manifestRes, networkRes, linksRes] = await Promise.all([
      fetch('./agent-manifest.json'),
      fetch('./evidence_desk.network.json'),
      fetch('./links.json'),
    ]);
    if (!manifestRes.ok || !networkRes.ok || !linksRes.ok) {
      throw new Error('Could not load the agent network files.');
    }
    state.manifest = await manifestRes.json();
    state.network = await networkRes.json();
    state.links = await linksRes.json();
  } catch (err) {
    showNotice(`This site could not load its own agent network: ${err.message || err}`);
    $('verify-btn').disabled = true;
    return;
  }
  state.siteActions = createSiteActions({ snapshotUrl: './data/news-snapshot.json' });

  // Restore saved model settings (key stays in the browser).
  fillSettingsFromProfile();
  updateModelStatus();
  updateWebllmStatus();
  loadSnapshotBadge();

  $('explore-btn').addEventListener('click', runExplore);
  $('verify-btn').addEventListener('click', async () => {
    if (hasModel()) {
      runVerify();
      return;
    }
    // No key yet: show the real evidence first, with the key step offered
    // on the panel, instead of opening settings over an empty page.
    await runExplore();
    if (!$('explore').hidden) {
      showNotice('No model is configured yet, so here is the evidence itself. Add a free key from the panel below to run the agents on it.', 'info');
    }
  });
  $('claim-input').addEventListener('keydown', (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      if (hasModel()) runVerify();
      else runExplore();
    }
  });

  $('settings-btn').addEventListener('click', openSettings);
  // One-click on-device trial: load the on-device model if needed (the
  // settings drawer shows the download progress), then run a sample claim
  // end to end through the on-device model and render the verdict exactly
  // like a normal BYOK run. No key, no router, no quota.
  $('webllm-try-btn').addEventListener('click', runWebllmTrial);
  $('settings-close').addEventListener('click', closeSettings);
  $('settings-drawer').addEventListener('click', (ev) => {
    if (ev.target === $('settings-drawer')) closeSettings();
  });
  document.querySelectorAll('.preset').forEach((b) => {
    b.addEventListener('click', () => applyPreset(b.dataset.preset));
  });
  $('save-profile').addEventListener('click', () => {
    const baseUrl = $('router-url').value.trim().replace(/\/+$/, '');
    const model = $('model-name').value.trim();
    const apiKey = $('api-key').value.trim();
    const status = $('profile-status');
    const routerCheck = validateRouterUrl(baseUrl);
    if (!routerCheck.ok) {
      status.textContent = routerCheck.error;
      status.className = 'profile-status error';
      return;
    }
    if (!model) {
      status.textContent = 'Enter a model name.';
      status.className = 'profile-status error';
      return;
    }
    if (!apiKey) {
      status.textContent = 'Enter your API key. It is stored only in this browser.';
      status.className = 'profile-status error';
      return;
    }
    const activePreset = document.querySelector('.preset.active');
    saveProfile({
      provider: activePreset ? activePreset.dataset.preset : 'custom',
      baseUrl,
      model,
      apiKey,
    });
    setMode('byok');
    updateModelStatus();
    status.textContent = 'Saved. This model is now active.';
    status.className = 'profile-status ok';
    setTimeout(closeSettings, 500);
  });
  $('clear-profile').addEventListener('click', () => {
    clearProfile();
    $('api-key').value = '';
    updateModelStatus();
    const status = $('profile-status');
    status.textContent = 'Saved key deleted from this browser.';
    status.className = 'profile-status';
  });
  $('webllm-init').addEventListener('click', initWebllm);
  $('webllm-disable').addEventListener('click', () => {
    setMode('byok');
    updateModelStatus();
    updateWebllmStatus();
    $('profile-status').textContent = 'BYOK mode selected. Save a router and key above to verify claims.';
  });

  $('consent-once').addEventListener('click', () => closeConsent(true));
  $('consent-session').addEventListener('click', () => {
    state.sessionConsents.add($('consent-origin').textContent);
    closeConsent(true);
  });
  $('consent-deny').addEventListener('click', () => closeConsent(false));
  $('consent-modal').addEventListener('click', (ev) => {
    if (ev.target === $('consent-modal')) closeConsent(false);
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Tab') { trapTab(ev); return; }
    if (ev.key !== 'Escape') return;
    if (!$('consent-modal').hidden) closeConsent(false);
    else if (!$('settings-drawer').hidden) closeSettings();
  });
}

// Browser-only boot: skipped when app.js is imported by the node tests,
// so the pure helpers above (isChromeOnIOS) stay importable offline.
if (typeof document !== 'undefined') {
  boot().catch((err) => {
    showNotice(`This site failed to start: ${err.message || err}`);
  });
}

// Test hook for offline QA (tests/verdict-visual.cjs): renders a fixture
// verdict in the card without a model call, and exposes the verdict
// extractor so the fixture script can check the missing-confidence path.
// It has no effect on normal use.
if (typeof window !== 'undefined') {
  window.__edTest = {
    renderFixture(verdict, claim) {
      state.verdict = verdict;
      state.claim = claim || 'Fixture claim';
      state.verdictRaw = '';
      state.auditText = '';
      renderVerdict();
    },
    extract: extractVerdictJson,
    ground: groundVerdict,
    explore: () => runExplore(),
    snapshot: () => state.snapshot,
    examples: () => state.examples,
  };
}
