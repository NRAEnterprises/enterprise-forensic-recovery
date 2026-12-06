import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { OAuthAuthorizationBroker } from '../src/cloud/oauth.js';
import { createDownloadCheckpoint, hashOpaqueSubject, CLOUD_ERROR_CODES } from '../src/cloud/core.js';
import { ProviderAdapter, providerErrorFromResponse, validateAccountContext, validateProviderPage } from '../src/cloud/provider.js';

class MemoryCredentialStore {
  constructor() { this.records = new Map(); }
  async putCredential({ provider, accountId, metadata, secret }) {
    const ref = { schema: 'recovery.cloud-credential-ref/v1', provider, accountId, handleId: `memory:${provider}:${accountId}` };
    this.records.set(ref.handleId, { metadata, secret });
    return ref;
  }
  async get(provider, accountId) {
    if (!accountId) return null;
    const ref = { schema: 'recovery.cloud-credential-ref/v1', provider, accountId, handleId: `memory:${provider}:${accountId}` };
    const record = this.records.get(ref.handleId);
    return record ? [ref, record.metadata] : null;
  }
  async getSecret(ref) { return this.records.get(ref.handleId)?.secret; }
  async delete(ref) { this.records.delete(ref.handleId); }
}

class SimulatedCloudTransport {
  constructor() { this.calls = []; this.oauthResponses = []; }
  async request(request) {
    this.calls.push(request);
    if (request.url.endsWith('/oauth/token')) return this.oauthResponses.shift();
    const auth = request.headers?.authorization;
    if (auth !== 'Bearer access-token-1') return { status: 401, json: { error: 'invalid_token' } };
    if (request.url.endsWith('/account')) return { status: 200, json: { provider: 'simulated-drive', subjectHash: hashOpaqueSubject('account-1'), displayName: 'Evidence Account', scopes: ['drive.readonly'] } };
    if (request.url.endsWith('/files?pageToken=next-page')) return { status: 200, json: { items: [{ provider: 'simulated-drive', objectId: 'file-2', name: 'second.bin', mimeType: 'application/octet-stream', size: 3 }], nextCursor: null } };
    if (request.url.endsWith('/files')) return { status: 200, json: { items: [{ provider: 'simulated-drive', objectId: 'file-1', name: 'evidence.txt', mimeType: 'text/plain', size: 13 }], nextCursor: 'next-page' } };
    if (request.url.endsWith('/files/file-1/versions')) return { status: 200, json: { items: [{ provider: 'simulated-drive', objectId: 'file-1', versionId: 'v1', size: 13 }, { provider: 'simulated-drive', objectId: 'file-1', versionId: 'v2', size: 13 }], nextCursor: null } };
    if (request.url.endsWith('/files/file-1?alt=media&version=v2')) return { status: 200, body: Buffer.from('evidence-data') };
    if (request.url.endsWith('/files/file-1')) return { status: 200, json: { provider: 'simulated-drive', objectId: 'file-1', name: 'evidence.txt', mimeType: 'text/plain', size: 13, version: 'v2' } };
    return { status: 404, json: { error: 'not_found' } };
  }
}

class SimulatedDriveAdapter extends ProviderAdapter {
  constructor(options) {
    super({ ...options, providerId: 'simulated-drive', capabilities: { listSources: true, objectMetadata: true, versions: true, resumableDownloads: true, providerChecksums: ['sha256'], exports: [] } });
  }
  async #authorized(reference) {
    const { credentialStore } = this.requireAuthorization();
    const secret = await credentialStore.getSecret(reference);
    if (!secret?.accessToken) throw providerErrorFromResponse({ provider: this.providerId, status: 401 });
    return { authorization: `Bearer ${secret.accessToken}` };
  }
  async getAccountContext(reference) {
    const response = await this.requireTransport().request({ method: 'GET', url: 'https://api.example/account', headers: await this.#authorized(reference) });
    if (response.status !== 200) throw providerErrorFromResponse({ provider: this.providerId, status: response.status });
    return validateAccountContext(response.json);
  }
  async listSources(reference, query = {}, cursor = null) {
    const response = await this.requireTransport().request({ method: 'GET', url: `https://api.example/files${cursor ? `?pageToken=${cursor}` : ''}`, headers: await this.#authorized(reference), query });
    if (response.status !== 200) throw providerErrorFromResponse({ provider: this.providerId, status: response.status });
    return validateProviderPage(response.json);
  }
  async getObject(reference, objectId) {
    const response = await this.requireTransport().request({ method: 'GET', url: `https://api.example/files/${objectId}`, headers: await this.#authorized(reference) });
    if (response.status !== 200) throw providerErrorFromResponse({ provider: this.providerId, status: response.status, objectId });
    return validateProviderPage({ items: [response.json], nextCursor: null }).items[0];
  }
  async listVersions(reference, objectId) {
    const response = await this.requireTransport().request({ method: 'GET', url: `https://api.example/files/${objectId}/versions`, headers: await this.#authorized(reference) });
    if (response.status !== 200) throw providerErrorFromResponse({ provider: this.providerId, status: response.status, objectId });
    return validateProviderPage(response.json, 'version');
  }
  async downloadObject(reference, objectId, versionId) {
    const response = await this.requireTransport().request({ method: 'GET', url: `https://api.example/files/${objectId}?alt=media&version=${versionId}`, headers: await this.#authorized(reference) });
    if (response.status !== 200) throw providerErrorFromResponse({ provider: this.providerId, status: response.status, objectId });
    const bytes = Buffer.from(response.body);
    const localSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    return { bytes, checkpoint: createDownloadCheckpoint({ provider: this.providerId, objectId, versionId, committedBytes: bytes.length, localSha256, destination: 'case/evidence.txt' }) };
  }
}

function createSetup() {
  const transport = new SimulatedCloudTransport();
  const credentialStore = new MemoryCredentialStore();
  const broker = new OAuthAuthorizationBroker({ provider: 'simulated-drive', clientId: 'test-client', authorizeEndpoint: 'https://login.example/authorize', tokenEndpoint: 'https://login.example/oauth/token', redirectUri: 'http://127.0.0.1/callback', transport, credentialStore, randomBytes: (size) => Buffer.alloc(size, 9), clock: () => 10_000 });
  const adapter = new SimulatedDriveAdapter({ transport, credentialStore, authorizationBroker: broker });
  return { transport, credentialStore, broker, adapter };
}

async function authorize(setup) {
  setup.transport.oauthResponses.push({ status: 200, json: { access_token: 'access-token-1', refresh_token: 'refresh-token-1', account_id: 'account-1', scope: 'drive.readonly', expires_in: 3600 } });
  const session = setup.broker.begin({ requestedScopes: ['drive.readonly'], operatorId: 'integration-test' });
  const state = new URL(session.authorizationUrl).searchParams.get('state');
  const result = await setup.broker.complete(session.sessionId, { code: 'simulated-code', state });
  return { result, reference: result.credential };
}

test('cloud ingestion E2E: simulated OAuth through paginated inventory, version pinning, and hashed download', async () => {
  const setup = createSetup();
  const authorization = await authorize(setup);
  const context = await setup.adapter.getAccountContext(authorization.reference);
  assert.equal(context.provider, 'simulated-drive');
  assert.equal(context.subjectHash, hashOpaqueSubject('account-1'));

  const firstPage = await setup.adapter.listSources(authorization.reference, { pageSize: 1 });
  const secondPage = await setup.adapter.listSources(authorization.reference, { pageSize: 1 }, firstPage.nextCursor);
  assert.equal(firstPage.items[0].summary.objectId, 'file-1');
  assert.equal(secondPage.items[0].summary.objectId, 'file-2');
  assert.equal(firstPage.hasMore, true);
  assert.equal(secondPage.hasMore, false);

  const object = await setup.adapter.getObject(authorization.reference, 'file-1');
  const versions = await setup.adapter.listVersions(authorization.reference, object.summary.objectId);
  const downloaded = await setup.adapter.downloadObject(authorization.reference, object.summary.objectId, versions.items[1].versionId);
  assert.equal(downloaded.bytes.toString(), 'evidence-data');
  assert.equal(downloaded.checkpoint.versionId, 'v2');
  assert.equal(downloaded.checkpoint.committedBytes, 13);
  assert.equal(downloaded.checkpoint.localSha256, crypto.createHash('sha256').update('evidence-data').digest('hex'));
  assert.equal(setup.adapter.capabilities().readOnly, true);
  assert.equal(JSON.stringify(authorization.result).includes('access-token-1'), false);
});

test('cloud ingestion E2E: expired or invalid OAuth tokens fail closed at provider boundary', async () => {
  const setup = createSetup();
  const authorization = await authorize(setup);
  const stored = setup.credentialStore.records.get(authorization.reference.handleId);
  stored.secret.accessToken = 'expired-token';
  await assert.rejects(() => setup.adapter.listSources(authorization.reference), (error) => error.code === CLOUD_ERROR_CODES.AUTH_TOKEN_EXPIRED);
  assert.equal(setup.adapter.capabilities().readOnly, true);
  assert.equal(setup.transport.calls.filter((call) => call.url.endsWith('/files')).length, 1);
});
