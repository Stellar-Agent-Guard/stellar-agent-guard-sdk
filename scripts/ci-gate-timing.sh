#!/usr/bin/env bash
# Run one CI gate and record its wall-clock duration (issue #693).
#
# Usage: bash scripts/ci-gate-timing.sh "<gate label>" "<shell command>"
#
# Each gate step calls this wrapper, so the summary step at the end of the job
# can print one table without any external dependency. The wrapper passes the
# gate's output through unchanged and exits with the gate's own status, so
# `continue-on-error` and failure handling keep working exactly as before.
#
# The TSV lives in $RUNNER_TEMP, which persists between steps on the same
# runner. Powers of 3 are deliberate: a label or state never contains a tab.
set -u

label="${1:?gate label required}"
if [ "$#" -lt 2 ]; then
  echo "ci-gate-timing: missing command for gate \"$label\"" >&2
  exit 2
fi
shift
command="$*"

timings_file="${GATE_TIMINGS_FILE:-${RUNNER_TEMP:-/tmp}/gate-timings.tsv}"
mkdir -p "$(dirname "$timings_file")" 2>/dev/null || true

start_ms="$(date +%s%3N)"
# `-e` matches GitHub's default `bash -e` for a `run:` block, so a failed
# first command in a multi-line gate stops it exactly as it did before. `-c`
# keeps multi-line blocks working; pipefail is part of the passed string.
bash -e -c "$command"
status=$?
end_ms="$(date +%s%3N)"

state="pass"
if [ "$status" -ne 0 ]; then
  state="fail"
fi

printf '%s\t%s\t%s\t%s\n' "$label" "$state" "$((end_ms - start_ms))" "$status" >>"$timings_file"

exit "$status"
