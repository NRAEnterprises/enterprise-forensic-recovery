import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createCase, addSource, imageSource, inspectSource, inventoryCase, identifyCase, carveFile, verifyCase, verifyAudit, doctor, extractArchives, STATUS } from '../src/index.js';
import { findNativeBinary } from '../src/native.js';
import { inspectFilesystem, recoverDeletedNtfs, recoverNtfsJournals, decodeNtfsJournalArtifacts, recoverExtMetadata, recoverExtExtents, inspectExtDirectory, inspectExtInodes, inspectExtXattrs, recoverExtDeletedCandidates, inspectExtDirectoryTree, inspectExtDirectorySlack, inspectExtFreeBlocks, inspectExtFreeInodes, inspectExtDeletedInodes, analyzeFatAllocation, discoverFatDirectories, recoverFatDeletedEntries } from '../src/filesystem.js';
import { inspectDatabase, recoverDatabasePages } from '../src/database.js';
const execFileAsync = promisify(execFile);
import { loadPolicy, savePolicy, assertOutputSafe } from '../src/policy.js';
import { main, EXIT } from '../src/cli.js';
import { analyzeExtJournal } from '../src/ext-journal.js';
import { resultStatusCatalog, recoveryMethodCatalog, compatibilityCatalog } from '../src/catalogs.js';
import { ZipWriter, Uint8ArrayReader, Uint8ArrayWriter } from '@zip.js/zip.js';

async function tempDir() { return fs.mkdtemp(path.join(os.tmpdir(), 'recovery-test-')); }

async function createZipFixture(zipPath, entryName, contents) { const writer = new ZipWriter(new Uint8ArrayWriter()); await writer.add(entryName, new Uint8ArrayReader(new Uint8Array(contents))); const archive = await writer.close(); await fs.writeFile(zipPath, archive); }

async function hostCommandAvailable(command, args = ['-v']) { try { await execFileAsync(command, args); return true; } catch { return false; } }

async function hostZipAvailable() { return hostCommandAvailable('zip', ['-v']); }

async function hostUnzipAvailable() { return hostCommandAvailable('unzip', ['-v']); }

test('recovery catalogs define explicit result semantics and support classes', () => { const statuses = resultStatusCatalog(); const methods = recoveryMethodCatalog(); const compatibility = compatibilityCatalog(); assert.equal(STATUS.CARVED, 'carved'); assert.ok(statuses.statuses.some(item => item.name === 'reconstructed')); assert.ok(methods.methods.some(item => item.class === 'experimental')); assert.equal(compatibility.compatibility.currentVersion, '0.5.1-rc.1'); });

test('creates case with read-only policy, inventories, identifies, and verifies', async () => {
  const root = await tempDir(); const input = path.join(root, 'input'); await fs.mkdir(input); const pdf = path.join(input, 'document.bin'); await fs.writeFile(pdf, Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from('test') ]));
  const c = await createCase(path.join(root, 'case')); await addSource(path.join(root, 'case'), input); const policy = await loadPolicy(path.join(root, 'case')); assert.equal(policy.readOnly, true); const inv = await inventoryCase(path.join(root, 'case')); assert.equal(inv.totals.files, 1); const f = inv.files.find(x => x.path === pdf); assert.equal(f.signature.kind, 'pdf'); assert.equal(f.extensionHint, 'bin'); const findings = await identifyCase(path.join(root, 'case')); assert.equal(findings.summary.recovered, 1); const verified = await verifyCase(path.join(root, 'case')); assert.equal(verified.ok, true); assert.ok(c.id);
});

test('verification reports source mutation after inventory', async () => { const root = await tempDir(); const input = path.join(root, 'input.txt'); const caseDir = path.join(root, 'case'); await fs.writeFile(input, 'before'); await createCase(caseDir); await addSource(caseDir, input); await inventoryCase(caseDir); await fs.writeFile(input, 'after'); const result = await verifyCase(caseDir); assert.equal(result.ok, false); assert.equal(result.totals.failed, 1); });

test('rejects duplicate sources and unsafe output paths', async () => { const root = await tempDir(); const input = path.join(root, 'input.txt'); await fs.writeFile(input, 'data'); const caseDir = path.join(root, 'case'); await createCase(caseDir); await addSource(caseDir, input); await assert.rejects(() => addSource(caseDir, input), /already registered/); assert.throws(() => assertOutputSafe(caseDir, [input], input), /inside source/); });

test('rejects duplicate case registration', async () => { const root = await tempDir(); const caseDir = path.join(root, 'case'); await createCase(caseDir); await assert.rejects(() => createCase(caseDir), /Case already exists/); });

test('inventories special files and does not follow symlinks by default', async () => { const root = await tempDir(); const input = path.join(root, 'input'); const fifo = path.join(input, 'pipe'); const target = path.join(input, 'target.txt'); const link = path.join(input, 'link.txt'); const caseDir = path.join(root, 'case'); await fs.mkdir(input); await fs.writeFile(target, 'target'); if (process.platform !== 'win32') await execFileAsync('mkfifo', [fifo]); await fs.symlink(target, link); await createCase(caseDir); await addSource(caseDir, input); const inv = await inventoryCase(caseDir); const fifoEntry = inv.files.find(item => item.path === fifo); if (process.platform !== 'win32') assert.equal(fifoEntry?.type, 'special'); assert.equal(inv.files.find(item => item.path === link)?.type, 'symlink'); });

test('carves embedded PDF signature and refuses artifact overwrite', async () => { const root = await tempDir(); const file = path.join(root, 'opaque.dat'); const output = path.join(root, 'carved'); const planned = path.join(root, 'planned'); await fs.writeFile(file, Buffer.concat([Buffer.from('prefix'), Buffer.from('%PDF-1.7'), Buffer.from('payload')])); const plan = await carveFile(file, planned, { dryRun: true }); assert.equal(plan.status, 'planned'); assert.equal(plan.artifacts[0].status, 'planned'); await assert.rejects(() => fs.access(planned)); const result = await carveFile(file, output); assert.equal(result.hits, 1); assert.equal(result.artifacts[0].offset, 6); assert.equal(result.artifacts[0].output.includes(result.sourceSha256.slice(0, 16)), true); assert.equal(result.artifacts[0].startOffset, 6); assert.equal(result.artifacts[0].endOffset, 21); assert.equal(result.artifacts[0].length, 15); assert.equal(result.artifacts[0].validation.valid, false); assert.equal(result.artifacts[0].status, 'uncertain'); await assert.rejects(() => carveFile(file, output), /EEXIST/); });

test('streaming carving recognizes expanded executable signatures', async () => { const root = await tempDir(); const file = path.join(root, 'mixed.bin'); const output = path.join(root, 'carved'); await fs.writeFile(file, Buffer.concat([Buffer.from('prefix'), Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from('payload')])); const result = await carveFile(file, output); assert.equal(result.hits, 1); assert.equal(result.artifacts[0].type, 'elf'); assert.equal(result.artifacts[0].status, 'uncertain'); });

test('doctor returns explicit capability report', async () => { const d = await doctor(); assert.equal(d.schema, 'recovery.doctor/v1'); assert.equal(d.version, '0.5.1-rc.1'); assert.equal(d.capabilities.hashing, true); assert.equal(typeof d.environment.isRoot, 'boolean'); assert.equal(typeof d.environment.writableTempDirectory, 'boolean'); assert.equal(typeof d.environment.filesystem.cwdFreeBytes, 'number'); assert.equal(typeof d.toolVersions.tar, 'string'); });

test('audit chain verifies after case and source events', async () => { const root = await tempDir(); const input = path.join(root, 'input.txt'); await fs.writeFile(input, 'audit'); const caseDir = path.join(root, 'case'); await createCase(caseDir); await addSource(caseDir, input); const result = await verifyAudit(caseDir); assert.equal(result.ok, true); assert.equal(result.records, 2); });

test('streaming image fallback creates a verified copy and supports resume', async () => { const root = await tempDir(); const input = path.join(root, 'source.bin'); const output = path.join(root, 'image.bin'); const planOutput = path.join(root, 'planned.img'); const caseDir = path.join(root, 'case'); await fs.writeFile(input, Buffer.alloc(3 * 1024 * 1024 + 17, 0x5a)); await createCase(caseDir); const plan = await imageSource(caseDir, input, planOutput, { dryRun: true }); assert.equal(plan.status, 'planned'); await assert.rejects(() => fs.access(planOutput)); const result = await imageSource(caseDir, input, output); assert.equal(result.complete, true); assert.equal(result.verification.match, true); assert.equal(result.copiedBytes, 3 * 1024 * 1024 + 17); assert.deepEqual(await fs.readFile(input), await fs.readFile(output)); const resumed = await imageSource(caseDir, input, output, { resume: true }); assert.equal(resumed.complete, true); assert.equal(resumed.verification.status, 'verified'); });

test('native accelerator matches and verifies the source when built', async (t) => { const binary = await findNativeBinary(); if (!binary) { t.skip('recovery-native binary not built'); return; } const root = await tempDir(); const input = path.join(root, 'source.bin'); const output = path.join(root, 'native-image.bin'); const caseDir = path.join(root, 'case'); await fs.writeFile(input, Buffer.from('native parity test\n'.repeat(10000))); await createCase(caseDir); const result = await imageSource(caseDir, input, output, { native: true }); assert.equal(result.complete, true); assert.equal(result.verification.match, true); assert.deepEqual(await fs.readFile(input), await fs.readFile(output)); });

test('source inspection detects an MBR signature without mounting the source', async () => { const root = await tempDir(); const file = path.join(root, 'disk.img'); const bytes = Buffer.alloc(1024); bytes[510] = 0x55; bytes[511] = 0xaa; await fs.writeFile(file, bytes); const result = await inspectSource(file); assert.equal(result.inspection.partitionTables[0].type, 'mbr'); assert.equal(result.inspection.isBlockDevice, false); });

test('source inspection parses a bounded GPT entry', async () => { const root = await tempDir(); const file = path.join(root, 'gpt.img'); const bytes = Buffer.alloc(64 * 1024); bytes.write('EFI PART', 512, 'ascii'); bytes.writeBigUInt64LE(2n, 584); bytes.writeUInt32LE(1, 592); bytes.writeUInt32LE(128, 596); bytes[1024] = 1; bytes.writeBigUInt64LE(4n, 1056); bytes.writeBigUInt64LE(20n, 1064); bytes.write('Data', 1080, 'utf16le'); await fs.writeFile(file, bytes); const result = await inspectSource(file); assert.equal(result.inspection.partitionTables[0].type, 'gpt'); assert.equal(result.inspection.partitionTables[0].partitions[0].firstLba, 4); assert.equal(result.inspection.partitionTables[0].partitions[0].name, 'Data'); });

test('GZIP validation and quota-enforced extraction recover a single stream', async () => { const root = await tempDir(); const source = path.join(root, 'source.txt'); const gzip = path.join(root, 'source.txt.gz'); const output = path.join(root, 'out'); await fs.writeFile(source, 'gzip recovery fixture\n'.repeat(100)); const compressed = await execFileAsync('gzip', ['-c', source], { encoding: 'buffer' }); await fs.writeFile(gzip, compressed.stdout); const caseDir = path.join(root, 'case'); await createCase(caseDir); await addSource(caseDir, gzip); await inventoryCase(caseDir); const validation = await (await import('../src/index.js')).validateArchives(caseDir); assert.equal(validation.results[0].status, 'recovered'); assert.equal(validation.results[0].provenance.tool, 'gzip'); assert.deepEqual(validation.results[0].provenance.checks, ['header', 'compressed-stream-crc', 'trailer']); const plan = await extractArchives(caseDir, output, { dryRun: true }); assert.equal(plan.results[0].status, 'planned'); await assert.rejects(() => fs.access(output)); const extraction = await extractArchives(caseDir, output); assert.equal(extraction.results[0].status, 'recovered'); assert.equal(extraction.results[0].provenance.validator, 'gzip -cd'); assert.deepEqual(await fs.readFile(path.join(output, 'source.txt')), await fs.readFile(source)); });

test('truncated GZIP extraction preserves bounded partial output evidence', async () => { const root = await tempDir(); const source = path.join(root, 'partial.txt'); const gzip = path.join(root, 'partial.txt.gz'); const output = path.join(root, 'out'); const caseDir = path.join(root, 'case'); await fs.writeFile(source, 'partial gzip fixture\n'.repeat(100)); const compressed = await execFileAsync('gzip', ['-c', source], { encoding: 'buffer' }); await fs.writeFile(gzip, compressed.stdout.subarray(0, Math.max(1, compressed.stdout.length - 8))); await createCase(caseDir); await addSource(caseDir, gzip); await inventoryCase(caseDir); const extraction = await extractArchives(caseDir, output); assert.equal(extraction.results[0].status, 'partial'); assert.equal(extraction.results[0].provenance.partial, true); assert.ok(extraction.results[0].bytes > 0); assert.equal((await fs.stat(path.join(output, 'partial.txt'))).size, extraction.results[0].bytes); });

test('bzip2 and xz streams validate and extract with bounded provenance', async (t) => {
  if (process.platform !== 'linux') { t.skip('host bzip2/xz validation is covered on Linux; hosted non-Linux tools may not terminate deterministically'); return; }
  const root = await tempDir(); const source = path.join(root, 'streams.txt'); await fs.writeFile(source, 'portable stream fixture\n'.repeat(20));
  for (const [command, extension, tool] of [['bzip2', 'bz2', 'bzip2'], ['xz', 'xz', 'xz']]) { const compressed = await execFileAsync(command, ['-c', source], { encoding: 'buffer' });
    const archive = path.join(root, `streams.${extension}`); const output = path.join(root, `out-${extension}`); await fs.writeFile(archive, compressed.stdout);
    const caseDir = path.join(root, `case-${extension}`); await createCase(caseDir); await addSource(caseDir, archive); await inventoryCase(caseDir); const validation = await (await import('../src/index.js')).validateArchives(caseDir);
    assert.equal(validation.results[0].status, 'recovered'); assert.equal(validation.results[0].provenance.tool, tool); const extraction = await extractArchives(caseDir, output);
    assert.equal(extraction.results[0].status, 'recovered'); assert.equal(extraction.results[0].provenance.validator, `${tool} -cd`); assert.deepEqual(await fs.readFile(path.join(output, 'streams')), await fs.readFile(source));
  }
});

test('unsupported container formats are identified without false recovery claims', async () => { const root = await tempDir(); for (const [name, bytes, kind] of [['sample.zst', Buffer.from('28b52ffd', 'hex'), 'zstd'], ['sample.7z', Buffer.from('377abcaf271c', 'hex'), '7z'], ['sample.rar', Buffer.from('526172211a07', 'hex'), 'rar']]) { const file = path.join(root, name); await fs.writeFile(file, bytes); const caseDir = path.join(root, `case-${kind}`); await createCase(caseDir); await addSource(caseDir, file); await inventoryCase(caseDir); const validation = await (await import('../src/index.js')).validateArchives(caseDir); assert.equal(validation.results[0].status, 'unsupported'); assert.equal(validation.results[0].provenance.formatDetected, kind); assert.equal(validation.results[0].provenance.availability, 'unavailable'); } });

test('ISO and CPIO extensions are classified as unavailable rather than corrupted', async () => { const root = await tempDir(); for (const [name, kind] of [['disc.iso', 'iso'], ['archive.cpio', 'cpio']]) { const file = path.join(root, name); await fs.writeFile(file, 'forensic placeholder'); const caseDir = path.join(root, `case-${kind}`); await createCase(caseDir); await addSource(caseDir, file); await inventoryCase(caseDir); const validation = await (await import('../src/index.js')).validateArchives(caseDir); assert.equal(validation.results[0].status, 'unsupported'); assert.equal(validation.results[0].provenance.formatDetected, kind); } });

test('ZIP extraction enforces expanded-byte quotas before writes', async (t) => { if (!(await hostUnzipAvailable())) { t.skip('ZIP extraction requires a host unzip validator'); return; } const root = await tempDir(); const source = path.join(root, 'source.txt'); const zip = path.join(root, 'source.zip'); const output = path.join(root, 'out'); const caseDir = path.join(root, 'case'); await fs.writeFile(source, 'zip quota fixture'.repeat(20)); await createZipFixture(zip, path.basename(source), await fs.readFile(source)); await createCase(caseDir); await savePolicy(caseDir, { ...(await loadPolicy(caseDir)), maxArchiveExpandedBytes: 10 }); await addSource(caseDir, zip); await inventoryCase(caseDir); const extraction = await extractArchives(caseDir, output); assert.equal(extraction.results[0].status, 'unsupported'); assert.match(extraction.results[0].error, /Archive expanded-byte quota exceeded/); await assert.rejects(() => fs.access(output)); });

test('ZIP validation records maintained-library metadata provenance', async (t) => { if (!(await hostUnzipAvailable())) { t.skip('ZIP validation provenance requires a host unzip validator'); return; } const root = await tempDir(); const source = path.join(root, 'source.txt'); const zip = path.join(root, 'source.zip'); const caseDir = path.join(root, 'case'); await fs.writeFile(source, 'zip metadata fixture'); await createZipFixture(zip, path.basename(source), await fs.readFile(source)); await createCase(caseDir); await addSource(caseDir, zip); await inventoryCase(caseDir); const validation = await (await import('../src/index.js')).validateArchives(caseDir); assert.equal(validation.results[0].status, 'recovered'); assert.equal(validation.results[0].provenance.metadataEngine, '@zip.js/zip.js'); assert.equal(validation.results[0].provenance.encryptedEntries, 0); });

test('encrypted ZIP validation reports readable metadata and key requirement', async (t) => { if (!(await hostZipAvailable()) || !(await hostUnzipAvailable())) { t.skip('password-protected ZIP validation requires host zip and unzip tools'); return; } const root = await tempDir(); const source = path.join(root, 'secret.txt'); const zip = path.join(root, 'secret.zip'); const caseDir = path.join(root, 'case'); await fs.writeFile(source, 'encrypted archive fixture'); await execFileAsync('zip', ['-q', '-P', 'fixture-key', zip, path.basename(source)], { cwd: root }); await createCase(caseDir); await addSource(caseDir, zip); await inventoryCase(caseDir); const validation = await (await import('../src/index.js')).validateArchives(caseDir); assert.equal(validation.results[0].status, 'encrypted'); assert.equal(validation.results[0].provenance.encryptionState, 'key-required'); assert.equal(validation.results[0].provenance.encryptedEntries, 1); });

test('split ZIP validation rejects missing numbered parts before extraction', async (t) => { if (!(await hostUnzipAvailable())) { t.skip('split ZIP extraction requires a host unzip validator'); return; } const root = await tempDir(); const source = path.join(root, 'source.txt'); const zip = path.join(root, 'source.zip'); const output = path.join(root, 'out'); const caseDir = path.join(root, 'case'); await fs.writeFile(source, 'split archive fixture'); await createZipFixture(zip, path.basename(source), await fs.readFile(source)); await fs.writeFile(path.join(root, 'source.z02'), 'orphan split part'); await createCase(caseDir); await addSource(caseDir, zip); await inventoryCase(caseDir); const extraction = await extractArchives(caseDir, output); assert.equal(extraction.results[0].status, 'unsupported'); assert.match(extraction.results[0].error, /Split ZIP parts incomplete/); await assert.rejects(() => fs.access(output)); });

test('ZIP validation recovers local entries after central-directory damage', async (t) => { if (!(await hostUnzipAvailable())) { t.skip('damaged ZIP validation requires a host unzip validator'); return; } const root = await tempDir(); const source = path.join(root, 'source.txt'); const zip = path.join(root, 'damaged.zip'); const caseDir = path.join(root, 'case'); await fs.writeFile(source, 'local header fixture'); await createZipFixture(zip, path.basename(source), await fs.readFile(source)); const full = await fs.readFile(zip); const centralDirectory = full.indexOf(Buffer.from('504b0506', 'hex')); assert.ok(centralDirectory > 0); await fs.writeFile(zip, full.subarray(0, centralDirectory)); await createCase(caseDir); await addSource(caseDir, zip); await inventoryCase(caseDir); const validation = await (await import('../src/index.js')).validateArchives(caseDir); assert.equal(validation.results[0].status, 'partial'); assert.equal(validation.results[0].provenance.repairMethod, 'bounded-local-header-scan'); assert.equal(validation.results[0].provenance.recoveredEntries.length, 1); });

test('archive extraction reports missing host tools as unsupported', async () => { const root = await tempDir(); const source = path.join(root, 'source.txt'); const zip = path.join(root, 'source.zip'); const output = path.join(root, 'out'); await fs.writeFile(source, 'archive fixture'); await createZipFixture(zip, path.basename(source), await fs.readFile(source)); const caseDir = path.join(root, 'case'); await createCase(caseDir); await addSource(caseDir, zip); await inventoryCase(caseDir); const previousPath = process.env.PATH; process.env.PATH = path.join(root, 'empty-bin'); try { const extraction = await extractArchives(caseDir, output); assert.equal(extraction.results[0].status, 'unsupported'); assert.match(extraction.results[0].error, /requires host tool/); } finally { process.env.PATH = previousPath; } });

test('archive extraction rejects duplicate entry paths', async () => { const root = await tempDir(); const source = path.join(root, 'source.txt'); const tar = path.join(root, 'duplicate.tar'); const output = path.join(root, 'out'); await fs.writeFile(source, 'archive fixture'); await execFileAsync('tar', ['-cf', tar, '-C', root, 'source.txt', 'source.txt']); const caseDir = path.join(root, 'case'); await createCase(caseDir); await addSource(caseDir, tar); await inventoryCase(caseDir); const extraction = await extractArchives(caseDir, output); assert.equal(extraction.results[0].status, 'unsupported'); assert.match(extraction.results[0].error, /Duplicate archive entry path/); });

test('archive extraction rejects reserved device-name entries', async () => { const root = await tempDir(); const deviceName = path.join(root, 'CON'); const tar = path.join(root, 'device-name.tar'); const output = path.join(root, 'out'); await fs.writeFile(deviceName, 'unsafe archive fixture'); await execFileAsync('tar', ['-cf', tar, '-C', root, 'CON']); const caseDir = path.join(root, 'case'); await createCase(caseDir); await addSource(caseDir, tar); await inventoryCase(caseDir); const extraction = await extractArchives(caseDir, output); assert.equal(extraction.results[0].status, 'unsupported'); assert.match(extraction.results[0].error, /Unsafe archive entry path/); });

test('archive extraction rejects tar links before writes', async () => { const root = await tempDir(); const target = path.join(root, 'target.txt'); const link = path.join(root, 'link.txt'); const tar = path.join(root, 'link.tar'); const output = path.join(root, 'out'); await fs.writeFile(target, 'target'); await fs.symlink('target.txt', link); await execFileAsync('tar', ['-cf', tar, '-C', root, 'link.txt']); const caseDir = path.join(root, 'case'); await createCase(caseDir); await addSource(caseDir, tar); await inventoryCase(caseDir); const extraction = await extractArchives(caseDir, output); assert.equal(extraction.results[0].status, 'unsupported'); assert.match(extraction.results[0].error, /Unsafe archive member type: symlink/); await assert.rejects(() => fs.access(output)); });

test('archive extraction enforces configured member depth', async () => { const root = await tempDir(); const nested = path.join(root, 'a', 'b', 'c', 'payload.txt'); const tar = path.join(root, 'deep.tar'); const output = path.join(root, 'out'); await fs.mkdir(path.dirname(nested), { recursive: true }); await fs.writeFile(nested, 'deep archive fixture'); await execFileAsync('tar', ['-cf', tar, '-C', root, 'a']); const caseDir = path.join(root, 'case'); await createCase(caseDir); await savePolicy(caseDir, { ...(await loadPolicy(caseDir)), maxArchiveDepth: 2 }); await addSource(caseDir, tar); await inventoryCase(caseDir); const extraction = await extractArchives(caseDir, output); assert.equal(extraction.results[0].status, 'unsupported'); assert.match(extraction.results[0].error, /Archive entry depth limit exceeded/); await assert.rejects(() => fs.access(output)); });

test('NTFS parser emits a deleted MFT candidate with resident filename', async () => { const root = await tempDir(); const image = path.join(root, 'ntfs.img'); const bytes = Buffer.alloc(8192); bytes.write('NTFS    ', 3, 'ascii'); bytes.writeUInt16LE(512, 11); bytes[13] = 1; bytes.writeBigUInt64LE(8n, 48); bytes.writeInt8(-10, 64); const record = 4096; bytes.write('FILE', record, 'ascii'); bytes.writeUInt16LE(56, record + 20); bytes.writeUInt32LE(0x30, record + 56); bytes.writeUInt32LE(100, record + 60); bytes[record + 64] = 0; bytes.writeUInt32LE(80, record + 72); bytes.writeUInt16LE(24, record + 76); bytes[record + 80 + 64] = 7; bytes.write('Deleted', record + 80 + 66, 'utf16le'); bytes.writeUInt32LE(42, record + 44); await fs.writeFile(image, bytes); const inspection = await inspectFilesystem(image); assert.equal(inspection.filesystems[0].type, 'ntfs'); const plan = await recoverDeletedNtfs(image, path.join(root, 'planned'), { dryRun: true }); assert.equal(plan.status, 'planned'); await assert.rejects(() => fs.access(path.join(root, 'planned'))); const result = await recoverDeletedNtfs(image, path.join(root, 'recovered')); assert.equal(result.candidates.length, 1); assert.equal(result.candidates[0].names[0], 'Deleted'); });

test('NTFS nonresident runlist reconstruction and journal stream extraction are bounded', async () => { const root = await tempDir(); const image = path.join(root, 'ntfs-runlist.img'); const bytes = Buffer.alloc(10 * 1024); bytes.write('NTFS    ', 3, 'ascii'); bytes.writeUInt16LE(512, 11); bytes[13] = 1; bytes.writeBigUInt64LE(8n, 48); bytes.writeInt8(-10, 64); const record = 4096; bytes.write('FILE', record, 'ascii'); bytes.writeUInt16LE(56, record + 20); bytes.writeUInt32LE(0x30, record + 56); bytes.writeUInt32LE(120, record + 60); bytes[record + 64] = 0; bytes.writeUInt32LE(96, record + 72); bytes.writeUInt16LE(24, record + 76); bytes[record + 80 + 64] = 8; bytes.write('$UsnJrnl', record + 80 + 66, 'utf16le'); const attr = record + 176; bytes.writeUInt32LE(0x80, attr); bytes.writeUInt32LE(80, attr + 4); bytes[attr + 8] = 1; bytes.writeBigUInt64LE(0n, attr + 16); bytes.writeBigUInt64LE(0n, attr + 24); bytes.writeUInt16LE(64, attr + 32); bytes.writeBigUInt64LE(512n, attr + 40); bytes.writeBigUInt64LE(512n, attr + 48); bytes[attr + 64] = 0x11; bytes[attr + 65] = 1; bytes[attr + 66] = 0x10; bytes[attr + 67] = 0; bytes.write('journal-data', 8192, 'ascii'); await fs.writeFile(image, bytes); const output = path.join(root, 'recovered'); const result = await recoverDeletedNtfs(image, output); assert.equal(result.candidates.length, 1); assert.equal(result.candidates[0].reconstructedStreams[0].complete, true); assert.equal((await fs.readFile(result.candidates[0].reconstructedStreams[0].output)).subarray(0, 12).toString(), 'journal-data'); const journalPlan = await recoverNtfsJournals(image, path.join(root, 'planned-journals'), { dryRun: true }); assert.equal(journalPlan.status, 'planned'); const journals = await recoverNtfsJournals(image, path.join(root, 'journals')); assert.equal(journals.streams.length, 1); const decoded = await decodeNtfsJournalArtifacts(path.join(root, 'journals')); assert.equal(decoded.decoded.length, 1); });

test('ext metadata recovery distinguishes journal inode and orphan head', async () => { const root = await tempDir(); const image = path.join(root, 'ext.img'); const bytes = Buffer.alloc(8192); bytes.writeUInt16LE(0xef53, 1024 + 56); bytes.writeUInt32LE(7, 1024 + 224); bytes.writeUInt32LE(11, 1024 + 232); bytes.writeUInt32BE(0xc03b3998, 4096); bytes.writeUInt32BE(1, 4100); bytes.writeUInt32BE(7, 4104); await fs.writeFile(image, bytes); const plan = await recoverExtMetadata(image, path.join(root, 'planned-ext'), { dryRun: true }); assert.equal(plan.status, 'planned'); const result = await recoverExtMetadata(image, path.join(root, 'ext-report')); assert.equal(result.filesystem.type, 'ext-family'); assert.equal(result.journalInode, 7); assert.equal(result.orphanHead, 11); assert.equal(result.journalMagicHits.length, 1); assert.equal(result.journalMagicHits[0].blockTypeName, 'descriptor'); });

test('journal decoding names USN reasons and JBD2 block types', async () => { const root = await tempDir(); const dir = path.join(root, 'journal'); await fs.mkdir(dir); const artifact = path.join(dir, 'usn.bin'); const usn = Buffer.alloc(80); usn.writeUInt32LE(76, 0); usn.writeUInt16LE(2, 4); usn.writeUInt16LE(0, 6); usn.writeUInt32LE(0x00400100, 40); usn.writeUInt16LE(16, 56); usn.writeUInt16LE(60, 58); usn.write('file.txt', 60, 'utf16le'); await fs.writeFile(artifact, usn); await fs.writeFile(path.join(dir, 'journal-manifest.json'), JSON.stringify({ streams: [{ output: artifact, names: ['$UsnJrnl'], copiedBytes: usn.length }] })); const result = await decodeNtfsJournalArtifacts(dir); assert.deepEqual(result.decoded[0].usn.records[0].reasonFlags, ['FILE_CREATE', 'CLOSE']); });

test('SQLite inspection and structural page recovery preserve page provenance', async () => { const root = await tempDir(); const database = path.join(root, 'sample.db'); const bytes = Buffer.alloc(1024); bytes.write('SQLite format 3\u0000', 0, 'ascii'); bytes.writeUInt16BE(1024, 16); bytes[18] = 1; bytes[19] = 1; bytes.writeUInt32BE(1, 28); bytes.writeUInt32BE(1, 52); bytes.writeUInt32BE(1, 56); bytes[100] = 0x0d; bytes.writeUInt16BE(1, 103); bytes.writeUInt16BE(900, 108); bytes[900] = 8; await fs.writeFile(database, bytes); const inspection = await inspectDatabase(database); assert.equal(inspection.header.valid, true); assert.equal(inspection.header.pageSize, 1024); const plan = await recoverDatabasePages(database, path.join(root, 'planned-pages'), { dryRun: true }); assert.equal(plan.status, 'planned'); const result = await recoverDatabasePages(database, path.join(root, 'pages')); assert.equal(result.pages.length, 1); assert.equal(result.pages[0].pageType, 'table-leaf'); assert.equal(result.pages[0].candidates[0].byteOffset, 900); });

test('CLI returns stable usage status for an unknown command', async () => { await assert.rejects(() => main(['not-a-command']), error => error.exitCode === EXIT.USAGE); });

test('CLI supports the read-only inspect compatibility alias', async () => { const root = await tempDir(); const source = path.join(root, 'source.bin'); await fs.writeFile(source, 'alias'); assert.equal(await main(['inspect', source, '--quiet']), EXIT.OK); });

test('archive extraction refuses a destination inside a registered source', async () => { const root = await tempDir(); const source = path.join(root, 'source'); await fs.mkdir(source); const caseDir = path.join(root, 'case'); await createCase(caseDir); await addSource(caseDir, source); await assert.rejects(() => extractArchives(caseDir, source), /inside source/); });

test('dedicated ext analyzer walks bounded orphan chains and groups committed JBD2 evidence', () => { const bytes = Buffer.alloc(8192); bytes.writeUInt16LE(0xef53, 1024 + 56); bytes.writeUInt32LE(16, 1024 + 40); bytes.writeUInt32LE(16, 1024); bytes.writeUInt32LE(4, 1024 + 32); bytes.writeUInt16LE(128, 1024 + 88); bytes.writeUInt32LE(1, 1024 + 232); bytes.writeUInt32LE(4, 2048 + 8); bytes.writeUInt32LE(2, 4096 + 20); bytes.writeUInt32LE(0, 4096 + 128 + 20); for (const [offset, type] of [[6144, 1], [6160, 5], [6176, 2]]) { bytes.writeUInt32BE(0xc03b3998, offset); bytes.writeUInt32BE(type, offset + 4); bytes.writeUInt32BE(9, offset + 8); } const result = analyzeExtJournal(bytes); assert.equal(result.orphanRecovery.candidates.length, 2); assert.equal(result.orphanRecovery.status, 'complete'); assert.equal(result.journal.hits.length, 3); assert.equal(result.journal.transactions[0].status, 'committed-evidence'); assert.equal(result.journal.transactions[0].revokedBlocks, 1); });

test('NTFS resident DATA attributes are recovered with resident provenance', async () => { const root = await tempDir(); const image = path.join(root, 'ntfs-resident.img'); const bytes = Buffer.alloc(8192); bytes.write('NTFS    ', 3, 'ascii'); bytes.writeUInt16LE(512, 11); bytes[13] = 1; bytes.writeBigUInt64LE(8n, 48); bytes.writeInt8(-10, 64); const record = 4096; const attr = record + 56; const content = Buffer.from('resident evidence'); bytes.write('FILE', record, 'ascii'); bytes.writeUInt16LE(56, record + 20); bytes.writeUInt16LE(0, record + 22); bytes.writeUInt32LE(0x80, attr); bytes.writeUInt32LE(32 + content.length, attr + 4); bytes[attr + 8] = 0; bytes.writeUInt32LE(content.length, attr + 16); bytes.writeUInt16LE(24, attr + 20); content.copy(bytes, attr + 24); await fs.writeFile(image, bytes); const result = await recoverDeletedNtfs(image, path.join(root, 'recovered')); assert.equal(result.candidates.length, 1); const stream = result.candidates[0].reconstructedStreams[0]; assert.equal(stream.resident, true); assert.equal(stream.complete, true); assert.deepEqual(await fs.readFile(stream.output), content); assert.equal(result.candidates[0].dataStreams[0].resident, true); });

test('FAT32 allocation analysis follows bounded chains without writing', async () => { const root = await tempDir(); const image = path.join(root, 'fat32.img'); const bytes = Buffer.alloc(300 * 512); bytes.writeUInt16LE(512, 11); bytes[13] = 1; bytes.writeUInt16LE(1, 14); bytes[16] = 1; bytes.writeUInt32LE(300, 32); bytes.writeUInt32LE(1, 36); bytes.writeUInt32LE(2, 44); bytes.write('FAT32   ', 82, 'ascii'); bytes[510] = 0x55; bytes[511] = 0xaa; bytes.writeUInt32LE(0x0ffffff8, 512); bytes.writeUInt32LE(0x0fffffff, 516); bytes.writeUInt32LE(3, 520); bytes.writeUInt32LE(0x0fffffff, 524); await fs.writeFile(image, bytes); const before = await fs.readFile(image); const result = await analyzeFatAllocation(image, { startClusters: [2], discoverEntries: false }); assert.equal(result.filesystem.fatType, 'fat32'); assert.equal(result.chains[0].status, 'complete'); assert.deepEqual(result.chains[0].clusters.map(item => item.cluster), [2, 3]); assert.deepEqual(await fs.readFile(image), before); });

test('FAT32 directory discovery reports live and deleted start clusters', async () => { const root = await tempDir(); const image = path.join(root, 'fat32-directory.img'); const bytes = Buffer.alloc(300 * 512); bytes.writeUInt16LE(512, 11); bytes[13] = 1; bytes.writeUInt16LE(1, 14); bytes[16] = 1; bytes.writeUInt32LE(300, 32); bytes.writeUInt32LE(1, 36); bytes.writeUInt32LE(2, 44); bytes.write('FAT32   ', 82, 'ascii'); bytes[510] = 0x55; bytes[511] = 0xaa; bytes.writeUInt32LE(0x0ffffff8, 512); bytes.writeUInt32LE(0x0fffffff, 516); bytes.writeUInt32LE(0x0fffffff, 520); bytes.writeUInt32LE(0x0fffffff, 524); bytes.writeUInt32LE(0x0fffffff, 528); const dir = 1024; bytes.write('FILE    TXT', dir, 'ascii'); bytes[dir + 11] = 0x20; bytes.writeUInt16LE(3, dir + 26); bytes.writeUInt32LE(123, dir + 28); bytes[dir + 32] = 0xe5; bytes.write('OLD     BIN', dir + 33, 'ascii'); bytes[dir + 32 + 11] = 0x20; bytes.writeUInt16LE(4, dir + 32 + 26); bytes.writeUInt32LE(77, dir + 32 + 28); await fs.writeFile(image, bytes); const result = await analyzeFatAllocation(image); assert.equal(result.directory.length, 2); assert.equal(result.directory[0].name, 'FILE.TXT'); assert.equal(result.directory[0].deleted, false); assert.equal(result.directory[1].deleted, true); assert.equal(result.directory[1].startCluster, 4); assert.deepEqual(result.chains.map(chain => chain.start), [3, 4]); });

test('FAT32 directory traversal reconstructs bounded long filenames', async () => { const root = await tempDir(); const image = path.join(root, 'fat32-subdir.img'); const bytes = Buffer.alloc(300 * 512); bytes.writeUInt16LE(512, 11); bytes[13] = 1; bytes.writeUInt16LE(1, 14); bytes[16] = 1; bytes.writeUInt32LE(300, 32); bytes.writeUInt32LE(1, 36); bytes.writeUInt32LE(2, 44); bytes.write('FAT32   ', 82, 'ascii'); bytes[510] = 0x55; bytes[511] = 0xaa; bytes.writeUInt32LE(0x0ffffff8, 512); bytes.writeUInt32LE(0x0fffffff, 516); bytes.writeUInt32LE(0x0fffffff, 520); bytes.writeUInt32LE(0x0fffffff, 524); bytes.writeUInt32LE(0x0fffffff, 528); bytes.writeUInt32LE(0x0fffffff, 532); const rootDir = 1024; bytes.write('SUBDIR  ', rootDir, 'ascii'); bytes.write('   ', rootDir + 8, 'ascii'); bytes[rootDir + 11] = 0x10; bytes.writeUInt16LE(5, rootDir + 26); const subdir = 2560; const lfn = Buffer.alloc(32); lfn[0] = 1; Buffer.from('Long.', 'utf16le').copy(lfn, 1); Buffer.from('txt', 'utf16le').copy(lfn, 14); lfn[11] = 0x0f; lfn.copy(bytes, subdir); bytes.write('LONG    TXT', subdir + 32, 'ascii'); bytes[subdir + 32 + 11] = 0x20; bytes.writeUInt16LE(6, subdir + 32 + 26); await fs.writeFile(image, bytes); const result = await discoverFatDirectories(image); assert.equal(result.entries.length, 2); assert.equal(result.entries[0].name, 'SUBDIR'); assert.equal(result.entries[1].longName, 'Long.txt'); assert.equal(result.entries[1].name, 'Long.txt'); assert.equal(result.entries[1].parent, 'SUBDIR'); });

test('FAT32 deleted-entry recovery writes bounded evidence artifacts', async () => { const root = await tempDir(); const image = path.join(root, 'fat32-deleted.img'); const bytes = Buffer.alloc(300 * 512); bytes.writeUInt16LE(512, 11); bytes[13] = 1; bytes.writeUInt16LE(1, 14); bytes[16] = 1; bytes.writeUInt32LE(300, 32); bytes.writeUInt32LE(1, 36); bytes.writeUInt32LE(2, 44); bytes.write('FAT32   ', 82, 'ascii'); bytes[510] = 0x55; bytes[511] = 0xaa; bytes.writeUInt32LE(0x0ffffff8, 512); bytes.writeUInt32LE(0x0fffffff, 516); bytes.writeUInt32LE(0x0fffffff, 520); bytes.writeUInt32LE(0x0fffffff, 524); bytes[1024] = 0xe5; bytes.write('ELETED  TXT', 1025, 'ascii'); bytes[1035] = 0x20; bytes.writeUInt16LE(3, 1050); bytes.writeUInt32LE(12, 1052); Buffer.from('deleted-data').copy(bytes, 1536); await fs.writeFile(image, bytes); const before = await fs.readFile(image); const result = await recoverFatDeletedEntries(image, path.join(root, 'recovered')); assert.equal(result.candidates.length, 1); assert.equal(result.candidates[0].status, 'recovered'); assert.deepEqual(await fs.readFile(result.candidates[0].output), Buffer.from('deleted-data')); assert.deepEqual(await fs.readFile(image), before); });

test('ext extent reconstruction copies leaf extents with provenance', async () => { const root = await tempDir(); const image = path.join(root, 'ext-extents.img'); const bytes = Buffer.alloc(16 * 1024); bytes.writeUInt32LE(16, 1024); bytes.writeUInt32LE(32, 1024 + 4); bytes.writeUInt32LE(16, 1024 + 40); bytes.writeUInt16LE(0xef53, 1024 + 56); bytes.writeUInt32LE(0, 1024 + 24); bytes.writeUInt16LE(128, 1024 + 88); bytes.writeUInt32LE(8, 2048 + 8); const inode = 8192; bytes.writeUInt32LE(1024, inode + 4); bytes.writeUInt16LE(0xf30a, inode + 40); bytes.writeUInt16LE(1, inode + 42); bytes.writeUInt16LE(0, inode + 44); bytes.writeUInt16LE(0, inode + 46); bytes.writeUInt32LE(0, inode + 52); bytes.writeUInt16LE(1, inode + 56); bytes.writeUInt16LE(0, inode + 58); bytes.writeUInt32LE(12, inode + 60); Buffer.from('ext-evidence').copy(bytes, 12 * 1024); await fs.writeFile(image, bytes); const before = await fs.readFile(image); const output = path.join(root, 'recovered.bin'); const result = await recoverExtExtents(image, 1, output); assert.equal(result.complete, true); assert.equal(result.extents[0].action, 'extent-copy'); assert.equal((await fs.readFile(output)).subarray(0, 12).toString(), 'ext-evidence'); assert.deepEqual(await fs.readFile(image), before); });

test('ext directory inspection parses entries and preserves slack candidates', async () => { const root = await tempDir(); const image = path.join(root, 'ext-directory.img'); const bytes = Buffer.alloc(16 * 1024); bytes.writeUInt32LE(16, 1024); bytes.writeUInt32LE(32, 1024 + 4); bytes.writeUInt32LE(16, 1024 + 40); bytes.writeUInt16LE(0xef53, 1024 + 56); bytes.writeUInt32LE(0, 1024 + 24); bytes.writeUInt16LE(128, 1024 + 88); bytes.writeUInt32LE(8, 2048 + 8); const inode = 8192; bytes.writeUInt32LE(1024, inode + 4); bytes.writeUInt16LE(0xf30a, inode + 40); bytes.writeUInt16LE(1, inode + 42); bytes.writeUInt16LE(0, inode + 44); bytes.writeUInt16LE(0, inode + 46); bytes.writeUInt32LE(0, inode + 52); bytes.writeUInt16LE(1, inode + 56); bytes.writeUInt16LE(0, inode + 58); bytes.writeUInt32LE(12, inode + 60); const dir = 12 * 1024; bytes.writeUInt32LE(2, dir); bytes.writeUInt16LE(32, dir + 4); bytes[dir + 6] = 2; bytes[dir + 7] = 2; bytes.write('ok', dir + 8, 'ascii'); bytes.writeUInt32LE(7, dir + 16); bytes.writeUInt16LE(16, dir + 20); bytes[dir + 22] = 4; bytes[dir + 23] = 1; bytes.write('lost', dir + 24, 'ascii'); await fs.writeFile(image, bytes); const result = await inspectExtDirectory(image, 1); assert.equal(result.entries[0].name, 'ok'); assert.equal(result.deletedCandidates[0].name, 'lost'); assert.equal(result.deletedCandidates[0].evidence, 'directory-record-slack'); });

test('ext inode inspection preserves forensic metadata and timestamps', async () => { const root = await tempDir(); const image = path.join(root, 'ext-inodes.img'); const bytes = Buffer.alloc(16 * 1024); bytes.writeUInt32LE(16, 1024); bytes.writeUInt32LE(32, 1024 + 4); bytes.writeUInt32LE(16, 1024 + 40); bytes.writeUInt16LE(0xef53, 1024 + 56); bytes.writeUInt32LE(0, 1024 + 24); bytes.writeUInt16LE(128, 1024 + 88); bytes.writeUInt32LE(8, 2048 + 8); const inode = 8192; bytes.writeUInt16LE(0x81a4, inode); bytes.writeUInt16LE(1000, inode + 2); bytes.writeUInt32LE(4096, inode + 4); bytes.writeUInt32LE(1700000000, inode + 8); bytes.writeUInt32LE(1700000010, inode + 12); bytes.writeUInt32LE(1700000020, inode + 16); bytes.writeUInt32LE(1700000030, inode + 20); bytes.writeUInt16LE(1001, inode + 24); bytes.writeUInt16LE(2, inode + 26); bytes.writeUInt32LE(8, inode + 28); bytes.writeUInt32LE(0x1000, inode + 32); await fs.writeFile(image, bytes); const result = await inspectExtInodes(image, [1]); assert.equal(result.inodes[0].uid, 1000); assert.equal(result.inodes[0].gid, 1001); assert.equal(result.inodes[0].size, 4096); assert.equal(result.inodes[0].flags, 0x1000); assert.equal(result.inodes[0].deletionTime, 1700000030); assert.match(result.inodes[0].mtimeIso, /^2023-/); });

test('ext xattr inspection preserves namespace and value provenance', async () => { const root = await tempDir(); const image = path.join(root, 'ext-xattrs.img'); const bytes = Buffer.alloc(16 * 1024); bytes.writeUInt32LE(16, 1024); bytes.writeUInt32LE(32, 1024 + 4); bytes.writeUInt32LE(16, 1024 + 40); bytes.writeUInt16LE(0xef53, 1024 + 56); bytes.writeUInt32LE(0, 1024 + 24); bytes.writeUInt16LE(128, 1024 + 88); bytes.writeUInt32LE(8, 2048 + 8); const inode = 8192; bytes.writeUInt16LE(0x81a4, inode); bytes.writeUInt32LE(13, inode + 104); const xattr = 13 * 1024; bytes.writeUInt32LE(0xea020000, xattr); bytes[xattr + 32] = 4; bytes[xattr + 33] = 1; bytes.writeUInt16LE(80, xattr + 34); bytes.writeUInt32LE(0, xattr + 36); bytes.writeUInt32LE(5, xattr + 40); bytes.writeUInt32LE(0, xattr + 44); bytes.write('role', xattr + 48, 'ascii'); bytes.write('admin', xattr + 80, 'ascii'); await fs.writeFile(image, bytes); const result = await inspectExtXattrs(image, [1]); assert.equal(result.inodes[0].status, 'parsed'); assert.equal(result.inodes[0].entries[0].namespace, 'user'); assert.equal(result.inodes[0].entries[0].name, 'role'); assert.equal(result.inodes[0].entries[0].valueBytesRead, 5); assert.equal(result.inodes[0].entries[0].valueSha256.length, 64); });

test('ext xattr inspection reads bounded external value blocks', async () => { const root = await tempDir(); const image = path.join(root, 'ext-xattr-external.img'); const bytes = Buffer.alloc(16 * 1024); bytes.writeUInt32LE(16, 1024); bytes.writeUInt32LE(32, 1024 + 4); bytes.writeUInt32LE(16, 1024 + 40); bytes.writeUInt16LE(0xef53, 1024 + 56); bytes.writeUInt32LE(0, 1024 + 24); bytes.writeUInt16LE(128, 1024 + 88); bytes.writeUInt32LE(8, 2048 + 8); const inode = 8192; bytes.writeUInt32LE(13, inode + 104); const xattr = 13 * 1024; bytes.writeUInt32LE(0xea020000, xattr); bytes[xattr + 32] = 4; bytes[xattr + 33] = 6; bytes.writeUInt16LE(0, xattr + 34); bytes.writeUInt32LE(14, xattr + 36); bytes.writeUInt32LE(5, xattr + 40); bytes.write('label', xattr + 48, 'ascii'); bytes.write('admin', 14 * 1024, 'ascii'); await fs.writeFile(image, bytes); const result = await inspectExtXattrs(image, [1]); const entry = result.inodes[0].entries[0]; assert.equal(entry.valueLocation, 'external-value-block'); assert.equal(entry.valueSourceOffset, 14 * 1024); assert.equal(entry.valueBytesRead, 5); });

test('ext ACL xattrs decode POSIX permissions with raw provenance', async () => { const root = await tempDir(); const image = path.join(root, 'ext-acl.img'); const bytes = Buffer.alloc(16 * 1024); bytes.writeUInt32LE(16, 1024); bytes.writeUInt32LE(32, 1024 + 4); bytes.writeUInt32LE(16, 1024 + 40); bytes.writeUInt16LE(0xef53, 1024 + 56); bytes.writeUInt32LE(0, 1024 + 24); bytes.writeUInt16LE(128, 1024 + 88); bytes.writeUInt32LE(8, 2048 + 8); const inode = 8192; bytes.writeUInt32LE(13, inode + 104); const xattr = 13 * 1024; bytes.writeUInt32LE(0xea020000, xattr); bytes[xattr + 32] = 6; bytes[xattr + 33] = 2; bytes.writeUInt16LE(80, xattr + 34); bytes.writeUInt32LE(0, xattr + 36); bytes.writeUInt32LE(20, xattr + 40); bytes.write('access', xattr + 48, 'ascii'); bytes.writeUInt32LE(2, xattr + 80); bytes.writeUInt16LE(1, xattr + 84); bytes.writeUInt16LE(7, xattr + 86); bytes.writeUInt32LE(0, xattr + 88); bytes.writeUInt16LE(32, xattr + 92); bytes.writeUInt16LE(5, xattr + 94); bytes.writeUInt32LE(0, xattr + 96); await fs.writeFile(image, bytes); const result = await inspectExtXattrs(image, [1]); const acl = result.inodes[0].entries[0].acl; assert.equal(acl.version, 2); assert.equal(acl.entries[0].tag, 'user-object'); assert.equal(acl.entries[0].permissions, 7); assert.equal(acl.entries[1].tag, 'other'); assert.equal(result.inodes[0].entries[0].valueBytesRead, 20); });

test('ext deleted candidates link slack directory evidence to extent recovery', async () => { const root = await tempDir(); const image = path.join(root, 'ext-deleted.img'); const bytes = Buffer.alloc(16 * 1024); bytes.writeUInt32LE(16, 1024); bytes.writeUInt32LE(32, 1024 + 4); bytes.writeUInt32LE(16, 1024 + 40); bytes.writeUInt16LE(0xef53, 1024 + 56); bytes.writeUInt32LE(0, 1024 + 24); bytes.writeUInt16LE(128, 1024 + 88); bytes.writeUInt32LE(8, 2048 + 8); const dirInode = 8192; bytes.writeUInt32LE(1024, dirInode + 4); bytes.writeUInt16LE(0xf30a, dirInode + 40); bytes.writeUInt16LE(1, dirInode + 42); bytes.writeUInt16LE(1, dirInode + 56); bytes.writeUInt32LE(12, dirInode + 60); const deletedInode = 8192 + 128; bytes.writeUInt32LE(13, deletedInode + 4); bytes.writeUInt32LE(1700000030, deletedInode + 20); bytes.writeUInt16LE(0xf30a, deletedInode + 40); bytes.writeUInt16LE(1, deletedInode + 42); bytes.writeUInt16LE(1, deletedInode + 56); bytes.writeUInt32LE(14, deletedInode + 60); const dir = 12 * 1024; bytes.writeUInt32LE(2, dir); bytes.writeUInt16LE(32, dir + 4); bytes[dir + 6] = 2; bytes[dir + 7] = 2; bytes.write('ok', dir + 8, 'ascii'); bytes.writeUInt32LE(2, dir + 16); bytes.writeUInt16LE(16, dir + 20); bytes[dir + 22] = 4; bytes[dir + 23] = 1; bytes.write('lost', dir + 24, 'ascii'); Buffer.from('deleted-data').copy(bytes, 14 * 1024); await fs.writeFile(image, bytes); const output = path.join(root, 'recovered'); const result = await recoverExtDeletedCandidates(image, 1, output); assert.equal(result.candidates.length, 1); assert.equal(result.candidates[0].directory.name, 'lost'); assert.equal(result.candidates[0].metadata.inode, 2); assert.equal(result.candidates[0].recovery.complete, true); assert.equal((await fs.readFile(path.join(output, 'ext-inode-2.bin'))).subarray(0, 12).toString(), 'deleted-data'); });

test('ext directory tree reconstruction follows bounded child directories', async () => { const root = await tempDir(); const image = path.join(root, 'ext-tree.img'); const bytes = Buffer.alloc(16 * 1024); bytes.writeUInt32LE(16, 1024); bytes.writeUInt32LE(32, 1024 + 4); bytes.writeUInt32LE(16, 1024 + 40); bytes.writeUInt16LE(0xef53, 1024 + 56); bytes.writeUInt32LE(0, 1024 + 24); bytes.writeUInt16LE(128, 1024 + 88); bytes.writeUInt32LE(8, 2048 + 8); const rootInode = 8192; bytes.writeUInt32LE(1024, rootInode + 4); bytes.writeUInt16LE(0xf30a, rootInode + 40); bytes.writeUInt16LE(1, rootInode + 42); bytes.writeUInt16LE(1, rootInode + 56); bytes.writeUInt32LE(12, rootInode + 60); const childInode = rootInode + 128; bytes.writeUInt32LE(1024, childInode + 4); bytes.writeUInt16LE(0xf30a, childInode + 40); bytes.writeUInt16LE(1, childInode + 42); bytes.writeUInt16LE(1, childInode + 56); bytes.writeUInt32LE(13, childInode + 60); const rootDir = 12 * 1024; bytes.writeUInt32LE(2, rootDir); bytes.writeUInt16LE(16, rootDir + 4); bytes[rootDir + 6] = 3; bytes[rootDir + 7] = 2; bytes.write('sub', rootDir + 8, 'ascii'); const childDir = 13 * 1024; bytes.writeUInt32LE(3, childDir); bytes.writeUInt16LE(16, childDir + 4); bytes[childDir + 6] = 4; bytes[childDir + 7] = 1; bytes.write('note', childDir + 8, 'ascii'); await fs.writeFile(image, bytes); const result = await inspectExtDirectoryTree(image, 1); assert.equal(result.nodes.length, 2); assert.equal(result.edges[0].parent, 1); assert.equal(result.edges[0].child, 2); assert.equal(result.edges[0].confidence, 'directory-entry'); });

test('ext directory slack analysis reports bounded hashed fragments', async () => { const root = await tempDir(); const image = path.join(root, 'ext-slack.img'); const bytes = Buffer.alloc(16 * 1024); bytes.writeUInt32LE(16, 1024); bytes.writeUInt32LE(32, 1024 + 4); bytes.writeUInt32LE(16, 1024 + 40); bytes.writeUInt16LE(0xef53, 1024 + 56); bytes.writeUInt32LE(0, 1024 + 24); bytes.writeUInt16LE(128, 1024 + 88); bytes.writeUInt32LE(8, 2048 + 8); const inode = 8192; bytes.writeUInt32LE(32, inode + 4); bytes.writeUInt16LE(0xf30a, inode + 40); bytes.writeUInt16LE(1, inode + 42); bytes.writeUInt16LE(1, inode + 56); bytes.writeUInt32LE(12, inode + 60); const dir = 12 * 1024; bytes.writeUInt32LE(2, dir); bytes.writeUInt16LE(32, dir + 4); bytes[dir + 6] = 2; bytes[dir + 7] = 1; bytes.write('x', dir + 8, 'ascii'); Buffer.from('slack-evidence').copy(bytes, dir + 16); await fs.writeFile(image, bytes); const result = await inspectExtDirectorySlack(image, 1); assert.equal(result.ranges.length, 1); assert.equal(result.ranges[0].length, 20); assert.equal(result.ranges[0].evidence, 'directory-record-slack'); assert.equal(result.ranges[0].sha256.length, 64); assert.equal(result.totalSlackBytes, 20); });

test('ext free-block scanning reports bitmap-derived ranges read-only', async () => { const root = await tempDir(); const image = path.join(root, 'ext-free-blocks.img'); const bytes = Buffer.alloc(16 * 1024); bytes.writeUInt32LE(16, 1024); bytes.writeUInt32LE(32, 1024 + 4); bytes.writeUInt32LE(8, 1024 + 20); bytes.writeUInt32LE(8, 1024 + 32); bytes.writeUInt16LE(0xef53, 1024 + 56); bytes.writeUInt16LE(128, 1024 + 88); bytes.writeUInt16LE(32, 1024 + 254); bytes.writeUInt32LE(3, 2048); const bitmap = 3 * 1024; bytes[bitmap] = 0b00001111; await fs.writeFile(image, bytes); const before = await fs.readFile(image); const result = await inspectExtFreeBlocks(image); assert.equal(result.groups[0].status, 'complete'); assert.equal(result.freeBlocks, 4); assert.equal(result.freeRanges[0].startBlock, 12); assert.equal(result.freeRanges[0].blocks, 4); assert.equal(result.freeRanges[0].evidence, 'ext-block-bitmap-free'); assert.deepEqual(await fs.readFile(image), before); });

test('ext free-inode scanning reports bitmap-derived ranges read-only', async () => { const root = await tempDir(); const image = path.join(root, 'ext-free-inodes.img'); const bytes = Buffer.alloc(16 * 1024); bytes.writeUInt32LE(8, 1024); bytes.writeUInt32LE(32, 1024 + 4); bytes.writeUInt32LE(8, 1024 + 32); bytes.writeUInt32LE(8, 1024 + 40); bytes.writeUInt16LE(0xef53, 1024 + 56); bytes.writeUInt16LE(128, 1024 + 88); bytes.writeUInt16LE(32, 1024 + 254); bytes.writeUInt32LE(3, 2048 + 4); const bitmap = 3 * 1024; bytes[bitmap] = 0b00001111; await fs.writeFile(image, bytes); const before = await fs.readFile(image); const result = await inspectExtFreeInodes(image); assert.equal(result.groups[0].status, 'complete'); assert.equal(result.freeInodes, 4); assert.equal(result.freeRanges[0].startInode, 5); assert.equal(result.freeRanges[0].inodes, 4); assert.equal(result.freeRanges[0].evidence, 'ext-inode-bitmap-free'); assert.deepEqual(await fs.readFile(image), before); });

test('ext deleted-inode scanning reports deletion evidence and hashes', async () => { const root = await tempDir(); const image = path.join(root, 'ext-deleted-inodes.img'); const bytes = Buffer.alloc(16 * 1024); bytes.writeUInt32LE(4, 1024); bytes.writeUInt32LE(16, 1024 + 4); bytes.writeUInt32LE(4, 1024 + 32); bytes.writeUInt32LE(4, 1024 + 40); bytes.writeUInt16LE(0xef53, 1024 + 56); bytes.writeUInt16LE(128, 1024 + 88); bytes.writeUInt16LE(32, 1024 + 254); bytes.writeUInt32LE(8, 2048 + 8); const inodeTable = 8 * 1024; bytes.writeUInt16LE(0x81a4, inodeTable); bytes.writeUInt16LE(0, inodeTable + 26); bytes.writeUInt32LE(1700000030, inodeTable + 20); bytes.writeUInt32LE(128, inodeTable + 4); await fs.writeFile(image, bytes); const result = await inspectExtDeletedInodes(image); assert.equal(result.candidates.length, 1); assert.equal(result.candidates[0].inode, 1); assert.equal(result.candidates[0].evidence, 'inode-deletion-time'); assert.equal(result.candidates[0].deletionTimeIso.startsWith('2023-'), true); assert.equal(result.candidates[0].sha256.length, 64); });

test('ext inode metadata decodes extra timestamp precision and epoch bits', async () => { const root = await tempDir(); const image = path.join(root, 'ext-extra-times.img'); const bytes = Buffer.alloc(16 * 1024); bytes.writeUInt32LE(1, 1024); bytes.writeUInt32LE(16, 1024 + 4); bytes.writeUInt32LE(16, 1024 + 32); bytes.writeUInt32LE(1, 1024 + 40); bytes.writeUInt16LE(0xef53, 1024 + 56); bytes.writeUInt16LE(160, 1024 + 88); bytes.writeUInt16LE(32, 1024 + 254); bytes.writeUInt32LE(8, 2048 + 8); const inode = 8 * 1024; bytes.writeUInt16LE(0x81a4, inode); bytes.writeUInt32LE(1, inode + 8); bytes.writeUInt32LE(1, inode + 12); bytes.writeUInt32LE(1, inode + 16); bytes.writeUInt16LE(32, inode + 128); bytes.writeUInt32LE(123456789, inode + 140); bytes.writeUInt32LE((1 << 30) | 123, inode + 136); await fs.writeFile(image, bytes); const result = await inspectExtInodes(image, [1]); const metadata = result.inodes[0]; assert.equal(metadata.extraIsize, 32); assert.equal(metadata.timestamps.atime.nanoseconds, 123456789); assert.equal(metadata.timestamps.mtime.extendedSeconds, 4294967297); assert.equal(metadata.timestamps.mtime.nanoseconds, 123); assert.equal(typeof metadata.atimeIso, 'string'); });

test('ext inode metadata decodes high UID and GID components', async () => { const root = await tempDir(); const image = path.join(root, 'ext-high-owner.img'); const bytes = Buffer.alloc(16 * 1024); bytes.writeUInt32LE(1, 1024); bytes.writeUInt32LE(16, 1024 + 4); bytes.writeUInt32LE(16, 1024 + 32); bytes.writeUInt32LE(1, 1024 + 40); bytes.writeUInt16LE(0xef53, 1024 + 56); bytes.writeUInt16LE(160, 1024 + 88); bytes.writeUInt32LE(8, 2048 + 8); const inode = 8 * 1024; bytes.writeUInt16LE(0x81a4, inode); bytes.writeUInt16LE(0x1234, inode + 2); bytes.writeUInt16LE(0x5678, inode + 24); bytes.writeUInt16LE(0x0001, inode + 120); bytes.writeUInt16LE(0x0002, inode + 122); await fs.writeFile(image, bytes); const result = await inspectExtInodes(image, [1]); const metadata = result.inodes[0]; assert.equal(metadata.uid, 0x1234); assert.equal(metadata.gid, 0x5678); assert.equal(metadata.uidHigh, 1); assert.equal(metadata.gidHigh, 2); assert.equal(metadata.uidFull, 0x11234); assert.equal(metadata.gidFull, 0x25678); });

test('APFS preliminary adapters preserve bounded evidence across the full export matrix', async () => {
  const root = await tempDir();
  const file = path.join(root, 'apfs-synthetic.img');
  const malformed = path.join(root, 'malformed.img');
  const block = 4096;
  const bytes = Buffer.alloc(block * 16);
  bytes.write('NXSB', 32, 'ascii');
  bytes.writeUInt32LE(block, 36);
  bytes.writeBigUInt64LE(16n, 40);
  bytes.write('APSB', 2 * block + 32, 'ascii');
  const base = 3 * block;
  bytes.writeBigUInt64LE(9000n, base + 8);
  bytes.writeBigUInt64LE(8000n, base + 16);
  bytes.writeUInt32LE(3, base + 24);
  bytes.writeUInt32LE(1, base + 28);
  bytes.writeUInt16LE(5, base + 32);
  bytes.writeUInt16LE(2, base + 34);
  bytes.writeUInt32LE(12, base + 36);
  bytes.writeUInt16LE(64, base + 40);
  bytes.writeUInt16LE(96, base + 42);
  for (let type = 1; type <= 12; type++) bytes.writeBigUInt64LE((BigInt(type) << 60n) | BigInt(type * 1000), base + 64 + (type - 1) * 8);
  await fs.writeFile(file, bytes);
  await fs.writeFile(malformed, Buffer.alloc(64));
  const {
    inspectApfsVolumeSuperblocks, inspectApfsVolumeNamesAndCheckpoints, inspectApfsCryptoStates,
    inspectApfsContainerCheckpoints, inspectApfsObjectHeaders, inspectApfsObjectMaps,
    inspectApfsSnapshots, inspectApfsBtreeNodes, inspectApfsBtreeRecordEvidence,
    inspectApfsFilesystemTreeCandidates, inspectApfsInodeDirectoryCandidates, inspectApfsExtentCandidates,
    inspectApfsXattrCandidates, inspectApfsSiblingCandidates, inspectApfsFileExtentCandidates,
    inspectApfsDirectoryStatsCandidates, inspectApfsSnapshotMetadataCandidates, inspectApfsSnapshotNameCandidates,
    inspectApfsFileInfoCandidates, inspectApfsKeyType10Candidates, inspectApfsKeyType11Candidates,
    inspectApfsKeyType12Candidates
  } = await import('../src/filesystem.js');
  const adapters = [
    inspectApfsVolumeSuperblocks, inspectApfsVolumeNamesAndCheckpoints, inspectApfsCryptoStates,
    inspectApfsContainerCheckpoints, inspectApfsObjectHeaders, inspectApfsObjectMaps, inspectApfsSnapshots,
    inspectApfsBtreeNodes, inspectApfsBtreeRecordEvidence, inspectApfsFilesystemTreeCandidates,
    inspectApfsInodeDirectoryCandidates, inspectApfsExtentCandidates, inspectApfsXattrCandidates,
    inspectApfsSiblingCandidates, inspectApfsFileExtentCandidates, inspectApfsDirectoryStatsCandidates,
    inspectApfsSnapshotMetadataCandidates, inspectApfsSnapshotNameCandidates, inspectApfsFileInfoCandidates,
    inspectApfsKeyType10Candidates, inspectApfsKeyType11Candidates, inspectApfsKeyType12Candidates
  ];
  const before = crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
  const results = await Promise.all(adapters.map(adapter => adapter(file, { maxApfsBlocks: 16, maxObjectBlocks: 4, maxTreeCandidates: 64 })));
  const after = crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
  assert.equal(results.length, 22);
  assert.ok(results.every(result => result.readOnly === true));
  assert.ok(results.every(result => result.status === 'detected' || result.status === 'partial' || result.status === 'assessed-keyless' || result.status === 'unsupported'));
  assert.equal(results.find(result => result.schema === 'recovery.apfs-filesystem-tree-candidates/v1').candidates.length, 12);
  assert.equal(results.find(result => result.schema === 'recovery.apfs-inode-directory-candidates/v1').candidates.length, 2);
  assert.equal(results.find(result => result.schema === 'recovery.apfs-extent-candidates/v1').candidates.length, 2);
  assert.equal(results.find(result => result.schema === 'recovery.apfs-xattr-candidates/v1').candidates.length, 1);
  assert.equal(results.find(result => result.schema === 'recovery.apfs-key-type-10-candidates/v1').candidates.length, 1);
  assert.equal(results.find(result => result.schema === 'recovery.apfs-key-type-11-candidates/v1').candidates.length, 1);
  assert.equal(results.find(result => result.schema === 'recovery.apfs-key-type-12-candidates/v1').candidates.length, 1);
  assert.equal(before, after);
  const malformedResults = await Promise.all(adapters.map(adapter => adapter(malformed, { maxObjectBlocks: 4 })));
  assert.ok(malformedResults.every(result => result.status === 'unsupported'));
});


test('42 FAT and ext evidence adapters preserve bounded read-only contracts', async () => {
  const root = await tempDir();
  const image = path.join(root, 'fat12-audit.img');
  const extImage = path.join(root, 'ext-audit.img');
  const output = path.join(root, 'audit-output');
  const block = 512;
  const bytes = Buffer.alloc(1474560);
  bytes.set([0xeb, 0x3c, 0x90], 0);
  bytes.write('MSDOS5.0', 3, 'ascii');
  bytes.writeUInt16LE(block, 11); bytes[13] = 1; bytes.writeUInt16LE(1, 14); bytes[16] = 1;
  bytes.writeUInt16LE(224, 17); bytes.writeUInt16LE(2880, 19); bytes[21] = 0xf0; bytes.writeUInt16LE(9, 22);
  bytes.write('FAT12', 54, 'ascii'); bytes[510] = 0x55; bytes[511] = 0xaa;
  bytes[512 + 3] = 0xff; bytes[512 + 4] = 0xff; bytes[512 + 5] = 0xff;
  const rootOffset = (1 + 9) * block; bytes.write('AUDIT   BIN', rootOffset, 'ascii'); bytes[rootOffset + 11] = 0x20; bytes.writeUInt16LE(2, rootOffset + 26); bytes.writeUInt32LE(4, rootOffset + 28);
  Buffer.from('data').copy(bytes, 24 * block);
  await fs.writeFile(image, bytes);
  const extBytes = Buffer.alloc(16 * 1024);
  extBytes.writeUInt32LE(16, 1024); extBytes.writeUInt32LE(32, 1028); extBytes.writeUInt32LE(16, 1064);
  extBytes.writeUInt16LE(0xef53, 1080); extBytes.writeUInt16LE(128, 1112); extBytes.writeUInt32LE(0, 1116);
  await fs.writeFile(extImage, extBytes);
  const manifest = path.join(root, 'manifest.json'); const catalog = path.join(root, 'catalog.json');
  await fs.writeFile(manifest, JSON.stringify({ schema: 'recovery.fat-subdirectory-manifest/v1', source: image, provenance: { hashAlgorithm: 'sha256' }, artifacts: [] }));
  const names = [
    'discoverFatFixedRootDirectory', 'analyzeFat12Allocation', 'inspectFatMirrorConsistency', 'inspectFatFixedRootLongNameChecksums',
    'recoverFatFixedRootDeletedEntries', 'inspectFatBootMetadata', 'inspectFatBackupBootSector', 'inspectFatFixedRootTimestamps',
    'inspectFatFixedRootAttributes', 'inspectFatFixedRootNames', 'classifyFatFixedRootEntries', 'inspectFatFixedRootSlack',
    'correlateFatFixedRootChains', 'detectFatFixedRootCrossLinks', 'detectFatFixedRootOrphanClusters', 'reconstructFatOrphanChains',
    'recoverFatOrphanChainArtifacts', 'hashFatFixedRootRecords', 'detectFatFixedRootNameCollisions', 'inspectFatFixedRootAnomalies',
    'validateFatFixedRootSizes', 'summarizeFatFixedRootIntegrity', 'planFatFixedRootDeletedRecovery', 'inspectFatSubdirectories',
    'inspectFatSubdirectoryDeletedCandidates', 'planFatSubdirectoryDeletedRecovery', 'recoverFatSubdirectoryDeletedEntries',
    'recoverFatSubdirectoryDeletedEntriesWithManifest', 'indexFatRecoveryArtifacts', 'runFatRecoveryPipeline', 'diagnoseFatInput',
    'runFatRecoveryPipelineWithDiagnostics', 'runFatRecoveryPipelineWithAutoOffset', 'benchmarkFatPartitionView',
    'inspectFatSubdirectoryCrossLinks', 'inspectFatOrphansAndSlack', 'inspectFatOrphansWithCarving', 'reconcileFatCarvingWithDirectories',
    'validateFatReconciliationImages', 'runFatRecoveryEvidencePipeline', 'inspectExtInodeChecksumEvidence', 'inspectExtSuperblockFeatures'
  ];
  const filesystem = await import('../src/filesystem.js');
  const before = crypto.createHash('sha256').update(await fs.readFile(image)).digest('hex');
  const results = [];
  for (const name of names) {
    const fn = filesystem[name];
    assert.equal(typeof fn, 'function', `${name} export missing`);
    let result;
    if (name === 'indexFatRecoveryArtifacts') result = await fn(manifest, catalog, {});
    else if (name === 'validateFatReconciliationImages') result = await fn([image], {});
    else if (name === 'inspectExtInodeChecksumEvidence') result = await fn(extImage, [], {});
    else if (name === 'inspectExtSuperblockFeatures') result = await fn(extImage, {});
    else if (name.includes('recover') || name.includes('plan') || name.includes('Pipeline')) result = await fn(image, output, { dryRun: true });
    else result = await fn(image, {});
    assert.equal(typeof result.schema, 'string', `${name} schema missing`);
    results.push({ name, schema: result.schema });
  }
  const after = crypto.createHash('sha256').update(await fs.readFile(image)).digest('hex');
  assert.equal(results.length, 42);
  assert.equal(before, after);
  const outputEntries = await fs.readdir(output).catch(() => []);
  assert.ok(outputEntries.every(entry => !entry.endsWith('.bin')));
});

test('HFS+ preliminary adapters preserve bounded metadata and read-only provenance', async () => {
  const root = await tempDir();
  const image = path.join(root, 'hfs-audit.img');
  const malformed = path.join(root, 'hfs-malformed.img');
  const bytes = Buffer.alloc(4096);
  const header = 1024;
  bytes.write('H+', header, 'ascii');
  bytes.writeUInt16BE(4, header + 2);
  bytes.writeUInt32BE(0x40000000, header + 4);
  bytes.writeUInt32BE(4096, header + 40);
  bytes.writeUInt32BE(10000, header + 44);
  bytes.writeUInt32BE(2500, header + 48);
  for (const offset of [0x80, 0x100, 0x180, 0x200]) {
    bytes.writeBigUInt64BE(4096n, header + offset);
    bytes.writeUInt32BE(4096, header + offset + 8);
    bytes.writeUInt32BE(1, header + offset + 12);
    bytes.writeUInt32BE(8, header + offset + 16);
    bytes.writeUInt32BE(1, header + offset + 20);
  }
  await fs.writeFile(image, bytes);
  await fs.writeFile(malformed, Buffer.alloc(4096));
  const filesystem = await import('../src/filesystem.js');
  const names = [
    'inspectHfsPlusVolumeHeaders', 'inspectHfsPlusVolumeMetadata', 'inspectHfsPlusCatalogFile',
    'inspectHfsPlusExtentsFile', 'inspectHfsPlusAttributesFile', 'inspectHfsPlusStartupFile',
    'inspectHfsPlusJournalInfo', 'inspectHfsPlusAllocationBitmap', 'inspectHfsPlusCatalogCandidates',
    'inspectHfsPlusDeletedEntryCandidates', 'inspectHfsPlusResourceForkCandidates', 'validateHfsPlusEvidence'
  ];
  const before = crypto.createHash('sha256').update(await fs.readFile(image)).digest('hex');
  const results = await Promise.all(names.map(name => filesystem[name](image, { maxHeaders: 4 })));
  const after = crypto.createHash('sha256').update(await fs.readFile(image)).digest('hex');
  assert.equal(results.length, 12);
  assert.ok(results.every(result => typeof result.schema === 'string' && result.readOnly === true && result.sourceModified === false));
  assert.ok(results.every(result => result.status === 'detected' || result.status === 'validated' || result.status === 'unsupported'));
  assert.ok(results.filter(result => result.status !== 'unsupported').every(result => (result.headers?.length || result.records?.length || result.candidates?.length || result.cases?.length) > 0));
  assert.equal(before, after);
  const malformedResults = await Promise.all(names.map(name => filesystem[name](malformed, { maxHeaders: 4 })));
  assert.ok(malformedResults.every(result => result.status === 'unsupported' || result.status === 'partial'));
});

test('modern filesystem evidence adapters preserve bounded signatures and immutability', async () => {
  const root = await tempDir();
  const fixtures = {};
  for (const type of ['xfs', 'btrfs', 'zfs', 'refs']) fixtures[type] = path.join(root, `${type}.img`);
  const xfs = Buffer.alloc(4096); xfs.write('XFSB', 0, 'ascii'); xfs.writeUInt32BE(4096, 4); xfs.writeBigUInt64BE(10000n, 8); await fs.writeFile(fixtures.xfs, xfs);
  const btrfs = Buffer.alloc(4096); btrfs.write('_BHRfS_M', 0x40, 'ascii'); btrfs.writeUInt32LE(4096, 0x60); btrfs.writeUInt32LE(16384, 0x64); await fs.writeFile(fixtures.btrfs, btrfs);
  const zfs = Buffer.alloc(4096); zfs.writeUInt32BE(0x00bab10c, 0); await fs.writeFile(fixtures.zfs, zfs);
  const refs = Buffer.alloc(4096); refs.write('ReFS', 3, 'ascii'); refs.writeUInt32LE(3, 7); await fs.writeFile(fixtures.refs, refs);
  const malformed = path.join(root, 'malformed.img'); await fs.writeFile(malformed, Buffer.alloc(4096));
  const filesystem = await import('../src/filesystem.js');
  const matrix = [
    ['inspectXfsSuperblock', 'xfs'], ['inspectXfsAllocationSummary', 'xfs'], ['validateXfsEvidence', 'xfs'], ['inspectXfsInodeGeometry', 'xfs'],
    ['inspectBtrfsSuperblock', 'btrfs'], ['inspectBtrfsChunkTreeHint', 'btrfs'], ['validateBtrfsEvidence', 'btrfs'],
    ['inspectZfsUberblock', 'zfs'], ['inspectZfsPoolLabel', 'zfs'], ['validateZfsEvidence', 'zfs'],
    ['inspectRefsVolumeHeader', 'refs'], ['inspectRefsMetadataHint', 'refs'], ['validateRefsEvidence', 'refs'],
    ['inspectFilesystemSignatures', 'xfs'], ['inspectFilesystemGeometry', 'btrfs'], ['validateFilesystemSignatureEvidence', 'refs']
  ];
  const before = new Map(await Promise.all(Object.entries(fixtures).map(async ([type, file]) => [type, crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex')])));
  const results = await Promise.all(matrix.map(([name, type]) => filesystem[name](fixtures[type], { maxScanBytes: 4096 })));
  assert.equal(results.length, 16);
  assert.ok(results.every(result => result.status === 'detected' && result.readOnly === true && result.sourceModified === false && result.candidates.length > 0));
  for (const [type, file] of Object.entries(fixtures)) assert.equal(crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex'), before.get(type));
  const malformedResults = await Promise.all(matrix.map(([name]) => filesystem[name](malformed, { maxScanBytes: 4096 })));
  assert.ok(malformedResults.every(result => result.status === 'unsupported' && result.readOnly === true));
});

test('post-70 evidence adapters preserve bounded read-only contracts', async () => {
  const root = await tempDir();
  const image = path.join(root, 'evidence-rich.bin');
  const malformed = path.join(root, 'evidence-empty.bin');
  const bytes = Buffer.alloc(4097, 0x20);
  bytes.write('{"metadata":true}', 0, 'ascii');
  bytes.write('ACL XATTR ADS HARDLINK SPARSE CASEFOLD FILESLACK FRAG OVERLAP', 64, 'ascii');
  bytes.writeUInt32LE(0x46524147, 384);
  bytes.write('2026-11-04 package.json Cargo.toml nbformat execution_count metadata outputs', 128, 'ascii');
  bytes.write('%PDF- PK\x03\x04 SQLite format 3\x00 RIFF OggS THUMBNAIL ATTACHMENT MACRO CACHE', 256, 'binary');
  bytes.write('commit tree blob ref: refs/ npm run build cargo build Makefile Dockerfile', 512, 'ascii');
  bytes.write('token=REDACTED password=REDACTED', 768, 'ascii');
  await fs.writeFile(image, bytes);
  await fs.writeFile(malformed, Buffer.alloc(4097));
  const filesystem = await import('../src/filesystem.js');
  const names = [
    'inspectMetadataPreservationHints', 'inspectOwnershipAclHints', 'inspectExtendedAttributeHints',
    'inspectAlternateStreamHints', 'inspectHardlinkSparseCaseHints', 'scanUnallocatedEvidenceRanges',
    'scanVolumeSlackEvidence', 'scanFileSlackEvidence', 'scoreFragmentationCandidates',
    'resolveCarvingOverlaps', 'inspectTextEncodingHints', 'inspectEntropyHints',
    'inspectDocumentStructureHints', 'inspectMediaStructureHints', 'inspectEmbeddedObjectHints',
    'inspectCacheAndThumbnailHints', 'inspectDatabaseFormatHints', 'inspectStructuredDataHints',
    'inspectGitObjectHints', 'inspectProjectDependencyHints', 'inspectSecretPatternMetadata',
    'inspectTimelineTimestampHints', 'inspectNestedContainerHints', 'inspectDuplicateContentHints',
    'inspectManualCarvingControls', 'inspectProjectBuildHints', 'inspectNotebookMetadataHints',
    'validateEvidenceRanges'
  ];
  const before = crypto.createHash('sha256').update(await fs.readFile(image)).digest('hex');
  const results = await Promise.all(names.map(name => name === 'validateEvidenceRanges'
    ? filesystem[name](image, [{ offset: 0, length: 64 }, { offset: 256, length: 32 }], { maxBytes: 4097 })
    : filesystem[name](image, { blockSize: 512, maxBytes: 4097 })));
  assert.equal(results.length, 28);
  assert.ok(results.every(result => (result.status === 'detected' || result.status === 'validated') && result.readOnly === true && result.sourceModified === false));
  assert.ok(results.every(result => (result.records?.length || result.ranges?.length) > 0));
  assert.equal(before, crypto.createHash('sha256').update(await fs.readFile(image)).digest('hex'));
  const malformedResults = await Promise.all(names.map(name => name === 'validateEvidenceRanges'
    ? filesystem[name](malformed, [{ offset: 0, length: 16 }], { maxBytes: 4097 })
    : filesystem[name](malformed, { blockSize: 512, maxBytes: 4097 })));
  assert.ok(malformedResults.every(result => result.readOnly === true && result.sourceModified === false));
});


test('80-to-90 operational provenance adapters preserve read-only contracts', async () => {
  const root = await tempDir();
  const bundle = path.join(root, 'operational-bundle.json');
  const malformed = path.join(root, 'operational-malformed.json');
  const firstRecord = { previousHash: 'GENESIS', action: 'acquire', ok: true };
  firstRecord.recordHash = crypto.createHash('sha256').update(JSON.stringify(firstRecord)).digest('hex');
  const value = {
    schema: 'recovery.operational-bundle/v1', status: 'validated', readOnly: true, sourceModified: false,
    source: 'evidence.img', sourceSize: 4096, sourceSha256: 'not-a-self-referential-hash',
    acquisition: 'streaming', hashes: ['sha256'], startedAt: new Date().toISOString(), completedAt: new Date().toISOString(),
    chunks: [{ offset: 0, length: 512, sha256: 'a'.repeat(64) }],
    partitions: [{ byteStart: 0, byteEndExclusive: 1024, type: 'test' }], view: 'temporary-read-view',
    id: 'case-80', createdAt: new Date().toISOString(), sources: ['evidence.img'],
    records: [firstRecord], sections: { verification: { ok: true } },
    artifacts: [{ output: 'artifact.bin', sha256: 'b'.repeat(64), source: 'evidence.img' }],
    destination: 'reports', dryRun: true, writes: 0, planned: [{ output: 'artifact.bin', status: 'planned' }],
    complete: true, limitations: ['bounded'], capabilities: { hashing: true, readOnly: true },
    binary: 'recovery-native', architecture: 'linux-arm64', parity: true,
    durationMs: 10, bytes: 512
  };
  await fs.writeFile(bundle, JSON.stringify(value));
  await fs.writeFile(malformed, '{not-json');
  const operations = await import('../src/operations.js');
  const names = [
    'validateProvenanceManifest', 'verifySourceHashManifest', 'validateAcquisitionManifest',
    'inspectAcquisitionChunks', 'validateChunkOffsets', 'inspectPartitionOffsetEvidence',
    'validatePartitionBounds', 'inspectTemporaryReadView', 'validateReadOnlyPolicy',
    'inspectCaseManifest', 'validateCaseIdentity', 'inspectAuditChain', 'validateAuditChain',
    'inspectReportSchema', 'validateReportSections', 'inspectArtifactHashes',
    'validateArtifactProvenance', 'inspectOutputPlan', 'validateOutputSafety',
    'inspectDryRunPlan', 'validateDryRunNoWrites', 'inspectRecoveryStatus',
    'validateStatusSemantics', 'inspectCapabilityMatrix', 'validateCapabilityMatrix',
    'inspectNativeParityRecord', 'validateBenchmarkRecord', 'validateOperationalBundle'
  ];
  const before = crypto.createHash('sha256').update(await fs.readFile(bundle)).digest('hex');
  const results = await Promise.all(names.map(name => operations[name](bundle)));
  assert.equal(results.length, 28);
  assert.ok(results.every(result => (result.status === 'detected' || result.status === 'validated') && result.readOnly === true && result.sourceModified === false));
  assert.ok(results.every(result => (result.records?.length || result.ranges?.length) > 0));
  assert.equal(before, crypto.createHash('sha256').update(await fs.readFile(bundle)).digest('hex'));
  const malformedResults = await Promise.all(names.map(name => operations[name](malformed)));
  assert.ok(malformedResults.every(result => result.readOnly === true && result.sourceModified === false));
});


test('final 28 security reliability and release adapters preserve read-only contracts', async () => {
  const root = await tempDir();
  const bundle = path.join(root, 'final-gate.json');
  const malformed = path.join(root, 'final-malformed.json');
  const value = {
    threats: [{ category: 'archive' }], vulnerabilities: 0, auditLevel: 'moderate',
    parserIsolation: { enabled: true, timeLimitMs: 1000, memoryLimitBytes: 1048576, outputLimitBytes: 1048576 },
    temporaryStorage: { controlledDirectory: true, restrictivePermissions: true, cleanup: true },
    policy: { sourceTypes: ['file'], destinations: ['reports'], network: 'denied' },
    analysisUser: 'forensic', privilegedOperationsSeparated: true,
    assets: [{ name: 'package.tgz', sha256: 'a'.repeat(64), size: 512 }],
    builder: 'ci', buildType: 'reproducible', attestation: true,
    plugins: [{ name: 'safe', version: '1.0.0', signature: 'sig', allowlisted: true }],
    networkDenied: true, executeRecoveredFiles: false, quarantine: true,
    resourceGuards: { memoryBytes: 1048576, timeMs: 1000, outputBytes: 1048576 },
    streaming: true, chunkSize: 512, checkpoint: { offset: 512, parserState: 'scan' },
    concurrency: 2, backpressure: true, backpressurePolicy: { enabled: true, highWaterMark: 4 },
    atomicOutput: { atomic: true, renameCommit: true, fsync: true }, crashRecovery: true,
    recoveredCheckpoint: true, storageForecast: { sourceBytes: 4096, outputBytes: 1024, temporaryBytes: 512, totalBytes: 5632 },
    required: ['src', 'package.json'], present: ['src', 'package.json'],
    checks: [{ name: 'tests', ok: true }, { name: 'audit', ok: true }],
    components: [{ name: 'node' }], reproducible: true, matchingHash: true,
    fixtures: [{ name: 'valid', license: 'Apache-2.0' }], mutations: 3, caught: 3,
    platforms: [{ name: 'linux', ok: true }, { name: 'darwin', ok: true }], installed: true, smoke: true
  };
  await fs.writeFile(bundle, JSON.stringify(value));
  await fs.writeFile(malformed, '{not-json');
  const operations = await import('../src/operations.js');
  const names = [
    'inspectThreatModelEvidence', 'validateDependencyAuditRecord', 'inspectParserIsolationPolicy',
    'validateSecureTemporaryStorage', 'inspectPolicyControls', 'validatePrivilegeSeparation',
    'inspectReleaseChecksumEvidence', 'validateProvenanceAttestation', 'validatePluginTrustRecord',
    'validateNetworkDenyRecord', 'validateMalwareSafeHandling', 'validateResourceGuards',
    'inspectStreamingPolicy', 'validateResumeCheckpoint', 'validateConcurrencyPolicy',
    'inspectBackpressurePolicy', 'validateAtomicOutputPlan', 'validateCrashRecoveryRecord',
    'inspectStorageForecast', 'validatePackageContents', 'validateReleaseGate',
    'inspectSbomEvidence', 'validateArtifactChecksums', 'validateReproducibleBuildRecord',
    'inspectCorpusProvenance', 'validateMutationTestRecord', 'validatePlatformMatrix',
    'validateCleanInstallRecord'
  ];
  assert.equal(names.length, 28);
  const before = crypto.createHash('sha256').update(await fs.readFile(bundle)).digest('hex');
  const results = await Promise.all(names.map(name => operations[name](bundle)));
  assert.ok(results.every(result => (result.status === 'detected' || result.status === 'validated') && result.readOnly === true && result.sourceModified === false));
  assert.ok(results.every(result => (result.records?.length || result.ranges?.length) > 0));
  assert.equal(before, crypto.createHash('sha256').update(await fs.readFile(bundle)).digest('hex'));
  const malformedResults = await Promise.all(names.map(name => operations[name](malformed)));
  assert.ok(malformedResults.every(result => result.readOnly === true && result.sourceModified === false));
});
