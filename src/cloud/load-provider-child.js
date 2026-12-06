const [moduleSpecifier, exportName = 'default'] = process.argv.slice(2);

function send(message) {
  if (process.connected) process.send(message);
}

let provider;
try {
  const module = await import(moduleSpecifier);
  provider = module[exportName];
  if (typeof provider !== 'function') throw new TypeError(`load provider export ${exportName} is not a function`);
} catch (error) {
  if (process.connected) {
    process.send({ type: 'startup-error', message: error.message, name: error.name }, () => process.disconnect?.());
  }
  process.exitCode = 1;
}

process.on('message', async (message) => {
  if (process.exitCode !== undefined || message?.type !== 'sample') return;
  try {
    const value = await provider(message.context);
    send({ type: 'result', value });
  } catch (error) {
    send({ type: 'error', message: error.message, name: error.name });
  } finally {
    process.disconnect?.();
  }
});
