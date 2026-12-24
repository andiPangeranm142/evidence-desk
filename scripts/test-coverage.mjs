#!/usr/bin/env node
/**
 * Offline tests for js/coverage.js: clustering, search relevance,
 * snapshot-derived examples, and grounding enforcement, including the
 * invented-citation cases a trust product has to survive.
 *
 * Fixture tests pin the behaviour; the last section runs the same checks
 * against the real committed snapshot, whatever day it is from.
 * Measured quality numbers live in scripts/eval-coverage.mjs.
 *
 * Run: node scripts/test-coverage.mjs
 */

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clusterItems, evidenceStrength, exampleClaims, exploreClaim,
  groundVerdict, matchCitation, normalizeUrl, searchItems, stem, tokenize,
} from '../js/coverage.js';
import { cleanSnippet, collectionRefusal } from './build-news-snapshot.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed += 1; console.log(`  ok - ${name}`); }
  else { failed += 1; console.log(`  FAIL - ${name}${detail ? ` (${detail})` : ''}`); }
}

const DAY = '2026-12-11T12:00:00.000Z';
function item(title, source, extra = {}) {
  return {
    title,
    link: `https://${source}/story/${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48)}`,
    published: DAY,
    snippet: '',
    source,
    category: 'top',
    ...extra,
  };
}

// Filler so inverse document frequency behaves like a real corpus:
// clustering thresholds are corpus-relative by design.
const filler = Array.from({ length: 90 }, (_, i) => item(
  `Council briefing number ${i} covers zoning topic${i} and budget line${i}`,
  `filler${i % 9}.example`,
));

console.log('\n[1] tokenising and stemming');
check('attacks and attack stem together', stem('attacks') === stem('attack'));
check('killing and killed stem together', stem('killing') === stem('killed'));
check('numbers survive', tokenize('Ban starts in May 2027 for under-16s').includes('2027'));
check('negation is not read as won', !tokenize("what won't change").includes('won'));
check('diacritics fold', tokenize('Café naïve').join(',') === 'cafe,naive');

console.log('\n[2] story clustering');
const corpus = [
  ...filler,
  item('Trump says Putin agreed to holiday ceasefire in Ukraine', 'abc.example',
    { snippet: 'A prisoner swap was also announced.' }),
  item('Trump and Putin agree to Ukraine war holiday ceasefires and major prisoner swap', 'ind.example'),
  item('Trump announces holiday ceasefire, prisoner exchange between Russia, Ukraine', 'hill.example'),
  item('Senate advances bill to avoid government shutdown', 'cbs.example'),
  item('Senate clears key hurdle to avert government shutdown', 'axios.example'),
  // A live blog mentioning both stories must not chain them together.
  item('Senate advances shutdown bill; Trump and Putin discuss Ukraine ceasefire – politics live', 'guardian.example'),
  item('Local bakery wins regional sourdough prize', 'local.example'),
];
const { items: clustered, clusters } = clusterItems(corpus);
const bySource = (src) => clustered.filter((i) => i.source === src);
const ceasefire = bySource('abc.example')[0];
check('same story from three outlets clusters',
  ceasefire.cluster_id
  && bySource('ind.example')[0].cluster_id === ceasefire.cluster_id
  && bySource('hill.example')[0].cluster_id === ceasefire.cluster_id);
check('shutdown story is its own cluster',
  bySource('cbs.example')[0].cluster_id
  && bySource('cbs.example')[0].cluster_id === bySource('axios.example')[0].cluster_id
  && bySource('cbs.example')[0].cluster_id !== ceasefire.cluster_id);
check('live blog never clusters', bySource('guardian.example')[0].cluster_id === null);
check('singleton stays a singleton', bySource('local.example')[0].cluster_id === null);
check('cluster summary counts outlets',
  clusters.find((c) => c.id === ceasefire.cluster_id)?.outlets.length === 3);
check('old coverage does not cluster with new',
  clusterItems([
    ...filler,
    item('Trump says Putin agreed to holiday ceasefire in Ukraine', 'a.example'),
    item('Trump says Putin agreed to holiday ceasefire in Ukraine', 'b.example',
      { published: '2026-11-20T12:00:00.000Z', link: 'https://b.example/old' }),
  ]).items.filter((i) => i.cluster_id).length === 0);

console.log('\n[3] search relevance floor');
check('claim finds its story',
  searchItems(clustered, 'Putin agreed to a holiday ceasefire in Ukraine').length >= 3);
check('one shared common word is not a match',
  searchItems(clustered, 'The lighthouse keeper retired after forty years of Ukraine service').length === 0);
check('out-of-coverage claim returns nothing',
  searchItems(clustered, 'Beekeepers in the Azores reported a record acacia honey harvest').length === 0);
check('single keyword still works for agents',
  searchItems(clustered, 'ceasefire').length >= 3);
check('stemming carries a query', searchItems(clustered, 'ceasefires Ukraine').length >= 2);
check('empty query returns nothing', searchItems(clustered, 'the and of').length === 0);

console.log('\n[4] grounding enforcement');
const real = bySource('abc.example')[0];
const real2 = bySource('hill.example')[0];
const pool = clustered;
check('exact link matches', matchCitation({ title: real.title, link: real.link }, pool)?.how === 'link');
check('tracking parameters do not break a link',
  matchCitation({ title: 'anything', link: `${real.link}?at_medium=RSS&utm_source=x` }, pool)?.item.link === real.link);
check('http and www variants match',
  normalizeUrl('http://www.abc.example/a/') === normalizeUrl('https://abc.example/a'));
check('garbled link rescued by exact headline',
  matchCitation({ title: real.title, link: 'https://abc.example/story/trump-says-putin-agred' }, pool)?.how === 'headline');
check('invented citation rejected',
  matchCitation({ title: 'Ukraine ceasefire signed in Geneva ceremony', link: 'https://reuters.example/world/ceasefire-geneva' }, pool) === null);
check('real headline on the wrong outlet rejected',
  matchCitation({ title: real.title, link: 'https://totally-different.example/x' }, pool) === null);
check('citation without title or link rejected', matchCitation({ note: 'trust me' }, pool) === null);

const grounded = groundVerdict({
  verdict: 'supported',
  confidence: 0.95,
  summary: 'Three outlets agree.',
  evidence: [
    { title: real.title, source: real.source, published: real.published, link: real.link, supports: 'supports', note: 'Direct report.' },
    { title: real2.title, source: real2.source, published: real2.published, link: real2.link, supports: 'supports', note: 'Agrees.' },
    { title: 'Ceasefire monitors deploy to the front line', source: 'wire.example', published: DAY, link: 'https://wire.example/monitors', supports: 'supports', note: 'Invented.' },
    { title: real.title, source: real.source, published: real.published, link: real.link, supports: 'supports', note: 'Duplicate.' },
  ],
  what_would_change_verdict: '', limitations: '',
}, { items: pool, snapshotGeneratedAt: DAY });
check('invented citation removed, duplicate collapsed', grounded.evidence.length === 2);
check('removed citation is reported', grounded.droppedCitations.length === 1
  && grounded.groundingNotes.some((n) => n.includes('removed')));
check('verdict survives on real evidence', grounded.verdict === 'supported');
check('model confidence kept separate and labelled by the card', grounded.modelConfidence === 0.95);
check('strength comes from outlets, not the model',
  grounded.strength.outlets === 2 && grounded.strength.score < 95,
  `score ${grounded.strength.score}`);
check('snapshot date carried onto the card', grounded.snapshotGeneratedAt === DAY);
check('evidence fields are the snapshot\u2019s own',
  grounded.evidence[0].title === real.title && grounded.evidence[0].link === real.link);

const fabricated = groundVerdict({
  verdict: 'supported', confidence: 0.99, summary: 'Trust me.',
  evidence: [
    { title: 'Ceasefire monitors deploy', link: 'https://wire.example/a', supports: 'supports' },
    { title: 'Markets rally on peace deal', link: 'https://wire.example/b', supports: 'supports' },
  ],
}, { items: pool, snapshotGeneratedAt: DAY });
check('all-invented verdict downgraded to unverifiable', fabricated.verdict === 'unverifiable');
check('downgrade reason is stated', fabricated.groundingNotes[0].includes('downgraded'));
check('no evidence, no strength', fabricated.strength.score === 0);

const backwards = groundVerdict({
  verdict: 'supported', confidence: 0.8, summary: 'Supported, allegedly.',
  evidence: [{ title: real.title, link: real.link, supports: 'refutes', note: '' }],
}, { items: pool, snapshotGeneratedAt: DAY });
check('supported with no supporting source downgraded', backwards.verdict === 'unverifiable');

const honest = groundVerdict(
  { verdict: 'unverifiable', confidence: null, summary: 'No coverage.', evidence: [] },
  { items: pool, snapshotGeneratedAt: DAY },
);
check('honest unverifiable untouched', honest.verdict === 'unverifiable' && honest.groundingNotes.length === 0);

console.log('\n[5] evidence strength');
const ev = (source, supports = 'supports', published = DAY) => ({ source, supports, published, link: `https://${source}/x` });
const ref = Date.parse(DAY);
check('more outlets, more strength',
  evidenceStrength([ev('a.x')], { referenceTime: ref }).score
  < evidenceStrength([ev('a.x'), ev('b.x'), ev('c.x')], { referenceTime: ref }).score);
check('same outlet twice is not independence',
  evidenceStrength([ev('a.x'), { ...ev('a.x'), link: 'https://a.x/y' }], { referenceTime: ref }).outlets === 1);
check('disagreement costs strength',
  evidenceStrength([ev('a.x'), ev('b.x', 'refutes')], { referenceTime: ref }).score
  < evidenceStrength([ev('a.x'), ev('b.x')], { referenceTime: ref }).score);
check('stale evidence costs strength',
  evidenceStrength([ev('a.x', 'supports', '2026-11-25T12:00:00.000Z')], { referenceTime: ref }).score
  < evidenceStrength([ev('a.x')], { referenceTime: ref }).score);
check('strength never claims certainty',
  evidenceStrength([ev('a.x'), ev('b.x'), ev('c.x'), ev('d.x'), ev('e.x'), ev('f.x')], { referenceTime: ref }).score <= 97);

console.log('\n[6] the real committed snapshot');
const snapshot = JSON.parse(readFileSync(join(ROOT, 'data/news-snapshot.json'), 'utf8'));
const multi = (snapshot.clusters || []).filter((c) => (c.outlets || []).length >= 2);
check('real snapshot has stories covered by 2+ outlets', multi.length >= 5, `${multi.length} stories`);
check('every clustered item points at a real cluster',
  snapshot.items.filter((i) => i.cluster_id)
    .every((i) => (snapshot.clusters || []).some((c) => c.id === i.cluster_id)));
check('no duplicate links in the snapshot',
  new Set(snapshot.items.map((i) => i.link)).size === snapshot.items.length);
check('nothing older than ten days at build time', snapshot.items.every((i) => (
  Date.parse(snapshot.generated_at) - Date.parse(i.published) <= 10 * 24 * 3600 * 1000 + 3600 * 1000)));

const examples = exampleClaims(snapshot, { max: 4 });
const covered = examples.filter((e) => e.kind === 'covered');
check('examples are derived from today\u2019s stories', covered.length >= 3, `${covered.length} covered`);
check('every covered example finds its own story again', covered.every((e) => (
  searchItems(snapshot.items, e.claim, { limit: 12 }).some((h) => h.item.cluster_id === e.clusterId))));
check('every covered example really has 2+ outlets', covered.every((e) => e.outlets >= 2));
const outside = examples.find((e) => e.kind === 'outside');
check('out-of-coverage example is really out of coverage',
  !outside || searchItems(snapshot.items, outside.claim).length === 0);

if (covered.length) {
  const explored = exploreClaim(snapshot, covered[0].claim);
  check('explorer shows the story with its outlets',
    explored.coverage.outlets >= 2 && explored.stories.length >= 1);
  check('explorer members are real snapshot items',
    explored.stories.flatMap((s) => s.members)
      .every((m) => snapshot.items.some((i) => i.link === m.link)));
}
if (outside) {
  check('explorer is empty and honest outside coverage',
    exploreClaim(snapshot, outside.claim).hits.length === 0);
}

const realItem = snapshot.items[0];
const attack = groundVerdict({
  verdict: 'supported', confidence: 0.97, summary: 'One real, two invented.',
  evidence: [
    { title: realItem.title, link: realItem.link, supports: 'supports', note: '' },
    { title: 'Officials confirm the announcement in a joint statement', link: 'https://apnews.example/article/joint-statement-123', supports: 'supports', note: '' },
    { title: 'Markets and leaders react to the historic agreement', link: 'https://reuters.example/world/reaction-456', supports: 'supports', note: '' },
  ],
}, { items: snapshot.items, snapshotGeneratedAt: snapshot.generated_at });
check('invented citations rejected against the real snapshot too',
  attack.evidence.length === 1 && attack.droppedCitations.length === 2,
  `kept ${attack.evidence.length}, dropped ${attack.droppedCitations.length}`);

console.log('\n[7] snapshot quality guard');
const HOUR = 3600 * 1000;
const guard = (over) => collectionRefusal({
  total: 700, breadth: 6, recent: 600, previousAge: 6 * HOUR, previousTotal: 710, ...over,
});
check('healthy run writes', guard({}) === '');
check('one thin category is a warning, not a veto', guard({ breadth: 5, total: 640 }) === '');
check('the 49-headline snapshot would be refused today',
  guard({ total: 49, breadth: 4, recent: 40 }) !== '');
check('health at one item cannot hide inside a small corpus',
  guard({ total: 120, breadth: 5, recent: 100 }) !== '');
check('collapse against a fresh snapshot refused', guard({ total: 300 }) !== '');
check('same collection accepted once the previous is a week old',
  guard({ total: 300, previousAge: 8 * 24 * HOUR }) === '');
check('even a stale snapshot beats an empty run',
  guard({ total: 20, breadth: 2, recent: 10, previousAge: 30 * 24 * HOUR }) !== '');
check('no previous snapshot: honest run writes',
  guard({ previousAge: Infinity, previousTotal: 0 }) === '');

console.log('\n[8] feed snippet richness');
const longSnippet = `${'First sentence carries the named actor and the action. '.repeat(8)}Second sentence carries the number 250 and the date. ${'Trailing detail '.repeat(40)}`;
const cleanedSnippet = cleanSnippet(longSnippet);
check('snippet keeps more than the old 300 character cut',
  cleanedSnippet.length > 300 && cleanedSnippet.length <= 601, `${cleanedSnippet.length}`);
check('snippet trims at a sentence or word boundary',
  /[.!?…]$/.test(cleanedSnippet), cleanedSnippet.slice(-30));

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed) process.exit(1);
