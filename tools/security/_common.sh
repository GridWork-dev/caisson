#!/usr/bin/env bash
# Shared setup, sourced by scan.sh. Reports go outside the repository.
set -euo pipefail
export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"

REPO="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
OUT_DIR="${SECURITY_OUT_DIR:-${TMPDIR:-/tmp}/caisson-security-runs}"
mkdir -p "$OUT_DIR"

# Semgrep can hit an io_uring memory crash under parallelism on some hosts; SEMGREP_JOBS=1 dodges
# it (CI sets it).
SEMGREP_JOBS="${SEMGREP_JOBS:-}"

have()   { command -v "$1" >/dev/null 2>&1; }
hr()     { printf '\n\033[1m── %s\033[0m\n' "$*"; }
warn()   { printf '\033[33m! %s\033[0m\n' "$*" >&2; }
skip()   { printf '\033[90m∅ %s (not installed — skipping; versions are in tools/security/versions.env)\033[0m\n' "$*" >&2; }
ok()     { printf '\033[32m✓ %s\033[0m\n' "$*"; }
