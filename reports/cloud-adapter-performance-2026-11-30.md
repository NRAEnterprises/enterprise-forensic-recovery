# Cloud Adapter Performance Benchmark

**Run date:** 2026-11-30 14:36 UTC
**Benchmark schema:** `recovery.cloud-adapter-benchmark/v1`
**Compared paths:** Google Drive, OneDrive, and Dropbox benchmark fixture
**Execution mode:** deterministic simulated transports; no live cloud requests or credentials

## Executive summary

All three paths completed their 200 benchmark downloads successfully, including 100 downloads with an injected transient `503` failure on the first content request. Dropbox was added as a benchmark-only simulated path using Dropbox-style metadata and content endpoints; this repository does not claim a production Dropbox connector. Dropbox produced the highest baseline and recovery throughput in this controlled run, while Google Drive showed the smallest relative recovery penalty.

| Path | Baseline throughput | Recovery throughput | Throughput change | Baseline p50 | Recovery p50 | Recovery errors |
|---|---:|---:|---:|---:|---:|---:|
| Google Drive | 684.37 ops/s | 620.51 ops/s | -9.33% | 27.75 ms | 31.64 ms | 0 |
| OneDrive | 1,130.54 ops/s | 952.75 ops/s | -15.73% | 16.00 ms | 20.45 ms | 0 |
| Dropbox fixture | 1,214.97 ops/s | 981.97 ops/s | -19.18% | 16.02 ms | 19.88 ms | 0 |

## Test methodology

Each scenario ran 100 downloads at concurrency 20 with a 256 KiB deterministic payload and 4 ms simulated transport latency per request. Every production adapter path performed metadata preflight, content transfer, hashing, and post-download metadata verification. The Dropbox fixture used Dropbox-style metadata and content endpoints and exercised the same benchmark sink/retry contract.

The recovery scenario injected one transient `503` response per object before allowing the retry to succeed. Retry settings were identical across all paths: maximum three retries, exponential backoff enabled, and an injected zero-delay sleeper for repeatable timing.

## Detailed measurements

| Path | Scenario | Elapsed | Throughput | p50 | p95 | p99 | Max | Requests | Injected failures | Total retries | Errors |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Google Drive | Baseline | 146.12 ms | 684.37 ops/s | 27.75 ms | 35.89 ms | 37.31 ms | 37.31 ms | 300 | 0 | 0 | 0 |
| Google Drive | Transient-failure recovery | 161.16 ms | 620.51 ops/s | 31.64 ms | 33.91 ms | 34.26 ms | 34.26 ms | 400 | 100 | 100 | 0 |
| OneDrive | Baseline | 88.45 ms | 1,130.54 ops/s | 16.00 ms | 23.46 ms | 24.70 ms | 24.70 ms | 300 | 0 | 0 | 0 |
| OneDrive | Transient-failure recovery | 104.96 ms | 952.75 ops/s | 20.45 ms | 22.03 ms | 24.30 ms | 24.30 ms | 400 | 100 | 100 | 0 |
| Dropbox fixture | Baseline | 82.31 ms | 1,214.97 ops/s | 16.02 ms | 17.95 ms | 18.18 ms | 18.18 ms | 300 | 0 | 0 | 0 |
| Dropbox fixture | Transient-failure recovery | 101.84 ms | 981.97 ops/s | 19.88 ms | 21.81 ms | 21.93 ms | 21.93 ms | 400 | 100 | 100 | 0 |

## Recovery analysis

| Path | Median-latency increase | Elapsed-time increase | Recovery outcome |
|---|---:|---:|---|
| Google Drive | 14.00% | 10.29% | 100/100 injected failures recovered |
| OneDrive | 27.81% | 18.66% | 100/100 injected failures recovered |
| Dropbox fixture | 24.12% | 23.72% | 100/100 injected failures recovered |

All paths demonstrated the required recovery properties:

- Every injected transient failure was retried.
- Every retried operation completed without an error.
- Content hashing remained enabled after recovery.
- No operation was reported as verified after an exhausted failure.
- Each recovery operation performed exactly one retry in this scenario.
- Transport request totals increased from 300 to 400 as expected.

## Interpretation and limitations

In this controlled run, Dropbox's benchmark fixture achieved approximately **1.78×** the Google Drive baseline throughput and **1.58×** the Google Drive recovery throughput. OneDrive achieved approximately **1.65×** and **1.54×**, respectively. These differences measure local adapter and simulated transport behavior only; they are not production-service performance claims.

The benchmark does not model real TLS, DNS, provider throttling distributions, redirects, disk I/O, CPU contention, large-object memory pressure, or provider-specific content-download behavior. Dropbox is represented only by a deterministic benchmark fixture in this report, not by a production package adapter.

## Reproduction

From the repository root:

```bash
node scripts/benchmark-cloud-adapters.mjs
```

Optional environment variables:

```bash
BENCH_OPERATIONS=100 \
BENCH_CONCURRENCY=20 \
BENCH_LATENCY_MS=4 \
BENCH_PAYLOAD_BYTES=262144 \
node scripts/benchmark-cloud-adapters.mjs
```

Raw measurements are preserved in [`cloud-adapter-benchmark-2026-11-30.json`](./cloud-adapter-benchmark-2026-11-30.json), and the reusable harness is [`benchmark-cloud-adapters.mjs`](../scripts/benchmark-cloud-adapters.mjs).
