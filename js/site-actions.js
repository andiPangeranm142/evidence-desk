/**
 * Site actions for Evidence Desk (spec section 1.2: capabilities owned by
 * the site and registered with the browser runtime).
 *
 * All actions are reads over the same-origin news snapshot
 * (data/news-snapshot.json), rebuilt on a six-hour schedule by a GitHub
 * Action from public news RSS feeds (scheduled runs can start late, so
 * the snapshot carries its own generated_at and the page shows it).
 * Nothing leaves the browser except the fetch of that same-origin file.
 *
 * Search itself lives in js/coverage.js, shared with the page's no-key
 * evidence explorer and the offline tests, so what a visitor sees
 * without a key is exactly what the agents search with one.
 */

import { hostOf, searchItems } from './coverage.js';
import { buildEvidenceGraph, validateCitations } from './evidence-lab.js';

/**
 * Build the site-action catalog.
 * @param {object} opts - { snapshotUrl }
 * @returns {Array} action entries for AgentEngine
 */
export function createSiteActions({ snapshotUrl }) {
  let cached = null;
  let cachedAt = 0;
  const CACHE_MS = 5 * 60 * 1000;

  async function loadSnapshot() {
    const now = Date.now();
    if (cached && now - cachedAt < CACHE_MS) return cached;
    const res = await fetch(snapshotUrl, { headers: { Accept: 'application/json' } });
    if (!res.ok) {
      throw new Error(`News snapshot unavailable (HTTP ${res.status}).`);
    }
    const data = await res.json();
    if (!data || !Array.isArray(data.items)) {
      throw new Error('News snapshot has an unexpected shape.');
    }
    cached = data;
    cachedAt = now;
    return data;
  }

  return [
    {
      name: 'search_news_snapshot',
      description:
        'Search the site\'s recent news coverage snapshot for items matching a short keyword query. ' +
        'Returns matching headlines with source, published date, link, and the detected story each item ' +
        'belongs to when several outlets covered the same event. Use several different queries to cover ' +
        'different angles of a claim. An empty result means the snapshot holds no matching coverage.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Short keyword query, 2-5 words (for example "central bank rates").',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 12,
            description: 'Maximum items to return (default 8).',
          },
        },
        required: ['query'],
      },
      effect: 'read',
      async handler({ query, limit = 8 }) {
        const snapshot = await loadSnapshot();
        const clusters = new Map((snapshot.clusters || []).map((c) => [c.id, c]));
        const results = searchItems(snapshot.items, query, { limit: Math.min(limit, 12) })
          .map(({ item }) => {
            const story = item.cluster_id ? clusters.get(item.cluster_id) : null;
            return {
              title: item.title,
              source: item.source || hostOf(item.link),
              published: item.published,
              category: item.category,
              source_kind: item.source_kind === 'primary' ? 'primary' : 'news',
              link: item.link,
              snippet: (item.snippet || '').slice(0, 240),
              story_id: item.cluster_id || null,
              story_outlets: story ? story.outlets.length : 1,
            };
          });
        return {
          ok: true,
          query,
          snapshot_generated_at: snapshot.generated_at,
          total_in_snapshot: snapshot.items.length,
          returned: results.length,
          results,
        };
      },
    },
    {
      name: 'get_snapshot_info',
      description:
        'Describe the news snapshot: when it was generated, how many items and outlets it holds, which categories it covers, and how many stories were covered by more than one outlet.',
      parameters: { type: 'object', properties: {} },
      effect: 'read',
      async handler() {
        const snapshot = await loadSnapshot();
        const quality = snapshot.quality || {};
        return {
          ok: true,
          generated_at: snapshot.generated_at,
          total_items: snapshot.items.length,
          outlets: quality.outlets
            || new Set(snapshot.items.map((i) => i.source || hostOf(i.link)).filter(Boolean)).size,
          categories: snapshot.categories || {},
          stories_covered_by_2plus_outlets: quality.stories_multi_outlet
            ?? (snapshot.clusters || []).filter((c) => (c.outlets || []).length >= 2).length,
          sources: snapshot.sources || [],
          primary_items: quality.primary_items
            ?? snapshot.items.filter((i) => i.source_kind === 'primary').length,
          primary_outlets: quality.primary_outlets
            ?? new Set(snapshot.items.filter((i) => i.source_kind === 'primary').map((i) => i.source)).size,
          note: 'The snapshot holds recent headlines and snippets (title, source, date, link, snippet), at most ten days old, rebuilt on a six-hour schedule from public RSS feeds. Items with source_kind primary come from the issuing institution own feed; the snippet is still not the full document. Scheduled runs can start late; generated_at is the honest freshness.',
        };
      },
    },

    {
      name: 'analyze_claim_evidence',
      description:
        'Break a claim into checkable subclaims and return real snapshot evidence spans, lexical stance signals, and the domain and story independence graph. This is evidence inspection, not a verdict.',
      parameters: {
        type: 'object',
        properties: {
          claim: { type: 'string', description: 'The claim to decompose and inspect.' },
        },
        required: ['claim'],
      },
      effect: 'read',
      async handler({ claim }) {
        const snapshot = await loadSnapshot();
        return { ok: true, ...buildEvidenceGraph(snapshot, String(claim || '').slice(0, 4000)) };
      },
    },
    {
      name: 'validate_citations',
      description:
        'Citation firewall for other agentic websites: check proposed citations against this desk public news snapshot, return canonical accepted citations, explain rejected citations, and count independent domains by stance. It proves citation existence in the snapshot, not claim truth.',
      parameters: {
        type: 'object',
        properties: {
          citations: {
            type: 'array',
            maxItems: 50,
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                link: { type: 'string' },
                supports: { type: 'string', enum: ['supports', 'refutes', 'context'] },
              },
              additionalProperties: false,
            },
          },
        },
        required: ['citations'],
      },
      effect: 'read',
      async handler({ citations }) {
        const snapshot = await loadSnapshot();
        return validateCitations(citations, snapshot);
      },
    },
  ];
}
