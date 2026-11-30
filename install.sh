#!/bin/sh
# opencode-orchestrator — installer
#
#   ./install.sh            link the agents and plugins into ~/.config/opencode
#   ./install.sh --copy     copy them instead (no live editing, re-run to update)
#   ./install.sh --help     show this text
#
# Nothing is written into opencode.json: local plugins load automatically.
# Existing files of the same name are moved aside, never deleted.
set -eu

SRC=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
CONFIG="${OPENCODE_CONFIG_DIR:-$HOME/.config/opencode}"
AGENTS="$CONFIG/agent"
PLUGINS="$CONFIG/plugin"
LIBS="$CONFIG/lib"
MCPS="$CONFIG/mcp"
STAMP=$(date +%Y%m%d-%H%M%S)
MODE=link

for arg in "$@"; do
  case "$arg" in
    --copy) MODE=copy ;;
    -h|--help) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg (try --help)" >&2; exit 2 ;;
  esac
done

if ! command -v opencode >/dev/null 2>&1; then
  echo "opencode is not on PATH. Install it first, then re-run this script." >&2
  exit 1
fi

# The devtree MCP server is a plain node script (no build step). The plugin
# spawns it with `node`, so node must be on PATH — or set DEV_TREE_NODE.
if ! command -v node >/dev/null 2>&1; then
  echo "node is not on PATH. The devtree MCP server needs node (18+)." >&2
  echo "Install node, or set DEV_TREE_NODE to an absolute node binary before opencode starts." >&2
  exit 1
fi

mkdir -p "$AGENTS" "$PLUGINS" "$LIBS" "$MCPS"

place() {
  src=$1
  dest=$2
  name=$(basename "$dest")

  if [ -L "$dest" ]; then
    if [ "$(readlink "$dest")" = "$src" ]; then
      printf '  already  %s\n' "$name"
      return
    fi
    # A link pointing somewhere else — including at this repo's OLD location
    # after a rename or a fresh clone. Replace it; never leave it dangling.
    rm -- "$dest"
    printf '  relinked %s\n' "$name"
  elif [ -e "$dest" ]; then
    printf '  backup   %s -> %s.bak-%s\n' "$name" "$name" "$STAMP"
    mv "$dest" "$dest.bak-$STAMP"
  fi

  if [ "$MODE" = copy ]; then
    cp "$src" "$dest"
    printf '  copied   %s\n' "$name"
  else
    ln -s "$src" "$dest"
    printf '  linked   %s\n' "$name"
  fi
}

echo "Agents  -> $AGENTS"
for f in "$SRC"/agents/*.md; do
  place "$f" "$AGENTS/$(basename "$f")"
done

echo "Plugins -> $PLUGINS"
for f in "$SRC"/plugin/*.ts; do
  place "$f" "$PLUGINS/$(basename "$f")"
done

# The tree-map plugin was renamed to open-helper.ts. Drop the old symlink if it
# points back into this repo, so a pulled install neither dangles nor loads the
# plugin twice.
if [ -L "$PLUGINS/dev-workspace.ts" ]; then
  old=$(readlink "$PLUGINS/dev-workspace.ts")
  case "$old" in
    "$SRC"/*) rm -- "$PLUGINS/dev-workspace.ts"; printf '  removed  dev-workspace.ts (renamed to open-helper.ts)\n' ;;
  esac
fi

# lib/ is shared by the plugin and the MCP server; mcp/ is the stdio server the
# plugin registers with opencode. Both must resolve relative to the PLUGIN file,
# so they are installed side by side with plugin/ and agent/.
echo "Shared  -> $LIBS"
for f in "$SRC"/lib/*; do
  place "$f" "$LIBS/$(basename "$f")"
done

echo "MCP     -> $MCPS"
for f in "$SRC"/mcp/*; do
  place "$f" "$MCPS/$(basename "$f")"
done

cat <<EOF

Installed. opencode picks these up on its next start (or when it reloads).

Next:
  1. run:  opencode
  2. choose the "deepseek-manager" agent as your primary
  3. open any repository and a dev/ folder appears in it

The agents pin their models. If you do not use OrcaRouter, edit the
"model:" line at the top of each file in agents/.
EOF
