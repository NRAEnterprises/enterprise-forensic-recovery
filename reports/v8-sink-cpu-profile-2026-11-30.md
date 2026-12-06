# V8 CPU Profile: Sink and Hashing Benchmark

**Workload:** 200 files, 32 concurrent workers, 1 MiB per file, 16 × 64 KiB chunks, one isolated Node.js process per variant.

## Summary

| Variant | Measured throughput | CPU total | Profile sampled duration | Hashing samples | Buffer allocation/copy samples | GC samples |
|---|---:|---:|---:|---:|---:|---:|
| concat-dual | 235.15 MiB/s | 1010.65 ms | 921.2 ms | 61.8% | 27.2% | 4.5% |
| concat-single | 476.33 MiB/s | 558.96 ms | 487.5 ms | 32.1% | 47.0% | 7.9% |
| preallocated-dual | 311.32 MiB/s | 689.33 ms | 705.2 ms | 77.5% | 13.2% | 0.8% |
| preallocated-single | 869.98 MiB/s | 249.37 ms | 291.8 ms | 49.0% | 30.4% | 0.4% |

## Findings

1. **Dual hashing is the dominant CPU cost.** The `hash.update` frames account for the majority of sampled self-time in both dual-hash variants. This is expected: SHA-256 and MD5 each consume the complete payload. It adds CPU work but does not require a second payload Buffer.
2. **Buffer concatenation is the dominant copy cost.** The main frame is `_copyActual` in `node:buffer`, with related `createUnsafeBuffer`/`FastBuffer` allocation frames. These represent the repeated copying and allocation caused by the concatenating sink.
3. **Preallocation removes most buffer-copy samples.** `_copyActual` remains because the preallocated sink still copies each incoming chunk into its final destination, but it avoids copying the entire accumulated file on every append.
4. **GC is materially more visible with concatenation.** The profile contains more sampled `(garbage collector)` self-time for the concatenating variants, consistent with their higher allocation churn. GC percentages are sampling-sensitive and should be treated as directional.
5. **The benchmark’s synchronous hash/write loop is the hot path.** The profile is intentionally focused on sink and digest CPU work; it does not include real filesystem, network, TLS, or provider SDK costs.

## Detailed top self-time frames

### concat-dual

| Self time | Share | Function | Location |
|---:|---:|---|---|
| 547.1 ms | 59.4% | `update` | `hash:132` |
| 209.6 ms | 22.8% | `_copyActual` | `node:buffer:243` |
| 41.8 ms | 4.5% | `(garbage collector)` | `(runtime):0` |
| 21.6 ms | 2.3% | `createUnsafeBuffer` | `buffer:1082` |
| 17.5 ms | 1.9% | `(program)` | `(runtime):0` |
| 17.1 ms | 1.9% | `compileForInternalLoader` | `realm:385` |
| 15.1 ms | 1.6% | `FastBuffer` | `buffer:956` |
| 10.7 ms | 1.2% | `runOne` | `benchmark-sink-hashing.mjs:86` |
| 4.3 ms | 0.5% | `compileFunction` | `(runtime):0` |
| 4.3 ms | 0.5% | `runVariant` | `benchmark-sink-hashing.mjs:112` |
| 3.2 ms | 0.3% | `createPayload` | `benchmark-sink-hashing.mjs:34` |
| 2.1 ms | 0.2% | `Hash` | `hash:88` |

### concat-single

| Self time | Share | Function | Location |
|---:|---:|---|---|
| 180.9 ms | 37.1% | `_copyActual` | `node:buffer:243` |
| 147.0 ms | 30.2% | `update` | `hash:132` |
| 38.4 ms | 7.9% | `(garbage collector)` | `(runtime):0` |
| 22.7 ms | 4.6% | `createUnsafeBuffer` | `buffer:1082` |
| 21.4 ms | 4.4% | `FastBuffer` | `buffer:956` |
| 21.3 ms | 4.4% | `compileForInternalLoader` | `realm:385` |
| 16.4 ms | 3.4% | `(program)` | `(runtime):0` |
| 3.2 ms | 0.7% | `compileFunction` | `(runtime):0` |
| 3.2 ms | 0.7% | `createPayload` | `benchmark-sink-hashing.mjs:34` |
| 2.2 ms | 0.4% | `runOne` | `benchmark-sink-hashing.mjs:86` |
| 2.1 ms | 0.4% | `from` | `node:buffer:301` |
| 1.5 ms | 0.3% | `read` | `(runtime):0` |

### preallocated-dual

| Self time | Share | Function | Location |
|---:|---:|---|---|
| 514.8 ms | 73.0% | `update` | `hash:132` |
| 78.9 ms | 11.2% | `_copyActual` | `node:buffer:243` |
| 21.3 ms | 3.0% | `compileForInternalLoader` | `realm:385` |
| 21.0 ms | 3.0% | `runOne` | `benchmark-sink-hashing.mjs:86` |
| 16.8 ms | 2.4% | `(program)` | `(runtime):0` |
| 12.3 ms | 1.7% | `createUnsafeBuffer` | `buffer:1082` |
| 5.8 ms | 0.8% | `(garbage collector)` | `(runtime):0` |
| 5.3 ms | 0.8% | `compileFunction` | `(runtime):0` |
| 3.2 ms | 0.5% | `createPayload` | `benchmark-sink-hashing.mjs:34` |
| 2.1 ms | 0.3% | `now` | `(runtime):0` |
| 2.1 ms | 0.3% | `worker` | `benchmark-sink-hashing.mjs:136` |
| 2.1 ms | 0.3% | `runVariant` | `benchmark-sink-hashing.mjs:112` |

### preallocated-single

| Self time | Share | Function | Location |
|---:|---:|---|---|
| 135.3 ms | 46.4% | `update` | `hash:132` |
| 74.1 ms | 25.4% | `_copyActual` | `node:buffer:243` |
| 18.2 ms | 6.2% | `compileForInternalLoader` | `realm:385` |
| 16.0 ms | 5.5% | `(program)` | `(runtime):0` |
| 14.5 ms | 5.0% | `createUnsafeBuffer` | `buffer:1082` |
| 7.5 ms | 2.6% | `compileFunction` | `(runtime):0` |
| 3.2 ms | 1.1% | `createPayload` | `benchmark-sink-hashing.mjs:34` |
| 2.1 ms | 0.7% | `createHash` | `node:crypto:138` |
| 1.2 ms | 0.4% | `patchProcessObject` | `pre_execution:248` |
| 1.2 ms | 0.4% | `(idle)` | `(runtime):0` |
| 1.1 ms | 0.4% | `Hash` | `hash:88` |
| 1.1 ms | 0.4% | `(anonymous)` | `node:dgram:1` |

## Optimization implications

- Keep hashing on the original chunk Buffer or Uint8Array view; `hash.update(chunk)` does not require a second JavaScript payload copy.
- Replace repeated `Buffer.concat()` with a preallocated destination when the expected size is bounded, or a file-backed sink for large objects.
- If both SHA-256 and provider MD5 are required, update both hash objects from the same chunk. This removes memory-copy overhead but cannot remove the second digest’s CPU cost.
- Use repeated profile runs and confidence ranges before making small CPU claims. V8 CPU profiles are statistical samples whose `timeDeltas` are in microseconds; they are not exact hardware performance-counter ticks.

Raw profiles and per-run benchmark metrics are in [`v8-sink-profiles/`](./v8-sink-profiles/).
