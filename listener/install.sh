#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
label=local.reviewable-sites.listener
domain="gui/$(id -u)"
runtime="$HOME/Library/Application Support/ReviewDesk"
plist="$HOME/Library/LaunchAgents/$label.plist"
node_bin="$(command -v node)"
/usr/bin/security find-generic-password -a review-desk -s "$label" >/dev/null
mkdir -p "$runtime" "$HOME/Library/LaunchAgents"
"$node_bin" --check listener.mjs
"$node_bin" --check side_chat.mjs
"$node_bin" --check service.mjs
install -m 600 listener.mjs side_chat.mjs service.mjs "$runtime/"
cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array><string>$node_bin</string><string>$runtime/listener.mjs</string></array>
  <key>WorkingDirectory</key><string>$runtime</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>20</integer>
</dict></plist>
PLIST
plutil -lint "$plist"
if launchctl print "$domain/$label" >/dev/null 2>&1; then
  launchctl bootout "$domain/$label"
  # bootout can return while the old process is still being removed.
  for i in {1..50}; do
    launchctl print "$domain/$label" >/dev/null 2>&1 || break
    sleep 0.1
  done
fi
launchctl bootstrap "$domain" "$plist"
launchctl print "$domain/$label" | grep -E '(state = |pid = )'
