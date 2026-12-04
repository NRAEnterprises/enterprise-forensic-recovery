import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { OAuthAuthorizationBroker, OAuthTransport } from '../src/cloud/oauth.js';
import { CLOUD_ERROR_CODES, CloudError } from '../src/cloud/core.js';

class FakeStore {
  constructor() { this.records = new Map(); }
  async putCredential({ provider, accountId, metadata, secret }) {
    const ref = { schema: 'recovery.cloud-credential-ref/v1', provider, accountId, handleId: `fake:${provider}:${accountId}` };
    this.records.set(ref.handleId, { metadata, secret });
    return ref;
  }
  async getSecret(ref) { return this.records.get(ref.handleId)?.secret; }
  async delete(ref) { this.records.delete(ref.handleId); }
}

class FakeTransport extends OAuthTransport {
  constructor() { super(); this.calls = []; this.responses = []; }
  async request(request) { this.calls.push(request); return this.responses.shift(); }
}

function createBroker({ transport = new FakeTransport(), store = new FakeStore(), clock = () => 1_000 } = {}) {
  return { broker: new OAuthAuthorizationBroker({ provider: 'fake-provider', clientId: 'client-1', authorizeEndpoint: 'https://id.example/authorize', tokenEndpoint: 'https://id.example/token', revokeEndpoint: 'https://id.example/revoke', redirectUri: 'http://127.0.0.1/callback', transport, credentialStore: store, clock, randomBytes: (size) => Buffer.alloc(size, 7) }), transport, store };
}

const token = { status: 200, json: { access_token: 'access-secret', refresh_token: 'refresh-secret', token_type: 'Bearer', account_id: 'account-1', scope: 'files.readonly profile.readonly', expires_in: 3600 } };

function requestInput() { return { requestedScopes: ['files.readonly'], operatorId: 'operator-1' }; }

test('OAuth broker creates PKCE authorization sessions without exposing raw state or verifier', () => {
  const { broker } = createBroker();
  const session = broker.begin(requestInput());
  const url = new URL(session.authorizationUrl);
  assert.equal(session.schema, 'recovery.oauth-session/v1');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('code_challenge').length, 43);
  assert.equal(session.stateHash, crypto.createHash('sha256').update(url.searchParams.get('state')).digest('hex'));
  assert.equal(JSON.stringify(session).includes('verifier'), false);
  assert.equal(JSON.stringify(session).includes('access-secret'), false);
});

test('OAuth broker exchanges code, stores secrets privately, and returns opaque metadata', async () => {
  const setup = createBroker();
  setup.transport.responses.push(token);
  const session = setup.broker.begin(requestInput());
  const state = new URL(session.authorizationUrl).searchParams.get('state');
  const result = await setup.broker.complete(session.sessionId, { code: 'one-time-code', state });
  assert.equal(result.accountId, 'account-1');
  assert.deepEqual(result.grantedScopes, ['files.readonly', 'profile.readonly']);
  assert.equal(JSON.stringify(result).includes('access-secret'), false);
  assert.equal(setup.transport.calls[0].form.code, 'one-time-code');
  assert.equal(setup.transport.calls[0].form.code_verifier.length, 64);
  assert.equal((await setup.store.getSecret(result.credential)).refreshToken, 'refresh-secret');
});

test('OAuth broker rejects state mismatch and consumes the session', async () => {
  const { broker } = createBroker();
  const session = broker.begin(requestInput());
  await assert.rejects(() => broker.complete(session.sessionId, { code: 'code', state: 'wrong' }), (error) => error.code === CLOUD_ERROR_CODES.AUTH_SCOPE_DENIED);
  await assert.rejects(() => broker.complete(session.sessionId, { code: 'code', state: 'wrong' }), (error) => error.code === CLOUD_ERROR_CODES.AUTH_CANCELLED);
});

test('OAuth broker refreshes and revokes credentials without exposing token payloads', async () => {
  const setup = createBroker();
  setup.transport.responses.push(token);
  const session = setup.broker.begin(requestInput());
  const state = new URL(session.authorizationUrl).searchParams.get('state');
  const result = await setup.broker.complete(session.sessionId, { code: 'code', state });
  setup.transport.responses.push({ status: 200, json: { access_token: 'new-access', account_id: 'account-1', scope: 'files.readonly' } });
  const refreshed = await setup.broker.refresh(result.credential);
  assert.equal(refreshed.credential.handleId, result.credential.handleId);
  assert.equal(setup.transport.calls[1].form.refresh_token, 'refresh-secret');
  setup.transport.responses.push({ status: 200, json: {} });
  await setup.broker.revoke(refreshed.credential);
  assert.equal(setup.transport.calls[2].form.token, 'new-access');
  assert.equal(await setup.store.getSecret(result.credential), undefined);
});

test('OAuth broker maps provider token failures to safe CloudErrors', async () => {
  const setup = createBroker();
  setup.transport.responses.push({ status: 400, json: { error: 'invalid_grant', error_description: 'secret details' } });
  const session = setup.broker.begin(requestInput());
  const state = new URL(session.authorizationUrl).searchParams.get('state');
  await assert.rejects(() => setup.broker.complete(session.sessionId, { code: 'code', state }), (error) => {
    assert.ok(error instanceof CloudError);
    assert.equal(error.code, CLOUD_ERROR_CODES.AUTH_SCOPE_DENIED);
    assert.equal(error.toJSON().safeMessage.includes('secret details'), false);
    return true;
  });
});
