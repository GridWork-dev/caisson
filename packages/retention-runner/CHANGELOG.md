# Changelog of @caisson-sh/retention-runner

## 0.3.0 (not released yet)

- Breaking: Empty target lists and blank IDs throw. Failed sweeps record outcomes before failing the job. Rows keep the target name and a fixed error message. Log the reason inside your own target or pass `onTargetFailure` to send the original cause to your private diagnostics. That cause can hold passwords or personal data, so do not forward it to an alert or a shared log. Make targets safe to retry, drain old singleton-key jobs before upgrading, and catch `enqueueAutoSweep` inside your loop when using the in-memory queue so one failed person does not stop the loop.

Earlier versions: see the changelog inside the package on npm.
