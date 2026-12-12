# Production Hash-Worker Autoscaler
## Architecture Report and Deployment Checklist

**Repository:** `@enterprise-recovery/forensic-recovery@0.5.1-rc.1`
**Schema:** `recovery.cloud-hash-worker-pool/v2`
**Metrics schema:** `recovery.cloud-hash-worker-metrics/v1`
**Runtime:** Node.js 20 or later
**Document status:** Implementation-aligned production review
**Last reviewed:** 2026-12-01

---

## 1. Executive summary

The production hash-worker subsystem is a bounded, read-only-by-default worker pool for parallel cryptographic hashing of acquired cloud evidence. It uses Node.js `worker_threads` for the hashing stage, a transferable fixed-slot buffer pool for zero-copy buffer return, and an autoscaler that sizes workers according to active transfer demand and normalized host load.

Autoscaling is protected against contention and unreliable load providers by four controls:

1. **Single-flight execution:** only one autoscale operation samples load and changes worker count at a time.
2. **Bounded coalescing:** at most one pending refresh is retained. Additional callers share that pending result rather than extending an unbounded promise queue.
3. **Provider timeout:** load sampling is bounded by `loadProviderTimeoutMs`, defaulting to 1,000 ms. Failed, invalid, and timed-out samples become unavailable (`null` internally and `-1` in Prometheus).
4. **Optional process isolation:** an untrusted provider can run in a short-lived child process. Timeout cancellation sends `SIGKILL`, providing hard cancellation rather than relying only on cooperative `AbortSignal` handling.

The exporter publishes pool state through JSON and Prometheus endpoints. The repository includes 11 Prometheus alerting rules, Grafana dashboards, local Alertmanager integration tests, and a Docker Compose harness for validating the live scrape-to-routing path. The repository’s fast and full test suites pass in the current implementation. Actual Docker execution remains a deployment-runner responsibility because Docker is not installed in the development sandbox used for this review.

### Production-readiness conclusion

The implementation is suitable for controlled production rollout after the deployment gates in Section 12 are completed. The principal operational caveat is that child-process isolation provides hard termination and a reduced environment, but it is not a complete OS security sandbox: the child still runs under the same user identity and filesystem permissions as the parent.

---

## 2. Scope and responsibilities

### In scope

- Hash-worker pool lifecycle and worker sizing.
- Load-provider sampling and normalization.
- Mutex/single-flight autoscaling.
- Request coalescing under high contention.
- Provider timeout and cancellation.
- Child-process isolation for untrusted providers.
- Status and Prometheus telemetry.
- Prometheus alerting and local integration validation.
- Shutdown, deployment, rollback, and operational checks.

### Out of scope

- Cloud-provider authentication and OAuth policy, which are separate cloud-ingestion components.
- Production Slack, PagerDuty, or other external notification credentials.
- Host-level cgroup configuration, container orchestration policy, and OS account provisioning.
- Full OS sandboxing or privilege separation for arbitrary provider code.

---

## 3. System architecture

```mermaid
flowchart LR
    A[Cloud acquisition adapters] --> B[TransferableBufferPool]
    B --> C[HashWorkerPool]
    C --> D[Node worker_threads]
    D --> E[SHA-256 / optional MD5]
    E --> C

    C --> F[Autoscaler scheduler]
    F --> G{Load provider}
    G --> H[Trusted in-process provider]
    G --> I[Optional isolated child process]
    I --> J[IPC result / error]
    I --> K[Timeout SIGKILL]

    C --> L[HashWorkerMetricsServer]
    L --> M[/status JSON]
    L --> N[/metrics Prometheus]
    N --> O[Prometheus TSDB]
    O --> P[Prometheus alert rules]
    P --> Q[Alertmanager]
    Q --> R[Configured local or production receivers]
```

### Component responsibilities

| Component | Responsibility | Failure behavior |
|---|---|---|
| `HashWorkerPool` | Own worker lifecycle, transfer assignments, autoscaling, and status | Fails closed on invalid configuration; rejects work after shutdown |
| `worker_threads` hash workers | Hash transferred buffers without moving payloads back through the main thread | Worker errors reject affected transfer operations |
| `TransferableBufferPool` | Enforce fixed byte budget and slot ownership | Rejects stale, double, or incompatible returns |
| Trusted load provider | Return normalized host-load ratio | Exception, invalid result, or timeout becomes unavailable load |
| Isolated provider child | Execute configured module in a separate process | Non-zero exit, uncaught exception, or timeout becomes unavailable load |
| `HashWorkerMetricsServer` | Sample status and publish JSON, Prometheus, and dashboard endpoints | Endpoint remains local unless explicitly bound otherwise |
| Prometheus | Scrape metrics, evaluate rules, retain alert state | Rule and target health are externally observable |
| Alertmanager | Group, route, and deliver alert notifications | Local harness uses a capture endpoint; production routing is deployment-specific |

---

## 4. Autoscaler control model

### Configuration defaults

The constructor currently applies these defaults:

| Option | Default | Meaning |
|---|---:|---|
| `minWorkers` | `1` | Minimum worker count in adaptive mode |
| `maxWorkers` | `min(availableParallelism, 8)` | Upper worker bound in adaptive mode |
| `scaleIntervalMs` | `1,000` | Periodic autoscale request interval |
| `loadProviderTimeoutMs` | `1,000` | Maximum load-provider wait |
| `transfersPerWorker` | `2` | Nominal transfer demand per worker |
| `scaleUpLoad` | `0.65` | Load threshold for elevated demand |
| `scaleDownLoad` | `0.85` | Load threshold for reducing desired growth |
| fixed mode | disabled by default | Supplying `workers` disables adaptive sizing unless overridden |

All integer options must be positive safe integers. Load thresholds must be finite numbers from `0` through `1`, and `scaleUpLoad` cannot exceed `scaleDownLoad`.

### Load normalization

The default provider reads the one-minute host load average and divides it by `os.availableParallelism()`, clamping the result to `[0, 1]`. Custom providers must return either:

- A finite number from `0` through `1`; or
- `null` to indicate unavailable load.

The following conditions become unavailable load:

- Provider exception.
- Provider timeout.
- Provider abort or isolated child termination.
- `NaN`, positive/negative infinity, negative values, or values above `1`.

Unavailable load is persisted as `lastLoad = null` and exported as `-1`. In adaptive mode, unavailable load causes the pool to size from transfer demand rather than making a load-based downscaling decision.

### Worker sizing algorithm

For active transfer count `A` and `transfersPerWorker` `T`, the concurrency target is:

```text
concurrencyTarget = clamp(minWorkers, maxWorkers, ceil(A / T) || minWorkers)
```

The desired worker count is then bounded by normalized load:

- If load is unavailable or `load <= scaleUpLoad`, target the concurrency-derived count.
- If `load >= scaleDownLoad`, do not grow beyond the current worker count and concurrency target.
- Always clamp the final count between `minWorkers` and `maxWorkers`.
- Worker removal only selects idle workers with no assigned transfers.

The implementation intentionally does not remove a busy worker merely to satisfy a downscale decision.

---

## 5. Contention control and load shedding

`autoscaleNow()` is called by the periodic timer and by transfer lifecycle events such as `begin()`, `finish()`, and `abort()`.

The scheduler has two slots:

```text
one active operation + one pending coalesced refresh
```

When a request arrives:

1. If no operation is active, it starts immediately.
2. If an operation is active and no pending refresh exists, a pending refresh is created.
3. If a pending refresh already exists, the caller receives the same pending promise.
4. Once the active operation finishes, the one pending refresh runs.
5. No unbounded promise chain is created.

This design deliberately favors a recent bounded refresh over executing every intermediate request. It preserves the correctness of worker sizing while preventing transfer bursts from turning autoscaling into its own backlog.

### Telemetry semantics

- `autoscaleRequestsTotal`: every accepted `autoscaleNow()` call.
- `autoscaleOperationsTotal`: actual scheduler executions.
- `autoscaleCoalescedRequestsTotal`: calls served by an already active or pending refresh.
- `autoscaleInFlight`: active operation gauge.
- `autoscalePending`: pending coalesced refresh gauge.

For example, 10,000 simultaneous calls normally produce approximately:

```text
autoscaleRequestsTotal:           10000
autoscaleOperationsTotal:         2
autoscaleCoalescedRequestsTotal:  9999
```

The exact count depends on event-loop timing, but the bounded scheduler never retains an unbounded pending queue.

---

## 6. Timeout and process-isolation architecture

### Trusted in-process provider

The default and simplest path calls:

```js
loadProvider({ signal })
```

The provider should honor the signal. On timeout, the parent aborts the signal and records unavailable load. A provider that ignores the signal may continue background work; it no longer blocks the autoscaler, but it is not hard-cancelled.

### Isolated provider

Use `loadProviderProcess` when the provider is unreliable or not trusted to cooperate with cancellation:

```js
const pool = new HashWorkerPool({
  loadProviderTimeoutMs: 1_000,
  loadProviderProcess: {
    modulePath: '/opt/recovery/providers/host-load.mjs',
    exportName: 'sample',
    context: {
      source: 'host-load',
    },
  },
});
```

The child entrypoint is `src/cloud/load-provider-child.js`. Each sample runs in a short-lived process. The parent communicates through IPC and receives a result or error. On timeout, the parent sends `SIGKILL` and resolves the autoscale sample as unavailable.

The child environment is intentionally restricted to `PATH` and optional `NODE_PATH`; application environment variables and secrets are not inherited by default.

### Isolation limitations

This is process-level fault isolation, not a full security sandbox. The child:

- Runs as the same OS user as the parent.
- Can access files readable by that user.
- Can consume CPU and memory until externally constrained.
- Is not protected from kernel-level or same-user resource abuse.

For genuinely adversarial code, run the provider under a dedicated low-privilege account, container, cgroup, seccomp/AppArmor policy, or separate service boundary. Configure process-level isolation as a reliability and hard-cancellation control, not as the sole security boundary.

---

## 7. Lifecycle and shutdown behavior

Pool shutdown is idempotent and follows this order:

1. Stop the periodic autoscale timer.
2. Abort active transfers and wait for their cleanup.
3. Mark the pool as closing so new work is rejected.
4. Wait for active and pending autoscale operations.
5. Mark the pool closed.
6. Terminate worker threads.
7. Clear the worker collection.

`close()` returns the same promise to concurrent callers. This prevents worker termination from racing with an in-flight load provider, worker resize, or child-process cleanup.

Operational code should always call `await pool.close()` during graceful shutdown.

---

## 8. Telemetry and Prometheus contract

The metrics server publishes the following metric families with schema label:

```text
schema="recovery.cloud-hash-worker-metrics/v1"
```

### Pool gauges

```text
recovery_hash_worker_pool_workers
recovery_hash_worker_pool_min_workers
recovery_hash_worker_pool_max_workers
recovery_hash_worker_pool_active_transfers
recovery_hash_worker_pool_load_ratio
recovery_hash_worker_pool_autoscale
recovery_hash_worker_pool_autoscale_in_flight
recovery_hash_worker_pool_autoscale_pending
recovery_hash_worker_pool_last_sample_timestamp_seconds
```

### Autoscale counters

```text
recovery_hash_worker_pool_autoscale_requests_total
recovery_hash_worker_pool_autoscale_operations_total
recovery_hash_worker_pool_autoscale_coalesced_requests_total
```

### Recommended recording queries

Coalescing ratio:

```promql
sum(rate(recovery_hash_worker_pool_autoscale_coalesced_requests_total[5m]))
/
clamp_min(sum(rate(recovery_hash_worker_pool_autoscale_requests_total[5m])), 1)
```

Autoscale execution rate:

```promql
sum(rate(recovery_hash_worker_pool_autoscale_operations_total[5m]))
```

Current pressure per worker:

```promql
recovery_hash_worker_pool_active_transfers
/
clamp_min(recovery_hash_worker_pool_workers, 1)
```

### Existing alert coverage

The production rule file contains 11 alert rules:

- Stale metrics.
- Unavailable adaptive load.
- Elevated host load.
- Critical host load.
- Elevated transfer pressure.
- Critical transfer pressure.
- Maximum worker capacity under demand.
- Worker count below minimum.
- Worker count above maximum.
- Transfers with zero workers.
- Fixed-size mode under sustained pressure.

Important thresholds include:

| Condition | Threshold | Hold time |
|---|---:|---:|
| Load unavailable | load `< 0` and adaptive mode | 2 min |
| Load high | `0.65 < load <= 0.85` | 5 min |
| Load critical | `load > 0.85` | 5 min |
| Transfer pressure high | `> 2` transfers/worker | 5 min |
| Transfer pressure critical | `> 4` transfers/worker | 2 min |
| Maximum capacity under demand | at max and `> 2` transfers/worker | 5 min |
| Transfers without workers | active transfers `> 0`, workers `< 1` | 1 min |
| Fixed mode under pressure | fixed mode and `> 2` transfers/worker | 10 min |

The alert rules currently do not alert directly on coalescing ratio. Before adding an alert, establish a workload-specific baseline. A high coalescing ratio can be healthy during a burst; the more actionable signal is sustained coalescing combined with high transfer pressure or maximum capacity.

---

## 9. Deployment topology

### Recommended process topology

For a first production deployment:

- Run the acquisition service and hash-worker pool in the same application process when low-latency buffer ownership is important.
- Run trusted host-load sampling in process.
- Run untrusted or failure-prone provider modules through `loadProviderProcess`.
- Bind the metrics server to a local interface or an authenticated internal network only.
- Scrape the exporter with Prometheus over a protected network.
- Keep Alertmanager receivers separate from the application process.

### Resource sizing guidance

Start with:

```text
minWorkers = 1
maxWorkers = min(availableParallelism, 8)
transfersPerWorker = 2
scaleIntervalMs = 1000
loadProviderTimeoutMs = 1000
```

Tune from observed data rather than increasing `maxWorkers` blindly. Hashing is CPU-intensive, and a larger worker count can increase host contention, trigger critical-load alerts, and reduce total throughput.

Before raising `maxWorkers`, measure:

- CPU utilization and load ratio.
- Hash throughput in bytes/second.
- Active transfers per worker.
- Buffer-pool occupancy and wait time.
- Autoscale execution and coalescing rates.
- Garbage-collection and RSS behavior.

For isolated providers, account for child startup overhead. A short-lived child per sample is intentionally stronger for hard cancellation but more expensive than a reusable trusted provider.

---

## 10. Deployment procedure

### Phase A: build and package gate

- [ ] Confirm Node.js is `>=20`.
- [ ] Run `npm ci` from a clean checkout.
- [ ] Run `npm test`.
- [ ] Run `npm run package:check`.
- [ ] Run `npm pack --dry-run` and inspect the file list.
- [ ] Confirm `src/cloud/hash-workers.js` and `src/cloud/load-provider-child.js` are included in the package.
- [ ] Confirm no credentials, local reports, test secrets, or provider tokens enter the package.

### Phase B: configuration review

- [ ] Set explicit `minWorkers`, `maxWorkers`, and `transfersPerWorker` for the target host class.
- [ ] Set `loadProviderTimeoutMs` below the operational tolerance for stale load decisions.
- [ ] Confirm `scaleUpLoad <= scaleDownLoad`.
- [ ] Decide whether the provider is trusted or requires `loadProviderProcess`.
- [ ] If isolated, use an absolute provider module path and explicit export name.
- [ ] Ensure the provider context is structured-clone/IPC serializable and contains no secrets unless explicitly required.
- [ ] Run isolated providers under a dedicated OS user or container when the code is not trusted.
- [ ] Confirm application shutdown invokes `await pool.close()`.

### Phase C: telemetry deployment

- [ ] Start the metrics endpoint on the intended internal interface.
- [ ] Verify `/status` returns `schema`, worker counts, load, and autoscale counters.
- [ ] Verify `/metrics` contains the expected Prometheus metric families.
- [ ] Add the scrape target with a stable `job` and `instance` label.
- [ ] Load `monitoring/prometheus/hash-worker-pool-alerts.yml` into Prometheus.
- [ ] Verify Prometheus reports the target as `up`.
- [ ] Verify Prometheus reports all 11 alert rules loaded.
- [ ] Import the Grafana hash-worker and alert-state dashboards.
- [ ] Configure alert routing with production receivers only after local validation succeeds.

### Phase D: live integration validation

On a Docker-capable runner:

```bash
npm run integration:prometheus-alerts
```

The harness validates:

- Prometheus scrape readiness.
- Alertmanager readiness.
- Rule loading.
- High-load alert firing through real PromQL evaluation.
- Alertmanager firing webhook delivery.
- Recovery and resolved webhook delivery.
- Prometheus instant queries.

The harness uses pinned local containers and a local webhook capture service. It does not send real Slack or PagerDuty notifications.

### Phase E: controlled rollout

- [ ] Deploy one canary instance.
- [ ] Observe at least one normal workload cycle and one high-concurrency burst.
- [ ] Confirm no worker-bound violations.
- [ ] Confirm no transfers without workers.
- [ ] Compare hash throughput before and after enabling autoscaling.
- [ ] Confirm coalescing is bounded and provider concurrency remains one.
- [ ] Confirm graceful shutdown completes without orphaned workers or child processes.
- [ ] Roll out to the remaining instances only after the canary acceptance criteria pass.

---

## 11. Operational runbook

### Symptom: `HashWorkerPoolLoadUnavailable`

1. Check `recovery_hash_worker_pool_load_ratio`; `-1` means unavailable.
2. Check whether the provider is timing out, throwing, or returning invalid values.
3. For an isolated provider, inspect child startup/module-path errors in application logs.
4. Verify the provider module is readable by the service account.
5. Confirm `loadProviderTimeoutMs` is not shorter than normal provider startup time.
6. If load remains unavailable, transfer-demand sizing continues, but load-based protection is degraded.

### Symptom: high coalescing ratio

1. Check request rate versus execution rate.
2. Check active transfers per worker and maximum-capacity alerts.
3. A high ratio alone can be healthy during short bursts.
4. Sustained high ratio with pressure indicates that transfer demand exceeds the autoscaler’s sampling cadence or worker ceiling.
5. Tune `scaleIntervalMs`, `transfersPerWorker`, or `maxWorkers` only after reviewing CPU and throughput data.

### Symptom: `HashWorkerPoolAtMaximumCapacity`

1. Confirm the configured maximum is appropriate for the host CPU budget.
2. Check CPU load and hash throughput.
3. Increase `maxWorkers` only if CPU headroom and buffer capacity support it.
4. If CPU is already critical, do not increase workers; reduce pressure or add capacity.

### Symptom: stale metrics

1. Check the exporter process and `/health`/`/metrics` endpoint.
2. Check Prometheus target health and scrape errors.
3. Check event-loop stalls, process memory pressure, and host CPU saturation.
4. Restart the affected instance only after preserving logs and status evidence.

### Symptom: isolated child crashes repeatedly

1. Confirm the module path and export name.
2. Run the provider module manually under the service account.
3. Check whether the module requires environment variables; only explicitly supplied child environment variables are available.
4. Check provider logs separately; child stdout/stderr are intentionally not exposed through the parent metrics endpoint.
5. Keep the pool in fail-closed unavailable-load mode until the provider is repaired or disabled.

### Symptom: shutdown hangs

1. Check whether a trusted provider ignores `AbortSignal`.
2. Check for a child process that has not exited after `SIGKILL`.
3. Verify the configured timeout is finite and positive.
4. Inspect worker-thread termination and active transfer cleanup.
5. Do not force-delete evidence or checkpoints; preserve the resumable transfer state.

---

## 12. Rollback plan

### Application rollback

1. Stop new ingestion work at the application boundary.
2. Allow active transfers to reach their normal checkpoint or abort path.
3. Call `await pool.close()`.
4. Deploy the previous application artifact.
5. Restore the previous autoscaler configuration.
6. Confirm the previous metrics schema and dashboards remain compatible.
7. Resume one canary ingestion and verify hashes before broad restart.

### Configuration rollback

Use the smallest change first:

- Disable the custom provider and return to the default trusted provider.
- Disable adaptive mode by setting fixed `workers`.
- Reduce `maxWorkers` if host load is critical.
- Increase `loadProviderTimeoutMs` only if provider startup is known to be slow and safe.
- Revert the isolated module path or export name if child startup fails.

Do not remove Prometheus alerts during rollback. Alerts are needed to verify that the rollback restored worker bounds and telemetry freshness.

---

## 13. Acceptance criteria

A production release is accepted when all of the following are true:

- [ ] `npm test` passes.
- [ ] `npm run package:check` passes with no leaked files.
- [ ] Focused hash-worker and metrics tests pass.
- [ ] Isolated provider success, timeout, non-zero exit, uncaught exception, and startup-failure tests pass.
- [ ] The live Prometheus/Alertmanager Compose harness passes on a Docker-capable runner.
- [ ] Prometheus loads all 11 alert rules.
- [ ] Prometheus reports the exporter target `up`.
- [ ] Firing and resolved notification paths are validated locally before production receivers are enabled.
- [ ] A canary demonstrates bounded provider concurrency and bounded autoscale queue behavior.
- [ ] Graceful shutdown leaves no active worker or child processes.
- [ ] Metrics and logs are retained according to the incident-response policy.
- [ ] Operators have access to the runbook and rollback procedure.

---

## 14. Current validation record

The implementation has been validated with:

```text
Full repository test suite:     142/142 passed
Focused hash-worker tests:      10/10 passed
Prometheus alert simulator:     14/14 scenarios passed
Routing simulator:              10/10 scenarios passed
Alertmanager mock integration:  5/5 passed
Package-content check:          passed
Package leaks:                  none
JavaScript syntax checks:       passed
```

The autoscaler benchmark also measured 10,000 concurrent requests with a 1 ms provider delay:

| Mode | Wall time | p99 latency | Provider calls | Max provider concurrency |
|---|---:|---:|---:|---:|
| Unbounded concurrent | 74.84 ms | 48.85 ms | 10,000 | 10,000 |
| Unbounded mutex | 10,910.13 ms | 10,796.33 ms | 10,000 | 1 |
| Bounded/coalesced | 44.20 ms | 36.98 ms | 2 | 1 |

The bounded scheduler reduced provider calls by approximately 5,000x versus the unbounded mutex baseline and maintained single-flight provider execution.

The Docker Compose harness is implemented but was not executed in this sandbox because Docker and the Compose plugin are unavailable here. A Docker-capable workstation or CI runner must complete the live container gate before production deployment.

---

## 15. Source-of-truth files

- [Hash-worker pool implementation](../src/cloud/hash-workers.js)
- [Isolated provider child entrypoint](../src/cloud/load-provider-child.js)
- [Metrics exporter](../src/cloud/metrics.js)
- [Prometheus alert rules](../monitoring/prometheus/hash-worker-pool-alerts.yml)
- [Live integration Compose configuration](../monitoring/integration/docker-compose.yml)
- [Live integration harness documentation](../monitoring/integration/README.md)
- [Autoscaler benchmark](../scripts/benchmark-autoscale-coalescing.mjs)
- [Benchmark report](../reports/autoscale-coalescing-benchmark.json)
- [Package scripts and exports](../package.json)
