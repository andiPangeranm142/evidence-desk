# Evidence Desk

An **open agentic website** that verifies a claim against recent news coverage.
Paste a claim, or a paragraph from an article, and a small network of agents
finds the sources, cross-checks them, and writes a sourced verdict with a
confidence score. Everything runs in the visitor's browser, on the visitor's
own model key.

Live site: **https://andipangeranm142.github.io/evidence-desk/**

Entry for the [Open Agentic Web Challenge](https://cognizant-agenticweb.devpost.com/)
(Cognizant · MIT Media Lab NANDA · Mozilla · AWS), built to the
[Open Agentic Web MVP Profile 0.3](https://github.com/cognizant-ai-labs/agentic-web/blob/main/docs/worldwide_agentic_web_mvp_spec.md).

## How it works

The agent network (`evidence_desk.network.json`, front agent
`front_desk_coordinator`) has four agents:

| Agent | Job |
|---|---|
| `front_desk_coordinator` | Runs the verification: source finding → cross-check → verdict |
| `source_finder` | Searches the site's recent-coverage snapshot via the `website_search_news_snapshot` site action |
| `cross_checker` | Compares sources: agreement, conflict, independence, gaps |
| `verdict_writer` | Writes the verdict as structured JSON: `supported` / `refuted` / `mixed` / `unverifiable`, with evidence, confidence, what would change the verdict, and limitations |

Grounding rule, enforced by the agents' instructions: agents cite **only** the
recent-coverage snapshot or text the visitor pasted. If a claim is not in the
coverage, the verdict says so. It never invents a source.

After a verdict, the visitor can request a **citation audit**: the coordinator
calls the [Citation Mirror](https://citation-mirror.vercel.app/) peer network,
which runs a six-trial spot check on the model that wrote the brief. The peer
network runs in the visitor's browser on the visitor's key, and only after the
visitor approves it on a consent card.

## Spec conformance (MVP Profile 0.3)

| Requirement | Where |
|---|---|
| Public `agent-manifest.json` | [`agent-manifest.json`](./agent-manifest.json): network, front agent, peer allow-list, LLM router metadata |
| Resolved `.network.json` (Neuro SAN HOCON data model in JSON) | [`evidence_desk.network.json`](./evidence_desk.network.json): fully resolved, no includes or substitutions |
| Peer link map | [`links.json`](./links.json): maps `citation_mirror` to its public URL |
| Browser runtime | [`js/engine.js`](./js/engine.js): an original runtime written from the spec: network validation, agent loop with streaming, local delegation, site actions, peer loading (§3.2), minimal MCP, execution bounds, consent, fail-closed errors |
| User/agent interface | [`index.html`](./index.html) + [`js/app.js`](./js/app.js): claim input, one-tap examples, live agent activity, structured verdict card |
| LLM configuration (BYOK) | Model settings drawer: router base URL, model, key (localStorage, origin-scoped, deletable); presets for OpenRouter (`:free` models) and Mozilla Otari |
| On-device inference (experimental) | WebLLM toggle in Model settings: a small Qwen model in the browser via WebGPU, no key needed |
| Grounded capability | Site actions in [`js/site-actions.js`](./js/site-actions.js) read the same-origin news snapshot |
| Cross-site action bridge | [`bridge/action-bridge.html`](./bridge/action-bridge.html) shares the two read-only snapshot actions with calling agent sites, so this network runs for callers too |

The site is static and served with `Access-Control-Allow-Origin: *` (GitHub
Pages), so other agentic websites can fetch its manifest and network and call
it. Peer URL: `https://andipangeranm142.github.io/evidence-desk/evidence_desk`

## News snapshot

`data/news-snapshot.json` holds recent headlines (title, source, date, link,
snippet) in five categories: world, technology, business, health, science.
It is rebuilt every 6 hours by
[`.github/workflows/news-snapshot.yml`](.github/workflows/news-snapshot.yml)
from public news RSS feeds: Bing News RSS first, then direct publisher feeds
(BBC, The Guardian, Al Jazeera, The Verge, Engadget, Ars Technica, CNBC,
MarketWatch, ScienceDaily, Phys.org, NASA), with Google News RSS only as a
last resort, because its links are obfuscated redirects that do not reliably
reach the publisher. The builder is
[`scripts/build-news-snapshot.mjs`](scripts/build-news-snapshot.mjs).
The script only overwrites the snapshot when the collection clears a
quality bar (at least 30 items, 3 non-empty categories, 5 items published
within 72 hours), so a degraded run (a feed outage, or stale evergreen
results) keeps the previous good snapshot instead of replacing it.

## Run locally

```sh
python3 -m http.server 8000
# open http://127.0.0.1:8000/
```

Add a model in **Model settings** (an OpenRouter key with a `:free` model works
without spending anything), then verify a claim.

## Conformance self-check (community tool)

Any builder can check their own site against the conformance rules this desk
learned while reaching AgentCheck CONFORMING 30/0/0: paste a network JSON, or
enter a site URL, in the **Conformance self-check for builders** section of
the [live site](https://andipangeranm142.github.io/evidence-desk/#self-check).
The checker ([`js/self-check.js`](./js/self-check.js)) runs entirely in the
browser: manifest and CORS, network parsing, tool-reference rules (agents,
full peer URLs, MCP descriptors, declared link slots; `website_*` names are
rejected in tools lists), the front-agent peer rule, and whether site actions
mentioned in instructions are declared in the manifest. Where a check cannot
be done client-side it says so instead of guessing. It is a community
self-check, not the official validator and not AgentCheck. Rules mirror
AgentCheck 0.1.0 (MVP Profile 0.2, 6 Nov 2026).

## Build your own desk

The runtime, network format, and snapshot workflow are reusable: fork this
repo, swap in your own network and feeds, and deploy your own desk. Step by
step: [docs/build-your-own-desk.md](./docs/build-your-own-desk.md).

## Tests

```sh
node --check js/engine.js js/llm.js js/site-actions.js js/app.js js/self-check.js js/self-check-ui.js
node scripts/test-engine.mjs   # offline: validation, mock-LLM run, peer protocol
node scripts/test-self-check.mjs  # offline: self-check rules, pass + each failing rule
node tests/verdict-visual.cjs  # Playwright: verdict meter + agreement vs fixture verdicts, offline
```

The offline tests use a scripted mock LLM and a local fixture peer site, so
they run without any API key. The live end-to-end test
([`tests/e2e-live.cjs`](tests/e2e-live.cjs), Playwright + a real model +
the real Citation Mirror peer call) needs an OpenRouter key in
`~/workspace/cortensor/.env` on the dev machine; it polls for the free
daily quota and verifies an in-coverage claim plus the full peer audit.

## License

MIT. See [LICENSE](./LICENSE).
