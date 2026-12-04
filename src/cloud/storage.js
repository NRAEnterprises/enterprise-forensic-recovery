import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CredentialStoreInterface, validateCredentialMetadata, validateCredentialRef } from './auth.js';
import { CLOUD_ERROR_CODES, CloudError } from './core.js';

const execFileAsync = promisify(execFile);
export const STORAGE_ADAPTER_SCHEMA = 'recovery.cloud-credential-storage/v1';
export const KEYCHAIN_REF_PREFIX = 'os-keychain:';
export const ENTERPRISE_REF_PREFIX = 'enterprise-secret:';

function assertCredentialInput({ provider, accountId, metadata, secret } = {}) {
  if (typeof provider !== 'string' || !provider) throw new TypeError('Credential provider is required');
  if (typeof accountId !== 'string' || !accountId) throw new TypeError('Credential accountId is required');
  if (secret === undefined || secret === null || (typeof secret !== 'object' && typeof secret !== 'string')) throw new TypeError('Credential secret must be supplied privately to the storage adapter');
  return validateCredentialMetadata({ ...metadata, provider, accountId });
}

function secretPayload(metadata, secret) {
  return JSON.stringify({ metadata, secret });
}

function parseSecretPayload(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.secret === undefined) throw new Error('missing secret payload');
    return parsed;
  } catch (error) {
    throw new CloudError({ code: CLOUD_ERROR_CODES.AUTH_REVOKED, category: 'authorization', safeMessage: `Stored credential payload is invalid: ${error.message}` });
  }
}

function keychainBackend(platform = process.platform) {
  if (platform === 'darwin') return { name: 'macos-keychain', command: 'security' };
  if (platform === 'linux') return { name: 'freedesktop-secret-service', command: 'secret-tool' };
  throw new CloudError({ code: CLOUD_ERROR_CODES.PROVIDER_UNAVAILABLE, category: 'provider', safeMessage: `No supported OS keychain command is configured for ${platform}.` });
}

export class OsKeychainCredentialStore extends CredentialStoreInterface {
  constructor({ platform = process.platform, service = 'enterprise-forensic-recovery', runner = execFileAsync } = {}) {
    super();
    this.backend = keychainBackend(platform);
    this.service = service;
    this.runner = runner;
  }

  reference(provider, accountId) {
    return validateCredentialRef({ schema: 'recovery.cloud-credential-ref/v1', provider, accountId, handleId: `${KEYCHAIN_REF_PREFIX}${this.backend.name}:${this.service}:${provider}:${accountId}` });
  }

  async putCredential({ provider, accountId, metadata, secret }) {
    const normalized = assertCredentialInput({ provider, accountId, metadata, secret });
    const ref = this.reference(provider, accountId);
    const payload = secretPayload(normalized, secret);
    if (this.backend.name === 'macos-keychain') await this.runner(this.backend.command, ['add-generic-password', '-a', accountId, '-s', `${this.service}:${provider}`, '-w', payload, '-U'], { encoding: 'utf8' });
    else await this.runner(this.backend.command, ['store', '--label', this.service, 'service', `${this.service}:${provider}`, 'account', accountId], { input: payload, encoding: 'utf8' });
    return ref;
  }

  async get(provider, accountHint = null) {
    if (!accountHint) return null;
    const ref = this.reference(provider, accountHint);
    const payload = await this.#read(ref);
    const parsed = parseSecretPayload(payload);
    return [ref, validateCredentialMetadata(parsed.metadata)];
  }

  async getSecret(reference) {
    const ref = validateCredentialRef(reference);
    const payload = await this.#read(ref);
    return parseSecretPayload(payload).secret;
  }

  async delete(reference) {
    const ref = validateCredentialRef(reference);
    const [provider, accountId] = ref.handleId.split(':').slice(-2);
    if (this.backend.name === 'macos-keychain') await this.runner(this.backend.command, ['delete-generic-password', '-a', accountId, '-s', `${this.service}:${provider}`], { encoding: 'utf8' });
    else await this.runner(this.backend.command, ['clear', 'service', `${this.service}:${provider}`, 'account', accountId], { encoding: 'utf8' });
  }

  async list() {
    return [];
  }

  async #read(reference) {
    const [provider, accountId] = reference.handleId.split(':').slice(-2);
    try {
      if (this.backend.name === 'macos-keychain') {
        const result = await this.runner(this.backend.command, ['find-generic-password', '-a', accountId, '-s', `${this.service}:${provider}`, '-w'], { encoding: 'utf8' });
        return result.stdout.trim();
      }
      const result = await this.runner(this.backend.command, ['lookup', 'service', `${this.service}:${provider}`, 'account', accountId], { encoding: 'utf8' });
      return result.stdout.trim();
    } catch (error) {
      throw new CloudError({ code: CLOUD_ERROR_CODES.AUTH_REQUIRED, category: 'authorization', safeMessage: 'No usable credential was found in the OS keychain.', remediation: 'Authorize the provider and store a credential through the configured broker.' });
    }
  }
}

export class EnterpriseSecretManagerCredentialStore extends CredentialStoreInterface {
  constructor({ client, namespace = 'enterprise-forensic-recovery' } = {}) {
    super();
    if (!client || typeof client.get !== 'function' || typeof client.put !== 'function' || typeof client.delete !== 'function') throw new TypeError('Enterprise secret manager client must implement get, put, and delete');
    this.client = client;
    this.namespace = namespace;
  }

  reference(provider, accountId) {
    return validateCredentialRef({ schema: 'recovery.cloud-credential-ref/v1', provider, accountId, handleId: `${ENTERPRISE_REF_PREFIX}${this.namespace}/${provider}/${accountId}` });
  }

  async putCredential({ provider, accountId, metadata, secret }) {
    const normalized = assertCredentialInput({ provider, accountId, metadata, secret });
    const ref = this.reference(provider, accountId);
    await this.client.put(ref.handleId, { metadata: normalized, secret });
    return ref;
  }

  async get(provider, accountHint = null) {
    if (!accountHint) return null;
    const ref = this.reference(provider, accountHint);
    const record = await this.client.get(ref.handleId);
    if (!record) return null;
    return [ref, validateCredentialMetadata(record.metadata)];
  }

  async getSecret(reference) {
    const ref = validateCredentialRef(reference);
    const record = await this.client.get(ref.handleId);
    if (!record) throw new CloudError({ code: CLOUD_ERROR_CODES.AUTH_REQUIRED, category: 'authorization', safeMessage: 'No usable credential was found in the enterprise secret manager.' });
    return record.secret;
  }

  async delete(reference) {
    const ref = validateCredentialRef(reference);
    await this.client.delete(ref.handleId);
  }

  async list(provider = null) {
    if (typeof this.client.list !== 'function') return [];
    const records = await this.client.list(this.namespace, provider);
    return records.map((record) => {
      const providerId = record.provider ?? record.metadata?.provider;
      const accountId = record.accountId ?? record.metadata?.accountId;
      const ref = this.reference(providerId, accountId);
      return [ref, validateCredentialMetadata(record.metadata)];
    });
  }
}

export function storageAdapterInfo(adapter) {
  if (!(adapter instanceof CredentialStoreInterface)) throw new TypeError('Expected a credential-store adapter');
  return { schema: STORAGE_ADAPTER_SCHEMA, adapter: adapter.constructor.name, host: os.platform() };
}
