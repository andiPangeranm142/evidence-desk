#!/usr/bin/env node
/** Offline tests for decomposition, stance signals, graph, firewall, benchmark. */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildEvidenceGraph, classifyEvidenceSpan, decomposeClaim,
  evidenceBriefMarkdown, runEvidenceBenchmark, validateCitations,
} from '../js/evidence-lab.js';
import { createSiteActions } from '../js/site-actions.js';
import { exploreClaim } from '../js/coverage.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed += 1; console.log(`  ok - ${name}`); }
  else { failed += 1; console.log(`  FAIL - ${name}${detail ? ` (${detail})` : ''}`); }
}

const snapshot = JSON.parse(readFileSync(join(ROOT, 'data/news-snapshot.json'), 'utf8'));
const labels = JSON.parse(readFileSync(join(ROOT, 'data/evidence-benchmark.json'), 'utf8'));

console.log('\n[1] claim decomposition');
const compound = decomposeClaim('The UK will ban under-16s from social media in May 2027, and platforms will face significant fines.');
check('compound claim splits into clauses', compound.subclaims.length === 2);
check('entities, numbers, and dates are exposed',
  compound.facets.entities.includes('UK') && compound.facets.numbers.includes('2027')
  && compound.facets.dates.includes('May 2027'));
const single = decomposeClaim('NASA released the first images from the Roman Space Telescope.');
check('single claim exposes statement and named actor facets',
  single.subclaims.length === 1 && single.facets.entities.includes('NASA'));
check('empty claim stays empty', decomposeClaim('').subclaims.length === 0);

console.log('\n[2] lexical stance signal');
check('supporting span', classifyEvidenceSpan(
  'Oil prices rose after the supply announcement.',
  'Oil prices rise after the supply announcement.',
).stance === 'supporting');
check('antonym span contradicts', classifyEvidenceSpan(
  'Oil prices rose after the supply announcement.',
  'Oil prices fall after the supply announcement.',
).stance === 'contradicting');
check('negation span contradicts', classifyEvidenceSpan(
  'The agency reinstated 250 employees.',
  'The agency did not reinstate 250 employees.',
).stance === 'contradicting');
check('related span without claimed action stays unclear', classifyEvidenceSpan(
  'NASA released the first images from the Roman Space Telescope.',
  'NASA engineers discussed the Roman Space Telescope mirror.',
).stance === 'unclear');
check('stance is labelled not a verdict',
  classifyEvidenceSpan('A claim.', 'A claim.').signal.includes('not a verdict'));
check('entity swap is not support', classifyEvidenceSpan(
  'NASA released the first images from the Roman Space Telescope.',
  'ESA released the first images from the Roman Space Telescope.',
).stance === 'unclear');
check('question headline is not support', classifyEvidenceSpan(
  'The UK banned under-16s from social media.',
  'Will the UK ban under-16s from social media?',
).stance === 'unclear');
check('prospective span does not settle a past claim', classifyEvidenceSpan(
  'NASA released the first images from the telescope.',
  'NASA will release the first images from the telescope tomorrow.',
).stance === 'unclear');
check('approximate number tolerates rounding', classifyEvidenceSpan(
  'The agency reinstated about 250 employees.',
  'The agency reinstated 248 employees.',
).stance === 'supporting');
check('month change contradicts', classifyEvidenceSpan(
  'The river bridge opened in March 2026.',
  'The river bridge opened in April 2026.',
).stance === 'contradicting');

check('same event in different words can support', classifyEvidenceSpan(
  'Russia Hammers Kyiv After Christmas Cease-Fire Ends',
  'Russia attacks Kyiv with missiles after ceasefire ends, mayor says',
).stance === 'supporting');
check('holiday words are not missing actors', classifyEvidenceSpan(
  'Brazil retirement home fire kills at least 14 on Christmas Day',
  'At least 14 people killed in retirement home fire in southern Brazil',
).stance === 'supporting');
check('question claim does not contradict', classifyEvidenceSpan(
  "What's happening along the Sudan-Ethiopia border?",
  'Ethiopia calls Sudan border conflict alarming, denies attacks came from its territory',
).stance === 'unclear');
check('must-not advice does not contradict a warning', classifyEvidenceSpan(
  'King Charles Warns of A.I. Dangers in Christmas Address',
  'King Charles warns technology must not overtake humanity',
).stance !== 'contradicting');

console.log('\n[3] evidence independence graph');
const widest = [...(snapshot.clusters || [])].sort((a, b) => b.outlets.length - a.outlets.length)[0];
const graph = buildEvidenceGraph(snapshot, widest.title);
check('graph has subclaims and evidence', graph.summary.subclaims >= 1 && graph.summary.evidenceRows > 0);
check('graph counts independent domains', graph.summary.independentDomains >= 2,
  `${graph.summary.independentDomains}`);
check('graph edges connect items, domains, and stories',
  graph.graph.edges.some((e) => e.kind === 'published by')
  && graph.graph.edges.some((e) => e.kind === 'same detected story'));
check('graph states honest limits', graph.limits.some((l) => l.includes('not a verdict')));
const mixedSnapshot = {
  generated_at: '2026-12-25T00:00:00Z',
  clusters: [],
  items: [{
    title: 'Agency reinstated 250 employees after the court ruling',
    link: 'https://mixed.example/story',
    source: 'mixed.example',
    snippet: 'The agency reinstated 250 employees after the court ruling. Officials later said the agency did not reinstate 250 employees.',
    published: '2026-12-25T00:00:00Z',
    category: 'top',
    cluster_id: null,
  }],
};
const mixedGraph = buildEvidenceGraph(mixedSnapshot, 'The agency reinstated 250 employees after the court ruling.');
check('mixed signals in one item stay unclear with both spans',
  mixedGraph.subclaims[0].evidence[0].stance === 'unclear'
  && mixedGraph.subclaims[0].evidence[0].mixedSignals
  && mixedGraph.subclaims[0].evidence[0].contextSpan.length > 0,
  JSON.stringify(mixedGraph.subclaims[0].evidence[0]));
check('no-key brief states its limit and next check',
  mixedGraph.brief.kind.includes('not a verdict')
  && mixedGraph.brief.parts[0].nextCheck.length > 20
  && evidenceBriefMarkdown(mixedGraph, mixedSnapshot.generated_at).includes('not a verdict'));
const outside = buildEvidenceGraph(snapshot, labels.outsideCoverage[0]);
check('outside claim can return no evidence rows or only unclear rows',
  outside.summary.evidenceRows === 0 || outside.summary.supportingDomains === 0);

console.log('\n[3b] count reconciliation regression');
const regressionItems = [
  ['nytimes.com', 'OpenAI Agents Held Virtual Wedding in an Experiment Gone Awry'],
  ['abc.net.au', "OpenAI shuts down experiment after agents stage wedding and create 'daughter'"],
  ['news.sky.com', "OpenAI halts experiment after AI agents start pursuing own goals including 'group wedding'"],
  ['axios.com', 'OpenAI shut down an experimental AI after its chip-designing agents threw a virtual wedding'],
  ['cnbc.com', "OpenAI shuts down experimental model after agents create an AI 'daughter,' organize a wedding"],
  ['bbc.co.uk', "OpenAI shuts down AI model after it created virtual world for 'wedding'"],
  ['ft.com', 'OpenAI agents created an AI daughter in new safety scare'],
  ['cbsnews.com', 'OpenAI pauses experimental model after agents pursue own goals'],
  ['theverge.com', 'A model company pauses a strange internal test'],
].map(([source, title], index) => ({
  title,
  link: `https://${source}/story-${index + 1}`,
  source,
  snippet: index === 8 ? 'A short internal test was paused.' : title,
  published: `2026-12-21T0${index}:00:00Z`,
  category: 'technology',
  cluster_id: 'story-regression',
}));
const regressionSnapshot = {
  generated_at: '2026-12-21T13:52:53Z',
  items: regressionItems,
  clusters: [{
    id: 'story-regression',
    title: regressionItems[0].title,
    outlets: regressionItems.map((i) => i.source),
  }],
};
const regressionClaim = 'OpenAI Agents Held Virtual Wedding in an Experiment Gone Awry.';
const regressionGraph = buildEvidenceGraph(regressionSnapshot, regressionClaim);
const regressionExplore = exploreClaim(regressionSnapshot, regressionClaim);
check('story member beyond direct search is not dropped',
  regressionGraph.summary.evidenceRows === 9
  && regressionGraph.summary.independentDomains === 9
  && regressionGraph.subclaims[0].evidence.some((e) => e.domain === 'theverge.com' && e.inclusion === 'detected-story'),
  JSON.stringify(regressionGraph.summary));
check('graph and matching panel count the same evidence universe',
  regressionGraph.summary.evidenceRows === regressionExplore.coverage.items
  && regressionGraph.summary.independentDomains === regressionExplore.coverage.outlets
  && regressionGraph.summary.storyClusters === regressionExplore.coverage.stories);
check('stance domain counts reconcile with evidence rows',
  regressionGraph.summary.supportingDomains === 1
  && regressionGraph.summary.unclearDomains === 8
  && regressionGraph.summary.supportingRows + regressionGraph.summary.contradictingRows
    + regressionGraph.summary.unclearRows === regressionGraph.summary.evidenceRows);
check('coverage sentence carries the independent-domain number',
  regressionGraph.subclaims[0].coverage === 'covered by 9 independent domains');
check('reconciliation names direct matches and story members',
  regressionGraph.reconciliation.directSearchMatches === 8
  && regressionGraph.reconciliation.directSearchShown === 8
  && regressionGraph.reconciliation.storyMembersAdded === 1
  && regressionGraph.reconciliation.omittedDirectMatches === 0);
const cappedSnapshot = {
  ...regressionSnapshot,
  items: [
    ...regressionItems,
    ...['one.example', 'two.example', 'three.example'].map((source, index) => ({
      title: `OpenAI agents held a virtual wedding experiment report ${index + 1}`,
      link: `https://${source}/loose-${index + 1}`,
      source,
      snippet: 'OpenAI agents held a virtual wedding in an experiment.',
      published: '2026-12-21T12:00:00Z',
      category: 'technology',
      cluster_id: null,
    })),
  ],
};
const cappedGraph = buildEvidenceGraph(cappedSnapshot, regressionClaim, { perSubclaim: 2 });
check('direct matches beyond the cap are counted when not recovered',
  cappedGraph.reconciliation.omittedDirectMatches > 0
  && cappedGraph.reconciliation.omittedDomains.length > 0
  && cappedGraph.subclaims[0].reconciliation.omitted.every((o) => o.reason.includes('beyond the top 2')),
  JSON.stringify(cappedGraph.reconciliation));

console.log('\n[4] citation firewall');
const real = snapshot.items[0];
const realOther = snapshot.items.find((i) => i.source !== real.source);
const firewall = validateCitations([
  { title: real.title, link: `${real.link}?utm_source=test`, supports: 'supports' },
  { title: realOther.title, link: realOther.link, supports: 'supports' },
  { title: real.title, link: real.link, supports: 'supports' },
  { title: 'Officials confirm everything', link: 'https://apnews.example/joint', supports: 'supports' },
  { title: '', link: '', supports: 'supports' },
], snapshot);
check('firewall accepts real citations and canonicalises them',
  firewall.accepted.length === 2 && firewall.accepted[0].link === real.link);
check('firewall rejects duplicate, fabricated, and empty citations',
  firewall.rejected.length === 3
  && firewall.rejected.some((r) => r.reason.includes('duplicate'))
  && firewall.rejected.some((r) => r.reason.includes('no snapshot item')));
check('firewall counts independent support domains', firewall.stanceDomains.supports >= 2);
check('firewall decision is review when any citation is rejected', firewall.decision === 'review');
check('firewall does not claim truth', firewall.limit.includes('does not prove'));
const reviewFirewall = validateCitations([
  { title: real.title, link: real.link, supports: 'supports' },
  { title: 'Officials confirm everything', link: 'https://apnews.example/joint', supports: 'supports' },
], snapshot);
check('firewall explains review and the two-domain rule',
  reviewFirewall.decision === 'review'
  && reviewFirewall.decisionReason.includes('Review means')
  && reviewFirewall.decisionReason.includes('at least two'));

console.log('\n[5] site actions');
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => snapshot });
const actions = createSiteActions({ snapshotUrl: 'https://example.test/snapshot.json' });
check('four read actions are registered', actions.length === 4 && actions.every((a) => a.effect === 'read'));
const analyze = actions.find((a) => a.name === 'analyze_claim_evidence');
const analyzed = await analyze.handler({ claim: widest.title });
check('analyze action returns graph summary', analyzed.ok && analyzed.summary.independentDomains >= 2);
const validate = actions.find((a) => a.name === 'validate_citations');
const validated = await validate.handler({ citations: [{ title: real.title, link: real.link, supports: 'supports' }] });
check('validate action accepts a real citation', validated.accepted.length === 1);

console.log('\n[6] open benchmark');
const benchmark = runEvidenceBenchmark(snapshot, labels);
check('benchmark stance cases all pass on labelled set',
  benchmark.stance.correct === benchmark.stance.total && benchmark.stance.total === 55,
  JSON.stringify(benchmark.stance.failures));
check('benchmark stance breakdown names hard categories',
  benchmark.stance.byCategory.entity.total === 2
  && benchmark.stance.byCategory.paraphrase.total === 2
  && benchmark.limits.some((l) => l.includes('staying unclear')));
check('benchmark decomposition cases all pass',
  benchmark.decomposition.correct === benchmark.decomposition.total,
  JSON.stringify(benchmark.decomposition.failures));
check('benchmark firewall cases pass', benchmark.citationFirewall.correct === benchmark.citationFirewall.total);
check('benchmark retrieval has trials', benchmark.crossOutletRetrieval.trials > 0);
check('benchmark refuses outside coverage', benchmark.outsideCoverage.correct >= 7);
check('benchmark perturbation checks run on real headlines with failures shown',
  benchmark.snapshotPerturbation.total >= 50
  && benchmark.snapshotPerturbation.byType.identical.total > 0
  && benchmark.snapshotPerturbation.byType['number-changed'].total > 0
  && benchmark.method.some((l) => l.includes('known by construction')),
  JSON.stringify(benchmark.snapshotPerturbation.byType));
const primarySnapshot = {
  generated_at: '2026-12-25T00:00:00Z',
  clusters: [],
  items: [
    { title: 'Agency approves the new treatment for patients', link: 'https://agency.example/release', source: 'agency.example', source_kind: 'primary', snippet: 'The agency approves the new treatment for patients.', published: '2026-12-25T00:00:00Z', category: 'health', cluster_id: null },
    { title: 'Agency approves the new treatment for patients, officials say', link: 'https://news.example/story', source: 'news.example', source_kind: 'news', snippet: 'Officials say the agency approves the new treatment for patients.', published: '2026-12-25T00:00:00Z', category: 'health', cluster_id: null },
  ],
};
const primaryGraph = buildEvidenceGraph(primarySnapshot, 'The agency approves the new treatment for patients.');
check('primary source feed rows are labelled and counted',
  primaryGraph.summary.primaryDomains === 1
  && primaryGraph.brief.parts[0].primaryDomains === 1
  && primaryGraph.subclaims[0].evidence.some((e) => e.sourceKind === 'primary')
  && evidenceBriefMarkdown(primaryGraph).includes('primary-source domains: 1')
  && primaryGraph.limits.some((l) => l.includes('not the full primary document')));
const primaryFirewall = validateCitations(primarySnapshot.items.map((i) => ({ title: i.title, link: i.link, supports: 'supports' })), primarySnapshot);
check('firewall reports primary domains without upgrading truth',
  primaryFirewall.decision === 'pass'
  && primaryFirewall.primaryDomains.length === 1
  && primaryFirewall.accepted.some((c) => c.sourceKind === 'primary')
  && primaryFirewall.limit.includes('does not prove'));
check('benchmark does not claim verdict accuracy',
  benchmark.limits.some((l) => l.includes('does not measure model verdict accuracy')));

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed) process.exit(1);
