#!/bin/sh
# Install/uninstall dsh-acp-bridge as a local `dsh` wrapper.
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
install_dir="${XDG_DATA_HOME:-$HOME/.local/share}/dsh-acp-bridge"
bin_dir="${DSH_BRIDGE_BIN_DIR:-$HOME/.local/bin}"
wrapper="$bin_dir/dsh"
real_link="$bin_dir/dsh-real"
marker="dsh-acp-bridge launcher"

uninstall() {
  if [ -f "$wrapper" ] && grep -q "$marker" "$wrapper" 2>/dev/null; then
    if [ -e "$real_link" ] || [ -L "$real_link" ]; then
      rm -f "$wrapper"
      mv "$real_link" "$wrapper"
      echo "Restored real dsh launcher at $wrapper"
    else
      rm -f "$wrapper"
      echo "Removed bridge launcher at $wrapper (no dsh-real backup found)"
    fi
  else
    echo "No dsh-acp-bridge launcher found at $wrapper"
  fi
  rm -rf "$install_dir"
}

if [ "${1:-}" = "--uninstall" ] || [ "${1:-}" = "-u" ]; then
  uninstall
  exit 0
fi

mkdir -p "$install_dir" "$bin_dir"

if [ -e "$real_link" ] || [ -L "$real_link" ]; then
  :
elif [ -L "$wrapper" ] || { [ -e "$wrapper" ] && ! grep -q "$marker" "$wrapper" 2>/dev/null; }; then
  mv "$wrapper" "$real_link"
else
  found=$(command -v dsh 2>/dev/null || true)
  if [ -z "$found" ] || [ "$found" = "$wrapper" ]; then
    echo "Could not find the real dsh executable. Set DSH_REAL_BIN or install DeepSeek Harness first." >&2
    exit 1
  fi
  if [ -f "$found" ] && grep -q "$marker" "$found" 2>/dev/null; then
    echo "The dsh found on PATH is already a dsh-acp-bridge launcher; set DSH_REAL_BIN to the real dsh." >&2
    exit 1
  fi
  ln -s "$found" "$real_link"
fi

cp "$script_dir/src/index.mjs" "$install_dir/index.mjs"
chmod 755 "$install_dir/index.mjs"

node_bin="${DSH_BRIDGE_NODE:-$(command -v node 2>/dev/null || true)}"
if [ -n "$node_bin" ]; then
  node_line="  NODE_BIN=\"$node_bin\""
else
  node_line="  NODE_BIN=\"\""
fi

cat > "$wrapper" <<EOF
#!/bin/sh
# $marker - proxies the ACP profile to expose DeepSeek Harness skills.
REAL="$real_link"
case " \$* " in
  *" --profile acp "*|*" --profile=acp "*)
$node_line
    if [ ! -x "\$NODE_BIN" ]; then
      NODE_BIN=\$(command -v node 2>/dev/null || true)
    fi
    if [ -z "\$NODE_BIN" ]; then
      for candidate in "\$HOME/.nvm/versions/node"/*/bin/node /opt/homebrew/bin/node /usr/local/bin/node; do
        if [ -x "\$candidate" ]; then NODE_BIN="\$candidate"; break; fi
      done
    fi
    if [ -z "\$NODE_BIN" ]; then
      echo "[dsh-acp-bridge] node executable not found" >&2
      exit 127
    fi
    DSH_REAL_BIN="\$REAL" exec "\$NODE_BIN" "$install_dir/index.mjs" "\$@"
    ;;
  *)
    exec "\$REAL" "\$@"
    ;;
esac
EOF
chmod 755 "$wrapper"

echo "Installed dsh-acp-bridge in $install_dir"
echo "Created wrapper at $wrapper (real dsh: $real_link)"
echo "Refresh or restart your ACP client / T3 Code provider to re-probe."
