# Windows and macOS child-process teardown regression test plan

## Goal

Prevent isolated cloud load-provider processes from leaving open IPC channels, orphaned descendants, or blocked test handles on Windows and macOS. The plan must detect both code regressions and hosted-runner failures before they block the release gate for PR #3 or later changes.

## Test contract

Every isolated provider invocation must satisfy these lifecycle rules:

1. A successful provider response disconnects IPC and the child exits within a bounded interval.
2. A provider error or startup failure disconnects IPC and the child exits within the same interval.
3. A timeout cancels the provider request, terminates the entire child process tree, and settles the caller’s promise.
4. Repeated provider calls do not accumulate child processes, IPC handles, or timers.
5. Pool shutdown waits for active provider cleanup before resolving.
6. The behavior is equivalent on Windows, macOS, and Linux, apart from the platform-specific termination mechanism.

## Local unit and integration coverage

Add deterministic tests around a small child-process lifecycle fixture. The fixture should support these modes: successful response, delayed response, never-ending response, non-zero exit, uncaught exception, and a descendant process that remains alive after the parent exits.

The test suite should assert the following cases:

- A successful response leaves no child process after the promise resolves.
- A delayed response completes before the timeout and still leaves no child process.
- A hung provider rejects at the configured timeout and leaves no child or descendant process.
- A crashing provider rejects promptly and leaves no child process.
- A missing provider module rejects promptly and leaves no child process.
- A second request succeeds after a timed-out request.
- Concurrent timeout requests do not leave any process tree behind.
- `HashWorkerPool.close()` waits for provider teardown and is idempotent.

Use a unique per-test marker in the child environment or command line. After each test, enumerate matching processes and fail if any remain. The process check must be bounded and must never kill unrelated processes.

## Windows-specific coverage

Run the lifecycle suite on `windows-latest` with Node 20 and Node 22. The timeout case must verify that the implementation invokes the Windows process-tree path and that descendants are gone after cleanup.

The implementation should use `taskkill.exe /PID <pid> /T /F` for tree cleanup, then use a bounded direct-kill fallback if the taskkill command fails. Tests should cover both successful task-tree cleanup and a simulated taskkill failure.

The Windows job must set a job-level timeout of 15 minutes. The test command should run sequentially and emit a machine-readable reporter so a stuck test identifies the last test name instead of consuming the six-hour GitHub hard limit.

Recommended command shape:

```yaml
- name: Run Windows lifecycle tests
  run: node --test --test-concurrency=1 --test-reporter=tap test/child-process-teardown.test.js
  timeout-minutes: 10
```

Add a failure diagnostic step that runs on `always()` and records the process table, matching marker processes, Node version, and the test output. The diagnostic step must not attempt broad process termination.

## macOS-specific coverage

Run the same lifecycle suite on `macos-latest` with Node 20 and Node 22. The macOS tests should verify POSIX signal cleanup, descendant cleanup where applicable, and clean IPC shutdown.

Add a small runner-allocation smoke job that reports the runner architecture and Node architecture before the test step. This distinguishes a repository failure from a hosted macOS arm64 capacity failure.

The macOS matrix job must have a bounded timeout and a clear failure annotation when no hosted runner is acquired. Capacity-related cancellation should be retried independently from code failures. A queued or unacquired macOS job must not be treated as evidence that the teardown implementation failed.

## CI workflow changes

Update the Node matrix workflow as follows:

- Add `timeout-minutes: 15` to the Node matrix job.
- Keep `fail-fast: false` so one platform does not hide another platform’s result.
- Run the focused child-process lifecycle tests separately before the full `npm test` step on Windows and macOS.
- Use `--test-concurrency=1` for the focused lifecycle suite to make ordering and open-handle failures diagnosable.
- Upload focused test output and process diagnostics on failure.
- Keep the full test suite after the focused suite so a teardown regression fails early.
- Make the package release gate depend on the completed matrix jobs, as it does today.

Example diagnostic sequence:

```yaml
- name: Run focused teardown regression tests
  shell: bash
  run: node --test --test-concurrency=1 --test-reporter=tap test/child-process-teardown.test.js 2>&1 | tee teardown-tests.tap
  timeout-minutes: 10

- name: Capture process diagnostics
  if: always()
  shell: bash
  run: |
    node --version > process-diagnostics.txt
    node -p "JSON.stringify({platform:process.platform, arch:process.arch})" >> process-diagnostics.txt
    if [ "$RUNNER_OS" = "Windows" ]; then
      tasklist //V >> process-diagnostics.txt || true
    else
      ps -axo pid,ppid,stat,etime,command >> process-diagnostics.txt || true
    fi

- name: Upload teardown diagnostics
  if: always()
  uses: actions/upload-artifact@v4
  with:
    name: child-process-teardown-${{ runner.os }}-node-${{ matrix.node }}-${{ github.run_id }}
    path: |
      teardown-tests.tap
      process-diagnostics.txt
    if-no-files-found: warn
```

The exact Windows shell syntax should be validated on the selected runner. If Bash compatibility is not sufficient for `tasklist`, use a PowerShell diagnostic step instead.

## Leak and timing thresholds

Use these acceptance thresholds:

- Successful provider teardown: child exits within 250 ms after IPC disconnect.
- Forced provider teardown: process tree is gone within 2 seconds.
- Timeout test completion: within 2 seconds after the configured provider timeout.
- Focused lifecycle test file: under 30 seconds on a hosted runner.
- No matching child or descendant processes after each test and at suite completion.
- No increase in matching process count across 100 repeated provider invocations.

The tests should use generous thresholds for hosted CI variance while retaining a hard job timeout that prevents indefinite hangs.

## Stress and soak checks

Add a bounded stress test that performs 100 successful, 100 timed-out, and 100 failed provider calls. Run it only in the Windows and macOS regression workflow or as a scheduled validation job, not on every pull request if runtime becomes material.

Record process count before and after each batch. Record the maximum active child count, average teardown time, p95 teardown time, and the number of failed cleanup attempts. Fail if any matching process survives the final cleanup barrier.

## Acceptance criteria

The regression work is complete when:

- The focused lifecycle suite passes on Node 20 and Node 22 for Windows and macOS.
- The full Node matrix completes without a six-hour test-step hang.
- Timeout and crash cases leave no matching child or descendant process.
- The package release gate runs after the matrix and passes.
- A forced runner cancellation produces diagnostics that identify whether the job was acquired and which test was active.
- macOS capacity cancellations are classified as infrastructure retries rather than code failures.

## Rollout and maintenance

Land the focused tests and CI timeout changes before merging future changes to isolated provider behavior. Keep the child-process fixture small and platform-neutral. Review the process cleanup tests whenever Node.js versions, GitHub runner images, or provider isolation flags change.
