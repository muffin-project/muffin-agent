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
unhandled_report="$out/unhandled.txt"
rm -f -- "$unhandled_report" "$out/first.json" "$out/rerun.json" || exit $?

MUFFIN_LEDGER_UNHANDLED_REPORT="$unhandled_report" \
  npx vitest run "$@" --reporter=dot --reporter=github-actions --reporter=json \
  --reporter="$here/flake-ledger.mjs" --outputFile.json="$out/first.json"
rc=$?
if [ "$rc" -eq 0 ]; then
  printf '### %s\n\nNo failures.\n' "$lane" | tee "$out/ledger.md" >>"${GITHUB_STEP_SUMMARY:-/dev/null}"
  exit 0
fi
if [ ! -s "$out/first.json" ]; then
  echo "::error::$lane: vitest failed (exit $rc) and wrote no report to classify"
  exit "$rc"
fi
if [ ! -s "$unhandled_report" ] || ! read -r unhandled < "$unhandled_report" || [ "$unhandled" != 0 ]; then
  echo "::error::$lane: vitest failed (exit $rc) and runner-level errors cannot be ruled out"
  exit "$rc"
fi

failed_files=$(node "$here/flake-ledger.mjs" failed-files "$out/first.json") || exit "$rc"
if [ -z "$failed_files" ]; then
  echo "::error::$lane: vitest failed (exit $rc) with no failed tests or files to classify"
  exit "$rc"
fi

files=()
while IFS= read -r f; do files+=("$f"); done <<< "$failed_files"
echo "re-running ${#files[@]} failing file(s) alone, once, to classify them"
rerun_rc=0
npx vitest run "$@" "${files[@]}" --no-file-parallelism --reporter=dot --reporter=json --outputFile.json="$out/rerun.json" || rerun_rc=$?
if [ "$rerun_rc" -ne 0 ]; then
  echo "::error::$lane: the Vitest rerun failed (exit $rerun_rc)"
fi

rerun='-'
[ -s "$out/rerun.json" ] && rerun="$out/rerun.json"
node "$here/flake-ledger.mjs" classify "$out/first.json" "$rerun" "$lane" "$out/ledger.md" || exit $?
exit "$rerun_rc"
