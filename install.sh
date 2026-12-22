#!/usr/bin/env sh
# Install the comfy-local OpenCode plugin, skill and optional image agent into
# an OpenCode config dir.
#
#   ./install.sh            copy files into ~/.config/opencode
#   ./install.sh --link     symlink instead (edits here take effect immediately)
#
# Existing directories are moved aside, never deleted.
set -eu

LINK=0
for arg in "$@"; do
  case "$arg" in
    --link) LINK=1 ;;
    -h | --help)
      sed -n '2,7p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "install.sh: unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

SRC=$(cd "$(dirname "$0")" && pwd)
DEST=${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}

if [ ! -d "$DEST" ]; then
  echo "OpenCode config directory not found: $DEST" >&2
  echo "Install OpenCode first, or set OPENCODE_CONFIG_DIR." >&2
  exit 1
fi

backup_root="$DEST/.backups/$(date +%Y%m%d%H%M%S)"

backup() {
  if [ -e "$1" ] || [ -L "$1" ]; then
    mkdir -p "$backup_root"
    moved="$backup_root/$(basename "$1")"
    mv "$1" "$moved"
    echo "backed up  $1 -> $moved"
  fi
}

install_tree() { # <source> <target>
  backup "$2"
  if [ "$LINK" -eq 1 ]; then
    ln -s "$1" "$2"
    echo "linked     $2 -> $1"
  else
    cp -R "$1" "$2"
    echo "copied     $1 -> $2"
  fi
}

install_file() { # <source> <target>
  backup "$2"
  if [ "$LINK" -eq 1 ]; then
    ln -s "$1" "$2"
    echo "linked     $2 -> $1"
  else
    cp "$1" "$2"
    echo "copied     $1 -> $2"
  fi
}

mkdir -p "$DEST/plugins" "$DEST/skills" "$DEST/agents"
install_tree "$SRC/plugins/comfy" "$DEST/plugins/comfy"
install_tree "$SRC/skills/comfy-local" "$DEST/skills/comfy-local"
install_file "$SRC/agents/image-designer.md" "$DEST/agents/image-designer.md"

echo

# Point out an obvious checkout so the user does not have to guess.
CONFIG="$DEST/comfy.json"
if [ -n "${COMFYUI_HOME:-}" ]; then
  echo "ComfyUI home (from COMFYUI_HOME): $COMFYUI_HOME"
elif [ -f "$CONFIG" ]; then
  echo "ComfyUI config: $CONFIG"
else
  FOUND=""
  for candidate in \
    "$HOME/AI_Workspace/ComfyUI_project/ComfyUI" \
    "$HOME/ComfyUI" \
    "$HOME/comfyui" \
    "$HOME/Projects/ComfyUI" \
    "$HOME/src/ComfyUI" \
    "/opt/ComfyUI"; do
    if [ -f "$candidate/main.py" ]; then
      FOUND=$candidate
      break
    fi
  done
  if [ -n "$FOUND" ]; then
    echo "Detected ComfyUI at $FOUND (auto-detected; no config needed)."
  else
    echo "No ComfyUI checkout found. Set COMFYUI_HOME, or create $CONFIG:"
    echo '  { "home": "/path/to/ComfyUI", "python": "/path/to/venv/bin/python" }'
  fi
fi

echo
echo "Next:"
echo "  1. Restart the OpenCode service once so it picks up the new plugin:"
echo "       opencode service restart"
echo "  2. Ask for an image, or run comfy_status to check the setup."
