// No-key explorer QA against the local build (no model, no quota).
//
// Serves the repo on loopback and drives the real page at 390px (iPhone)
// and 1280px (desktop): examples derived from the current snapshot, the
// evidence explorer with and without coverage, the verify button's
// behaviour without a key, a grounding card with an invented citation,
// the settings focus trap, overflow and console errors. Screenshots go
// to QA_OUT (default /tmp/evidence-desk-qa).
//
// Run: node tests/qa-explore.cjs
// Requires: Playwright + Chromium (see tests/playwright.cjs). When an
// https_proxy is set, external requests (fonts) go through a loopback
// forwarder on port 3130, reusing one that is already listening.

const { chromium } = require('./playwright.cjs');
const { createServer } = require('node:http');
const { readFile, mkdir } = require('node:fs/promises');
const net = require('net');
const dns = require('dns').promises;
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const OUT = process.env.QA_OUT || '/tmp/evidence-desk-qa';
const MIME = { '.json': 'application/json', '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css' };

async function startForwarder(localPort = 3130) {
  const raw = process.env.https_proxy || process.env.HTTPS_PROXY || '';
  if (!raw) return null;
  const u = new URL(raw);
  const target = await dns.lookup(u.hostname, { family: 6 });
  const server = net.createServer((client) => {
    const upstream = net.connect({ host: target.address, port: Number(u.port) || 3128 });
    client.pipe(upstream);
    upstream.pipe(client);
    const onErr = () => { client.destroy(); upstream.destroy(); };
    client.on('error', onErr);
    upstream.on('error', onErr);
  });
  return new Promise((resolve) => {
    server.once('error', () => resolve(null)); // already listening: reuse it
    server.listen(localPort, '127.0.0.1', () => resolve(server));
  });
}

function startLocalServer() {
  const server = createServer(async (req, res) => {
    try {
      const urlPath = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
      const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\//, '');
      const file = path.join(ROOT, rel);
      if (!file.startsWith(ROOT)) throw new Error('outside root');
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[file.slice(file.lastIndexOf('.'))] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

let failed = 0;
const check = (name, cond, detail = '') => {
  console.log(`  ${cond ? 'ok' : 'FAIL'} - ${name}${detail ? ` (${detail})` : ''}`);
  if (!cond) failed += 1;
};

async function runViewport(browser, site, { name, width, height }) {
  console.log(`\n[${name} ${width}x${height}]`);
  const context = await browser.newContext({
    viewport: { width, height },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await context.newPage();
  const errors = [];
  let fontNoise = 0;
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('requestfailed', (r) => {
    if (/fonts\.(googleapis|gstatic)\.com/.test(r.url())) { fontNoise += 1; return; }
    errors.push(`requestfailed: ${r.url()}`);
  });
  await page.goto(site, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('.example-card', { timeout: 20000 });

  const badge = await page.locator('#snapshot-badge').textContent();
  console.log(`  badge: ${badge.trim()}`);
  check('badge states refresh time and primary items', /Snapshot refreshed/.test(badge) && /primary-source items/.test(badge));

  const examples = await page.evaluate(() => [...document.querySelectorAll('.example-card')].map((b) => ({
    kind: b.dataset.kind, claim: b.dataset.claim, meta: b.querySelector('.example-meta').textContent,
    height: b.getBoundingClientRect().height,
  })));
  console.log(`  examples: ${examples.map((e) => `[${e.kind}] ${e.claim.slice(0, 60)}`).join(' | ')}`);
  check('at least three covered examples from today\u2019s snapshot',
    examples.filter((e) => e.kind === 'covered').length >= 3);
  check('one deliberately out-of-coverage example', examples.some((e) => e.kind === 'outside'));
  check('example touch targets at least 44px', examples.every((e) => e.height >= 44),
    examples.map((e) => Math.round(e.height)).join(','));

  const exploreBox = await page.locator('#explore-btn').boundingBox();
  check('no-key button reachable in the first screen',
    exploreBox && exploreBox.y + exploreBox.height <= height + 4,
    `button ends at ${exploreBox ? Math.round(exploreBox.y + exploreBox.height) : '?'}px of ${height}`);
  await page.screenshot({ path: path.join(OUT, `${name}-first-screen.png`) });

  // First click a visitor makes: a covered story, no key anywhere.
  await page.locator('.example-card[data-kind="covered"]').first().click();
  await page.waitForSelector('#explore .coverage-stats', { timeout: 10000 });
  await page.waitForFunction(() => {
    const badge = document.querySelector('.explore-badge')?.getBoundingClientRect();
    const topbar = document.querySelector('.topbar')?.getBoundingClientRect();
    return badge && topbar && badge.top >= topbar.bottom - 1 && badge.top < 260;
  }, null, { timeout: 10000 });
  const explored = await page.evaluate(() => ({
    badge: document.querySelector('.explore-badge')?.textContent,
    stats: [...document.querySelectorAll('.coverage-stat strong')].map((n) => Number(n.textContent)),
    stories: document.querySelectorAll('#explore .story-title').length,
    links: [...document.querySelectorAll('#explore .evidence-list a')].map((a) => a.href),
    drawerOpen: !document.querySelector('#settings-drawer').hidden,
    keyCta: !!document.querySelector('#explore-key-btn'),
    checks: document.querySelectorAll('#explore .agent-checks li').length,
    subclaims: document.querySelectorAll('#explore .subclaim-card').length,
    graphRows: document.querySelectorAll('#explore .graph-evidence-row').length,
    graphDomains: new Set([...document.querySelectorAll('#explore .graph-evidence-row')].map((r) => r.dataset.domain)).size,
    graphStatus: document.querySelector('#explore .graph-filter-status')?.textContent || '',
    graphReconciliation: document.querySelector('#explore .graph-reconciliation')?.textContent || '',
    coverageReconciliation: document.querySelector('#explore .count-reconciliation')?.textContent || '',
    badgeTop: document.querySelector('.explore-badge')?.getBoundingClientRect().top,
    topbarBottom: document.querySelector('.topbar')?.getBoundingClientRect().bottom,
    activeFilterBg: getComputedStyle(document.querySelector('#explore .stance-filter.active')).backgroundColor,
    activeFilterColor: getComputedStyle(document.querySelector('#explore .stance-filter.active')).color,
    graphText: document.querySelector('#explore .evidence-graph')?.textContent || '',
    briefText: document.querySelector('#explore .evidence-brief')?.textContent || '',
    copyBrief: !!document.querySelector('#copy-evidence-brief-btn'),
    pathGuide: document.querySelector('#explore .verdict-path-guide')?.textContent || '',
    onDeviceCta: !!document.querySelector('#explore-ondevice-btn'),
    text: document.querySelector('#explore').textContent,
  }));
  check('explorer labelled evidence, not a verdict', /Evidence, not a verdict/.test(explored.badge || ''));
  check('explorer shows 2+ independent outlets', explored.stats[1] >= 2, `stats ${explored.stats.join('/')}`);
  check('explorer shows detected stories with real links',
    explored.stories >= 1 && explored.links.length >= 2 && explored.links.every((l) => /^https?:\/\//.test(l)));
  check('no settings wall on the first click', !explored.drawerOpen && explored.keyCta);
  check('duplicate agent-check list is removed', explored.checks === 0);
  check('no-key brief is structured and copyable',
    /No-key evidence brief/.test(explored.briefText) && /not a verdict/.test(explored.briefText)
    && /Next check:/.test(explored.briefText) && explored.copyBrief);
  check('verdict paths state cost, key handling, and on-device limits',
    /costs nothing/.test(explored.pathGuide) && /key stays here/.test(explored.pathGuide)
    && /about 1 GB/.test(explored.pathGuide) && explored.onDeviceCta);
  check('no-key graph decomposes claim with real spans', explored.subclaims >= 1 && explored.graphRows >= 2 && /independent domains/.test(explored.graphText));
  check('graph status reconciles spans and domains',
    explored.graphStatus.includes(`Showing ${explored.graphRows} of ${explored.graphRows} evidence spans`)
    && explored.graphStatus.includes(`from ${explored.graphDomains} independent domain`)
    && /Count check:/.test(explored.graphReconciliation)
    && /direct search match/.test(explored.graphReconciliation)
    && /Count check:/.test(explored.coverageReconciliation),
    `${explored.graphStatus} | ${explored.graphReconciliation}`);
  check('auto-scroll keeps evidence heading below sticky bar',
    explored.badgeTop >= explored.topbarBottom - 1,
    `badge top ${Math.round(explored.badgeTop)}, topbar bottom ${Math.round(explored.topbarBottom)}`);
  check('active stance filter has accent background with dark text',
    explored.activeFilterBg === 'rgb(67, 217, 154)' && explored.activeFilterColor === 'rgb(6, 35, 26)',
    `${explored.activeFilterBg} / ${explored.activeFilterColor}`);
  await page.locator('#explore .stance-filter[data-stance-filter="supporting"]').click();
  const filtered = await page.evaluate(() => ({
    pressed: document.querySelector('#explore .stance-filter[data-stance-filter="supporting"]').getAttribute('aria-pressed'),
    visibleStances: [...document.querySelectorAll('#explore .graph-evidence-row:not([hidden])')].map((r) => r.dataset.stance),
    status: document.querySelector('#explore .graph-filter-status').textContent,
  }));
  check('stance filter is keyboard-ready and filters rows', filtered.pressed === 'true' && filtered.visibleStances.every((x) => x === 'supporting') && /Showing/.test(filtered.status));
  await page.locator('#explore .stance-filter[data-stance-filter="unclear"]').click();
  const unclearFiltered = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#explore .graph-evidence-row:not([hidden])')];
    return {
      rows: rows.length,
      domains: new Set(rows.map((r) => r.dataset.domain)).size,
      stances: rows.map((r) => r.dataset.stance),
      status: document.querySelector('#explore .graph-filter-status').textContent,
    };
  });
  check('unclear filter status matches visible spans and domains',
    unclearFiltered.stances.every((x) => x === 'unclear')
    && unclearFiltered.status.includes(`Showing ${unclearFiltered.rows} of`)
    && unclearFiltered.status.includes(`from ${unclearFiltered.domains} independent domain`),
    unclearFiltered.status);
  await page.locator('#explore .stance-filter[data-stance-filter="all"]').click();
  const numbering = await page.evaluate(() => {
    const continued = document.querySelector('#explore .evidence-list-continued');
    return continued ? { start: continued.start, counterReset: continued.style.counterReset } : null;
  });
  check('continued evidence numbering does not restart',
    !numbering || (numbering.start === 7 && numbering.counterReset === 'ev 6'),
    JSON.stringify(numbering));
  await page.locator('#explore-card').screenshot({ path: path.join(OUT, `${name}-explore-covered.png`) });

  await page.locator('#copy-evidence-brief-btn').click();
  await page.waitForFunction(() => document.querySelector('#copy-evidence-brief-btn').textContent === 'Copied');
  const copiedBrief = await page.evaluate(() => navigator.clipboard.readText());
  check('copy evidence brief writes Markdown to the clipboard',
    /no-key evidence brief/.test(copiedBrief) && copiedBrief.length > 100,
    `${copiedBrief.length} chars`);
  await page.locator('#copy-claim-link-btn').click();
  await page.waitForFunction(() => document.querySelector('#copy-claim-link-btn').textContent === 'Link copied');
  const copiedClaimLink = await page.evaluate(() => navigator.clipboard.readText());
  check('copy shareable claim link writes the claim URL to the clipboard',
    copiedClaimLink.includes('?claim=') && copiedClaimLink.length > 30,
    copiedClaimLink.slice(0, 80));

  // The honest empty case.
  await page.locator('.example-card[data-kind="outside"]').click();
  await page.waitForFunction(() => /Nothing in the current snapshot/.test(document.querySelector('#explore').textContent), null, { timeout: 10000 });
  const outsideText = await page.locator('#explore').textContent();
  check('outside coverage says unverifiable, not false',
    /Unverifiable/.test(outsideText) && /not proof the claim is false/.test(outsideText));
  await page.locator('#explore-card').screenshot({ path: path.join(OUT, `${name}-explore-outside.png`) });

  // Typed claim, then the verify button without a key.
  await page.fill('#claim-input', examples.find((e) => e.kind === 'covered').claim);
  await page.locator('#verify-btn').click();
  await page.waitForSelector('#explore .coverage-stats', { timeout: 10000 });
  const verifyNoKey = await page.evaluate(() => ({
    drawerOpen: !document.querySelector('#settings-drawer').hidden,
    notice: document.querySelector('#notice').textContent,
  }));
  check('verify without a key shows evidence first, not settings',
    !verifyNoKey.drawerOpen && /No model configured/.test(verifyNoKey.notice));

  // Grounding card: one real citation from the live snapshot, one invented.
  const grounding = await page.evaluate(() => {
    const snap = window.__edTest.snapshot();
    const real = snap.items[0];
    const real2 = snap.items.find((i) => i.source !== real.source);
    const verdict = window.__edTest.ground({
      verdict: 'supported', confidence: 0.97,
      summary: 'Fixture summary for the grounding card.',
      evidence: [
        { title: real.title, link: real.link, supports: 'supports', note: 'Real item.' },
        { title: real2.title, link: real2.link, supports: 'supports', note: 'Real item.' },
        { title: 'Officials confirm everything in a joint statement', link: 'https://apnews.example/joint', supports: 'supports', note: 'Invented.' },
      ],
      what_would_change_verdict: '', limitations: '',
    }, { items: snap.items, snapshotGeneratedAt: snap.generated_at });
    window.__edTest.renderFixture(verdict, 'Grounding fixture claim.');
    return {
      kept: verdict.evidence.length, dropped: verdict.droppedCitations.length,
      card: document.querySelector('#verdict-card').textContent,
      inventedLinked: [...document.querySelectorAll('#verdict-card a')].some((a) => a.href.includes('apnews.example')),
    };
  });
  check('invented citation removed on the card', grounding.kept === 2 && grounding.dropped === 1);
  check('card reports the removal and the snapshot date',
    /removed before this card was drawn/.test(grounding.card) && /Coverage snapshot of/.test(grounding.card));
  check('strength is code-computed, model confidence labelled',
    /Evidence strength, computed by code/.test(grounding.card) && /uncalibrated confidence 97%/.test(grounding.card));
  check('invented citation is never a link', !grounding.inventedLinked);
  await page.locator('#verdict-card').screenshot({ path: path.join(OUT, `${name}-grounding-card.png`) });
  const verdictCopyBtn = page.locator('#verdict-card button', { hasText: 'Copy brief as Markdown' });
  await verdictCopyBtn.click();
  await page.waitForFunction(() => [...document.querySelectorAll('#verdict-card button')]
    .some((button) => button.textContent.includes('Copied')));
  const copiedVerdict = await page.evaluate(() => navigator.clipboard.readText());
  check('copy verdict brief writes Markdown to the clipboard',
    /Grounding fixture claim/.test(copiedVerdict) && copiedVerdict.length > 100,
    `${copiedVerdict.length} chars`);

  // Open benchmark and citation firewall, both without a key.
  await page.locator('[data-view-target="tools"]').click();
  await page.locator('#benchmark-run').click();
  await page.waitForFunction(() => /Benchmark complete/.test(document.querySelector('#benchmark-status').textContent), null, { timeout: 30000 });
  const benchmarkText = await page.locator('#benchmark-results').textContent();
  const benchmarkStatus = await page.locator('#benchmark-status').textContent();
  check('benchmark shows labelled measures and limit',
    /Lexical stance signal/.test(benchmarkText) && /Citation firewall/.test(benchmarkText)
    && /Snapshot perturbation checks/.test(benchmarkText)
    && /primary-source items/.test(benchmarkText)
    && /does not measure model verdict accuracy/.test(benchmarkText));
  check('benchmark shows run time and narrow 100 percent caveat',
    /Run in this page at/.test(benchmarkText) && /100% means every labelled case passed/.test(benchmarkText)
    && /Benchmark complete at/.test(benchmarkStatus),
    benchmarkStatus);
  await page.locator('#benchmark-results').screenshot({ path: path.join(OUT, `${name}-benchmark.png`) });
  await page.locator('#firewall-example').click();
  const firewallExample = JSON.parse(await page.locator('#firewall-input').inputValue());
  const firewallExampleDomains = firewallExample.slice(0, 2).map((citation) => new URL(citation.link).hostname.replace(/^www\./, ''));
  check('firewall example uses two real citations from different domains plus one fabricated',
    firewallExample.length === 3 && new Set(firewallExampleDomains).size === 2
    && firewallExample[2].link.includes('apnews.example'),
    JSON.stringify(firewallExampleDomains));
  await page.locator('#firewall-run').click();
  await page.waitForSelector('.firewall-decision', { timeout: 10000 });
  const firewallText = await page.locator('#firewall-results').textContent();
  const firewallStatus = await page.locator('#firewall-status').textContent();
  check('firewall accepts real and rejects fabricated citation',
    /Accepted:/.test(firewallText) && /Rejected:/.test(firewallText) && /does not prove/.test(firewallText));
  check('firewall offers a local receipt', await page.locator('#firewall-copy-receipt').count() === 1);
  await page.locator('#firewall-copy-snippet').click();
  await page.waitForFunction(() => /Snippet copied/.test(document.querySelector('#firewall-status').textContent));
  const copiedSnippet = await page.evaluate(() => navigator.clipboard.readText());
  check('copy integration snippet writes runnable code to the clipboard',
    copiedSnippet.includes('validateCitations') && copiedSnippet.includes('news-snapshot.json'),
    `${copiedSnippet.length} chars`);
  await page.locator('#firewall-copy-receipt').click();
  await page.waitForFunction(() => document.querySelector('#firewall-copy-receipt').textContent === 'Receipt copied');
  const copiedReceipt = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()));
  check('copy receipt writes the firewall decision JSON to the clipboard',
    copiedReceipt.decision === 'review' && copiedReceipt.accepted === 2 && copiedReceipt.rejected === 1,
    JSON.stringify(copiedReceipt));
  check('firewall explains review decision and two-domain rule',
    /review/.test(firewallText) && /2 accepted/.test(firewallText)
    && /Review means/.test(firewallStatus)
    && /at least two/.test(firewallText),
    firewallStatus);
  await page.locator('#citation-firewall').screenshot({ path: path.join(OUT, `${name}-firewall.png`) });

  // Consent preflight shows exact claim/data; denying leaves an honest not-run brief.
  await page.locator('[data-view-target="desk"]').click();
  await page.locator('#audit-btn').click();
  await page.waitForSelector('#consent-modal:not([hidden])');
  const consent = await page.evaluate(() => ({
    claim: document.querySelector('#consent-claim').textContent,
    data: document.querySelector('#consent-data').textContent,
    sequence: document.querySelector('#consent-sequence').textContent,
    sessionHidden: document.querySelector('#consent-session').hidden,
    focused: document.activeElement.id,
  }));
  check('consent shows exact claim, data, and evidence chain',
    consent.claim === 'Grounding fixture claim.' && consent.data.includes('coordinator_input')
    && /Verdict stays unchanged/.test(consent.sequence) && /Spot check/.test(consent.sequence)
    && /Brief adds/.test(consent.sequence) && consent.sessionHidden);
  check('consent focus starts on heading, not approval', consent.focused === 'consent-title');
  await page.screenshot({ path: path.join(OUT, `${name}-consent.png`) });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#consent-modal').hidden);
  const denied = await page.evaluate(() => ({
    status: window.__edTest.auditStatus(),
    card: document.querySelector('#audit-status-box').textContent,
    markdown: window.__edTest.markdown(),
    focused: document.activeElement.id,
  }));
  check('declined audit is explicit in card and copied brief',
    denied.status === 'declined' && /audit declined/.test(denied.card) && /audit declined/.test(denied.markdown));
  check('focus returns to audit button after denial', denied.focused === 'audit-btn');

  // Focus trap: Tab from the last control in the drawer wraps inside it.
  await page.locator('#settings-btn').click();
  await page.waitForSelector('#settings-drawer:not([hidden])');
  const trapped = await page.evaluate(() => {
    const drawer = document.querySelector('#settings-drawer');
    const focusable = [...drawer.querySelectorAll('button:not([disabled]), input:not([disabled]), a[href]')]
      .filter((n) => n.offsetParent !== null);
    focusable[focusable.length - 1].focus();
    return focusable.length;
  });
  await page.keyboard.press('Tab');
  const stillInside = await page.evaluate(() => document.querySelector('#settings-drawer').contains(document.activeElement));
  check('focus stays inside the settings drawer', stillInside, `${trapped} focusable controls`);
  await page.keyboard.press('Escape');
  check('escape closes the drawer', await page.evaluate(() => document.querySelector('#settings-drawer').hidden));

  const shared = await page.evaluate(async () => {
    const claim = document.querySelector('.example-card[data-kind="covered"]')?.dataset.claim || '';
    return { claim, nav: document.querySelectorAll('.dock button').length,
      shareBtn: !!document.querySelector('#copy-claim-link-btn'),
      urlClaim: new URLSearchParams(window.location.search).get('claim') };
  });
  check('one dock navigation and shareable claim link are present',
    shared.nav === 4 && shared.shareBtn && shared.urlClaim === shared.claim,
    JSON.stringify(shared));
  await page.goto(`${site}?claim=${encodeURIComponent(shared.claim)}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('#explore .coverage-stats', { timeout: 20000 });
  check('shared claim link re-runs no-key inspection',
    await page.evaluate(() => document.querySelector('#claim-input').value.length > 10
      && /Evidence, not a verdict/.test(document.querySelector('.explore-badge')?.textContent || '')));
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check('no horizontal overflow', overflow <= 0, `${overflow}px`);
  check('no console or page errors', errors.length === 0, errors.join(' | '));
  if (fontNoise) console.log(`  (filtered ${fontNoise} Google Fonts load failure(s))`);
  await context.close();
}

(async () => {
  await mkdir(OUT, { recursive: true });
  const forwarder = await startForwarder();
  const local = await startLocalServer();
  const site = `http://127.0.0.1:${local.address().port}/`;
  console.log(`local build: ${site}  screenshots: ${OUT}`);
  const launch = { headless: true };
  if (process.env.https_proxy || process.env.HTTPS_PROXY) {
    launch.proxy = { server: 'http://127.0.0.1:3130', bypass: '127.0.0.1,localhost' };
  }
  const browser = await chromium.launch(launch);
  try {
    await runViewport(browser, site, { name: 'mobile-390', width: 390, height: 844 });
    await runViewport(browser, site, { name: 'desktop-1280', width: 1280, height: 900 });
  } finally {
    await browser.close();
    local.close();
    if (forwarder) forwarder.close();
  }
  if (failed) { console.log(`\n${failed} QA check(s) failed.`); process.exit(1); }
  console.log('\nALL EXPLORE QA CHECKS PASSED');
})().catch((err) => {
  console.error('QA FAILED:', err.message);
  process.exit(1);
});
