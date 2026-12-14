# Hash-Worker Autoscaler Staged Canary Rollout Plan

**Scope:** Production deployment of the cloud-ingestion hash-worker pool and adaptive autoscaler

**Implementation:** `recovery.cloud-hash-worker-pool/v2`

**Metrics:** `recovery.cloud-hash-worker-metrics/v1`

**Related documents:** [Production report](hash-worker-autoscaler-production-report.md) and [operational runbook](hash-worker-pool-runbook.md)

**Status:** Draft for production change review

---

## 1. Rollout objective

Deploy the autoscaling hash-worker pool without reducing evidence-integrity guarantees, overwhelming host CPU or memory, losing resumable transfer state, or weakening observability. The rollout must prove both normal operation and burst behavior before broad enablement.

The rollout is staged by exposure, not by changing the hashing or evidence-verification contract. Every stage uses the same immutable application artifact, configuration schema, Prometheus rules, and Alertmanager routing that will be used for the full deployment.

## 2. Non-negotiable safety properties

The rollout stops immediately if any of these properties is violated:

- A verified hash or content-integrity result differs from the source or expected fixture.
- Active transfers are reported while the pool has zero workers.
- The worker count is below `minWorkers` or above `maxWorkers` without an explained shutdown transition.
- Metrics become stale, the exporter is unreachable, or Prometheus loses the target.
- Autoscaling creates unbounded provider concurrency or an unbounded pending request queue.
- A trusted provider hangs beyond its timeout without the pool returning an unavailable-load state.
- An isolated provider repeatedly crashes, escapes its configured environment, or leaves child processes behind.
- A production alert cannot be delivered to the responsible receiver or cannot be acknowledged by the on-call operator.
- Graceful shutdown does not complete while preserving transfer checkpoints.

## 3. Required prerequisites

Before scheduling the canary, the change owner records the following evidence in the deployment ticket:

- Immutable artifact digest and source commit.
- Target host class, available parallelism, CPU and memory limits, and configured `minWorkers`, `maxWorkers`, `transfersPerWorker`, `scaleIntervalMs`, and `loadProviderTimeoutMs`.
- Confirmation that `scaleUpLoad <= scaleDownLoad` and all integer settings are positive safe integers.
- Provider classification: trusted in-process provider or isolated provider process.
- If isolated, absolute module path, explicit export name, dedicated low-privilege account/container, and resource limits. Process isolation alone is not a complete security sandbox.
- Prometheus target, scrape interval, recording rules, all 11 alert rules, Alertmanager routes, receiver ownership, and runbook access.
- Backup/rollback artifact and a tested deployment command for the previous version.
- A defined ingestion throttle and a way to stop new ingestion without deleting evidence or checkpoints.
- Completed package, unit, alert, routing, security, and Docker-capable live integration gates.

The current PR status must be resolved before production scheduling. As of 2026-12-07, PR #1 has no failing checks, but the four macOS/Windows jobs were cancelled and the package release gate was skipped; these checks must be rerun or explicitly waived by the release owner.

## 4. Baseline capture

Capture at least one representative normal workload cycle before enabling the new autoscaler. Use the same host class and comparable acquisition mix for before/after comparison.

Record, at one-minute resolution or better:

- Successful transfers, failed transfers, retry counts, and checkpoint recoveries.
- Hash throughput in bytes/second and end-to-end transfer latency.
- Active transfers, workers, transfers per worker, and worker min/max bounds.
- Normalized load ratio, CPU utilization, memory/RSS, event-loop delay, and garbage-collection pressure.
- Buffer-pool occupancy, wait time, and rejected/stale buffer returns.
- `autoscaleRequestsTotal`, `autoscaleOperationsTotal`, `autoscaleCoalescedRequestsTotal`, `autoscaleInFlight`, and `autoscalePending`.
- Prometheus scrape health, rule evaluation health, and alert delivery latency.

Use the baseline to set an expected throughput and latency band. Do not approve a rollout based on worker count alone; the acceptance decision must include integrity, throughput, resource, and telemetry evidence.

## 5. Staged rollout

### Stage 0 — Pre-production verification

**Exposure:** No production traffic.

Run the clean package and application tests, the complete 11-rule inventory check, alert simulations, Alertmanager routing tests, autoscaler benchmark, and the Docker-capable Prometheus/Alertmanager integration harness.

**Exit gates:**

- All required CI checks pass or have an explicit release-owner waiver.
- Prometheus loads all 11 rules and reports the exporter target `up`.
- The live harness verifies firing and resolved webhook delivery and removes its Compose services.
- Package inspection shows no credentials, reports, test secrets, or provider tokens.
- The previous artifact and rollback procedure are available.

### Stage 1 — Shadow or dark canary

**Exposure:** One production-like instance; no customer ingestion, or mirrored bounded fixture traffic only.

Start the service with the production configuration but keep ingestion disabled. Exercise startup, metrics, one normal cycle, one controlled high-concurrency burst, and graceful shutdown. If shadow traffic is used, discard outputs only after integrity checks have completed; do not mutate source evidence.

**Minimum observation:** 30 minutes including normal and burst phases.

**Exit gates:**

- `/status` and `/metrics` are reachable through the intended protected interface.
- Prometheus target remains `up`; no `HashWorkerPoolMetricsStale` alert fires.
- Worker count remains within configured bounds.
- No `HashWorkerPoolBelowMinimum`, `HashWorkerPoolAboveMaximum`, or `HashWorkerPoolTransfersWithoutWorkers` alert fires.
- Provider concurrency remains one for autoscale sampling; pending autoscale work remains bounded at zero or one.
- Hash outputs and source identifiers match the known fixture set.
- Shutdown leaves no active worker threads, provider children, or uncommitted fixture checkpoints.

### Stage 2 — Single-instance production canary

**Exposure:** One instance, approximately 1–5% of the intended ingestion traffic.

Route a representative but bounded tenant or queue slice to the canary. Keep an explicit ingestion throttle in place. Observe both low-pressure and burst periods; do not intentionally sustain critical host load merely to make the canary pass.

**Minimum observation:** One complete normal workload cycle plus one high-concurrency burst, and at least 60 minutes of stable operation after the burst.

**Validation steps:**

1. Confirm the canary artifact digest and effective autoscaler configuration.
2. Confirm new transfers are assigned to workers and checkpoints remain resumable.
3. Query workers, active transfers, load ratio, and autoscale counters every minute.
4. Verify demand-based scale-up at low or unavailable load.
5. Verify high host load suppresses unsafe growth rather than forcing more workers.
6. Verify idle workers scale down only when they are not assigned transfers.
7. Compare hash throughput, latency, retries, RSS, CPU, and event-loop delay with baseline.
8. Force or wait for a controlled provider timeout in a non-customer test path, if permitted, and confirm unavailable load is exported as `-1` without blocking the scheduler.
9. Exercise graceful shutdown and verify checkpoint and hash evidence preservation.

**Exit gates:**

- Zero integrity mismatches and no unexplained transfer loss.
- No critical load, critical transfer-pressure, stale-metrics, worker-bound, or zero-worker alerts.
- Warning alerts are either absent or have a documented explanation, owner, and recovery time.
- Throughput and end-to-end latency remain within the approved baseline bands.
- No sustained RSS, CPU, event-loop, or buffer-pool regression beyond the change ticket’s approved threshold.
- Autoscale operations remain single-flight and the queue remains bounded.

### Stage 3 — Small fleet expansion

**Exposure:** 10–25% of instances or traffic, including at least two host classes if the fleet is heterogeneous.

Roll out in one availability zone or failure domain at a time. Keep the original version available for immediate rollback and avoid simultaneous infrastructure changes.

**Observation:** At least two normal cycles and one representative burst per host class.

**Exit gates:**

- Canary and newly expanded instances meet all Stage 2 gates.
- No correlated alert increase by host class, zone, tenant, or provider.
- Aggregate throughput improves or remains within the approved baseline band without increasing integrity failures or retry storms.
- No host class reaches maximum workers with sustained critical pressure unless the capacity decision is explicitly approved.
- Alertmanager grouping, deduplication, escalation, and resolved notifications are confirmed from production receivers.

### Stage 4 — Majority rollout

**Exposure:** 50–75% of instances or traffic.

Expand one controlled batch at a time. Pause between batches long enough to observe autoscaler behavior and alert state transitions. Maintain capacity to drain or redirect ingestion if rollback is required.

**Exit gates:**

- All fleet-level SLOs and integrity checks remain within the approved bands.
- No alert from the 11-rule set is increasing without an assigned operational response.
- Aggregate CPU, RSS, buffer-pool occupancy, and storage/network throughput remain within capacity limits.
- Rollback has not been required for any safety or integrity trigger.

### Stage 5 — Full rollout and soak

**Exposure:** 100% of intended production traffic.

Complete the rollout only after the majority stage is stable. Retain heightened monitoring and the prior artifact until the soak period ends.

**Minimum soak:** 24 hours, including a normal cycle, a planned burst, and at least one graceful restart or deployment event where operationally safe.

**Final acceptance:**

- All production instances report healthy metrics and stable scrape status.
- No unowned or unexplained alert remains active.
- Hash verification, checkpoint recovery, and shutdown evidence are complete.
- The final dashboard, logs, alert history, and deployment evidence are attached to the change record.
- The release owner signs off on the production report, runbook access, receiver ownership, and rollback readiness.

## 6. Prometheus and Alertmanager validation

At every stage, validate these queries for the canary and fleet aggregate. Replace `<scrape-job>` with the job label recorded for the target; the local integration fixture uses `hash-worker-fixture`, while production deployments may use a different configured job name. The exporter metrics use the `schema` label shown below rather than a `component` label.

```promql
up{job="<scrape-job>"}

recovery_hash_worker_pool_workers{schema="recovery.cloud-hash-worker-metrics/v1"}

recovery_hash_worker_pool_active_transfers{schema="recovery.cloud-hash-worker-metrics/v1"}

recovery_hash_worker_pool_load_ratio{schema="recovery.cloud-hash-worker-metrics/v1"}

recovery_hash_worker_pool_autoscale_in_flight{schema="recovery.cloud-hash-worker-metrics/v1"}

recovery_hash_worker_pool_autoscale_pending{schema="recovery.cloud-hash-worker-metrics/v1"}

recovery_hash_worker_pool_active_transfers{schema="recovery.cloud-hash-worker-metrics/v1"}
/
clamp_min(recovery_hash_worker_pool_workers{schema="recovery.cloud-hash-worker-metrics/v1"}, 1)
```

Confirm that alert state changes are visible in Prometheus and that Alertmanager delivers both firing and resolved events to the intended receiver. Preserve alert fingerprints, timestamps, labels, receiver response codes, and the corresponding application metrics.

The principal thresholds from the production rule set are:

- Load unavailable: adaptive mode and load `< 0`, held for 2 minutes.
- High load: load `> 0.65` and `<= 0.85`, held for 5 minutes.
- Critical load: load `> 0.85`, held for 5 minutes.
- High transfer pressure: more than 2 transfers per worker, held for 5 minutes.
- Critical transfer pressure: more than 4 transfers per worker, held for 2 minutes.
- Maximum capacity under demand: maximum workers with more than 2 transfers per worker, held for 5 minutes.
- Transfers without workers: active transfers with fewer than 1 worker, held for 1 minute.
- Fixed-size pressure: fixed mode with more than 2 transfers per worker, held for 10 minutes.

Threshold breaches during a planned load test are not automatically acceptable. They must resolve as planned, remain within host capacity, and have an approved operational interpretation.

## 7. Rollback decision matrix

| Trigger | Immediate action | Recovery path |
|---|---|---|
| Hash mismatch, evidence loss, or checkpoint corruption | Stop new ingestion on the affected slice | Preserve evidence, close the pool, deploy previous artifact, verify hashes on one canary before resuming |
| Transfers without workers or worker-bound violation | Stop new transfers | Inspect worker lifecycle/configuration, rollback if not immediately explained |
| Critical load sustained beyond the alert hold or host resource exhaustion | Throttle ingestion; do not raise `maxWorkers` | Reduce concurrency, add capacity, or restore previous configuration |
| Critical transfer pressure with no CPU headroom | Throttle acquisition | Add horizontal capacity or restore prior tuning; do not force thread growth |
| Stale metrics or Prometheus target loss | Freeze expansion; preserve diagnostics | Restore exporter/network/configuration, then revalidate the canary |
| Provider timeout/crash loop or child-process leak | Disable the custom provider or isolate it more strongly | Use the default provider or previous artifact; inspect module path and permissions |
| Shutdown does not complete | Stop rollout and preserve checkpoints | Follow runbook shutdown investigation; rollback only after state is safe |
| Alert delivery failure | Freeze expansion | Repair receiver/routing and replay validation before continuing |

Rollback follows the production report: stop new ingestion, allow or abort active transfers through their normal checkpoint path, call `await pool.close()`, deploy the previous artifact/configuration, verify metrics and hashes on one canary, then resume traffic gradually.

## 8. Evidence and sign-off checklist

Attach the following to the change record:

- Artifact digest, commit, effective configuration, and host inventory.
- Baseline and per-stage metric exports.
- Prometheus target and rule-health screenshots or API responses.
- Alertmanager firing/resolved event payloads and receiver acknowledgements.
- Transfer, retry, checkpoint, and hash-integrity summaries.
- CPU, RSS, event-loop, garbage-collection, buffer-pool, and throughput comparisons.
- Autoscaler request/operation/coalescing counters and provider-concurrency evidence.
- Shutdown and rollback rehearsal results.
- Any alert exception with owner, rationale, expiry, and remediation ticket.
- Release-owner, service-owner, and on-call approval.

## 9. Current CI prerequisite status for PR #1

Checked 2026-12-07 against [PR #1](https://github.com/NRAEnterprises/enterprise-forensic-recovery/pull/1):

- Passed: Unit/package/alert gates, autoscaler benchmark, live Prometheus/Alertmanager integration, Linux Node 20/22, Rust native crate, Prometheus alert simulations, and CodeQL analyses.
- Cancelled: Node 20 and Node 22 on macOS, and Node 20 and Node 22 on Windows. These are not recorded as failures, but they are not successful cross-platform validation.
- Skipped: Package release gate.
- No newer workflow run exists after commit `b5dae07`.

**Release decision:** Do not treat the PR as fully launch-ready until the cancelled cross-platform jobs are rerun or explicitly waived, and the skipped package release gate is either executed or formally determined to be unnecessary for this release. The live observability gate is green, but that does not substitute for the unresolved cross-platform/package checks.


## 10. Operator checklist by rollout phase

### Phase 0 — Canary deployment preparation

- [ ] Confirm PR artifact, image/package digest, commit, and rollback artifact.
- [ ] Confirm target host class, capacity limits, and effective autoscaler configuration.
- [ ] Confirm `minWorkers`, `maxWorkers`, `transfersPerWorker`, `scaleIntervalMs`, and `loadProviderTimeoutMs` are explicitly recorded.
- [ ] Confirm provider trust classification and isolation/resource controls.
- [ ] Confirm ingestion throttling, traffic routing, checkpoint preservation, and stop-ingestion controls.
- [ ] Confirm `/status`, `/metrics`, Prometheus target, all 11 alert rules, Alertmanager receivers, and runbook access.
- [ ] Capture the baseline throughput, latency, CPU, RSS, event-loop, buffer-pool, retry, and hash-integrity measurements.
- [ ] Record the on-call owner, release owner, service owner, and rollback approver.

### Phase 1 — Canary deployment

- [ ] Deploy one dark/shadow canary or one bounded production traffic slice.
- [ ] Verify the artifact and effective configuration on the running instance.
- [ ] Confirm the exporter is reachable only through the intended protected interface.
- [ ] Confirm Prometheus reports the target `up` and the expected metric schema.
- [ ] Verify workers start within configured bounds and active transfers are assigned to workers.
- [ ] Verify no active transfer exists with zero workers.
- [ ] Verify autoscale provider concurrency is one and pending autoscale work is bounded.
- [ ] Confirm isolated provider children have the expected identity, environment, resource limits, and cleanup behavior.

### Phase 2 — Canary validation

- [ ] Observe one normal workload cycle.
- [ ] Execute one controlled high-concurrency burst within the approved throttle.
- [ ] Verify demand-based scale-up at low or unavailable load.
- [ ] Verify high host load suppresses unsafe worker growth.
- [ ] Verify idle workers scale down without terminating busy workers.
- [ ] Compare throughput and end-to-end latency with the baseline.
- [ ] Check CPU, RSS, garbage collection, event-loop delay, buffer-pool wait, and storage/network headroom.
- [ ] Check transfer failures, retries, checkpoint recovery, and source/hash integrity.
- [ ] Check autoscale requests, operations, coalesced requests, in-flight state, and pending state.
- [ ] Confirm no critical, stale-metrics, worker-bound, or zero-worker alert fires.
- [ ] If a warning alert fires, record its owner, cause, duration, mitigation, and resolution evidence.
- [ ] Validate a controlled provider timeout or failure path where safe, confirming the pool returns unavailable load without blocking autoscaling.
- [ ] Exercise graceful shutdown and confirm no orphaned workers, provider children, or uncommitted checkpoints remain.

### Phase 3 — Promotion decision

- [ ] Confirm zero hash-integrity mismatches and no unexplained transfer loss.
- [ ] Confirm throughput, latency, resource, and buffer-pool measurements remain within approved bands.
- [ ] Confirm Prometheus target and rule evaluation remain healthy throughout the observation window.
- [ ] Confirm Alertmanager firing and resolved notifications reached the responsible receiver.
- [ ] Confirm no rollback trigger occurred; document any approved exceptions.
- [ ] Obtain release-owner and on-call approval to expand exposure.
- [ ] Promote to the next batch or percentage only after the prior batch is stable.
- [ ] Repeat validation after each expansion batch and pause immediately on a safety trigger.
- [ ] After full rollout, retain heightened monitoring for the defined soak period and attach all evidence to the change record.
