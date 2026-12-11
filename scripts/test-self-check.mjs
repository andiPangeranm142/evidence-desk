#!/usr/bin/env node
/**
 * Offline unit tests for the community conformance self-check (js/self-check.js).
 *
 * No network, no API key: the checker logic runs against fixture networks,
 * the real repo manifest/network files, and a mock fetch for checkSite.
 *
 * Run: node scripts/test-self-check.mjs
 * Exit code 0 when every check passes.
 */

import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  candidates,
  checkManifest,
  checkNetworkDefinition,
  checkPastedNetwork,
  checkSite,
  classifyToolRef,
} from '../js/self-check.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`  ok — ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  FAIL — ${name}${detail ? ` (${detail})` : ''}`);
  }
}

function findingsById(findings) {
  const map = new Map();
  for (const f of findings) map.set(f.id, f);
  return map;
}

function allFindings(report) {
  return [...report.findings, ...report.networks.flatMap((n) => n.findings)];
}

// A minimal valid two-agent network. The front agent carries the peer rule
// and delegates to a worker; the worker has no tools.
function makeNetwork(overrides = {}) {
  const base = {
    llm_config: { model_name: 'example/model' },
    max_steps: 12,
    metadata: { description: 'A test network that answers questions.' },
    tools: [
      {
        name: 'front',
        function: {
          description: 'Answers questions.',
          parameters: { type: 'object', properties: { request: { type: 'string' } }, required: ['request'] },
        },
        instructions: 'You answer questions. When you have no website_* tools, another site assistant is asking, so say what this desk does and point at the home page.',
        tools: ['worker'],
      },
      {
        name: 'worker',
        function: {
          description: 'Does the work.',
          parameters: { type: 'object', properties: { request: { type: 'string' } }, required: ['request'] },
        },
        instructions: 'Do the work.',
        tools: [],
      },
    ],
  };
  return { ...base, ...overrides };
}

function makeManifest(overrides = {}) {
  return {
    networks: [{ name: 'test_net', front_man: 'front', hocon: './test_net.network.json' }],
    llm_router: { base_url: 'https://router.example/api/v1', byok_router: 'https://router.example/api/v1' },
    peer_policy: { mode: 'closed' },
    allowed_peers: [],
    deployment: { mode: 'static' },
    ...overrides,
  };
}

async function main() {
  const manifest = JSON.parse(await readFile(join(ROOT, 'agent-manifest.json'), 'utf8'));
  const network = JSON.parse(await readFile(join(ROOT, 'evidence_desk.network.json'), 'utf8'));
  const networkText = await readFile(join(ROOT, 'evidence_desk.network.json'), 'utf8');
  const links = JSON.parse(await readFile(join(ROOT, 'links.json'), 'utf8'));

  console.log('\n[1] our own network and manifest (dogfood)');
  const ours = checkNetworkDefinition(network, {
    manifest, links, networkName: 'evidence_desk', frontMan: 'front_desk_coordinator', definitionText: networkText, siteBase: 'https://andipangeranm142.github.io/evidence-desk/',
  });
  const oursById = findingsById(ours);
  check('our network: no MUST failures', !ours.some((f) => f.status === 'fail'), ours.filter((f) => f.status === 'fail').map((f) => f.id).join(','));
  check('our network: tool references pass', oursById.get('network.validates')?.status === 'pass');
  check('our network: peer rule passes', oursById.get('network.peer_rule')?.status === 'pass');
  check('our network: site actions declared', oursById.get('network.site_actions')?.status === 'pass');
  check('our network: front agent matches', oursById.get('network.front_agent')?.status === 'pass');
  check('our network: description present', oursById.get('network.description')?.status === 'pass');

  console.log('\n[2] pasted JSON handling');
  const badJson = checkPastedNetwork('{not json');
  check('invalid JSON fails network.parse', allFindings(badJson).some((f) => f.id === 'network.parse' && f.status === 'fail'));
  check('invalid JSON verdict is not-conforming', badJson.summary.verdict === 'not-conforming');
  const pastedManifest = checkPastedNetwork(JSON.stringify({ networks: [{ name: 'x' }] }));
  check('pasted manifest is flagged as the wrong file', allFindings(pastedManifest).some((f) => f.id === 'network.parse' && f.status === 'fail' && /manifest/i.test(f.detail)));
  const pastedGood = checkPastedNetwork(JSON.stringify(makeNetwork()));
  check('valid pasted network has no MUST failures', !allFindings(pastedGood).some((f) => f.status === 'fail'));
  check('pasted mode: peer policy cannot be checked without a manifest',
    allFindings(pastedGood).some((f) => f.id === 'peers.allowed' && f.status === 'cannot-check') || !allFindings(pastedGood).some((f) => f.id === 'peers.allowed'));
  check('pasted mode: front agent derived', findingsById(allFindings(pastedGood)).get('network.front_agent')?.status === 'info');

  console.log('\n[3] tool-reference rules (the 6 Dec 2026 lesson)');
  const withSiteAction = makeNetwork();
  withSiteAction.tools[0].tools = ['worker', 'website_search_news_snapshot'];
  const siteActionFindings = findingsById(checkNetworkDefinition(withSiteAction, { definitionText: JSON.stringify(withSiteAction) }));
  check('website_* in tools fails network.validates', siteActionFindings.get('network.validates')?.status === 'fail');
  check('website_* failure names the site-action rule', /site action/i.test(siteActionFindings.get('network.validates')?.detail || ''));

  const symbolic = makeNetwork();
  symbolic.tools[0].tools = ['worker', 'citation_mirror'];
  const symbolicFindings = findingsById(checkNetworkDefinition(symbolic, { definitionText: JSON.stringify(symbolic) }));
  check('symbolic peer name fails without a link slot', symbolicFindings.get('network.validates')?.status === 'fail');

  const slotted = makeNetwork({ link_slots: { tour_desk: { callers: ['front'] } } });
  slotted.tools[0].tools = ['worker', 'tour_desk'];
  const slottedFindings = findingsById(checkNetworkDefinition(slotted, { definitionText: JSON.stringify(slotted) }));
  check('declared link_slots key is accepted', slottedFindings.get('network.validates')?.status === 'pass');
  check('link_slots produce a warning', slottedFindings.get('network.link_slots')?.status === 'warn');

  const unknown = makeNetwork();
  unknown.tools[0].tools = ['worker', 'no_such_agent'];
  check('unknown tool reference fails', findingsById(checkNetworkDefinition(unknown, { definitionText: JSON.stringify(unknown) })).get('network.validates')?.status === 'fail');

  const dup = makeNetwork();
  dup.tools.push(JSON.parse(JSON.stringify(dup.tools[1])));
  check('duplicate agent name fails', findingsById(checkNetworkDefinition(dup, { definitionText: JSON.stringify(dup) })).get('network.validates')?.status === 'fail');

  const mcpGood = makeNetwork();
  mcpGood.tools[0].tools = ['worker', { url: 'https://tools.example/mcp', tools: ['search'] }];
  check('MCP descriptor passes', findingsById(checkNetworkDefinition(mcpGood, { definitionText: JSON.stringify(mcpGood) })).get('network.validates')?.status === 'pass');
  const mcpBad = makeNetwork();
  mcpBad.tools[0].tools = ['worker', { tools: ['search'] }];
  check('MCP descriptor without url fails', findingsById(checkNetworkDefinition(mcpBad, { definitionText: JSON.stringify(mcpBad) })).get('network.validates')?.status === 'fail');

  check('classifyToolRef: agent name', classifyToolRef('worker', new Set(['worker']), new Set()).kind === 'agent');
  check('classifyToolRef: peer URL', classifyToolRef('https://peer.example/net', new Set(), new Set()).kind === 'peer');
  check('classifyToolRef: website_* is a site action', classifyToolRef('website_search_news_snapshot', new Set(), new Set()).kind === 'site-action');

  console.log('\n[4] per-agent shape, description, model, limits');
  const noInstr = makeNetwork();
  delete noInstr.tools[1].instructions;
  check('missing instructions fails network.agents', findingsById(checkNetworkDefinition(noInstr, { definitionText: JSON.stringify(noInstr) })).get('network.agents')?.status === 'fail');
  const noDesc = makeNetwork({ metadata: {} });
  check('missing description fails network.description', findingsById(checkNetworkDefinition(noDesc, { definitionText: JSON.stringify(noDesc) })).get('network.description')?.status === 'fail');
  const noModel = makeNetwork();
  delete noModel.llm_config;
  check('missing model hint warns', findingsById(checkNetworkDefinition(noModel, { definitionText: JSON.stringify(noModel) })).get('network.model_hint')?.status === 'warn');
  const noLimits = makeNetwork();
  delete noLimits.max_steps;
  check('missing limits warns', findingsById(checkNetworkDefinition(noLimits, { definitionText: JSON.stringify(noLimits) })).get('network.limits')?.status === 'warn');
  const single = makeNetwork();
  single.tools = single.tools.slice(0, 1);
  single.tools[0].tools = [];
  check('one agent is info, not a failure', findingsById(checkNetworkDefinition(single, { definitionText: JSON.stringify(single) })).get('network.multi_agent')?.status === 'info');
  const noSchema = makeNetwork();
  delete noSchema.tools[1].function.parameters;
  check('missing parameters schema warns', findingsById(checkNetworkDefinition(noSchema, { definitionText: JSON.stringify(noSchema) })).get('network.schemas')?.status === 'warn');

  console.log('\n[5] peer rule');
  const noPeerRule = makeNetwork();
  noPeerRule.tools[0].instructions = 'You answer questions. Delegate to the worker.';
  check('front agent without a peer rule warns', findingsById(checkNetworkDefinition(noPeerRule, { frontMan: 'front', definitionText: JSON.stringify(noPeerRule) })).get('network.peer_rule')?.status === 'warn');
  const withPeerRule = makeNetwork();
  check('front agent with the peer rule passes', findingsById(checkNetworkDefinition(withPeerRule, { frontMan: 'front', definitionText: JSON.stringify(withPeerRule) })).get('network.peer_rule')?.status === 'pass');

  console.log('\n[6] peers: https, allow-list, URL form');
  const httpPeer = makeNetwork();
  httpPeer.tools[0].tools = ['worker', 'http://peer.example/net'];
  const httpFindings = findingsById(checkNetworkDefinition(httpPeer, { manifest: makeManifest(), definitionText: JSON.stringify(httpPeer), siteBase: 'https://example.com/' }));
  check('http peer fails peers.https', httpFindings.get('peers.https')?.status === 'fail');
  const jsonPeer = makeNetwork();
  jsonPeer.tools[0].tools = ['worker', 'https://peer.example/net.json'];
  check('peer URL ending in .json fails peers.url_form', findingsById(checkNetworkDefinition(jsonPeer, { manifest: makeManifest(), definitionText: JSON.stringify(jsonPeer), siteBase: 'https://example.com/' })).get('peers.url_form')?.status === 'fail');
  const refusedPeer = makeNetwork();
  refusedPeer.tools[0].tools = ['worker', 'https://peer.example/net'];
  check('peer outside the allow-list fails peers.allowed', findingsById(checkNetworkDefinition(refusedPeer, { manifest: makeManifest(), definitionText: JSON.stringify(refusedPeer), siteBase: 'https://example.com/' })).get('peers.allowed')?.status === 'fail');
  const allowedPeer = makeNetwork();
  allowedPeer.tools[0].tools = ['worker', 'https://peer.example/net'];
  const allowedManifest = makeManifest({ allowed_peers: ['https://peer.example'] });
  check('peer inside the allow-list passes peers.allowed', findingsById(checkNetworkDefinition(allowedPeer, { manifest: allowedManifest, definitionText: JSON.stringify(allowedPeer), siteBase: 'https://example.com/' })).get('peers.allowed')?.status === 'pass');
  const openPeer = makeNetwork();
  openPeer.tools[0].tools = ['worker', 'https://peer.example/net'];
  const openManifest = makeManifest({ peer_policy: { mode: 'open' }, allowed_peers: [] });
  check('open peer policy allows any peer', findingsById(checkNetworkDefinition(openPeer, { manifest: openManifest, definitionText: JSON.stringify(openPeer), siteBase: 'https://example.com/' })).get('peers.allowed')?.status === 'pass');

  console.log('\n[7] data-only and secrets');
  const substituted = makeNetwork();
  substituted.tools[0].instructions = 'You answer questions. Site: ${site_name}.';
  check('${...} substitution fails network.data_only', findingsById(checkNetworkDefinition(substituted, { definitionText: JSON.stringify(substituted) })).get('network.data_only')?.status === 'fail');
  const secretManifest = checkManifest(makeManifest(), JSON.stringify({ note: 'key sk-proj-AAAAAAAAAAAAAAAAAAAA' }), { manifestUrl: 'https://example.com/agent-manifest.json', siteBase: 'https://example.com/' });
  check('secret pattern in manifest text fails manifest.secrets', findingsById(secretManifest).get('manifest.secrets')?.status === 'fail');
  check('secret value is not printed in full', !findingsById(secretManifest).get('manifest.secrets')?.detail.includes('AAAAAAAAAAAAAAAAAAAA'));

  console.log('\n[8] site actions registration (community check, spec 3.1)');
  const mentions = makeNetwork();
  mentions.tools[1].instructions = 'Call website_get_snapshot_info once, then website_search_news_snapshot.';
  const noActionsManifest = makeManifest();
  check('mentioned actions without manifest actions warn', findingsById(checkNetworkDefinition(mentions, { manifest: noActionsManifest, definitionText: JSON.stringify(mentions) })).get('network.site_actions')?.status === 'warn');
  const declaredManifest = makeManifest({ actions: { agentTools: ['get_snapshot_info', 'search_news_snapshot'], version: 1 } });
  check('mentioned actions declared in the manifest pass', findingsById(checkNetworkDefinition(mentions, { manifest: declaredManifest, definitionText: JSON.stringify(mentions) })).get('network.site_actions')?.status === 'pass');
  check('paste mode cannot verify registration', findingsById(checkNetworkDefinition(mentions, { definitionText: JSON.stringify(mentions) })).get('network.site_actions')?.status === 'cannot-check');
  const noMentions = makeNetwork();
  check('no website_* mentions is info', findingsById(checkNetworkDefinition(noMentions, { definitionText: JSON.stringify(noMentions) })).get('network.site_actions')?.status === 'info');

  console.log('\n[9] manifest checks');
  const goodManifest = checkManifest(makeManifest(), JSON.stringify(makeManifest()), { manifestUrl: 'https://example.com/agent-manifest.json', siteBase: 'https://example.com/', cors: 'pass' });
  check('good manifest has no MUST failures', !goodManifest.some((f) => f.status === 'fail'));
  check('good manifest CORS passes when the browser read it', findingsById(goodManifest).get('manifest.cors')?.status === 'pass');
  const sameOriginManifest = checkManifest(makeManifest(), '{}', { manifestUrl: 'https://example.com/agent-manifest.json', siteBase: 'https://example.com/', cors: 'same-origin' });
  check('same-origin CORS cannot be checked here', findingsById(sameOriginManifest).get('manifest.cors')?.status === 'cannot-check');
  const noRouter = checkManifest(makeManifest({ llm_router: undefined }), '{}', { manifestUrl: 'https://example.com/agent-manifest.json', siteBase: 'https://example.com/' });
  check('missing llm_router fails manifest.router', findingsById(noRouter).get('manifest.router')?.status === 'fail');
  const noPolicy = checkManifest(makeManifest({ peer_policy: undefined, allowed_peers: undefined }), '{}', { manifestUrl: 'https://example.com/agent-manifest.json', siteBase: 'https://example.com/' });
  check('missing peer policy fails manifest.peer_policy', findingsById(noPolicy).get('manifest.peer_policy')?.status === 'fail');
  const namedMismatch = checkManifest(makeManifest(), '{}', { manifestUrl: 'https://example.com/agent-manifest.json', siteBase: 'https://example.com/', namedNetwork: 'other_net' });
  check('network name mismatch fails manifest.network_match', findingsById(namedMismatch).get('manifest.network_match')?.status === 'fail');

  console.log('\n[10] URL candidates');
  check('network URL yields a manifest candidate and a name', (() => {
    const c = candidates('https://example.com/agents/transit');
    return c.list[0].manifest === 'https://example.com/agents/agent-manifest.json' && c.list[0].networkName === 'transit';
  })());
  check('manifest URL is used directly', candidates('https://example.com/agent-manifest.json').list[0].manifest === 'https://example.com/agent-manifest.json');
  check('network JSON URL yields a manifest candidate', candidates('https://example.com/test_net.network.json').list[0].networkFile === 'https://example.com/test_net.network.json');
  check('garbage input errors', candidates('not a url at all !!!').error !== undefined);

  console.log('\n[11] checkSite end to end with a mock fetch');
  const files = new Map([
    ['https://example.com/agent-manifest.json', JSON.stringify(manifest)],
    ['https://example.com/evidence_desk.network.json', networkText],
    ['https://example.com/links.json', JSON.stringify(links)],
    ['https://example.com/bridge/action-bridge.html', await readFile(join(ROOT, 'bridge/action-bridge.html'), 'utf8')],
    ['https://example.com/bridge/agent-manifest.json', await readFile(join(ROOT, 'bridge/agent-manifest.json'), 'utf8')],
  ]);
  const mockFetch = async (url) => {
    const body = files.get(String(url));
    if (body === undefined) return { status: 404, url: String(url), text: async () => 'not found' };
    return { status: 200, url: String(url), text: async () => body };
  };
  const siteReport = await checkSite('https://example.com/evidence_desk', mockFetch);
  check('mock site: manifest found', siteReport.manifestUrl === 'https://example.com/agent-manifest.json');
  check('mock site: one network checked', siteReport.networks.length === 1 && siteReport.networks[0].name === 'evidence_desk');
  check('mock site: no MUST failures', siteReport.summary.fail === 0, `fail=${siteReport.summary.fail}: ${allFindings(siteReport).filter((f) => f.status === 'fail').map((f) => f.id).join(',')}`);
  check('mock site: action bridge passes', allFindings(siteReport).some((f) => f.id === 'bridge.ok' && f.status === 'pass'));
  check('mock site: links.json valid', allFindings(siteReport).some((f) => f.id === 'links.valid' && f.status === 'pass'));

  const throwingFetch = async () => { throw new Error('Failed to fetch'); };
  const blockedReport = await checkSite('https://unreachable.example/', throwingFetch);
  check('unreachable site reports CORS-or-unreachable honestly', allFindings(blockedReport).some((f) => f.id === 'manifest.cors' && f.status === 'fail' && /cannot tell the two apart/i.test(f.detail)));
  check('unreachable site verdict is not-checked', blockedReport.summary.verdict === 'not-checked');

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
