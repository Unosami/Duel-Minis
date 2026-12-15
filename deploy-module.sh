#!/usr/bin/env bash
# Copy the Foundry module into Foundry's Data/modules folder, keeping the Mini Library (storage/) that lives there.
# Usage: ./deploy-module.sh [path/to/FoundryData/Data]
set -euo pipefail
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FOUNDRY_DATA="${1:-${FOUNDRY_DATA:-/mnt/Hadunkachud/FoundryVTTUserData/Data}}"
DEST="$FOUNDRY_DATA/modules/duel-minis"

[ -d "$FOUNDRY_DATA/modules" ] || { echo "Not found: $FOUNDRY_DATA/modules (pass your Foundry Data folder)"; exit 1; }
[ -L "$DEST" ] && rm "$DEST"            # replace an old symlink install with a real folder
[ -L "$DEST/duel-minis" ] && rm "$DEST/duel-minis"  # stray nested link from an older setup script
mkdir -p "$DEST"

# One-time move: the library used to live in packs/, which Foundry's Update button deletes.
# storage/ survives updates because module.json sets "persistentStorage": true.
for pack in mini-library-actors mini-library-items; do
  if [ -d "$DEST/packs/$pack" ] && [ ! -e "$DEST/storage/$pack" ]; then
    mkdir -p "$DEST/storage"
    mv "$DEST/packs/$pack" "$DEST/storage/$pack"
    echo "Moved the Mini Library's $pack from packs/ to storage/"
  fi
done
rmdir "$DEST/packs" 2>/dev/null || true

# --exclude storage/packs: never touch the library compendium data; no --delete for the same reason
rsync -r --times --exclude 'storage/' --exclude 'packs/' "$PROJECT_DIR/foundry-module/duel-minis/" "$DEST/"
echo "Deployed duel-minis $(grep -o '"version": *"[^"]*"' "$DEST/module.json" | cut -d'"' -f4) to $DEST"
echo "Reload Foundry in the browser (F5) to use it."
