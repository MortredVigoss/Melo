#!/usr/bin/env bash
# codex-review.sh — pre-push evaluation gate + post-push backup review.
#
# Review the tracked upstream..HEAD once per stage. The Node driver
# pins the range and rubric, validates the final JSON, and pushes only
# the evaluated SHA. A failed post-review reports an already published
# commit and exits 2. Nothing retries, rolls back or installs.
#
# git config --local alias.pp '!./scripts/codex-review.sh'

set -euo pipefail

# ─── Prerequisites ───────────────────────────────────────────────────────────
# Which Codex CLI to run, first one that actually starts:
#   1. $CODEX_BIN (explicit override)
#   2. the CLI bundled with the ChatGPT / Codex desktop app (kept up to date by
#      the app and already signed in through ~/.codex)
#   3. `codex` on PATH (npm global install)
# A candidate counts only if `--version` succeeds: a broken npm install keeps
# the `codex` launcher but loses its native binary (2026-10-19: spawn ENOENT),
# and `command -v` alone would happily pick it.
resolve_codex_bin() {
  local candidate
  for candidate in \
    "${CODEX_BIN:-}" \
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex" \
    "$HOME/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex" \
    "/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex" \
    "$HOME/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex" \
    "$(command -v codex 2>/dev/null || true)"; do
    [ -n "$candidate" ] && [ -x "$candidate" ] || continue
    if "$candidate" --version >/dev/null 2>&1; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

if ! CODEX="$(resolve_codex_bin)"; then
  echo "❌ No working Codex CLI found." >&2
  echo "   Install the ChatGPT/Codex desktop app, or set CODEX_BIN=/path/to/codex," >&2
  echo "   or reinstall the npm CLI: npm install -g @openai/codex (then \`codex login\`)." >&2
  exit 127
fi
echo "ℹ️  Codex CLI: $CODEX ($("$CODEX" --version 2>/dev/null | head -1))"

# ─── Refuse extra arguments ─────────────────────────────────────────────────
# git pp is intentionally narrow. Forwarding arbitrary push args (refspec,
# --force-with-lease, multi-branch fan-out) means we can't reliably compute
# the commit range the remote will actually receive — the gate would miss
# commits in those cases.
if [ "$#" -gt 0 ]; then
  echo "❌ git pp does not forward arguments — it pushes the current branch to its tracked upstream." >&2
  exit 1
fi

umask 077
script_dir="$(cd "$(dirname "$0")" && pwd)"
exec node "$script_dir/review-gate.mjs" "$CODEX"
