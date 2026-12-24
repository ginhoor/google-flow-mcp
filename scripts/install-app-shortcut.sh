#!/usr/bin/env bash
set -euo pipefail

# Creates a lightweight /Applications/Google Flow Worker.app shortcut that
# launches or focuses the isolated Chrome --app Google Flow window without
# sharing your daily Chrome profile or cookies.
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_PATH="${GOOGLE_FLOW_APP_PATH:-/Applications/Google Flow Worker.app}"
VERSION="$(cat "$ROOT/VERSION" 2>/dev/null || echo "0.3.0")"

mkdir -p "$APP_PATH/Contents/MacOS" "$APP_PATH/Contents/Resources"

cat > "$APP_PATH/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>GoogleFlowWorker</string>
  <key>CFBundleIdentifier</key>
  <string>local.google-flow-worker.launcher</string>
  <key>CFBundleName</key>
  <string>Google Flow Worker</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
</dict>
</plist>
PLIST

cat > "$APP_PATH/Contents/MacOS/GoogleFlowWorker" <<EOF
#!/usr/bin/env bash
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:\$HOME/.local/bin:\$PATH"
NODE_BIN="\$(command -v node || true)"
if [ -z "\$NODE_BIN" ]; then
  osascript -e 'display alert "Google Flow Worker" message "Node.js >= 22.5 not found in PATH. Install via Homebrew (brew install node)."' >/dev/null 2>&1 || true
  exit 1
fi
exec "\$NODE_BIN" "$ROOT/bin/google-flow-mcp.mjs" launch --focus
EOF

chmod +x "$APP_PATH/Contents/MacOS/GoogleFlowWorker"
echo "Installed launcher: $APP_PATH"
