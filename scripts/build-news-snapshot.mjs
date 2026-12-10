#!/usr/bin/env node
/**
 * Build data/news-snapshot.json from public news RSS feeds.
 *
 * Three tiers, in order — every tier must yield direct publisher links,
 * because the site links to them from the ticker and from verdict evidence:
 *   1. Bing News RSS (aggregates many outlets; real publisher URLs).
 *   2. Direct publisher feeds (DIRECT_FEEDS below) — the reliable tier.
 *   3. Google News RSS, last resort only: its links are obfuscated
 *      news.google.com redirects that do not reliably reach the publisher
 *      (verified 5 Dec 2026: the redirect shows a warning, then a blank
 *      page, in a real browser).
 * The script writes the snapshot only when the collection clears a quality
 * bar (see MIN_* below), so a degraded run never overwrites a good snapshot
 * with a thin or stale one.
 *
 * Incident 24 Nov 2026: one scheduled run wrote only 10 stale health items
 * (Google feed down, Bing returned evergreen articles); the old "at least
 * one item" guard let it through. The quality bar below prevents that.
 *
 * Incident 5 Dec 2026: Bing returned an HTML page (zero <item> elements)
 * for 4 of 5 categories, so 47 of 57 snapshot links were obfuscated Google
 * redirects. Direct publisher feeds were added as tier 2 the same day.
 *
 * No dependencies. Run: node scripts/build-news-snapshot.mjs [--out PATH]
 */

import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OUT = resolve(ROOT, 'data', 'news-snapshot.json');

const CATEGORIES = [
  { key: 'world', query: 'world news' },
  { key: 'technology', query: 'technology' },
  { key: 'business', query: 'business' },
  { key: 'health', query: 'health' },
  { key: 'science', query: 'science' },
];
// Direct publisher feeds per category. Every URL below was verified
// 5 Dec 2026 to return RSS 2.0 (or Atom, for The Verge) with direct
// article links. Per-feed cap in fetchDirectFeeds is 6, so a category
// mixes at least two outlets; a second pass tops up to MAX_PER_CATEGORY
// from any feed's remaining items.
const DIRECT_FEEDS = {
  world: [
    'https://feeds.bbci.co.uk/news/world/rss.xml',
    'https://www.theguardian.com/world/rss',
    'https://www.aljazeera.com/xml/rss/all.xml',
  ],
  technology: [
    'https://www.theverge.com/rss/index.xml', // Atom
    'https://www.engadget.com/rss.xml',
    'https://feeds.arstechnica.com/arstechnica/index',
  ],
  business: [
    'https://feeds.bbci.co.uk/news/business/rss.xml',
    'https://www.cnbc.com/id/10001147/device/rss/rss.html',
    'https://www.marketwatch.com/rss/topstories',
  ],
  health: [
    'https://www.sciencedaily.com/rss/top/health.xml',
  ],
  science: [
    'https://www.sciencedaily.com/rss/top/science.xml',
    'https://phys.org/rss-feed/',
    'https://www.nasa.gov/rss/dyn/breaking_news.rss',
  ],
};
const MAX_PER_CATEGORY = 12;
const FETCH_TIMEOUT_MS = 20000;
const RETRY_BACKOFF_MS = [10000, 25000];
// Quality bar for overwriting the live snapshot: a healthy run collects
// ~50-60 items across all 5 categories, mostly from the last day. A run
// below this bar is a degraded fetch, not real news — keep the old snapshot.
const MIN_TOTAL_ITEMS = 30;
const MIN_NONEMPTY_CATEGORIES = 3;
const MIN_RECENT_ITEMS = 5; // published within RECENT_WINDOW_MS
const RECENT_WINDOW_MS = 72 * 60 * 60 * 1000;
// Drop items older than 30 days: Bing sometimes returns evergreen articles
// (e.g. 2022-2023 items seen in the 10 Dec 2026 audit), which do not belong
// in a recent-coverage snapshot. Items with a missing or unparseable date
// are kept; only a provably old date is dropped.
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const BOT_UA = 'EvidenceDesk/1.0 (+https://github.com/andiPangeranm142/evidence-desk)';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchText(url, userAgent) {
  for (const wait of [...RETRY_BACKOFF_MS, null]) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': userAgent, Accept: 'application/rss+xml, application/xml, text/xml' },
      });
      if (res.status === 429 || res.status === 503) {
        if (wait !== null) {
          await sleep(wait);
          continue;
        }
        throw new Error(`HTTP ${res.status}`);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      if (wait !== null && /429|503|abort|timeout/i.test(String(err && err.message))) {
        await sleep(wait);
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error('unreachable');
}

function decodeEntities(text) {
  return String(text || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function stripTags(text) {
  return decodeEntities(String(text || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function parseItems(xmlText) {
  const items = [];
  // RSS 2.0 <item> entries.
  const itemRe = /<item>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRe.exec(xmlText)) !== null) {
    const block = m[1];
    const get = (tag) => {
      const mm = block.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i'));
      return mm ? decodeEntities(mm[1]).trim() : '';
    };
    const title = get('title');
    const link = get('link');
    if (!title || !link) continue;
    items.push({
      title,
      link,
      published: get('pubDate'),
      snippet: stripTags(get('description')).slice(0, 280),
    });
  }
  if (items.length) return items;
  // Atom <entry> entries (e.g. The Verge): link lives in an href attribute.
  const entryRe = /<entry>([\s\S]*?)<\/entry>/gi;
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
      snippet: stripTags(get('summary') || get('content')).slice(0, 280),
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

function hostOf(link) {
  try {
    return new URL(link).hostname.replace(/^www\./, '');
  } catch {
    return '';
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

// Tier 2: direct publisher feeds. Up to 6 items per feed (mix outlets),
// then top up to MAX_PER_CATEGORY from any feed's remaining items.
async function fetchDirectFeeds(category) {
  const feeds = DIRECT_FEEDS[category.key] || [];
  const collected = [];
  const extras = [];
  const seen = new Set();
  for (const url of feeds) {
    if (collected.length >= MAX_PER_CATEGORY && extras.length === 0) break;
    try {
      const xml = await fetchText(url, BROWSER_UA);
      const items = parseItems(xml)
        .map((it) => ({
          ...it,
          link: it.link,
          source: hostOf(it.link),
          category: category.key,
        }))
        .filter((it) => it.title && it.link && !seen.has(it.link));
      let taken = 0;
      for (const it of items) {
        seen.add(it.link);
        if (taken < 6 && collected.length < MAX_PER_CATEGORY) {
          collected.push(it);
          taken += 1;
        } else {
          extras.push(it);
        }
      }
    } catch (err) {
      console.warn(`[snapshot] Direct feed failed for ${category.key}: ${url} (${err.message})`);
    }
  }
  for (const it of extras) {
    if (collected.length >= MAX_PER_CATEGORY) break;
    collected.push(it);
  }
  return collected.slice(0, MAX_PER_CATEGORY);
}

async function fetchCategory(category) {
  // Tier 1 — Bing News RSS first: real publisher URLs.
  try {
    const xml = await fetchText(bingUrl(category.query), BROWSER_UA);
    const items = parseItems(xml);
    if (items.length) {
      return {
        source: 'bing',
        items: items.slice(0, MAX_PER_CATEGORY).map((it) => ({
          ...it,
          link: bingDirectUrl(it.link),
          source: hostOf(bingDirectUrl(it.link)),
          category: category.key,
        })),
      };
    }
  } catch (err) {
    console.warn(`[snapshot] Bing failed for ${category.key}: ${err.message}`);
  }
  // Tier 2 — direct publisher feeds.
  const direct = await fetchDirectFeeds(category);
  if (direct.length) {
    return { source: 'direct', items: direct };
  }
  // Tier 3 — Google News fallback (obfuscated links; last resort only).
  const xml = await fetchText(googleUrl(category.query), BOT_UA);
  const items = parseItems(xml);
  return {
    source: 'google',
    items: items.slice(0, MAX_PER_CATEGORY).map((it) => {
      let title = it.title;
      let source = '';
      if (title.includes(' - ')) {
        const idx = title.lastIndexOf(' - ');
        source = title.slice(idx + 3);
        title = title.slice(0, idx);
      }
      return { ...it, title, source: source || hostOf(it.link), category: category.key };
    }),
  };
}

async function main() {
  const outArg = process.argv.find((a, i) => process.argv[i - 1] === '--out');
  const outPath = outArg ? resolve(outArg) : DEFAULT_OUT;
  const items = [];
  const sources = new Set();
  const counts = {};
  const seen = new Set();

  for (const category of CATEGORIES) {
    try {
      const { source, items: found } = await fetchCategory(category);
      sources.add(source);
      let added = 0;
      for (const item of found) {
        if (seen.has(item.link)) continue;
        const t = Date.parse(item.published || '');
        if (Number.isFinite(t) && t < Date.now() - MAX_AGE_MS) continue;
        seen.add(item.link);
        items.push(item);
        added += 1;
      }
      counts[category.key] = added;
      console.log(`[snapshot] ${category.key}: ${added} items (${source})`);
    } catch (err) {
      counts[category.key] = 0;
      console.warn(`[snapshot] ${category.key}: failed (${err.message})`);
    }
  }

  if (items.length === 0) {
    console.error('[snapshot] No items collected from any category; keeping the previous snapshot.');
    process.exit(1);
  }

  // Quality bar: refuse to overwrite a good snapshot with a degraded one.
  const nonemptyCategories = Object.values(counts).filter((n) => n > 0).length;
  const cutoff = Date.now() - RECENT_WINDOW_MS;
  const recentItems = items.filter((it) => {
    const t = Date.parse(it.published || '');
    return Number.isFinite(t) && t >= cutoff;
  }).length;
  if (items.length < MIN_TOTAL_ITEMS || nonemptyCategories < MIN_NONEMPTY_CATEGORIES || recentItems < MIN_RECENT_ITEMS) {
    console.error(
      `[snapshot] Degraded collection (${items.length} items, ${nonemptyCategories}/5 categories, ${recentItems} recent); keeping the previous snapshot.`,
    );
    process.exit(1);
  }

  const snapshot = {
    generated_at: new Date().toISOString(),
    sources: [...sources].sort(),
    categories: counts,
    items,
  };
  writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
  console.log(`[snapshot] Wrote ${items.length} items to ${outPath}`);
}

main().catch((err) => {
  console.error(`[snapshot] Fatal: ${err.message}`);
  process.exit(1);
});
