#!/bin/sh
# Install a macOS launchd job that runs the permission calibration weekly
# (Sunday 03:00 local). Re-run to update; remove with:
#   launchctl bootout gui/$(id -u)/com.gitrdun.calibration
set -eu

REPO=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
LABEL="com.gitrdun.calibration"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UID_NUM=$(id -u)

mkdir -p "$HOME/Library/LaunchAgents" "$REPO/reports"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/zsh</string>
    <string>-lc</string>
    <string>$REPO/scripts/calibrate.sh</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$REPO</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:$HOME/.opencode/bin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Weekday</key>
    <integer>0</integer>
    <key>Hour</key>
    <integer>3</integer>
    <key>Minute</key>
    <integer>0</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>$REPO/reports/launchd.out.log</string>
  <key>StandardErrorPath</key>
  <string>$REPO/reports/launchd.err.log</string>
  <key>RunAtLoad</key>
  <false/>
</dict>
</plist>
EOF

launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
if ! launchctl bootstrap "gui/$UID_NUM" "$PLIST" 2>/dev/null; then
  launchctl load "$PLIST"
fi
launchctl enable "gui/$UID_NUM/$LABEL" 2>/dev/null || true

cat <<EOF
Installed $LABEL
  schedule: Sunday 03:00 local
  runner:   $REPO/scripts/calibrate.sh
  reports:  $REPO/reports/
  remove:   launchctl bootout gui/$UID_NUM/$LABEL && rm "$PLIST"
EOF
