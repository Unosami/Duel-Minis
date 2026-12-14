# Duel Minis

Tap a physical D&D mini (with an NFC sticker on its base) on an ACR122U USB NFC reader, and it shows up in Foundry VTT:
- **Actors** are placed as tokens on the active scene.
- **Items** go into the selected token's inventory.
- **Macros** run.

```
[mini + NFC sticker] → ACR122U → bridge (on the DM's PC) ──WebSocket──→ DM's browser running Foundry (module "duel-minis") → scene
```

The bridge runs on **the computer the reader is plugged into**, and that computer's browser connects to it. The Foundry server can run anywhere.

## Setup: Windows DM PC + separate Foundry host (recommended table setup)

**On the Foundry host:**
1. In Foundry's setup screen, go to **Add-on Modules → Install Module** and paste this into **Manifest URL**:
   `https://github.com/Unosami/Duel-Minis/releases/latest/download/module.json`
   (Or copy `foundry-module/duel-minis` into the host's Foundry `Data/modules` folder by hand.)
2. Enable **Duel Minis (NFC Miniatures)** in your world.

Note: when you copy over a newer version of the module later, **don't delete its `packs` folder**. That folder holds your Mini Library. Foundry's own **Update** button may replace the whole module folder, so copy `Data/modules/duel-minis/packs` somewhere safe before updating that way, and put it back afterwards if it is gone.

**On the DM PC (the reader plugs in here):**
1. Plug in the reader. Windows normally installs its driver by itself. If the reader isn't recognised, install the ACS driver: `Other software/ACS-Unified-MSI-Win-4320.zip` on the USB drive that came with the reader.
2. Copy this project folder to the PC (or `git clone` it), then double-click **`setup-windows.bat`**. The script:
   - installs Python 3.12 if needed (if it does, run the script a second time);
   - installs the bridge;
   - sets the bridge to start when you log in;
   - starts the bridge now, and prints this PC's name and IP.

   Running the script again restarts the bridge.
3. Open Foundry in your browser and log in as GM. Go to **Configure Settings → Duel Minis → Bridge address** and enter `ws://<this PC's name>:8765`, for example `ws://DM-PC:8765`. If the name doesn't connect, use this PC's IP instead: `ws://192.168.x.y:8765`. This setting is saved per computer.

Why not `127.0.0.1`? Chrome and Edge block a page opened at a network address (e.g. `http://192.168.1.10:30000`) from connecting to `127.0.0.1`. They allow it to connect to another address on the same local network.

If Windows Firewall asks about Python, allowing it on **Private networks** is fine. The bridge only reports which tag was tapped and writes stickers when Foundry asks it to.

## Setup: Linux (Foundry and reader on the same machine)

```bash
./setup-linux.sh
```

The script installs pcscd/libccid, blacklists the kernel `pn533` driver, installs the bridge as a systemd user service, and copies the module into Foundry. After changing the module's code, run `./deploy-module.sh` and reload Foundry (F5). The deploy script never touches the module's `packs/` folder, which holds the Mini Library. On Linux the bridge listens on localhost only. If you need it on the network, add `--host 0.0.0.0` to `~/.config/systemd/user/duel-minis-bridge.service`.

## Using it

- **New mini:** tap it. A dialog asks what it is: choose an actor, or drag in any Actor, Item or Macro from the sidebar or a compendium.
- **Known mini:** tap it.
  - An Actor's token appears at the centre of your view, in the nearest free square.
  - An Item goes to every selected token's actor. If no token is selected, a dialog asks which character gets it.
  - A Macro runs.
- **Already on the scene:** the default "smart" mode highlights a linked actor (such as a PC) instead of duplicating it, and adds another token for unlinked actors (monsters). You can change this in the module settings.
- **Manage minis** (Configure Settings → Duel Minis) lists every tag, including minis that only carry data on their sticker (marked with a memory-card icon). Those appear once they've been tapped in this world. Each row has these buttons:
  - ▶ use it now
  - ✎ **reassign** it (you can also drag an Actor, Item or Macro onto the row)
  - 🏷 **write** it to the sticker
  - 🗑 forget it

## Using minis across worlds

NFC stickers hold very little: 144 bytes on an NTAG213, 504 on an NTAG215, 888 on an NTAG216. A full character sheet is tens to hundreds of kilobytes, so the sheet can't go on the sticker. Instead:

1. Click 🏷 **Write to tag** in Manage minis and place the mini on the reader.
2. If the actor or item exists only in this world, choose **Save to library & write**. This copies it into the **Duel Minis Library** compendium, which lives inside the module and so is shared by every D&D 5e world on that Foundry server. The sticker then stores a short link to the library copy, roughly `dm1|Compendium.duel-minis.mini-library-actors.Actor.…|Thorin`.
3. In any other world with the module enabled, tap the mini. The library copy is imported automatically (only once; after that the imported copy is reused) and placed.
4. After a character levels up, click 🏷 again to refresh the library copy. The link on the sticker stays the same.

If the library isn't available (non-5e world, or you chose **Just write**), other worlds match by name instead: tapping "Thorin" uses any actor named Thorin.

**When the world and the sticker disagree:** a mini can have an assignment in this world and also something different written on its sticker. For example, your Dir'iq mini might be assigned to a goblin in this campaign. The first time you tap it, Foundry asks which one to use, and that choice is remembered for this world. Change it any time with ⇄ **switch** in Manage minis.

A world actor and its own library copy (or an imported copy of it) count as the same mini, so they don't trigger the question. Reassigning the mini, or writing a new sticker, clears the remembered choice. If the sticker is rewritten with something else, you're asked again.

## Troubleshooting

| Check | Command |
|---|---|
| Bridge log (Windows) | `%LOCALAPPDATA%\DuelMinis\bridge.log` |
| Bridge log (Linux, live) | `journalctl --user -fu duel-minis-bridge` |
| Restart the bridge | Windows: re-run `setup-windows.bat` · Linux: `systemctl --user restart duel-minis-bridge` |
| Print what's tapped (stop the bridge first) | `python bridge/duel_minis_bridge.py --print` |
| Is the reader seen? (Linux) | `pcsc_scan` |
| Test Foundry without the reader | F12 console: `game.modules.get("duel-minis").api.simulateTap("TEST01")` |
