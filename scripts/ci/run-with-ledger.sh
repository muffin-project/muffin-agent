#!/usr/bin/env bash
# Run a Vitest lane once; if it fails, re-run ONLY the failing files once, alone,
# to classify the failures as flaky (passed alone) or broken (failed again).
# This never retries to make a gate green: it measures. See flake-ledger.mjs.
#
#   run-with-ledger.sh <lane> <out-dir> <vitest options...>
#
# Exit 0: clean, or every failure was flaky (recorded in <out-dir>/ledger.md and
# the job summary). Exit non-zero: a broken test, or no report to classify.
set -uo pipefail
lane="${1:?lane}"
out="${2:?out-dir}"
shift 2
mkdir -p "$out"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

npx vitest run "$@" --reporter=dot --reporter=github-actions --reporter=json --outputFile.json="$out/first.json"
rc=$?
if [ "$rc" -eq 0 ]; then
  printf '### %s\n\nNo failures.\n' "$lane" | tee "$out/ledger.md" >>"${GITHUB_STEP_SUMMARY:-/dev/null}"
  exit 0
fi
if [ ! -s "$out/first.json" ]; then
  echo "::error::$lane: vitest failed (exit $rc) and wrote no report to classify"
  exit "$rc"
fi

files=()
while IFS= read -r f; do files+=("$f"); done < <(node "$here/flake-ledger.mjs" failed-files "$out/first.json")

rerun='-'
if [ "${#files[@]}" -gt 0 ]; then
  echo "re-running ${#files[@]} failing file(s) alone, once, to classify them"
  npx vitest run "$@" "${files[@]}" --reporter=dot --reporter=json --outputFile.json="$out/rerun.json" || true
  [ -s "$out/rerun.json" ] && rerun="$out/rerun.json"
fi
node "$here/flake-ledger.mjs" classify "$out/first.json" "$rerun" "$lane" "$out/ledger.md"
