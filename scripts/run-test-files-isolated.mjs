import { readFile, readdir } from 'node:fs/promises';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const repositoryRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const testRoot = path.join(repositoryRoot, 'test');
const DEFAULT_TIMEOUT_MS = 30_000;
const OUTPUT_LIMIT = 64 * 1024;

function readOptions(argv) {
  const options = { timeoutMs: DEFAULT_TIMEOUT_MS, files: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--timeout-ms') {
      const value = Number(argv[++index]);
      if (!Number.isSafeInteger(value) || value < 1) throw new Error('--timeout-ms must be a positive integer');
      options.timeoutMs = value;
      continue;
    }
    if (argument === '--help') {
      console.log('Usage: node scripts/run-test-files-isolated.mjs [--timeout-ms N] [test-file ...]');
      process.exit(0);
    }
    options.files.push(argument);
  }
  return options;
}

async function discoverTestFiles() {
  const entries = await readdir(testRoot, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.js'))
    .map((entry) => path.join(testRoot, entry.name))
    .sort();
}

async function discoverTestCases(file) {
  const source = await readFile(file, 'utf8');
  const cases = [];
  const pattern = /\btest\(\s*(['"])(.*?)\1\s*,/gs;
  for (const match of source.matchAll(pattern)) cases.push(match[2]);
  return cases;
}

function displayPath(file) {
  return path.relative(repositoryRoot, file).split(path.sep).join('/');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function waitForChildExit(child, timeoutMs = 2_000) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let timer;
    const done = () => {
      clearTimeout(timer);
      child.off('exit', done);
      child.off('close', done);
      resolve();
    };
    timer = setTimeout(done, timeoutMs);
    timer.unref?.();
    child.once('exit', done);
    child.once('close', done);
  });
}

function killProcessTree(child) {
  if (!child.pid) return Promise.resolve();
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 }, async () => {
        await waitForChildExit(child);
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill(); } catch { /* already exited */ }
          await waitForChildExit(child);
        }
        resolve();
      });
    });
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try { child.kill('SIGTERM'); } catch { /* already exited */ }
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
      }
      resolve();
    }, 2_000);
    timer.unref?.();
    child.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function runTestUnit(file, timeoutMs, testName = null) {
  return new Promise((resolve) => {
    const args = ['--test', '--test-concurrency=1', '--test-reporter=tap'];
    if (testName !== null) args.push('--test-name-pattern', `^${escapeRegExp(testName)}$`);
    args.push(file);
    const child = spawn(process.execPath, args, {
      cwd: repositoryRoot,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    let output = '';
    let timedOut = false;
    const append = (chunk) => {
      output += chunk.toString();
      if (output.length > OUTPUT_LIMIT) output = output.slice(-OUTPUT_LIMIT);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);

    const timer = setTimeout(async () => {
      timedOut = true;
      await killProcessTree(child);
      resolve({ code: null, signal: 'TIMEOUT', output });
    }, timeoutMs);

    child.once('close', (code, signal) => {
      if (timedOut) return;
      clearTimeout(timer);
      resolve({ code, signal, output });
    });
    child.once('error', (error) => {
      if (timedOut) return;
      clearTimeout(timer);
      resolve({ code: null, signal: error.message, output });
    });
  });
}

const options = readOptions(process.argv.slice(2));
const discovered = options.files.length
  ? options.files.map((file) => path.resolve(repositoryRoot, file))
  : await discoverTestFiles();

if (!discovered.length) throw new Error('No test files found');

const units = [];
for (const file of discovered) {
  const label = displayPath(file);
  if (path.basename(file) === 'recovery.test.js') {
    const testNames = await discoverTestCases(file);
    if (!testNames.length) throw new Error(`No test cases found in ${label}`);
    for (const testName of testNames) units.push({ file, label: `${label} :: ${testName}`, testName });
  } else {
    units.push({ file, label, testName: null });
  }
}

const startedAt = Date.now();
const results = [];
for (const unit of units) {
  console.log(`\n=== ${unit.label} (timeout ${options.timeoutMs} ms) ===`);
  const fileStartedAt = Date.now();
  const result = await runTestUnit(unit.file, options.timeoutMs, unit.testName);
  const durationMs = Date.now() - fileStartedAt;
  results.push({ file: unit.label, durationMs, ...result });
  if (result.output) process.stdout.write(result.output);
  if (result.signal === 'TIMEOUT') {
    console.error(`\nTIMEOUT: ${unit.label} exceeded ${options.timeoutMs} ms`);
    break;
  }
  if (result.code !== 0) {
    console.error(`\nFAIL: ${unit.label} exited with ${result.code ?? result.signal}`);
    break;
  }
  console.log(`PASS: ${unit.label} (${durationMs} ms)`);
}

console.log('\n=== isolated test summary ===');
for (const result of results) {
  const status = result.signal === 'TIMEOUT' ? 'TIMEOUT' : result.code === 0 ? 'PASS' : 'FAIL';
  console.log(`${status}\t${result.durationMs} ms\t${result.file}`);
}

const failed = results.find((result) => result.signal === 'TIMEOUT' || result.code !== 0);
if (failed) process.exitCode = 1;
console.log(`Total elapsed: ${Date.now() - startedAt} ms`);
