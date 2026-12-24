#!/usr/bin/env bash
set -euo pipefail

# One-step macOS installer for google-flow-mcp (zero npm dependencies).
# Usage:
#   ./scripts/install.sh [--no-app] [--register-antigravity] [--register-claude-code] [--install-skill]

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BIN_DIR="$HOME/.local/bin"
LINK_PATH="$BIN_DIR/google-flow-mcp"
INSTALL_APP=1
REG_ANTIGRAVITY=0
REG_CLAUDE_CODE=0
INSTALL_SKILL=0

for arg in "$@"; do
  case "$arg" in
    --no-app) INSTALL_APP=0 ;;
    --register-antigravity) REG_ANTIGRAVITY=1 ;;
    --register-claude-code) REG_CLAUDE_CODE=1 ;;
    --install-skill) INSTALL_SKILL=1 ;;
    -h|--help)
      echo "Usage: ./scripts/install.sh [--no-app] [--register-antigravity] [--register-claude-code] [--install-skill]"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

echo "==> Checking prerequisites (macOS + Node.js >= 22.5 + Google Chrome)..."
if [ "$(uname -s)" != "Darwin" ]; then
  echo "Warning: google-flow-mcp launcher is tuned for macOS; on Linux/Windows set GOOGLE_FLOW_CHROME_BIN." >&2
fi

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js not found. Install Node.js >= 22.5 (recommended: brew install node)." >&2
  exit 1
fi

NODE_VER="$(node -p 'process.versions.node')"
NODE_OK="$(node -e 'const [maj,min]=process.versions.node.split(".").map(Number); console.log(maj>22 || (maj===22 && min>=5) ? "1" : "0")')"
if [ "$NODE_OK" != "1" ]; then
  echo "Error: Node.js >= 22.5 is required (found v$NODE_VER). Run: brew install node" >&2
  exit 1
fi
echo "    Node.js v$NODE_VER OK"

CHROME_BIN="${GOOGLE_FLOW_CHROME_BIN:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
if [ ! -x "$CHROME_BIN" ]; then
  echo "Error: Google Chrome not found at '$CHROME_BIN'. Install Google Chrome first." >&2
  exit 1
fi
echo "    Google Chrome OK"

if command -v ffmpeg >/dev/null 2>&1 && command -v ffprobe >/dev/null 2>&1; then
  echo "    ffmpeg/ffprobe OK (2x2 video preview grids enabled)"
else
  echo "    Note: ffmpeg not found in PATH (optional; install via 'brew install ffmpeg' to enable 2x2 preview grids)"
fi

echo "==> Running unit tests..."
node --test "$ROOT/tests/"*.test.mjs

echo "==> Installing CLI symlink to $LINK_PATH..."
chmod +x "$ROOT/bin/google-flow-mcp.mjs" "$ROOT/scripts/launch-flow.sh" "$ROOT/scripts/install-app-shortcut.sh"
mkdir -p "$BIN_DIR"
ln -sf "$ROOT/bin/google-flow-mcp.mjs" "$LINK_PATH"

if [ "$INSTALL_APP" = "1" ] && [ "$(uname -s)" = "Darwin" ]; then
  echo "==> Installing /Applications/Google Flow Worker.app..."
  "$ROOT/scripts/install-app-shortcut.sh"
fi

if [ "$INSTALL_SKILL" = "1" ]; then
  SKILL_DEST="$HOME/.gemini/config/skills/google-flow-mcp"
  mkdir -p "$SKILL_DEST"
  cp "$ROOT/skills/google-flow-mcp/SKILL.md" "$SKILL_DEST/SKILL.md"
  echo "==> Installed Skill: $SKILL_DEST/SKILL.md"
fi

if [ "$REG_ANTIGRAVITY" = "1" ]; then
  CFG_PATH="$HOME/.gemini/config/mcp_config.json"
  mkdir -p "$(dirname "$CFG_PATH")"
  node -e '
    const fs = require("fs");
    const cfgPath = process.argv[1];
    const cmdPath = process.argv[2];
    let data = { mcpServers: {} };
    if (fs.existsSync(cfgPath)) {
      data = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      if (!data.mcpServers) data.mcpServers = {};
    }
    data.mcpServers.google_flow = {
      command: cmdPath,
      args: ["mcp"],
      disabled: false,
      timeoutSeconds: 600,
    };
    fs.writeFileSync(cfgPath, JSON.stringify(data, null, 2) + "\n");
    console.log("==> Registered google_flow in " + cfgPath);
  ' "$CFG_PATH" "$LINK_PATH"
fi

if [ "$REG_CLAUDE_CODE" = "1" ]; then
  if command -v claude >/dev/null 2>&1; then
    claude mcp add google_flow -- "$LINK_PATH" mcp
    echo "==> Registered google_flow in Claude Code"
  else
    echo "    Note: 'claude' CLI not found; run manually: claude mcp add google_flow -- \"$LINK_PATH\" mcp"
  fi
fi

echo ""
echo "=================================================================="
echo " google-flow-mcp installed successfully!"
echo "=================================================================="
if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
  echo "Tip: add ~/.local/bin to your shell PATH:"
  echo "  export PATH=\"\$HOME/.local/bin:\$PATH\""
  echo ""
fi
echo "Next steps:"
echo "  1. Open isolated Google Flow window and sign in once:"
echo "     $LINK_PATH launch --focus"
echo "     (or open /Applications/Google Flow Worker.app)"
echo ""
echo "  2. Verify login & live Flow credit balance:"
echo "     $LINK_PATH credits"
echo ""
echo "  3. MCP config snippet (Antigravity / Cursor / Claude Desktop):"
"$LINK_PATH" print-mcp-config
