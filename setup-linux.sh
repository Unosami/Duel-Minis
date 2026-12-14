#!/usr/bin/env bash
# One-time setup for the ACR122U NFC reader + Duel Minis bridge on Linux Mint / Ubuntu.
# Run from the project folder:  ./setup-linux.sh
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FOUNDRY_DATA="${FOUNDRY_DATA:-/mnt/Hadunkachud/FoundryVTTUserData/Data}"

echo "==> Installing PC/SC smart-card stack and Python libraries (needs sudo)"
# A broken third-party repo (e.g. an expired signing key) shouldn't stop us: everything we need is in Ubuntu's repos.
sudo apt-get update || echo "    (apt-get update reported errors from another repository; continuing anyway)"
sudo apt-get install -y pcscd libccid pcsc-tools python3-pyscard python3-websockets

echo "==> Blacklisting the kernel pn533 NFC driver (it grabs the ACR122U and blocks pcscd)"
sudo tee /etc/modprobe.d/blacklist-acr122u.conf >/dev/null <<'EOF'
# Let pcscd/libccid own the ACR122U instead of the kernel NFC stack.
blacklist pn533_usb
blacklist pn533
blacklist nfc
EOF
sudo modprobe -r pn533_usb pn533 nfc 2>/dev/null || true

echo "==> Enabling pcscd"
sudo systemctl enable --now pcscd.socket
sudo systemctl restart pcscd.service 2>/dev/null || true

echo "==> Installing the bridge as a user service (starts automatically when you log in)"
mkdir -p "$HOME/.config/systemd/user"
cat > "$HOME/.config/systemd/user/duel-minis-bridge.service" <<EOF
[Unit]
Description=Duel Minis NFC -> Foundry VTT bridge
After=default.target

[Service]
ExecStart=/usr/bin/python3 "$PROJECT_DIR/bridge/duel_minis_bridge.py"
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now duel-minis-bridge.service

echo "==> Copying the Foundry module into Foundry's Data/modules"
"$PROJECT_DIR/deploy-module.sh" "$FOUNDRY_DATA" || echo "    (skipped: set FOUNDRY_DATA=/path/to/Data and run ./deploy-module.sh)"

echo
echo "Done. If the reader isn't detected, unplug it and plug it back in once."
echo "Watch tag reads live with:  journalctl --user -fu duel-minis-bridge"
