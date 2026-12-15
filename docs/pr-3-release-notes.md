# Release notes: hash-worker autoscaler observability and canary readiness

## Scope of PR #3

PR #3 adds the production observability and rollout package for the cloud-ingestion hash-worker pool.

It adds Prometheus metrics and 11 production alert rules for worker health, load, transfer pressure, capacity, stale samples, and fixed-mode pressure. It adds local Prometheus and Alertmanager integration with mock notification endpoints, deterministic alert coverage, and routing tests for firing and resolved notifications.

It adds autoscaler serialization, timeout, load-shedding, and telemetry coverage. It adds the production architecture report, deployment runbook, and staged canary rollout plan. It also adds a post-deployment verifier for status schema, all 12 canonical metric families, sample freshness, metric bounds, worker bounds, and transfer safety.

## CI failure fix

The previous Windows matrix jobs hung in `npm test` until GitHub’s six-hour limit. The isolated load-provider path now performs bounded child-process teardown. It disconnects IPC after normal responses, waits for child exit, terminates Windows process trees with `taskkill.exe /PID <pid> /T /F`, and falls back to direct termination when necessary.

The macOS jobs were not acquired by hosted runners because GitHub reported macOS arm64 capacity constraints. This remains an infrastructure retry item rather than a code defect.

## Validation

The teardown patch passed JavaScript syntax validation, whitespace validation, and the focused isolated-provider and timeout tests. The focused run passed 20 matching test cases. Native fixture verification previously passed all 12 metric families, freshness checks, numeric bounds, worker consistency, and transfer safety.

The Windows fix still requires a post-patch GitHub Actions run on Node 20 and Node 22. The macOS matrix also requires a capacity-available rerun. PR #3 remains a release candidate until those checks and the package release gate pass on the same commit.

## Deployment notes

After CI turns green, follow the staged canary rollout plan and production deployment runbook. Stop and roll back on stale metrics, workers below minimum, workers above maximum, transfers without workers, critical load, critical transfer pressure, or failed post-deployment verification.
