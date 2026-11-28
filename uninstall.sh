#!/bin/sh
# opencode-orchestrator — uninstaller
#
# Removes only the files this repo installed: symlinks pointing back into the
# repo, and identical copies. Anything you edited by hand is left alone.
set -eu

SRC=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
CONFIG="${OPENCODE_CONFIG_DIR:-$HOME/.config/opencode}"
removed=0

for dir in agent plugin lib mcp; do
  [ -d "$SRC/$dir" ] || continue
  for f in "$SRC/$dir"/*; do
    [ -e "$f" ] || continue
    name=$(basename "$f")
    dest="$CONFIG/$dir/$name"

    if [ -L "$dest" ]; then
      target=$(readlink "$dest")
      case "$target" in
        "$SRC"/*|"$SRC") rm -- "$dest"; echo "  removed  $dest"; removed=$((removed + 1)) ;;
        *) echo "  skipped  $dest (symlink to somewhere else)" ;;
      esac
    elif [ -f "$dest" ] && cmp -s "$f" "$dest"; then
      rm -- "$dest"; echo "  removed  $dest"; removed=$((removed + 1))
    elif [ -f "$dest" ]; then
      echo "  kept     $dest (edited copy — delete it yourself if you want it gone)"
    fi
  done
done

echo ""
echo "Removed $removed file(s). Any *.bak-* files left by the installer are untouched."
