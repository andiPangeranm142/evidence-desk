#!/usr/bin/env node
/**
 * Build data/news-snapshot.json from public news RSS feeds.
 *
 * The corpus is designed for overlap, because the desk's whole promise is
 * cross-checking independent outlets on the same story. A snapshot of a
 * dozen "latest" headlines per category almost never contains the same
 * event twice, so this builder collects several hundred headlines:
 *
 *   1. Direct publisher feeds, many outlets per category, including a
 *      top-stories category where every outlet covers the same news day.
 *   2. Bing News RSS merged in per category (real publisher URLs), never
 *      as a reason to skip the direct feeds.
 *   3. Carry-over: if a category still falls short, its still-recent
 *      items from the previous snapshot are kept, with their real dates.
 *   4. Google News RSS only for a category that is still below its floor
 *      after all of that. Its links are obfuscated news.google.com
 *      redirects that do not reliably reach the publisher (verified
 *      5 Dec 2026 in a real browser), so it stays the last resort.
 *
 * Dates are normalised to ISO 8601, items without a usable date or older
 * than ten days are dropped, duplicates are removed by normalised link
 * and by outlet plus headline, and stories covered by more than one
 * outlet are clustered here (js/coverage.js) so the page, the agents and
 * the tests all see the same detected stories.
 *
 * Quality guard, designed to refuse a degraded run without freezing the
 * snapshot forever:
 * - A run must clear a hard bar (total items, breadth of categories,
 *   recent items) or the previous snapshot stays.
 * - One thin category never blocks the write. It is topped up by
 *   carry-over where possible and named in quality.warnings, because a
 *   snapshot that is fresh in five categories beats one that is stale
 *   in all six.
 * - A run that collapses to barely half of a still-fresh previous
 *   snapshot is refused as a feed outage, but once the previous snapshot
 *   is a week old a smaller honest collection is accepted instead of
 *   serving week-old headlines indefinitely.
 *
 * Incidents behind this design: 24 Nov 2026, one scheduled run wrote only
 * 10 stale health items through an "at least one item" guard. 5 Dec 2026,
 * Bing returned an HTML page for most categories and obfuscated Google
 * redirects filled the snapshot. 11 Dec 2026, the tier order stopped at a
 * single Bing item for health, the snapshot held 49 headlines, and not
 * one story was covered by two outlets.
 *
 * No dependencies. Run: node scripts/build-news-snapshot.mjs [--out PATH]
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clusterItems, hostOf, normalizeUrl, outletCount } from '../js/coverage.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OUT = resolve(ROOT, 'data', 'news-snapshot.json');

// Direct publisher feeds. Every feed below answered a real fetch with RSS
// or Atom items and direct article links when this list was built
// (12 Dec 2026), except phys.org, which rate-limited the test machine
// with HTTP 429 and is kept because the scheduled runner is a different
// network; a failed feed is recorded in quality.feeds_failed, never
// silently counted. Feeds marked kind: 'primary' are the issuing
// institution's own feed (UN, ECB, Bank of England, CDC, FDA, NASA, ESA);
// their items carry source_kind 'primary' so the desk can label a primary
// source instead of treating every row as news reporting. The snippet is
// still only feed text, never the full document. Feeds that failed that check (France 24, Euronews,
// AP, Reuters agency, Politico, USA Today, MarketWatch, The Economist,
// Medical News Today, WHO's stale feed, The Hindu's dateless feed) are
// not listed.
const CATEGORIES = [
  {
    key: 'top',
    query: 'top stories',
    perFeed: 12,
    cap: 240,
    floor: 40,
    feeds: [
      'https://feeds.bbci.co.uk/news/rss.xml',
      'https://www.theguardian.com/international/rss',
      'https://www.aljazeera.com/xml/rss/all.xml',
      'https://rss.nytimes.com/services/xml/rss/nyt/HomePage.xml',
      'https://feeds.npr.org/1001/rss.xml',
      'https://rss.dw.com/rdf/rss-en-all',
      'https://feeds.skynews.com/feeds/rss/home.xml',
      'https://abcnews.go.com/abcnews/topstories',
      'https://www.cbsnews.com/latest/rss/main',
      'https://www.independent.co.uk/news/world/rss',
      'https://www.japantimes.co.jp/feed/',
      'https://www.straitstimes.com/news/world/rss.xml',
      'https://www.channelnewsasia.com/api/v1/rss-outbound-feed?_format=xml',
      'https://time.com/feed/',
      'https://thehill.com/homenews/feed/',
      'https://www.axios.com/feeds/feed.rss',
      'https://www.latimes.com/world-nation/rss2.0.xml',
      'https://www.abc.net.au/news/feed/51120/rss.xml',
      'https://www.cbc.ca/webfeed/rss/rss-topstories',
      'https://www.rnz.co.nz/rss/news.xml',
      'https://www.irishtimes.com/cmlink/news-1.1319192',
    ],
  },
  {
    key: 'world',
    query: 'world news',
    perFeed: 15,
    cap: 130,
    floor: 25,
    feeds: [
      'https://feeds.bbci.co.uk/news/world/rss.xml',
      'https://www.theguardian.com/world/rss',
      'https://rss.nytimes.com/services/xml/rss/nyt/World.xml',
      'https://feeds.washingtonpost.com/rss/world',
      'https://feeds.skynews.com/feeds/rss/world.xml',
      'https://rss.dw.com/rdf/rss-en-world',
      'https://feeds.npr.org/1004/rss.xml',
      'https://www.cbsnews.com/latest/rss/world',
      { url: 'https://news.un.org/feed/subscribe/en/news/all/rss.xml', kind: 'primary' },
    ],
  },
  {
    key: 'technology',
    query: 'technology',
    perFeed: 12,
    cap: 130,
    floor: 25,
    feeds: [
      'https://www.theverge.com/rss/index.xml', // Atom
      'https://www.engadget.com/rss.xml',
      'https://feeds.arstechnica.com/arstechnica/index',
      'https://techcrunch.com/feed/',
      'https://www.wired.com/feed/rss',
      'https://feeds.bbci.co.uk/news/technology/rss.xml',
      'https://www.theguardian.com/technology/rss',
      'https://www.technologyreview.com/feed/',
      'https://www.zdnet.com/news/rss.xml', // Atom
      'https://www.cnet.com/rss/news/', // Atom
      'https://rss.nytimes.com/services/xml/rss/nyt/Technology.xml',
      'https://www.cnbc.com/id/19854910/device/rss/rss.html',
    ],
  },
  {
    key: 'business',
    query: 'business',
    perFeed: 14,
    cap: 120,
    floor: 20,
    feeds: [
      'https://feeds.bbci.co.uk/news/business/rss.xml',
      'https://www.cnbc.com/id/10001147/device/rss/rss.html',
      'https://www.theguardian.com/business/rss',
      'https://rss.nytimes.com/services/xml/rss/nyt/Business.xml',
      'https://www.ft.com/rss/home',
      'https://fortune.com/feed/',
      'https://feeds.npr.org/1006/rss.xml',
      'https://feeds.skynews.com/feeds/rss/business.xml',
      'https://www.investing.com/rss/news.rss',
      { url: 'https://www.ecb.europa.eu/rss/press.html', kind: 'primary' },
      { url: 'https://www.bankofengland.co.uk/rss/news', kind: 'primary' },
    ],
  },
  {
    key: 'health',
    query: 'health',
    perFeed: 12,
    cap: 110,
    floor: 15,
    feeds: [
      'https://feeds.bbci.co.uk/news/health/rss.xml',
      'https://rss.nytimes.com/services/xml/rss/nyt/Health.xml',
      'https://www.theguardian.com/society/health/rss',
      'https://www.cbsnews.com/latest/rss/health',
      'https://abcnews.go.com/abcnews/healthheadlines',
      'https://www.statnews.com/feed/',
      'https://kffhealthnews.org/feed/',
      'https://feeds.npr.org/1128/rss.xml',
      'https://www.sciencedaily.com/rss/top/health.xml',
      { url: 'https://tools.cdc.gov/api/v2/resources/media/316422.rss', kind: 'primary' },
      { url: 'https://www.fda.gov/about-fda/contact-fda/stay-informed/rss-feeds/press-releases/rss.xml', kind: 'primary' },
    ],
  },
  {
    key: 'science',
    query: 'science',
    perFeed: 12,
    cap: 110,
    floor: 15,
    feeds: [
      'https://feeds.bbci.co.uk/news/science_and_environment/rss.xml',
      'https://www.theguardian.com/science/rss',
      'https://rss.nytimes.com/services/xml/rss/nyt/Science.xml',
      'https://www.newscientist.com/feed/home/',
      'https://www.scientificamerican.com/platform/syndication/rss/',
      'https://feeds.npr.org/1007/rss.xml',
      'https://www.sciencedaily.com/rss/top/science.xml',
      'https://phys.org/rss-feed/',
      { url: 'https://www.nasa.gov/rss/dyn/breaking_news.rss', kind: 'primary' },
      { url: 'https://www.esa.int/rssfeed/Our_Activities/Space_Science', kind: 'primary' },
    ],
  },
];

const FETCH_TIMEOUT_MS = 18000;
const CONCURRENCY = 8;
const BING_PER_CATEGORY = 8;
const MAX_AGE_MS = 10 * 24 * 60 * 60 * 1000; // recent coverage, not an archive
const MAX_FUTURE_MS = 2 * 60 * 60 * 1000; // scheduled posts are not coverage yet
const RECENT_WINDOW_MS = 72 * 60 * 60 * 1000;
// Hard bar for a normal write. A healthy run collects several hundred
// items; these numbers only exist to catch outages, and one thin category
// is a warning, not a veto (see the header).
const MIN_TOTAL_ITEMS = 180;
const MIN_BREADTH_CATEGORIES = 5; // categories holding at least 8 items
const MIN_RECENT_ITEMS = 60;
const COLLAPSE_RATIO = 0.55; // versus a previous snapshot younger than 48h
const STALE_PREVIOUS_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_MIN_TOTAL = 80;

const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const BOT_UA = 'EvidenceDesk/1.0 (+https://github.com/andiPangeranm142/evidence-desk)';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchText(url, userAgent) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': userAgent, Accept: 'application/rss+xml, application/xml, text/xml' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      lastError = err;
      // One short retry for rate limits and transient network failures.
      // With dozens of feeds, a feed that is still down after that is
      // recorded as failed and the rest of the corpus carries the run.
      if (attempt === 0 && /429|503|abort|timeout|fetch failed/i.test(String(err && err.message))) {
        await sleep(4000);
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

async function mapPool(list, worker) {
  const results = new Array(list.length);
  let next = 0;
  async function run() {
    while (next < list.length) {
      const i = next;
      next += 1;
      results[i] = await worker(list[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, list.length) }, run));
  return results;
}

function decodeEntities(text) {
  return String(text || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function stripTags(text) {
  return decodeEntities(String(text || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

// Feed descriptions and content fields often carry more than the old
// 300-character cut, and cutting mid-word threw away the sentence that
// could settle stance. Keep up to 600 characters of the publisher feed
// text, trimmed at a sentence or word boundary. This is still a snippet,
// never the full article.
export function cleanSnippet(text, maxLength = 600) {
  const clean = stripTags(text);
  if (clean.length <= maxLength) return clean;
  const cut = clean.slice(0, maxLength);
  const sentenceEnd = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  if (sentenceEnd >= 300) return cut.slice(0, sentenceEnd + 1).trim();
  const wordEnd = cut.lastIndexOf(' ');
  return `${cut.slice(0, wordEnd > 300 ? wordEnd : maxLength).trim()}…`;
}

function richestSnippet(...values) {
  return values.map((value) => stripTags(value)).sort((a, b) => b.length - a.length)[0] || '';
}

function parseItems(xmlText) {
  const items = [];
  // RSS 2.0 <item> entries (attributes allowed, RDF feeds carry them).
  const itemRe = /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRe.exec(xmlText)) !== null) {
    const block = m[1];
    const get = (tag) => {
      const mm = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i'));
      return mm ? decodeEntities(mm[1]).trim() : '';
    };
    const title = stripTags(get('title'));
    const link = get('link');
    if (!title || !link) continue;
    items.push({
      title,
      link,
      published: get('pubDate') || get('dc:date') || get('date'),
      snippet: cleanSnippet(richestSnippet(get('description'), get('content:encoded'), get('content'))),
    });
  }
  if (items.length) return items;
  // Atom <entry> entries (The Verge, ZDNet, CNET): link in an href.
  const entryRe = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi;
  while ((m = entryRe.exec(xmlText)) !== null) {
    const block = m[1];
    const get = (tag) => {
      const mm = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i'));
      return mm ? decodeEntities(mm[1]).trim() : '';
    };
    const title = stripTags(get('title'));
    const linkTags = [...block.matchAll(/<link\s[^>]*>/gi)];
    let link = '';
    for (const tag of linkTags) {
      const href = tag[0].match(/href="([^"]+)"/i);
      if (!href) continue;
      const rel = tag[0].match(/rel="([^"]+)"/i);
      if (!rel || rel[1] === 'alternate') { link = decodeEntities(href[1]).trim(); break; }
      if (!link) link = decodeEntities(href[1]).trim();
    }
    if (!title || !link) continue;
    items.push({
      title,
      link,
      published: get('published') || get('updated'),
      snippet: cleanSnippet(richestSnippet(get('summary'), get('content'))),
    });
  }
  return items;
}

function bingDirectUrl(link) {
  try {
    const url = new URL(link);
    const direct = url.searchParams.get('url');
    return direct ? direct : link;
  } catch {
    return link;
  }
}

function bingUrl(query) {
  const q = new URLSearchParams({ q: query, format: 'rss', cc: 'us', setlang: 'en' });
  return `https://www.bing.com/news/search?${q.toString()}`;
}

function googleUrl(query) {
  const q = new URLSearchParams({ q: query, hl: 'en-US', gl: 'US', ceid: 'US:en' });
  return `https://news.google.com/rss/search?${q.toString()}`;
}

// One normalised, dated item, or null. Dates become ISO 8601 here, once,
// so every sort downstream compares real times instead of strings in
// five different feed formats.
function normalise(raw, categoryKey, now, { maxAgeMs = MAX_AGE_MS } = {}) {
  const time = Date.parse(raw.published || '');
  if (!Number.isFinite(time)) return null;
  if (time < now - maxAgeMs || time > now + MAX_FUTURE_MS) return null;
  const link = String(raw.link || '').trim();
  if (!/^https?:\/\//i.test(link) || !hostOf(link)) return null;
  const title = String(raw.title || '').replace(/\s+/g, ' ').trim();
  if (title.length < 12) return null;
  // Shopping and puzzle filler some feeds mix into their news stream is
  // not coverage a claim can be checked against.
  if (/\b(coupon|promo codes?|discount codes?|horoscope|wordle|connections hint|strands hint|best deals|gift guide)\b/i.test(title)) return null;
  return {
    title,
    link,
    published: new Date(time).toISOString(),
    snippet: cleanSnippet(raw.snippet || ''),
    source: raw.source || hostOf(link),
    source_kind: raw.source_kind === 'primary' ? 'primary' : 'news',
    category: categoryKey,
  };
}

function dedupeKey(item) {
  return normalizeUrl(item.link) || item.link;
}

function headlineKey(item) {
  return `${item.source}|${item.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;
}

/**
 * The quality guard as a pure function, so the tests can pin the cases
 * that hurt before: a degraded run refused, one thin category allowed
 * through as a warning, a collapse against a fresh snapshot refused,
 * and a week-old snapshot never freezing the corpus. Returns the refusal
 * reason, or an empty string to write.
 */
export function collectionRefusal({ total, breadth, recent, previousAge, previousTotal }) {
  if (total === 0) return 'no items collected from any feed';
  if (previousAge > STALE_PREVIOUS_MS) {
    // A week-old snapshot helps nobody; accept a smaller honest run.
    if (total < STALE_MIN_TOTAL || breadth < 4) {
      return `only ${total} items across ${breadth} categories, below even the stale-snapshot bar`;
    }
    return '';
  }
  if (total < MIN_TOTAL_ITEMS || breadth < MIN_BREADTH_CATEGORIES || recent < MIN_RECENT_ITEMS) {
    return `degraded collection (${total} items, ${breadth}/6 categories with 8+, ${recent} recent)`;
  }
  if (previousAge < 48 * 60 * 60 * 1000 && previousTotal > 0 && total < previousTotal * COLLAPSE_RATIO) {
    return `collection collapsed to ${total} items from ${previousTotal} in a fresh previous snapshot, which reads as a feed outage`;
  }
  return '';
}

async function main() {
  const outArg = process.argv.find((a, i) => process.argv[i - 1] === '--out');
  const outPath = outArg ? resolve(outArg) : DEFAULT_OUT;
  const now = Date.now();
  const tiers = new Set();
  const feedsFailed = [];
  let feedsOk = 0;
  const warnings = [];
  const carryOver = {};
  const seenLinks = new Set();
  const seenHeadlines = new Set();
  const byCategory = new Map(CATEGORIES.map((c) => [c.key, []]));

  function add(item) {
    if (!item) return false;
    const list = byCategory.get(item.category);
    const category = CATEGORIES.find((c) => c.key === item.category);
    if (list.length >= category.cap) return false;
    const lk = dedupeKey(item);
    const hk = headlineKey(item);
    if (seenLinks.has(lk) || seenHeadlines.has(hk)) return false;
    seenLinks.add(lk);
    seenHeadlines.add(hk);
    list.push(item);
    return true;
  }

  // Previous snapshot, for carry-over and the collapse check.
  let previous = null;
  try {
    previous = JSON.parse(readFileSync(DEFAULT_OUT, 'utf8'));
    if (!Array.isArray(previous.items)) previous = null;
  } catch { previous = null; }

  // Tier 1: every direct feed, in parallel, newest items first per feed
  // so one prolific outlet cannot crowd out the others.
  for (const category of CATEGORIES) {
    const perFeed = await mapPool(category.feeds, async (feed) => {
      const url = typeof feed === 'string' ? feed : feed.url;
      const kind = typeof feed === 'string' ? 'news' : (feed.kind || 'news');
      try {
        const xml = await fetchText(url, BROWSER_UA);
        const items = parseItems(xml)
          .map((raw) => normalise({ ...raw, source_kind: kind }, category.key, now))
          .filter(Boolean)
          .sort((a, b) => Date.parse(b.published) - Date.parse(a.published))
          .slice(0, category.perFeed);
        if (items.length === 0) throw new Error('no usable items');
        feedsOk += 1;
        return items;
      } catch (err) {
        feedsFailed.push({ feed: url, category: category.key, error: String(err.message || err).slice(0, 80) });
        console.warn(`[snapshot] feed failed (${category.key}): ${url} (${err.message})`);
        return [];
      }
    });
    // Round-robin across feeds: the newest from each outlet first, so a
    // category cap trims depth per outlet, never whole outlets.
    const longest = Math.max(0, ...perFeed.map((f) => f.length));
    for (let depth = 0; depth < longest; depth += 1) {
      for (const feedItems of perFeed) {
        if (feedItems[depth] && add(feedItems[depth])) tiers.add('direct');
      }
    }
  }

  // Tier 2: Bing merged in, a few fresh items per category. Bing is an
  // aggregator, so it can add outlets the direct list does not carry; it
  // never replaces them, and evergreen results are cut by a tight age bar.
  await mapPool(CATEGORIES, async (category) => {
    try {
      const xml = await fetchText(bingUrl(category.query), BROWSER_UA);
      const items = parseItems(xml)
        .map((raw) => normalise(
          { ...raw, link: bingDirectUrl(raw.link) },
          category.key, now, { maxAgeMs: 5 * 24 * 60 * 60 * 1000 },
        ))
        .filter((item) => item && hostOf(item.link) !== 'bing.com')
        .sort((a, b) => Date.parse(b.published) - Date.parse(a.published))
        .slice(0, BING_PER_CATEGORY);
      let added = 0;
      for (const item of items) if (add(item)) { added += 1; tiers.add('bing'); }
      if (added) console.log(`[snapshot] ${category.key}: +${added} from Bing`);
    } catch (err) {
      console.warn(`[snapshot] Bing failed for ${category.key}: ${err.message}`);
    }
  });

  // Tier 3: carry-over for a category below its floor. The items keep
  // their real dates and links; nothing is relabelled as fresh.
  for (const category of CATEGORIES) {
    const list = byCategory.get(category.key);
    if (list.length >= category.floor || !previous) continue;
    const candidates = previous.items
      .filter((i) => i.category === category.key)
      .map((i) => normalise(i, category.key, now))
      .filter(Boolean)
      .sort((a, b) => Date.parse(b.published) - Date.parse(a.published));
    let added = 0;
    for (const item of candidates) {
      if (list.length >= category.floor) break;
      if (add(item)) added += 1;
    }
    if (added) {
      carryOver[category.key] = added;
      tiers.add('carry-over');
      console.log(`[snapshot] ${category.key}: +${added} carried over from the previous snapshot`);
    }
  }

  // Tier 4: Google News, only for a category still below its floor.
  for (const category of CATEGORIES) {
    const list = byCategory.get(category.key);
    if (list.length >= category.floor) continue;
    try {
      const xml = await fetchText(googleUrl(category.query), BOT_UA);
      const items = parseItems(xml).map((raw) => {
        let title = raw.title;
        let source = '';
        if (title.includes(' - ')) {
          const idx = title.lastIndexOf(' - ');
          source = title.slice(idx + 3);
          title = title.slice(0, idx);
        }
        return normalise({ ...raw, title, source: source || undefined }, category.key, now);
      }).filter(Boolean);
      let added = 0;
      for (const item of items) {
        if (list.length >= category.floor) break;
        if (add(item)) { added += 1; tiers.add('google'); }
      }
      if (added) console.log(`[snapshot] ${category.key}: +${added} from Google News (last resort)`);
    } catch (err) {
      console.warn(`[snapshot] Google failed for ${category.key}: ${err.message}`);
    }
  }

  const counts = {};
  let items = [];
  for (const category of CATEGORIES) {
    const list = byCategory.get(category.key)
      .sort((a, b) => Date.parse(b.published) - Date.parse(a.published));
    counts[category.key] = list.length;
    if (list.length < category.floor) {
      warnings.push(`${category.key} holds ${list.length} items, below its floor of ${category.floor}`);
    }
    items = items.concat(list);
    console.log(`[snapshot] ${category.key}: ${list.length} items, ${outletCount(list)} outlets`);
  }

  const breadth = Object.values(counts).filter((n) => n >= 8).length;
  const recent = items.filter((i) => Date.parse(i.published) >= now - RECENT_WINDOW_MS).length;
  const previousAge = previous ? now - (Date.parse(previous.generated_at || '') || 0) : Infinity;
  const previousTotal = previous ? previous.items.length : 0;

  const refusal = collectionRefusal({
    total: items.length, breadth, recent, previousAge, previousTotal,
  });
  if (refusal) {
    console.error(`[snapshot] Refusing to write: ${refusal}. Keeping the previous snapshot.`);
    process.exit(1);
  }

  const clustered = clusterItems(items);
  const multiOutlet = clustered.clusters.filter((c) => c.outlets.length >= 2);
  const snapshot = {
    generated_at: new Date(now).toISOString(),
    sources: [...tiers].sort(),
    categories: counts,
    quality: {
      outlets: outletCount(clustered.items),
      stories_multi_outlet: multiOutlet.length,
      primary_items: clustered.items.filter((i) => i.source_kind === 'primary').length,
      primary_outlets: new Set(clustered.items.filter((i) => i.source_kind === 'primary').map((i) => i.source)).size,
      stories_total: clustered.clusters.length,
      recent_72h: recent,
      feeds_ok: feedsOk,
      feeds_failed: feedsFailed,
      carry_over: carryOver,
      warnings,
    },
    clusters: clustered.clusters,
    items: clustered.items,
  };
  writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
  console.log(`[snapshot] Wrote ${clustered.items.length} items, ${snapshot.quality.outlets} outlets, `
    + `${multiOutlet.length} stories covered by 2+ outlets, ${feedsOk} feeds ok, `
    + `${feedsFailed.length} failed, to ${outPath}`);
  for (const w of warnings) console.warn(`[snapshot] warning: ${w}`);
}

// Run only when invoked directly, so the tests can import the guard.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[snapshot] Fatal: ${err.message}`);
    process.exit(1);
  });
}
