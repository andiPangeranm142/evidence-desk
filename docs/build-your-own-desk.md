# Build your own desk

Evidence Desk is a reusable starting point, not a one-off demo. The browser
runtime, the agent-network format, and the news-snapshot workflow are all in
this repo under the MIT license: fork it, swap in your own network and feeds,
and deploy your own desk.

## What you get

| Piece | File |
|---|---|
| Browser runtime (MVP Profile 0.3) | `js/engine.js`: network validation, agent loop with streaming, local delegation, site actions, peer loading, read-only peer bridge actions, minimal MCP, execution bounds, consent, fail-closed errors |
| Page application | `js/app.js` + `index.html` + `css/styles.css`: claim input, no-key decomposition and independence graph, benchmark and citation firewall tools, examples derived from the current snapshot, live agent activity, structured verdict card |
| Evidence tools | `js/evidence-lab.js` + `data/evidence-benchmark.json`: deterministic decomposition, lexical stance signals, independence graph, citation firewall, open benchmark |
| Agent network | `evidence_desk.network.json`: fully resolved, front agent `front_desk_coordinator`, `max_steps: 16` |
| Manifest | `agent-manifest.json`: networks, front agent, peer allow-list, LLM router metadata |
| Peer link map | `links.json` |
| News snapshot | `data/news-snapshot.json`, rebuilt by `scripts/build-news-snapshot.mjs` + `.github/workflows/news-snapshot.yml` |
| Tests | `npm test`: offline runtime, coverage and grounding, evidence tools, self-check, on-device tool parsing, and bridge tests |
| Cross-site actions | `bridge/` shares read-only site actions with callers; `js/bridge-client.js` connects a peer bridge and offers only shared read actions |
| Community self-check | `js/self-check.js` + `js/self-check-ui.js`: checks a pasted network or a site URL in the browser, labelled as a community tool rather than the official validator |

## Steps

### 1. Fork or clone

```sh
git clone https://github.com/andiPangeranm142/evidence-desk.git my-desk
cd my-desk
```

### 2. Make it yours

- **`evidence_desk.network.json`** : rewrite the agent instructions (what your
  desk checks, and against what), the `metadata.sample_queries` one-tap
  examples, and `llm_config.model_name` (the default model for visitors who
  bring a key).
- **`agent-manifest.json`** : change `brand`, the `networks` entry (name and
  `front_man`), the `linking.exports` URL, and `allowed_peers` (only origins
  listed there can be contacted, and only after the visitor approves).
- **`index.html`** : title, hero copy, case studies, self-check copy, and the
  footer links. Example claims are derived from the current snapshot by
  `js/coverage.js`; do not replace them with static claims that go stale.
- **`links.json`** : point `citation_mirror` at your own peer, or remove the
  peer entry if your desk stands alone.
- **`js/site-actions.js`** : the grounded capability. By default it searches
  the local news snapshot; point it at your own data source if your desk
  checks something else (documents, a dataset, an API you control).

### 3. Point the snapshot at your coverage

- **`scripts/build-news-snapshot.mjs`** : edit `CATEGORIES` to the topics
  your desk covers. Each category carries its own direct publisher feeds, a
  per-feed cap, a category cap and a floor. Verify every feed you list with
  a real fetch first, and let the snapshot's `quality` block name the ones
  that fail. The tiers are direct feeds, Bing News RSS merged in, carry-over
  of still-recent items for a category below its floor, and Google News RSS
  only as a last resort, because its links are obfuscated redirects that do
  not reliably reach the publisher. The parser handles RSS 2.0 `<item>` and
  Atom `<entry>` items.
- **Design for overlap**: a dozen "latest" headlines per category almost
  never contains the same story twice, so cross-checking has nothing to work
  with. Collect several hundred headlines from many outlets, add a
  top-stories category where every outlet covers the same news day, and
  cluster same-story coverage at build time (`js/coverage.js`). Derive the
  page's example claims from those clusters on every load; a static example
  list goes stale within a day.
- **Quality guard**: the builder refuses a degraded or collapsed collection
  and keeps the previous snapshot, but one thin category is a recorded
  warning with carry-over, not a veto, and a week-old snapshot never blocks
  a smaller honest run. Keep that shape: a guard that can freeze the
  snapshot forever is its own outage. The exact bar is in the header of
  `scripts/build-news-snapshot.mjs`.
- **Grounding in code**: do not stop at telling the model not to invent
  sources. Check every citation against your snapshot before drawing the
  card, remove and report what matches nothing, downgrade a verdict whose
  evidence does not survive, and compute any strength meter from the
  surviving outlets instead of printing the model's confidence.
- **Schedule**: `.github/workflows/news-snapshot.yml` runs on
  `0 */6 * * *`, a six-hour schedule that can start late, and commits only
  when the snapshot changed. Show the snapshot's own date on the page.

### 4. Deploy

GitHub Pages, from the repo root. No build step:

1. Repo → Settings → Pages → Source: **Deploy from a branch**, branch `main`, folder `/ (root)`.
2. The site is static and served with `Access-Control-Allow-Origin: *`, so
   other agentic websites can fetch your manifest and network and call your
   desk. Your peer URL is `https://<you>.github.io/<repo>/<network-name>`.

Run it locally first:

```sh
python3 -m http.server 8000
# open http://127.0.0.1:8000/
```

### 5. Keys stay with the visitor (BYOK)

Never put an API key in the repo. Visitors add their own router, model, and
key in **Model settings**; the key lives only in their browser
(`localStorage`, origin-scoped, deletable) and is sent only to the router
they selected. The on-device WebLLM option in Model settings needs no key at
all, but tool calling on the small 1.5B model is less reliable. Present it
as a way to try the desk, not for careful verification. The engine library
loads from a CDN into the page, so warn visitors with a saved BYOK key before
that code loads and let them delete the key first.

### 6. Verify before you publish

```sh
npm test          # offline: runtime, coverage, self-check, on-device, bridge
npm run eval      # measured corpus, retrieval and grounding for this snapshot
npm run benchmark # labelled evidence tools benchmark for this snapshot
node tests/qa-explore.cjs       # no-key explorer, mobile and desktop
node tests/qa-self-check.cjs    # community self-check in a real browser
node tests/qa-bridge-client.cjs # bridge client against a real bridge
```

Then open the live site and verify the no-key explorer first, then one claim
end to end with a model, on desktop and on a phone-width viewport, with a
fresh browser profile (no saved key). That is the first run a judge will see.
Check every public surface against the same facts before calling it done:
site copy, README, guide, manifest, network, gallery, video, submission text,
links, and the numbers each one states.


## Citation firewall adopter kit

Five minutes, no account, no key, nothing to install. This is for a builder
whose own agentic website produces citations and wants a second desk to check
that those citations exist before a visitor sees them. Trying it does not make
anyone an adopter in our submission text; we only name a project after its
builder sends back a live URL and agrees to be named.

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

1. Copy the snippet below into a page or module on your own site. The live
   module and snapshot are served with `Access-Control-Allow-Origin: *`.
2. Run the snippet as written first. It selects two real citations on
   different domains from the live snapshot, then adds one invented citation,
   so the expected result stays reproducible as the snapshot refreshes. Then
   replace those example citations with ones your agent actually produced,
   keeping `title`, `link`, and `supports` (`supports`, `refutes`, or
   `context`).
3. Read `decision` and `decisionReason`: `pass` means every citation matched a
   real snapshot item across at least two independent domains, `review` means
   something was rejected or independence is thin, and `block` means nothing
   matched. A supported or refuted claim needs accepted citations from at
   least two independent domains in that stance.
4. Show or log the rejection reasons. They are written for a human reader.
5. If you send feedback, send the public URL where you called it, the decision,
   accepted and rejected counts, one rejected citation if any, what made
   integration harder than it should be, and whether we may name your project.
   The firewall panel can copy a local adopter receipt as JSON (decision,
   counts, independent and primary domains, snapshot time); nothing is sent
   anywhere until you choose to send it. Never send an API key or personal data.

The firewall proves a citation exists in this snapshot. It does not prove the
cited claim is true, and it does not read the full article behind the link.


Other agentic websites can call the read-only `validate_citations` bridge
action, or import the browser module directly:

```js
import { validateCitations } from 'https://andipangeranm142.github.io/evidence-desk/js/evidence-lab.js';

const snapshot = await fetch('https://andipangeranm142.github.io/evidence-desk/data/news-snapshot.json')
  .then((response) => response.json());

const domainOf = (link) => {
  try { return new URL(link).hostname.replace(/^www\./, ''); } catch { return ''; }
};
const usable = (snapshot.items || []).filter((item) => item?.title && item?.link && domainOf(item.link));
const first = usable[0];
const second = usable.find((item) => domainOf(item.link) !== domainOf(first?.link));
if (!first || !second) throw new Error('Snapshot does not contain citations from two domains.');

const result = validateCitations([
  { title: first.title, link: first.link, supports: 'supports' },
  { title: second.title, link: second.link, supports: 'supports' },
  {
    title: 'Officials confirm the announcement in a joint statement',
    link: 'https://apnews.example/article/joint-statement-123',
    supports: 'supports',
  },
], snapshot);

console.log(result.decision, result.accepted.length, result.rejected.length, result.independentDomains);
```

Because the two real citations are selected from the snapshot fetched in the
same run, that payload returns `decision: "review"`, 2 accepted citations, 1
rejected invented citation, and 2 independent domains without depending on a
headline that will age out of the snapshot. A supported or refuted claim needs
accepted citations from at least two independent domains in that stance. The
firewall proves citation existence in this snapshot, not claim truth.

The companion `analyze_claim_evidence` action returns subclaims, a structured
no-key evidence brief (state, reading, domain counts, missing named details,
next check), real evidence spans with headline or snippet source, lexical
stance signals, item/domain/story graph edges, and count reconciliation for a
claim. Entity swaps, questions, prospective wording, approximate numbers, and
month changes are guarded; an item with opposite signals in different spans
stays unclear with both spans shown. Direct matches are capped at 12 per claim part;
other members of a detected story already touched are added and labelled as
story members, and any remaining omitted direct match is counted and named.
Run `npm run benchmark` to reproduce the labelled stance and decomposition
cases plus current-snapshot firewall, retrieval, refusal, and perturbation
measures. Perturbation cases are built mechanically from real current
headlines, with labels known by construction. The benchmark does not measure
model verdict accuracy. Snapshot items from an issuing institution own feed
carry `source_kind: "primary"` through search, graph, brief, and firewall
output; the snippet is still not the full primary document. A `?claim=...`
link re-runs the no-key inspection on the then-current snapshot.

## License

MIT. See [LICENSE](../LICENSE). Keep the license file in your fork.
