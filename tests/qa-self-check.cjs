// Functional + viewport QA for the community conformance self-check section.
//
// Exercises the real UI in a real browser at 390px (iPhone) and 1280px
// (desktop): a pasted network with website_* in tools must FAIL
// network.validates; our own pasted network must have 0 failures; the
// "Check this site's own network" button must run end to end with 0
// failures. Also checks horizontal overflow and console/page errors.
//
// Run against the live site:
//   node tests/qa-self-check.cjs
// Run against a local loopback server serving the repo root (pre-push):
//   LOCAL=1 node tests/qa-self-check.cjs
//
// Requires: Playwright + Chromium (npm install && npx playwright
// install chromium, or PLAYWRIGHT_PATH; see tests/playwright.cjs). Uses the same
// localhost egress forwarder as tests/qa-viewport.cjs.

const { chromium } = require('./playwright.cjs');
const { createServer } = require('node:http');
const { readFile } = require('node:fs/promises');
const net = require('net');
const dns = require('dns').promises;
const path = require('node:path');

const LIVE_SITE = 'https://andipangeranm142.github.io/evidence-desk/';
const ROOT = path.resolve(__dirname, '..');

const BAD_NETWORK = JSON.stringify({
  llm_config: { model_name: 'example/model' },
  max_steps: 12,
  metadata: { description: 'A broken test network.' },
  tools: [
    {
      name: 'front',
      function: { description: 'Answers.', parameters: { type: 'object', properties: { request: { type: 'string' } }, required: ['request'] } },
      instructions: 'Answer questions. When you have no website_* tools, another site assistant is asking.',
      tools: ['worker', 'website_search_news_snapshot'],
    },
    {
      name: 'worker',
      function: { description: 'Works.', parameters: { type: 'object', properties: { request: { type: 'string' } }, required: ['request'] } },
      instructions: 'Do the work.',
      tools: [],
    },
  ],
});

const MIME = { '.json': 'application/json', '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css' };

async function startForwarder(localPort = 3130) {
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
      const ext = file.slice(file.lastIndexOf('.'));
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

(async () => {
  const forwarder = await startForwarder();
  let localServer = null;
  let site = process.env.SITE || LIVE_SITE;
  if (process.env.LOCAL === '1') {
    localServer = await startLocalServer();
    site = `http://127.0.0.1:${localServer.address().port}/`;
    console.log('local server:', site);
  }
  const ownNetworkText = await readFile(path.join(ROOT, 'evidence_desk.network.json'), 'utf8');

  // Bypass the egress proxy for the loopback server: the proxy cannot reach
  // localhost, so local requests go direct while external ones (fonts, the
  // live own-network check) still use the forwarder.
  const browser = await chromium.launch({ headless: true, proxy: { server: 'http://127.0.0.1:3130', bypass: '127.0.0.1,localhost' } });
  const errors = [];
  const notes = [];
  let failed = 0;
  const check = (name, cond, detail = '') => {
    console.log(`  ${cond ? 'ok' : 'FAIL'} - ${name}${detail ? ` (${detail})` : ''}`);
    if (!cond) failed += 1;
  };

  for (const width of [390, 1280]) {
    console.log(`\n[${width}px] ${site}`);
    const context = await browser.newContext({ viewport: { width, height: 844 }, ignoreHTTPSErrors: true });
    const page = await context.newPage();
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`[${width}] console: ${m.text()}`); });
    page.on('pageerror', (e) => errors.push(`[${width}] pageerror: ${e.message}`));
    page.on('requestfailed', (r) => {
      const url = r.url();
      if (url.includes('andipangeranm142.github.io') || url.includes('127.0.0.1')) {
        errors.push(`[${width}] reqfail: ${url} ${(r.failure() || {}).errorText || ''}`);
      } else {
        notes.push(`[${width}] reqfail (third-party, ignored): ${url}`);
      }
    });
    await page.goto(`${site}#self-check`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('#self-check', { timeout: 30000 });
    await page.locator('#self-check').scrollIntoViewIfNeeded();

    check('section visible', await page.locator('#self-check').isVisible());
    check('URL input present', await page.locator('#sc-url').isVisible());
    check('paste box present', await page.locator('#sc-paste').isVisible());
    check('three buttons present', (await page.locator('#sc-check-url, #sc-check-paste, #sc-check-own').count()) === 3);

    // 1. Pasted broken network: website_* in tools must FAIL network.validates.
    await page.fill('#sc-paste', BAD_NETWORK);
    await page.click('#sc-check-paste');
    await page.waitForSelector('#sc-results .check-summary', { timeout: 30000 });
    const badSummary = await page.locator('#sc-results .check-verdict').innerText();
    const badCounts = await page.locator('#sc-results .check-counts').innerText();
    check('broken network verdict is not-conforming', /Not conforming/.test(badSummary), badSummary);
    check('broken network shows a failure count', /[1-9]\d* fail/.test(badCounts), badCounts);
    const badRows = await page.$$eval('#sc-results .check-row', (rows) => rows.map((r) => ({
      pill: (r.querySelector('.check-pill') || {}).textContent || '',
      title: (r.querySelector('.check-title') || {}).textContent || '',
    })));
    check('broken network fails the tool-reference rule', badRows.some((r) => r.pill === 'FAIL' && /reference runtime/.test(r.title)));

    // 2. Our own pasted network: 0 failures.
    await page.fill('#sc-paste', ownNetworkText);
    await page.click('#sc-check-paste');
    await page.waitForFunction(() => {
      const c = document.querySelector('#sc-results .check-counts');
      return c && /0 fail/.test(c.textContent);
    }, { timeout: 30000 });
    const goodCounts = await page.locator('#sc-results .check-counts').innerText();
    const goodVerdict = await page.locator('#sc-results .check-verdict').innerText();
    check('own pasted network has 0 failures', /0 fail/.test(goodCounts), goodCounts);
    check('own pasted network verdict is conforming', /Conforming/.test(goodVerdict), goodVerdict);

    // 3. One-click check of this site's own network (manifest + network fetch).
    await page.click('#sc-check-own');
    await page.waitForFunction(() => {
      const c = document.querySelector('#sc-results .check-counts');
      return c && /0 fail/.test(c.textContent);
    }, { timeout: 60000 });
    const ownCounts = await page.locator('#sc-results .check-counts').innerText();
    const ownVerdict = await page.locator('#sc-results .check-verdict').innerText();
    check('own site check has 0 failures', /0 fail/.test(ownCounts), ownCounts);
    check('own site verdict is conforming', /Conforming/.test(ownVerdict), ownVerdict);
    const ownRows = await page.$$eval('#sc-results .check-row', (rows) => rows.map((r) => ({
      pill: (r.querySelector('.check-pill') || {}).textContent || '',
      title: (r.querySelector('.check-title') || {}).textContent || '',
    })));
    check('own site bridge loads (framing cannot be confirmed same-origin)', ownRows.some((r) => r.pill === 'CANNOT CHECK' && /bridge/i.test(r.title)));
    check('own site check passed the manifest', ownRows.some((r) => r.pill === 'PASS' && /agent-manifest/.test(r.title)));

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check('no horizontal overflow', overflow === 0, `${overflow}px`);
    await page.screenshot({ path: `/tmp/ed-selfcheck-${width}.png` });
    await context.close();
  }

  console.log('\nERRORS:', errors.length ? `\n${errors.join('\n')}` : 'none');
  if (notes.length) console.log('NOTES:', `\n${notes.join('\n')}`);
  if (errors.length) failed += errors.length;
  console.log(failed ? `\nSELF-CHECK QA FAILED (${failed} failures)` : '\nSELF-CHECK QA PASSED');
  await browser.close();
  if (forwarder) forwarder.close();
  if (localServer) localServer.close();
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('QA FAILED:', err.message);
  process.exit(1);
});
