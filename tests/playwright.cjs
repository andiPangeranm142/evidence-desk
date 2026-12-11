// One place that finds Playwright, so the browser tests run on any
// machine instead of one developer's home directory.
//
// Normal setup:  npm install && npx playwright install chromium
// Shared install elsewhere:  PLAYWRIGHT_PATH=/path/to/node_modules/playwright node tests/verdict-visual.cjs
function loadPlaywright() {
  const candidates = [process.env.PLAYWRIGHT_PATH, 'playwright', 'playwright-core'].filter(Boolean);
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch { /* try the next */ }
  }
  throw new Error(
    'Playwright not found. Run "npm install && npx playwright install chromium", '
    + 'or set PLAYWRIGHT_PATH to an existing Playwright install.',
  );
}

module.exports = loadPlaywright();
