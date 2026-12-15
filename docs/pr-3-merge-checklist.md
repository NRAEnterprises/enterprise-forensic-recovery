# PR #3 merge checklist

This checklist reflects the child-process teardown fix drafted after CI run [48839345440](https://github.com/NRAEnterprises/enterprise-forensic-recovery/actions/runs/48839345440).

## Current decision

**Merge is blocked pending post-fix CI.** The previous Windows failure was a reproducible `npm test` hang in both Node versions. The previous macOS failure was hosted-runner capacity, not a repository failure.

The draft fix updates `src/cloud/hash-workers.js` to wait for isolated provider exit, disconnect IPC after normal completion, terminate the full Windows process tree with `taskkill.exe /T /F`, and use bounded fallback cleanup. It has passed the focused local teardown tests but has not yet been validated on Windows CI.

## Validation already complete

- [x] Ubuntu Node 20 and Node 22 passed on the previous current head.
- [x] Rust native crate passed.
- [x] Prometheus alert simulations passed.
- [x] CodeQL and package-quality checks passed.
- [x] Live Prometheus and Alertmanager integration passed.
- [x] Local test suite passed the focused isolated-provider and timeout cases after the patch.
- [x] JavaScript syntax and `git diff --check` passed.
- [x] Native fixture verifier passed all 12 metric families and freshness checks.

## Required before merge

- [ ] Commit and push the teardown patch to PR #3.
- [ ] Run Node 20 / Windows and Node 22 / Windows with a bounded job timeout.
- [ ] Confirm `npm test` exits normally on both Windows versions.
- [ ] Rerun Node 20 / macOS and Node 22 / macOS after hosted runner capacity is available.
- [ ] Confirm every required matrix check passes on the same PR head.
- [ ] Confirm the package release gate executes and passes.
- [ ] Confirm no required check is stale or associated with an older commit.
- [ ] Obtain the required reviewer approval.

## Merge and release actions

- [ ] Merge PR #3 into `main` using the repository’s required merge method.
- [ ] Record the merge commit and CI run URLs.
- [ ] Deploy through the staged canary rollout plan.
- [ ] Run the post-deployment verifier against the staging endpoint.
- [ ] Promote only after the canary stop criteria remain clear.
- [ ] Record production metrics, alert state, and rollback evidence.
