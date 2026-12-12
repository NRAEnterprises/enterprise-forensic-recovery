import { readdir } from 'node:fs/promises';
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

function displayPath(file) {
  return path.relative(repositoryRoot, file).split(path.sep).join('/');
}

function killProcessTree(child) {
  if (!child.pid) return Promise.resolve();
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 }, () => resolve());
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

function runFile(file, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--test', '--test-concurrency=1', '--test-reporter=tap', file], {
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

const startedAt = Date.now();
const results = [];
for (const file of discovered) {
  const label = displayPath(file);
  console.log(`\n=== ${label} (timeout ${options.timeoutMs} ms) ===`);
  const fileStartedAt = Date.now();
  const result = await runFile(file, options.timeoutMs);
  const durationMs = Date.now() - fileStartedAt;
  results.push({ file: label, durationMs, ...result });
  if (result.output) process.stdout.write(result.output);
  if (result.signal === 'TIMEOUT') {
    console.error(`\nTIMEOUT: ${label} exceeded ${options.timeoutMs} ms`);
    break;
  }
  if (result.code !== 0) {
    console.error(`\nFAIL: ${label} exited with ${result.code ?? result.signal}`);
    break;
  }
  console.log(`PASS: ${label} (${durationMs} ms)`);
}

console.log('\n=== isolated test summary ===');
for (const result of results) {
  const status = result.signal === 'TIMEOUT' ? 'TIMEOUT' : result.code === 0 ? 'PASS' : 'FAIL';
  console.log(`${status}\t${result.durationMs} ms\t${result.file}`);
}

const failed = results.find((result) => result.signal === 'TIMEOUT' || result.code !== 0);
if (failed) process.exitCode = 1;
console.log(`Total elapsed: ${Date.now() - startedAt} ms`);
