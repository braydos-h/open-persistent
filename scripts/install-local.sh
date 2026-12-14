#!/usr/bin/env sh
# Install the built plugin into a project's .opencode/plugins directory.
#
# Usage: scripts/install-local.sh [project-directory]
#
# No network, no sudo, no global changes. Writes only inside <project>/.opencode/plugins/opencode-persistent.
set -eu

TARGET=${1:-.}
ROOT=$(cd "$(dirname "$0")/.." && pwd)

if [ ! -d "$ROOT/dist" ]; then
  echo "dist/ is missing; building first"
  (cd "$ROOT" && npm run build)
fi

DEST="$TARGET/.opencode/plugins/opencode-persistent"
mkdir -p "$DEST"
rm -rf "$DEST/dist"
cp -R "$ROOT/dist" "$DEST/dist"

cat > "$DEST/index.js" <<'EOF'
export { default } from "./dist/server.js"
EOF

cat > "$DEST/tui.js" <<'EOF'
export { default } from "./dist/tui.js"
EOF

cat > "$DEST/package.json" <<'EOF'
{
  "name": "opencode-persistent",
  "version": "0.2.0",
  "type": "module",
  "exports": { ".": "./index.js", "./tui": "./tui.js", "./rpc": "./dist/rpc.js" }
}
EOF

echo "Installed into $DEST"
echo ""
echo "Add this to the project's opencode.json(c) if it is not already there:"
echo '  "plugins": ["./.opencode/plugins/opencode-persistent"]'
echo ""
echo "Then restart OpenCode and run: /persistent help"
