// Viewport QA for the deployed Evidence Desk site (no model key needed).
//
// Renders the live site at 390px (iPhone) and 1280px (desktop) and checks:
// the coverage ticker (count, headlines, direct publisher links), the
// on-device trial button, the example chips, horizontal overflow, console
// errors, and that the first ticker link actually lands on a publisher
// page (not a redirect wall or blank page).
//
// Run: node tests/qa-viewport.cjs
// Requires: Playwright + Chromium (npm install && npx playwright
// install chromium, or PLAYWRIGHT_PATH; see tests/playwright.cjs). Uses the same
// localhost egress forwarder as tests/e2e-live.cjs.

const { chromium } = require('./playwright.cjs');
const net = require('net');
const dns = require('dns').promises;

const SITE = 'https://andipangeranm142.github.io/evidence-desk/';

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

(async () => {
  const forwarder = await startForwarder();
  const browser = await chromium.launch({ headless: true, proxy: { server: 'http://127.0.0.1:3130' } });
  const errors = [];
  for (const width of [390, 1280]) {
    const context = await browser.newContext({ viewport: { width, height: 844 }, ignoreHTTPSErrors: true });
    const page = await context.newPage();
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`[${width}] console: ${m.text()}`); });
    page.on('pageerror', (e) => errors.push(`[${width}] pageerror: ${e.message}`));
    page.on('requestfailed', (r) => errors.push(`[${width}] reqfail: ${r.url()} ${(r.failure() || {}).errorText || ''}`));
    await page.goto(`${SITE}?v=fixlinks`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('#ticker-strip .ticker-item', { timeout: 30000 });
    const ticker = await page.$$eval('#ticker-strip .ticker-item', (els) => els.map((a) => ({
      text: a.textContent.trim().replace(/\s+/g, ' ').slice(0, 90),
      href: a.href,
    })));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    const webllmBtn = await page.locator('#webllm-try-btn').isVisible();
    const chips = await page.locator('#example-chips .example-card').count();
    console.log(JSON.stringify({ width, tickerCount: ticker.length, ticker, overflowPx: overflow, webllmBtn, chips }, null, 1));
    await page.screenshot({ path: `/tmp/ed-qa-${width}.png`, fullPage: true });
    if (width === 390) {
      const [popup] = await Promise.all([
        page.waitForEvent('popup', { timeout: 30000 }),
        page.locator('#ticker-strip .ticker-item').first().click(),
      ]);
      await popup.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
      console.log('popup URL:', popup.url());
      console.log('popup title:', await popup.title().catch(() => '(no title)'));
    }
    await context.close();
  }
  console.log('ERRORS:', errors.length ? `\n${errors.join('\n')}` : 'none');
  await browser.close();
  if (forwarder) forwarder.close();
})().catch((err) => {
  console.error('QA FAILED:', err.message);
  process.exit(1);
});
