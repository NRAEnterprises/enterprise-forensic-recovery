# Sink and Hashing Benchmark

**Run:** 200 files, 32 concurrent workers, 1 MiB/file, 16 × 64 KiB chunks, isolated Node.js process per variant.

| Variant | Throughput | Peak RSS | Peak external | Peak ArrayBuffers | CPU |
|---|---:|---:|---:|---:|---:|
| concat-single | 456.77 MiB/s | 161.42 MiB | 67.95 MiB | 66.08 MiB | 563.62 ms |
| concat-dual | 237.72 MiB/s | 156.79 MiB | 75.32 MiB | 73.45 MiB | 981.79 ms |
| preallocated-single | 886.73 MiB/s | 82.34 MiB | 10.89 MiB | 9.02 MiB | 240.77 ms |
| preallocated-dual | 325.28 MiB/s | 82.70 MiB | 10.89 MiB | 9.02 MiB | 630.86 ms |

## Interpretation

- Preallocation increased measured single-hash throughput from 456.77 to 886.73 MiB/s and reduced peak external memory from 67.95 MiB to 10.89 MiB.
- Dual hashing reduced throughput in both sink implementations: 456.77 to 237.72 MiB/s with concatenation and 886.73 to 325.28 MiB/s with preallocation.
- Dual hashing did not materially increase retained external memory in the preallocated case; the cost is primarily CPU and digest work.
- The concatenating sink has high transient allocation pressure because each chunk copies the accumulated file and also copies the incoming chunk. Its exact memory peak is GC-timing-sensitive, so repeated runs should be used for statistical comparisons.
- These are in-memory synthetic measurements. They do not include filesystem I/O, network transport buffering, TLS, or provider throttling.

Raw measurements: [sink-hashing-benchmark-2026-11-30.json](./sink-hashing-benchmark-2026-11-30.json).
