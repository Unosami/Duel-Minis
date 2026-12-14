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
   - starts the bridge now.

   Running the script again restarts the bridge.
3. On this PC, open Foundry in your browser and log in as GM. Duel Minis looks for the reader by itself. If it can't find it, you'll get a message. Then:
   - go to **Configure Settings → Duel Minis → Manage minis** and click **Find my reader**;
   - a small window opens; click **Connect**;
   - it says **Connected!** This computer remembers the reader from then on.

   If your browser blocks the pop-up, allow pop-ups for your Foundry site and click **Find my reader** again.

<details><summary>Why is "Find my reader" needed?</summary>

When Foundry is opened at a network address (e.g. `http://192.168.1.10:30000`), Chrome and Edge won't let the page connect to `127.0.0.1`, so the module has to use this PC's network name or IP instead. The bridge serves a small page at `http://localhost:8766` that tells Foundry those addresses. Foundry tests each one and saves the first that works in the **Reader computer** setting. You can also type this PC's name (e.g. `DM-PC`) into that setting yourself.
</details>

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
- **What a tap does** is up to you: **Configure Settings → Duel Minis → When a mini is tapped**. The choices are:
  - **Bring it into the game** (the default; see the next two points);
  - **Open its sheet** on the GM's screen;
  - **Show its picture**;
  - **Show its picture and description**. Choose what it includes in **Configure Settings → Duel Minis → Picture and description → Choose what's shown**. You can also choose for a single mini in its assign/reassign dialog.
    - **Characters and monsters:** tick a whole category (public biography, appearance, characteristics, personality, GM-only biography). The *public biography* is an NPC's **Public** box, or a character's **Biography** with its secret blocks removed (just what players see on a limited character sheet). The *GM-only biography* adds an NPC's **Details** box, or the secret blocks of a character's Biography. Or open a category with ⌄ and pick single fields, e.g. only eyes and hair, or only flaws. By default it shows the public biography, appearance and characteristics.
    - **Items:** **Chat description** (the default) uses the chat description. If that's empty, it falls back to the unidentified description for unidentified items, otherwise the full description. You can also pick the full or unidentified description. Unidentified items show their unidentified name unless that mini is set to the full description.

  Pictures pop up for the players as well, unless you turn off **Show pictures to players too**. You can give a single mini its own tap action in its assign/reassign dialog (**When tapped**), and its own **Description shows** choices. For example, NPC minis can show a portrait while monster minis place tokens.
- **Already on the scene:** the default "smart" mode highlights a linked actor (such as a PC) instead of duplicating it, and adds another token for unlinked actors (monsters). You can change this in the module settings.
- **Manage minis** (Configure Settings → Duel Minis) lists every tag, including minis that only carry data on their sticker (marked with a memory-card icon). Those appear once they've been tapped in this world. Each row has these buttons:
  - ▶ do what a tap does, now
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
| Foundry can't find the reader | Manage minis → **Find my reader**. If the window that opens can't load, the bridge isn't running on that computer. |
| Test Foundry without the reader | F12 console: `game.modules.get("duel-minis").api.simulateTap("TEST01")` |
