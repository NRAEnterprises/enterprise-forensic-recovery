import crypto from 'node:crypto';
import { CLOUD_ERROR_CODES, CLOUD_STATUS, CloudError, createCloudProvenance, createDownloadCheckpoint, hashOpaqueSubject, validateCloudQuery, validateDownloadCheckpoint } from './core.js';
import { ProviderAdapter, providerErrorFromResponse, validateAccountContext, validateProviderPage } from './provider.js';
import { validateCredentialRef } from './auth.js';
import { JointCommitBarrier, hashChunkThroughPool, writeChunkThroughPool } from './transfer.js';

export const ONEDRIVE_PROVIDER = 'onedrive';
export const ONEDRIVE_API_VERSION = 'v1.0';
export const ONEDRIVE_READONLY_SCOPE = 'Files.Read';
export const ONEDRIVE_ADAPTER_SCHEMA = 'recovery.onedrive-adapter/v1';

const ITEM_SELECT = 'id,name,size,file,folder,createdDateTime,lastModifiedDateTime,eTag,cTag,parentReference,webUrl,deleted,fileSystemInfo';

function checksum(item) {
  const value = item?.file?.hashes?.sha256Hash;
  return typeof value === 'string' && value ? { algorithm: 'sha256', value, availability: 'provider-supplied' } : null;
}
function mapItem(item) {
  return { provider: ONEDRIVE_PROVIDER, objectId: item.id, name: item.name || item.id, mimeType: item.file?.mimeType || (item.folder ? 'application/vnd.folder' : null), size: item.size === undefined ? null : Number(item.size), modifiedTime: item.lastModifiedDateTime || null, trashed: Boolean(item.deleted), evidence: 'provider-object-metadata', createdTime: item.createdDateTime || null, parents: item.parentReference?.id ? [item.parentReference.id] : [], checksum: checksum(item), version: item.eTag ? { id: item.eTag, isPinned: false } : null, webLink: item.webUrl || null, providerFields: { driveId: item.parentReference?.driveId || null, cTag: item.cTag || null } };
}
function mapVersion(objectId, version) {
  return { provider: ONEDRIVE_PROVIDER, objectId, versionId: version.id, modifiedTime: version.lastModifiedDateTime || null, size: version.size === undefined ? null : Number(version.size), checksum: version.file?.hashes?.sha256Hash ? { algorithm: 'sha256', value: version.file.hashes.sha256Hash, availability: 'provider-supplied' } : null, isPinned: version.isPinned === true };
}
function transient(error) { return error?.retryable === true || new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENETUNREACH', 'EAI_AGAIN', 'UND_ERR_SOCKET']).has(error?.code); }
function backoff(attempt, base, max, jitter) { return Math.round(Math.min(max, base * (2 ** attempt)) * (0.5 + Math.max(0, Math.min(1, Number(jitter()))))); }
async function* chunks(body) { if (Buffer.isBuffer(body) || body instanceof Uint8Array || typeof body === 'string') { yield Buffer.from(body); return; } if (body?.[Symbol.asyncIterator]) { for await (const chunk of body) yield Buffer.from(chunk); return; } throw new TypeError('OneDrive response body must be bytes or an async iterable'); }
function responseError(response, objectId = null) { return providerErrorFromResponse({ provider: ONEDRIVE_PROVIDER, status: response?.status ?? null, requestId: response?.requestId ?? null, objectId }); }

export class OneDriveAdapter extends ProviderAdapter {
  constructor({ apiBaseUrl = 'https://graph.microsoft.com/v1.0', ...options } = {}) {
    super({ ...options, providerId: ONEDRIVE_PROVIDER, apiVersion: ONEDRIVE_API_VERSION, capabilities: { listSources: true, objectMetadata: true, versions: true, resumableDownloads: true, providerChecksums: ['sha256'], exports: [], ...options.capabilities } });
    if (!/^https:\/\//.test(apiBaseUrl)) throw new TypeError('OneDrive API base URL must use HTTPS');
    this.apiBaseUrl = apiBaseUrl.replace(/\/$/, '');
    this.adapterSchema = ONEDRIVE_ADAPTER_SCHEMA;
  }
  async #access(reference) {
    const { credentialStore } = this.requireAuthorization();
    const ref = validateCredentialRef(reference);
    const secret = await credentialStore.getSecret(ref);
    if (ref.provider !== this.providerId || !secret?.accessToken) throw responseError({ status: 401 });
    return { authorization: `Bearer ${secret.accessToken}`, scopes: secret.scopes || [] };
  }
  async #request(reference, path, query = {}, objectId = null) {
    const access = await this.#access(reference);
    const url = new URL(`${this.apiBaseUrl}/${path.replace(/^\//, '')}`);
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    const response = await this.requireTransport().request({ method: 'GET', url: url.toString(), headers: { authorization: access.authorization, accept: 'application/json' } });
    if (!response || response.status < 200 || response.status >= 300) throw responseError(response, objectId);
    return { response, scopes: access.scopes };
  }
  async getAccountContext(reference) {
    const { response, scopes } = await this.#request(reference, 'me', { '$select': 'id,displayName,mail,userPrincipalName' });
    const subject = response.json?.id;
    if (!subject) throw responseError({ status: 502 });
    const email = response.json.mail || response.json.userPrincipalName || null;
    return validateAccountContext({ provider: this.providerId, subjectHash: hashOpaqueSubject(subject), displayName: response.json.displayName || null, emailRedacted: email ? `${email[0]}***@${email.split('@')[1] || 'redacted'}` : null, domain: email?.split('@')[1] || null, scopes: scopes.length ? scopes : [ONEDRIVE_READONLY_SCOPE], evidence: 'onedrive-me-get' });
  }
  async listSources(reference, query = {}, cursor = null) {
    const normalized = validateCloudQuery(query);
    if (!normalized.objectIds.length && !normalized.parentId && !normalized.name && !normalized.mimeType && !normalized.modifiedAfter && !normalized.modifiedBefore) throw new Error('OneDrive listing requires an explicit object, parent, name, MIME type, or time filter');
    const path = normalized.parentId ? `me/drive/items/${encodeURIComponent(normalized.parentId)}/children` : 'me/drive/root/children';
    const filters = [];
    if (normalized.name) filters.push(`name eq '${normalized.name.replaceAll("'", "''")}'`);
    if (normalized.mimeType) filters.push(`file/mimeType eq '${normalized.mimeType.replaceAll("'", "''")}'`);
    if (!normalized.includeTrashed) filters.push('deleted eq null');
    const { response } = await this.#request(reference, path, { '$select': ITEM_SELECT, '$top': normalized.pageSize, '$filter': filters.length ? filters.join(' and ') : undefined, '$skiptoken': cursor });
    return validateProviderPage({ items: (response.json?.value || []).map(mapItem), nextCursor: response.json?.['@odata.nextLink'] ? new URL(response.json['@odata.nextLink']).searchParams.get('$skiptoken') : null });
  }
  async getObject(reference, objectId) {
    const { response } = await this.#request(reference, `me/drive/items/${encodeURIComponent(objectId)}`, { '$select': ITEM_SELECT }, objectId);
    return validateProviderPage({ items: [mapItem(response.json)], nextCursor: null }).items[0];
  }
  async listVersions(reference, objectId, cursor = null) {
    const { response } = await this.#request(reference, `me/drive/items/${encodeURIComponent(objectId)}/versions`, { '$top': 200, '$skiptoken': cursor }, objectId);
    return validateProviderPage({ items: (response.json?.value || []).map((version) => mapVersion(objectId, version)), nextCursor: response.json?.['@odata.nextLink'] ? new URL(response.json['@odata.nextLink']).searchParams.get('$skiptoken') : null }, 'version');
  }
  async pinVersion(reference, objectId, versionId) {
    const { response } = await this.#request(reference, `me/drive/items/${encodeURIComponent(objectId)}/versions/${encodeURIComponent(versionId)}`, {}, objectId);
    return mapVersion(objectId, { ...response.json, isPinned: true });
  }
  async downloadObject(reference, request = {}, sink, options = {}) {
    if (!sink || typeof sink.writeChunk !== 'function' || typeof sink.commit !== 'function' || typeof sink.abort !== 'function') throw new TypeError('OneDrive download sink must implement writeChunk, commit, and abort');
    const { objectId, versionId = null, destination, expectedSize = null, providerChecksum: expectedChecksum = null, authorizationRecordId, scopes = [ONEDRIVE_READONLY_SCOPE] } = request;
    const { maxRetries = 3, baseDelayMs = 250, maxDelayMs = 5000, jitter = () => 0.5, sleep = (delay) => new Promise((resolve) => setTimeout(resolve, delay)) } = options;
    const bufferPool = options.bufferPool || null;
    const hashWorkerPool = options.hashWorkerPool || null;
    const hashTransferId = options.hashTransferId || `${this.providerId}:${objectId}:${destination}`;
    if (typeof objectId !== 'string' || !objectId || typeof destination !== 'string' || !destination || typeof authorizationRecordId !== 'string' || !authorizationRecordId) throw new TypeError('OneDrive download requires objectId, destination, and authorizationRecordId');
    const initial = await this.getObject(reference, objectId);
    const pinnedVersionId = versionId || initial.version?.id || null;
    const checkpoint = request.checkpoint ? validateDownloadCheckpoint(request.checkpoint) : null;
    if (checkpoint && (checkpoint.provider !== this.providerId || checkpoint.objectId !== objectId || checkpoint.versionId !== pinnedVersionId || checkpoint.destination !== destination)) throw new CloudError({ code: CLOUD_ERROR_CODES.CHECKPOINT_INVALID, category: 'transfer', provider: this.providerId, objectId, safeMessage: 'OneDrive checkpoint does not match the pinned download identity.' });
    let transferred = checkpoint?.committedBytes || 0;
    const barrier = new JointCommitBarrier({ sink, initialBytes: transferred, expectedSize });
    const hash = hashWorkerPool ? null : crypto.createHash('sha256');
    let localSha256 = null; let retries = 0; let rateLimitEvents = 0; let response;
    try {
      if (hashWorkerPool) await hashWorkerPool.begin(hashTransferId, { dualHash: false });
      if (transferred) { if (typeof sink.readCommittedBytes !== 'function') throw new CloudError({ code: CLOUD_ERROR_CODES.CHECKPOINT_INVALID, category: 'transfer', provider: this.providerId, objectId, safeMessage: 'OneDrive resume requires committed-byte access.' }); const existing = await sink.readCommittedBytes(transferred); if (!existing || existing.length !== transferred) throw new CloudError({ code: CLOUD_ERROR_CODES.CHECKPOINT_INVALID, category: 'transfer', provider: this.providerId, objectId, safeMessage: 'OneDrive checkpoint bytes are unavailable.' }); if (hashWorkerPool) await hashChunkThroughPool({ chunk: existing, bufferPool, hashWorkerPool, hashTransferId }); else hash.update(existing); }
      const access = await this.#access(reference);
      let attempt = 0;
      while (true) {
        const offset = transferred;
        const url = new URL(`${this.apiBaseUrl}/me/drive/items/${encodeURIComponent(objectId)}/content`);
        if (pinnedVersionId) url.searchParams.set('versionId', pinnedVersionId);
        const headers = { authorization: access.authorization, accept: 'application/octet-stream' };
        if (offset) headers.range = `bytes=${offset}-`;
        response = null;
        try {
          response = await this.requireTransport().request({ method: 'GET', url: url.toString(), headers });
          if (!response || response.status < 200 || response.status >= 300) throw responseError(response, objectId);
          if (offset && response.status !== 206) throw new CloudError({ code: CLOUD_ERROR_CODES.CHECKPOINT_INVALID, category: 'transfer', provider: this.providerId, objectId, safeMessage: 'OneDrive did not honor the requested byte range.' });
          for await (const chunk of chunks(response.body)) {
            transferred += await writeChunkThroughPool({ chunk, bufferPool, barrier, hashWorkerPool, hashTransferId, afterWrite: hashWorkerPool ? null : (written) => hash.update(written) });
          }
          break;
        } catch (error) {
          if (!transient(error) || attempt >= maxRetries) throw error;
          if (response?.status === 429) rateLimitEvents += 1;
          await sleep(backoff(attempt, baseDelayMs, maxDelayMs, jitter)); retries += 1; attempt += 1;
        }
      }
      if (hashWorkerPool) localSha256 = (await hashWorkerPool.finish(hashTransferId)).sha256;
      else localSha256 = hash.digest('hex');
      if (expectedSize !== null && transferred !== expectedSize) throw new CloudError({ code: CLOUD_ERROR_CODES.CHECKSUM_MISMATCH, category: 'transfer', provider: this.providerId, objectId, safeMessage: 'OneDrive download size does not match the expected size.' });
      const checksumValue = expectedChecksum?.value || initial.checksum?.value;
      if (checksumValue && checksumValue !== localSha256) throw new CloudError({ code: CLOUD_ERROR_CODES.CHECKSUM_MISMATCH, category: 'transfer', provider: this.providerId, objectId, safeMessage: 'OneDrive provider checksum does not match downloaded bytes.' });
      const finalObject = await this.getObject(reference, objectId);
      if (pinnedVersionId && finalObject.version?.id && finalObject.version.id !== pinnedVersionId) throw new CloudError({ code: CLOUD_ERROR_CODES.VERSION_CHANGED, category: 'version', provider: this.providerId, objectId, safeMessage: 'OneDrive object version changed during download.' });
      await barrier.commit({ bytesTransferred: transferred, localSha256 });
      return { provider: this.providerId, objectId, versionId: pinnedVersionId, destination, bytesExpected: expectedSize ?? initial.summary.size, bytesTransferred: transferred, sourceModified: false, localSha256, providerChecksum: checksumValue ? { algorithm: 'sha256', value: checksumValue, matched: checksumValue === localSha256 } : null, status: CLOUD_STATUS.VERIFIED, checkpoint: null, retries, rateLimitEvents, provenance: createCloudProvenance({ authorizationRecordId, requestIds: [response.requestId].filter(Boolean), scopes }), limitations: [] };
    } catch (error) {
      let checkpointSha = localSha256;
      if (!checkpointSha && hashWorkerPool) {
        try { checkpointSha = await hashWorkerPool.snapshot(hashTransferId); } catch { /* preserve the original transfer error */ }
      }
      if (!checkpointSha) checkpointSha = hash ? hash.copy().digest('hex') : crypto.createHash('sha256').digest('hex');
      const saved = createDownloadCheckpoint({ provider: this.providerId, objectId, versionId: pinnedVersionId, committedBytes: transferred, localSha256: checkpointSha, destination });
      await barrier.abort({ checkpoint: saved, error }); if (hashWorkerPool) await hashWorkerPool.abort(hashTransferId); if (error instanceof CloudError) error.checkpoint = saved; throw error;
    }
  }
  async refresh(reference) { return this.requireAuthorization().authorizationBroker.refresh(validateCredentialRef(reference)); }
  async revoke(reference) { return this.requireAuthorization().authorizationBroker.revoke(validateCredentialRef(reference)); }
}

export { mapItem as normalizeOneDriveItem, mapVersion as normalizeOneDriveVersion };
