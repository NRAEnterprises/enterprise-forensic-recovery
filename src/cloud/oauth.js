import crypto from 'node:crypto';
import { AuthorizationBrokerInterface, createAuthorizationRequest, validateAuthorizationResult, validateCredentialRef } from './auth.js';
import { CLOUD_ERROR_CODES, CloudError } from './core.js';

export const OAUTH_BROKER_SCHEMA = 'recovery.oauth-broker/v1';
export const OAUTH_SESSION_SCHEMA = 'recovery.oauth-session/v1';

function base64url(buffer) { return Buffer.from(buffer).toString('base64url'); }
function sha256(value) { return crypto.createHash('sha256').update(value).digest(); }
function safeProviderError(provider, response, fallbackCode = CLOUD_ERROR_CODES.PROVIDER_UNAVAILABLE) {
  const status = response?.status ?? null;
  const code = status === 400 ? CLOUD_ERROR_CODES.AUTH_SCOPE_DENIED : status === 401 ? CLOUD_ERROR_CODES.AUTH_TOKEN_EXPIRED : fallbackCode;
  return new CloudError({ provider, code, category: 'authorization', providerStatus: status, retryable: status >= 500 || status === 429, safeMessage: `OAuth provider rejected the authorization request with ${code}.` });
}

export class OAuthTransport {
  async request() { throw new Error('OAuthTransport.request() is not implemented'); }
}

export class OAuthAuthorizationBroker extends AuthorizationBrokerInterface {
  constructor({ provider, clientId, authorizeEndpoint, tokenEndpoint, revokeEndpoint = null, redirectUri, transport, credentialStore, clock = () => Date.now(), randomBytes = (size) => crypto.randomBytes(size), sessionTtlMs = 10 * 60 * 1000 } = {}) {
    super();
    if (typeof provider !== 'string' || !provider) throw new TypeError('OAuth provider is required');
    if (typeof clientId !== 'string' || !clientId) throw new TypeError('OAuth clientId is required');
    if (!/^https?:\/\//.test(authorizeEndpoint || '') || !/^https?:\/\//.test(tokenEndpoint || '')) throw new TypeError('OAuth endpoints must be HTTPS or HTTP URLs');
    if (typeof redirectUri !== 'string' || !redirectUri) throw new TypeError('OAuth redirectUri is required');
    if (!transport || typeof transport.request !== 'function') throw new TypeError('OAuth transport must implement request');
    if (!credentialStore || typeof credentialStore.putCredential !== 'function' || typeof credentialStore.getSecret !== 'function' || typeof credentialStore.delete !== 'function') throw new TypeError('Credential store must implement putCredential, getSecret, and delete');
    if (!Number.isSafeInteger(sessionTtlMs) || sessionTtlMs <= 0) throw new TypeError('sessionTtlMs must be positive');
    this.provider = provider;
    this.clientId = clientId;
    this.authorizeEndpoint = authorizeEndpoint;
    this.tokenEndpoint = tokenEndpoint;
    this.revokeEndpoint = revokeEndpoint;
    this.redirectUri = redirectUri;
    this.transport = transport;
    this.credentialStore = credentialStore;
    this.clock = clock;
    this.randomBytes = randomBytes;
    this.sessionTtlMs = sessionTtlMs;
    this.sessions = new Map();
  }

  begin(requestInput) {
    const state = base64url(this.randomBytes(32));
    const verifier = base64url(this.randomBytes(48));
    const stateHash = crypto.createHash('sha256').update(state).digest('hex');
    if (requestInput?.stateHash !== undefined && requestInput.stateHash !== stateHash) throw new CloudError({ code: CLOUD_ERROR_CODES.AUTH_SCOPE_DENIED, category: 'authorization', provider: this.provider, safeMessage: 'Authorization state hash does not match the broker-generated state.' });
    const request = createAuthorizationRequest({ ...requestInput, provider: this.provider, stateHash });
    const sessionId = base64url(this.randomBytes(24));
    const expiresAt = this.clock() + this.sessionTtlMs;
    this.sessions.set(sessionId, { state, verifier, request, expiresAt });
    const url = new URL(this.authorizeEndpoint);
    url.searchParams.set('client_id', this.clientId);
    url.searchParams.set('redirect_uri', this.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', request.requestedScopes.join(' '));
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', base64url(sha256(verifier)));
    url.searchParams.set('code_challenge_method', 'S256');
    if (request.accountHint) url.searchParams.set('login_hint', request.accountHint);
    return Object.freeze({ schema: OAUTH_SESSION_SCHEMA, broker: OAUTH_BROKER_SCHEMA, provider: this.provider, sessionId, authorizationUrl: url.toString(), stateHash: request.stateHash, expiresAt });
  }

  async complete(sessionId, { code, state } = {}) {
    const session = this.sessions.get(sessionId);
    this.sessions.delete(sessionId);
    if (!session || this.clock() > session.expiresAt) throw new CloudError({ code: CLOUD_ERROR_CODES.AUTH_CANCELLED, category: 'authorization', provider: this.provider, safeMessage: 'OAuth authorization session is missing or expired.' });
    if (typeof code !== 'string' || !code || typeof state !== 'string' || state !== session.state) throw new CloudError({ code: CLOUD_ERROR_CODES.AUTH_SCOPE_DENIED, category: 'authorization', provider: this.provider, safeMessage: 'OAuth state validation failed.' });
    const response = await this.transport.request({ method: 'POST', url: this.tokenEndpoint, form: { grant_type: 'authorization_code', code, client_id: this.clientId, redirect_uri: this.redirectUri, code_verifier: session.verifier } });
    if (!response || response.status < 200 || response.status >= 300) throw safeProviderError(this.provider, response);
    return this.#storeTokenResponse(response.json, session.request);
  }

  async authorize(requestInput, authorization = {}) {
    const session = this.begin(requestInput);
    return this.complete(session.sessionId, authorization);
  }

  async refresh(reference) {
    const ref = validateCredentialRef(reference);
    if (ref.provider !== this.provider) throw new CloudError({ code: CLOUD_ERROR_CODES.AUTH_ACCOUNT_MISMATCH, category: 'authorization', provider: this.provider, safeMessage: 'Credential provider does not match the OAuth broker.' });
    const secret = await this.credentialStore.getSecret(ref);
    if (!secret || typeof secret !== 'object' || typeof secret.refreshToken !== 'string') throw new CloudError({ code: CLOUD_ERROR_CODES.AUTH_TOKEN_EXPIRED, category: 'authorization', provider: this.provider, safeMessage: 'Stored credential has no refresh capability.' });
    const response = await this.transport.request({ method: 'POST', url: this.tokenEndpoint, form: { grant_type: 'refresh_token', refresh_token: secret.refreshToken, client_id: this.clientId } });
    if (!response || response.status < 200 || response.status >= 300) throw safeProviderError(this.provider, response, CLOUD_ERROR_CODES.AUTH_TOKEN_EXPIRED);
    const next = { ...response.json, refreshToken: response.json?.refresh_token || secret.refreshToken };
    return this.#storeTokenResponse(next, { requestedScopes: secret.scopes || [], operatorId: secret.operatorId || 'refresh' }, ref);
  }

  async revoke(reference) {
    const ref = validateCredentialRef(reference);
    const secret = await this.credentialStore.getSecret(ref);
    try {
      if (this.revokeEndpoint && secret?.accessToken) {
        const response = await this.transport.request({ method: 'POST', url: this.revokeEndpoint, form: { token: secret.accessToken, client_id: this.clientId } });
        if (!response || response.status < 200 || response.status >= 300) throw safeProviderError(this.provider, response, CLOUD_ERROR_CODES.AUTH_REVOKED);
      }
    } finally {
      await this.credentialStore.delete(ref);
    }
  }

  async #storeTokenResponse(token, request, existingRef = null) {
    if (!token || typeof token !== 'object' || typeof token.access_token !== 'string') throw new CloudError({ code: CLOUD_ERROR_CODES.AUTH_TOKEN_EXPIRED, category: 'authorization', provider: this.provider, safeMessage: 'OAuth token response did not contain an access token.' });
    const accountId = token.account_id || token.subject || token.accountId;
    if (typeof accountId !== 'string' || !accountId) throw new CloudError({ code: CLOUD_ERROR_CODES.AUTH_ACCOUNT_MISMATCH, category: 'authorization', provider: this.provider, safeMessage: 'OAuth token response did not identify an account.' });
    const scopes = token.scope ? String(token.scope).split(/\s+/).filter(Boolean) : (request.requestedScopes || []);
    if (!scopes.length) throw new CloudError({ code: CLOUD_ERROR_CODES.AUTH_SCOPE_DENIED, category: 'authorization', provider: this.provider, safeMessage: 'OAuth token response did not grant any scopes.' });
    const subjectHash = typeof token.subject_hash === 'string' && /^[a-f0-9]{64}$/.test(token.subject_hash) ? token.subject_hash : crypto.createHash('sha256').update(accountId).digest('hex');
    const authorizationRecordId = token.authorization_record_id || base64url(this.randomBytes(18));
    const metadata = { provider: this.provider, accountId, subjectHash, scopes, expiresAt: token.expires_in ? new Date(this.clock() + Number(token.expires_in) * 1000).toISOString() : null };
    const secret = { accessToken: token.access_token, refreshToken: token.refresh_token || null, tokenType: token.token_type || 'Bearer', scopes, operatorId: request.operatorId || 'oauth' };
    const credential = existingRef || await this.credentialStore.putCredential({ provider: this.provider, accountId, metadata, secret });
    if (existingRef) await this.credentialStore.putCredential({ provider: this.provider, accountId, metadata, secret });
    return validateAuthorizationResult({ provider: this.provider, accountId, subjectHash, grantedScopes: scopes, authorizationRecordId, credential });
  }
}
