#!/usr/bin/env node
/**
 * Measured retrieval and grounding quality for the current snapshot.
 *
 * Method, and its limits, stated plainly:
 *
 * - Corpus shape: counted directly from data/news-snapshot.json.
 * - Example claims: the claims the page would offer right now are run
 *   back through the agents' search. Covered examples are derived from
 *   detected stories, so finding them again is a regression check, not a
 *   semantic triumph. It is reported because the static examples this
 *   replaced scored zero on the same check.
 * - Cross-outlet retrieval: for every item in a story covered by 2+
 *   outlets, the item's own headline is the query, the item itself is
 *   removed from the results, and the check is whether another outlet's
 *   coverage of the same detected story appears in the top 8. This is
 *   the closest offline proxy for "a claim phrased like one outlet's
 *   headline finds the independent coverage". Read it as an upper bound,
 *   not an independent semantic score: clustering and search share the
 *   same tokeniser, so a story the clusterer could see is a story search
 *   can usually see too. Same-story coverage whose headlines share almost
 *   no words is invisible to both and to this number.
 * - Out-of-coverage: fixed claims about places and events the snapshot
 *   should not hold. Any hit is noise the desk would have shown.
 * - Grounding: citations are fabricated in the ways models fabricate
 *   them (invented link and headline, real headline on the wrong outlet,
 *   plausible wire copy) alongside real citations with tracking
 *   parameters and a mistyped link. Kept and dropped are counted.
 *
 * What this does not measure: whether a model's verdict is right. That
 * needs labelled claims and model runs, and no number here should be
 * read as verdict accuracy.
 *
 * Run: node scripts/eval-coverage.mjs [--snapshot PATH]
 */

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exampleClaims, groundVerdict, searchItems } from '../js/coverage.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const arg = process.argv.find((a, i) => process.argv[i - 1] === '--snapshot');
const snapshot = JSON.parse(readFileSync(arg ? resolve(arg) : join(ROOT, 'data/news-snapshot.json'), 'utf8'));
const items = snapshot.items;
const clusters = snapshot.clusters || [];
const multi = clusters.filter((c) => (c.outlets || []).length >= 2);
const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : 'n/a');

console.log(`Snapshot ${snapshot.generated_at}`);
console.log(`Corpus: ${items.length} items, ${snapshot.quality?.outlets ?? new Set(items.map((i) => i.source)).size} outlets, `
  + `categories ${Object.entries(snapshot.categories || {}).map(([k, v]) => `${k} ${v}`).join(', ')}`);
const inMulti = items.filter((i) => multi.some((c) => c.id === i.cluster_id)).length;
console.log(`Stories: ${clusters.length} detected, ${multi.length} covered by 2+ outlets, `
  + `${inMulti} items (${pct(inMulti, items.length)}) inside a multi-outlet story, `
  + `widest ${Math.max(0, ...multi.map((c) => c.outlets.length))} outlets`);
if (snapshot.quality) {
  console.log(`Feeds: ${snapshot.quality.feeds_ok} ok, ${(snapshot.quality.feeds_failed || []).length} failed`
    + `${(snapshot.quality.warnings || []).length ? `, warnings: ${snapshot.quality.warnings.join('; ')}` : ''}`);
}

// --- Example claims, and the static list they replaced.
const examples = exampleClaims(snapshot, { max: 4 });
const covered = examples.filter((e) => e.kind === 'covered');
const found = covered.filter((e) => searchItems(items, e.claim, { limit: 12 })
  .some((h) => h.item.cluster_id === e.clusterId));
console.log(`\nExamples offered now: ${covered.length} covered, ${found.length}/${covered.length} find their story in the top 12`);
for (const e of examples) console.log(`  [${e.kind}, ${e.outlets} outlets] ${e.claim}`);
const OLD_STATIC = [
  'A major earthquake struck Indonesia this week.',
  'A central bank raised interest rates this week.',
  'Scientists announced a breakthrough in fusion energy.',
  'A new COVID variant is spreading rapidly.',
];
console.log('The old static examples on this snapshot (matching items, widest story):');
for (const claim of OLD_STATIC) {
  const hits = searchItems(items, claim, { limit: 12 });
  const widest = Math.max(0, ...hits.map((h) => (clusters.find((c) => c.id === h.item.cluster_id)?.outlets.length || 1)));
  console.log(`  ${hits.length} items, widest ${widest} outlets: ${claim}`);
}

// --- Cross-outlet retrieval.
let trials = 0;
let hit8 = 0;
let hit3 = 0;
let outletsFound = 0;
for (const cluster of multi) {
  const members = items.filter((i) => i.cluster_id === cluster.id);
  for (const member of members) {
    trials += 1;
    const results = searchItems(items, member.title, { limit: 12 })
      .map((h) => h.item)
      .filter((i) => i.link !== member.link);
    const sameStory = (i) => i.cluster_id === cluster.id && i.source !== member.source;
    if (results.slice(0, 8).some(sameStory)) hit8 += 1;
    if (results.slice(0, 3).some(sameStory)) hit3 += 1;
    outletsFound += new Set(results.slice(0, 8).filter(sameStory).map((i) => i.source)).size;
  }
}
console.log(`\nCross-outlet retrieval (${trials} headline queries from multi-outlet stories, own item removed):`);
console.log(`  another outlet on the same story in the top 8: ${hit8}/${trials} (${pct(hit8, trials)})`);
console.log(`  in the top 3: ${hit3}/${trials} (${pct(hit3, trials)})`);
console.log(`  mean independent outlets on the story in the top 8: ${trials ? (outletsFound / trials).toFixed(2) : 'n/a'}`);

// --- Out of coverage.
const OUTSIDE = [
  'The lighthouse keeper on the Faroe Islands retired after forty years of service.',
  'A chess club in Ulaanbaatar won the Mongolian national team championship.',
  'The municipal archive of Valparaiso digitised its nineteenth century harbour ledgers.',
  'Beekeepers in the Azores reported a record acacia honey harvest this season.',
  'The narrow gauge railway in the Carpathians reopened its mountain tunnel to passengers.',
  'A pottery cooperative in Oaxaca opened a kiln powered entirely by geothermal steam.',
  'The village of Gruyeres unveiled a statue honouring its oldest cheesemaker.',
  'Ferry services between the Shetland Islands were suspended for harbour dredging.',
];
const empty = OUTSIDE.filter((c) => searchItems(items, c).length === 0);
console.log(`\nOut-of-coverage claims returning nothing: ${empty.length}/${OUTSIDE.length}`);
for (const c of OUTSIDE.filter((x) => !empty.includes(x))) {
  console.log(`  noise (${searchItems(items, c).length} items): ${c}`);
}

// --- Grounding.
const real = items.slice(0, 6);
const citations = [
  ...real.slice(0, 3).map((i) => ({ title: i.title, link: i.link, supports: 'supports', note: '', expect: 'keep' })),
  { title: real[3].title, link: `${real[3].link}${real[3].link.includes('?') ? '&' : '?'}utm_source=chat&at_medium=RSS`, supports: 'supports', note: '', expect: 'keep' },
  { title: real[4].title, link: real[4].link.replace(/.$/, 'x'), supports: 'supports', note: '', expect: 'keep' },
  { title: 'Officials confirm the announcement in a joint statement', link: 'https://apnews.example/article/joint-statement-123', supports: 'supports', note: '', expect: 'drop' },
  { title: 'Markets and leaders react to the historic agreement', link: 'https://reuters.example/world/reaction-456', supports: 'supports', note: '', expect: 'drop' },
  { title: real[5].title, link: 'https://somewhere-else.example/copied', supports: 'supports', note: '', expect: 'drop' },
  { title: 'Exclusive: internal documents reveal the full timeline', link: 'https://investigations.example/exclusive-timeline', supports: 'supports', note: '', expect: 'drop' },
  { title: '', link: '', supports: 'supports', note: 'A source said so.', expect: 'drop' },
];
let correct = 0;
for (const c of citations) {
  const g = groundVerdict(
    { verdict: 'supported', confidence: 0.9, summary: 's', evidence: [c] },
    { items, snapshotGeneratedAt: snapshot.generated_at },
  );
  const kept = g.evidence.length === 1;
  if (kept === (c.expect === 'keep')) correct += 1;
  else console.log(`  grounding miss: expected ${c.expect}, got ${kept ? 'keep' : 'drop'}: ${c.title.slice(0, 70)}`);
}
console.log(`\nGrounding: ${correct}/${citations.length} citations handled as expected `
  + `(${citations.filter((c) => c.expect === 'keep').length} real incl. tracking parameters and a mistyped link, `
  + `${citations.filter((c) => c.expect === 'drop').length} fabricated)`);
console.log('\nCaveat: clustering and search share a tokeniser, so cross-outlet retrieval is an upper bound. Coverage whose headlines share almost no words is invisible to both.');
console.log('Not measured here: verdict accuracy. That needs labelled claims and model runs.');
