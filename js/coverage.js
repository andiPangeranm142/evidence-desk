/**
 * Coverage logic for Evidence Desk: one deterministic implementation shared
 * by the snapshot builder (scripts/build-news-snapshot.mjs), the site
 * actions the agents call (js/site-actions.js), the page's no-key evidence
 * explorer, and the offline tests. No DOM, no network, no model.
 *
 * What lives here:
 * - Tokenising with light stemming, so "attacks" finds "attack".
 * - Story clustering: headlines about the same event from different
 *   outlets are grouped at build time, because cross-checking independent
 *   sources is only possible when the corpus actually contains the same
 *   story more than once.
 * - Snapshot search with a relevance floor, so one common word in common
 *   no longer counts as a match.
 * - Example claims derived from the clusters that exist in the current
 *   snapshot, plus one deliberately out-of-coverage example.
 * - Grounding enforcement: every citation in a model verdict is checked
 *   against the snapshot in code. Citations that do not match a real
 *   snapshot item are removed and reported, the verdict is downgraded
 *   when its evidence does not survive, and the strength meter is
 *   computed from the surviving sources, not taken from the model.
 */

const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with',
  'is', 'are', 'was', 'were', 'has', 'have', 'had', 'did', 'do', 'does',
  'this', 'that', 'these', 'those', 'it', 'its', 'at', 'by', 'from', 'as',
  'be', 'been', 'being', 'will', 'would', 'could', 'should', 'can', 'may',
  'might', 'must', 'not', 'no', 'but', 'if', 'so', 'than', 'then', 'there',
  'their', 'they', 'them', 'he', 'she', 'his', 'her', 'we', 'you', 'your',
  'our', 'us', 'who', 'whom', 'which', 'what', 'when', 'where', 'why', 'how',
  'after', 'before', 'over', 'under', 'about', 'into', 'out', 'up', 'down',
  'off', 'again', 'more', 'most', 'other', 'some', 'such', 'only', 'own',
  'same', 'too', 'very', 'just', 'also', 'now', 'new', 'says', 'said', 'say',
  'amid', 'ahead', 'back', 'get', 'gets', 'got', 'one', 'two', 'first',
  'between', 'within', 'among', 'during', 'against', 'through',
  'day', 'days', 'week', 'year', 'years', 'time', 'live', 'latest', 'news',
  'update', 'updates', 'watch', 'video', 'photos', 'photo', 'breaking',
  'report', 'reports', 'reported', 'according', 'told', 'announces',
]);

const KEEP_SHORT = new Set(['ai', 'uk', 'eu', 'un', 'pm', 'ceo']);

function fold(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .toLowerCase()
    .replace(/n't\b/g, ' not');
}

// Light suffix stemming. Deliberately conservative: it merges the common
// newsroom variants (attacks/attack, killing/kill, countries/country)
// without collapsing unrelated words the way an aggressive stemmer can.
export function stem(word) {
  let w = word;
  if (/^\d+$/.test(w)) return w;
  if (w.length > 4 && w.endsWith('ies')) w = `${w.slice(0, -3)}y`;
  else if (w.length > 6 && w.endsWith('ing')) w = w.slice(0, -3).replace(/([bcdfghjkmnpqrtvwx])\1$/, '$1');
  else if (w.length > 5 && w.endsWith('ed')) w = w.slice(0, -2).replace(/([bcdfghjkmnpqrtvwx])\1$/, '$1');
  if (w.length > 4 && /(sses|xes|zes|ches|shes)$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is')) w = w.slice(0, -1);
  return w;
}

export function tokenize(text) {
  const out = [];
  for (const raw of fold(text).split(/[^a-z0-9]+/)) {
    if (!raw) continue;
    const numeric = /^\d+$/.test(raw);
    // A few two-letter words carry real news meaning; the rest are noise.
    if (!KEEP_SHORT.has(raw) && (numeric ? raw.length < 2 : raw.length < 3)) continue;
    if (STOPWORDS.has(raw)) continue;
    out.push(stem(raw));
  }
  return out;
}

export function hostOf(link) {
  try {
    return new URL(link).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

// Capitalised words that are probably names. Title-case headlines (every
// word capitalised) carry no such signal, so for those only acronyms and
// words with an inner capital count.
export function entitiesOf(title) {
  const words = String(title || '').split(/[^A-Za-zÀ-ÿ0-9'-]+/).filter(Boolean);
  if (words.length === 0) return new Set();
  const capitalised = words.filter((w) => /^[A-ZÀ-Þ]/.test(w)).length;
  const titleCase = capitalised / words.length > 0.6;
  const out = new Set();
  words.forEach((w, i) => {
    const acronym = /^[A-Z]{2,}$/.test(w);
    const innerCap = /[a-z][A-Z]/.test(w);
    const proper = !titleCase && i > 0 && /^[A-ZÀ-Þ][a-zà-ÿ]{2,}$/.test(w);
    if (acronym || innerCap || proper) {
      for (const t of tokenize(w)) out.add(t);
    }
  });
  return out;
}

function documentFrequency(items, field) {
  const df = new Map();
  for (const item of items) {
    for (const t of new Set(tokenize(item[field] || ''))) df.set(t, (df.get(t) || 0) + 1);
  }
  return df;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Story clustering.
// ---------------------------------------------------------------------------

/**
 * Group items that cover the same story. Two headlines are linked when
 * they were published within a few days of each other and share enough
 * distinctive title vocabulary, where distinctive is measured against the
 * corpus itself (inverse document frequency): sharing "Ukraine" proves
 * little on a day when forty headlines mention Ukraine, sharing
 * "ceasefire", "prisoner" and "swap" proves a lot. Shared names and
 * shared numbers count extra, and the snippets can add a capped bonus.
 *
 * This is headline matching, not understanding. It misses same-story
 * pairs whose headlines share almost no words, and a busy topic can
 * occasionally pull two angles of one running story into one cluster.
 * Clusters are labelled as detected coverage, never as verified facts.
 *
 * @returns {{items: Array, clusters: Array}} items with cluster_id set
 *   (null for singletons) and a summary per multi-item cluster.
 */
export function clusterItems(items, { windowDays = 4 } = {}) {
  const n = items.length;
  const df = documentFrequency(items, 'title');
  const idf = (t) => Math.log(1 + n / Math.max(1, df.get(t) || 1));
  const prepared = items.map((item) => ({
    item,
    title: new Set(tokenize(item.title)),
    snippet: new Set(tokenize(item.snippet || '')),
    entities: entitiesOf(item.title),
    time: Date.parse(item.published || ''),
  }));

  // Scored pairs first, then average-linkage merging. Single-linkage
  // (merge on any one linked pair) was tried and rejected on a real
  // corpus: one live blog mentioning two stories chained a ceasefire, a
  // shutdown vote and a farm bill into a single 46-item "story". Here a
  // merge must hold up across the whole cluster, not one bridge headline,
  // and live blogs and roundups never cluster at all, because by design
  // they mention everything.
  const clusterable = prepared.map((p) => !ROUNDUP_TITLE.test(p.item.title));
  const byToken = new Map();
  prepared.forEach((p, i) => {
    if (!clusterable[i]) return;
    for (const t of p.title) {
      if (!byToken.has(t)) byToken.set(t, []);
      byToken.get(t).push(i);
    }
  });
  const pairScore = new Map(); // "i:j" -> score, only for linked pairs
  const compared = new Set();
  for (const indexes of byToken.values()) {
    if (indexes.length > 120) continue; // a token in everything links nothing
    for (let a = 0; a < indexes.length; a += 1) {
      for (let b = a + 1; b < indexes.length; b += 1) {
        const i = Math.min(indexes[a], indexes[b]);
        const j = Math.max(indexes[a], indexes[b]);
        const key = `${i}:${j}`;
        if (compared.has(key)) continue;
        compared.add(key);
        const score = storyScore(prepared[i], prepared[j], idf, windowDays);
        if (score > 0) pairScore.set(key, score);
      }
    }
  }
  const scoreOf = (i, j) => pairScore.get(i < j ? `${i}:${j}` : `${j}:${i}`) || 0;

  let groups = prepared.map((_, i) => [i]).filter((g) => clusterable[g[0]]);
  const groupOf = new Map();
  const reindex = () => {
    groupOf.clear();
    groups.forEach((g, gi) => g.forEach((i) => groupOf.set(i, gi)));
  };
  reindex();
  for (;;) {
    // Candidate merges: cluster pairs with at least one linked pair.
    const candidates = new Map();
    for (const key of pairScore.keys()) {
      const [i, j] = key.split(':').map(Number);
      const a = groupOf.get(i);
      const b = groupOf.get(j);
      if (a === undefined || b === undefined || a === b) continue;
      candidates.set(a < b ? `${a}:${b}` : `${b}:${a}`, true);
    }
    let best = null;
    for (const key of candidates.keys()) {
      const [a, b] = key.split(':').map(Number);
      let total = 0;
      let linked = 0;
      for (const i of groups[a]) {
        for (const j of groups[b]) {
          const sc = scoreOf(i, j);
          total += sc;
          if (sc > 0) linked += 1;
        }
      }
      const pairs = groups[a].length * groups[b].length;
      const average = total / pairs;
      // The merge bar: strong on average, and at least a third of the
      // cross pairs actually linked once both sides have grown.
      const enoughLinks = pairs <= 2 || linked / pairs >= 0.34;
      if (average >= MERGE_AVERAGE && enoughLinks && (!best || average > best.average)) {
        best = { a, b, average };
      }
    }
    if (!best) break;
    groups[best.a] = groups[best.a].concat(groups[best.b]);
    groups.splice(best.b, 1);
    reindex();
  }
  groups = groups.map((g) => g.map((i) => prepared[i].item));

  const clusters = [];
  const out = items.map((item) => ({ ...item, cluster_id: null }));
  const byLink = new Map(out.map((item) => [item.link, item]));
  let counter = 0;
  const multi = groups.filter((g) => g.length > 1);
  // Stable order: most outlets first, then newest.
  multi.sort((a, b) => outletCount(b) - outletCount(a) || newestTime(b) - newestTime(a));
  for (const group of multi) {
    counter += 1;
    const id = `story-${counter}`;
    const members = group.map((g) => byLink.get(g.link)).filter(Boolean);
    for (const m of members) m.cluster_id = id;
    clusters.push({
      id,
      title: representativeTitle(members),
      item_count: members.length,
      outlets: [...new Set(members.map((m) => m.source || hostOf(m.link)).filter(Boolean))].sort(),
      categories: [...new Set(members.map((m) => m.category).filter(Boolean))].sort(),
      category: mostCommon(members.map((m) => m.category).filter(Boolean)),
      newest: new Date(newestTime(members)).toISOString(),
    });
  }
  return { items: out, clusters };
}

const ROUNDUP_TITLE = /\b(live|as it happened|roundup|round-up|morning briefing|evening briefing|the download|daily briefing|in pictures|week in|today in|what we know so far)\b|;/i;
const MERGE_AVERAGE = 6.5;

function storyScore(a, b, idf, windowDays) {
  if (Number.isFinite(a.time) && Number.isFinite(b.time)
      && Math.abs(a.time - b.time) > windowDays * DAY_MS) return 0;
  const shared = [...a.title].filter((t) => b.title.has(t));
  if (shared.length < 2) return 0;
  let score = 0;
  let sharedEntities = 0;
  let sharedNumbers = 0;
  for (const t of shared) {
    score += idf(t);
    if (a.entities.has(t) || b.entities.has(t)) sharedEntities += 1;
    if (/^\d+$/.test(t)) sharedNumbers += 1;
  }
  score += sharedEntities * 1.2 + sharedNumbers * 1.5;
  // Capped snippet bonus: the same distinctive words under both headlines.
  const snippetShared = [...a.snippet].filter((t) => b.snippet.has(t) && !a.title.has(t) && idf(t) > 3.4);
  score += Math.min(3, snippetShared.length * 0.6);
  // Three shared headline words need a modest score; two need to be rare
  // and anchored by a name or a number, so "Trump" plus "tariff" on a
  // tariff-heavy day is not enough on its own.
  if (shared.length >= 3) return score >= 10 ? score : 0;
  return score >= 11 && (sharedEntities > 0 || sharedNumbers > 0) ? score : 0;
}

export function outletCount(items) {
  return new Set((items || []).map((i) => i.source || hostOf(i.link)).filter(Boolean)).size;
}

function mostCommon(values) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
}

function newestTime(items) {
  const times = (items || []).map((i) => Date.parse(i.published || '')).filter(Number.isFinite);
  return times.length ? Math.max(...times) : 0;
}

// A headline that can stand as a plain claim: declarative, not a question,
// not a live blog or an opinion label, not mostly a quote.
export function cleanHeadline(title) {
  return String(title || '')
    .replace(/\s*[|–—-]\s*(BBC News|The Guardian|Al Jazeera|Reuters|AP News|NPR|DW|Sky News|ABC News|CBS News|CNBC|The Verge|Engadget|Ars Technica|TechCrunch|WIRED|Wired|NASA|Phys\.org|ScienceDaily|STAT|Time|TIME|Axios|The Hill|Fortune|New Scientist|Nature)\s*$/i, '')
    .replace(/^(Live|Breaking|Update|Watch|Video|Opinion|Analysis|Explainer|Fact check)\s*:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function claimWorthy(title) {
  const t = cleanHeadline(title);
  if (t.length < 35 || t.length > 140) return false;
  if (t.includes('?')) return false;
  if (/^(how|why|what|when|where|who|is|are|can|could|should|will)\b/i.test(t)) return false;
  if (/\b(live|opinion|review|podcast|newsletter|quiz|horoscope|recipe|deals?|best \d+)\b/i.test(t)) return false;
  if (/^["'‘“]/.test(t)) return false;
  return tokenize(t).length >= 4;
}

function representativeTitle(members) {
  const sorted = [...members].sort((a, b) => Date.parse(b.published || 0) - Date.parse(a.published || 0));
  // Prefer a plain declarative headline: no colon framing, no quotes,
  // no attribution tail. Newest wins among equals.
  const plainness = (m) => {
    const t = cleanHeadline(m.title);
    let score = 0;
    if (!t.includes(':')) score += 2;
    if (!/['"\u2018\u2019\u201c\u201d]/.test(t.replace(/\u2019s\b/g, ''))) score += 2;
    if (!/\b(says|said|reports|according|analysis|explained)\b/i.test(t)) score += 1;
    if (t.length >= 45 && t.length <= 105) score += 1;
    return score;
  };
  const worthy = sorted.filter((m) => claimWorthy(m.title))
    .sort((a, b) => plainness(b) - plainness(a))[0];
  return cleanHeadline((worthy || sorted[0] || {}).title || '');
}

// ---------------------------------------------------------------------------
// Search.
// ---------------------------------------------------------------------------

/**
 * Search snapshot items for a claim or keyword query. Ranking is
 * corpus-weighted (rare words count more, headline hits count triple),
 * and there is a relevance floor: an item must match at least two query
 * words, or one word rare enough in this corpus to mean something. A
 * claim that matches nothing returns an empty list, which the desk
 * reports as no coverage instead of dressing up noise as evidence.
 */
export function searchItems(items, query, { limit = 12 } = {}) {
  const tokens = [...new Set(tokenize(query))];
  if (tokens.length === 0 || !items || items.length === 0) return [];
  const n = items.length;
  const df = new Map();
  const prepared = items.map((item) => {
    const title = new Set(tokenize(item.title));
    const snippet = new Set(tokenize(item.snippet || ''));
    for (const t of new Set([...title, ...snippet])) df.set(t, (df.get(t) || 0) + 1);
    return { item, title, snippet };
  });
  const idf = (t) => Math.log(1 + n / Math.max(1, df.get(t) || 1));
  const rareEnough = (t) => (df.get(t) || 0) <= 3;

  const scored = [];
  for (const p of prepared) {
    let score = 0;
    const matched = [];
    let titleMatched = 0;
    for (const t of tokens) {
      if (p.title.has(t)) { score += 3 * idf(t); matched.push(t); titleMatched += 1; }
      else if (p.snippet.has(t)) { score += idf(t); matched.push(t); }
    }
    if (matched.length === 0) continue;
    // Relevance floor, tuned on a real corpus: one shared word in a
    // seven-word claim is noise even when the word is rare, and two
    // words buried in a snippet are usually coincidence. A real match
    // shares at least two words with one in the headline, or three
    // anywhere. Short agent queries keep a narrow escape hatch for one
    // genuinely rare headline word.
    // A long claim whose named actors appear nowhere in the item needs
    // more than two generic words in common. On a larger corpus,
    // "national team" alone matched an unrelated primary feed item for a
    // chess claim naming Ulaanbaatar and Mongolia; neither name was in
    // the item. Same-story headlines usually share a name, so retrieval
    // keeps its two-word matches when a name is shared.
    const queryEntities = entitiesOf(query);
    const entityAbsent = queryEntities.size > 0
      && ![...queryEntities].some((t) => matched.includes(t));
    const passes = tokens.length === 1
      || matched.length >= 3
      || (matched.length >= 2 && titleMatched >= 1
        && !(tokens.length >= 6 && matched.length === 2 && entityAbsent))
      || (tokens.length === 2 && titleMatched === 1 && rareEnough(matched[0]));
    if (!passes) continue;
    scored.push({ item: p.item, score, matched });
  }
  scored.sort((a, b) => b.score - a.score
    || (Date.parse(b.item.published || '') || 0) - (Date.parse(a.item.published || '') || 0));
  return scored.slice(0, limit);
}

/**
 * The no-key explorer's whole answer, computed deterministically: what
 * the snapshot holds for this claim, which detected stories it touches
 * (with every outlet in those stories, not only the search hits), and
 * how wide the coverage is. It is evidence, not a verdict.
 */
export function exploreClaim(snapshot, claim, { limit = 12 } = {}) {
  const items = (snapshot && snapshot.items) || [];
  const hits = searchItems(items, claim, { limit });
  const clusterIds = [...new Set(hits.map((h) => h.item.cluster_id).filter(Boolean))];
  const stories = clusterIds.map((id) => {
    const members = items
      .filter((i) => i.cluster_id === id)
      .sort((a, b) => (Date.parse(b.published || '') || 0) - (Date.parse(a.published || '') || 0));
    const summary = (snapshot.clusters || []).find((c) => c.id === id) || {};
    return { id, title: summary.title || representativeTitle(members), members, outlets: outletCount(members) };
  }).sort((a, b) => b.outlets - a.outlets);
  const inStories = new Set(stories.flatMap((s) => s.members.map((m) => m.link)));
  const loose = hits.map((h) => h.item).filter((i) => !inStories.has(i.link));
  const all = [...new Map([...hits.map((h) => h.item), ...stories.flatMap((s) => s.members)]
    .map((i) => [i.link, i])).values()];
  return {
    claim,
    snapshotGeneratedAt: (snapshot && snapshot.generated_at) || '',
    totalInSnapshot: items.length,
    hits: hits.map((h) => h.item),
    stories,
    loose,
    coverage: {
      items: all.length,
      outlets: outletCount(all),
      stories: stories.length,
      widestStoryOutlets: stories.length ? stories[0].outlets : 0,
      newest: all.length ? new Date(newestTime(all)).toISOString() : '',
    },
  };
}

// ---------------------------------------------------------------------------
// Example claims from the current snapshot.
// ---------------------------------------------------------------------------

// Candidates for the deliberately out-of-coverage example. One is used
// only when the current snapshot really returns nothing for it, checked
// at runtime with the same search the agents use.
const OUT_OF_COVERAGE_CANDIDATES = [
  'The lighthouse keeper on the Faroe Islands retired after forty years of service.',
  'A chess club in Ulaanbaatar won the Mongolian national team championship.',
  'The municipal archive of Valparaiso digitised its nineteenth century harbour ledgers.',
  'Beekeepers in the Azores reported a record acacia honey harvest this season.',
  'The narrow gauge railway in the Carpathians reopened its mountain tunnel to passengers.',
  'A pottery cooperative in Oaxaca opened a kiln powered entirely by geothermal steam.',
];

/**
 * Example claims that the current snapshot can actually answer: each one is
 * the representative headline of a story covered by at least two
 * independent outlets, turned into a plain declarative claim. Nothing is
 * invented and nothing is stale, because the list is rebuilt from the
 * snapshot on every page load. The last example is deliberately outside
 * the coverage, so visitors can watch the desk refuse to invent sources.
 */
export function exampleClaims(snapshot, { max = 4 } = {}) {
  const items = (snapshot && snapshot.items) || [];
  const clusters = ((snapshot && snapshot.clusters) || [])
    .filter((c) => (c.outlets || []).length >= 2 && claimWorthy(c.title));
  const picked = [];
  const usedCategories = new Set();
  // Widest coverage first, but prefer a spread of categories so the four
  // examples are not four angles of the same news day.
  const byWidth = [...clusters].sort((a, b) => (b.outlets.length - a.outlets.length)
    || (Date.parse(b.newest || '') || 0) - (Date.parse(a.newest || '') || 0));
  for (const pass of [true, false]) {
    for (const c of byWidth) {
      if (picked.length >= max) break;
      if (picked.some((p) => p.clusterId === c.id)) continue;
      const category = c.category || (c.categories || [])[0] || '';
      if (pass && category && usedCategories.has(category)) continue;
      const headline = cleanHeadline(c.title);
      const claim = /[.!]$/.test(headline) ? headline : `${headline}.`;
      // Only offer an example the search can really find again.
      const found = searchItems(items, claim, { limit: 12 });
      if (!found.some((h) => h.item.cluster_id === c.id)) continue;
      picked.push({
        kind: 'covered',
        clusterId: c.id,
        claim,
        label: headline.length > 98 ? `${headline.slice(0, 95).trim()}…` : headline,
        outlets: c.outlets.length,
        category,
      });
      if (category) usedCategories.add(category);
    }
  }
  const outside = OUT_OF_COVERAGE_CANDIDATES
    .find((claim) => searchItems(items, claim, { limit: 4 }).length === 0);
  if (outside) {
    picked.push({ kind: 'outside', clusterId: null, claim: outside, label: 'Outside the current snapshot, on purpose', outlets: 0, category: '' });
  }
  return picked;
}

// ---------------------------------------------------------------------------
// Grounding enforcement.
// ---------------------------------------------------------------------------

const TRACKING_PARAMS = /^(utm_|at_medium$|at_campaign$|traffic_source$|fbclid$|gclid$|ref$|ref_src$|output$|cmpid$|smid$|partner$|_ga$)/i;

export function normalizeUrl(link) {
  try {
    const u = new URL(String(link || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    const params = [...u.searchParams.entries()]
      .filter(([k]) => !TRACKING_PARAMS.test(k))
      .sort(([a], [b]) => a.localeCompare(b));
    const query = params.length ? `?${new URLSearchParams(params).toString()}` : '';
    const path = decodeURIComponent(u.pathname).replace(/\/+$/, '') || '/';
    return `${u.hostname.replace(/^www\./, '').toLowerCase()}${path}${query}`;
  } catch {
    return '';
  }
}

function titleSimilarity(a, b) {
  const ta = new Set(tokenize(a));
  const tb = new Set(tokenize(b));
  if (ta.size === 0 || tb.size === 0) return 0;
  const shared = [...ta].filter((t) => tb.has(t)).length;
  return shared / Math.min(ta.size, tb.size);
}

/**
 * Check one model citation against the real items. An exact link match
 * (ignoring tracking parameters) wins. Failing that, a near-identical
 * headline can rescue a link the model copied badly, but only when the
 * outlet does not contradict it. Anything else is not a citation this
 * desk can show.
 */
export function matchCitation(citation, items) {
  if (!citation || typeof citation !== 'object') return null;
  const wanted = normalizeUrl(citation.link);
  if (wanted) {
    const exact = items.find((i) => normalizeUrl(i.link) === wanted);
    if (exact) return { item: exact, how: 'link' };
  }
  if (!citation.title) return null;
  const citedHost = hostOf(citation.link || '');
  let best = null;
  let bestScore = 0;
  for (const item of items) {
    const score = titleSimilarity(citation.title, item.title);
    if (score > bestScore) { bestScore = score; best = item; }
  }
  if (!best || bestScore < 0.85) return null;
  if (citedHost && hostOf(best.link) && citedHost !== hostOf(best.link)) return null;
  return { item: best, how: 'headline' };
}

/**
 * Evidence strength, computed by code from the surviving sources:
 * how many independent outlets, how fresh the newest one is relative to
 * the snapshot, and whether the sources pull in one direction. It is a
 * transparent heuristic about the evidence base, not a probability that
 * the verdict is right, and the card says so.
 */
export function evidenceStrength(evidence, { referenceTime } = {}) {
  const items = evidence || [];
  if (items.length === 0) {
    return { score: 0, outlets: 0, sources: 0, newest: '', reasons: ['no matching sources in the snapshot'] };
  }
  const outlets = outletCount(items);
  const base = [0, 35, 55, 70, 80][Math.min(outlets, 4)] + (outlets >= 5 ? 8 : 0);
  const newest = newestTime(items);
  const reference = Number.isFinite(referenceTime) && referenceTime ? referenceTime : newest;
  const ageDays = newest ? Math.max(0, (reference - newest) / DAY_MS) : 99;
  const recency = ageDays <= 1 ? 7 : ageDays <= 3 ? 4 : ageDays <= 7 ? 0 : -8;
  const supports = items.filter((e) => e.supports === 'supports').length;
  const refutes = items.filter((e) => e.supports === 'refutes').length;
  const agreement = supports > 0 && refutes > 0 ? -12 : (supports + refutes > 0 ? 5 : 0);
  const score = Math.max(5, Math.min(97, base + recency + agreement));
  const reasons = [
    `${items.length} source${items.length === 1 ? '' : 's'} from ${outlets} independent outlet${outlets === 1 ? '' : 's'}`,
    ageDays <= 1 ? 'newest within a day of the snapshot' : `newest about ${Math.round(ageDays)} day${Math.round(ageDays) === 1 ? '' : 's'} before the snapshot`,
    supports > 0 && refutes > 0 ? 'sources disagree with each other' : 'no surviving source contradicts the others',
  ];
  return { score, outlets, sources: items.length, newest: newest ? new Date(newest).toISOString() : '', reasons };
}

/**
 * Enforce grounding on a parsed model verdict. Citations are replaced by
 * the snapshot's own title, outlet, date and link (the model keeps only
 * its stance and note), unmatched citations are removed and listed, and
 * a verdict whose evidence does not survive is downgraded in code, with
 * the reason shown to the visitor.
 */
export function groundVerdict(verdict, { items, snapshotGeneratedAt = '' } = {}) {
  if (!verdict) return null;
  const pool = items || [];
  const kept = [];
  const dropped = [];
  const seenLinks = new Set();
  for (const citation of verdict.evidence || []) {
    const match = matchCitation(citation, pool);
    if (!match) {
      dropped.push({
        title: String((citation && citation.title) || 'Untitled citation').slice(0, 160),
        link: String((citation && citation.link) || '').slice(0, 200),
      });
      continue;
    }
    if (seenLinks.has(match.item.link)) continue;
    seenLinks.add(match.item.link);
    kept.push({
      title: match.item.title,
      source: match.item.source || hostOf(match.item.link),
      published: match.item.published,
      link: match.item.link,
      category: match.item.category || '',
      cluster_id: match.item.cluster_id || null,
      supports: ['supports', 'refutes'].includes(citation.supports) ? citation.supports : 'context',
      note: typeof citation.note === 'string' ? citation.note : '',
      matchedBy: match.how,
    });
  }

  let finalVerdict = verdict.verdict;
  const notes = [];
  // The network's own rule, enforced in code: supported or refuted
  // needs at least two independent outlets in that stance. One outlet,
  // however good, is a report, not a cross-check.
  const supports = outletCount(kept.filter((e) => e.supports === 'supports'));
  const refutes = outletCount(kept.filter((e) => e.supports === 'refutes'));
  if (kept.length === 0 && finalVerdict !== 'unverifiable') {
    notes.push(`The model said "${finalVerdict}", but none of its citations exist in the coverage snapshot, so the desk downgraded this to unverifiable.`);
    finalVerdict = 'unverifiable';
  } else if (finalVerdict === 'supported' && supports < 2) {
    notes.push(supports === 0
      ? 'The model said "supported", but no surviving source actually supports the claim, so the desk downgraded this to unverifiable.'
      : 'The model said "supported", but only one independent outlet in the surviving evidence supports the claim. This desk requires two, so it downgraded the verdict to unverifiable. The source is shown below; one report is not a cross-check.');
    finalVerdict = 'unverifiable';
  } else if (finalVerdict === 'refuted' && refutes < 2) {
    notes.push(refutes === 0
      ? 'The model said "refuted", but no surviving source actually refutes the claim, so the desk downgraded this to unverifiable.'
      : 'The model said "refuted", but only one independent outlet in the surviving evidence refutes the claim. This desk requires two, so it downgraded the verdict to unverifiable.');
    finalVerdict = 'unverifiable';
  }
  if (dropped.length) {
    notes.push(`${dropped.length} citation${dropped.length === 1 ? '' : 's'} from the model did not match any item in the coverage snapshot and ${dropped.length === 1 ? 'was' : 'were'} removed before this card was drawn.`);
  }

  const referenceTime = Date.parse(snapshotGeneratedAt || '');
  return {
    ...verdict,
    verdict: finalVerdict,
    modelVerdict: verdict.verdict,
    modelConfidence: typeof verdict.confidence === 'number' ? verdict.confidence : null,
    evidence: kept,
    droppedCitations: dropped,
    groundingNotes: notes,
    snapshotGeneratedAt,
    strength: evidenceStrength(kept, { referenceTime }),
  };
}
