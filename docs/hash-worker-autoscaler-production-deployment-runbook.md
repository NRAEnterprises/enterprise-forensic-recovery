# Hash-Worker Autoscaler Production Deployment Runbook

**Scope:** Production deployment of the cloud-ingestion hash-worker pool and adaptive autoscaler.

**Related documents:** [Production report](hash-worker-autoscaler-production-report.md), [staged canary rollout plan](hash-worker-autoscaler-canary-rollout-plan.md), and [alert operations runbook](hash-worker-pool-runbook.md).

**Required tooling:** deployment CLI, service logs, Prometheus, Alertmanager, and `npm run verify:hash-worker-deployment`.

## 1. Change record and roles

Before starting, record the release commit and artifact digest, target host class, effective autoscaler configuration, baseline metrics, rollback artifact, and the change window. Name the release owner, service owner, on-call operator, and rollback approver. Do not begin without an ingestion throttle and a control that stops new ingestion while preserving active transfer checkpoints.

The rollout owner may pause between every stage. The rollback approver may stop the rollout immediately for any integrity, worker-lifecycle, telemetry, resource, or notification safety violation.

## 2. Pre-deployment gate

Run from a clean checkout of the release artifact:

```bash
npm ci
npm test
npm run check:prometheus-alert-rules
npm run package:check
npm pack --dry-run
npm run test:alerts
npm run test:alert-routing:integration
```

On a Docker-capable runner, also run:

```bash
npm run integration:prometheus-alerts
```

Confirm that the package contains the hash-worker implementation and isolated provider entrypoint, and contains no credentials, provider tokens, local reports, or test secrets. Confirm Prometheus loads all 11 rules and that the local firing and resolved notification path has passed before enabling production receivers.

## 3. Configuration and infrastructure gate

Record explicit values for:

```text
minWorkers
maxWorkers
transfersPerWorker
scaleIntervalMs
loadProviderTimeoutMs
scaleUpLoad
scaleDownLoad
```

The recommended starting values are `minWorkers=1`, `maxWorkers=min(availableParallelism, 8)`, `transfersPerWorker=2`, `scaleIntervalMs=1000`, and `loadProviderTimeoutMs=1000`. Confirm `scaleUpLoad <= scaleDownLoad`.

Classify the load provider as trusted or isolated. For isolated providers, use an absolute module path, explicit export name, restricted environment, dedicated low-privilege identity or container, and CPU/memory controls. Process isolation is a hard-cancellation and reliability control, not a complete OS security sandbox.

Bind the metrics endpoint to the protected internal interface. Confirm Prometheus has a stable target and that Alertmanager routes critical firing and resolved events to owned receivers. Confirm operators can open the alert runbook and rollback procedure.

## 4. Staging verification

Run the post-deployment verifier against the actual staging exporter:

```bash
HASH_WORKER_METRICS_URL="https://<staging-hash-worker-metrics-endpoint>" \
  npm run verify:hash-worker-deployment
```

The verifier must report the expected pool schema, metrics schema, all 12 metric families, canonical metric prefixes, worker bounds, and transfer safety. It warns when load is unavailable, pressure is critical, or the pool is at maximum capacity. Use `FAIL_ON_WARNING=1` when the staging acceptance policy treats any warning as a failure.

Do not substitute localhost fixtures, the Docker integration harness, or a production endpoint for this staging gate. If no staging endpoint is supplied, mark this gate **blocked** in the change record.

## 5. Stage 1 — Dark or shadow canary

Deploy one instance with ingestion disabled, or with bounded mirrored fixture traffic. Verify the artifact digest and effective configuration on the running process. Confirm `/status` and `/metrics` are reachable through the intended interface, Prometheus reports `up`, the schema labels are correct, and all workers start within bounds.

Check that active transfers are never reported with zero workers, autoscale provider concurrency remains one, and pending autoscale work remains bounded. If an isolated provider is used, confirm child identity, environment restrictions, resource controls, exit cleanup, and timeout behavior.

Run one normal cycle and one controlled burst. Verify known fixture hashes and checkpoint behavior. Exercise graceful shutdown and confirm no worker threads, provider children, or uncommitted checkpoints remain.

**Promotion gate:** zero integrity mismatches, no critical or invariant alerts, healthy scraping, bounded autoscale state, and clean shutdown.

## 6. Stage 2 — Single-instance production canary

Route approximately 1–5% of representative ingestion traffic to one instance. Keep the ingestion throttle active. Observe one normal workload cycle, one controlled high-concurrency burst, and at least 60 minutes of stable operation after the burst.

Verify demand-based scale-up at low or unavailable load, suppression of unsafe growth under high host load, and scale-down only of idle workers. Compare throughput, latency, retry rate, checkpoint recovery, CPU, RSS, garbage collection, event-loop delay, buffer-pool wait, and storage/network headroom with the baseline.

Use the verifier during the observation window:

```bash
HASH_WORKER_METRICS_URL="https://<canary-hash-worker-metrics-endpoint>" \
  npm run verify:hash-worker-deployment
```

Check Prometheus for worker bounds, active transfers, transfers per worker, load ratio, autoscale in-flight/pending state, and scrape freshness. Preserve firing/resolved alert fingerprints, timestamps, labels, receiver responses, and application metrics.

**Promotion gate:** zero hash-integrity mismatches, no transfers without workers, no unexplained worker-bound violations, no stale metrics, no critical load or critical pressure alert, and approved performance/resource results.

## 7. Stage 3 — Incremental fleet promotion

Promote in batches of approximately 10–25%, then 50–75%, and finally 100%. Use one availability zone or failure domain at a time when the fleet is heterogeneous. Pause between batches for the approved observation period and retain the previous artifact for immediate rollback.

After every batch, repeat the verifier, Prometheus target/rule checks, normal-cycle and burst checks, and hash/checkpoint validation. Compare alert rates by host class, zone, tenant, and provider. Do not increase `maxWorkers` in response to pressure without CPU, RSS, buffer-pool, throughput, and downstream-capacity evidence.

**Promotion gate:** all prior-stage gates pass, no unowned alert is active, aggregate resource use remains within capacity, and release-owner and on-call approval is recorded.

## 8. Full rollout and soak

After 100% promotion, retain heightened monitoring for at least 24 hours, including a normal cycle, a planned burst, and one safe graceful restart or deployment event. Keep the previous artifact and rollback controls available until the soak is complete.

Complete the rollout only when all instances report healthy metrics, Prometheus targets remain up, no unexplained alerts remain active, hash and checkpoint evidence is complete, and the change record contains the final dashboard exports, alert history, verifier output, and sign-offs.

## 9. Stop and rollback triggers

Stop expansion immediately for a hash mismatch, evidence loss, checkpoint corruption, unexplained transfer loss, active transfers with zero workers, worker count outside configured bounds, stale metrics, Prometheus target loss, provider crash/timeout loops, orphaned child processes, unbounded autoscale concurrency, failed shutdown, or Alertmanager delivery failure.

For sustained critical load or critical transfer pressure without headroom, throttle acquisition and do not force worker growth. Reduce concurrency, add capacity, or restore the previous configuration.

Rollback procedure:

1. Stop new ingestion for the affected slice.
2. Allow active transfers to checkpoint or abort through the normal path.
3. Preserve logs, metrics, hashes, and checkpoints.
4. Call `await pool.close()` and verify worker/provider cleanup.
5. Deploy the previous artifact and autoscaler configuration.
6. Run the verifier against one rollback canary.
7. Verify hashes and checkpoint recovery.
8. Resume traffic gradually only after the rollback approver signs off.

Do not delete evidence or checkpoints and do not remove Prometheus alerts during rollback.

## 10. Alert response references

For `HashWorkerPoolMetricsStale`, inspect the exporter, scrape target, event-loop delay, CPU, RSS, and recent deployment events. For `HashWorkerPoolLoadUnavailable`, inspect provider errors, timeouts, module paths, permissions, and child exits; transfer-demand sizing continues but load protection is degraded. For high or critical load, protect host capacity and avoid increasing workers without evidence.

For transfer-pressure alerts, compare pressure against the worker ceiling, CPU headroom, buffer-pool capacity, and acquisition concurrency. For below/above-minimum or transfers-without-workers alerts, stop new ingestion and investigate worker lifecycle and metric publication. For fixed-size pressure, confirm fixed mode is intentional before changing worker count.

Use the [alert operations runbook](hash-worker-pool-runbook.md) for alert-specific commands and remediation steps.

## 11. Evidence and completion checklist

- [ ] Release commit, artifact digest, configuration, and host inventory recorded.
- [ ] Pre-deployment tests and package inspection passed.
- [ ] Staging verifier passed against the real staging endpoint.
- [ ] Dark/shadow canary passed.
- [ ] Single-instance canary passed normal and burst validation.
- [ ] Incremental promotion gates passed for every batch.
- [ ] Prometheus target and all 11 alert rules verified.
- [ ] Alertmanager firing and resolved delivery acknowledged.
- [ ] Hash, checkpoint, retry, throughput, latency, CPU, RSS, event-loop, and buffer-pool evidence attached.
- [ ] Graceful shutdown and rollback rehearsal evidence attached.
- [ ] Full-fleet soak completed.
- [ ] Release owner, service owner, on-call, and rollback approver signed off.
