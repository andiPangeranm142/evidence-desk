// Headless verification for the one-click on-device trial (no real GPU here).
//
// The full on-device run cannot be verified in a headless cloud browser:
// the model needs a real WebGPU device and a ~1 GB download. What IS
// verifiable:
//   A. No WebGPU (simulated: navigator.gpu removed before load, because
//      headless Chromium on an https page DOES expose a SwiftShader
//      navigator.gpu): clicking "Try without a key" shows the honest
//      no-WebGPU notice, opens the settings drawer, and starts no run.
//      No console errors, no layout break.
//   B. WebGPU present (mocked) + the WebLLM CDN aborted: the load attempt
//      shows the existing progress UI ("Loading the on-device engine…" +
//      progress bar), then fails honestly in the drawer status, the
//      button is re-enabled with its original label, and no run starts.
//      A retry from the drawer re-attempts the load. The CDN abort is
//      the test's own intervention, so its browser console noise
//      (esm.run) is filtered out of the error check, and reported.
// No OpenRouter calls are made anywhere in this script.
//
// Run: node tests/qa-webllm-trial.cjs
// Requires: Playwright + Chromium (shared install under
// ~/workspace/codegeist/video-recorder/node_modules). Uses the same
// localhost egress forwarder as tests/qa-viewport.cjs (port 3130, or
// QA_PORT, falling back to 3131 when busy).

const { chromium } = require('/home/hatch/workspace/codegeist/video-recorder/node_modules/playwright');
const net = require('net');
const dns = require('dns').promises;

const SITE = 'https://andipangeranm142.github.io/evidence-desk/';
const TRY_LABEL = 'Try without a key: on-device model';

function startForwarder(localPort) {
  const raw = process.env.https_proxy || process.env.HTTPS_PROXY || '';
  const u = new URL(raw);
  return dns.lookup(u.hostname, { family: 6 }).then((target) => {
    const server = net.createServer((client) => {
      const upstream = net.connect({ host: target.address, port: Number(u.port) || 3128 });
      client.pipe(upstream);
      upstream.pipe(client);
      const onErr = () => { client.destroy(); upstream.destroy(); };
      client.on('error', onErr);
      upstream.on('error', onErr);
    });
    return new Promise((resolve, reject) => {
      server.listen(localPort, '127.0.0.1', () => resolve(server));
      server.on('error', reject);
    });
  });
}

async function startForwarderWithFallback() {
  const preferred = Number(process.env.QA_PORT || 3130);
  for (const port of [preferred, 3131]) {
    try {
      const server = await startForwarder(port);
      return { server, port };
    } catch (err) {
      if (err.code !== 'EADDRINUSE') throw err;
      console.log(`port ${port} busy, trying the next one`);
    }
  }
  throw new Error('no free forwarder port (tried 3130 and 3131)');
}

function newErrorCollector() {
  const errors = [];
  return {
    errors,
    attach(page) {
      page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
      page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
      page.on('requestfailed', (r) => errors.push(`reqfail: ${r.url()} ${(r.failure() || {}).errorText || ''}`));
    },
    unexpected() {
      // The aborted WebLLM CDN request is this test's own doing; its
      // browser noise is expected and reported separately, not a defect.
      // The request failure names esm.run, but the matching console line
      // ("Failed to load resource") does not carry the URL, so drop it
      // too when an aborted esm.run request is present.
      const cdnAborted = this.errors.some((e) => e.includes('esm.run'));
      return this.errors.filter((e) => {
        if (e.includes('esm.run')) return false;
        if (cdnAborted && e.startsWith('console: Failed to load resource: net::ERR')) return false;
        return true;
      });
    },
  };
}

(async () => {
  const { server: forwarder, port } = await startForwarderWithFallback();
  console.log(`forwarder on 127.0.0.1:${port}`);
  const browser = await chromium.launch({ headless: true, proxy: { server: `http://127.0.0.1:${port}` } });
  const results = {};
  let failed = false;
  const fail = (scenario, msg) => { failed = true; console.log(`FAIL [${scenario}] ${msg}`); };
  const ok = (scenario, msg) => console.log(`ok [${scenario}] ${msg}`);

  try {
    // --- Scenario A: no WebGPU -------------------------------------------
    {
      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, ignoreHTTPSErrors: true });
      const page = await ctx.newPage();
      const col = newErrorCollector();
      col.attach(page);
      // Headless Chromium on an https page exposes a SwiftShader
      // navigator.gpu, so remove it to simulate a browser without WebGPU.
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'gpu', { value: undefined, configurable: true });
      });
      await page.goto(`${SITE}?v=webllm-trial`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForSelector('#webllm-try-btn', { timeout: 30000 });
      // Boot wires the button listener only after its artifact fetches, so
      // wait for the ticker (rendered by boot) before clicking, or the
      // click lands on a button with no listener yet.
      await page.waitForSelector('#ticker-strip .ticker-item', { timeout: 30000 });
      await page.click('#webllm-try-btn');
      await page.waitForSelector('#notice:not([hidden])', { timeout: 10000 });
      const notice = await page.textContent('#notice');
      const drawerOpen = await page.evaluate(() => !document.getElementById('settings-drawer').hidden);
      const drawerStatus = await page.textContent('#webllm-status');
      const label = await page.textContent('#webllm-try-btn');
      const btnDisabled = await page.isDisabled('#webllm-try-btn');
      const claimValue = await page.inputValue('#claim-input');
      const verdictHidden = await page.evaluate(() => document.getElementById('verdict').hidden);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      results.noWebGpu = { notice, drawerOpen, drawerStatus, label, btnDisabled, claimValue, verdictHidden, overflowPx: overflow, errors: col.unexpected() };
      if (!notice.includes('does not expose WebGPU')) fail('no-webgpu', `notice text wrong: ${notice}`);
      else ok('no-webgpu', 'honest no-WebGPU notice shown');
      if (!drawerOpen) fail('no-webgpu', 'settings drawer did not open');
      else ok('no-webgpu', 'settings drawer opened (BYOK path offered)');
      if (!drawerStatus.includes('does not expose WebGPU')) fail('no-webgpu', `drawer status wrong: ${drawerStatus}`);
      if (label !== TRY_LABEL || btnDisabled) fail('no-webgpu', 'try button label/disabled changed');
      if (claimValue !== '') fail('no-webgpu', 'a claim was filled in without a run');
      if (!verdictHidden) fail('no-webgpu', 'verdict section shown without a run');
      if (overflow !== 0) fail('no-webgpu', `horizontal overflow ${overflow}px at 390px`);
      if (col.unexpected().length) fail('no-webgpu', `unexpected errors: ${col.unexpected().join(' | ')}`);
      else ok('no-webgpu', 'no console errors, no overflow');
      await ctx.close();
    }

    // --- Scenario B: WebGPU mocked, CDN aborted ---------------------------
    {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 844 }, ignoreHTTPSErrors: true });
      const page = await ctx.newPage();
      const col = newErrorCollector();
      col.attach(page);
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'gpu', { value: {}, configurable: true });
      });
      // Let the load attempt show its progress UI briefly, then fail it.
      await page.route('**/esm.run/**', async (route) => {
        await new Promise((r) => setTimeout(r, 1500));
        await route.abort();
      });
      await page.goto(`${SITE}?v=webllm-trial`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForSelector('#webllm-try-btn', { timeout: 30000 });
      // Same boot race as scenario A: wait for the ticker before clicking.
      await page.waitForSelector('#ticker-strip .ticker-item', { timeout: 30000 });
      await page.click('#webllm-try-btn');
      // Poll while the load attempt runs: progress bar + label must show.
      let sawProgress = false;
      let sawLoadingLabel = false;
      for (let i = 0; i < 40; i++) {
        const s = await page.evaluate(() => ({
          progressVisible: !document.getElementById('webllm-progress').hidden,
          status: document.getElementById('webllm-status').textContent,
          label: document.getElementById('webllm-try-btn').textContent,
        }));
        if (s.progressVisible) sawProgress = true;
        if (s.label === 'Loading on-device model…') sawLoadingLabel = true;
        if (s.status.includes('Could not load the on-device model')) break;
        await page.waitForTimeout(250);
      }
      await page.waitForFunction(
        () => document.getElementById('webllm-status').textContent.includes('Could not load the on-device model'),
        null,
        { timeout: 30000 },
      );
      const drawerStatus = await page.textContent('#webllm-status');
      const drawerOpen = await page.evaluate(() => !document.getElementById('settings-drawer').hidden);
      const label = await page.textContent('#webllm-try-btn');
      const btnDisabled = await page.isDisabled('#webllm-try-btn');
      const claimValue = await page.inputValue('#claim-input');
      const verdictHidden = await page.evaluate(() => document.getElementById('verdict').hidden);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      const cdnNoise = col.errors.filter((e) => e.includes('esm.run'));
      results.loadFails = { sawProgress, sawLoadingLabel, drawerStatus, drawerOpen, label, btnDisabled, claimValue, verdictHidden, overflowPx: overflow, cdnNoise, errors: col.unexpected() };
      if (!sawProgress) fail('load-fails', 'progress bar never became visible during the load attempt');
      else ok('load-fails', 'progress UI shown during the load attempt');
      if (!sawLoadingLabel) fail('load-fails', 'button label never showed the loading state');
      else ok('load-fails', 'button showed the loading state');
      if (!drawerStatus.includes('Could not load the on-device model')) fail('load-fails', `drawer status wrong: ${drawerStatus}`);
      else ok('load-fails', 'honest load failure reported in the drawer, no fake verdict');
      if (!drawerOpen) fail('load-fails', 'drawer closed after the failed load');
      if (label !== TRY_LABEL || btnDisabled) fail('load-fails', 'try button not restored after the failed load');
      else ok('load-fails', 'button restored after the failed load');
      // Retry from the drawer: the failed load must be re-attempted, not
      // replayed instantly from a cached rejection.
      await page.click('#webllm-init');
      await page.waitForFunction(
        () => document.getElementById('webllm-status').textContent.includes('Loading the on-device engine'),
        null,
        { timeout: 10000 },
      );
      let sawRetryProgress = false;
      for (let i = 0; i < 40; i++) {
        const s = await page.evaluate(() => ({
          progressVisible: !document.getElementById('webllm-progress').hidden,
          status: document.getElementById('webllm-status').textContent,
        }));
        if (s.progressVisible && s.status.includes('Loading the on-device engine')) sawRetryProgress = true;
        if (s.status.includes('Could not load the on-device model')) break;
        await page.waitForTimeout(250);
      }
      await page.waitForFunction(
        () => document.getElementById('webllm-status').textContent.includes('Could not load the on-device model'),
        null,
        { timeout: 30000 },
      );
      const retryStatus = await page.textContent('#webllm-status');
      results.loadFails.retry = { sawRetryProgress, retryStatus };
      if (!sawRetryProgress) fail('load-fails', 'retry did not show the loading state again');
      else ok('load-fails', 'retry re-attempts the load (progress shown again)');
      if (!retryStatus.includes('Could not load the on-device model')) fail('load-fails', `retry status wrong: ${retryStatus}`);
      else ok('load-fails', 'retry fails honestly again, no fake verdict');
      if (claimValue !== '') fail('load-fails', 'a claim was filled in without a run');
      if (!verdictHidden) fail('load-fails', 'verdict section shown without a run');
      if (overflow !== 0) fail('load-fails', `horizontal overflow ${overflow}px at 1280px`);
      if (col.unexpected().length) fail('load-fails', `unexpected errors: ${col.unexpected().join(' | ')}`);
      else ok('load-fails', 'no console errors besides the aborted CDN request');
      await ctx.close();
    }
  } finally {
    await browser.close();
    forwarder.close();
  }

  console.log(JSON.stringify(results, null, 1));
  if (failed) {
    console.log('TRIAL QA FAILED');
    process.exit(1);
  }
  console.log('TRIAL QA PASSED');
})().catch((err) => {
  console.error('TRIAL QA FAILED:', err.message);
  process.exit(1);
});
