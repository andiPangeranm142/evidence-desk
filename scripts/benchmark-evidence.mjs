#!/usr/bin/env node
/**
 * Open evidence benchmark.
 *
 * Runs the labelled cases in data/evidence-benchmark.json plus live snapshot
 * retrieval and citation-firewall cases through the same deterministic code
 * the page uses. It does not run a model and does not report verdict
 * accuracy.
 *
 * Run: npm run benchmark
 * Optional: node scripts/benchmark-evidence.mjs --snapshot PATH --json
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runEvidenceBenchmark } from '../js/evidence-lab.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const snapshotArg = process.argv.find((arg, index) => process.argv[index - 1] === '--snapshot');
const snapshot = JSON.parse(readFileSync(
  snapshotArg ? resolve(snapshotArg) : join(ROOT, 'data/news-snapshot.json'),
  'utf8',
));
const labels = JSON.parse(readFileSync(join(ROOT, 'data/evidence-benchmark.json'), 'utf8'));
const result = runEvidenceBenchmark(snapshot, labels);

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(result, null, 2));
} else {
  const line = (label, metric) => {
    const rate = metric.rate === null ? 'n/a' : `${(metric.rate * 100).toFixed(1)}%`;
    console.log(`${label}: ${metric.correct}/${metric.total} (${rate})`);
  };
  console.log(`Evidence Desk open evidence benchmark`);
  console.log(`Snapshot: ${result.snapshotGeneratedAt}`);
  console.log(`Corpus: ${result.corpus.items} items, ${result.corpus.outlets} outlets, ${result.corpus.multiOutletStories} multi-outlet stories, ${result.corpus.primaryItems} primary-source items from ${result.corpus.primaryOutlets} primary-source outlets`);
  line('Lexical stance signal', result.stance);
  line('Claim decomposition', result.decomposition);
  line('Citation firewall', result.citationFirewall);
  line('Cross-outlet retrieval top 8', result.crossOutletRetrieval.top8);
  line('Cross-outlet retrieval top 3', result.crossOutletRetrieval.top3);
  line('Outside coverage refusal', result.outsideCoverage);
  line('Snapshot perturbation checks', result.snapshotPerturbation);
  if (result.stance.failures.length) console.log(`Stance failures: ${JSON.stringify(result.stance.failures)}`);
  if (result.decomposition.failures.length) {
    console.log(`Decomposition failures: ${JSON.stringify(result.decomposition.failures)}`);
  }
  console.log('\nMethod:');
  for (const item of result.method) console.log(`- ${item}`);
  console.log('\nLimits:');
  for (const item of result.limits) console.log(`- ${item}`);
}
