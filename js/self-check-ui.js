// UI wiring for the community conformance self-check section (#self-check).
//
// Renders checker results with textContent only: pasted JSON and fetched
// file contents are untrusted text and must never reach innerHTML.

import { checkPastedNetwork, checkSite } from './self-check.js';

const $ = (id) => document.getElementById(id);

const PILL_LABELS = {
  pass: 'PASS',
  fail: 'FAIL',
  warn: 'WARN',
  info: 'INFO',
  'cannot-check': 'CANNOT CHECK',
};

const VERDICT_LABELS = {
  conforming: 'Conforming',
  'conforming-with-notes': 'Conforming with notes',
  'not-conforming': 'Not conforming yet',
  'not-checked': 'Nothing checked',
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function renderFinding(f) {
  const row = el('div', 'check-row');
  row.appendChild(el('span', `check-pill check-pill-${f.status}`, PILL_LABELS[f.status] || f.status.toUpperCase()));
  const body = el('div', 'check-body');
  const titleLine = el('div');
  titleLine.appendChild(el('span', 'check-title', f.title));
  titleLine.appendChild(el('span', 'check-level', f.level === 'must' ? 'MUST' : f.level === 'should' ? 'SHOULD' : 'INFO'));
  body.appendChild(titleLine);
  body.appendChild(el('p', 'check-detail', f.detail));
  row.appendChild(body);
  return row;
}

function renderGroup(heading, findings) {
  const group = el('div', 'check-group');
  group.appendChild(el('h3', null, heading));
  for (const f of findings) group.appendChild(renderFinding(f));
  return group;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

function renderReport(report) {
  const wrap = $('sc-results');
  wrap.textContent = '';
  const s = report.summary;

  const summary = el('div', 'check-summary');
  summary.appendChild(el('div', `check-verdict check-verdict-${s.verdict}`, VERDICT_LABELS[s.verdict] || s.verdict));
  summary.appendChild(el('p', 'check-headline', s.headline));
  const counts = `${plural(s.pass, 'pass', 'passes')} · ${plural(s.fail, 'fail', 'fails')} · ${plural(s.warn, 'recommendation', 'recommendations')} · ${plural(s.info, 'note', 'notes')} · ${plural(s.cannotCheck, 'cannot check here', 'cannot check here')}`;
  summary.appendChild(el('p', 'check-counts', counts));
  summary.appendChild(el('p', 'fineprint', report.disclaimer));
  wrap.appendChild(summary);

  if (report.findings.length) wrap.appendChild(renderGroup('Manifest', report.findings));
  for (const n of report.networks) {
    wrap.appendChild(renderGroup(n.name ? `Network: ${n.name}` : 'Network', n.findings));
  }
}

function setBusy(busy, statusText) {
  for (const id of ['sc-check-url', 'sc-check-paste', 'sc-check-own']) {
    $(id).disabled = busy;
  }
  $('sc-status').textContent = statusText;
}

async function runCheck(kind) {
  const results = $('sc-results');
  results.textContent = '';
  setBusy(true, 'Checking...');
  try {
    let report;
    if (kind === 'paste') {
      const text = $('sc-paste').value;
      if (!text.trim()) {
        setBusy(false, 'Paste a network JSON document first.');
        return;
      }
      report = checkPastedNetwork(text);
    } else if (kind === 'own') {
      const url = new URL('evidence_desk', window.location.href).href;
      $('sc-url').value = url;
      report = await checkSite(url);
    } else {
      const url = $('sc-url').value;
      if (!url.trim()) {
        setBusy(false, 'Enter a site, network, manifest, or network-definition URL first.');
        return;
      }
      report = await checkSite(url);
    }
    renderReport(report);
    setBusy(false, `Checked ${report.networks.length} network${report.networks.length === 1 ? '' : 's'}: ${report.summary.headline}`);
  } catch (err) {
    setBusy(false, `The check itself failed (${err && err.message ? err.message : err}). Nothing was checked.`);
  }
}

$('sc-check-url').addEventListener('click', () => runCheck('url'));
$('sc-check-paste').addEventListener('click', () => runCheck('paste'));
$('sc-check-own').addEventListener('click', () => runCheck('own'));
