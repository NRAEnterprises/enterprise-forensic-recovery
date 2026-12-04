import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLOUD_AUTH_REQUEST_SCHEMA,
  CLOUD_CREDENTIAL_METADATA_SCHEMA,
  CLOUD_CREDENTIAL_REF_SCHEMA,
  AuthorizationBrokerInterface,
  CredentialStoreInterface,
  assertSecretFree,
  authError,
  createAuthorizationRequest,
  credentialMetadataFromAuthorization,
  validateAuthorizationRequest,
  validateAuthorizationResult,
  validateCredentialMetadata,
  validateCredentialRef,
} from '../src/cloud/auth.js';
import { CLOUD_ERROR_CODES, CloudError } from '../src/cloud/core.js';

const subjectHash = 'a'.repeat(64);
const stateHash = 'b'.repeat(64);
const baseRequest = { provider: 'fake-provider', requestedScopes: ['provider.readonly'], stateHash, operatorId: 'operator-1' };
const baseResult = { provider: 'fake-provider', accountId: 'account-1', subjectHash, grantedScopes: ['provider.readonly'], authorizationRecordId: 'auth-1', credential: { schema: CLOUD_CREDENTIAL_REF_SCHEMA, provider: 'fake-provider', accountId: 'account-1', handleId: 'keychain:handle-1' } };

test('authorization requests are read-only, PKCE-required, and state-hash-only', () => {
  const request = createAuthorizationRequest(baseRequest);
  assert.equal(request.schema, CLOUD_AUTH_REQUEST_SCHEMA);
  assert.equal(request.accessMode, 'read-only');
  assert.equal(request.pkce, true);
  assert.throws(() => createAuthorizationRequest({ ...baseRequest, accessMode: 'read-write' }), (error) => error.code === CLOUD_ERROR_CODES.POLICY_CLOUD_DENIED);
  assert.throws(() => createAuthorizationRequest({ ...baseRequest, pkce: false }), (error) => error.code === CLOUD_ERROR_CODES.AUTH_SCOPE_DENIED);
  assert.throws(() => createAuthorizationRequest({ ...baseRequest, state: 'raw-secret-state', stateHash: undefined }), /stateHash/);
});

test('authorization requests and results reject secret-bearing fields', () => {
  assert.throws(() => createAuthorizationRequest({ ...baseRequest, clientSecret: 'never-accept' }), /Secret-bearing/);
  assert.throws(() => validateAuthorizationResult({ ...baseResult, accessToken: 'never-accept' }), /Secret-bearing/);
  assert.throws(() => assertSecretFree({ nested: { refresh_token: 'secret' } }), /Secret-bearing/);
});

test('authorization results produce opaque credential references and metadata only', () => {
  const result = validateAuthorizationResult(baseResult);
  assert.equal(result.schema, 'recovery.cloud-auth-result/v1');
  assert.equal(result.credential.handleId, 'keychain:handle-1');
  const metadata = credentialMetadataFromAuthorization(result);
  assert.equal(metadata.schema, CLOUD_CREDENTIAL_METADATA_SCHEMA);
  assert.deepEqual(metadata.scopes, ['provider.readonly']);
  assert.equal(JSON.stringify(result).includes('token'), false);
});

test('credential metadata and references validate stable identities', () => {
  const ref = validateCredentialRef(baseResult.credential);
  assert.equal(ref.schema, CLOUD_CREDENTIAL_REF_SCHEMA);
  const metadata = validateCredentialMetadata({ provider: 'fake-provider', accountId: 'account-1', subjectHash, scopes: ['provider.readonly'] });
  assert.equal(metadata.subjectHash, subjectHash);
  assert.throws(() => validateCredentialMetadata({ provider: 'fake-provider', accountId: 'account-1', subjectHash: 'not-hash', scopes: ['read'] }), /metadata/);
  assert.throws(() => validateCredentialRef({ schema: CLOUD_CREDENTIAL_REF_SCHEMA, provider: 'fake-provider', accountId: 'account-1', handleId: 'x', password: 'bad' }), /Secret-bearing/);
});

test('authorization validation rejects altered or incomplete requests', () => {
  assert.deepEqual(validateAuthorizationRequest(createAuthorizationRequest(baseRequest)), createAuthorizationRequest(baseRequest));
  assert.throws(() => validateAuthorizationRequest({ ...baseRequest, schema: 'wrong/v1' }), /schema/);
  assert.throws(() => validateAuthorizationResult({ ...baseResult, grantedScopes: [] }), /granted scopes/);
});

test('credential store and authorization broker interfaces fail explicitly', async () => {
  const store = new CredentialStoreInterface();
  const broker = new AuthorizationBrokerInterface();
  await assert.rejects(() => store.get(), /not implemented/);
  await assert.rejects(() => store.put(), /not implemented/);
  await assert.rejects(() => store.delete(), /not implemented/);
  await assert.rejects(() => store.list(), /not implemented/);
  await assert.rejects(() => broker.authorize(), /not implemented/);
  await assert.rejects(() => broker.refresh(), /not implemented/);
  await assert.rejects(() => broker.revoke(), /not implemented/);
});

test('authorization failures are structured and safe to serialize', () => {
  const error = authError({ provider: 'fake-provider', code: CLOUD_ERROR_CODES.AUTH_REVOKED, safeMessage: 'Authorization was revoked.' });
  assert.ok(error instanceof CloudError);
  assert.equal(error.toJSON().secretRedacted, true);
  assert.equal(error.toJSON().safeMessage, 'Authorization was revoked.');
});
