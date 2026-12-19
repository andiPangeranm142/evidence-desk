// Cross-origin bridge-client QA (no model, no quota).
//
// Serves the repo on two loopback origins. The page origin imports the real
// bridge client and calls this site's own bridge on the other origin, the
// same shape as a peer call: hidden frame, ready announcement, catalog,
// execute a shared read, close. This proves the client protocol against a
// real bridge server; it does not prove any peer's catalog or a model run.
//
// Run: PLAYWRIGHT_PATH=/path/to/node_modules/playwright node tests/qa-bridge-client.cjs

const { chromium } = require('./playwright.cjs');
const { createServer } = require('node:http');
const { readFile } = require('node:fs/promises');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const MIME = { '.json': 'application/json', '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css' };

function startServer(host) {
  const server = createServer(async (req, res) => {
    try {
      const urlPath = decodeURIComponent(new URL(req.url, `http://${host}`).pathname);
      const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
      const file = path.join(ROOT, rel);
      if (!file.startsWith(ROOT)) throw new Error('outside root');
      const body = await readFile(file);
      res.writeHead(200, {
        'Content-Type': MIME[file.slice(file.lastIndexOf('.'))] || 'application/octet-stream',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(body);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    }
  });
  return new Promise((resolve) => server.listen(0, host, () => resolve(server)));
}

let failed = 0;
const check = (name, cond, detail = '') => {
  console.log(`  ${cond ? 'ok' : 'FAIL'} - ${name}${detail ? ` (${detail})` : ''}`);
  if (!cond) failed += 1;
};

(async () => {
  const caller = await startServer('127.0.0.1');
  const peer = await startServer('localhost');
  const callerOrigin = `http://127.0.0.1:${caller.address().port}`;
  const peerOrigin = `http://localhost:${peer.address().port}`;
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${callerOrigin}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const result = await page.evaluate(async ({ peerOrigin }) => {
      const { connectBridge } = await import('/js/bridge-client.js');
      const client = await connectBridge({
        bridgeUrl: `${peerOrigin}/bridge/action-bridge.html`,
        origin: peerOrigin,
        agentTools: ['get_snapshot_info', 'search_news_snapshot', 'analyze_claim_evidence', 'validate_citations'],
      });
      const catalog = client.catalog.map((a) => a.name).sort();
      const info = await client.execute('get_snapshot_info', {});
      const analyzed = await client.execute('analyze_claim_evidence', { claim: 'Oil prices rose after the supply announcement.' });
      const snapshot = await fetch('/data/news-snapshot.json').then((r) => r.json());
      const real = snapshot.items[0];
      const firewall = await client.execute('validate_citations', { citations: [
        { title: real.title, link: real.link, supports: 'supports' },
        { title: 'Officials confirm everything', link: 'https://apnews.example/joint', supports: 'supports' },
      ] });
      let refused = '';
      try {
        await client.execute('not_shared', {});
      } catch (err) {
        refused = err.message;
      }
      client.close();
      return { catalog, info, analyzed, firewall, refused, framesLeft: document.querySelectorAll('iframe').length };
    }, { peerOrigin });
    check('catalog shares the four read actions', JSON.stringify(result.catalog) === JSON.stringify(['analyze_claim_evidence', 'get_snapshot_info', 'search_news_snapshot', 'validate_citations']), result.catalog.join(','));
    check('execute returns real snapshot info', result.info && result.info.ok && result.info.total_items > 150, JSON.stringify(result.info).slice(0, 160));
    check('bridge analyze returns decomposition', result.analyzed && result.analyzed.ok && result.analyzed.summary.subclaims >= 1);
    check('bridge firewall accepts real and rejects fabricated', result.firewall.accepted.length === 1 && result.firewall.rejected.length === 1);
    check('unshared action refused client-side', /not shared/.test(result.refused), result.refused);
    check('bridge frame removed on close', result.framesLeft === 0);
    check('no page errors', errors.length === 0, errors.join(' | '));
  } finally {
    await browser.close();
    caller.close();
    peer.close();
  }
  if (failed) { console.log(`\n${failed} bridge-client QA check(s) failed.`); process.exit(1); }
  console.log('\nALL BRIDGE-CLIENT QA CHECKS PASSED');
})().catch((err) => {
  console.error('QA FAILED:', err.message);
  process.exit(1);
});
