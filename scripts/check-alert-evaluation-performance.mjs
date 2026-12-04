#!/usr/bin/env node

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BENCHMARK = path.join(HERE, 'benchmark-alert-evaluation.mjs');
const CONFIG_FILE = path.join(ROOT, 'monitoring/prometheus/alert-evaluation-performance-thresholds.json');
const DEFAULT_REPORT = path.join(ROOT, 'reports/alert-evaluation-performance-gate.json');

function usage() {
  console.log(`Usage: node scripts/check-alert-evaluation-performance.mjs [options]

Runs repeated maximum-load alert-evaluation benchmarks and fails when any
latency or throughput threshold is exceeded. Intended for CI/CD pull-request
gates; it is bounded by --runs rather than an unending process.

Options override monitoring/prometheus/alert-evaluation-performance-thresholds.json:
  --runs=N                    Number of benchmark runs
  --series=N                  Synthetic series per run
  --iterations=N              Measured cycles per run
  --warmup=N                  Warmup cycles per run
  --pause-ms=N                Delay between runs
  --p95-ms=N                  Maximum p95 cycle latency
  --p99-ms=N                  Maximum p99 cycle latency
  --max-ms=N                  Maximum cycle latency
  --min-throughput=N          Minimum rule evaluations per second
  --output=PATH               Gate report path
  --help                      Show this help
`);
}

function parseOverrides(argv) {
  const values = {};
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      usage();
      process.exit(0);
    }
    const match = arg.match(/^--([a-z-]+)=(.+)$/);
    if (!match) throw new Error(`invalid argument: ${arg}`);
    const key = match[1].replaceAll(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    const aliases = {
      p95Ms: 'p95CycleMs',
      p99Ms: 'p99CycleMs',
      maxMs: 'maxCycleMs',
      minThroughput: 'minRuleEvaluationsPerSecond',
    };
    const target = aliases[key] || key;
    const value = target === 'output' ? match[2] : Number(match[2]);
    if (target !== 'output' && !Number.isFinite(value)) throw new Error(`${match[1]} must be numeric`);
    values[target] = value;
  }
  return values;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runBenchmark(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BENCHMARK, ...args], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => code === 0
      ? resolve()
      : reject(new Error(`benchmark exited with ${code}: ${stderr.trim()}`)));
  });
}

function violations(result, thresholds) {
  const failures = [];
  if (result.p95CycleMs > thresholds.p95CycleMs) failures.push(`p95 ${result.p95CycleMs}ms > ${thresholds.p95CycleMs}ms`);
  if (result.p99CycleMs > thresholds.p99CycleMs) failures.push(`p99 ${result.p99CycleMs}ms > ${thresholds.p99CycleMs}ms`);
  if (result.maxCycleMs > thresholds.maxCycleMs) failures.push(`max ${result.maxCycleMs}ms > ${thresholds.maxCycleMs}ms`);
  if (result.ruleEvaluationsPerSecond < thresholds.minRuleEvaluationsPerSecond) {
    failures.push(`throughput ${result.ruleEvaluationsPerSecond}/s < ${thresholds.minRuleEvaluationsPerSecond}/s`);
  }
  return failures;
}

async function main() {
  const config = JSON.parse(await fs.readFile(CONFIG_FILE, 'utf8'));
  const overrides = parseOverrides(process.argv.slice(2));
  const profile = { ...config.profile, ...overrides };
  const thresholds = { ...config.thresholds, ...overrides };
  const output = overrides.output || DEFAULT_REPORT;
  for (const key of ['runs', 'series', 'iterations', 'warmup', 'pauseMs']) {
    if (!Number.isSafeInteger(profile[key]) || profile[key] < 1 && key !== 'pauseMs') throw new Error(`${key} must be a positive integer`);
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'alert-evaluation-gate-'));
  const runs = [];
  try {
    for (let index = 0; index < profile.runs; index += 1) {
      const runReport = path.join(tempDir, `run-${index + 1}.json`);
      const args = [
        `--series=${profile.series}`,
        `--iterations=${profile.iterations}`,
        `--warmup=${profile.warmup}`,
        `--interval-seconds=${profile.intervalSeconds}`,
        `--output=${runReport}`,
      ];
      await runBenchmark(args);
      const report = JSON.parse(await fs.readFile(runReport, 'utf8'));
      const result = report.results;
      const failed = violations(result, thresholds);
      runs.push({
        run: index + 1,
        result,
        passed: failed.length === 0,
        violations: failed,
      });
      console.log(`${failed.length ? 'FAIL' : 'PASS'} run ${index + 1}/${profile.runs}: p95=${result.p95CycleMs}ms p99=${result.p99CycleMs}ms max=${result.maxCycleMs}ms throughput=${result.ruleEvaluationsPerSecond}/s`);
      if (index + 1 < profile.runs && profile.pauseMs > 0) await sleep(profile.pauseMs);
    }
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }

  const failedRuns = runs.filter((run) => !run.passed);
  const report = {
    schema: 'recovery.alert-evaluation-performance-gate/v1',
    generatedAt: new Date().toISOString(),
    profile,
    thresholds,
    passed: failedRuns.length === 0,
    runs,
  };
  await fs.mkdir(path.dirname(path.resolve(output)), { recursive: true });
  await fs.writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`performance gate report: ${output}`);
  if (failedRuns.length) {
    console.error(`alert evaluation performance gate failed: ${failedRuns.length}/${runs.length} runs exceeded thresholds`);
    process.exitCode = 1;
  } else {
    console.log(`alert evaluation performance gate passed: ${runs.length}/${runs.length} runs`);
  }
}

main().catch((error) => {
  console.error(`alert evaluation performance gate failed: ${error.stack || error.message}`);
  process.exitCode = 1;
});
