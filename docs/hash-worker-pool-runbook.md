# Hash-Worker Pool Operational Runbook

This runbook covers the production alerts in `monitoring/prometheus/hash-worker-pool-alerts.yml`. The procedures assume access to the service logs, `/status`, `/metrics`, Prometheus, Alertmanager, and the current deployment configuration.

## First response

For every alert, identify the affected `instance`, confirm whether the pool is adaptive or fixed-size, record the current worker count, active transfers, normalized load, last sample timestamp, and autoscale counters, then preserve the evidence before restarting anything.

Useful PromQL:

```promql
recovery_hash_worker_pool_workers{component="hash-worker-pool"}
recovery_hash_worker_pool_active_transfers{component="hash-worker-pool"}
recovery_hash_worker_pool_load_ratio{component="hash-worker-pool"}
recovery_hash_worker_pool_autoscale_in_flight{component="hash-worker-pool"}
```

## Metrics stale

<a id="hashworkerpoolmetricsstale"></a>

Alert: `HashWorkerPoolMetricsStale`. Check the exporter process, `/metrics`, Prometheus target health, event-loop delay, host CPU, RSS, and recent shutdown or deployment events. If the process is alive but scraping fails, repair the network binding or scrape configuration. If the process is wedged, preserve logs and status evidence, then restart through the normal rollout mechanism.

## Load unavailable

<a id="hashworkerpoolloadunavailable"></a>

Alert: `HashWorkerPoolLoadUnavailable`. A value of `-1` means the provider returned `null`, threw, timed out, was aborted, or returned an invalid value. Check provider module paths, permissions, export names, child-process exits, and `loadProviderTimeoutMs`. The pool falls back to transfer-demand sizing, so confirm maximum capacity and transfer pressure while load protection is degraded.

## Load high

<a id="hashworkerpoolloadhigh"></a>

Alert: `HashWorkerPoolLoadHigh`. Normalized load is above `0.65` and no higher than `0.85`. Check CPU saturation, hash throughput, active transfers, worker count, and whether the configured maximum is appropriate. Do not increase workers solely from this alert; validate CPU headroom and buffer-pool capacity first.

## Load critical

<a id="hashworkerpoolloadcritical"></a>

Alert: `HashWorkerPoolLoadCritical`. Normalized load is above `0.85`. Treat this as a host-capacity protection event. Check CPU, run queue, event-loop delay, memory pressure, and competing workloads. Avoid increasing `maxWorkers` until the host has headroom. Reduce ingestion pressure or add capacity if the condition persists.

## Transfer pressure high

<a id="hashworkerpooltransferpressurehigh"></a>

Alert: `HashWorkerPoolTransferPressureHigh`. Active transfers exceed two per worker for five minutes. Check whether the pool is still below its configured maximum, whether autoscaling is enabled, and whether high host load is suppressing growth. If CPU headroom exists, review `transfersPerWorker`, `maxWorkers`, and acquisition concurrency.

## Transfer pressure critical

<a id="hashworkerpooltransferpressurecritical"></a>

Alert: `HashWorkerPoolTransferPressureCritical`. Active transfers exceed four per worker for two minutes. Confirm worker creation, worker errors, buffer-pool availability, and host load. If load is critical, the autoscaler intentionally protects CPU and may not grow; throttle acquisition or add compute rather than forcing more hash threads onto a saturated host.

## Maximum capacity

<a id="hashworkerpoolatmaximumcapacity"></a>

Alert: `HashWorkerPoolAtMaximumCapacity`. The pool is at `maxWorkers` while demand exceeds two transfers per worker. Compare hash throughput and CPU utilization. Raise the ceiling only after a canary confirms CPU, RSS, buffer-pool, and downstream storage headroom. Otherwise scale the service horizontally or reduce ingestion concurrency.

## Below minimum

<a id="hashworkerpoolbelowminimum"></a>

Alert: `HashWorkerPoolBelowMinimum`. This is a worker-lifecycle or telemetry invariant violation. Check worker-thread exit errors, startup failures, shutdown state, and recent configuration changes. Preserve logs, stop new ingestion, and restart the affected instance through the controlled rollback path if the count does not recover.

## Above maximum

<a id="hashworkerpoolabovemaximum"></a>

Alert: `HashWorkerPoolAboveMaximum`. This indicates a worker-bound or metric-publication defect. Confirm the effective configuration, compare `/status` with the in-process pool state, and inspect concurrent resize operations. Stop rollout of the affected version until the invariant is explained.

## Transfers without workers

<a id="hashworkerpooltransferswithoutworkers"></a>

Alert: `HashWorkerPoolTransfersWithoutWorkers`. Active transfers exist while the exporter reports zero workers. Stop new transfers, inspect worker startup and termination logs, and preserve resumable checkpoints. Do not delete evidence or checkpoints. Restore the minimum worker invariant before resuming ingestion.

## Autoscaling disabled under pressure

<a id="hashworkerpoolautoscalingdisabledunderpressure"></a>

Alert: `HashWorkerPoolAutoscalingDisabledUnderPressure`. Fixed-size mode has remained above two transfers per worker for ten minutes. Confirm that fixed mode is intentional. If not intentional, restore adaptive configuration. If intentional, increase fixed workers only after capacity testing or reduce acquisition concurrency.

## Graceful shutdown and rollback

Call `await pool.close()` during shutdown. The pool stops its timer, aborts transfers, waits for active and pending autoscale work, marks itself closed, and terminates workers. For rollback, stop new ingestion, preserve checkpoints, deploy the previous artifact and configuration, verify hashes on a canary, and only then resume broad ingestion.
