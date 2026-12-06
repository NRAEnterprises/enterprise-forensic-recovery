#!/usr/bin/env node

import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RULE_FILE = path.resolve(HERE, '../monitoring/prometheus/hash-worker-pool-alerts.yml');
const SCHEMA = 'recovery.cloud-hash-worker-metrics/v1';

const ALERTS = [
  {
    name: 'HashWorkerPoolMetricsStale',
    forSeconds: 120,
    condition: ({ now, metrics }) => now - metrics.lastSampleTimestamp > 120,
  },
  {
    name: 'HashWorkerPoolLoadUnavailable',
    forSeconds: 120,
    condition: ({ metrics }) => metrics.autoscale === 1 && metrics.loadRatio < 0,
  },
  {
    name: 'HashWorkerPoolLoadHigh',
    forSeconds: 300,
    condition: ({ metrics }) => metrics.loadRatio > 0.65 && metrics.loadRatio <= 0.85,
  },
  {
    name: 'HashWorkerPoolLoadCritical',
    forSeconds: 300,
    condition: ({ metrics }) => metrics.loadRatio > 0.85,
  },
  {
    name: 'HashWorkerPoolTransferPressureHigh',
    forSeconds: 300,
    condition: ({ metrics }) => pressure(metrics) > 2,
  },
  {
    name: 'HashWorkerPoolTransferPressureCritical',
    forSeconds: 120,
    condition: ({ metrics }) => pressure(metrics) > 4,
  },
  {
    name: 'HashWorkerPoolAtMaximumCapacity',
    forSeconds: 300,
    condition: ({ metrics }) => metrics.workers >= metrics.maxWorkers
      && metrics.activeTransfers > 2 * metrics.workers,
  },
  {
    name: 'HashWorkerPoolBelowMinimum',
    forSeconds: 120,
    condition: ({ metrics }) => metrics.workers < metrics.minWorkers,
  },
  {
    name: 'HashWorkerPoolAboveMaximum',
    forSeconds: 120,
    condition: ({ metrics }) => metrics.workers > metrics.maxWorkers,
  },
  {
    name: 'HashWorkerPoolTransfersWithoutWorkers',
    forSeconds: 60,
    condition: ({ metrics }) => metrics.activeTransfers > 0 && metrics.workers < 1,
  },
  {
    name: 'HashWorkerPoolAutoscalingDisabledUnderPressure',
    forSeconds: 600,
    condition: ({ metrics }) => metrics.autoscale === 0 && pressure(metrics) > 2,
  },
];

function pressure(metrics) {
  return metrics.activeTransfers / Math.max(metrics.workers, 1);
}

function baseMetrics(now = 0) {
  return {
    schema: SCHEMA,
    workers: 2,
    minWorkers: 1,
    maxWorkers: 8,
    activeTransfers: 0,
    loadRatio: 0.2,
    autoscale: 1,
    lastSampleTimestamp: now,
  };
}

function sample(now, overrides = {}) {
  return { now, metrics: { ...baseMetrics(now), ...overrides } };
}

function sorted(values) {
  return [...values].sort();
}

function simulate(samples) {
  const pendingSince = new Map();
  const fired = new Set();

  for (const current of samples) {
    for (const rule of ALERTS) {
      const active = Boolean(rule.condition(current));
      if (!active) {
        pendingSince.delete(rule.name);
        continue;
      }
      if (!pendingSince.has(rule.name)) pendingSince.set(rule.name, current.now);
      if (current.now - pendingSince.get(rule.name) >= rule.forSeconds) fired.add(rule.name);
    }
  }
  return fired;
}

function sustained(start, end, overrides) {
  return [start, end].map((now) => sample(now, overrides));
}

function scenario(name, samples, expected) {
  return { name, samples, expected: new Set(expected) };
}

function buildScenarios() {
  return [
    scenario('healthy adaptive pool remains quiet', [sample(0), sample(600)], []),
    scenario('stale telemetry fires after two minutes', [
      sample(0, { lastSampleTimestamp: -121 }),
      sample(120, { lastSampleTimestamp: -1 }),
    ], ['HashWorkerPoolMetricsStale']),
    scenario('adaptive pool with unavailable load provider', sustained(0, 120, {
      loadRatio: -1,
    }), ['HashWorkerPoolLoadUnavailable']),
    scenario('load at the warning threshold boundary is not high', sustained(0, 300, {
      loadRatio: 0.65,
    }), []),
    scenario('elevated load fires the warning alert', sustained(0, 300, {
      loadRatio: 0.66,
    }), ['HashWorkerPoolLoadHigh']),
    scenario('load at the critical boundary remains warning', sustained(0, 300, {
      loadRatio: 0.85,
    }), ['HashWorkerPoolLoadHigh']),
    scenario('critical load fires only the critical alert', sustained(0, 300, {
      loadRatio: 0.86,
    }), ['HashWorkerPoolLoadCritical']),
    scenario('high transfer pressure fires the warning alert', sustained(0, 300, {
      workers: 2,
      activeTransfers: 5,
    }), ['HashWorkerPoolTransferPressureHigh']),
    scenario('critical transfer pressure fires only the critical alert', sustained(0, 120, {
      workers: 2,
      activeTransfers: 9,
    }), ['HashWorkerPoolTransferPressureCritical']),
    scenario('maximum worker capacity under demand is detected', sustained(0, 300, {
      workers: 4,
      minWorkers: 1,
      maxWorkers: 4,
      activeTransfers: 9,
    }), [
      'HashWorkerPoolAtMaximumCapacity',
      'HashWorkerPoolTransferPressureHigh',
    ]),
    scenario('worker count below configured minimum is detected', sustained(0, 120, {
      workers: 1,
      minWorkers: 2,
    }), ['HashWorkerPoolBelowMinimum']),
    scenario('worker count above configured maximum is detected', sustained(0, 120, {
      workers: 5,
      maxWorkers: 4,
    }), ['HashWorkerPoolAboveMaximum']),
    scenario('transfers without workers are detected', sustained(0, 60, {
      workers: 0,
      minWorkers: 0,
      activeTransfers: 1,
    }), ['HashWorkerPoolTransfersWithoutWorkers']),
    scenario('fixed-size pool pressure is reported without load alert', sustained(0, 600, {
      autoscale: 0,
      workers: 1,
      activeTransfers: 3,
      loadRatio: -1,
    }), [
      'HashWorkerPoolTransferPressureHigh',
      'HashWorkerPoolAutoscalingDisabledUnderPressure',
    ]),
  ];
}

function ruleNamesFromYaml(text) {
  return [...text.matchAll(/^\s+- alert:\s+([A-Za-z0-9_]+)/gm)].map((match) => match[1]);
}

function assertRuleCoverage(ruleText) {
  const yamlNames = sorted(ruleNamesFromYaml(ruleText));
  const harnessNames = sorted(ALERTS.map((rule) => rule.name));
  const missingInHarness = yamlNames.filter((name) => !harnessNames.includes(name));
  const missingInYaml = harnessNames.filter((name) => !yamlNames.includes(name));
  if (missingInHarness.length || missingInYaml.length) {
    throw new Error([
      missingInHarness.length ? `missing harness cases: ${missingInHarness.join(', ')}` : '',
      missingInYaml.length ? `missing YAML rules: ${missingInYaml.join(', ')}` : '',
    ].filter(Boolean).join('; '));
  }
  return yamlNames.length;
}

function formatNames(names) {
  return names.length ? names.join(', ') : '(none)';
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('Usage: node scripts/test-hash-worker-alerts.mjs');
    console.log('Runs deterministic simulated-input tests for the Prometheus hash-worker alert rules.');
    return;
  }

  const ruleText = await fs.readFile(RULE_FILE, 'utf8');
  const ruleCount = assertRuleCoverage(ruleText);
  const scenarios = buildScenarios();
  let failures = 0;

  for (const test of scenarios) {
    const actual = sorted(simulate(test.samples));
    const expected = sorted(test.expected);
    const passed = JSON.stringify(actual) === JSON.stringify(expected);
    console.log(`${passed ? 'PASS' : 'FAIL'} ${test.name}`);
    if (!passed) {
      failures += 1;
      console.log(`  expected: ${formatNames(expected)}`);
      console.log(`  actual:   ${formatNames(actual)}`);
    }
  }

  console.log(`\n${scenarios.length - failures}/${scenarios.length} scenarios passed; ${ruleCount} YAML alerts covered.`);
  if (failures) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`alert simulation failed: ${error.message}`);
  process.exitCode = 1;
});
