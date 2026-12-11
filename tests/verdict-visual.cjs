// Verdict-visual fixture test (offline, no model, no quota).
//
// Serves the repo on localhost, renders the verdict card with scripted
// fixture verdicts through the window.__edTest hook in js/app.js, and
// asserts the code-computed evidence-strength meter and the
// source-agreement visual match the fixture data exactly. The meter is
// a function of the surviving sources (js/coverage.js), so the last
// fixture proves a different model confidence cannot move it.
//
// Run: node tests/verdict-visual.cjs
// Requires: Playwright + Chromium (npm install && npx playwright
// install chromium, or PLAYWRIGHT_PATH; see tests/playwright.cjs).

const { chromium } = require('./playwright.cjs');
const { spawn } = require('node:child_process');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8123;
const URL = `http://127.0.0.1:${PORT}/`;

function ev(title, source, supports) {
  return { title, source, published: 'Dec 8, 2026', link: 'https://example.com/a', supports, note: 'Fixture note.' };
}

const FIXTURES = [
  {
    name: 'supported, 2 outlets supporting (strength 67)',
    claim: 'Fixture claim one.',
    verdict: {
      verdict: 'supported', confidence: 0.85, summary: 'Fixture summary.',
      evidence: [ev('Source A', 'Outlet A', 'supports'), ev('Source B', 'Outlet B', 'supports')],
      what_would_change_verdict: '', limitations: '',
    },
    expect: {
      meter: { exists: true, width: '67%', label: '67/100', fillClass: 'confidence-supported', fillBg: 'rgb(27, 122, 77)' },
      agreement: { segments: [{ key: 'supports', width: '100%' }], legend: '2 supports 0 refutes 0 context', empty: false },
    },
  },
  {
    name: 'refuted, sources disagree (strength 50)',
    claim: 'Fixture claim two.',
    verdict: {
      verdict: 'refuted', confidence: 0.7, summary: 'Fixture summary.',
      evidence: [ev('Source A', 'Outlet A', 'refutes'), ev('Source B', 'Outlet B', 'supports')],
      what_would_change_verdict: '', limitations: '',
    },
    expect: {
      meter: { exists: true, width: '50%', label: '50/100', fillClass: 'confidence-refuted', fillBg: 'rgb(179, 38, 30)' },
      agreement: { segments: [{ key: 'supports', width: '50%' }, { key: 'refutes', width: '50%' }], legend: '1 supports 1 refutes 0 context', empty: false },
    },
  },
  {
    name: 'mixed, 3 outlets, 1 of each (strength 65)',
    claim: 'Fixture claim three.',
    verdict: {
      verdict: 'mixed', confidence: 0.6, summary: 'Fixture summary.',
      evidence: [ev('Source A', 'Outlet A', 'supports'), ev('Source B', 'Outlet B', 'refutes'), ev('Source C', 'Outlet C', 'context')],
      what_would_change_verdict: '', limitations: '',
    },
    expect: {
      meter: { exists: true, width: '65%', label: '65/100', fillClass: 'confidence-mixed', fillBg: 'rgb(180, 83, 9)' },
      agreement: {
        segments: [
          { key: 'supports', width: `${(1 / 3) * 100}%` },
          { key: 'refutes', width: `${(1 / 3) * 100}%` },
          { key: 'context', width: `${(1 / 3) * 100}%` },
        ],
        legend: '1 supports 1 refutes 1 context', empty: false,
      },
    },
  },
  {
    name: 'unverifiable, no confidence, empty evidence',
    claim: 'Fixture claim four.',
    verdict: {
      verdict: 'unverifiable', confidence: null, summary: 'Fixture summary.',
      evidence: [], what_would_change_verdict: '', limitations: '',
    },
    expect: {
      meter: { exists: false },
      agreement: { segments: [], legend: '0 supports 0 refutes 0 context', empty: true },
    },
  },
  {
    name: 'supported, model confidence 0.99 cannot move the meter (still 67)',
    claim: 'Fixture claim five.',
    verdict: {
      verdict: 'supported', confidence: 0.99, modelConfidence: 0.99, summary: 'Fixture summary.',
      evidence: [ev('Source A', 'Outlet A', 'supports'), ev('Source B', 'Outlet B', 'supports')],
      what_would_change_verdict: '', limitations: '',
    },
    expect: {
      meter: { exists: true, width: '67%', label: '67/100', fillClass: 'confidence-supported', fillBg: 'rgb(27, 122, 77)' },
      agreement: { segments: [{ key: 'supports', width: '100%' }], legend: '2 supports 0 refutes 0 context', empty: false },
    },
  },
];

function eq(actual, expected, what, failures) {
  if (actual !== expected) failures.push(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

async function readCard(page) {
  return page.evaluate(() => {
    const conf = document.querySelector('.confidence');
    const fill = document.querySelector('.confidence-fill');
    const label = document.querySelector('.confidence-label span:last-child');
    const segs = [...document.querySelectorAll('.agreement-seg')].map((s) => {
      const m = s.className.match(/agreement-seg-(\w+)/);
      return { key: m ? m[1] : '?', width: s.style.width };
    });
    const legendEl = document.querySelector('.agreement-legend');
    return {
      meter: conf
        ? {
          exists: true,
          width: fill ? fill.style.width : null,
          label: label ? label.textContent : null,
          fillClass: conf.className,
          fillBg: fill ? getComputedStyle(fill).backgroundColor : null,
        }
        : { exists: false },
      agreement: {
        segments: segs,
        legend: legendEl ? legendEl.textContent.replace(/\s+/g, ' ').trim() : null,
        empty: !!document.querySelector('.agreement-empty'),
      },
    };
  });
}

(async () => {
  const server = spawn('python3', ['-m', 'http.server', String(PORT)], { cwd: ROOT, stdio: 'ignore' });
  const failures = [];
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors = [];
    let fontNoise = 0;
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      // "Failed to load resource" duplicates the requestfailed event below,
      // which carries the URL; judge resource loads there, not here.
      if (/Failed to load resource/.test(m.text())) return;
      errors.push(`console: ${m.text()}`);
    });
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    // A failed request reports its URL, so the filter can tell a font CDN
    // miss (environment noise: no-proxy localhost run) from a site asset.
    page.on('requestfailed', (r) => {
      if (/fonts\.(googleapis|gstatic)\.com/.test(r.url())) { fontNoise += 1; return; }
      errors.push(`requestfailed: ${r.url()}`);
    });
    await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => window.__edTest && document.querySelector('#claim-input'), null, { timeout: 15000 });

    for (const fx of FIXTURES) {
      await page.evaluate(([v, claim]) => window.__edTest.renderFixture(v, claim), [fx.verdict, fx.claim]);
      const got = await readCard(page);
      const f = [];
      const em = fx.expect.meter;
      eq(got.meter.exists, em.exists, `${fx.name} meter.exists`, f);
      if (em.exists) {
        eq(got.meter.width, em.width, `${fx.name} meter.width`, f);
        eq(got.meter.label, em.label, `${fx.name} meter.label`, f);
        eq(got.meter.fillClass.includes(em.fillClass), true, `${fx.name} meter.fillClass contains ${em.fillClass}`, f);
        eq(got.meter.fillBg, em.fillBg, `${fx.name} meter.fillBg`, f);
      }
      const ea = fx.expect.agreement;
      // Segment widths are set from the exact fraction; the CSSOM rounds
      // them to 4 decimals on read-back, so compare numerically.
      const segOk = got.agreement.segments.length === ea.segments.length
        && got.agreement.segments.every((s, i) => s.key === ea.segments[i].key
          && Math.abs(parseFloat(s.width) - parseFloat(ea.segments[i].width)) < 0.001);
      eq(segOk, true, `${fx.name} agreement.segments (got ${JSON.stringify(got.agreement.segments)})`, f);
      if (ea.segments.length) {
        const sum = got.agreement.segments.reduce((a, s) => a + parseFloat(s.width), 0);
        eq(Math.abs(sum - 100) < 0.001, true, `${fx.name} agreement.segments sum to 100 (got ${sum})`, f);
      }
      eq(got.agreement.legend, ea.legend, `${fx.name} agreement.legend`, f);
      eq(got.agreement.empty, ea.empty, `${fx.name} agreement.empty`, f);
      if (f.length === 0) {
        console.log(`PASS ${fx.name}`);
      } else {
        console.log(`FAIL ${fx.name}`);
        failures.push(...f.map((x) => `  ${x}`));
      }
      if (fx.name.startsWith('supported, 2 outlets')) {
        await page.locator('#verdict-card').screenshot({ path: '/tmp/ed-verdict-visual.png' });
      }
    }

    // Extractor path: a verdict JSON with no confidence field must come
    // back as null, never as a default 0 the card could dress up.
    const extracted = await page.evaluate(() => {
      const missing = window.__edTest.extract('```json\n{"verdict": "unverifiable", "summary": "s", "evidence": []}\n```');
      const present = window.__edTest.extract('```json\n{"verdict": "supported", "confidence": 0.854, "summary": "s", "evidence": []}\n```');
      return { missing: missing ? missing.confidence : 'no-parse', present: present ? present.confidence : 'no-parse' };
    });
    const ef = [];
    eq(extracted.missing, null, 'extract missing confidence', ef);
    eq(extracted.present, 0.854, 'extract present confidence', ef);
    if (ef.length === 0) console.log('PASS extract confidence null / 0.854');
    else { console.log('FAIL extract confidence'); failures.push(...ef.map((x) => `  ${x}`)); }

    if (errors.length) {
      console.log(`FAIL page errors: ${errors.join(' | ')}`);
      failures.push(...errors.map((x) => `  ${x}`));
    }
    if (fontNoise) console.log(`(filtered ${fontNoise} Google Fonts CDN load failure(s): no-proxy localhost run, not a site error)`);
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
  if (failures.length) {
    console.log(`\n${failures.length} failure(s):\n${failures.join('\n')}`);
    process.exit(1);
  }
  console.log('\nALL VERDICT-VISUAL CHECKS PASSED');
})().catch((err) => {
  console.error('VISUAL TEST FAILED:', err.message);
  process.exit(1);
});
