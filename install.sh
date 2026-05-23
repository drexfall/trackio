#!/usr/bin/env bash
# Install trackio GNOME extension

set -euo pipefail

EXTENSION_UUID="trackio@drexfall.com"
DEST="$HOME/.local/share/gnome-shell/extensions/$EXTENSION_UUID"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "Installing $EXTENSION_UUID..."

# Create destination
mkdir -p "$DEST/schemas" "$DEST/scripts"

# Copy files
cp "$SCRIPT_DIR/metadata.json"       "$DEST/"
cp "$SCRIPT_DIR/extension.js"        "$DEST/"
cp "$SCRIPT_DIR/prefs.js"            "$DEST/"
cp "$SCRIPT_DIR/stylesheet.css"      "$DEST/"
cp "$SCRIPT_DIR/schemas/"*.xml       "$DEST/schemas/"
cp "$SCRIPT_DIR/scripts/"*.py        "$DEST/scripts/"
chmod +x "$DEST/scripts/claude_usage.py"
chmod +x "$DEST/scripts/chatgpt_usage.py"
chmod +x "$DEST/scripts/gemini_usage.py"

# Compile GSettings schema
glib-compile-schemas "$DEST/schemas/"

echo "Files installed to $DEST"
echo ""

# Try to enable via gnome-extensions CLI
if command -v gnome-extensions &>/dev/null; then
    if gnome-extensions enable "$EXTENSION_UUID" 2>/dev/null; then
        echo "Extension enabled."
        echo "Reload GNOME Shell: Alt+F2 → type 'r' → Enter  (Xorg only)"
        echo "On Wayland, log out and back in."
    else
        echo "Run to enable:"
        echo "  gnome-extensions enable $EXTENSION_UUID"
        echo "Then reload GNOME Shell (Xorg: Alt+F2 → r, Wayland: re-login)."
    fi
else
    echo "gnome-extensions not found. Enable manually in GNOME Extensions app."
fi
