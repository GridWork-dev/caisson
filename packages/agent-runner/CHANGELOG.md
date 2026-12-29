# Changelog of @caisson-sh/agent-runner

## 0.4.0 (not released yet)

- A run that ended with an error result was reported as finished. Its status is now `error`.
- Stopping a finished run no longer changes its status.
- Recording first looks at the real state of the run and refuses one that is still going. What to do: record after the run has ended.
- A task that starts with a dash was read as an option by the Claude command line. It is now passed after `--`. What to do: in a profile of your own, put all options before `--`. Options after `--`, `{task}` throw. A wrapper such as `bwrap … -- claude -p {task}` still works.
- Lines in a transcript that are not objects are skipped.

Earlier versions: see the changelog inside the package on npm.
