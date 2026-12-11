// Verdict-only live check for the deployed Evidence Desk site.
//
// Run: E2E_CLAIM='<claim>' E2E_TAG=case2 node tests/e2e-verdict-only.cjs
// Requires: Playwright + Chromium (npm install && npx playwright
// install chromium, or PLAYWRIGHT_PATH; see tests/playwright.cjs) and an OpenRouter key
// in OPENROUTER_API_KEY, or in a file named by E2E_ENV_FILE.
//
// Verdict leg only: fills the claim, runs the desk, records the verdict,
// summary, confidence, and evidence exactly as rendered. No peer audit,
// no consent modal, no extra model calls. Quota probe runs ONCE; if the
// free daily quota is exhausted (HTTP 429) the script exits 3 immediately
// instead of polling for hours.
//
// Key handling: the key is read from the environment inside this process only
// and typed into the site's settings drawer. It is never logged and never
// written to the repo.
const { chromium } = require('./playwright.cjs');
const { execFileSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const dns = require('dns').promises;
const os = require('os');
const path = require('path');

const SITE = 'https://andipangeranm142.github.io/evidence-desk/';
const OUT = '/tmp/evidence-desk-e2e';
const MODEL = process.env.E2E_MODEL || 'nvidia/nemotron-3-ultra-550b-a55b:free';
const CLAIM = process.env.E2E_CLAIM || 'The UN climate talks ended without a major deal.';
const TAG = process.env.E2E_TAG || 'case';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString().slice(11, 19);
const log = (...a) => console.log(`[${stamp()}]`, ...a);

function readKey() {
  if (process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY.trim();
  if (process.env.E2E_ENV_FILE) {
    const env = fs.readFileSync(process.env.E2E_ENV_FILE, 'utf8');
    const m = env.match(/^OPENROUTER_API_KEY=(.+)$/m);
    if (m) return m[1].trim();
  }
  throw new Error('Set OPENROUTER_API_KEY, or E2E_ENV_FILE to a file containing it.');
}

// One tiny probe call. Returns true when free calls work.
function probeQuota(key) {
  const cfg = path.join(os.tmpdir(), `or-probe-${process.pid}.cfg`);
  try {
    fs.writeFileSync(cfg, `header = "Authorization: Bearer ${key}"\n`, { mode: 0o600 });
    const out = execFileSync('curl', [
      '-s', '-m', '60', 'https://openrouter.ai/api/v1/chat/completions',
      '-K', cfg, '-H', 'Content-Type: application/json',
      '-d', JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'Say OK.' }], max_tokens: 5 }),
    ], { encoding: 'utf8', timeout: 70000 });
    const d = JSON.parse(out);
    if (d.error) {
      log('probe: limited —', String(d.error.message || d.error.code || '').slice(0, 120));
      return false;
    }
    return true;
  } catch (err) {
    log('probe: request failed —', String(err.message || err).slice(0, 120));
    return false;
  } finally {
    try { fs.unlinkSync(cfg); } catch { /* already gone */ }
  }
}

const PORT = Number(process.env.E2E_PORT || 3130);

async function startForwarder(localPort = PORT) {
  const raw = process.env.https_proxy || process.env.HTTPS_PROXY || '';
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
  await new Promise((resolve, reject) => {
    server.listen(localPort, '127.0.0.1', resolve);
    server.on('error', reject);
  });
  return server;
}

async function waitForVisible(page, selector, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const visible = await page.locator(selector).first().isVisible().catch(() => false);
    if (visible) return true;
    const noticeVisible = await page.locator('#notice:not([hidden])').isVisible().catch(() => false);
    if (noticeVisible) {
      const notice = await page.locator('#notice').textContent().catch(() => '');
      throw new Error(`run failed early (${label}): ${notice}`);
    }
    const status = await page.locator('#activity-status').textContent().catch(() => '');
    if (/Failed/.test(status || '')) throw new Error(`run failed early (${label}): activity status "${status}"`);
    await sleep(2000);
  }
  throw new Error(`timeout waiting for ${label || selector}`);
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const key = readKey();
  log('verdict-only — claim:', JSON.stringify(CLAIM), '| model:', MODEL, '| tag:', TAG);
  if (!probeQuota(key)) {
    log('quota exhausted — stopping, no retries');
    process.exit(3);
  }
  log('quota available — proceeding');
  const forwarder = await startForwarder();
  const browser = await chromium.launch({ headless: true, proxy: { server: `http://127.0.0.1:${PORT}` } });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: true });
  const page = await context.newPage();
  const failures = [];
  try {
    let loaded = false;
    for (let attempt = 0; attempt < 2 && !loaded; attempt += 1) {
      try {
        await page.goto(SITE, { waitUntil: 'domcontentloaded', timeout: 60000 });
        loaded = true;
      } catch (err) {
        log(`goto attempt ${attempt + 1} failed:`, String(err.message || err).slice(0, 120));
        if (attempt === 1) throw err;
        await sleep(5000);
      }
    }
    await page.waitForSelector('#claim-input', { timeout: 30000 });
    let badge = '';
    for (let i = 0; i < 30; i += 1) {
      badge = (await page.locator('#snapshot-badge').textContent()).trim();
      if (/headlines/.test(badge)) break;
      await sleep(2000);
    }
    log('snapshot badge:', JSON.stringify(badge));
    if (!/headlines/.test(badge)) failures.push('snapshot badge did not show headlines');
    await page.click('#settings-btn');
    for (let i = 0; i < 3; i += 1) {
      if (await page.locator('#settings-drawer').isVisible().catch(() => false)) break;
      await sleep(2000);
      await page.click('#settings-btn').catch(() => {});
    }
    await page.waitForSelector('#router-url', { timeout: 15000 });
    if (MODEL !== (await page.locator('#model-name').inputValue())) await page.fill('#model-name', MODEL);
    await page.fill('#api-key', key);
    await page.click('#save-profile');
    await sleep(1500);
    if (!(await page.locator('#settings-drawer').isHidden())) failures.push('settings drawer did not close');

    log('verifying claim');
    await page.fill('#claim-input', CLAIM);
    await page.click('#verify-btn');
    const verifyStart = Date.now();
    await waitForVisible(page, '#verdict:not([hidden]) .verdict-badge', 420000, 'verdict badge');
    log('verdict rendered in', Math.round((Date.now() - verifyStart) / 1000), 's');
    const verdict = (await page.locator('#verdict .verdict-badge').textContent()).trim();
    const summary = (await page.locator('#verdict .verdict-summary').textContent()).trim();
    const confidence = await page.locator('#verdict .confidence-label').allInnerTexts().catch(() => []);
    const evidenceCount = await page.locator('#verdict .evidence-list li').count();
    const evidenceLinks = await page.locator('#verdict .evidence-list li a').evaluateAll((as) => as.map((a) => a.href));
    const evidenceMeta = await page.locator('#verdict .evidence-list .evidence-meta').allInnerTexts();
    const evidenceTitles = await page.locator('#verdict .evidence-list li a').allInnerTexts();
    log('verdict:', JSON.stringify(verdict));
    log('summary:', JSON.stringify(summary));
    log('confidence:', JSON.stringify(confidence));
    log('evidence items:', evidenceCount, '| links:', JSON.stringify(evidenceLinks));
    log('evidence meta:', JSON.stringify(evidenceMeta));
    log('evidence titles:', JSON.stringify(evidenceTitles));
    if (!verdict) failures.push('verdict badge empty');
    if (evidenceCount < 2) failures.push(`expected >=2 evidence items, got ${evidenceCount}`);
    if (evidenceLinks.some((h) => !/^https?:\/\//.test(h))) failures.push('an evidence link is not a valid http(s) URL');
    await page.screenshot({ path: `${OUT}/${TAG}-verdict.png`, fullPage: true });
  } catch (err) {
    failures.push(`exception: ${String(err && err.message ? err.message : err).split('\n')[0]}`);
    try {
      const activityItems = await page.locator('#activity-list li').allInnerTexts().catch(() => []);
      log('activity at failure:', JSON.stringify(activityItems.map((s) => s.replace(/\s+/g, ' ').slice(0, 160))));
      const status = await page.locator('#activity-status').textContent().catch(() => '');
      log('activity status at failure:', JSON.stringify(status));
      const transcript = await page.locator('#live-transcript').textContent().catch(() => '');
      log('transcript tail at failure:', JSON.stringify((transcript || '').slice(-1200)));
    } catch { /* ignore diagnostics failure */ }
    try { await page.screenshot({ path: `${OUT}/${TAG}-error.png` }); } catch { /* ignore */ }
  } finally {
    await browser.close();
    forwarder.close();
  }
  if (failures.length) {
    log('VERDICT-ONLY FAILURES:', JSON.stringify(failures, null, 2));
    process.exit(1);
  }
  log('VERDICT-ONLY PASSED');
  process.exit(0);
})().catch((err) => {
  console.log('verdict-only harness error:', String(err && err.message ? err.message : err).split('\n')[0]);
  process.exit(2);
});
