#!/usr/bin/env node
/**
 * Offline tests for the cross-site action bridge (bridge/).
 *
 * No network: fetch is stubbed with a fixture snapshot. Checks that the
 * manifest points at a real bridge page, the bridge manifest names a real
 * module, and the shared actions are the read-only snapshot and evidence tools with
 * bridge availability.
 *
 * Run: node scripts/test-bridge.mjs
 */
import { access, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`  ok - ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL - ${name}${detail ? ` (${detail})` : ''}`);
  }
}

const manifest = JSON.parse(await readFile(join(ROOT, 'agent-manifest.json'), 'utf8'));
check('manifest declares actions.bridge', manifest.actions && manifest.actions.bridge === './bridge/action-bridge.html');
await access(join(ROOT, 'bridge/action-bridge.html'));
check('bridge page exists', true);
const bridgeHtml = await readFile(join(ROOT, 'bridge/action-bridge.html'), 'utf8');
check('bridge page loads a module script', /<script[^>]*type="module"/.test(bridgeHtml));

const bridgeManifest = JSON.parse(await readFile(join(ROOT, 'bridge/agent-manifest.json'), 'utf8'));
check('bridge manifest names the network', bridgeManifest.networks[0].name === 'evidence_desk');
check('bridge manifest names its module', bridgeManifest.actions.module === './bridge-actions.js');
await access(join(ROOT, 'bridge/bridge-actions.js'));
await access(join(ROOT, 'bridge/bridge.js'));
check('bridge module and server exist', true);

globalThis.fetch = async () => ({
  ok: true,
  status: 200,
  json: async () => ({
    generated_at: '2026-12-11T00:00:00Z',
    categories: { world: 1 },
    sources: ['example.com'],
    items: [
      {
        title: 'Central bank holds rates steady',
        source: 'example.com',
        published: 'Fri, 11 Dec 2026 00:00:00 GMT',
        category: 'business',
        link: 'https://example.com/rates',
        snippet: 'The central bank kept rates unchanged.',
      },
    ],
  }),
});

const { registerActions } = await import('../bridge/bridge-actions.js');
const registered = [];
registerActions({ register: (definition) => registered.push(definition) });
check('four actions shared', registered.length === 4, `got ${registered.length}`);
check(
  'shared names match the manifest agentTools',
  JSON.stringify(registered.map((a) => a.name).sort()) ===
    JSON.stringify([...manifest.actions.agentTools].sort()),
);
check('all shared actions are bridge reads', registered.every((a) => a.effect === 'read' && a.availability === 'bridge'));
check('all shared actions allow any caller origin', registered.every((a) => a.callerOrigins.includes('*')));
check('schemas reject extra arguments', registered.every((a) => a.inputSchema.additionalProperties === false));

const search = registered.find((a) => a.name === 'search_news_snapshot');
const result = await search.execute({ query: 'central bank rates', limit: 5 });
check('search returns the fixture item', result.returned === 1 && result.results[0].link === 'https://example.com/rates');
const info = registered.find((a) => a.name === 'get_snapshot_info');
const infoResult = await info.execute({});
const analyze = registered.find((a) => a.name === 'analyze_claim_evidence');
const analyzed = await analyze.execute({ claim: 'Central bank holds rates steady' });
check('bridge analyze returns decomposition', analyzed.ok && analyzed.summary.subclaims >= 1);
const validate = registered.find((a) => a.name === 'validate_citations');
const validated = await validate.execute({ citations: [
  { title: 'Central bank holds rates steady', link: 'https://example.com/rates', supports: 'supports' },
  { title: 'Invented central bank story', link: 'https://example.com/invented', supports: 'supports' },
] });
check('bridge firewall accepts real and rejects invented', validated.accepted.length === 1 && validated.rejected.length === 1);
check('snapshot info returns counts', infoResult.total_items === 1 && infoResult.generated_at === '2026-12-11T00:00:00Z');

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed) process.exit(1);
