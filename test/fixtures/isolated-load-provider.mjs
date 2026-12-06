export async function sample({ mode = 'value', value = 0.37, delayMs = 0 } = {}) {
  if (mode === 'hang') return new Promise(() => {});
  if (mode === 'exit') process.exit(23);
  if (mode === 'uncaught') {
    setImmediate(() => { throw new Error('simulated uncaught isolated-provider exception'); });
    return new Promise(() => {});
  }
  if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
  return value;
}
