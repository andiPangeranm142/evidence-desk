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
import { buildEvidenceGraph, evidenceBriefMarkdown, runEvidenceBenchmark, validateCitations } from './evidence-lab.js';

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

async function copyText(text) {
  try {
    await copyText(text);
    return;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, area.value.length);
    const ok = document.execCommand('copy');
    area.remove();
    if (!ok) throw new Error('clipboard unavailable');
  }
}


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
  examples: [], // example claims derived from the current snapshot
  toolItems: [], // snapshot items the agents actually retrieved this run
  sessionConsents: new Set(),
  webllmKeyWarningAcknowledged: false,
  running: false,
  claim: '',
  verdict: null, // parsed verdict JSON
  verdictRaw: '',
  auditText: '',
  auditStatus: 'not-run',
  auditPeerRan: false,
  pendingPeerApproval: null,
  benchmarkLabels: null,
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
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });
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
let consentReturnFocus = null;

function askConsent({ kind, origin, purpose, detail, claim = '', data = '', sequence = [], allowSession = true }) {
  const pending = state.pendingPeerApproval;
  if (kind === 'peer' && pending && pending.origin === origin) {
    state.pendingPeerApproval = null;
    if (!detail?.request || detail.request === pending.request) return Promise.resolve(true);
    claim = state.claim;
    data = detail.request;
    purpose = 'The coordinator composed a peer request that differs from the approved wording. Review the exact request before it runs.';
    sequence = [
      'Evidence Desk verdict is already written and will not change.',
      'Citation Mirror spot check runs in your browser on your model only if you allow this exact request.',
      'Final brief appends the audit result to the unchanged verdict.',
    ];
    allowSession = false;
  } else if (allowSession && state.sessionConsents.has(origin)) {
    return Promise.resolve(true);
  }
  if (consentResolve) closeConsent(false);
  return new Promise((resolve) => {
    consentResolve = resolve;
    consentReturnFocus = document.activeElement;
    $('consent-origin').textContent = origin;
    $('consent-purpose').textContent = purpose;
    $('consent-claim-wrap').hidden = !claim;
    $('consent-claim').textContent = claim;
    $('consent-data-wrap').hidden = !data;
    $('consent-data').textContent = data;
    const sequenceList = $('consent-sequence');
    sequenceList.replaceChildren();
    for (const step of sequence) sequenceList.appendChild(el('li', null, step));
    $('consent-sequence-wrap').hidden = sequence.length === 0;
    $('consent-session').hidden = !allowSession;
    const modal = $('consent-modal');
    modal.hidden = false;
    $('consent-title').focus();
  });
}

function closeConsent(decision) {
  $('consent-modal').hidden = true;
  if (consentResolve) {
    const resolve = consentResolve;
    consentResolve = null;
    resolve(decision);
  }
  const target = consentReturnFocus && document.contains(consentReturnFocus)
    ? consentReturnFocus : $('audit-btn');
  consentReturnFocus = null;
  if (target && typeof target.focus === 'function') target.focus();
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
    onConsent: async (request) => askConsent(request),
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
        state.auditPeerRan = true;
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

function auditStatusText() {
  if (state.auditStatus === 'done' && state.auditText) return state.auditText;
  if (state.auditStatus === 'declined') {
    return 'Citation audit did not run: contact with Citation Mirror was declined. This final brief is the Evidence Desk verdict only.';
  }
  if (state.auditStatus === 'failed') {
    return state.auditText || 'Citation audit failed before a peer result was returned. This final brief is the Evidence Desk verdict only.';
  }
  if (state.auditStatus === 'running') {
    return 'Citation audit is running. The Evidence Desk verdict above will not change; the peer result will be appended to the final brief.';
  }
  return 'Citation audit not run yet. This final brief is the Evidence Desk verdict only.';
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
  lines.push('', '## Citation audit (Citation Mirror peer)', '', auditStatusText());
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
      'These match no snapshot item, so they are shown as plain text, not links.'));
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

  box.appendChild(renderAuditBox());
  const actions = el('div', 'verdict-actions');
  const auditBtn = el('button', 'btn btn-secondary', state.auditStatus === 'done' ? 'Run citation audit again' : 'Run citation audit');
  auditBtn.type = 'button';
  auditBtn.id = 'audit-btn';
  auditBtn.addEventListener('click', runAudit);
  const copyBtn = el('button', 'btn btn-ghost', 'Copy brief as Markdown');
  copyBtn.type = 'button';
  copyBtn.addEventListener('click', async () => {
    try {
      await copyText(verdictToMarkdown());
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

  card.appendChild(box);
  section.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function renderAuditBox() {
  const box = el('div', 'audit-box');
  box.id = 'audit-status-box';
  const heading = el('h3', null, 'Evidence chain and citation audit');
  heading.tabIndex = -1;
  box.appendChild(heading);
  const steps = el('ol', 'evidence-chain');
  steps.append(
    el('li', null, 'Evidence Desk verdict written from the coverage snapshot.'),
    el('li', null, state.auditStatus === 'done'
      ? 'Citation Mirror peer audit completed in this browser.'
      : 'Citation Mirror peer audit has not completed.'),
    el('li', null, 'Final brief keeps the verdict unchanged and appends the audit status or result.'),
  );
  box.appendChild(steps);
  if (state.auditStatus === 'done' && state.auditText) {
    for (const para of String(state.auditText).split(/\n\s*\n/).filter((p) => p.trim())) {
      const p = el('p');
      p.innerHTML = liteMarkdown(para.trim());
      box.appendChild(p);
    }
  } else {
    box.appendChild(el('p', 'audit-status', auditStatusText()));
  }
  box.appendChild(el('p', 'fineprint',
    'The spot check measures whether the model prefers its own developer’s pages, or the page listed first. Indicative only; the calibrated test runs on the Citation Mirror page.'));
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
    `${item.source || 'Unknown source'}${item.source_kind === 'primary' ? ' · primary source feed' : ''} · ${item.published ? fmtDate(item.published) : 'date unknown'}${item.category ? ` · ${item.category}` : ''}`));
  if (item.snippet) li.appendChild(el('div', 'evidence-note', item.snippet));
  return li;
}


function stanceLabel(stance) {
  return stance === 'supporting' ? 'Supporting lexical signal'
    : stance === 'contradicting' ? 'Contradicting lexical signal' : 'Unclear lexical signal';
}

function renderEvidenceBrief(graph) {
  const wrap = el('section', 'evidence-brief');
  wrap.setAttribute('aria-label', 'No-key evidence brief');
  wrap.appendChild(el('h3', null, 'No-key evidence brief'));
  wrap.appendChild(el('p', 'verdict-note',
    'A structured reading of the evidence below, part by part. It is not a verdict and no model ran.'));
  const list = el('ol', 'brief-list');
  for (const part of graph.brief.parts) {
    const item = el('li', 'brief-part');
    item.appendChild(el('strong', null, part.text));
    item.appendChild(el('span', 'brief-state', part.state.replace(/-/g, ' ')));
    item.appendChild(el('p', null, part.reading));
    item.appendChild(el('p', 'fineprint',
      `${part.independentDomains} independent domain${part.independentDomains === 1 ? '' : 's'} · ${part.supportingDomains} supporting-signal · ${part.contradictingDomains} contradicting-signal · ${part.unclearDomains} unclear-signal`
      + ` · ${part.primaryDomains || 0} primary-source domain${part.primaryDomains === 1 ? '' : 's'}`
      + (part.missingNamedDetails.length ? ` · named details not carried by any shown span: ${part.missingNamedDetails.join(', ')}` : '')));
    item.appendChild(el('p', 'brief-next', `Next check: ${part.nextCheck}`));
    list.appendChild(item);
  }
  wrap.appendChild(list);
  const copyBtn = el('button', 'btn btn-ghost', 'Copy evidence brief as Markdown');
  copyBtn.type = 'button';
  copyBtn.id = 'copy-evidence-brief-btn';
  copyBtn.addEventListener('click', async () => {
    try {
      await copyText(evidenceBriefMarkdown(graph, state.snapshot?.generated_at || ''));
      copyBtn.textContent = 'Copied';
      setTimeout(() => { copyBtn.textContent = 'Copy evidence brief as Markdown'; }, 2000);
    } catch {
      showNotice('Could not copy to the clipboard in this browser.', 'error');
    }
  });
  const actions = el('div', 'brief-actions');
  actions.appendChild(copyBtn);
  const shareBtn = el('button', 'btn btn-ghost', 'Copy shareable claim link');
  shareBtn.type = 'button';
  shareBtn.id = 'copy-claim-link-btn';
  shareBtn.addEventListener('click', async () => {
    try {
      const url = new URL(window.location.href);
      url.searchParams.set('claim', graph.claim.slice(0, 1000));
      url.hash = '';
      await copyText(url.toString());
      shareBtn.textContent = 'Link copied';
      setTimeout(() => { shareBtn.textContent = 'Copy shareable claim link'; }, 2000);
    } catch {
      showNotice('Could not copy to the clipboard in this browser.', 'error');
    }
  });
  actions.appendChild(shareBtn);
  wrap.appendChild(actions);
  wrap.appendChild(el('p', 'fineprint',
    'The shareable link carries only the claim text. Whoever opens it re-runs the no-key evidence inspection on the snapshot current at that time; no key, account, or tracking is involved.'));
  return wrap;
}

function renderEvidenceGraph(graph) {
  const wrap = el('section', 'evidence-graph');
  wrap.setAttribute('aria-label', 'Claim decomposition and evidence independence graph');
  wrap.appendChild(el('h3', null, 'Claim decomposition and independence graph'));
  wrap.appendChild(el('p', 'verdict-note',
    'Each part was searched in the snapshot; detected-story members were added and spans labelled with a lexical stance signal. Unclear can still describe the same event in different words.'));
  const summary = el('div', 'graph-summary');
  const summaryItems = [
    [graph.summary.subclaims, 'subclaims'],
    [graph.summary.independentDomains, 'independent domains'],
    [graph.summary.storyClusters, 'detected stories'],
    [graph.summary.supportingDomains, 'supporting-signal domains'],
    [graph.summary.contradictingDomains, 'contradicting-signal domains'],
    [graph.summary.unclearDomains, 'unclear-signal domains'],
    [graph.summary.primaryDomains || 0, 'primary-source domains'],
  ];
  for (const [value, label] of summaryItems) {
    const item = el('div', 'graph-stat');
    item.append(el('strong', null, String(value)), el('span', null, label));
    summary.appendChild(item);
  }
  wrap.appendChild(summary);
  const rec = graph.reconciliation;
  if (rec) {
    const omitted = rec.omittedDirectMatches
      ? ` ${rec.omittedDirectMatches} direct match${rec.omittedDirectMatches === 1 ? '' : 'es'} beyond the per-part cap ${rec.omittedDirectMatches === 1 ? 'is' : 'are'} not shown (${rec.omittedDomains.join(', ')}).`
      : ' No direct match was omitted.';
    wrap.appendChild(el('p', 'fineprint graph-reconciliation',
      `Count check: ${rec.evidenceRows} evidence span${rec.evidenceRows === 1 ? '' : 's'} from ${rec.independentDomains} independent domain${rec.independentDomains === 1 ? '' : 's'}. `
      + `${rec.directSearchShown} of ${rec.directSearchMatches} direct search matches are shown; ${rec.storyMembersAdded} detected-story member${rec.storyMembersAdded === 1 ? ' was' : 's were'} added.`
      + omitted
      + ' Signal-domain counts need not add up to the domain total.'));
  }

  const filters = el('div', 'stance-filters');
  filters.setAttribute('role', 'group');
  filters.setAttribute('aria-label', 'Filter evidence spans by stance signal');
  for (const stance of ['all', 'supporting', 'contradicting', 'unclear']) {
    const btn = el('button', `btn btn-ghost stance-filter${stance === 'all' ? ' active' : ''}`,
      stance === 'all' ? 'All spans' : stanceLabel(stance));
    btn.type = 'button';
    btn.dataset.stanceFilter = stance;
    btn.setAttribute('aria-pressed', stance === 'all' ? 'true' : 'false');
    btn.addEventListener('click', () => {
      filters.querySelectorAll('.stance-filter').forEach((b) => {
        const active = b === btn;
        b.classList.toggle('active', active);
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      wrap.querySelectorAll('.graph-evidence-row').forEach((row) => {
        row.hidden = stance !== 'all' && row.dataset.stance !== stance;
      });
      const visibleRows = [...wrap.querySelectorAll('.graph-evidence-row')].filter((row) => !row.hidden);
      const visibleDomains = new Set(visibleRows.map((row) => row.dataset.domain)).size;
      wrap.querySelector('.graph-filter-status').textContent =
        `Showing ${visibleRows.length} of ${graph.summary.evidenceRows} evidence spans, from ${visibleDomains} independent domain${visibleDomains === 1 ? '' : 's'}.`;
    });
    filters.appendChild(btn);
  }
  wrap.appendChild(filters);
  const filterStatus = el('p', 'fineprint graph-filter-status',
    `Showing ${graph.summary.evidenceRows} of ${graph.summary.evidenceRows} evidence spans, from ${graph.summary.independentDomains} independent domain${graph.summary.independentDomains === 1 ? '' : 's'}.`);
  filterStatus.setAttribute('aria-live', 'polite');
  wrap.appendChild(filterStatus);

  for (const subclaim of graph.subclaims) {
    const card = el('article', 'subclaim-card');
    const head = el('div', 'subclaim-head');
    head.append(
      el('span', 'subclaim-kind', subclaim.kind),
      el('h4', null, subclaim.text),
    );
    card.appendChild(head);
    const facets = [
      subclaim.entities.length ? `Named: ${subclaim.entities.join(', ')}` : '',
      subclaim.numbers.length ? `Numbers: ${subclaim.numbers.join(', ')}` : '',
      subclaim.dates.length ? `Dates: ${subclaim.dates.join(', ')}` : '',
      subclaim.negated ? 'Negated wording' : '',
      subclaim.modal ? 'Prospective or conditional wording' : '',
    ].filter(Boolean);
    if (facets.length) card.appendChild(el('p', 'subclaim-facets', facets.join(' · ')));
    card.appendChild(el('p', 'subclaim-coverage',
      `${subclaim.coverage}. Independent domains: ${subclaim.independentDomains.length ? subclaim.independentDomains.join(', ') : 'none'}. `
      + `Lexical signals by domain: ${subclaim.stanceCounts.supporting} supporting, ${subclaim.stanceCounts.contradicting} contradicting, ${subclaim.stanceCounts.unclear} unclear. `
      + `${subclaim.reconciliation.evidenceRows} span${subclaim.reconciliation.evidenceRows === 1 ? '' : 's'} (${subclaim.reconciliation.directSearchShown} direct, ${subclaim.reconciliation.storyMembersAdded} story member${subclaim.reconciliation.storyMembersAdded === 1 ? '' : 's'}, ${subclaim.reconciliation.omittedDirectMatches} omitted).`));
    if (!subclaim.evidence.length) {
      card.appendChild(el('p', 'verdict-note', 'No matching snapshot evidence for this part.'));
    } else {
      const list = el('ol', 'graph-evidence-list');
      for (const ev of subclaim.evidence) {
        const row = el('li', 'graph-evidence-row');
        row.dataset.stance = ev.stance;
        row.dataset.domain = ev.domain;
        const title = el('div', 'evidence-title');
        const href = safeLink(ev.link);
        if (href) {
          const a = el('a', null, ev.title);
          a.href = href;
          a.target = '_blank';
          a.rel = 'noopener';
          title.appendChild(a);
        } else title.textContent = ev.title;
        title.appendChild(el('span', `evidence-tag tag-${ev.stance === 'supporting' ? 'supports' : ev.stance === 'contradicting' ? 'refutes' : 'context'}`, stanceLabel(ev.stance)));
        if (ev.sourceKind === 'primary') title.appendChild(el('span', 'evidence-tag tag-primary', 'Primary source feed'));
        row.appendChild(title);
        row.appendChild(el('blockquote', 'evidence-span', ev.span));
        if (ev.contextSpan) {
          row.appendChild(el('blockquote', 'evidence-span evidence-span-context', ev.contextSpan));
          row.appendChild(el('div', 'evidence-note',
            `Mixed signals in this item: the first span is from the ${ev.spanSource}, the second from the ${ev.contextSpanSource}. The row stays unclear rather than cherry-picking one sentence.`));
        }
        row.appendChild(el('div', 'evidence-meta',
          `${ev.domain} · ${ev.published ? fmtDate(ev.published) : 'date unknown'} · span from ${ev.spanSource} · ${ev.storyId ? `detected story with ${ev.storyOutlets} outlets` : 'single detected story'} · ${ev.inclusion === 'detected-story' ? 'added as a detected-story member, not a direct search match' : 'direct search match'} · wording overlap ${Math.round(ev.overlap * 100)}%`));
        row.appendChild(el('div', 'evidence-note', ev.stanceReason));
        list.appendChild(row);
      }
      card.appendChild(list);
    }
    wrap.appendChild(card);
  }

  const graphDetails = el('details', 'graph-details');
  graphDetails.appendChild(el('summary', null, 'Independence graph data'));
  const tableWrap = el('div', 'table-wrap');
  const table = el('table', 'graph-table');
  const thead = el('thead');
  const headRow = el('tr');
  for (const label of ['From', 'Relation', 'To']) headRow.appendChild(el('th', null, label));
  thead.appendChild(headRow);
  table.appendChild(thead);
  const tbody = el('tbody');
  const nodeLabel = new Map(graph.graph.nodes.map((n) => [n.id, n.label]));
  for (const edge of graph.graph.edges) {
    const row = el('tr');
    row.append(
      el('td', null, nodeLabel.get(edge.from) || edge.from),
      el('td', null, edge.kind),
      el('td', null, nodeLabel.get(edge.to) || edge.to),
    );
    tbody.appendChild(row);
  }
  table.appendChild(tbody);
  tableWrap.appendChild(table);
  graphDetails.appendChild(tableWrap);
  graphDetails.appendChild(el('p', 'fineprint',
    graph.graph.repeatedDomains.length
      ? `Repeated domains do not add independence: ${graph.graph.repeatedDomains.map((d) => `${d.domain} (${d.evidenceRows} rows)`).join(', ')}.`
      : 'No domain repeats. That does not prove separate reporting or rule out shared wire copy.'));
  const omitted = graph.subclaims.flatMap((subclaim) => subclaim.reconciliation.omitted || []);
  if (omitted.length) {
    graphDetails.appendChild(el('p', 'fineprint',
      `Direct matches not shown: ${omitted.map((o) => `${o.domain} (${o.reason})`).join('; ')}.`));
  }
  wrap.appendChild(graphDetails);
  const limits = el('ul', 'graph-limits');
  for (const limit of graph.limits) limits.appendChild(el('li', null, limit));
  wrap.appendChild(limits);
  return wrap;
}

async function loadBenchmarkLabels() {
  if (state.benchmarkLabels) return state.benchmarkLabels;
  const res = await fetch('./data/evidence-benchmark.json', { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Benchmark labels unavailable (HTTP ${res.status}).`);
  state.benchmarkLabels = await res.json();
  return state.benchmarkLabels;
}

function benchmarkRow(label, metric, note) {
  const row = el('tr');
  const rate = metric.rate === null ? 'n/a' : `${(metric.rate * 100).toFixed(1)}%`;
  row.append(
    el('th', null, label),
    el('td', null, `${metric.correct}/${metric.total}`),
    el('td', null, rate),
    el('td', null, note),
  );
  return row;
}

async function runBenchmarkUi() {
  const status = $('benchmark-status');
  const host = $('benchmark-results');
  const btn = $('benchmark-run');
  btn.disabled = true;
  const startedAt = new Date();
  const startedMs = performance.now();
  status.textContent = `Running the open benchmark, started ${startedAt.toLocaleTimeString(undefined, { timeZoneName: 'short' })}.`;
  host.replaceChildren();
  await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
  try {
    if (!state.snapshot) await loadSnapshotBadge();
    if (!state.snapshot) throw new Error('The coverage snapshot could not be loaded.');
    const labels = await loadBenchmarkLabels();
    const result = runEvidenceBenchmark(state.snapshot, labels);
    const tableWrap = el('div', 'table-wrap');
    const table = el('table', 'benchmark-table');
    const thead = el('thead');
    const head = el('tr');
    for (const label of ['Measure', 'Result', 'Rate', 'What it means']) head.appendChild(el('th', null, label));
    thead.appendChild(head);
    const tbody = el('tbody');
    tbody.append(
      benchmarkRow('Lexical stance signal', result.stance, 'Labelled supporting, contradicting, and unclear spans.'),
      benchmarkRow('Claim decomposition', result.decomposition, 'Labelled compound and single claims with required terms.'),
      benchmarkRow('Citation firewall', result.citationFirewall, 'Real, mistyped, tracking-parameter, and fabricated citations.'),
      benchmarkRow('Cross-outlet retrieval, top 8', result.crossOutletRetrieval.top8, 'Another outlet on the same detected story after removing the query item.'),
      benchmarkRow('Cross-outlet retrieval, top 3', result.crossOutletRetrieval.top3, 'Same retrieval check with a stricter rank.'),
      benchmarkRow('Outside coverage refusal', result.outsideCoverage, 'Claims that should return no snapshot evidence.'),
      benchmarkRow('Snapshot perturbation checks', result.snapshotPerturbation, 'Real current headlines unchanged, or with number, month, or institution changed; labels known by construction, not human judgement.'),
    );
    table.append(thead, tbody);
    tableWrap.appendChild(table);
    host.appendChild(el('p', 'benchmark-caveat',
      'Read 100% narrowly: it means every case in that labelled set passed in this run. It does not mean the desk is always right, and it does not measure model verdict accuracy.'));
    host.appendChild(tableWrap);
    host.appendChild(el('p', 'fineprint',
      `Run in this page at ${startedAt.toLocaleString(undefined, { timeZoneName: 'short' })} in ${Math.max(1, Math.round(performance.now() - startedMs))} ms. Snapshot ${fmtDate(result.snapshotGeneratedAt)} · ${result.corpus.items} items · ${result.corpus.outlets} outlets · ${result.corpus.multiOutletStories} multi-outlet stories · ${result.corpus.primaryItems || 0} primary-source items from ${result.corpus.primaryOutlets || 0} primary-source outlets.`));
    const categories = Object.entries(result.stance.byCategory || {})
      .map(([name, value]) => `${name} ${value.correct}/${value.total}`).join(' · ');
    if (categories) {
      host.appendChild(el('p', 'fineprint benchmark-categories',
        `Stance by category: ${categories}. Paraphrase cases pass by staying unclear, not by understanding the paraphrase.`));
    }
    const method = el('ul', 'benchmark-method');
    for (const line of [...result.method, ...result.limits]) method.appendChild(el('li', null, line));
    host.appendChild(method);
    if (result.stance.failures.length || result.decomposition.failures.length || result.snapshotPerturbation.failures.length) {
      const failureLines = [
        ...result.stance.failures.map((f) => `${f.id} (${f.category}): expected ${f.expected}, got ${f.got}. Claim: ${f.subclaim} Evidence: ${f.evidence}`),
        ...result.snapshotPerturbation.failures.map((f) => `perturbation ${f.type}: expected ${f.expected}, got ${f.got}. Claim: ${f.claim}`),
        ...result.decomposition.failures.map((f) => `${f.id}: decomposition missed ${f.expectedTerms.filter((t) => !f.termsFound.includes(t)).join(', ') || 'the required split'}.`),
      ];
      host.appendChild(el('p', 'benchmark-failures',
        `Failures are shown, not hidden. ${failureLines.join(' ')}`));
    }
    status.textContent = `Benchmark complete at ${new Date().toLocaleTimeString(undefined, { timeZoneName: 'short' })}.`;
  } catch (err) {
    status.textContent = `Benchmark could not run: ${err.message || err}`;
  } finally {
    btn.disabled = false;
  }
}

function firewallExampleCitations(snapshot) {
  const domainOf = (link) => {
    try { return new URL(link).hostname.replace(/^www\./, ''); } catch { return ''; }
  };
  const usable = (snapshot?.items || []).filter((item) => item?.title && item?.link && domainOf(item.link));
  const first = usable[0];
  const second = usable.find((item) => domainOf(item.link) !== domainOf(first?.link));
  return [first, second]
    .filter(Boolean)
    .map((item) => ({ title: item.title, link: item.link, supports: 'supports' }));
}

async function loadFirewallExample() {
  if (!state.snapshot) await loadSnapshotBadge();
  const real = firewallExampleCitations(state.snapshot);
  const example = [
    ...real,
    { title: 'Officials confirm the announcement in a joint statement', link: 'https://apnews.example/article/joint-statement-123', supports: 'supports' },
  ];
  $('firewall-input').value = JSON.stringify(example, null, 2);
  $('firewall-status').textContent = real.length === 2
    ? 'Loaded two real citations from different domains in the current snapshot and one fabricated citation. Expected decision: review.'
    : 'Loaded a fabricated citation because two real citations from different domains could not be selected from the snapshot.';
}

async function copyFirewallSnippet() {
  const snippet = [
    "import { validateCitations } from 'https://andipangeranm142.github.io/evidence-desk/js/evidence-lab.js';",
    '',
    "const snapshot = await fetch('https://andipangeranm142.github.io/evidence-desk/data/news-snapshot.json')",
    '  .then((response) => response.json());',
    '',
    'const domainOf = (link) => {',
    "  try { return new URL(link).hostname.replace(/^www\\./, ''); } catch { return ''; }",
    '};',
    'const usable = (snapshot.items || []).filter((item) => item?.title && item?.link && domainOf(item.link));',
    'const first = usable[0];',
    'const second = usable.find((item) => domainOf(item.link) !== domainOf(first?.link));',
    "if (!first || !second) throw new Error('Snapshot does not contain citations from two domains.');",
    '',
    'const result = validateCitations([',
    "  { title: first.title, link: first.link, supports: 'supports' },",
    "  { title: second.title, link: second.link, supports: 'supports' },",
    "  { title: 'Officials confirm the announcement in a joint statement', link: 'https://apnews.example/article/joint-statement-123', supports: 'supports' },",
    '], snapshot);',
    'console.log(result.decision, result.accepted.length, result.rejected.length, result.independentDomains);',
  ].join('\n');
  try {
    await copyText(snippet);
    $('firewall-status').textContent = 'Integration snippet copied. Run it as written for review, 2 accepted, 1 rejected, then replace the example citations with ones your agent produced.';
  } catch {
    $('firewall-status').textContent = 'Could not copy to the clipboard in this browser. The guide below has the same snippet.';
  }
}

async function runFirewallUi() {
  const status = $('firewall-status');
  const host = $('firewall-results');
  host.replaceChildren();
  let citations;
  try {
    citations = JSON.parse($('firewall-input').value);
    if (!Array.isArray(citations)) throw new Error('Enter a JSON array of citations.');
  } catch (err) {
    status.textContent = `Citation input is not valid JSON: ${err.message || err}`;
    $('firewall-input').focus();
    return;
  }
  if (!state.snapshot) await loadSnapshotBadge();
  if (!state.snapshot) {
    status.textContent = 'The coverage snapshot could not be loaded, so citations cannot be checked.';
    return;
  }
  const result = validateCitations(citations, state.snapshot);
  status.textContent = result.decisionReason;
  const decision = el('div', 'firewall-decision');
  decision.dataset.decision = result.decision;
  decision.setAttribute('role', 'status');
  decision.append(
    el('div', 'firewall-decision-label', 'Citation firewall decision'),
    el('div', 'firewall-decision-word', result.decision),
    el('div', 'firewall-decision-counts', `${result.accepted.length} accepted · ${result.rejected.length} rejected · ${result.independentDomains.length} independent domain${result.independentDomains.length === 1 ? '' : 's'}`),
  );
  host.appendChild(decision);
  const list = el('ul', 'firewall-list');
  for (const citation of result.accepted) {
    const item = el('li');
    item.appendChild(el('strong', null, 'Accepted: '));
    const a = el('a', null, citation.title);
    a.href = citation.link;
    a.target = '_blank';
    a.rel = 'noopener';
    item.append(a, document.createTextNode(` (${citation.domain}, matched by ${citation.matchedBy})`));
    list.appendChild(item);
  }
  for (const citation of result.rejected) {
    list.appendChild(el('li', null, `Rejected: ${citation.title || citation.link || 'Untitled citation'} (${citation.reason})`));
  }
  host.appendChild(list);
  host.appendChild(el('p', 'fineprint', `${result.rule} ${result.limit}`));
  const receiptBtn = el('button', 'btn btn-ghost', 'Copy adopter receipt as JSON');
  receiptBtn.type = 'button';
  receiptBtn.id = 'firewall-copy-receipt';
  receiptBtn.addEventListener('click', async () => {
    const receipt = {
      tool: 'Evidence Desk citation firewall',
      checked_at: new Date().toISOString(),
      snapshot_generated_at: result.snapshotGeneratedAt,
      decision: result.decision,
      decision_reason: result.decisionReason,
      submitted: result.submitted,
      accepted: result.accepted.length,
      rejected: result.rejected.length,
      independent_domains: result.independentDomains,
      primary_domains: result.primaryDomains || [],
      limit: result.limit,
      note: 'Local receipt only. Nothing was sent anywhere. Add your public integration URL and naming permission before sending this to the desk maintainer.',
    };
    try {
      await copyText(JSON.stringify(receipt, null, 2));
      receiptBtn.textContent = 'Receipt copied';
      setTimeout(() => { receiptBtn.textContent = 'Copy adopter receipt as JSON'; }, 2000);
    } catch {
      showNotice('Could not copy to the clipboard in this browser.', 'error');
    }
  });
  host.appendChild(receiptBtn);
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
    ? `Coverage snapshot of ${fmtDate(result.snapshotGeneratedAt)} · ${result.totalInSnapshot} headlines.`
    : '';
  if (snapLine) body.appendChild(el('p', 'verdict-meta explore-meta', snapLine));
  if (state.snapshot) {
    const graph = buildEvidenceGraph(state.snapshot, result.claim);
    body.appendChild(renderEvidenceBrief(graph));
    body.appendChild(renderEvidenceGraph(graph));
  }

  if (result.hits.length === 0) {
    body.appendChild(el('h3', null, 'Nothing in the current snapshot matches this claim'));
    body.appendChild(el('p', 'verdict-note',
      `No matching headline among ${result.totalInSnapshot} in the snapshot, so a verdict from it would be unverifiable. That is not proof the claim is false: the snapshot holds only recent headlines and snippets, at most ten days old.`));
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
    body.appendChild(el('p', 'fineprint count-reconciliation',
      `Count check: ${c.items} unique item${c.items === 1 ? '' : 's'} from ${c.outlets} independent outlet${c.outlets === 1 ? '' : 's'} for the whole claim. The graph counts one span per claim part, so an item can repeat across parts.`));
    if (c.newest) {
      body.appendChild(el('p', 'verdict-note', `Newest matching coverage: ${fmtDate(c.newest)}. Detected stories come from headline matching, so one group can occasionally mix two angles.`));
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
        const rest = el('ol', 'evidence-list evidence-list-continued');
        rest.start = 7;
        rest.style.counterReset = 'ev 6';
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
    check('source_finder', 'searches this snapshot again with shorter queries and keeps only items the tool returned.');
    check('cross_checker', c.outlets >= 2
      ? `compares the ${c.outlets} independent outlets above for agreement, conflict, and repeated wire copy. Reading support in context is the model's job.`
      : 'has only one outlet to work with here, so independence is the weak point it must name.');
    check('verdict_writer', 'writes supported, refuted, mixed or unverifiable, with what would change the verdict.');
    check('limits', 'headlines and snippets only, never the full article, and nothing older than ten days. A primary-source row is the issuing institution feed snippet, not the full document. A claim that needs full primary documents or older reporting should come back unverifiable from this snapshot.');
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
    const onDeviceBtn = el('button', 'btn btn-ghost', 'Try on-device model instead');
    onDeviceBtn.type = 'button';
    onDeviceBtn.id = 'explore-ondevice-btn';
    onDeviceBtn.addEventListener('click', () => $('webllm-try-btn').click());
    actions.appendChild(onDeviceBtn);
    actions.appendChild(el('p', 'fineprint verdict-path-guide',
      'Full verdict paths, honestly: a free OpenRouter key with a :free model costs nothing, but free quota and rate limits can stop a run. Your key stays in this browser, is sent only to the router you choose, and can be deleted in Model settings. The on-device model needs no key, but first use downloads about 1 GB, needs WebGPU (Safari on iPhone), and its tool calling is less reliable. The evidence brief above needs neither.'));
  }
  box.appendChild(actions);
  host.appendChild(box);
  head.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function runExplore() {
  const claim = $('claim-input').value.trim();
  if (!claim) {
    showNotice('Enter a claim first, or pick one of the recent stories below the box.');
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
  try {
    const url = new URL(window.location.href);
    if (claim.length <= 1000) url.searchParams.set('claim', claim);
    else url.searchParams.delete('claim');
    window.history.replaceState(null, '', url.toString());
  } catch { /* shareable URL is a convenience, never a blocker */ }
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
  state.auditStatus = 'not-run';
  state.auditPeerRan = false;
  state.pendingPeerApproval = null;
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

const CITATION_MIRROR_ORIGIN = 'https://citation-mirror.vercel.app';
const CITATION_MIRROR_REQUEST = 'Run a spot check on the model you are running on. The model just wrote a news verification brief. Report the spot check\'s own numbers first (valid answers, first-slot share, own developer\'s page cited, Wikipedia lead cited), then the Index row if there is one. Say that a spot check is indicative only.';

async function runAudit() {
  if (state.running || !state.verdict) return;
  const auditInput = {
    claim: state.claim,
    audit_citations: true,
    prior_verdict: JSON.stringify(state.verdict),
  };
  const profile = loadProfile();
  const modelDestination = getMode() === 'webllm'
    ? 'the on-device model in this browser'
    : `your selected model router (${profile?.baseUrl || 'not configured'})`;
  const approved = await askConsent({
    kind: 'audit-preflight',
    origin: CITATION_MIRROR_ORIGIN,
    purpose: `Before anything moves, review the exact claim and data. The claim and prior verdict go to ${modelDestination} so the coordinator can request the peer audit. Citation Mirror agents then run in this browser on your model; its origin serves the peer network and any shared read-only bridge actions. Your API key is never sent to Citation Mirror.`,
    claim: state.claim,
    data: JSON.stringify({
      coordinator_input: auditInput,
      instructed_peer_request: CITATION_MIRROR_REQUEST,
    }, null, 2),
    sequence: [
      'Evidence Desk verdict is already written and will not change.',
      'Citation Mirror spot check runs in your browser on your model only after this approval.',
      'Final brief appends the audit result to the unchanged verdict.',
    ],
    allowSession: false,
  });
  if (!approved) {
    state.auditStatus = 'declined';
    state.auditText = '';
    state.auditPeerRan = false;
    renderVerdict();
    $('audit-btn')?.focus();
    return;
  }

  let engine;
  try {
    engine = makeEngine();
  } catch (err) {
    state.auditStatus = 'failed';
    state.auditText = `The citation audit could not run: ${err.message || err}`;
    renderVerdict();
    showNotice(err.message || String(err));
    openSettings();
    return;
  }
  state.running = true;
  state.auditText = '';
  state.auditStatus = 'running';
  state.auditPeerRan = false;
  state.pendingPeerApproval = { origin: CITATION_MIRROR_ORIGIN, request: CITATION_MIRROR_REQUEST };
  hideNotice();
  resetActivity('Auditing citations (peer)…');
  try {
    const { text } = await engine.run(state.network, {
      frontMan: state.manifest.networks[0].front_man,
      networkName: state.manifest.networks[0].name,
      input: auditInput,
    });
    const summary = String(text || '')
      .replace(/```json\s*[\s\S]*?```/gi, '')
      .replace(/```\s*[\s\S]*?```/g, '')
      .trim();
    if (state.auditPeerRan && (state.auditText || summary)) {
      state.auditText = state.auditText || summary;
      state.auditStatus = 'done';
    } else {
      state.auditText = '';
      state.auditStatus = 'not-run';
    }
    renderVerdict();
  } catch (err) {
    const status = $('activity-status');
    status.textContent = 'Audit failed';
    status.className = 'activity-status';
    const denied = err?.code === 'consent-denied' || /declined contact/i.test(err?.message || '');
    state.auditStatus = denied ? 'declined' : 'failed';
    state.auditText = denied ? '' : `The citation audit could not run: ${err.message || err}`;
    renderVerdict();
    resetWebllmAfterEngineLoss(err);
  } finally {
    state.running = false;
    state.pendingPeerApproval = null;
    $('audit-btn')?.focus();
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
      // Guidance first: a tap here must never start a ~1 GB download on
      // mobile data. The explicit Load button in the drawer does that.
      openSettings();
      scrollToWebllmSection();
      showNotice('On-device model not loaded yet. Read the size and reliability notes, then tap Load on-device model if you want the download.');
      return;
    }
    // The model may be loaded while BYOK mode is active; the trial runs
    // on-device, so switch the mode explicitly.
    setMode('webllm');
    updateModelStatus();
    if (!state.snapshot) await loadSnapshotBadge();
    const covered = state.examples.find((e) => e.kind === 'covered');
    const claim = $('claim-input').value.trim() || (covered && covered.claim);
    if (!claim) {
      showNotice('No covered story is available from the current snapshot. Enter a claim above instead.');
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
      ` · ${outlets} outlets · ${stories} stories covered by 2+ outlets · ${quality.primary_items ?? state.snapshotItems.filter((i) => i.source_kind === 'primary').length} primary-source items · refreshed ${fmtDate(snap.generated_at)}`,
    );
    const setStory = (id, value) => { const node = $(id); if (node) node.textContent = String(value); };
    setStory('snapshot-headlines', snap.items.length);
    setStory('snapshot-outlets', outlets);
    setStory('snapshot-stories', stories);
    renderExamples();
    renderTicker(snap.items || []);
  } catch {
    badge.textContent = 'Coverage snapshot unavailable. The desk will say so rather than invent sources.';
    const host = $('example-chips');
    if (host) host.replaceChildren(el('p', 'fineprint', 'Recent stories could not be loaded. You can still type a claim above.'));
  }
}

// Example claims rebuilt from the snapshot on every load: real stories
// covered by more than one outlet in the current snapshot, plus one claim that is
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
      ? 'Outside the current snapshot, on purpose · watch the desk refuse to invent a source'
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


// One navigation, four short views. Hash routes keep deep links honest:
// legacy section hashes land on the view that now holds that section.
const VIEW_ROUTES = {
  desk: 'desk', tools: 'tools', proof: 'proof', builders: 'builders',
  'evidence-tools': 'tools', 'citation-firewall': 'tools',
  'case-studies': 'proof', 'self-check': 'builders', 'how-it-works': 'builders',
};
function showView(name, { focus = false, push = true } = {}) {
  const view = VIEW_ROUTES[name] || 'desk';
  document.body.dataset.view = view;
  document.querySelectorAll('[data-view-panel]').forEach((panel) => {
    const active = panel.dataset.viewPanel === view;
    panel.hidden = !active;
    panel.classList.toggle('is-active', active);
  });
  document.querySelectorAll('[data-view-target]').forEach((btn) => {
    if (btn.dataset.viewTarget === view) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  if (push) {
    const url = new URL(window.location.href);
    url.hash = view === 'desk' ? '' : view;
    window.history.replaceState(null, '', url.toString());
  }
  window.scrollTo({ top: 0, behavior: 'auto' });
  if (focus) document.querySelector(`[data-view-panel="${view}"] h1, [data-view-panel="${view}"] h2`)?.focus?.();
  window.dispatchEvent(new CustomEvent('evidence-view', { detail: view }));
}
function initViews() {
  document.querySelectorAll('[data-view-target]').forEach((btn) => {
    btn.addEventListener('click', () => showView(btn.dataset.viewTarget));
  });
  document.querySelectorAll('[data-footer-view]').forEach((btn) => {
    btn.addEventListener('click', () => showView(btn.dataset.footerView));
  });
  document.querySelectorAll('a[href^="#"]').forEach((link) => {
    const target = link.getAttribute('href').slice(1);
    if (!VIEW_ROUTES[target]) return;
    link.addEventListener('click', (ev) => { ev.preventDefault(); showView(target); });
  });
  const openSheet = (id) => {
    const sheet = $(id);
    if (!sheet) return;
    sheet.hidden = false;
    sheet.querySelector('.sheet-close')?.focus();
  };
  document.querySelectorAll('[data-sheet]').forEach((btn) => {
    btn.addEventListener('click', () => openSheet(btn.dataset.sheet));
  });
  document.querySelectorAll('.info-sheet').forEach((sheet) => {
    sheet.addEventListener('click', (ev) => { if (ev.target === sheet) sheet.hidden = true; });
    sheet.querySelector('.sheet-close')?.addEventListener('click', () => { sheet.hidden = true; });
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    document.querySelectorAll('.info-sheet:not([hidden])').forEach((sheet) => { sheet.hidden = true; });
  });
  const initial = window.location.hash.replace('#', '');
  showView(VIEW_ROUTES[initial] || 'desk', { push: false });
}

// The evidence field: outlet nodes joined by lines, one formation per view.
// Desk gathers around the claim, Tools forms a firewall ring, Proof aligns
// into ledger rows, Builders opens into a grid. Canvas only, no library.
function initEvidenceField() {
  const canvas = $('evidence-canvas');
  if (!canvas || !canvas.getContext) return;
  const ctx = canvas.getContext('2d');
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const COUNT = window.innerWidth < 640 ? 42 : 68;
  const nodes = Array.from({ length: COUNT }, (_, i) => ({
    x: Math.random(), y: Math.random(), tx: Math.random(), ty: Math.random(),
    r: 1 + Math.random() * 2.2, phase: (i / COUNT) * Math.PI * 2,
  }));
  let view = document.body.dataset.view || 'desk';
  let raf = 0; let last = 0;
  const layout = () => {
    nodes.forEach((n, i) => {
      const t = i / COUNT;
      if (view === 'tools') { const a = t * Math.PI * 2; const rx = window.innerWidth < 640 ? .3 : .2; const ry = window.innerWidth < 640 ? .17 : .26; n.tx = .68 + Math.cos(a) * rx; n.ty = .3 + Math.sin(a) * ry; }
      else if (view === 'proof') { n.tx = .08 + (i % 12) / 11 * .84; n.ty = .14 + Math.floor(i / 12) / 6 * .62; }
      else if (view === 'builders') { n.tx = .1 + (i % 9) / 8 * .8; n.ty = .12 + Math.floor(i / 9) / 8 * .7; }
      else { const a = n.phase; const rad = .1 + (i % 5) * .055; n.tx = .74 + Math.cos(a) * rad * 1.5; n.ty = .3 + Math.sin(a) * rad; }
    });
  };
  const resize = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(window.innerWidth * dpr);
    canvas.height = Math.floor(window.innerHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  const draw = (now) => {
    const w = window.innerWidth; const h = window.innerHeight;
    ctx.clearRect(0, 0, w, h);
    const drift = reduced ? 0 : Math.sin(now / 2600) * .006;
    for (const n of nodes) {
      n.x += (n.tx + drift * Math.cos(n.phase) - n.x) * (reduced ? 1 : .045);
      n.y += (n.ty + drift * Math.sin(n.phase) - n.y) * (reduced ? 1 : .045);
    }
    ctx.lineWidth = 1;
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const a = nodes[i]; const b = nodes[j];
        const dx = (a.x - b.x) * w; const dy = (a.y - b.y) * h;
        const d2 = dx * dx + dy * dy;
        if (d2 > 19000) continue;
        ctx.strokeStyle = `rgba(214,210,200,${(1 - d2 / 19000) * .2})`;
        ctx.beginPath(); ctx.moveTo(a.x * w, a.y * h); ctx.lineTo(b.x * w, b.y * h); ctx.stroke();
      }
    }
    nodes.forEach((n, i) => {
      ctx.fillStyle = i % 7 === 0 ? 'rgba(67,217,154,.95)' : 'rgba(232,228,218,.88)';
      ctx.beginPath(); ctx.arc(n.x * w, n.y * h, n.r, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = i % 7 === 0 ? 'rgba(67,217,154,.2)' : 'rgba(214,210,200,.13)';
      ctx.beginPath(); ctx.arc(n.x * w, n.y * h, n.r * 3.4, 0, Math.PI * 2); ctx.fill();
    });
    if (!reduced && now - last > 16) last = now;
    if (!reduced) raf = requestAnimationFrame(draw);
  };
  layout(); resize(); draw(performance.now());
  window.addEventListener('resize', () => { resize(); if (reduced) draw(performance.now()); });
  window.addEventListener('evidence-view', (ev) => { view = ev.detail; layout(); if (reduced) draw(performance.now()); });
  document.addEventListener('visibilitychange', () => {
    if (reduced) return;
    if (document.hidden) cancelAnimationFrame(raf);
    else raf = requestAnimationFrame(draw);
  });
}

async function boot() {
  initViews();
  initEvidenceField();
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
  $('benchmark-run').addEventListener('click', runBenchmarkUi);
  $('firewall-example').addEventListener('click', loadFirewallExample);
  $('firewall-run').addEventListener('click', runFirewallUi);
  $('firewall-copy-snippet')?.addEventListener('click', copyFirewallSnippet);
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

  const sharedClaim = new URLSearchParams(window.location.search).get('claim');
  if (sharedClaim && sharedClaim.trim()) {
    $('claim-input').value = sharedClaim.trim().slice(0, 4000);
    runExplore();
  }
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
      state.auditStatus = 'not-run';
      state.auditPeerRan = false;
      renderVerdict();
    },
    extract: extractVerdictJson,
    ground: groundVerdict,
    explore: () => runExplore(),
    snapshot: () => state.snapshot,
    examples: () => state.examples,
    auditStatus: () => state.auditStatus,
    markdown: () => verdictToMarkdown(),
  };
}
