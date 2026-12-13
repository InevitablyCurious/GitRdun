#!/bin/sh
# Weekly permission calibration runner.
#
# Runs the build agent over the OpenCode session database with the exhaustive
# auditor brief in calibration/PROMPT.md. The agent writes one report under
# reports/ (gitignored) and never edits the system.
set -eu

REPO="${GITRDUN_HOME:-$HOME/Desktop/GitRdun}"
PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.opencode/bin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
export PATH

OPENCODE_BIN="${OPENCODE_BIN:-opencode}"
MODEL="${CALIBRATION_MODEL:-orcarouter/deepseek/deepseek-v4.1-flash-1017}"
PROMPT="$REPO/calibration/PROMPT.md"

if ! command -v "$OPENCODE_BIN" >/dev/null 2>&1; then
  echo "calibrate: opencode not found (set OPENCODE_BIN)" >&2
  exit 1
fi
if [ ! -f "$PROMPT" ]; then
  echo "calibrate: missing prompt $PROMPT" >&2
  exit 1
fi

cd "$REPO"
mkdir -p reports
STAMP=$(date +%s)
REPORT="$REPO/reports/$STAMP-report.md"
LOG="$REPO/reports/$STAMP-calibration.log"

"$OPENCODE_BIN" run --standalone --agent build --model "$MODEL" \
  "Read and follow $PROMPT in full. This run's report path is $REPORT. Do not modify anything outside $REPO/reports/. Write the report and return a one-paragraph summary." \
  >"$LOG" 2>&1

if [ ! -f "$REPORT" ]; then
  echo "calibrate: report missing at $REPORT" >&2
  echo "calibrate: see $LOG" >&2
  tail -n 30 "$LOG" >&2 || true
  exit 1
fi

printf 'calibration report: %s\n' "$REPORT"
