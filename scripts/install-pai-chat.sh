#!/bin/sh
# Install the PAI Chat Obsidian plugin into a vault.
# Usage: scripts/install-pai-chat.sh <vault-path>
# Copies main.js, manifest.json, styles.css to <vault>/.obsidian/plugins/pai-chat/.
# Never overwrites an existing aibroker.json; does not touch community-plugins.json.
set -eu
if [ $# -ne 1 ] || [ ! -d "$1" ]; then
  echo "usage: $0 <vault-path>" >&2
  exit 2
fi
here=$(cd "$(dirname "$0")/.." && pwd)
src="$here/obsidian/pai-chat"
dest="$1/.obsidian/plugins/pai-chat"
if [ -d "$dest" ]; then echo "plugin dir exists: $dest"; else mkdir -p "$dest"; echo "created $dest"; fi
for f in main.js manifest.json styles.css; do
  cp "$src/$f" "$dest/$f"
  echo "copied $f"
done
if [ -e "$dest/aibroker.json" ]; then
  echo "kept existing aibroker.json"
else
  echo "no aibroker.json: the plugin copies one from rolodex-views on first start, or create it (url, app, token, session)"
fi
echo "enable \"PAI Chat\" under Settings > Community plugins (community-plugins.json untouched)"
