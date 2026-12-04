# Build your own desk

Evidence Desk is a reusable starting point, not a one-off demo. The browser
runtime, the agent-network format, and the news-snapshot workflow are all in
this repo under the MIT license: fork it, swap in your own network and feeds,
and deploy your own desk.

## What you get

| Piece | File |
|---|---|
| Browser runtime (MVP Profile 0.3) | `js/engine.js` — network validation, agent loop with streaming, local delegation, site actions, peer loading, minimal MCP, execution bounds, consent, fail-closed errors |
| Page application | `js/app.js` + `index.html` + `css/styles.css` — claim input, one-tap examples, live agent activity, structured verdict card |
| Agent network | `evidence_desk.network.json` — fully resolved, front agent `front_desk_coordinator`, `max_steps: 16` |
| Manifest | `agent-manifest.json` — networks, front agent, peer allow-list, LLM router metadata |
| Peer link map | `links.json` |
| News snapshot | `data/news-snapshot.json`, rebuilt by `scripts/build-news-snapshot.mjs` + `.github/workflows/news-snapshot.yml` |
| Tests | `scripts/test-engine.mjs` — offline, mock LLM, fixture peer |

## Steps

### 1. Fork or clone

```sh
git clone https://github.com/andiPangeranm142/evidence-desk.git my-desk
cd my-desk
```

### 2. Make it yours

- **`evidence_desk.network.json`** — rewrite the agent instructions (what your
  desk checks, and against what), the `metadata.sample_queries` one-tap
  examples, and `llm_config.model_name` (the default model for visitors who
  bring a key).
- **`agent-manifest.json`** — change `brand`, the `networks` entry (name and
  `front_man`), the `linking.exports` URL, and `allowed_peers` (only origins
  listed there can be contacted, and only after the visitor approves).
- **`index.html`** — title, hero copy, the four example chips
  (`data-claim` attributes), and the footer links.
- **`links.json`** — point `citation_mirror` at your own peer, or remove the
  peer entry if your desk stands alone.
- **`js/site-actions.js`** — the grounded capability. By default it searches
  the local news snapshot; point it at your own data source if your desk
  checks something else (documents, a dataset, an API you control).

### 3. Point the snapshot at your coverage

- **`scripts/build-news-snapshot.mjs`** — edit `CATEGORIES` (the five
  `{ key, query }` pairs) to the topics your desk covers, and `MAX_PER_CATEGORY`
  (12) if you want more or fewer headlines per topic. The script fetches in
  three tiers: Bing News RSS first, then direct publisher feeds
  (`DIRECT_FEEDS`: BBC, The Guardian, Al Jazeera, The Verge, Engadget, Ars
  Technica, CNBC, MarketWatch, ScienceDaily, Phys.org, NASA — add or swap
  feeds there; the parser handles RSS 2.0 `<item>` and Atom `<entry>` items),
  and Google News RSS only as a last resort, because its links are
  obfuscated redirects that do not reliably reach the publisher.
- **Quality bar** — the script only overwrites the live snapshot when the
  collection clears it: at least 30 items (`MIN_TOTAL_ITEMS`), 3 non-empty
  categories (`MIN_NONEMPTY_CATEGORIES`), 5 items published within 72 hours
  (`MIN_RECENT_ITEMS`). Keep it: it is what stops a degraded feed run from
  replacing good coverage with stale headlines.
- **Schedule** — `.github/workflows/news-snapshot.yml` runs on
  `0 */6 * * *` (every 6 hours) and commits only when the snapshot changed.

### 4. Deploy

GitHub Pages, from the repo root — no build step:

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
all, but tool calling on the small 1.5B model is less reliable — present it
as a way to try the desk, not for careful verification.

### 6. Verify before you publish

```sh
node --check js/engine.js js/llm.js js/site-actions.js js/app.js
node scripts/test-engine.mjs   # offline: validation, mock-LLM run, peer protocol
```

Then open the live site and verify one claim end to end, on desktop and on
a phone-width viewport, with a fresh browser profile (no saved key) — that
is the first run a judge will see.

## License

MIT — see [LICENSE](../LICENSE). Keep the license file in your fork.
