#!/usr/bin/env node

import { appendFile, mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { spawn } from 'node:child_process';
import process from 'node:process';

const outputArgumentIndex = process.argv.indexOf('--output');
const OUTPUT_PATH = outputArgumentIndex >= 0
  ? process.argv[outputArgumentIndex + 1]
  : 'teardown-process-diagnostics.txt';
const COMMAND_TIMEOUT_MS = 15_000;
const OVERALL_TIMEOUT_MS = 60_000;
const PER_COMMAND_OUTPUT_BYTES = 512 * 1024;
const TOTAL_OUTPUT_BYTES = 2 * 1024 * 1024;

if (!OUTPUT_PATH || OUTPUT_PATH.startsWith('--')) throw new Error('--output requires a path');

let bytesWritten = 0;
let outputCapped = false;
const startedAt = Date.now();

async function ensureOutput() {
  await mkdir(dirname(OUTPUT_PATH) || '.', { recursive: true });
  await writeFile(OUTPUT_PATH, '', 'utf8');
}

function remainingMs() {
  return Math.max(1, OVERALL_TIMEOUT_MS - (Date.now() - startedAt));
}

async function append(text) {
  if (outputCapped || bytesWritten >= TOTAL_OUTPUT_BYTES) {
    outputCapped = true;
    return;
  }
  const value = Buffer.from(String(text));
  const remaining = TOTAL_OUTPUT_BYTES - bytesWritten;
  const chunk = value.subarray(0, remaining);
  await appendFile(OUTPUT_PATH, chunk);
  bytesWritten += chunk.length;
  if (chunk.length < value.length) {
    outputCapped = true;
    await appendFile(OUTPUT_PATH, Buffer.from('\n[diagnostics truncated at 2 MiB]\n'));
  }
}

function run(command, args = []) {
  return new Promise((resolve) => {
    const timeoutMs = Math.min(COMMAND_TIMEOUT_MS, remainingMs());
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const chunks = [];
    let captured = 0;
    let timedOut = false;
    let capped = false;
    const capture = (chunk) => {
      if (capped) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = PER_COMMAND_OUTPUT_BYTES - captured;
      chunks.push(buffer.subarray(0, remaining));
      captured += Math.min(buffer.length, remaining);
      if (buffer.length > remaining) {
        capped = true;
        try { child.kill('SIGKILL'); } catch { /* command may have exited */ }
      }
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* command may have exited */ }
    }, timeoutMs);
    timer.unref?.();
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ output: `command unavailable: ${error.message}\n`, timedOut: false, capped });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const suffix = timedOut
        ? `\n[command timed out after ${timeoutMs}ms]\n`
        : capped
          ? '\n[command output capped at 512 KiB]\n'
          : '';
      resolve({ output: Buffer.concat(chunks).toString('utf8') + suffix, timedOut, capped, code, signal });
    });
  });
}

async function section(title, command, args = []) {
  await append(`\n=== ${title} ===\n$ ${command} ${args.join(' ')}\n`);
  const result = await run(command, args);
  await append(result.output);
  return result;
}

await ensureOutput();
await append(`diagnostic collection started=${new Date().toISOString()} platform=${process.platform} node=${process.version}\n`);

if (process.platform === 'win32') {
  await section('process table', 'tasklist.exe', ['/V']);
  await section('network connections', 'netstat.exe', ['-ano']);
  await section('PowerShell TCP connections', 'powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'Get-NetTCPConnection | Sort-Object OwningProcess,State,LocalPort | Format-Table -AutoSize | Out-String']);
  await section('open file handles', 'openfiles.exe', ['/query', '/fo', 'csv', '/nh']);
  await section('Sysinternals handle output', 'handle.exe', ['-accepteula', '-nobanner']);
} else {
  await section('system', 'uname', ['-a']);
  await section('process table', 'ps', ['-axo', 'pid,ppid,stat,etime,command']);
  await section('network connections', 'lsof', ['-nP', '-i']);
  await section('open file handles', 'lsof', ['-nP']);
  await section('deleted or unlinked open files', 'lsof', ['-nP', '+L1']);
}

if (Date.now() - startedAt >= OVERALL_TIMEOUT_MS) await append('\n[diagnostic collection reached the 60s overall deadline]\n');
if (outputCapped) await append('[diagnostic collection output was capped]\n');

const outputStat = await stat(OUTPUT_PATH);
if (outputStat.size > TOTAL_OUTPUT_BYTES + 128) throw new Error(`diagnostic output exceeded cap: ${outputStat.size}`);
