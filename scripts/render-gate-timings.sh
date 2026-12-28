#!/usr/bin/env bash
# Render the gate timing record as a job-summary table (issue #693).
#
# Reads the TSV written by scripts/ci-gate-timing.sh and appends a table with
# each gate's pass/fail state, duration and exit code. Runs under
# `if: always()`, so a failed gate still produces a table. Writing to
# $GITHUB_STEP_SUMMARY can fail for a token without summary permission (fork
# PRs); in that case the step prints a notice and exits 0 instead of reddening
# the run.
set -u

timings_file="${GATE_TIMINGS_FILE:-${RUNNER_TEMP:-/tmp}/gate-timings.tsv}"
summary="${GITHUB_STEP_SUMMARY:-}"

if [ ! -s "$timings_file" ]; then
  echo "gate timing summary: no gate timings were recorded"
  exit 0
fi

format_duration() {
  local ms="$1"
  printf '%d.%02ds' $((ms / 1000)) $(((ms % 1000) / 10))
}

rows=""
total_ms=0
failures=0
while IFS=$'\t' read -r label state ms code; do
  [ -n "$label" ] || continue
  case "$ms" in
    '' | *[!0-9]*) ms=0 ;;
  esac
  total_ms=$((total_ms + ms))
  [ "$state" = "fail" ] && failures=$((failures + 1))
  icon="✅"
  [ "$state" = "fail" ] && icon="❌"
  rows="${rows}| ${label} | ${icon} ${state} | $(format_duration "$ms") | ${code} |
"
done <"$timings_file"

if [ -z "$summary" ]; then
  echo "gate timing summary (GITHUB_STEP_SUMMARY is not set):"
  printf '%s' "$rows"
  exit 0
fi

table="$(
  {
    echo "## CI gate timings"
    echo
    if [ "$failures" -eq 0 ]; then
      echo "All recorded gates passed."
    else
      echo "${failures} gate(s) failed. A failed gate still reports its duration."
    fi
    echo
    echo "| Gate | Result | Duration | Exit |"
    echo "| --- | --- | ---: | ---: |"
    printf '%s' "$rows"
    echo "| **Total** | | $(format_duration "$total_ms") | |"
    echo
  }
)"

if ! printf '%s\n' "$table" >>"$summary" 2>/dev/null; then
  echo "::notice title=gate timings omitted::could not write the job summary (the token may lack permission); the gates themselves are unaffected."
  exit 0
fi

echo "gate timing summary written"
