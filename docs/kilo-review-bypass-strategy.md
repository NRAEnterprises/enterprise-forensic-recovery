# Kilo Code Review contingency strategy

## Current state

The Kilo Code Review check for PR #3 is `ACTION_REQUIRED` because the review account has insufficient credits. GitHub reported no code annotations or review findings. This is an unavailable external review service, not evidence that the repository is safe to merge.

The Windows general and teardown jobs are also currently failing on the grandchild-provider fixture startup/marker protocol. Those failures remain independent release blockers and must not be bypassed.

## Compliant options

1. **Repository-owner approval:** A repository owner records explicit approval that the unavailable credit-based Kilo check is not required for this release candidate. The approval should identify PR #3, the affected check, the current commit, the reason credits are unavailable, and the compensating review evidence.
2. **Temporary policy change by an administrator:** An authorized administrator may temporarily remove the Kilo check from the required-check policy, merge only after all functional CI and package gates are green, and restore the policy immediately afterward. The policy change and restoration should be recorded in the repository audit trail.
3. **Restore the service:** Add credits or repair the Kilo integration and rerun the check. This is the preferred option when repository policy requires independent automated review.

## Non-options

Do not fabricate a successful Kilo result, delete or rewrite check history, bypass failing Windows/macOS tests, bypass package/release gates, merge PR #3 while required functional checks are red, or create/push `v0.5.1` before the final cross-platform gate is green.

## Release evidence required after resolution

Before merge, retain the final commit SHA, all Windows/macOS/Ubuntu matrix results, focused teardown results, package/release-gate results, the owner approval or policy-change audit record if applicable, and the final PR review state. Only then may the authorized release operator merge PR #3 and separately perform the `v0.5.1` tagging and publication operation.
