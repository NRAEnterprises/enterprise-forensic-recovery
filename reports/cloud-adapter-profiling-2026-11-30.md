# Cloud Adapter CPU and Memory Profiling

**Date:** 2026-11-30
**Scope:** Google Drive, OneDrive, and the benchmark-only Dropbox fixture
**Status:** Simulated high-concurrency profiling; not production cloud performance

## Executive summary

The isolated rerun identifies two main pressure points:

1. **CPU:** Google Drive is the clear CPU outlier. It used 10,007.9 ms of CPU over 12,154.8 ms elapsed at baseline, or **82.3% of one core**, versus **66.4%** for OneDrive and **58.7%** for the Dropbox fixture. Its baseline throughput was **822.7 operations/s**, approximately 41% below OneDrive and 42% below Dropbox under the same simulated conditions.
2. **Memory:** External/ArrayBuffer memory dominates the process footprint. Baseline ArrayBuffer peaks ranged from **181.8 MiB to 214.3 MiB**, despite a 256 KiB payload and 256 workers. Recovery increased ArrayBuffer peaks to **192.3 MiB for Google Drive**, **234.3 MiB for OneDrive**, and **247.8 MiB for Dropbox**. This is consistent with short-lived response buffers and sink copies remaining visible to the external-memory allocator until garbage collection.

The strongest code-level suspect is `Sink.writeChunk()`, which uses `Buffer.concat()` for every write. That pattern allocates a new combined buffer and copies the previous contents on each write. The benchmark also retains a shared payload and creates response/body views for many concurrent operations. The benchmark-only Dropbox implementation additionally uses JSON encoding for the download argument and full-buffer handling, so its recovery memory result should not be interpreted as a production Dropbox adapter result.

## Methodology

Each of the six provider/scenario combinations ran in a **fresh Node.js process** to avoid cross-scenario accumulation of process-level memory peaks:

- 10,000 operations
- concurrency: 256
- simulated transport latency: 50 ms per request
- payload: 256 KiB
- baseline: no injected failures
- recovery: one transient content failure per object, followed by one retry
- memory sampling interval: 5 ms
- CPU measured with `process.cpuUsage()` for the scenario
- memory measured with `process.memoryUsage()`; reported peaks are RSS, V8 heap, external memory, and ArrayBuffers

All six runs completed with zero errors. Recovery runs injected and recovered from 10,000 failures and performed 10,000 retries. The raw isolated measurements are in [cloud-adapter-profile-2026-11-30.json](./cloud-adapter-profile-2026-11-30.json).

## Results

### Baseline

| Provider | Elapsed | Throughput | p95 latency | CPU total | CPU / one core | Peak RSS | Peak heap | Peak external | Peak ArrayBuffers |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Google Drive | 12.155 s | 822.7 ops/s | 330.4 ms | 10.008 s | 82.3% | 287.4 MiB | 11.7 MiB | 212.7 MiB | 211.0 MiB |
| OneDrive | 7.170 s | 1,394.7 ops/s | 202.0 ms | 4.762 s | 66.4% | 282.6 MiB | 11.6 MiB | 183.5 MiB | 181.8 MiB |
| Dropbox fixture | 7.018 s | 1,425.0 ops/s | 203.5 ms | 4.117 s | 58.7% | 279.9 MiB | 7.3 MiB | 216.0 MiB | 214.3 MiB |

### Transient-failure recovery

| Provider | Elapsed | Throughput | p95 latency | CPU total | CPU / one core | Peak RSS | Peak heap | Peak external | Peak ArrayBuffers |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Google Drive | 14.174 s | 705.5 ops/s | 385.1 ms | 10.406 s | 73.4% | 287.8 MiB | 13.3 MiB | 194.0 MiB | 192.3 MiB |
| OneDrive | 9.319 s | 1,073.1 ops/s | 254.2 ms | 5.573 s | 59.8% | 313.7 MiB | 13.1 MiB | 236.0 MiB | 234.3 MiB |
| Dropbox fixture | 9.072 s | 1,102.3 ops/s | 250.4 ms | 4.595 s | 50.6% | 334.1 MiB | 8.9 MiB | 249.5 MiB | 247.8 MiB |

### Recovery impact

| Provider | Throughput change | p95 change | Peak RSS change | Peak ArrayBuffers change |
|---|---:|---:|---:|---:|
| Google Drive | -14.3% | +54.7 ms (+16.5%) | +0.4 MiB | -18.7 MiB |
| OneDrive | -23.1% | +52.2 ms (+25.8%) | +31.2 MiB | +52.5 MiB |
| Dropbox fixture | -22.6% | +46.9 ms (+23.0%) | +54.2 MiB | +33.5 MiB |

The Google recovery memory peak is lower than its baseline external-memory peak in this isolated run. That is allocator/garbage-collection behavior, not evidence that retries reduce memory in general; `process.memoryUsage()` samples allocator state rather than a precise retained-object graph. The directionally reliable finding is that retry paths create additional temporary buffers and requests, and therefore need bounded buffering and backpressure.

## Bottleneck assessment

### 1. Repeated buffer concatenation is the primary memory risk

The benchmark `Sink` currently implements `writeChunk()` as:

```js
this.bytes = Buffer.concat([this.bytes, Buffer.from(chunk)]);
```

Every append allocates a replacement buffer and copies the existing contents. For one 256 KiB payload this is easy to miss, but at 256 concurrent operations it creates many external allocations and increases allocator high-water marks. The low V8 heap values alongside high external/ArrayBuffer values confirm that the pressure is largely outside the JavaScript heap.

**Recommendation:** make production sinks stream directly to a file/object store or use pre-sized/ranged writes. For test sinks, collect chunks in an array and concatenate once at commit, or preallocate when the expected size is known. Add a bounded in-flight byte budget in the acquisition scheduler.

### 2. Google Drive has a CPU-bound adapter path

Google Drive has the highest CPU utilization and the lowest throughput in both the earlier profiling run and the isolated baseline run. A likely contributor is its checksum path: the benchmark supplies a provider MD5 checksum while the adapter also computes SHA-256 for local integrity, requiring two digest passes over the payload. Provider-specific metadata normalization and response validation may contribute as well.

**Recommendation:** profile the Google path with CPU sampling or timing counters around transport normalization, hashing, and sink writes. Keep both digests when chain-of-custody requirements need them, but avoid duplicate buffer materialization and update both hashers from the same chunk. If MD5 is only used for provider comparison, make that comparison optional where policy permits.

### 3. Recovery increases latency primarily through the extra request

Every recovery scenario performed exactly one extra simulated 50 ms content request per object: 40,000 requests versus 30,000 baseline requests. This explains much of the roughly 20–23% throughput loss for OneDrive and Dropbox, and the 14% loss for Google Drive. The retry loop itself uses zero delay in this benchmark, so these results do not include exponential-backoff sleep time.

**Recommendation:** preserve exact-offset retries, but bound retry concurrency separately from initial acquisition concurrency. Track retry queue depth, bytes discarded before retry, and time spent waiting for backoff in production telemetry. Use jitter and a retry budget to prevent synchronized recovery storms.

### 4. Memory peaks are sensitive to allocator and sampling behavior

The isolated process design makes provider comparisons more useful, but RSS and external-memory peaks remain high-water observations. Garbage collection timing, Buffer pooling, and event-loop scheduling can move the sampled peak between runs. The benchmark therefore identifies allocation pressure, not a definitive retained-memory leak.

**Recommendation:** repeat each condition several times, report median and range, and add a controlled `--expose-gc` diagnostic mode only for experiments. For leak investigation, use heap snapshots plus native/external allocation profiling rather than RSS alone.

## Prioritized next actions

1. Replace concatenating sink writes with streaming or chunk-array accumulation and one final join.
2. Add an in-flight byte limiter, not only an operation-count concurrency limit.
3. Instrument Google Drive checksum and normalization phases separately; compare one-hash versus two-hash runs.
4. Add repeated-run statistics and a retained-buffer test to distinguish allocator high-water behavior from leaks.
5. Re-run at multiple payload sizes and concurrency levels, especially around expected deployment limits.
6. Keep Dropbox labeled as a benchmark fixture until a production adapter is implemented and independently tested.

## Limitations

These are deterministic, in-memory simulated transports. They do not measure real provider network behavior, TLS, HTTP/2 connection pooling, provider throttling, disk I/O, filesystem cache behavior, or production SDK overhead. The 50 ms delay is applied per simulated request, and the benchmark uses a fixed 256 KiB payload. Consequently, the results are useful for locating local allocation and CPU hot spots in this implementation, but must not be presented as cloud-provider download-speed commitments or capacity guarantees.
