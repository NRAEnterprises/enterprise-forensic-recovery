import crypto from 'node:crypto';

export const CLOUD_CONNECTOR_SPI = 'recovery.cloud-connector/v1';
export const CLOUD_AUTH_SCHEMA = 'recovery.cloud-auth-request/v1';
export const CLOUD_MANIFEST_SCHEMA = 'recovery.cloud-acquisition-manifest/v1';
export const CLOUD_ERROR_SCHEMA = 'recovery.cloud-error/v1';
export const CLOUD_PAGE_SCHEMA = 'recovery.cloud-page/v1';
export const CLOUD_CHECKPOINT_SCHEMA = 'recovery.cloud-checkpoint/v1';

export const CLOUD_STATUS = Object.freeze({ VERIFIED: 'verified', PARTIAL: 'partial', CORRUPTED: 'corrupted', UNSUPPORTED: 'unsupported' });
export const CLOUD_ERROR_CODES = Object.freeze({
  AUTH_REQUIRED: 'AUTH_REQUIRED', AUTH_CANCELLED: 'AUTH_CANCELLED', AUTH_SCOPE_DENIED: 'AUTH_SCOPE_DENIED',
  AUTH_TOKEN_EXPIRED: 'AUTH_TOKEN_EXPIRED', AUTH_REVOKED: 'AUTH_REVOKED', AUTH_ACCOUNT_MISMATCH: 'AUTH_ACCOUNT_MISMATCH',
  POLICY_NETWORK_DENIED: 'POLICY_NETWORK_DENIED', POLICY_CLOUD_DENIED: 'POLICY_CLOUD_DENIED',
  OBJECT_NOT_FOUND: 'OBJECT_NOT_FOUND', OBJECT_PERMISSION_DENIED: 'OBJECT_PERMISSION_DENIED',
  VERSION_UNAVAILABLE: 'VERSION_UNAVAILABLE', VERSION_CHANGED: 'VERSION_CHANGED', EXPORT_UNSUPPORTED: 'EXPORT_UNSUPPORTED',
  RATE_LIMITED: 'RATE_LIMITED', PROVIDER_UNAVAILABLE: 'PROVIDER_UNAVAILABLE', CHECKSUM_MISMATCH: 'CHECKSUM_MISMATCH',
  OUTPUT_COLLISION: 'OUTPUT_COLLISION', CHECKPOINT_INVALID: 'CHECKPOINT_INVALID', QUOTA_EXCEEDED: 'QUOTA_EXCEEDED', ABORTED: 'ABORTED'
});

const ERROR_CATEGORIES = new Set(['authorization', 'policy', 'object', 'version', 'transfer', 'provider', 'output']);
const CHECKSUM_ALGORITHMS = new Set(['md5', 'sha1', 'sha256']);
const ID_PATTERN = /^[^\s\u0000]+$/;

export const DEFAULT_CLOUD_POLICY = Object.freeze({ readOnly: true, allowNetwork: false, allowCloud: false, maxBytes: 0 });

export class CloudError extends Error {
  constructor({ code, category = 'provider', provider = null, message, safeMessage = message, retryable = false, providerStatus = null, requestId = null, objectId = null, checkpoint = null, remediation = null } = {}) {
    super(safeMessage || message || code || 'Cloud operation failed');
    this.name = 'CloudError';
    this.schema = CLOUD_ERROR_SCHEMA;
    this.provider = provider;
    this.code = code || 'PROVIDER_UNAVAILABLE';
    this.category = ERROR_CATEGORIES.has(category) ? category : 'provider';
    this.retryable = Boolean(retryable);
    this.safeMessage = safeMessage || this.message;
    this.providerStatus = providerStatus;
    this.requestId = requestId;
    this.objectId = objectId;
    this.checkpoint = checkpoint;
    this.remediation = remediation;
  }

  toJSON() {
    return { schema: this.schema, provider: this.provider, code: this.code, category: this.category, retryable: this.retryable, safeMessage: this.safeMessage, providerStatus: this.providerStatus, requestId: this.requestId, objectId: this.objectId, checkpoint: this.checkpoint, remediation: this.remediation, secretRedacted: true };
  }
}

export class CloudConnector {
  get providerId() { throw new Error('CloudConnector.providerId is not implemented'); }
  capabilities() { throw new Error('CloudConnector.capabilities() is not implemented'); }
  async getAccountContext() { throw new CloudError({ code: CLOUD_ERROR_CODES.AUTH_REQUIRED, category: 'authorization', safeMessage: 'Cloud authorization is not configured.' }); }
  async listSources() { throw new Error('CloudConnector.listSources() is not implemented'); }
  async getObject() { throw new Error('CloudConnector.getObject() is not implemented'); }
  async listVersions() { throw new Error('CloudConnector.listVersions() is not implemented'); }
  async pinVersion() { throw new Error('CloudConnector.pinVersion() is not implemented'); }
  async downloadObject() { throw new Error('CloudConnector.downloadObject() is not implemented'); }
  async revoke() { throw new Error('CloudConnector.revoke() is not implemented'); }
}

export class CredentialStore {
  async get() { throw new Error('CredentialStore.get() is not implemented'); }
  async put() { throw new Error('CredentialStore.put() is not implemented'); }
  async delete() { throw new Error('CredentialStore.delete() is not implemented'); }
}

export class AuthorizationBroker {
  async authorize() { throw new Error('AuthorizationBroker.authorize() is not implemented'); }
  async refresh() { throw new Error('AuthorizationBroker.refresh() is not implemented'); }
  async revoke() { throw new Error('AuthorizationBroker.revoke() is not implemented'); }
}

export class DownloadSink {
  async writeChunk() { throw new Error('DownloadSink.writeChunk() is not implemented'); }
  async commit() { throw new Error('DownloadSink.commit() is not implemented'); }
  async abort() { throw new Error('DownloadSink.abort() is not implemented'); }
}

export function normalizeCloudPolicy(input = {}) {
  const policy = { ...DEFAULT_CLOUD_POLICY, ...input };
  if (policy.readOnly !== true) throw new CloudError({ code: 'POLICY_CLOUD_DENIED', category: 'policy', safeMessage: 'Cloud operations require read-only policy.' });
  if (!Number.isSafeInteger(policy.maxBytes) || policy.maxBytes < 0) throw new CloudError({ code: 'QUOTA_EXCEEDED', category: 'policy', safeMessage: 'Cloud byte quota must be a non-negative safe integer.' });
  return Object.freeze(policy);
}

export function assertCloudPolicy(policy = {}, { requireNetwork = true } = {}) {
  const normalized = normalizeCloudPolicy(policy);
  if (requireNetwork && normalized.allowNetwork !== true) throw new CloudError({ code: CLOUD_ERROR_CODES.POLICY_NETWORK_DENIED, category: 'policy', safeMessage: 'Network access is disabled by policy.' });
  if (normalized.allowCloud !== true) throw new CloudError({ code: CLOUD_ERROR_CODES.POLICY_CLOUD_DENIED, category: 'policy', safeMessage: 'Cloud access is disabled by policy.' });
  if (normalized.maxBytes <= 0) throw new CloudError({ code: CLOUD_ERROR_CODES.QUOTA_EXCEEDED, category: 'policy', safeMessage: 'Cloud transfer quota must be greater than zero.' });
  return normalized;
}

export function validateCloudQuery(query = {}) {
  if (!query || typeof query !== 'object' || Array.isArray(query)) throw new TypeError('Cloud query must be an object');
  const objectIds = query.objectIds ?? [];
  if (!Array.isArray(objectIds) || objectIds.some((id) => typeof id !== 'string' || !ID_PATTERN.test(id))) throw new TypeError('Cloud query objectIds must contain non-empty opaque identifiers');
  const pageSize = query.pageSize ?? 100;
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 1000) throw new RangeError('Cloud query pageSize must be between 1 and 1000');
  return Object.freeze({ objectIds: [...objectIds], parentId: query.parentId ?? null, name: query.name ?? null, mimeType: query.mimeType ?? null, modifiedAfter: query.modifiedAfter ?? null, modifiedBefore: query.modifiedBefore ?? null, includeTrashed: query.includeTrashed === true, pageSize });
}

export function validatePage(page, validateItem = () => true) {
  if (!page || typeof page !== 'object' || Array.isArray(page)) throw new TypeError('Cloud page must be an object');
  if (!Array.isArray(page.items)) throw new TypeError('Cloud page items must be an array');
  const items = page.items.map((item, index) => {
    const normalized = validateItem(item);
    if (!normalized) throw new TypeError(`Invalid cloud page item at index ${index}`);
    return normalized === true ? item : normalized;
  });
  if (page.nextCursor !== null && page.nextCursor !== undefined && (typeof page.nextCursor !== 'string' || !ID_PATTERN.test(page.nextCursor))) throw new TypeError('Cloud page cursor must be an opaque non-empty string');
  return Object.freeze({ schema: CLOUD_PAGE_SCHEMA, items, nextCursor: page.nextCursor ?? null, hasMore: page.hasMore === true || Boolean(page.nextCursor) });
}

export function validateCloudObjectSummary(value) {
  if (!value || typeof value !== 'object' || typeof value.provider !== 'string' || typeof value.objectId !== 'string' || !ID_PATTERN.test(value.objectId) || typeof value.name !== 'string') throw new TypeError('Invalid cloud object summary');
  return Object.freeze({ provider: value.provider, objectId: value.objectId, name: value.name, mimeType: value.mimeType ?? null, size: value.size ?? null, modifiedTime: value.modifiedTime ?? null, trashed: value.trashed === true, evidence: value.evidence || 'provider-object-summary' });
}

export function validateCloudVersion(value) {
  if (!value || typeof value !== 'object' || typeof value.provider !== 'string' || typeof value.objectId !== 'string' || typeof value.versionId !== 'string' || !ID_PATTERN.test(value.versionId)) throw new TypeError('Invalid cloud version');
  return Object.freeze({ provider: value.provider, objectId: value.objectId, versionId: value.versionId, modifiedTime: value.modifiedTime ?? null, size: value.size ?? null, checksum: value.checksum ?? null, isPinned: value.isPinned === true });
}

export function createDownloadCheckpoint({ provider, objectId, versionId = null, committedBytes, localSha256, destination }) {
  if (typeof provider !== 'string' || typeof objectId !== 'string' || typeof destination !== 'string' || !Number.isSafeInteger(committedBytes) || committedBytes < 0 || !/^[a-f0-9]{64}$/.test(localSha256 || '')) throw new TypeError('Invalid cloud download checkpoint');
  return Object.freeze({ schema: CLOUD_CHECKPOINT_SCHEMA, provider, objectId, versionId, committedBytes, localSha256, destination });
}

export function validateDownloadCheckpoint(value) {
  if (!value || value.schema !== CLOUD_CHECKPOINT_SCHEMA) throw new CloudError({ code: CLOUD_ERROR_CODES.CHECKPOINT_INVALID, category: 'transfer', safeMessage: 'Cloud download checkpoint schema is invalid.' });
  return createDownloadCheckpoint(value);
}

export function createCloudProvenance({ authorizationRecordId, requestIds = [], scopes = [] }) {
  if (typeof authorizationRecordId !== 'string' || !ID_PATTERN.test(authorizationRecordId) || !Array.isArray(requestIds) || !Array.isArray(scopes)) throw new TypeError('Invalid cloud provenance');
  return Object.freeze({ manifestSchema: CLOUD_MANIFEST_SCHEMA, authorizationRecordId, requestIds: [...requestIds], scopes: [...scopes] });
}

export function redactCloudError(error) {
  if (error instanceof CloudError) return error.toJSON();
  return new CloudError({ code: CLOUD_ERROR_CODES.PROVIDER_UNAVAILABLE, category: 'provider', safeMessage: error?.message || 'Cloud operation failed.' }).toJSON();
}

export function hashOpaqueSubject(subject) {
  if (typeof subject !== 'string' || !subject) throw new TypeError('Subject must be a non-empty string');
  return crypto.createHash('sha256').update(subject).digest('hex');
}

export const CLOUD_CONTRACTS = Object.freeze({ CLOUD_CONNECTOR_SPI, CLOUD_AUTH_SCHEMA, CLOUD_MANIFEST_SCHEMA, CLOUD_ERROR_SCHEMA, CLOUD_PAGE_SCHEMA, CLOUD_CHECKPOINT_SCHEMA, CLOUD_STATUS, CLOUD_ERROR_CODES });
