import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ENTERPRISE_REF_PREFIX,
  KEYCHAIN_REF_PREFIX,
  EnterpriseSecretManagerCredentialStore,
  OsKeychainCredentialStore,
  storageAdapterInfo,
} from '../src/cloud/storage.js';
import { CLOUD_ERROR_CODES } from '../src/cloud/core.js';

const metadata = { provider: 'fake-provider', accountId: 'account-1', subjectHash: 'a'.repeat(64), scopes: ['provider.readonly'] };

function fakeKeychainRunner() {
  const records = new Map();
  return async (command, args, options = {}) => {
    const service = args[args.indexOf('service') + 1] || args[args.indexOf('-s') + 1];
    const account = args[args.indexOf('account') + 1] || args[args.indexOf('-a') + 1];
    const key = `${service}:${account}`;
    if (args.includes('store') || args.includes('add-generic-password')) {
      records.set(key, options.input || args[args.indexOf('-w') + 1]);
      return { stdout: '', stderr: '' };
    }
    if (args.includes('lookup') || args.includes('find-generic-password')) {
      if (!records.has(key)) throw new Error('missing');
      return { stdout: records.get(key), stderr: '' };
    }
    if (args.includes('clear') || args.includes('delete-generic-password')) {
      records.delete(key);
      return { stdout: '', stderr: '' };
    }
    throw new Error(`unexpected command ${command}`);
  };
}

test('OS keychain adapter stores only opaque references publicly and retrieves private payloads through the adapter', async () => {
  const store = new OsKeychainCredentialStore({ platform: 'linux', runner: fakeKeychainRunner() });
  const ref = await store.putCredential({ provider: 'fake-provider', accountId: 'account-1', metadata, secret: { accessToken: 'private-token' } });
  assert.ok(ref.handleId.startsWith(KEYCHAIN_REF_PREFIX));
  assert.equal(JSON.stringify(ref).includes('private-token'), false);
  const found = await store.get('fake-provider', 'account-1');
  assert.equal(found[1].subjectHash, metadata.subjectHash);
  assert.deepEqual(await store.getSecret(ref), { accessToken: 'private-token' });
  await store.delete(ref);
  await assert.rejects(() => store.getSecret(ref), (error) => error.code === CLOUD_ERROR_CODES.AUTH_REQUIRED);
});

test('OS keychain adapter refuses unsupported platforms without attempting storage', () => {
  assert.throws(() => new OsKeychainCredentialStore({ platform: 'plan9' }), /No supported OS keychain/);
});

test('enterprise secret manager adapter delegates secret operations to an injected client', async () => {
  const records = new Map();
  const client = {
    async put(key, value) { records.set(key, value); },
    async get(key) { return records.get(key) || null; },
    async delete(key) { records.delete(key); },
    async list() { return [...records.values()]; },
  };
  const store = new EnterpriseSecretManagerCredentialStore({ client, namespace: 'test-vault' });
  const ref = await store.putCredential({ provider: 'fake-provider', accountId: 'account-1', metadata, secret: 'private-token' });
  assert.ok(ref.handleId.startsWith(ENTERPRISE_REF_PREFIX));
  assert.equal(JSON.stringify(ref).includes('private-token'), false);
  assert.equal(await store.getSecret(ref), 'private-token');
  assert.deepEqual((await store.get('fake-provider', 'account-1'))[1].scopes, metadata.scopes);
  assert.equal((await store.list('fake-provider')).length, 1);
  await store.delete(ref);
  assert.equal(await store.getSecret(ref).catch(() => null), null);
});

test('secret manager client must provide required operations', () => {
  assert.throws(() => new EnterpriseSecretManagerCredentialStore({ client: {} }), /must implement/);
});

test('storage adapter metadata is non-secret and serializable', () => {
  const store = new OsKeychainCredentialStore({ platform: 'linux', runner: fakeKeychainRunner() });
  const info = storageAdapterInfo(store);
  assert.equal(info.schema, 'recovery.cloud-credential-storage/v1');
  assert.equal(info.adapter, 'OsKeychainCredentialStore');
});
