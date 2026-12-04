import { CLOUD_ERROR_CODES, CloudError, CredentialStore, AuthorizationBroker } from './core.js';

export const CLOUD_AUTH_REQUEST_SCHEMA = 'recovery.cloud-auth-request/v1';
export const CLOUD_AUTH_RESULT_SCHEMA = 'recovery.cloud-auth-result/v1';
export const CLOUD_CREDENTIAL_METADATA_SCHEMA = 'recovery.cloud-credential-metadata/v1';
export const CLOUD_CREDENTIAL_REF_SCHEMA = 'recovery.cloud-credential-ref/v1';

const SECRET_KEY = /(access.?token|refresh.?token|id.?token|client.?secret|authorization.?code|password|private.?key|secret)/i;
const REDIRECT_MODES = new Set(['loopback', 'injected-broker']);

export class CredentialStoreInterface extends CredentialStore {
  async list() { throw new Error('CredentialStore.list() is not implemented'); }
}

export class AuthorizationBrokerInterface extends AuthorizationBroker {
  async authorize() { throw new Error('AuthorizationBroker.authorize() is not implemented'); }
  async refresh() { throw new Error('AuthorizationBroker.refresh() is not implemented'); }
  async revoke() { throw new Error('AuthorizationBroker.revoke() is not implemented'); }
}

export function assertSecretFree(value, path = '$') {
  if (value === null || value === undefined) return value;
  if (typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (SECRET_KEY.test(key)) throw new CloudError({ code: CLOUD_ERROR_CODES.AUTH_ACCOUNT_MISMATCH, category: 'authorization', safeMessage: `Secret-bearing field is not permitted in public cloud auth data: ${path}.${key}` });
      assertSecretFree(child, `${path}.${key}`);
    }
  }
  return value;
}

export function createAuthorizationRequest(input = {}) {
  assertSecretFree(input);
  const { provider, requestedScopes, accessMode = 'read-only', accountHint = null, interactive = true, redirectMode = 'injected-broker', pkce = true, stateHash, operatorId, ticket = null } = input;
  if (typeof provider !== 'string' || !provider) throw new TypeError('Authorization provider is required');
  if (!Array.isArray(requestedScopes) || requestedScopes.length === 0 || requestedScopes.some((scope) => typeof scope !== 'string' || !scope)) throw new TypeError('Authorization requires explicit scopes');
  if (accessMode !== 'read-only') throw new CloudError({ code: CLOUD_ERROR_CODES.POLICY_CLOUD_DENIED, category: 'policy', provider, safeMessage: 'Only read-only cloud authorization is supported.' });
  if (!REDIRECT_MODES.has(redirectMode)) throw new TypeError('Unsupported authorization redirect mode');
  if (pkce !== true) throw new CloudError({ code: CLOUD_ERROR_CODES.AUTH_SCOPE_DENIED, category: 'authorization', provider, safeMessage: 'Authorization requires PKCE.' });
  if (typeof stateHash !== 'string' || !/^[a-f0-9]{64}$/.test(stateHash)) throw new TypeError('Authorization requires a SHA-256 stateHash; raw state is not accepted');
  if (typeof operatorId !== 'string' || !operatorId) throw new TypeError('Authorization operatorId is required');
  return Object.freeze({ schema: CLOUD_AUTH_REQUEST_SCHEMA, provider, requestedScopes: [...requestedScopes], accessMode, accountHint, interactive: interactive !== false, redirectMode, pkce: true, stateHash, operatorId, ticket });
}

export function validateCredentialRef(value) {
  assertSecretFree(value);
  if (!value || value.schema !== CLOUD_CREDENTIAL_REF_SCHEMA || typeof value.provider !== 'string' || typeof value.accountId !== 'string' || typeof value.handleId !== 'string') throw new TypeError('Invalid opaque credential reference');
  return Object.freeze({ schema: CLOUD_CREDENTIAL_REF_SCHEMA, provider: value.provider, accountId: value.accountId, handleId: value.handleId });
}

export function validateCredentialMetadata(value) {
  assertSecretFree(value);
  if (!value || typeof value !== 'object' || typeof value.provider !== 'string' || typeof value.accountId !== 'string' || typeof value.subjectHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.subjectHash)) throw new TypeError('Invalid credential metadata');
  if (!Array.isArray(value.scopes) || value.scopes.length === 0) throw new TypeError('Credential metadata requires scopes');
  return Object.freeze({ schema: CLOUD_CREDENTIAL_METADATA_SCHEMA, provider: value.provider, accountId: value.accountId, subjectHash: value.subjectHash, scopes: [...value.scopes], expiresAt: value.expiresAt ?? null });
}

export function validateAuthorizationResult(value) {
  assertSecretFree(value);
  if (!value || typeof value !== 'object' || typeof value.provider !== 'string' || typeof value.accountId !== 'string' || typeof value.subjectHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.subjectHash) || typeof value.authorizationRecordId !== 'string') throw new TypeError('Invalid authorization result');
  if (!Array.isArray(value.grantedScopes) || value.grantedScopes.length === 0) throw new TypeError('Authorization result requires granted scopes');
  const credential = validateCredentialRef(value.credential);
  return Object.freeze({ schema: CLOUD_AUTH_RESULT_SCHEMA, provider: value.provider, accountId: value.accountId, subjectHash: value.subjectHash, grantedScopes: [...value.grantedScopes], authorizationRecordId: value.authorizationRecordId, credential });
}

export function validateAuthorizationRequest(value) {
  assertSecretFree(value);
  if (!value || value.schema !== CLOUD_AUTH_REQUEST_SCHEMA) throw new TypeError('Invalid authorization request schema');
  return createAuthorizationRequest(value);
}

export function credentialMetadataFromAuthorization(result) {
  const normalized = validateAuthorizationResult(result);
  return validateCredentialMetadata({ provider: normalized.provider, accountId: normalized.accountId, subjectHash: normalized.subjectHash, scopes: normalized.grantedScopes });
}

export function authError({ provider, code = CLOUD_ERROR_CODES.AUTH_REQUIRED, safeMessage = 'Cloud authorization failed.', retryable = false, remediation = null } = {}) {
  return new CloudError({ provider, code, category: 'authorization', safeMessage, retryable, remediation });
}

export { CredentialStore, AuthorizationBroker };
