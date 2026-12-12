# PR #3 team-channel merge notification

Ready to send after all required checks pass on the same commit.

> PR #3 is ready to merge into `main`.
>
> The hash-worker autoscaler observability and canary-readiness changes passed the required CI gates on commit `e0eeb2c`. Validation includes the Node matrix, Rust native crate, Prometheus alert simulations, live Prometheus and Alertmanager integration, package checks, and the release gate.
>
> The release includes the 11 production Prometheus alerts, autoscaler telemetry, Alertmanager routing coverage, the staged canary rollout plan, the production deployment runbook, and the post-deployment verifier for all 12 canonical metric families.
>
> The Windows CI hang fix is included. Isolated load-provider processes now disconnect cleanly, wait for exit, and use Windows process-tree termination with a bounded fallback.
>
> Next steps are to merge PR #3, create the final release artifacts from the merged commit, and begin the staged canary rollout. The team should record the merge commit, release checksum, staging verification, and canary evidence in the deployment record.

Do not send this message until the Windows and macOS checks and the package release gate are green on the same commit.
