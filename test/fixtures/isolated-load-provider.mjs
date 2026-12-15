import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
export async function sample({ mode = 'value', value = 0.37, delayMs = 0, markerPath } = {}) {
  if (mode === 'hang') return new Promise(() => {});
  if (mode === 'grandchild-hang') {
    if (typeof markerPath !== 'string' || markerPath.length === 0) throw new TypeError('markerPath is required for grandchild-hang');
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    writeFileSync(markerPath, String(grandchild.pid), 'utf8');
    return new Promise(() => {});
  }
  if (mode === 'exit') process.exit(23);
  if (mode === 'uncaught') {
    setImmediate(() => { throw new Error('simulated uncaught isolated-provider exception'); });
    return new Promise(() => {});
  }
  if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
  return value;
}
