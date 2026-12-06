#!/usr/bin/env node

import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RULE_FILE = path.resolve(HERE, '../monitoring/prometheus/hash-worker-pool-alerts.yml');
const DEFAULTS = {
  series: 10000,
  iterations: 500,
  warmup: 25,
  intervalSeconds: 30,
  output: 'reports/alert-evaluation-benchmark.json',
};

const RULES = [
  { name: 'HashWorkerPoolMetricsStale', forSeconds: 120, test: (m, now) => now - m.lastSampleTimestamp > 120 },
  { name: 'HashWorkerPoolLoadUnavailable', forSeconds: 120, test: (m) => m.autoscale === 1 && m.load < 0 },
  { name: 'HashWorkerPoolLoadHigh', forSeconds: 300, test: (m) => m.load > 0.65 && m.load <= 0.85 },
  { name: 'HashWorkerPoolLoadCritical', forSeconds: 300, test: (m) => m.load > 0.85 },
  { name: 'HashWorkerPoolTransferPressureHigh', forSeconds: 300, test: (m) => m.activeTransfers / Math.max(m.workers, 1) > 2 },
  { name: 'HashWorkerPoolTransferPressureCritical', forSeconds: 120, test: (m) => m.activeTransfers / Math.max(m.workers, 1) > 4 },
  { name: 'HashWorkerPoolAtMaximumCapacity', forSeconds: 300, test: (m) => m.workers >= m.maxWorkers && m.activeTransfers > 2 * m.workers },
  { name: 'HashWorkerPoolBelowMinimum', forSeconds: 120, test: (m) => m.workers < m.minWorkers },
  { name: 'HashWorkerPoolAboveMaximum', forSeconds: 120, test: (m) => m.workers > m.maxWorkers },
  { name: 'HashWorkerPoolTransfersWithoutWorkers', forSeconds: 60, test: (m) => m.activeTransfers > 0 && m.workers < 1 },
  { name: 'HashWorkerPoolAutoscalingDisabledUnderPressure', forSeconds: 600, test: (m) => m.autoscale === 0 && m.activeTransfers / Math.max(m.workers, 1) > 2 },
];

function usage() {
  console.log(`Usage: node scripts/benchmark-alert-evaluation.mjs [options]

Benchmarks the local equivalent of the Prometheus hash-worker alert predicates
against a maximum-cardinality synthetic metric set. It does not contact a live
Prometheus server. Use Prometheus's own query log or API timing for server-side
engine measurements.

Options:
  --series=N             Synthetic metric series per evaluation (default: ${DEFAULTS.series})
  --iterations=N         Measured evaluation cycles (default: ${DEFAULTS.iterations})
  --warmup=N             Warmup cycles excluded from timing (default: ${DEFAULTS.warmup})
  --interval-seconds=N   Simulated rule evaluation interval (default: ${DEFAULTS.intervalSeconds})
  --output=PATH          JSON report path (default: ${DEFAULTS.output})
  --no-output            Do not write a report file
  --help                 Show this help
`);
}

function parseArgs(argv) {
  const options = { ...DEFAULTS, writeOutput: true };
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      usage();
      process.exit(0);
    }
    if (arg === '--no-output') {
      options.writeOutput = false;
      continue;
    }
    const match = arg.match(/^--([a-z-]+)=(.+)$/);
    if (!match) throw new Error(`invalid argument: ${arg}`);
    const key = match[1].replaceAll(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    if (!(key in options)) throw new Error(`unknown option: ${arg}`);
    const value = key === 'output' ? match[2] : Number(match[2]);
    if (key !== 'output' && !Number.isFinite(value)) throw new Error(`${match[1]} must be numeric`);
    options[key] = value;
  }
  for (const key of ['series', 'iterations', 'warmup', 'intervalSeconds']) {
    if (!Number.isSafeInteger(options[key]) || options[key] < 0) throw new Error(`${key} must be a non-negative integer`);
  }
  if (options.series < 1 || options.iterations < 1) throw new Error('series and iterations must be at least 1');
  return options;
}

function createSyntheticSeries(count) {
  return Array.from({ length: count }, (_, index) => ({
    instance: `synthetic-${index}.local:9465`,
    workers: 1,
    minWorkers: 1,
    maxWorkers: 8,
    activeTransfers: 12,
    load: 0.95,
    autoscale: 1,
    // Keep a small deterministic subset stale to exercise the timestamp path.
    lastSampleTimestamp: index % 100 === 0 ? -121 : 0,
  }));
}

function evaluateCycle(series, nowSeconds, pendingSince) {
  let conditionMatches = 0;
  let firingMatches = 0;
  const firingByRule = Object.fromEntries(RULES.map((rule) => [rule.name, 0]));
  for (let index = 0; index < series.length; index += 1) {
    const metric = series[index];
    for (const rule of RULES) {
      const key = `${index}:${rule.name}`;
      if (!rule.test(metric, nowSeconds)) {
        pendingSince.delete(key);
        continue;
      }
      conditionMatches += 1;
      if (!pendingSince.has(key)) pendingSince.set(key, nowSeconds);
      if (nowSeconds - pendingSince.get(key) >= rule.forSeconds) {
        firingMatches += 1;
        firingByRule[rule.name] += 1;
      }
    }
  }
  return { conditionMatches, firingMatches, firingByRule };
}

function percentile(sortedValues, fraction) {
  const position = (sortedValues.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sortedValues[lower];
  return sortedValues[lower] + (sortedValues[upper] - sortedValues[lower]) * (position - lower);
}

function round(value) {
  return Number(value.toFixed(4));
}

async function assertRuleCoverage(ruleText) {
  const yamlNames = [...ruleText.matchAll(/^\s+- alert:\s+([A-Za-z0-9_]+)/gm)].map((match) => match[1]).sort();
  const benchmarkNames = RULES.map((rule) => rule.name).sort();
  if (JSON.stringify(yamlNames) !== JSON.stringify(benchmarkNames)) {
    throw new Error('benchmark rule set does not match monitoring/prometheus/hash-worker-pool-alerts.yml');
  }
  return yamlNames.length;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const ruleText = await fs.readFile(RULE_FILE, 'utf8');
  const ruleCount = await assertRuleCoverage(ruleText);
  const series = createSyntheticSeries(options.series);
  const pendingSince = new Map();
  const timings = [];
  let aggregateConditions = 0;
  let aggregateFiring = 0;
  let firingByRule = Object.fromEntries(RULES.map((rule) => [rule.name, 0]));
  let simulatedNow = 0;

  for (let iteration = 0; iteration < options.warmup; iteration += 1) {
    evaluateCycle(series, simulatedNow, pendingSince);
    simulatedNow += options.intervalSeconds;
  }

  const benchmarkStart = performance.now();
  for (let iteration = 0; iteration < options.iterations; iteration += 1) {
    const start = performance.now();
    const result = evaluateCycle(series, simulatedNow, pendingSince);
    timings.push(performance.now() - start);
    aggregateConditions += result.conditionMatches;
    aggregateFiring += result.firingMatches;
    for (const rule of RULES) firingByRule[rule.name] += result.firingByRule[rule.name];
    simulatedNow += options.intervalSeconds;
  }
  const elapsedMs = performance.now() - benchmarkStart;
  const sortedTimings = [...timings].sort((a, b) => a - b);
  const totalSeriesEvaluated = options.series * options.iterations;
  const report = {
    schema: 'recovery.alert-evaluation-benchmark/v1',
    generatedAt: new Date().toISOString(),
    profile: 'maximum-load-local-predicate-model',
    limitations: [
      'This benchmark measures the repository-equivalent alert predicates, not a live Prometheus TSDB or query engine.',
      'For server-side PromQL latency, run Prometheus with equivalent cardinality and benchmark its /api/v1/query_range or rule evaluation metrics.',
    ],
    configuration: {
      series: options.series,
      rules: ruleCount,
      warmupIterations: options.warmup,
      measuredIterations: options.iterations,
      simulatedRuleIntervalSeconds: options.intervalSeconds,
      syntheticProfile: {
        workers: 1,
        maxWorkers: 8,
        activeTransfers: 12,
        load: 0.95,
        autoscale: 1,
      },
    },
    results: {
      totalSeriesEvaluated,
      totalRuleEvaluations: totalSeriesEvaluated * ruleCount,
      wallClockMs: round(elapsedMs),
      averageCycleMs: round(timings.reduce((sum, value) => sum + value, 0) / timings.length),
      p50CycleMs: round(percentile(sortedTimings, 0.5)),
      p95CycleMs: round(percentile(sortedTimings, 0.95)),
      p99CycleMs: round(percentile(sortedTimings, 0.99)),
      maxCycleMs: round(sortedTimings.at(-1)),
      cyclesPerSecond: round(options.iterations / (elapsedMs / 1000)),
      seriesPerSecond: round(totalSeriesEvaluated / (elapsedMs / 1000)),
      ruleEvaluationsPerSecond: round((totalSeriesEvaluated * ruleCount) / (elapsedMs / 1000)),
      conditionMatches: aggregateConditions,
      firingMatches: aggregateFiring,
      firingMatchesByRule: firingByRule,
    },
  };

  if (options.writeOutput) {
    await fs.mkdir(path.dirname(path.resolve(options.output)), { recursive: true });
    await fs.writeFile(options.output, `${JSON.stringify(report, null, 2)}\n`);
  }
  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
  console.error(`alert evaluation benchmark failed: ${error.stack || error.message}`);
  process.exitCode = 1;
});
