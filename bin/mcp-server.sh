#!/bin/sh
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

is_node_ge22() {
  [ -n "${1:-}" ] && [ -x "$1" ] || return 1
  "$1" -e 'process.exit(parseInt(process.versions.node, 10) >= 22 ? 0 : 1)' >/dev/null 2>&1
}

pick_node() {
  if [ -n "${AGY_NODE_BIN:-}" ]; then
    if is_node_ge22 "$AGY_NODE_BIN"; then
      printf '%s\n' "$AGY_NODE_BIN"
      return 0
    fi
    return 1
  fi
  old_ifs=$IFS
  IFS=:
  for d in ${PATH:-}; do
    [ -n "$d" ] || continue
    cand="$d/node"
    if is_node_ge22 "$cand"; then
      IFS=$old_ifs
      printf '%s\n' "$cand"
      return 0
    fi
  done
  IFS=$old_ifs
  case "$(uname -s)" in
    Darwin) embedded="${ANTIGRAVITY_USER_DATA_DIR:-${HOME:-}/Library/Application Support/Antigravity}/bin/agy-node" ;;
    *) embedded="${ANTIGRAVITY_USER_DATA_DIR:-${XDG_CONFIG_HOME:-${HOME:-}/.config}/Antigravity}/bin/agy-node" ;;
  esac
  for cand in \
    /opt/homebrew/opt/node@24/bin/node \
    /opt/homebrew/opt/node@22/bin/node \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    "${HOME:-}/.volta/bin/node" \
    "${HOME:-}/.fnm/current/bin/node" \
    "${HOME:-}/.asdf/shims/node" \
    "$embedded"
  do
    if is_node_ge22 "$cand"; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  if [ -n "${HOME:-}" ] && [ -d "${HOME}/.nvm/versions/node" ]; then
    nvm_best=$(ls -1 "${HOME}/.nvm/versions/node" 2>/dev/null | sed 's/^v//' | sort -t. -k1,1nr -k2,2nr -k3,3nr | while IFS= read -r ver; do
      cand="${HOME}/.nvm/versions/node/v${ver}/bin/node"
      if is_node_ge22 "$cand"; then
        printf '%s\n' "$cand"
        break
      fi
    done)
    if [ -n "$nvm_best" ] && is_node_ge22 "$nvm_best"; then
      printf '%s\n' "$nvm_best"
      return 0
    fi
  fi
  agy_node_cmd=$(command -v agy-node 2>/dev/null || true)
  if [ -n "$agy_node_cmd" ] && is_node_ge22 "$agy_node_cmd"; then
    printf '%s\n' "$agy_node_cmd"
    return 0
  fi
  return 1
}

NODE_BIN=$(pick_node || true)
if [ -z "$NODE_BIN" ]; then
  if [ -n "${AGY_NODE_BIN:-}" ]; then
    printf 'agy-pi-bridge: AGY_NODE_BIN (%s) is missing or older than Node.js 22.\n' "$AGY_NODE_BIN" >&2
  else
    printf 'agy-pi-bridge: Node.js (>=22) not found. Set AGY_NODE_BIN or install Node 22+/24+.\n' >&2
  fi
  exit 127
fi

NODE_DIR=$(dirname -- "$NODE_BIN")
# Always prepend a directory containing `node` -> selected >=22 runtime so child processes using `#!/usr/bin/env node` (such as Pi) resolve the same runtime even when NODE_BIN is named agy-node / node24.
if [ "$(basename -- "$NODE_BIN")" = "node" ]; then
  PATH="$NODE_DIR${PATH:+:$PATH}"
else
  STATE_BASE=""
  if [ -n "${AGY_PI_BRIDGE_STATE_DIR:-}" ]; then
    STATE_BASE="$AGY_PI_BRIDGE_STATE_DIR"
  elif [ -n "${ANTIGRAVITY_APP_DATA_DIR:-}" ]; then
    STATE_BASE="${ANTIGRAVITY_APP_DATA_DIR}/plugin_state/agy-pi-bridge"
  elif [ -n "${HOME:-}" ]; then
    STATE_BASE="${HOME}/.gemini/antigravity/plugin_state/agy-pi-bridge"
  fi
  if [ -z "$STATE_BASE" ]; then
    printf 'agy-pi-bridge: Cannot create private Node shim for %s without AGY_PI_BRIDGE_STATE_DIR, ANTIGRAVITY_APP_DATA_DIR, or HOME.\n' "$NODE_BIN" >&2
    exit 127
  fi
  SHIM_DIR="${STATE_BASE}/.node-shim"
  if [ -L "$SHIM_DIR" ]; then
    printf 'agy-pi-bridge: Refusing to use symlinked Node shim directory: %s\n' "$SHIM_DIR" >&2
    exit 127
  fi
  (umask 077 && mkdir -p "$SHIM_DIR" && chmod 700 "$SHIM_DIR") 2>/dev/null || {
    printf 'agy-pi-bridge: Failed to create private Node shim directory: %s\n' "$SHIM_DIR" >&2
    exit 127
  }
  rm -f "$SHIM_DIR/.node.$$" 2>/dev/null || true
  if ! (ln -s "$NODE_BIN" "$SHIM_DIR/.node.$$" 2>/dev/null && mv -f "$SHIM_DIR/.node.$$" "$SHIM_DIR/node" 2>/dev/null && [ -x "$SHIM_DIR/node" ]); then
    rm -f "$SHIM_DIR/.node.$$" 2>/dev/null || true
    printf 'agy-pi-bridge: Failed to link Node shim for %s in %s\n' "$NODE_BIN" "$SHIM_DIR" >&2
    exit 127
  fi
  PATH="$SHIM_DIR:$NODE_DIR${PATH:+:$PATH}"
fi

for d in \
  "${HOME:-}/.local/bin" \
  "${HOME:-}/.pi/agent/bin" \
  /opt/homebrew/bin \
  /usr/local/bin
do
  [ -d "$d" ] || continue
  case ":${PATH:-}:" in
    *":$d:"*) ;;
    *) PATH="${PATH:+$PATH:}$d" ;;
  esac
done
export PATH

exec "$NODE_BIN" "$SCRIPT_DIR/mcp-server.mjs" "$@"

