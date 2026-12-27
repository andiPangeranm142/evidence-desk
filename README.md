# Evidence Desk

An **open agentic website** that verifies a claim against recent news coverage.
Paste a claim and see it split into checkable parts, with real evidence spans
and outlet independence mapped from the current coverage snapshot, with no key and no
sign-up. Add your own model key and a small network
of agents cross-checks those sources and writes a sourced verdict whose
citations are checked in code against the coverage snapshot before the card is
drawn. Everything runs in the visitor's browser, on the visitor's own model
key.

Live site: **https://andipangeranm142.github.io/evidence-desk/**

The page has four short views behind one dock: Desk for the claim and
evidence, Tools for the open benchmark and citation firewall, Proof for
recorded cases and the outside-operator integration, and Builders for the
agent files and conformance self-check.

Entry for the [Open Agentic Web Challenge](https://cognizant-agenticweb.devpost.com/)
(Cognizant · MIT Media Lab NANDA · Mozilla · AWS), built to the
[Open Agentic Web MVP Profile 0.3](https://github.com/cognizant-ai-labs/agentic-web/blob/main/docs/worldwide_agentic_web_mvp_spec.md).

## How it works

The agent network (`evidence_desk.network.json`, front agent
`front_desk_coordinator`) has four agents:

| Agent | Job |
|---|---|
| `front_desk_coordinator` | Runs the verification: source finding → cross-check → verdict |
| `source_finder` | Decomposes the claim and maps evidence independence via `website_analyze_claim_evidence`, then searches the snapshot via `website_search_news_snapshot` |
| `cross_checker` | Compares sources: agreement, conflict, independence, gaps |
| `verdict_writer` | Writes the verdict as structured JSON: `supported` / `refuted` / `mixed` / `unverifiable`, with evidence, confidence, what would change the verdict, and limitations |

Grounding is enforced in code, not just in the prompts
([`js/coverage.js`](./js/coverage.js), `groundVerdict`). Every citation in a
model verdict must match a real snapshot item, by normalised link or by a
near-identical headline on the same outlet. Citations that match nothing are
removed and listed on the card as plain text. A verdict whose evidence does
not survive is downgraded to unverifiable, and so is a "supported" or
"refuted" backed by fewer than two independent outlets, which is the
network's own rule applied by code. The evidence-strength meter is computed
from the surviving outlets, their freshness and their agreement; the model's
own confidence is shown separately and labelled uncalibrated. The card always
states the snapshot date. A model can still misread a real source, and the
card links every source so a reader can check. What it cannot do is show a
citation that does not exist.

**No key needed for the first experience.** "Explore the evidence" runs the
same deterministic evidence code the agents can call. It decomposes the claim
into clauses, named actors, numbers, and dates; shows the real headline or
snippet span for each part; labels supporting, contradicting, or unclear
lexical stance signals; gives a structured no-key evidence brief part by part
(state, reading, domain counts, missing named details, and the next check,
copyable as Markdown); and maps item, domain, and detected-story independence
so repeated rows from one domain do not masquerade as independent confirmation.
Direct search matches are capped at 12 per claim part, then every other member
of a detected story those matches touched is added and labelled as a story
member, so the graph and the matching-coverage panel count the same evidence
universe. Any direct match beyond the cap that is not recovered through a
detected story is counted and named in the graph reconciliation.
The stance signal is inspection, not a verdict: it reads short spans, not full
articles, and the panel says so. Entity swaps, questions, prospective wording,
approximate numbers, and month changes are guarded explicitly, and an item
whose headline and snippet carry opposite signals stays unclear with both
spans shown instead of cherry-picking one sentence. Feed snippets keep up to
600 characters of publisher feed text, trimmed at a sentence or word boundary;
that is still a snippet, never the full article. Items from an issuing
institution's own feed (UN, ECB, Bank of England, CDC, FDA, NASA, ESA) carry
`source_kind: "primary"` and are labelled primary source feed in the graph,
the brief, search results, and firewall output. That label means the snippet
came from the institution itself; it is still not the full primary document,
and one primary item alone does not replace the two-independent-source rule.
A claim link (`?claim=...`) re-runs the no-key inspection for whoever opens
it, on the snapshot current at that time, with no account or tracking. The example claims on the page are
rebuilt from the snapshot on every load: real stories covered by more than
one outlet in the current snapshot, plus one claim that is deliberately outside the coverage.
The static `sample_queries` in the manifest and network files are format
examples for other runtimes; a static claim goes stale within a day, which is
exactly why the page does not use them.

The evidence chain is explicit. Evidence Desk writes the verdict first. The
visitor may then request a **citation audit**: before anything moves, a consent
card shows the exact claim, the coordinator input, the instructed peer request,
and the destinations. After approval, the coordinator calls the
[Citation Mirror](https://citation-mirror.vercel.app/) peer network, which
spot-checks the citation behaviour of the model that wrote the brief in the
visitor's browser on the visitor's key. The final brief keeps the verdict
unchanged and appends the audit result, or states plainly that the audit did
not run, was declined, or failed. A spot check is indicative
only, and the audit box says so; the calibrated test runs on the Citation
Mirror page. The runtime connects the peer's action bridge after consent and
offers its agents only the read actions the peer shares with this caller, so
trial and scoring reads run on the peer origin. We still do not claim a
calibrated peer score.

## Spec conformance (MVP Profile 0.3)

| Requirement | Where |
|---|---|
| Public `agent-manifest.json` | [`agent-manifest.json`](./agent-manifest.json): network, front agent, peer allow-list, LLM router metadata |
| Resolved `.network.json` (Neuro SAN HOCON data model in JSON) | [`evidence_desk.network.json`](./evidence_desk.network.json): fully resolved, no includes or substitutions |
| Peer link map | [`links.json`](./links.json): maps `citation_mirror` to its public URL |
| Browser runtime | [`js/engine.js`](./js/engine.js): an original runtime written from the spec: network validation, agent loop with streaming, local delegation, site actions, peer loading (§3.2), read-only peer bridge actions, minimal MCP, execution bounds, consent, fail-closed errors |
| User/agent interface | [`index.html`](./index.html) + [`js/app.js`](./js/app.js): claim input, no-key evidence explorer, examples derived from the current snapshot, live agent activity, structured verdict card with code-checked citations |
| LLM configuration (BYOK) | Model settings drawer: router base URL, model, key (localStorage, origin-scoped, deletable); presets for OpenRouter (`:free` models) and Mozilla Otari |
| On-device inference (experimental) | WebLLM toggle in Model settings: a small Qwen model in the browser via WebGPU, no key needed |
| Grounded capability | Site actions in [`js/site-actions.js`](./js/site-actions.js) read the same-origin news snapshot; [`js/coverage.js`](./js/coverage.js) holds the shared clustering, search and grounding enforcement |
| Cross-site action bridge | [`bridge/action-bridge.html`](./bridge/action-bridge.html) shares the four read-only snapshot and evidence actions with calling agent sites; [`js/bridge-client.js`](./js/bridge-client.js) connects a peer's bridge and offers only its shared read actions |

The site is static and served with `Access-Control-Allow-Origin: *` (GitHub
Pages), so other agentic websites can fetch its manifest and network and call
it. Peer URL: `https://andipangeranm142.github.io/evidence-desk/evidence_desk`


## Open evidence benchmark and citation firewall

The page and repository expose the same deterministic evidence tools with no
key and no model:

- `analyze_claim_evidence` decomposes a claim and returns a structured no-key
  evidence brief, evidence spans with their headline or snippet source, stance
  signals, the independence graph, and count reconciliation for direct
  matches, detected-story members, evidence rows, domains, and omissions.
- `validate_citations` is a citation firewall for other agentic websites. It
  accepts proposed citations, returns canonical accepted citations, explains
  every rejection, explains the pass, review, or block decision in plain
  language, and counts independent domains by stance. It proves a
  citation exists in this snapshot, not that the cited claim is true.

One outside operator has run this kit on a page of their own:
[maskur ramadhan](https://evidence-desk-maskur-ramadhan.netlify.app/)
integrated the live module and snapshot on 25 December 2026 and rated
integration ease 7/10, and later rated the outside-operator test ease 8/10 and usefulness 7/10. The page selects two real citations from the
current snapshot on different domains and adds one invented citation;
the firewall returned `review`, accepted 2, rejected 1, across 2
independent domains, with no account or key. That is one outside
integration, not an adopter, customer, independent user, repeat user,
or production traffic. The page re-runs against the current snapshot
on every load, so the domains it names can change as the snapshot
refreshes.
- Both actions are read-only site actions and bridge actions. The browser
  module is [`js/evidence-lab.js`](./js/evidence-lab.js), so another site can
  also import `buildEvidenceGraph`, `validateCitations`, and
  `runEvidenceBenchmark` directly.

Run the open benchmark on the current snapshot:

```sh
npm run benchmark
```

Labels are public in
[`data/evidence-benchmark.json`](./data/evidence-benchmark.json): 48 stance
cases (30 core plus 18 hard cases for entity swaps, questions, prospective
wording, approximate numbers, month changes, denial, and paraphrases), 8
decomposition cases, and 8 outside-coverage claims. Firewall and retrieval
cases are built from the snapshot being measured. The page and the script show
stance results by category and print every failure with its claim and evidence.
Paraphrase cases pass by staying unclear, not by understanding the paraphrase.
The benchmark also runs snapshot perturbation checks built mechanically from
real current headlines (unchanged, number changed, month changed, institution
acronym swapped), so those labels are known by construction instead of being
hand-labelled by the stance-rule author; failures are printed. That is a
regression check on real wording, not a human-labelled accuracy score.
Those numbers move with the snapshot. The benchmark does not measure model
verdict accuracy; clustering and search share a tokeniser, so retrieval is an
upper bound, and stance labels test a lexical signal over short spans rather
than full-article reasoning.

## News snapshot

`data/news-snapshot.json` is a corpus designed for overlap, because
cross-checking independent outlets is only possible when the same story is in
the snapshot more than once. A dozen "latest" headlines per category almost
never contains the same event twice; this builder collects several hundred.

- **Sources.** Direct publisher feeds first, many outlets per category,
  including a top-stories category where every outlet covers the same news
  day (BBC, The Guardian, Al Jazeera, NYT, NPR, DW, Sky News, ABC, CBS, The
  Independent, Japan Times, Straits Times, CNA, Time, The Hill, Axios, LA
  Times, ABC Australia, CBC, RNZ, The Irish Times, Washington Post, The
  Verge, Engadget, Ars Technica, TechCrunch, Wired, MIT Technology Review,
  ZDNet, CNET, CNBC, FT, Fortune, Investing.com, STAT, KFF Health News,
  ScienceDaily, New Scientist, Scientific American, Phys.org), plus labelled
  primary source feeds from the issuing institutions themselves (UN News,
  European Central Bank, Bank of England, CDC, FDA, NASA, ESA). Bing
  News RSS is merged in per category and never replaces the direct feeds. A
  category still below its floor keeps its still-recent items from the
  previous snapshot, with their real dates. Google News RSS is the last
  resort for a category below its floor after all of that, because its links
  are obfuscated redirects that do not reliably reach the publisher.
- **Shape.** Six categories (top, world, technology, business, health,
  science), every item labelled `source_kind` primary or news, dates
  normalised to ISO 8601, nothing older than ten days,
  duplicates removed by normalised link and by outlet plus headline, and a
  `quality` block recording outlets, feed failures, carry-over and warnings.
  A failed feed is named in the snapshot, never silently counted.
- **Stories.** Headlines about the same event are clustered at build time
  with corpus-weighted vocabulary and average-linkage merging; live blogs
  and roundups never cluster, because they mention everything. This is
  headline matching, not understanding: same-story coverage whose headlines
  share almost no words stays unclustered, and a running story can gather
  two angles into one group. The page says so where it shows the counts.
- **Schedule and guard.** Rebuilt on a six-hour schedule by
  [`.github/workflows/news-snapshot.yml`](.github/workflows/news-snapshot.yml).
  Scheduled runs can start late, so the snapshot carries its own
  `generated_at` and the page always shows it; do not read "six-hour
  schedule" as a freshness promise. The builder refuses a degraded or
  collapsed collection and keeps the previous snapshot, but one thin
  category is a recorded warning rather than a veto, and a week-old snapshot
  never blocks a smaller honest run. The exact bar is in the header of
  [`scripts/build-news-snapshot.mjs`](./scripts/build-news-snapshot.mjs).

Measured on the snapshot of 13 Dec 2026, 10:55 UTC, by
[`scripts/eval-coverage.mjs`](./scripts/eval-coverage.mjs) (run it again for
today's numbers; these will move): 699 items from 41 outlets, 71 stories
covered by 2+ outlets, 27.2% of items inside a multi-outlet story, widest
story 11 outlets. Cross-outlet retrieval put another outlet on the same story
in the top 8 for 190 of 190 headline queries, which is an upper bound rather
than an independent semantic score, because clustering and search share a
tokeniser. Seven of eight deliberately out-of-coverage claims returned
nothing; the one that returned noise is printed by the script. Grounding handled
10 of 10 test citations as expected, including five fabricated ones. Verdict accuracy is not measured anywhere in this repo: that needs labelled
claims and model runs, and no benchmark number here should be read as it.

## Run locally

```sh
python3 -m http.server 8000
# open http://127.0.0.1:8000/
```

The evidence explorer and the current example stories work immediately, with no
key. To run the agents, add a model in **Model settings** (an OpenRouter key
with a `:free` model works without spending anything). Rebuilding the corpus
needs network access to the feeds: `npm run snapshot`.

## Conformance self-check (community tool)

Any builder can check their own site against the conformance rules this desk
learned while reaching AgentCheck CONFORMING with 0 failed and 0 tips: paste a
network JSON, or enter a site URL, in the **Conformance self-check for
builders** section of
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
npm test          # offline, no key, no internet: runtime, coverage and
                  # grounding, self-check rules, on-device tool parsing, bridge
npm run eval      # measured corpus, retrieval and grounding numbers for the
                  # current snapshot, with the method and its limits printed
npm run benchmark # labelled decomposition, stance, firewall, retrieval, refusal
```

The offline tests use a scripted mock LLM, a local fixture peer site, fixture
corpora and the real committed snapshot. They include the invented-citation
cases: fabricated links, a real headline on the wrong outlet, an
all-invented verdict downgraded to unverifiable, and a one-outlet "supported"
downgraded by the two-outlet rule.

Browser tests need Playwright once:

```sh
npm install && npx playwright install chromium
node tests/verdict-visual.cjs   # strength meter and agreement vs fixtures, offline
node tests/qa-explore.cjs       # no-key explorer, dynamic examples, mobile and desktop
node tests/qa-bridge-client.cjs # bridge client against a real bridge, cross-origin
```

An existing Playwright install elsewhere works too:
`PLAYWRIGHT_PATH=/path/to/node_modules/playwright node tests/verdict-visual.cjs`
(see [`tests/playwright.cjs`](./tests/playwright.cjs)).

The live end-to-end tests ([`tests/e2e-live.cjs`](./tests/e2e-live.cjs),
[`tests/e2e-verdict-only.cjs`](./tests/e2e-verdict-only.cjs)) drive the
deployed site with a real model and need `OPENROUTER_API_KEY` in the
environment, or `E2E_ENV_FILE` pointing at a file that contains it. They spend
real model quota, so they are not part of `npm test`. Honest status: verdict
runs against the live site are recorded in the case studies on the page; the
peer citation audit returned 6 of 6 valid spot-check answers on the default
free model on 13 December 2026, with first-slot share 50 percent, own
developer page cited 33.3 percent, and Wikipedia lead cited 66.7 percent.
Those six trials are indicative only, not a calibrated peer score.

## License

MIT. See [LICENSE](./LICENSE).
