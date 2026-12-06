import crypto from 'node:crypto';
import { CLOUD_ERROR_CODES, CLOUD_STATUS, CloudError, createCloudProvenance, createDownloadCheckpoint, hashOpaqueSubject, validateCloudQuery, validateDownloadCheckpoint } from './core.js';
import { ProviderAdapter, providerErrorFromResponse, validateAccountContext, validateProviderPage } from './provider.js';
import { validateCredentialRef } from './auth.js';
import { JointCommitBarrier, hashChunkThroughPool, writeChunkThroughPool } from './transfer.js';

export const GOOGLE_DRIVE_PROVIDER = 'google-drive';
export const GOOGLE_DRIVE_API_VERSION = 'v3';
export const GOOGLE_DRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
export const GOOGLE_DRIVE_ADAPTER_SCHEMA = 'recovery.google-drive-adapter/v1';

const DEFAULT_FIELDS = 'files(id,name,mimeType,size,createdTime,modifiedTime,md5Checksum,parents,trashed,webViewLink,driveId,headRevisionId),nextPageToken';
const OBJECT_FIELDS = 'id,name,mimeType,size,createdTime,modifiedTime,md5Checksum,parents,trashed,webViewLink,driveId,headRevisionId';
const REVISION_FIELDS = 'revisions(id,modifiedTime,size,md5Checksum,originalFilename,keepForever),nextPageToken';

function redactedEmail(email) {
  if (typeof email !== 'string' || !email.includes('@')) return null;
  const [local, domain] = email.split('@');
  return `${(local[0] || '*')}***@${domain}`;
}

function mapChecksum(value) {
  return typeof value === 'string' && value ? { algorithm: 'md5', value, availability: 'provider-supplied' } : null;
}

function mapObject(file) {
  return {
    provider: GOOGLE_DRIVE_PROVIDER,
    objectId: file.id,
    name: file.name || file.id,
    mimeType: file.mimeType || null,
    size: file.size === undefined ? null : Number(file.size),
    modifiedTime: file.modifiedTime || null,
    trashed: file.trashed === true,
    evidence: 'provider-object-metadata',
    createdTime: file.createdTime || null,
    parents: Array.isArray(file.parents) ? file.parents : [],
    checksum: mapChecksum(file.md5Checksum),
    version: file.headRevisionId ? { id: file.headRevisionId, isPinned: false } : null,
    webLink: file.webViewLink || null,
    providerFields: { driveId: file.driveId || null },
  };
}

function mapRevision(objectId, revision) {
  return {
    provider: GOOGLE_DRIVE_PROVIDER,
    objectId,
    versionId: revision.id,
    modifiedTime: revision.modifiedTime || null,
    size: revision.size === undefined ? null : Number(revision.size),
    checksum: mapChecksum(revision.md5Checksum),
    isPinned: revision.isPinned === true,
  };
}

function normalizeProviderChecksum(value) {
  return value && typeof value.algorithm === 'string' && typeof value.value === 'string' ? { ...value, availability: value.availability || 'provider-supplied' } : null;
}

async function* responseChunks(body) {
  if (body === undefined || body === null) throw new TypeError('Google Drive download response has no body');
  if (Buffer.isBuffer(body) || body instanceof Uint8Array || typeof body === 'string') { yield Buffer.from(body); return; }
  if (body[Symbol.asyncIterator]) { for await (const chunk of body) yield Buffer.from(chunk); return; }
  if (body[Symbol.iterator]) { for (const chunk of body) yield Buffer.from(chunk); return; }
  throw new TypeError('Google Drive download body must be bytes or an async iterable');
}

function isRetryableNetworkError(error) {
  if (error?.retryable === true) return true;
  return new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENETUNREACH', 'EAI_AGAIN', 'UND_ERR_SOCKET']).has(error?.code);
}

function retryDelayMs(attempt, baseDelayMs, maxDelayMs, jitter) {
  const exponential = Math.min(maxDelayMs, baseDelayMs * (2 ** attempt));
  const normalizedJitter = Math.max(0, Math.min(1, Number(jitter())));
  return Math.round(exponential * (0.5 + normalizedJitter));
}

function assertResponse(response, objectId = null) {
  if (!response || response.status < 200 || response.status >= 300) throw providerErrorFromResponse({ provider: GOOGLE_DRIVE_PROVIDER, status: response?.status ?? null, requestId: response?.requestId ?? null, objectId });
  return response;
}

export class GoogleDriveAdapter extends ProviderAdapter {
  constructor({ apiBaseUrl = 'https://www.googleapis.com/drive/v3', ...options } = {}) {
    super({ ...options, providerId: GOOGLE_DRIVE_PROVIDER, apiVersion: GOOGLE_DRIVE_API_VERSION, capabilities: { listSources: true, objectMetadata: true, versions: true, resumableDownloads: true, providerChecksums: ['md5'], exports: [], ...options.capabilities } });
    if (!/^https:\/\//.test(apiBaseUrl)) throw new TypeError('Google Drive API base URL must use HTTPS');
    this.apiBaseUrl = apiBaseUrl.replace(/\/$/, '');
    this.adapterSchema = GOOGLE_DRIVE_ADAPTER_SCHEMA;
  }

  async #access(reference) {
    const { credentialStore } = this.requireAuthorization();
    const ref = validateCredentialRef(reference);
    if (ref.provider !== this.providerId) throw providerErrorFromResponse({ provider: this.providerId, status: 401 });
    const secret = await credentialStore.getSecret(ref);
    if (!secret?.accessToken) throw providerErrorFromResponse({ provider: this.providerId, status: 401 });
    return { authorization: `Bearer ${secret.accessToken}`, scopes: secret.scopes || [] };
  }

  async #request(reference, path, { method = 'GET', query = {}, objectId = null } = {}) {
    const access = await this.#access(reference);
    const url = new URL(`${this.apiBaseUrl}/${path.replace(/^\//, '')}`);
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    const response = await this.requireTransport().request({ method, url: url.toString(), headers: { authorization: access.authorization, accept: 'application/json' } });
    return { response: assertResponse(response, objectId), scopes: access.scopes };
  }

  async getAccountContext(reference) {
    const { response, scopes } = await this.#request(reference, 'about', { query: { fields: 'user,storageQuota' } });
    const user = response.json?.user || {};
    const subject = user.permissionId || user.emailAddress;
    if (!subject) throw providerErrorFromResponse({ provider: this.providerId, status: 502 });
    const domain = typeof user.emailAddress === 'string' && user.emailAddress.includes('@') ? user.emailAddress.split('@')[1] : null;
    return validateAccountContext({ provider: this.providerId, subjectHash: hashOpaqueSubject(subject), displayName: user.displayName || null, emailRedacted: redactedEmail(user.emailAddress), domain, scopes: scopes.length ? scopes : [GOOGLE_DRIVE_READONLY_SCOPE], evidence: 'google-drive-about-get' });
  }

  async listSources(reference, query = {}, cursor = null) {
    const normalized = validateCloudQuery(query);
    if (!normalized.objectIds.length && !normalized.parentId && !normalized.name && !normalized.mimeType && !normalized.modifiedAfter && !normalized.modifiedBefore) throw new Error('Google Drive listing requires an explicit object, parent, name, MIME type, or time filter');
    const q = [];
    if (normalized.objectIds.length) q.push(`(${normalized.objectIds.map((id) => `id = '${id.replaceAll("'", "\\'")}'`).join(' or ')})`);
    if (normalized.parentId) q.push(`'${normalized.parentId.replaceAll("'", "\\'")}' in parents`);
    if (normalized.name) q.push(`name = '${normalized.name.replaceAll("'", "\\'")}'`);
    if (normalized.mimeType) q.push(`mimeType = '${normalized.mimeType.replaceAll("'", "\\'")}'`);
    if (normalized.modifiedAfter) q.push(`modifiedTime > '${normalized.modifiedAfter}'`);
    if (normalized.modifiedBefore) q.push(`modifiedTime < '${normalized.modifiedBefore}'`);
    if (!normalized.includeTrashed) q.push('trashed = false');
    const { response } = await this.#request(reference, 'files', { query: { q: q.join(' and '), pageSize: normalized.pageSize, pageToken: cursor, orderBy: 'modifiedTime desc', fields: DEFAULT_FIELDS } });
    return validateProviderPage({ items: (response.json?.files || []).map(mapObject), nextCursor: response.json?.nextPageToken || null });
  }

  async getObject(reference, objectId) {
    if (typeof objectId !== 'string' || !objectId) throw new TypeError('Google Drive objectId is required');
    const { response } = await this.#request(reference, `files/${encodeURIComponent(objectId)}`, { query: { fields: OBJECT_FIELDS }, objectId });
    return validateProviderPage({ items: [mapObject(response.json)], nextCursor: null }).items[0];
  }

  async listVersions(reference, objectId, cursor = null) {
    const { response } = await this.#request(reference, `files/${encodeURIComponent(objectId)}/revisions`, { query: { pageSize: 1000, pageToken: cursor, fields: REVISION_FIELDS }, objectId });
    return validateProviderPage({ items: (response.json?.revisions || []).map((revision) => mapRevision(objectId, revision)), nextCursor: response.json?.nextPageToken || null }, 'version');
  }

  async pinVersion(reference, objectId, versionId) {
    if (typeof versionId !== 'string' || !versionId) throw new TypeError('Google Drive versionId is required');
    const { response } = await this.#request(reference, `files/${encodeURIComponent(objectId)}/revisions/${encodeURIComponent(versionId)}`, { query: { fields: 'id,modifiedTime,size,md5Checksum,originalFilename,keepForever' }, objectId });
    return mapRevision(objectId, { ...response.json, isPinned: true });
  }

  async downloadObject(reference, request = {}, sink, options = {}) {
    if (!sink || typeof sink.writeChunk !== 'function' || typeof sink.commit !== 'function' || typeof sink.abort !== 'function') throw new TypeError('Google Drive download sink must implement writeChunk, commit, and abort');
    const { objectId, versionId = null, destination, expectedSize = null, providerChecksum: expectedChecksum = null, authorizationRecordId, scopes = [GOOGLE_DRIVE_READONLY_SCOPE] } = request;
    const { maxRetries = 3, baseDelayMs = 250, maxDelayMs = 5000, jitter = () => 0.5, sleep = (delay) => new Promise((resolve) => setTimeout(resolve, delay)) } = options;
    const bufferPool = options.bufferPool || null;
    const hashWorkerPool = options.hashWorkerPool || null;
    const hashTransferId = options.hashTransferId || `${this.providerId}:${objectId}:${destination}`;
    if (typeof objectId !== 'string' || !objectId || typeof destination !== 'string' || !destination) throw new TypeError('Google Drive download requires objectId and destination');
    if (typeof authorizationRecordId !== 'string' || !authorizationRecordId) throw new TypeError('Google Drive download requires authorizationRecordId');
    if (expectedSize !== null && (!Number.isSafeInteger(expectedSize) || expectedSize < 0)) throw new TypeError('Google Drive expectedSize must be a non-negative safe integer');
    if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || !Number.isFinite(baseDelayMs) || baseDelayMs < 0 || !Number.isFinite(maxDelayMs) || maxDelayMs < baseDelayMs || typeof jitter !== 'function' || typeof sleep !== 'function') throw new TypeError('Invalid Google Drive retry options');
    const initial = await this.getObject(reference, objectId);
    const pinnedVersionId = versionId || initial.version?.id || null;
    if (versionId && initial.version?.id && initial.version.id !== versionId) throw new CloudError({ code: CLOUD_ERROR_CODES.VERSION_CHANGED, category: 'version', provider: this.providerId, objectId, safeMessage: 'Google Drive object head revision does not match the requested pinned revision.' });
    const checkpoint = request.checkpoint ? validateDownloadCheckpoint(request.checkpoint) : null;
    if (checkpoint && (checkpoint.provider !== this.providerId || checkpoint.objectId !== objectId || checkpoint.versionId !== pinnedVersionId || checkpoint.destination !== destination)) throw new CloudError({ code: CLOUD_ERROR_CODES.CHECKPOINT_INVALID, category: 'transfer', provider: this.providerId, objectId, safeMessage: 'Google Drive checkpoint does not match the pinned download identity.' });
    const offset = checkpoint?.committedBytes || 0;
    const barrier = new JointCommitBarrier({ sink, initialBytes: offset, expectedSize });
    const hash = hashWorkerPool ? null : crypto.createHash('sha256');
    const md5 = hashWorkerPool ? null : crypto.createHash('md5');
    let transferred = offset;
    let providerResponse;
    let localSha256 = null;
    let localMd5 = null;
    let retries = 0;
    let rateLimitEvents = 0;
    try {
      if (hashWorkerPool) await hashWorkerPool.begin(hashTransferId, { dualHash: true });
      if (offset > 0) {
        if (typeof sink.readCommittedBytes !== 'function') throw new CloudError({ code: CLOUD_ERROR_CODES.CHECKPOINT_INVALID, category: 'transfer', provider: this.providerId, objectId, safeMessage: 'Resuming Google Drive download requires the sink to provide committed bytes for rehashing.' });
        const existing = await sink.readCommittedBytes(offset);
        if (!existing || existing.length !== offset) throw new CloudError({ code: CLOUD_ERROR_CODES.CHECKPOINT_INVALID, category: 'transfer', provider: this.providerId, objectId, safeMessage: 'Committed bytes do not match the Google Drive checkpoint.' });
        if (hashWorkerPool) await hashChunkThroughPool({ chunk: existing, bufferPool, hashWorkerPool, hashTransferId });
        else { hash.update(existing); md5.update(existing); }
      }
      const access = await this.#access(reference);
      const url = new URL(`${this.apiBaseUrl}/files/${encodeURIComponent(objectId)}`);
      url.searchParams.set('alt', 'media');
      if (pinnedVersionId) url.searchParams.set('revisionId', pinnedVersionId);
      let retryAttempt = 0;
      while (true) {
        const rangeOffset = transferred;
        const headers = { authorization: access.authorization, accept: 'application/octet-stream' };
        if (rangeOffset > 0) headers.range = `bytes=${rangeOffset}-`;
        providerResponse = null;
        try {
          providerResponse = await this.requireTransport().request({ method: 'GET', url: url.toString(), headers });
          if (!providerResponse || providerResponse.status < 200 || providerResponse.status >= 300) throw providerErrorFromResponse({ provider: this.providerId, status: providerResponse?.status ?? null, requestId: providerResponse?.requestId ?? null, objectId });
          if (rangeOffset > 0 && providerResponse.status !== 206) throw new CloudError({ code: CLOUD_ERROR_CODES.CHECKPOINT_INVALID, category: 'transfer', provider: this.providerId, objectId, safeMessage: 'Google Drive did not honor the requested byte range for resume.' });
          for await (const chunk of responseChunks(providerResponse.body)) {
            transferred += await writeChunkThroughPool({ chunk, bufferPool, barrier, hashWorkerPool, hashTransferId, afterWrite: hashWorkerPool ? null : (written) => { hash.update(written); md5.update(written); } });
          }
          break;
        } catch (error) {
          if (!isRetryableNetworkError(error) || retryAttempt >= maxRetries) throw error;
          if (providerResponse?.status === 429) rateLimitEvents += 1;
          await sleep(retryDelayMs(retryAttempt, baseDelayMs, maxDelayMs, jitter));
          retries += 1;
          retryAttempt += 1;
        }
      }
      if (hashWorkerPool) {
        const digests = await hashWorkerPool.finish(hashTransferId);
        localSha256 = digests.sha256;
        localMd5 = digests.md5;
      } else {
        localSha256 = hash.digest('hex');
        localMd5 = md5.digest('hex');
      }
      if (expectedSize !== null && transferred !== expectedSize) throw new CloudError({ code: CLOUD_ERROR_CODES.CHECKSUM_MISMATCH, category: 'transfer', provider: this.providerId, objectId, safeMessage: 'Google Drive download size does not match the expected size.' });
      const checksum = normalizeProviderChecksum(expectedChecksum || initial.checksum);
      if (checksum?.algorithm === 'md5' && checksum.value !== localMd5) throw new CloudError({ code: CLOUD_ERROR_CODES.CHECKSUM_MISMATCH, category: 'transfer', provider: this.providerId, objectId, safeMessage: 'Google Drive provider checksum does not match downloaded bytes.' });
      const finalObject = await this.getObject(reference, objectId);
      if (pinnedVersionId && finalObject.version?.id && finalObject.version.id !== pinnedVersionId) throw new CloudError({ code: CLOUD_ERROR_CODES.VERSION_CHANGED, category: 'version', provider: this.providerId, objectId, safeMessage: 'Google Drive object revision changed during download.' });
      await barrier.commit({ bytesTransferred: transferred, localSha256 });
      return { provider: this.providerId, objectId, versionId: pinnedVersionId, destination, bytesExpected: expectedSize ?? initial.summary.size, bytesTransferred: transferred, sourceModified: false, localSha256, providerChecksum: checksum ? { ...checksum, matched: checksum.algorithm !== 'md5' || checksum.value === localMd5 } : null, status: CLOUD_STATUS.VERIFIED, checkpoint: null, retries, rateLimitEvents, provenance: createCloudProvenance({ authorizationRecordId, requestIds: [providerResponse.requestId].filter(Boolean), scopes }), limitations: [] };
    } catch (error) {
      let checkpointSha256 = localSha256;
      if (!checkpointSha256 && hashWorkerPool) {
        try { checkpointSha256 = await hashWorkerPool.snapshot(hashTransferId); } catch { /* preserve the original transfer error */ }
      }
      if (!checkpointSha256) checkpointSha256 = hash.copy().digest('hex');
      const resumeCheckpoint = createDownloadCheckpoint({ provider: this.providerId, objectId, versionId: pinnedVersionId, committedBytes: transferred, localSha256: checkpointSha256, destination });
      await barrier.abort({ checkpoint: resumeCheckpoint, error });
      if (hashWorkerPool) await hashWorkerPool.abort(hashTransferId);
      if (error instanceof CloudError) error.checkpoint = resumeCheckpoint;
      throw error;
    }
  }

  async refresh(reference) {
    const { authorizationBroker } = this.requireAuthorization();
    return authorizationBroker.refresh(validateCredentialRef(reference));
  }

  async revoke(reference) {
    const { authorizationBroker } = this.requireAuthorization();
    return authorizationBroker.revoke(validateCredentialRef(reference));
  }
}

export { mapObject as normalizeGoogleDriveObject, mapRevision as normalizeGoogleDriveRevision };
