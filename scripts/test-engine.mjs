#!/usr/bin/env node
/**
 * Offline tests for the Evidence Desk runtime (js/engine.js).
 *
 * No API key, no internet: a scripted mock LLM drives the real agent
 * network, real site actions read the real snapshot over a loopback HTTP
 * server, and a fixture peer site (tests/fixtures/peer) exercises the
 * peer-loading protocol end to end.
 *
 * Run: node scripts/test-engine.mjs
 * Exit code 0 when every check passes.
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AgentEngine,
  EngineError,
  classifyToolRef,
  resolveNetworkPlaceholders,
  splitPeerUrl,
  validateArgs,
  validateNetwork,
} from '../js/engine.js';
import { createSiteActions } from '../js/site-actions.js';
import { BRIDGE_CONNECT_TIMEOUT_MS } from '../js/bridge-client.js';
import { tokenize } from '../js/coverage.js';
import { isChromeOnIOS, validateRouterUrl, webllmKeyWarning, engineLimitsForMode } from '../js/app.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`  ok - ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  FAIL - ${name}${detail ? ` (${detail})` : ''}`);
  }
}

async function readJson(rel) {
  return JSON.parse(await readFile(join(ROOT, rel), 'utf8'));
}

// --- Loopback static server for the repo root (site actions + peer fixture). ---
const MIME = { '.json': 'application/json', '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css' };

function startServer() {
  const server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
      const file = join(ROOT, path);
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
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => resolvePromise(server));
  });
}

// --- Scripted mock LLM: identifies the agent from its instructions and
// returns canned tool calls / text, exercising delegation end to end. ---
const VERDICT_JSON = JSON.stringify({
  verdict: 'supported',
  confidence: 0.8,
  summary: 'Two independent outlets report the same event, matching the claim.',
  evidence: [
    {
      title: 'Test Headline',
      source: 'Test Source',
      published: '2026-11-22',
      link: 'https://example.com/1',
      supports: 'supports',
      note: 'Directly confirms the claim.',
    },
  ],
  what_would_change_verdict: 'A retraction or contradictory reporting from the same outlets.',
  limitations: 'The snapshot covers recent headlines only.',
});

class MockLlm {
  constructor() {
    this.calls = {};
    this.callCount = 0;
  }

  identify(messages) {
    const system = (messages.find((m) => m.role === 'system') || {}).content || '';
    if (system.includes('front desk coordinator')) return 'coordinator';
    if (system.includes('find news sources for a claim')) return 'source_finder';
    if (system.includes('compare the sources found')) return 'cross_checker';
    if (system.includes('final verdict for a claim')) return 'verdict_writer';
    if (system.includes('bridge fixture peer agent')) return 'bridge_peer';
    if (system.includes('fixture peer agent')) return 'echo_peer';
    if (system.includes('MCP test agent')) return 'mcp_agent';
    return 'unknown';
  }

  async chat({ messages, tools, onToken }) {
    this.callCount += 1;
    const agent = this.identify(messages);
    this.calls[agent] = (this.calls[agent] || 0) + 1;
    const n = this.calls[agent];
    const tool = (name, args) => ({
      content: '',
      toolCalls: [{ id: `call_${this.callCount}`, name, arguments: JSON.stringify(args) }],
    });
    const text = (content) => {
      if (onToken) onToken(content);
      return { content, toolCalls: [] };
    };
    if (agent === 'coordinator') {
      if (n === 1) return tool('source_finder', { claim: 'test claim' });
      if (n === 2) return tool('cross_checker', { claim: 'test claim', sources: 'S1' });
      if (n === 3) return tool('verdict_writer', { claim: 'test claim', sources: 'S1', cross_check: 'C1' });
      return text(`\`\`\`json\n${VERDICT_JSON}\n\`\`\``);
    }
    if (agent === 'source_finder') {
      if (n === 1) return tool('website_get_snapshot_info', {});
      if (n === 2) return tool('website_search_news_snapshot', { query: 'test claim' });
      return text('SNAPSHOT: 2026-11-22\n- Test Headline | Test Source | 2026-11-22 | https://example.com/1 | relevant');
    }
    if (agent === 'cross_checker') return text('AGREEMENT: sources agree.\nCONFLICT: NONE.\nINDEPENDENCE: 2 outlets.\nGAPS: none.');
    if (agent === 'verdict_writer') return text(`\`\`\`json\n${VERDICT_JSON}\n\`\`\``);
    if (agent === 'bridge_peer') {
      this.bridgeToolNames = (tools || []).map((t) => t.function.name);
      this.bridgeSystem = (messages.find((m) => m.role === 'system') || {}).content || '';
      const toolMsg = [...messages].reverse().find((m) => m.role === 'tool');
      if (toolMsg) return text(`BRIDGE RESULT: ${toolMsg.content}`);
      if (this.bridgeToolNames.includes('website_lookup_trial')) return tool('website_lookup_trial', { trial: 1 });
      return text('BRIDGE ACTION UNAVAILABLE');
    }
    if (agent === 'echo_peer') {
      const user = messages.find((m) => m.role === 'user') || {};
      return text(`FIXTURE PEER OK. Request was: ${user.content || ''}`);
    }
    if (agent === 'mcp_agent') return text('MCP tools were unavailable, so I answered without them.');
    return text('mock: unknown agent');
  }
}

async function main() {
  const server = await startServer();
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  console.log(`loopback server on ${base}`);

  const manifest = await readJson('agent-manifest.json');
  const network = await readJson('evidence_desk.network.json');
  const links = await readJson('links.json');
  const snapshot = await readJson('data/news-snapshot.json');

  console.log('\n[1] spec artifacts');
  check('manifest has one network named evidence_desk', manifest.networks?.length === 1 && manifest.networks[0].name === 'evidence_desk');
  check('manifest front_man is front_desk_coordinator', manifest.networks[0].front_man === 'front_desk_coordinator');
  check('manifest hocon points at the network file', manifest.networks[0].hocon === './evidence_desk.network.json');
  check('manifest allow-lists Citation Mirror', (manifest.allowed_peers || []).includes('https://citation-mirror.vercel.app'));
  check('links.json maps citation_mirror to its live URL', links.networks?.evidence_desk?.citation_mirror === 'https://citation-mirror.vercel.app/citation_mirror');
  check('network has 4 agents', network.tools?.length === 4);
  check('snapshot is a real corpus, not a handful of headlines',
    snapshot.items?.length >= 150 && Object.keys(snapshot.categories || {}).length >= 5,
    `${snapshot.items?.length} items, ${Object.keys(snapshot.categories || {}).length} categories`);
  check('snapshot dates are normalised ISO 8601',
    snapshot.items.every((i) => /^\d{4}-\d{2}-\d{2}T/.test(i.published || '')));
  check('snapshot carries detected stories', Array.isArray(snapshot.clusters));

  console.log('\n[2] peer URL splitting');
  const split = splitPeerUrl('https://citation-mirror.vercel.app/citation_mirror');
  check('siteBase derived from peer URL', split.siteBase === 'https://citation-mirror.vercel.app/');
  check('networkName is the last path segment', split.networkName === 'citation_mirror');
  const split2 = splitPeerUrl('https://example.com/agents/transit');
  check('nested base path handled', split2.siteBase === 'https://example.com/agents/' && split2.networkName === 'transit');

  console.log('\n[3] JSON Schema validation');
  check('valid args pass', validateArgs({ a: 'x', b: 2 }, { type: 'object', properties: { a: { type: 'string' }, b: { type: 'integer' } }, required: ['a'] }).ok);
  check('missing required fails', !validateArgs({}, { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }).ok);
  check('wrong type fails', !validateArgs({ a: 5 }, { type: 'object', properties: { a: { type: 'string' } } }).ok);
  check('enum enforced', !validateArgs({ v: 'nope' }, { type: 'object', properties: { v: { enum: ['a', 'b'] } } }).ok);
  check('nested object validated', validateArgs({ o: { x: 1 } }, { type: 'object', properties: { o: { type: 'object', properties: { x: { type: 'integer' } }, required: ['x'] } } }).ok);

  console.log('\n[4] network validation');
  const siteActions = createSiteActions({ snapshotUrl: `${base}/data/news-snapshot.json` });
  const actionMap = new Map(siteActions.map((a) => [a.name, a]));
  const okCheck = validateNetwork(network, { frontMan: 'front_desk_coordinator', siteActions: actionMap, links, networkName: 'evidence_desk' });
  check('our network validates (strict)', okCheck.ok, okCheck.errors.join('; '));
  const dup = JSON.parse(JSON.stringify(network));
  dup.tools.push(JSON.parse(JSON.stringify(dup.tools[0])));
  check('duplicate agent name rejected', !validateNetwork(dup, { frontMan: 'front_desk_coordinator', siteActions: actionMap, links, networkName: 'evidence_desk' }).ok);
  const badRef = JSON.parse(JSON.stringify(network));
  badRef.tools[0].tools.push('no_such_agent');
  check('unknown tool reference rejected', !validateNetwork(badRef, { frontMan: 'front_desk_coordinator', siteActions: actionMap, links, networkName: 'evidence_desk' }).ok);
  const badFront = validateNetwork(network, { frontMan: 'missing', siteActions: actionMap, links, networkName: 'evidence_desk' });
  check('missing front agent rejected', !badFront.ok);
  check('classifyToolRef resolves symbolic peer via links.json',
    classifyToolRef('citation_mirror', new Set(['front_desk_coordinator']), links.networks.evidence_desk).kind === 'peer');

  console.log('\n[5] placeholder resolution (peer networks with commondefs)');
  const withPlaceholders = {
    commondefs: { replacement_strings: { site_name: 'Demo', rule: 'Be brief.' } },
    tools: [{ name: 'a', function: { description: 'd' }, instructions: 'You are on {site_name}. {rule}', tools: [] }],
  };
  const resolved = resolveNetworkPlaceholders(withPlaceholders);
  check('placeholders resolved', resolved.tools[0].instructions === 'You are on Demo. Be brief.');

  console.log('\n[6] site actions against the real snapshot');
  const search = siteActions.find((a) => a.name === 'search_news_snapshot');
  const info = siteActions.find((a) => a.name === 'get_snapshot_info');
  const infoResult = await info.handler({});
  check('get_snapshot_info reports the snapshot', infoResult.ok && infoResult.total_items === snapshot.items.length);
  // Derive the query from the snapshot itself: the headlines change every
  // refresh, so a fixed keyword can silently stop matching (the old
  // 'climate talks' query failed on 25 Nov 2026 when no headline contained
  // those words). A word from the first headline always matches.
  const queryWord = tokenize(snapshot.items[0]?.title || '')[0] || 'news';
  const searchResult = await search.handler({ query: queryWord, limit: 5 });
  check('search_news_snapshot returns matching items', searchResult.ok && searchResult.returned > 0 && searchResult.results[0].link);
  const emptyResult = await search.handler({ query: 'zzzqqqxkcd' });
  check('search with no match returns zero items', emptyResult.ok && emptyResult.returned === 0);

  console.log('\n[7] full mock-LLM run of the network');
  const events = [];
  const mock = new MockLlm();
  const engine = new AgentEngine({
    llm: mock,
    siteActions,
    links,
    manifest,
    onEvent: (ev) => events.push(ev),
    onConsent: async () => false,
  });
  let verdictText = '';
  engine.onEvent = (ev) => {
    events.push(ev);
    if (ev.type === 'agent_end' && ev.agent === 'verdict_writer') verdictText = ev.output || '';
  };
  const run = await engine.run(network, {
    frontMan: 'front_desk_coordinator',
    networkName: 'evidence_desk',
    input: { claim: 'test claim' },
  });
  const agentsSeen = new Set(events.filter((e) => e.type === 'agent_start').map((e) => e.agent));
  check('all four agents ran', ['front_desk_coordinator', 'source_finder', 'cross_checker', 'verdict_writer'].every((a) => agentsSeen.has(a)));
  check('site action tool call dispatched', events.some((e) => e.type === 'tool_call' && e.name === 'website_search_news_snapshot'));
  check('coordinator returned the verdict JSON', run.text.includes('"verdict":"supported"'));
  check('verdict writer output parses as the verdict', JSON.parse(verdictText.match(/```json\s*([\s\S]*?)```/)[1]).verdict === 'supported');

  console.log('\n[8] peer protocol against the fixture peer');
  const testManifest = {
    ...manifest,
    allowed_peers: [`http://127.0.0.1:${port}`],
    peer_policy: { mode: 'allowlist', allow_origins: [`http://127.0.0.1:${port}`] },
  };
  const peerEngine = new AgentEngine({
    llm: new MockLlm(),
    siteActions,
    links,
    manifest: testManifest,
    onConsent: async () => true,
  });
  const ctx = { peerCache: new Map(), mcpCache: new Map(), llmCalls: 0, startedAt: Date.now(), trace: [] };
  const peer = await peerEngine.loadPeerNetwork(`${base}/tests/fixtures/peer/echo_peer`, ctx);
  check('fixture peer network loads', peer.frontMan === 'echo_peer' && peer.networkName === 'echo_peer');
  const peerOut = await peerEngine.invokeAgent('echo_peer', { request: 'hello peer' }, ctx, {
    def: peer.def, networkName: peer.networkName, origin: peer.origin, depth: 1,
  });
  check('fixture peer agent runs', peerOut.startsWith('FIXTURE PEER OK'));

  const denyEngine = new AgentEngine({ llm: new MockLlm(), siteActions, links, manifest: testManifest, onConsent: async () => false });
  let deniedCode = '';
  try {
    await denyEngine.loadPeerNetwork(`${base}/tests/fixtures/peer/echo_peer`, { peerCache: new Map(), mcpCache: new Map(), llmCalls: 0, startedAt: Date.now(), trace: [] });
  } catch (err) {
    deniedCode = err.code || '';
  }
  check('consent denied fails closed', deniedCode === 'consent-denied', deniedCode);

  let notFoundCode = '';
  try {
    await peerEngine.loadPeerNetwork(`${base}/tests/fixtures/peer/no_such_network`, { peerCache: new Map(), mcpCache: new Map(), llmCalls: 0, startedAt: Date.now(), trace: [] });
  } catch (err) {
    notFoundCode = err.code || '';
  }
  check('wrong peer network name fails (no fallback pick)', notFoundCode === 'peer-network-not-found', notFoundCode);

  const realManifestEngine = new AgentEngine({ llm: new MockLlm(), siteActions, links, manifest, onConsent: async () => true });
  let notAllowedCode = '';
  try {
    await realManifestEngine.loadPeerNetwork(`${base}/tests/fixtures/peer/echo_peer`, { peerCache: new Map(), mcpCache: new Map(), llmCalls: 0, startedAt: Date.now(), trace: [] });
  } catch (err) {
    notAllowedCode = err.code || '';
  }
  check('origin outside the allow-list refused', notAllowedCode === 'peer-origin-not-allowed', notAllowedCode);


  console.log('\n[9b] peer bridge actions');
  const bridgeCalls = [];
  let bridgeClosed = false;
  const bridgeMock = new MockLlm();
  const bridgeEngine = new AgentEngine({
    llm: bridgeMock,
    siteActions,
    links,
    manifest: testManifest,
    onConsent: async () => true,
    bridgeClientFactory: async ({ bridgeUrl, origin }) => {
      bridgeCalls.push({ kind: 'connect', bridgeUrl, origin });
      return {
        catalog: [
          { name: 'lookup_trial', description: 'Read one trial.', effect: 'read', availability: 'bridge', inputSchema: { type: 'object', properties: { trial: { type: 'integer', minimum: 1, maximum: 6 } }, required: ['trial'], additionalProperties: false } },
          { name: 'write_thing', description: 'Write.', effect: 'write', availability: 'bridge', inputSchema: { type: 'object', properties: {} } },
          { name: 'unlisted', description: 'Not in agentTools.', effect: 'read', availability: 'bridge', inputSchema: { type: 'object', properties: {} } },
        ],
        execute: async (name, args) => { bridgeCalls.push({ kind: 'execute', name, args }); return { trial: args.trial, pages: ['S2', 'S5'] }; },
        close: () => { bridgeClosed = true; },
      };
    },
  });
  const bridgeCtx = { peerCache: new Map(), mcpCache: new Map(), llmCalls: 0, startedAt: Date.now(), trace: [] };
  const bridgePeer = await bridgeEngine.loadPeerNetwork(`${base}/tests/fixtures/peer-bridge/bridge_peer`, bridgeCtx);
  const bridgeOut = await bridgeEngine.invokeAgent('bridge_peer', { request: 'Trial 1' }, bridgeCtx, {
    def: bridgePeer.def, networkName: bridgePeer.networkName, origin: bridgePeer.origin,
    depth: 1, peerActions: bridgePeer.peerActions,
  });
  check('peer bridge read action is offered as website_*', bridgeMock.bridgeToolNames.includes('website_lookup_trial'), bridgeMock.bridgeToolNames.join(','));
  check('peer bridge write action is not offered', !bridgeMock.bridgeToolNames.includes('website_write_thing'));
  check('catalog action outside agentTools is not offered', !bridgeMock.bridgeToolNames.includes('website_unlisted'));
  check('peer bridge action executes on peer catalog', bridgeCalls.some((c) => c.kind === 'execute' && c.name === 'lookup_trial' && c.args.trial === 1));
  check('peer bridge result reaches the agent', bridgeOut.includes('S2') && bridgeOut.includes('S5'), bridgeOut);
  if (typeof bridgeEngine.closeRunContext === 'function') bridgeEngine.closeRunContext(bridgeCtx);
  check('peer bridge client closes with the run', bridgeClosed);
  check('bridge connect timeout allows a slow peer runtime to load', BRIDGE_CONNECT_TIMEOUT_MS >= 30000);

  const failingBridgeMock = new MockLlm();
  const failingBridgeEngine = new AgentEngine({
    llm: failingBridgeMock, siteActions, links, manifest: testManifest, onConsent: async () => true,
    bridgeClientFactory: async () => { throw new Error('bridge did not answer'); },
  });
  const failingCtx = { peerCache: new Map(), mcpCache: new Map(), llmCalls: 0, startedAt: Date.now(), trace: [] };
  const failingPeer = await failingBridgeEngine.loadPeerNetwork(`${base}/tests/fixtures/peer-bridge/bridge_peer`, failingCtx);
  const failingOut = await failingBridgeEngine.invokeAgent('bridge_peer', { request: 'Trial 1' }, failingCtx, {
    def: failingPeer.def, networkName: failingPeer.networkName, origin: failingPeer.origin,
    depth: 1, peerActions: failingPeer.peerActions,
  });
  check('bridge failure does not invent a tool', failingOut === 'BRIDGE ACTION UNAVAILABLE' && !failingBridgeMock.bridgeToolNames.includes('website_lookup_trial'));
  check('bridge failure is named to the agent', /website_lookup_trial.*not available/i.test(failingBridgeMock.bridgeSystem), failingBridgeMock.bridgeSystem);

  console.log('\n[9] MCP fail-closed');
  const mcpEvents = [];
  const mcpNetwork = {
    tools: [{
      name: 'mcp_agent',
      function: { description: 'MCP test agent', parameters: { type: 'object', properties: { request: { type: 'string' } }, required: ['request'] } },
      instructions: 'MCP test agent. If your tools are unavailable, say so and answer without them.',
      tools: [{ url: 'http://127.0.0.1:9/mcp', tools: ['never'] }],
    }],
  };
  const mcpEngine = new AgentEngine({
    llm: new MockLlm(),
    siteActions,
    links,
    manifest,
    onConsent: async () => true,
    onEvent: (ev) => mcpEvents.push(ev),
  });
  const mcpOut = await mcpEngine.run(mcpNetwork, { frontMan: 'mcp_agent', networkName: 'mcp_test', input: { request: 'hi' } });
  check('unreachable MCP server does not break the run', mcpOut.text.includes('unavailable'));
  check('MCP failure reported as an event', mcpEvents.some((e) => e.type === 'mcp_error'));

  console.log('\n[10] Chrome-on-iOS guard (on-device trial)');
  const CHROME_IOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0.6099.119 Mobile/15E148 Safari/604.1';
  const SAFARI_IOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
  const DESKTOP_CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
  check('Chrome on iOS UA (CriOS) is detected', isChromeOnIOS(CHROME_IOS_UA));
  check('Safari on iOS UA (no CriOS) is not Chrome', !isChromeOnIOS(SAFARI_IOS_UA));
  check('desktop Chrome UA is not Chrome on iOS', !isChromeOnIOS(DESKTOP_CHROME_UA));
  check('empty UA is not Chrome on iOS', !isChromeOnIOS(''));
  check('undefined UA is not Chrome on iOS', !isChromeOnIOS(undefined));
  check('Firefox on iOS is guarded too', isChromeOnIOS('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 FxiOS/120.0 Mobile/15E148 Safari/605.1.15'));
  check('Edge on iOS is guarded too', isChromeOnIOS('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 EdgiOS/120.0 Mobile/15E148 Safari/605.1.15'));
  check('Opera on iOS is guarded too', isChromeOnIOS('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 OPiOS/120.0 Mobile/15E148 Safari/605.1.15'));
  check('on-device limits allow a slower local model', engineLimitsForMode('webllm').llmTimeoutMs >= 300000 && engineLimitsForMode('webllm').runTimeoutMs >= 1200000);
  check('BYOK limits stay unchanged', Object.keys(engineLimitsForMode('byok')).length === 0);

  console.log('\n[11] router and on-device key safety');
  check('https router accepted', validateRouterUrl('https://openrouter.ai/api/v1').ok);
  check('localhost http router accepted', validateRouterUrl('http://localhost:11434/v1').ok);
  check('remote http router refused', !validateRouterUrl('http://example.com/v1').ok);
  check('stored key warns before CDN model code loads', /CDN/.test(webllmKeyWarning({ apiKey: 'saved' }, false) || ''));
  check('no stored key means no CDN key warning', webllmKeyWarning({}, false) === null);
  check('acknowledged CDN key warning does not repeat', webllmKeyWarning({ apiKey: 'saved' }, true) === null);

  server.close();
  console.log(`\n${passed} passed, ${failed} failed.`);
  if (failed) {
    console.log(`Failures: ${failures.join(', ')}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`Test harness error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
});
