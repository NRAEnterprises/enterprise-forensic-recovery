#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { expectedHashWorkerAlertNames } from './prometheus-alert-rule-set.mjs';

const rulesPath = new URL('../monitoring/prometheus/hash-worker-pool-alerts.yml', import.meta.url);
const source = await readFile(rulesPath, 'utf8');
const discovered = [...source.matchAll(/^\s*- alert:\s*([A-Za-z0-9_]+)\s*$/gm)].map((match) => match[1]);
const expected = [...expectedHashWorkerAlertNames];
const actualSet = new Set(discovered);
const expectedSet = new Set(expected);
const duplicates = discovered.filter((name, index) => discovered.indexOf(name) !== index);
const missing = expected.filter((name) => !actualSet.has(name));
const unexpected = discovered.filter((name) => !expectedSet.has(name));

if (duplicates.length || missing.length || unexpected.length || discovered.length !== expected.length) {
  console.error(JSON.stringify({
    expectedCount: expected.length,
    discoveredCount: discovered.length,
    duplicates: [...new Set(duplicates)],
    missing,
    unexpected,
  }, null, 2));
  process.exit(1);
}

console.log(`Prometheus alert-rule inventory passed: ${discovered.length} rules`);
console.log(discovered.join('\n'));
