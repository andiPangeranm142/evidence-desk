// Community conformance self-check for Open Agentic Web sites.
//
// Lets any builder paste a network JSON or enter a site URL and checks it
// against the conformance rules this site learned while getting to AgentCheck
// CONFORMING 28/0/1. Pure logic, no DOM: runs in the browser and in Node.
//
// Rules mirror AgentCheck 0.1.0 (checker.js + rules.js, fetched 10 Dec 2026),
// which implements MVP Profile 0.2 (6 Nov 2026). This is a community
// self-check, NOT the official validator and NOT AgentCheck. Where a check
// cannot be done client-side, the finding says so ("cannot-check") instead
// of inventing a result.
//
// Sources: AgentCheck checker.js and rules.js (public source, read 10 Dec
// 2026); Minimum Viable Specification for a Worldwide Agentic Web, sections
// 2.1, 2.2, 3.1, 3.2, 3.3, 3.4 (spec-repo, read as text, never executed);
// the reference runtime kernel's link_slots rule (config.link_slots keys
// are the only symbolic names the validator accepts besides agents, full
// peer URLs, and MCP descriptors).

export const SELF_CHECK_VERSION = '0.1.0';
export const RULES_SOURCE = 'AgentCheck 0.1.0 (MVP Profile 0.2, 6 Nov 2026)';

const TIMEOUT_MS = 12000;
const MAX_NETWORKS = 3;
const MAX_REDIRECTS = 5;
const PEER_RULE = 'When you have no website_* tools';
const PEER_RULE_RE = /another (site|agent site)'?s? (assistant|agent)/i;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

// Secret patterns mirror AgentCheck checker.js. A match is reported with
// only its first 8 characters, never the full value.
const SECRET_PATTERNS = [
  { name: 'an OpenAI-style secret key', re: /\bsk-(?:proj-|live-|ant-)?[A-Za-z0-9_-]{20,}/ },
  { name: 'a Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'a GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/ },
  { name: 'a Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: 'an AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'a bearer token', re: /Bearer\s+[A-Za-z0-9._~+/-]{24,}/ },
  { name: 'an api_key value', re: /"(?:api_?key|apiKey|secret|access_token|password)"\s*:\s*"(?!demo"|"|<|\$\{|YOUR|your|TODO)[^"\s]{12,}"/ },
];

function finding(id, level, status, title, detail, extra = {}) {
  return { id, level, status, title, detail, ...extra };
}

// A violated MUST rule fails; a violated SHOULD rule warns. That is the
// AgentCheck convention: only MUST rules decide conformance.
function violated(level) {
  return level === 'must' ? 'fail' : 'warn';
}

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function originOf(url) {
  try { return new URL(url).origin; } catch { return null; }
}

function isLoopback(url) {
  try { return LOOPBACK.has(new URL(url).hostname); } catch { return false; }
}

function resolveUrl(base, path) {
  return new URL(path, base.endsWith('/') ? base : `${base}/`).href;
}

function dataOnlyProblems(text) {
  const problems = [];
  if (/^\s*include\s+(required\s*\()?\s*(file|url|classpath)?\s*\(?\s*"/m.test(text)) problems.push('an include directive');
  if (/\$\{\??[A-Za-z_][^}]*\}/.test(text)) problems.push('a ${...} substitution');
  if (/file:\/\//i.test(text)) problems.push('a file:// path');
  if (/"(\/(Users|home|var|etc|opt|tmp)\/[^"]+)"/.test(text) || /"[A-Za-z]:\\[^"]+"/.test(text)) problems.push('a local file path');
  return problems;
}

function scanSecrets(text) {
  for (const p of SECRET_PATTERNS) {
    const m = text.match(p.re);
    if (m) return `${p.name} (starts "${m[0].slice(0, 8)}...")`;
  }
  return null;
}

// Classify one tools-list entry the way the reference runtime validator
// does (spec 3.1): an agent name in this network, a full peer-network URL,
// an MCP descriptor object, or a declared link_slots key. Site actions
// (website_*) are a runtime catalog, NOT tools-list entries: the reference
// validator rejects them here. That is the exact mistake this site made on
// 6 Dec 2026 (AgentCheck MUST failure, fixed by moving website_* calls to
// instructions only).
export function classifyToolRef(ref, agentNames, linkSlots) {
  if (ref && typeof ref === 'object') {
    if (typeof ref.url === 'string' && ref.url) {
      if (ref.tools !== undefined && (!Array.isArray(ref.tools) || ref.tools.some((t) => typeof t !== 'string'))) {
        return { kind: 'invalid', reason: 'MCP descriptor "tools" must be a list of tool names' };
      }
      return { kind: 'mcp', url: ref.url, tools: Array.isArray(ref.tools) ? ref.tools : null };
    }
    return { kind: 'invalid', reason: 'tool descriptor has no url' };
  }
  if (typeof ref !== 'string' || !ref) {
    return { kind: 'invalid', reason: 'tool reference must be a non-empty string or descriptor' };
  }
  if (ref.startsWith('https://') || ref.startsWith('http://') || ref.startsWith('/')) {
    return { kind: 'peer', url: ref };
  }
  if (ref.startsWith('website_')) {
    return {
      kind: 'site-action',
      name: ref.slice('website_'.length),
      reason: `"${ref}" is a site action from the runtime catalog, not a tools-list entry. The reference runtime rejects website_* names here. Keep website_* calls in instructions only.`,
    };
  }
  if (agentNames.has(ref)) return { kind: 'agent', name: ref };
  if (linkSlots && linkSlots.has(ref)) return { kind: 'link-slot', name: ref };
  return { kind: 'invalid', reason: `unknown agent, peer URL, MCP descriptor, or link slot: "${ref}"` };
}

function collectExternalRefs(agents) {
  const peers = [];
  const mcps = [];
  for (const a of agents) {
    for (const ref of Array.isArray(a.tools) ? a.tools : []) {
      if (typeof ref === 'string' && (ref.startsWith('https://') || ref.startsWith('http://') || ref.startsWith('/'))) {
        peers.push({ agent: a.name, url: ref });
      } else if (isObject(ref) && typeof ref.url === 'string') {
        mcps.push({ agent: a.name, url: ref.url });
      }
    }
  }
  return { peers, mcps };
}

function peerUrlFormBad(url) {
  return /\.json$/i.test(url) || url.endsWith('/');
}

// The agent no other agent calls: the entry point when no manifest names one.
function deriveFrontAgent(agents) {
  const names = new Set(agents.map((a) => a.name));
  const called = new Set();
  for (const a of agents) {
    for (const ref of Array.isArray(a.tools) ? a.tools : []) {
      if (typeof ref === 'string' && names.has(ref)) called.add(ref);
    }
  }
  const uncalled = [...names].filter((n) => !called.has(n));
  return uncalled.length === 1 ? uncalled[0] : null;
}

function manifestAllows(manifest, target) {
  const policy = manifest?.peer_policy || manifest?.web_policy;
  const origin = originOf(target);
  if (!origin) return false;
  const allowed = [
    ...(Array.isArray(manifest?.allowed_peers) ? manifest.allowed_peers : []),
    ...(Array.isArray(policy?.allow_origins) ? policy.allow_origins : []),
  ].map(originOf);
  if (allowed.includes(origin)) return true;
  if (policy?.mode === 'open') {
    const denied = (policy.deny_origins || policy.denied_origins || []).map(originOf);
    return !denied.includes(origin);
  }
  return false;
}

function declaredSiteActions(manifest) {
  const actions = manifest?.actions;
  if (Array.isArray(actions)) return actions.filter((a) => typeof a === 'string');
  if (isObject(actions) && Array.isArray(actions.agentTools)) return actions.agentTools.filter((a) => typeof a === 'string');
  if (isObject(actions) && Array.isArray(actions.tools)) return actions.tools.filter((a) => typeof a === 'string');
  return null;
}

// --- Network definition checks. ctx: { manifest, links, networkName,
// frontMan, definitionText, siteBase } ---
export function checkNetworkDefinition(def, ctx = {}) {
  const out = [];
  const { manifest = null, links = null, networkName = '', frontMan = null, definitionText = '', siteBase = '' } = ctx;

  out.push(finding('network.parse', 'must', 'pass', 'Network definition parses as JSON', 'Valid JSON.'));
  out.push(finding('network.json', 'should', 'pass', 'Network definition is serialized as JSON', 'Serialized as JSON for browser loading.'));

  const problems = dataOnlyProblems(definitionText);
  out.push(problems.length
    ? finding('network.data_only', 'must', 'fail', 'Data-only: no includes, substitutions or local paths', `The published definition contains ${problems.join(', ')}. Resolve includes and substitutions at build time and remove local paths.`)
    : finding('network.data_only', 'must', 'pass', 'Data-only: no includes, substitutions or local paths', 'No includes, substitutions or local paths.'));

  if (!isObject(def)) {
    out.push(finding('network.validates', 'must', 'fail', 'Passes the reference runtime tool-reference rules', 'The definition is not a JSON object.'));
    return out;
  }
  if (!Array.isArray(def.tools) || def.tools.length === 0) {
    out.push(finding('network.validates', 'must', 'fail', 'Passes the reference runtime tool-reference rules', 'The network needs a non-empty "tools" array of agents.'));
    return out;
  }

  const agents = def.tools.filter(isObject);
  const agentNames = new Set(agents.map((a) => a.name).filter((n) => typeof n === 'string'));
  const linkSlots = new Set(Object.keys(isObject(def.link_slots) ? def.link_slots : {}));

  // Per-agent shape (AgentCheck network.agents).
  const llmAgents = agents.filter((a) => !a.class && !a.toolbox);
  const missing = [];
  const noTools = [];
  for (const a of agents) {
    const lacks = [];
    if (!a.function?.description) lacks.push('function.description');
    if (!a.class && !a.toolbox && !(typeof a.instructions === 'string' && a.instructions.trim())) lacks.push('instructions');
    if (lacks.length) missing.push(`${a.name || '(unnamed)'}: ${lacks.join(', ')}`);
    if (!a.class && !a.toolbox && !Array.isArray(a.tools)) noTools.push(a.name);
  }
  if (missing.length) {
    out.push(finding('network.agents', 'must', 'fail', 'Every agent has a name, a function description, instructions and a tools list', `Missing: ${missing.slice(0, 6).join('; ')}.`));
  } else if (noTools.length) {
    out.push(finding('network.agents', 'must', 'warn', 'Every agent has a name, a function description, instructions and a tools list', `No tools list on: ${noTools.slice(0, 6).join(', ')}. Use [] to declare none.`));
  } else {
    out.push(finding('network.agents', 'must', 'pass', 'Every agent has a name, a function description, instructions and a tools list', `${agents.length} agent${agents.length === 1 ? '' : 's'}, all described.`));
  }

  const noSchema = agents.filter((a) => !isObject(a.function?.parameters)).map((a) => a.name);
  out.push(noSchema.length
    ? finding('network.schemas', 'should', 'warn', 'Callable agents expose JSON Schema inputs', `No function.parameters schema on: ${noSchema.slice(0, 6).join(', ')}.`)
    : finding('network.schemas', 'should', 'pass', 'Callable agents expose JSON Schema inputs', 'Every agent declares a JSON Schema for its inputs.'));

  // Tool-reference validation (AgentCheck network.validates, spec 3.1).
  const errors = [];
  const seenNames = new Set();
  for (const a of agents) {
    if (typeof a.name !== 'string' || !a.name) {
      errors.push('every agent needs a non-empty string "name"');
      continue;
    }
    if (seenNames.has(a.name)) errors.push(`duplicate agent name: "${a.name}"`);
    seenNames.add(a.name);
  }
  for (const a of agents) {
    if (!Array.isArray(a.tools)) continue;
    for (const ref of a.tools) {
      const c = classifyToolRef(ref, agentNames, linkSlots);
      if (c.kind === 'invalid' || c.kind === 'site-action') errors.push(`agent "${a.name}": ${c.reason}`);
    }
  }
  if (frontMan && !agentNames.has(frontMan)) errors.push(`front agent "${frontMan}" is not defined in the network`);
  out.push(errors.length
    ? finding('network.validates', 'must', 'fail', 'Passes the reference runtime tool-reference rules', errors.slice(0, 6).join(' '))
    : finding('network.validates', 'must', 'pass', 'Passes the reference runtime tool-reference rules', 'Every tools entry is an agent in the network, a full peer-network URL, an MCP descriptor, or a declared link slot.'));

  if (linkSlots.size) {
    out.push(finding('network.link_slots', 'should', 'warn', 'No unbound link slots', `Declared link slots: ${[...linkSlots].join(', ')}. An unbound slot makes the chat ask the visitor for a URL and allows that origin for the whole page. Name the partner's full URL in tools instead.`));
  }

  // Front agent (AgentCheck network.front_agent).
  const derived = deriveFrontAgent(agents);
  if (frontMan) {
    if (!agentNames.has(frontMan)) {
      out.push(finding('network.front_agent', 'must', 'fail', 'Front agent exists and matches the manifest', `front_man "${frontMan}" is not an agent in the network.`));
    } else {
      out.push(finding('network.front_agent', 'must', 'pass', 'Front agent exists and matches the manifest', `Front agent "${frontMan}".`));
    }
  } else if (derived) {
    out.push(finding('network.front_agent', 'must', 'info', 'Front agent exists and matches the manifest', `Front agent appears to be "${derived}" (the agent no other agent calls). No manifest was supplied, so this could not be confirmed against a front_man.`));
  } else {
    out.push(finding('network.front_agent', 'must', 'cannot-check', 'Front agent exists and matches the manifest', 'No manifest was supplied and no single entry agent could be derived from the tools lists.'));
  }

  const desc = def.metadata?.description;
  out.push(typeof desc === 'string' && desc.trim()
    ? finding('network.description', 'must', 'pass', 'Network has a short description', `"${desc.trim().slice(0, 140)}"`)
    : finding('network.description', 'must', 'fail', 'Network has a short description', 'No metadata.description in the network.'));

  const hasModel = Boolean(def.llm_config?.model_name) || llmAgents.every((a) => a.llm_config?.model_name);
  out.push(hasModel
    ? finding('network.model_hint', 'should', 'pass', 'Declares a model hint', `Model hint: ${def.llm_config?.model_name || llmAgents.map((a) => a.llm_config?.model_name).filter(Boolean)[0]}.`)
    : finding('network.model_hint', 'should', 'warn', 'Declares a model hint', 'No llm_config.model_name.'));

  out.push(agents.length >= 2
    ? finding('network.multi_agent', 'should', 'pass', 'Has at least two agents', `${agents.length} agents.`)
    : finding('network.multi_agent', 'should', 'info', 'Has at least two agents', 'One agent. The spec interoperability demo uses a two-agent network; one front agent with site tools is also fine.'));

  const hasLimit = Number.isFinite(def.max_steps) || Number.isFinite(def.max_iterations) || Number.isFinite(def.max_execution_seconds)
    || agents.some((a) => Number.isFinite(a.max_steps) || Number.isFinite(a.max_iterations));
  out.push(hasLimit
    ? finding('network.limits', 'should', 'pass', 'Declares finite execution limits', `max_steps ${def.max_steps ?? 'set per agent'}.`)
    : finding('network.limits', 'should', 'warn', 'Declares finite execution limits', 'No max_steps, max_iterations or max_execution_seconds; the runtime falls back to its own default.'));

  // Peer rule on the front agent (AgentCheck network.peer_rule).
  const frontName = (frontMan && agentNames.has(frontMan)) ? frontMan : derived;
  const front = agents.find((a) => a.name === frontName);
  if (front && typeof front.instructions === 'string') {
    const hasRule = front.instructions.includes(PEER_RULE) || PEER_RULE_RE.test(front.instructions);
    out.push(hasRule
      ? finding('network.peer_rule', 'should', 'pass', 'Front agent knows how to answer other sites', 'The front agent tells callers what it can do without site tools.')
      : finding('network.peer_rule', 'should', 'warn', 'Front agent knows how to answer other sites', 'No peer rule in the front agent instructions. When another site runs this network it has none of this site website_* tools, so tell it what to do instead.'));
  } else {
    out.push(finding('network.peer_rule', 'should', 'cannot-check', 'Front agent knows how to answer other sites', 'No front agent instructions to read.'));
  }

  const allows = agents.filter((a) => a.allow?.sly_data || a.allow?.to_downstream || a.allow?.from_upstream).map((a) => a.name);
  out.push(finding('network.private_context', 'info', 'info', 'Private context (sly_data) rules', allows.length
    ? `Agents with explicit sly_data allow rules: ${allows.join(', ')}. Check each named field must really cross.`
    : 'No sly_data allow rules, so private context stays deny-by-default.'));

  // Site actions mentioned in instructions must be declared in the manifest
  // (spec 3.1: same-site registered actions described by name, purpose,
  // JSON Schema, effect, and handler). Community check, not an AgentCheck rule.
  const mentioned = new Set();
  for (const a of agents) {
    if (typeof a.instructions !== 'string') continue;
    for (const m of a.instructions.matchAll(/website_([A-Za-z0-9_]+)/g)) mentioned.add(m[1]);
  }
  if (!mentioned.size) {
    out.push(finding('network.site_actions', 'should', 'info', 'Site actions mentioned in instructions are declared', 'No website_* tools mentioned in instructions, so nothing to register.'));
  } else if (!manifest) {
    out.push(finding('network.site_actions', 'should', 'cannot-check', 'Site actions mentioned in instructions are declared', `Instructions mention website_* actions (${[...mentioned].map((n) => `website_${n}`).join(', ')}), but no manifest was supplied, so this checker cannot verify they are declared. Check the site manifest yourself.`));
  } else {
    const declared = declaredSiteActions(manifest);
    if (!declared) {
      out.push(finding('network.site_actions', 'should', 'warn', 'Site actions mentioned in instructions are declared', `Instructions mention website_* actions (${[...mentioned].map((n) => `website_${n}`).join(', ')}), but the manifest declares no actions. Declare them under manifest.actions so callers know the catalog (spec 3.1).`));
    } else {
      const missingActions = [...mentioned].filter((n) => !declared.includes(n));
      out.push(missingActions.length
        ? finding('network.site_actions', 'should', 'warn', 'Site actions mentioned in instructions are declared', `These website_* actions are mentioned in instructions but not declared in the manifest: ${missingActions.map((n) => `website_${n}`).join(', ')}.`)
        : finding('network.site_actions', 'should', 'pass', 'Site actions mentioned in instructions are declared', `All mentioned site actions are declared in the manifest: ${[...mentioned].map((n) => `website_${n}`).join(', ')}.`));
    }
  }

  // External capabilities (AgentCheck peers.*).
  const { peers, mcps } = collectExternalRefs(agents);
  const external = [...peers, ...mcps];
  if (external.length) {
    const insecure = external.filter((p) => p.url.startsWith('http://') && !isLoopback(p.url));
    const loop = external.filter((p) => isLoopback(p.url));
    if (insecure.length) {
      out.push(finding('peers.https', 'must', 'fail', 'Peer networks and MCP servers use HTTPS', `Uses http: ${insecure.map((p) => p.url).join(', ')}.`));
    } else if (loop.length) {
      out.push(finding('peers.https', 'must', isLoopback(siteBase) ? 'warn' : 'fail', 'Peer networks and MCP servers use HTTPS', `Points at a local development host: ${loop.map((p) => p.url).join(', ')}. ${isLoopback(siteBase) ? 'Fine while testing; replace it before you deploy.' : 'It cannot work for visitors.'}`));
    } else {
      out.push(finding('peers.https', 'must', 'pass', 'Peer networks and MCP servers use HTTPS', 'All peer and MCP URLs use HTTPS.'));
    }

    if (!manifest) {
      out.push(finding('peers.allowed', 'must', 'cannot-check', 'Every peer origin the network calls is allowed by the peer policy', 'No manifest was supplied, so the peer policy could not be checked.'));
    } else {
      const refused = peers.filter((p) => p.url.startsWith('http') && !manifestAllows(manifest, p.url) && originOf(p.url) !== originOf(siteBase));
      out.push(refused.length
        ? finding('peers.allowed', 'must', 'fail', 'Every peer origin the network calls is allowed by the peer policy', `The peer policy refuses: ${[...new Set(refused.map((p) => originOf(p.url)))].join(', ')}.`)
        : finding('peers.allowed', 'must', 'pass', 'Every peer origin the network calls is allowed by the peer policy', 'Every external origin is allowed by the peer policy.'));
    }

    const badForm = peers.filter((p) => peerUrlFormBad(p.url));
    out.push(badForm.length
      ? finding('peers.url_form', 'must', 'fail', 'Peer references are network URLs (site base + network name)', `Not a network URL: ${badForm.map((p) => p.url).join(', ')}. Reference the partner as https://partner.example/<folder>/<network_name>, not the manifest or .json file.`)
      : finding('peers.url_form', 'must', 'pass', 'Peer references are network URLs (site base + network name)', peers.length ? `Calls peer networks: ${peers.map((p) => p.url).join(', ')}.` : 'No peer networks; MCP only.'));
  } else {
    out.push(finding('peers.https', 'must', 'info', 'Peer networks and MCP servers use HTTPS', 'No peer or MCP references.'));
  }

  return out;
}

// --- Manifest checks. ctx: { manifestUrl, siteBase, namedNetwork, cors } ---
// cors: 'pass' (browser read it cross-origin), 'same-origin' (CORS not
// exercised), null (not applicable).
export function checkManifest(manifest, manifestText, ctx = {}) {
  const out = [];
  const { manifestUrl = '', siteBase = '', namedNetwork = null, cors = null } = ctx;

  out.push(finding('manifest.found', 'must', 'pass', 'Publishes agent-manifest.json', `Found ${manifestUrl}.`));
  out.push(finding('manifest.json', 'must', 'pass', 'Manifest is a JSON object', 'Valid JSON object.'));
  out.push(manifestUrl.startsWith('https://')
    ? finding('manifest.https', 'must', 'pass', 'Served over HTTPS', 'HTTPS.')
    : finding('manifest.https', 'must', isLoopback(manifestUrl) ? 'warn' : 'fail', 'Served over HTTPS', isLoopback(manifestUrl) ? 'Local development host over http; fine for testing only.' : 'Served over plain http.'));
  if (cors === 'pass') {
    out.push(finding('manifest.cors', 'must', 'pass', 'Manifest is readable from other origins (CORS)', 'Your browser read it from another origin, so CORS allows cross-origin callers.'));
  } else if (cors === 'same-origin') {
    out.push(finding('manifest.cors', 'must', 'cannot-check', 'Manifest is readable from other origins (CORS)', 'Same origin as this page, so CORS was not exercised. Serve agent-manifest.json with Access-Control-Allow-Origin: * so other sites can read it.'));
  } else {
    out.push(finding('manifest.cors', 'must', 'cannot-check', 'Manifest is readable from other origins (CORS)', 'CORS could not be tested from here.'));
  }

  const networks = Array.isArray(manifest.networks) ? manifest.networks.filter(isObject) : [];
  const complete = networks.filter((n) => n.name && n.front_man && n.hocon);
  if (!networks.length) {
    out.push(finding('manifest.networks', 'must', 'fail', 'Lists at least one network with name, front_man and hocon', 'No networks array, or it is empty.'));
  } else if (complete.length < networks.length) {
    out.push(finding('manifest.networks', 'must', 'fail', 'Lists at least one network with name, front_man and hocon', `${networks.length - complete.length} of ${networks.length} network entries lack name, front_man or hocon.`));
  } else {
    out.push(finding('manifest.networks', 'must', 'pass', 'Lists at least one network with name, front_man and hocon', `${networks.length} network${networks.length === 1 ? '' : 's'}: ${networks.map((n) => n.name).join(', ')}.`));
  }

  if (namedNetwork) {
    const exact = complete.filter((n) => n.name === namedNetwork);
    out.push(exact.length
      ? finding('manifest.network_match', 'must', 'pass', 'Network name in the URL matches a manifest entry exactly', `"${namedNetwork}" is listed.`)
      : finding('manifest.network_match', 'must', 'fail', 'Network name in the URL matches a manifest entry exactly', `The URL names "${namedNetwork}", but the manifest lists ${complete.map((n) => n.name).join(', ') || 'no networks'}. A runtime must refuse it.`));
  }

  const router = manifest.llm_router;
  if (!isObject(router) || !(router.base_url || router.byok_router)) {
    out.push(finding('manifest.router', 'must', 'fail', 'Declares top-site LLM router metadata', 'No llm_router with base_url or byok_router.'));
  } else {
    out.push(finding('manifest.router', 'must', 'pass', 'Declares top-site LLM router metadata', `Default router ${router.base_url || '(none)'}; BYOK router ${router.byok_router || '(none)'}.`));
    const urls = [router.base_url, router.byok_router].filter(Boolean);
    const bad = urls.filter((u) => !String(u).startsWith('https://') && !String(u).startsWith('/') && !isLoopback(u));
    if (router.mock === true) {
      out.push(finding('manifest.router_https', 'should', 'warn', 'Router URL uses HTTPS and is not a mock', 'llm_router.mock is true, so the site only runs a mock model.'));
    } else if (bad.length) {
      out.push(finding('manifest.router_https', 'should', 'warn', 'Router URL uses HTTPS and is not a mock', `Router is not HTTPS: ${bad.join(', ')}.`));
    } else {
      out.push(finding('manifest.router_https', 'should', 'pass', 'Router URL uses HTTPS and is not a mock', 'HTTPS router, not a mock.'));
    }
  }

  const policy = manifest.peer_policy || manifest.web_policy;
  if (!isObject(policy) && !Array.isArray(manifest.allowed_peers)) {
    out.push(finding('manifest.peer_policy', 'must', 'fail', 'Declares a peer policy', 'No peer_policy or allowed_peers.'));
  } else {
    const mode = policy?.mode || 'closed';
    out.push(finding('manifest.peer_policy', 'must', 'pass', 'Declares a peer policy', mode === 'open'
      ? 'Open: any public agent site may be called, each after the visitor agrees.'
      : `Closed, allowing ${(manifest.allowed_peers || []).length ? manifest.allowed_peers.join(', ') : 'no other origins'}.`));
  }

  out.push(manifest.deployment?.mode === 'static'
    ? finding('manifest.deployment', 'should', 'pass', 'Declares static deployment metadata', 'Static deployment, runtime in the browser.')
    : finding('manifest.deployment', 'should', 'warn', 'Declares static deployment metadata', manifest.deployment ? `deployment.mode is "${manifest.deployment.mode}".` : 'No deployment metadata.'));

  const secret = scanSecrets(manifestText);
  out.push(secret
    ? finding('manifest.secrets', 'must', 'fail', 'No credentials in published files', `The manifest appears to contain ${secret}. Remove the key, rotate it at the provider, and let visitors bring their own key.`)
    : finding('manifest.secrets', 'must', 'pass', 'No credentials in published files', 'No credentials found in the manifest.'));

  return out;
}

// --- Input handling: mirror AgentCheck candidates(). ---
export function candidates(input) {
  let url;
  try {
    url = new URL(input.trim());
  } catch {
    try { url = new URL(`https://${input.trim()}`); } catch { return { error: 'That is not a URL.' }; }
  }
  url.hash = '';
  url.search = '';
  const path = url.pathname;
  const last = path.split('/').filter(Boolean).pop() || '';
  const list = [];
  if (/agent-manifest\.json$/i.test(path)) {
    list.push({ manifest: url.href, networkName: null, networkFile: null });
  } else if (/\.json$/i.test(path)) {
    list.push({ manifest: new URL('./agent-manifest.json', url).href, networkName: null, networkFile: url.href });
  } else {
    if (last && !path.endsWith('/') && !last.includes('.')) {
      list.push({ manifest: new URL('./agent-manifest.json', url).href, networkName: last, networkFile: null });
    }
    const asFolder = path.endsWith('/') ? url.href : `${url.href}/`;
    list.push({ manifest: new URL('agent-manifest.json', asFolder).href, networkName: null, networkFile: null });
    if (path !== '/') list.push({ manifest: `${url.origin}/agent-manifest.json`, networkName: null, networkFile: null });
  }
  const seen = new Set();
  return { url: url.href, list: list.filter((c) => (seen.has(c.manifest) ? false : seen.add(c.manifest))) };
}

async function fetchText(fetchImpl, url) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), TIMEOUT_MS) : null;
  try {
    const res = await fetchImpl(url, { signal: controller?.signal, credentials: 'omit', cache: 'no-store' });
    const text = await res.text().catch(() => '');
    return { ok: res.status === 200, status: res.status, text, url: res.url || url };
  } catch (err) {
    const timedOut = err?.name === 'AbortError';
    return { ok: false, status: 0, networkError: true, timedOut, error: timedOut ? `no answer within ${TIMEOUT_MS / 1000} s` : String(err?.message || err) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function summarize(findings, networks) {
  const all = [...findings, ...networks.flatMap((n) => n.findings)];
  const count = (s) => all.filter((f) => f.status === s).length;
  const summary = {
    pass: count('pass'), fail: count('fail'), warn: count('warn'), info: count('info'), cannotCheck: count('cannot-check'),
    total: all.length,
  };
  const found = findings.some((f) => f.id === 'manifest.found' && f.status === 'pass');
  const manifestFailed = findings.some((f) => (f.id === 'manifest.found' || f.id === 'manifest.cors') && f.status === 'fail');
  if (!found && manifestFailed) {
    summary.verdict = 'not-checked';
    summary.headline = 'Could not load an agent manifest, so nothing could be checked.';
  } else if (summary.fail) {
    summary.verdict = 'not-conforming';
    summary.headline = `Not conforming yet: ${summary.fail} MUST rule${summary.fail === 1 ? '' : 's'} fail${summary.fail === 1 ? 's' : ''}${summary.warn ? `, plus ${summary.warn} recommendation${summary.warn === 1 ? '' : 's'}` : ''}.`;
  } else if (summary.warn) {
    summary.verdict = 'conforming-with-notes';
    summary.headline = `Conforming. Every MUST rule passes, with ${summary.warn} recommendation${summary.warn === 1 ? '' : 's'}.`;
  } else {
    summary.verdict = 'conforming';
    summary.headline = 'Conforming. Every rule passes.';
  }
  return summary;
}

function finishReport(report) {
  report.summary = summarize(report.findings, report.networks);
  report.disclaimer = 'Community self-check, not the official validator. It mirrors the checks AgentCheck runs, but it is not AgentCheck and not the official validation tool. Rules mirror AgentCheck 0.1.0 (MVP Profile 0.2, 6 Nov 2026).';
  return report;
}

// Check pasted network JSON text. Returns a report with one network.
export function checkPastedNetwork(text) {
  const report = { tool: `Evidence Desk community self-check ${SELF_CHECK_VERSION}`, input: '(pasted JSON)', mode: 'paste', findings: [], networks: [] };
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    report.networks.push({
      name: null, findings: [finding('network.parse', 'must', 'fail', 'Network definition parses as JSON', `Not valid JSON: ${err.message}. This checker reads JSON only. HOCON text needs the reference runtime parser, so publish the resolved .network.json (spec 3.3: the browser-loaded form is serialized as JSON).`)],
    });
    return finishReport(report);
  }
  if (isObject(parsed) && Array.isArray(parsed.networks) && !Array.isArray(parsed.tools)) {
    report.networks.push({
      name: null, findings: [finding('network.parse', 'must', 'fail', 'Network definition parses as JSON', 'This looks like a manifest (agent-manifest.json), not a network definition. Paste the network JSON (the file the manifest hocon points to), or enter the site URL instead.')],
    });
    return finishReport(report);
  }
  if (!isObject(parsed)) {
    report.networks.push({
      name: null, findings: [finding('network.parse', 'must', 'fail', 'Network definition parses as JSON', 'The definition is not a JSON object.')],
    });
    return finishReport(report);
  }
  report.networks.push({
    name: parsed.metadata?.name || null,
    findings: checkNetworkDefinition(parsed, { definitionText: text }),
  });
  return finishReport(report);
}

// Check a site by URL: site URL, network URL, manifest URL, or network
// definition URL. fetchImpl defaults to global fetch.
export async function checkSite(input, fetchImpl = globalThis.fetch) {
  const report = { tool: `Evidence Desk community self-check ${SELF_CHECK_VERSION}`, input, mode: 'url', findings: [], networks: [] };
  const c = candidates(input);
  if (c.error) {
    report.findings.push(finding('manifest.found', 'must', 'fail', 'Publishes agent-manifest.json', c.error));
    return finishReport(report);
  }

  let manifestFile = null;
  let chosen = null;
  let fallback = null;
  const tried = [];
  for (const cand of c.list) {
    const f = await fetchText(fetchImpl, cand.manifest);
    tried.push({ url: cand.manifest, status: f.status, blocked: Boolean(f.networkError) });
    if (f.ok) {
      let parsed = null;
      try { parsed = JSON.parse(f.text); } catch { parsed = null; }
      if (isObject(parsed)) { manifestFile = f; chosen = cand; break; }
      // A single-page app may answer 200 with its HTML for any path; skip HTML.
      if (!fallback && !/^\s*</.test(f.text)) fallback = { f, cand };
    }
  }
  if (!manifestFile && fallback) { manifestFile = fallback.f; chosen = fallback.cand; }
  report.tried = tried;

  if (!manifestFile) {
    const blocked = tried.some((t) => t.blocked);
    const where = tried.map((t) => `${t.url} (${t.status || (t.blocked ? 'blocked or unreachable' : 'unreachable')})`).join('; ');
    report.findings.push(finding(blocked ? 'manifest.cors' : 'manifest.found', 'must', 'fail', blocked ? 'Manifest is readable from other origins (CORS)' : 'Publishes agent-manifest.json',
      blocked
        ? `Your browser could not read agent-manifest.json. Either it is not there or the site does not allow cross-origin reads (CORS). A browser cannot tell the two apart. Tried: ${where}.`
        : `No agent-manifest.json found. Tried: ${where}.`,
      { tried }));
    return finishReport(report);
  }

  const manifestUrl = manifestFile.url;
  const siteBase = new URL('./', manifestUrl).href;
  report.manifestUrl = manifestUrl;
  report.siteBase = siteBase;

  let manifest;
  try {
    manifest = JSON.parse(manifestFile.text);
  } catch (err) {
    report.findings.push(finding('manifest.found', 'must', 'pass', 'Publishes agent-manifest.json', `Found ${manifestUrl}.`));
    report.findings.push(finding('manifest.json', 'must', 'fail', 'Manifest is a JSON object', `Not valid JSON: ${err.message}`));
    return finishReport(report);
  }
  if (!isObject(manifest)) {
    report.findings.push(finding('manifest.found', 'must', 'pass', 'Publishes agent-manifest.json', `Found ${manifestUrl}.`));
    report.findings.push(finding('manifest.json', 'must', 'fail', 'Manifest is a JSON object', 'The manifest is not a JSON object.'));
    return finishReport(report);
  }

  const sameOrigin = typeof location !== 'undefined' && originOf(manifestUrl) === location.origin;
  const cors = sameOrigin ? 'same-origin' : 'pass';
  report.findings.push(...checkManifest(manifest, manifestFile.text, { manifestUrl, siteBase, namedNetwork: chosen.networkName, cors }));

  const networks = Array.isArray(manifest.networks) ? manifest.networks.filter(isObject) : [];
  const complete = networks.filter((n) => n.name && n.front_man && n.hocon);
  let selected = complete;
  if (chosen.networkName) {
    const exact = complete.filter((n) => n.name === chosen.networkName);
    if (exact.length) selected = exact;
  } else if (chosen.networkFile) {
    const byFile = complete.filter((n) => resolveUrl(siteBase, n.hocon) === chosen.networkFile);
    if (byFile.length) selected = byFile;
  }
  const capped = selected.length > MAX_NETWORKS;
  if (capped) selected = selected.slice(0, MAX_NETWORKS);

  // links.json (optional), fetched once for symbolic-ref and peer checks.
  let links = null;
  const linksFile = await fetchText(fetchImpl, resolveUrl(siteBase, 'links.json'));
  if (linksFile.ok) {
    try {
      const doc = JSON.parse(linksFile.text);
      if (isObject(doc) && isObject(doc.networks)) {
        links = doc;
        const lc = sameOrigin ? 'same-origin' : 'pass';
        report.findings.push(finding('links.valid', 'should', lc === 'pass' ? 'pass' : 'cannot-check', 'links.json is valid when published', lc === 'pass' ? 'links.json is valid.' : 'links.json is valid, but it was read from the same origin, so its CORS policy was not exercised.'));
      } else {
        report.findings.push(finding('links.valid', 'should', 'warn', 'links.json is valid when published', 'links.json is not {"version":1,"networks":{...}}; the runtime ignores it.'));
      }
    } catch {
      report.findings.push(finding('links.valid', 'should', 'warn', 'links.json is valid when published', 'links.json is not valid JSON; the runtime ignores it.'));
    }
  } else {
    report.findings.push(finding('links.valid', 'should', 'info', 'links.json is valid when published', 'No links.json (optional).'));
  }

  for (const entry of selected) {
    const name = entry.name;
    const networkUrl = `${siteBase.replace(/\/$/, '')}/${name}`;
    const defUrl = resolveUrl(siteBase, entry.hocon);
    const file = await fetchText(fetchImpl, defUrl);
    if (!file.ok) {
      const why = file.networkError
        ? `Could not read ${defUrl}: it is unreachable or blocked by CORS. ${file.error || ''}`
        : file.status >= 300 && file.status < 400
          ? `${defUrl} redirects to another origin.`
          : `${defUrl} answered HTTP ${file.status}, not 200.`;
      report.networks.push({
        name, url: networkUrl, definitionUrl: defUrl,
        findings: [finding(file.networkError ? 'network.cors' : 'network.fetch', 'must', 'fail', file.networkError ? 'Network definition is readable from other origins (CORS)' : 'Network definition is published and loads', why, { url: defUrl })],
      });
      continue;
    }
    const netFindings = [];
    netFindings.push(finding('network.fetch', 'must', 'pass', 'Network definition is published and loads', `Loaded ${defUrl} (${file.text.length.toLocaleString('en-US')} bytes).`, { url: defUrl }));
    if (sameOrigin) {
      netFindings.push(finding('network.cors', 'must', 'cannot-check', 'Network definition is readable from other origins (CORS)', 'Same origin as this page, so CORS was not exercised. Serve the .network.json with Access-Control-Allow-Origin: *.'));
    } else {
      netFindings.push(finding('network.cors', 'must', 'pass', 'Network definition is readable from other origins (CORS)', 'Your browser read it from another origin, so CORS allows cross-origin callers.'));
    }
    let def = null;
    try {
      def = JSON.parse(file.text);
    } catch {
      netFindings.push(finding('network.parse', 'must', 'fail', 'Network definition parses as JSON', 'It does not parse as JSON. This checker reads JSON only. HOCON text needs the reference runtime parser, so publish the resolved .network.json (spec 3.3: the browser-loaded form is serialized as JSON).'));
      report.networks.push({ name, url: networkUrl, definitionUrl: defUrl, findings: netFindings });
      continue;
    }
    if (!isObject(def)) {
      netFindings.push(finding('network.parse', 'must', 'fail', 'Network definition parses as JSON', 'The definition is not a JSON object.'));
      report.networks.push({ name, url: networkUrl, definitionUrl: defUrl, findings: netFindings });
      continue;
    }
    netFindings.push(...checkNetworkDefinition(def, {
      manifest, links, networkName: name, frontMan: entry.front_man, definitionText: file.text, siteBase,
    }));
    const secret = scanSecrets(file.text);
    if (secret) {
      netFindings.push(finding('manifest.secrets', 'must', 'fail', 'No credentials in published files', `The network definition appears to contain ${secret}. Remove the key, rotate it at the provider, and let visitors bring their own key.`));
    }
    report.networks.push({ name, url: networkUrl, definitionUrl: defUrl, findings: netFindings });
  }
  if (capped) {
    report.findings.push(finding('manifest.networks', 'should', 'info', 'Lists at least one network with name, front_man and hocon', `Only the first ${MAX_NETWORKS} networks were checked.`));
  }

  // Action bridge, when the manifest declares actions (AgentCheck bridge.ok).
  if (isObject(manifest.actions)) {
    report.findings.push(await checkBridge(fetchImpl, manifest.actions, siteBase, sameOrigin));
  }

  // Coded tools bundle, when declared (AgentCheck coded.bundle).
  if (isObject(manifest.coded_tools) && manifest.coded_tools.bundle) {
    const url = resolveUrl(siteBase, manifest.coded_tools.bundle);
    const b = await fetchText(fetchImpl, url);
    if (!b.ok) {
      report.findings.push(finding('coded.bundle', 'must', 'fail', 'Coded-tool bundle is declared, reachable and self-contained', `Bundle ${url} answered ${b.status || 'nothing'}.`));
    } else if (/^\s*import\s|\bimport\s*\(/m.test(b.text)) {
      report.findings.push(finding('coded.bundle', 'must', 'fail', 'Coded-tool bundle is declared, reachable and self-contained', 'The bundle imports other modules; the sandbox requires a self-contained bundle.'));
    } else {
      report.findings.push(finding('coded.bundle', 'must', manifest.coded_tools.integrity ? 'pass' : 'warn', 'Coded-tool bundle is declared, reachable and self-contained',
        manifest.coded_tools.integrity ? 'Self-contained bundle with an SRI digest.' : 'Self-contained bundle, but no coded_tools.integrity digest.'));
    }
  }

  return finishReport(report);
}

async function checkBridge(fetchImpl, actions, siteBase, sameOrigin) {
  if (actions.version !== 1) return finding('bridge.ok', 'should', 'warn', 'Action bridge loads for callers', `actions.version is ${JSON.stringify(actions.version)}; the reference runtime needs 1.`);
  if (!actions.bridge) return finding('bridge.ok', 'should', 'warn', 'Action bridge loads for callers', 'The manifest declares actions but no actions.bridge, so callers wait 10 seconds and then fail. Cross-site action transport is an extension, not required for MVP conformance; this site keeps its actions local by design.');
  const url = resolveUrl(siteBase, actions.bridge);
  if (originOf(url) !== originOf(siteBase)) return finding('bridge.ok', 'should', 'warn', 'Action bridge loads for callers', 'actions.bridge is on another origin; callers refuse it.');
  const page = await fetchText(fetchImpl, url);
  if (!page.ok) return finding('bridge.ok', 'should', 'warn', 'Action bridge loads for callers', `The bridge page ${url} answered ${page.status || 'nothing'}.`);
  if (!/<script[^>]*type\s*=\s*["']?module/i.test(page.text)) return finding('bridge.ok', 'should', 'warn', 'Action bridge loads for callers', 'The bridge page loads no module script.');
  const bm = await fetchText(fetchImpl, new URL('./agent-manifest.json', url).href);
  if (!bm.ok) return finding('bridge.ok', 'should', 'warn', 'Action bridge loads for callers', 'The bridge page has no agent-manifest.json of its own, so the bridge never answers.');
  return finding('bridge.ok', 'should', sameOrigin ? 'cannot-check' : 'pass', 'Action bridge loads for callers',
    sameOrigin
      ? `Bridge ${url} loads and has a module script, but framing headers (X-Frame-Options, frame-ancestors) cannot be read from the same origin here, so this checker cannot confirm other sites can frame it.`
      : `Bridge ${url} loads and can be framed. Framing headers cannot be read cross-origin from a browser, so X-Frame-Options and frame-ancestors were not verified here.`);
}
