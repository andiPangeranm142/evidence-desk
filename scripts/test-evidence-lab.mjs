#!/usr/bin/env node
/** Offline tests for decomposition, stance signals, graph, firewall, benchmark. */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildEvidenceGraph, classifyEvidenceSpan, decomposeClaim,
  runEvidenceBenchmark, validateCitations,
} from '../js/evidence-lab.js';
import { createSiteActions } from '../js/site-actions.js';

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
const outside = buildEvidenceGraph(snapshot, labels.outsideCoverage[0]);
check('outside claim can return no evidence rows or only unclear rows',
  outside.summary.evidenceRows === 0 || outside.summary.supportingDomains === 0);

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
  benchmark.stance.correct === benchmark.stance.total,
  JSON.stringify(benchmark.stance.failures));
check('benchmark decomposition cases all pass',
  benchmark.decomposition.correct === benchmark.decomposition.total,
  JSON.stringify(benchmark.decomposition.failures));
check('benchmark firewall cases pass', benchmark.citationFirewall.correct === benchmark.citationFirewall.total);
check('benchmark retrieval has trials', benchmark.crossOutletRetrieval.trials > 0);
check('benchmark refuses outside coverage', benchmark.outsideCoverage.correct >= 7);
check('benchmark does not claim verdict accuracy',
  benchmark.limits.some((l) => l.includes('does not measure model verdict accuracy')));

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed) process.exit(1);
