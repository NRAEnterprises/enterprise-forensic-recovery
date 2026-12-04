import {
  CLOUD_ERROR_CODES,
  CloudConnector,
  CloudError,
  validateCloudObjectSummary,
  validateCloudVersion,
  validatePage,
} from './core.js';

export const PROVIDER_ADAPTER_SCHEMA = 'recovery.cloud-provider-adapter/v1';
export const PROVIDER_TRANSPORT_SCHEMA = 'recovery.cloud-provider-transport/v1';

const REQUIRED_CAPABILITIES = ['provider', 'apiVersion', 'readOnly', 'listSources', 'objectMetadata', 'versions', 'resumableDownloads', 'providerChecksums', 'exports'];

export class ProviderTransport {
  async request() {
    throw new Error('ProviderTransport.request() is not implemented');
  }
}

export class ProviderAdapter extends CloudConnector {
  constructor({ providerId, apiVersion = 'v1', capabilities = {}, transport = null, credentialStore = null, authorizationBroker = null } = {}) {
    super();
    if (typeof providerId !== 'string' || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(providerId)) throw new TypeError('providerId must be a lowercase opaque provider identifier');
    this._providerId = providerId;
    this._apiVersion = apiVersion;
    this.transport = transport;
    this.credentialStore = credentialStore;
    this.authorizationBroker = authorizationBroker;
    this._capabilities = validateProviderCapabilities({ provider: providerId, apiVersion, readOnly: true, ...capabilities });
  }

  get providerId() { return this._providerId; }

  capabilities() { return this._capabilities; }

  async getAccountContext() { throw new Error(`${this.providerId}.getAccountContext() is not implemented`); }
  async listSources() { throw new Error(`${this.providerId}.listSources() is not implemented`); }
  async getObject() { throw new Error(`${this.providerId}.getObject() is not implemented`); }
  async listVersions() { throw new Error(`${this.providerId}.listVersions() is not implemented`); }
  async pinVersion() { throw new Error(`${this.providerId}.pinVersion() is not implemented`); }
  async downloadObject() { throw new Error(`${this.providerId}.downloadObject() is not implemented`); }
  async revoke() { throw new Error(`${this.providerId}.revoke() is not implemented`); }

  requireTransport() {
    if (!this.transport || typeof this.transport.request !== 'function') throw new CloudError({ code: CLOUD_ERROR_CODES.PROVIDER_UNAVAILABLE, category: 'provider', provider: this.providerId, safeMessage: `${this.providerId} transport is not configured.` });
    return this.transport;
  }

  requireAuthorization() {
    if (!this.credentialStore || !this.authorizationBroker) throw new CloudError({ code: CLOUD_ERROR_CODES.AUTH_REQUIRED, category: 'authorization', provider: this.providerId, safeMessage: `${this.providerId} authorization is not configured.` });
    return { credentialStore: this.credentialStore, authorizationBroker: this.authorizationBroker };
  }
}

export function validateProviderCapabilities(value) {
  if (!value || typeof value !== 'object' || typeof value.provider !== 'string' || typeof value.apiVersion !== 'string') throw new TypeError('Provider capabilities require provider and apiVersion');
  for (const key of REQUIRED_CAPABILITIES) if (!(key in value)) throw new TypeError(`Provider capabilities missing ${key}`);
  if (value.readOnly !== true) throw new TypeError('Provider adapters must declare readOnly=true');
  for (const key of ['listSources', 'objectMetadata', 'versions', 'resumableDownloads']) if (typeof value[key] !== 'boolean') throw new TypeError(`Provider capability ${key} must be boolean`);
  if (!Array.isArray(value.providerChecksums) || !Array.isArray(value.exports)) throw new TypeError('Provider checksums and exports must be arrays');
  return Object.freeze({ schema: PROVIDER_ADAPTER_SCHEMA, provider: value.provider, apiVersion: value.apiVersion, readOnly: true, listSources: value.listSources, objectMetadata: value.objectMetadata, versions: value.versions, resumableDownloads: value.resumableDownloads, providerChecksums: [...value.providerChecksums], exports: [...value.exports] });
}

export function validateAccountContext(value) {
  if (!value || typeof value !== 'object' || typeof value.provider !== 'string' || typeof value.subjectHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.subjectHash)) throw new TypeError('Provider account context requires a SHA-256 subjectHash');
  if (!Array.isArray(value.scopes) || value.scopes.length === 0 || value.scopes.some((scope) => typeof scope !== 'string' || !scope)) throw new TypeError('Provider account context scopes must be non-empty strings');
  return Object.freeze({ provider: value.provider, subjectHash: value.subjectHash, displayName: value.displayName ?? null, emailRedacted: value.emailRedacted ?? null, domain: value.domain ?? null, scopes: [...value.scopes], retrievedAt: value.retrievedAt ?? new Date().toISOString(), evidence: value.evidence || 'provider-account-context' });
}

export function validateProviderObject(value) {
  if (!value || typeof value !== 'object') throw new TypeError('Provider object must be an object');
  const summary = validateCloudObjectSummary(value.summary || value);
  if (value.parents !== undefined && (!Array.isArray(value.parents) || value.parents.some((parent) => typeof parent !== 'string'))) throw new TypeError('Provider object parents must be strings');
  return Object.freeze({ ...value, summary, createdTime: value.createdTime ?? null, parents: [...(value.parents || [])], checksum: value.checksum ?? null, version: value.version ?? null, webLink: value.webLink ?? null, providerFields: value.providerFields && typeof value.providerFields === 'object' ? { ...value.providerFields } : {} });
}

export function validateProviderPage(page, kind = 'source') {
  const validator = kind === 'version' ? validateCloudVersion : validateProviderObject;
  return validatePage(page, validator);
}

export function providerErrorFromResponse({ provider, status = null, code = null, requestId = null, objectId = null } = {}) {
  const mapping = { 401: CLOUD_ERROR_CODES.AUTH_TOKEN_EXPIRED, 403: CLOUD_ERROR_CODES.OBJECT_PERMISSION_DENIED, 404: CLOUD_ERROR_CODES.OBJECT_NOT_FOUND, 409: CLOUD_ERROR_CODES.VERSION_CHANGED, 429: CLOUD_ERROR_CODES.RATE_LIMITED };
  const errorCode = code || mapping[status] || CLOUD_ERROR_CODES.PROVIDER_UNAVAILABLE;
  const retryable = status === 429 || status >= 500;
  return new CloudError({ provider, code: errorCode, category: errorCode.startsWith('AUTH_') ? 'authorization' : errorCode.startsWith('OBJECT_') ? 'object' : errorCode === CLOUD_ERROR_CODES.VERSION_CHANGED ? 'version' : 'provider', retryable, providerStatus: status, requestId, objectId, safeMessage: `Provider request failed with ${errorCode}.` });
}

export function assertReadOnlyProvider(adapter) {
  if (!adapter || typeof adapter.capabilities !== 'function' || adapter.capabilities().readOnly !== true) throw new TypeError('Provider adapter must expose a read-only capability declaration');
  return adapter;
}
