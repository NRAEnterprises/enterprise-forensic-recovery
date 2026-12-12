# PR #3 test-fix summary

## Current status

The latest CI run for commit `963a67e` was run as `49034572714` and completed with failure. Both Windows Node 20 and Node 22 general jobs and both focused Windows teardown jobs failed because the grandchild regression fixture did not create its PID marker before the provider timeout. The failure occurred while setting up the test and did not reach the process-tree survival assertion.

Commit `83ecf96` replaces the asynchronous marker write with `writeFileSync()` immediately after the grandchild is spawned. This removes the hosted-Windows startup race. Focused local tests and the full local isolated suite pass after that correction. A new Windows CI run is required to verify the fix on Node 20 and Node 22.

## Recent changes

The cross-platform test isolation work began with commit `101a16d`, which changed the recovery suite to run each recovery case in an isolated child process. Commit `57367db` bounded platform-specific archive validation by skipping the non-Linux bzip2/xz host-tool integration case where hosted tools were not deterministic.

Commit `8cda480` fixed ZIP expanded-byte quota accounting by using maintained `@zip.js/zip.js` metadata rather than relying only on host-specific `unzip -l` output. Commit `0b07ad1` changed ordinary ZIP fixture creation to use zip.js instead of the external `zip` command. Commits `5552fba`, `e81b97e`, and `0dd8f1a` made ZIP extraction, validation, encrypted fixtures, split archives, and damaged-central-directory recovery explicitly capability-aware when Windows lacks `unzip` or `zip`.

Commit `3c76118` added bounded Windows process-tree hardening. Provider teardown now invokes `taskkill.exe /PID <pid> /T /F`, waits for exit for a bounded period, uses direct termination as a fallback, and waits again after fallback termination. The same commit added a Windows-only grandchild-process fixture and regression test. Commit `963a67e` increased the test provider timeout to allow hosted-Windows startup. Commit `83ecf96` completed the fix by making PID marker creation synchronous.

## Local validation

The focused hash-worker and isolated-provider tests pass locally, with the Windows-only grandchild test skipped on non-Windows hosts. The complete `npm run test:isolated` suite passes locally. The Windows-like archive capability simulation passes with documented skips and zero failures.

## Required CI verification

The next CI run must confirm all of the following on Windows Node 20 and Node 22:

- The focused child-process teardown jobs pass.
- The general isolated test jobs pass.
- The grandchild test reaches the PID assertion and confirms the descendant is terminated.
- No provider or descendant remains after timeout cleanup.

The final release also requires the macOS Node 20/22 jobs, Ubuntu jobs, Rust, alert, package, release, and required review checks to pass on the same final commit. The Kilo Code Review check currently reports `ACTION_REQUIRED` because its account has insufficient credits; this must be resolved by a successful review or documented repository-owner approval that the unavailable check is not required.

## Release conclusion

PR #3 is not ready to merge or tag until the new CI run is green. No merge, `v0.5.1` tag, or release publication should occur before the Windows grandchild regression passes on both supported Windows Node versions and the package release gate succeeds.
