# Duel Minis

Tap a physical D&D mini (with an NFC sticker on its base) on an ACR122U USB NFC reader, and it shows up in Foundry VTT:
- **Actors** are placed as tokens on the active scene.
- **Items** go into the selected token's inventory.
- **Macros** run.
- **Journal entries** (or single pages) open, and pop up for the players too.
- **Playlists** (or single tracks) start playing; tap again to stop.
- **Encounters** (dnd5e) are placed on the scene and added to combat.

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

Your Mini Library is kept in the module's `storage` folder (`Data/modules/duel-minis/storage`). Foundry's **Update** button leaves that folder alone, so the library survives updates. If you copy a newer version over by hand, **don't delete the `storage` folder**.

**Updating from 1.9.0 or older:** those versions kept the library in `packs/`, and Foundry's Update button deletes it. Before updating, copy `Data/modules/duel-minis/packs` somewhere safe. After the update, put its two folders (`mini-library-actors`, `mini-library-items`) into `Data/modules/duel-minis/storage/`, with Foundry on its setup screen (no world open).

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

The script installs pcscd/libccid, blacklists the kernel `pn533` driver, installs the bridge as a systemd user service, and copies the module into Foundry. After changing the module's code, run `./deploy-module.sh` and reload Foundry (F5). The deploy script never touches the module's `storage/` folder, which holds the Mini Library. If it finds a library in the old `packs/` location, it moves it to `storage/` once. On Linux the bridge listens on localhost only. If you need it on the network, add `--host 0.0.0.0` to `~/.config/systemd/user/duel-minis-bridge.service`.

## Using it

- **New mini:** tap it. A dialog asks what it is: choose an actor, journal entry or playlist, or drag in any Actor, Encounter, Item, Macro, Journal entry or page, or Playlist or track from the sidebar or a compendium.
- **Change a mini's setup:** hold **Shift** while tapping it. Its setup dialog opens (what it is, label, tap action, description) instead of the mini being used. This is the same dialog as ✎ in Manage minis. Foundry's browser window needs to be the active window for Shift to register.
- **Known mini:** tap it.
  - An Actor's token appears at the centre of your view, in the nearest free square.
  - An Item goes to every selected token's actor. If no token is selected, a dialog asks which character gets it.
  - A Macro runs.
  - A Journal entry opens on your screen and is shown to the players (Foundry's *Show Players*, so they see it even without permission). If you link a single page, it opens at that page. Turn off **Show pictures to players too** to keep journals to yourself as well.
  - A Playlist or track starts and stops any other music that's playing. Tapping it while it's playing stops it. A *Soundboard only* playlist starts from its first track. Compendium playlists are imported into the world the first time.
  - An **Encounter** (a dnd5e Encounter actor: create an actor of type *Encounter* and drag monsters into it) places all its creatures in free squares around the centre of your view. Quantity formulas such as `1d4` are rolled each time. The creatures are added to the current combat on that scene, or to a new one that also includes the player characters already on the scene. Their initiative is rolled. Click **Begin Combat** once the players have rolled. Tapping again adds another wave.
- **What a tap does** is up to you: **Configure Settings → Duel Minis → When a mini is tapped**. The choices are:
  - **Bring it into the game** (the default; see the next two points);
  - **Open its sheet** on the GM's screen;
  - **Show its picture**;
  - **Show its picture and description**. (Pictures and descriptions are for characters and items. Journals, music and macros always do their usual thing, except that **Open its sheet** opens a journal only for you.) Choose what it includes in **Configure Settings → Duel Minis → Picture and description → Choose what's shown**. You can also choose for a single mini in its assign/reassign dialog.
    - **Characters and monsters:** tick a whole category (public biography, appearance, characteristics, personality, GM-only biography). The *public biography* is an NPC's **Public** box, or a character's **Biography** with its secret blocks removed (just what players see on a limited character sheet). The *GM-only biography* adds an NPC's **Details** box, or the secret blocks of a character's Biography. Or open a category with ⌄ and pick single fields, e.g. only eyes and hair, or only flaws. By default it shows the public biography, appearance and characteristics.
    - **Items:** the same kind of checklist.
      - **Description:** the chat description (the default), the full description and/or the unidentified description. An empty chat description falls back to the unidentified description for unidentified items, otherwise the full one.
      - **Details:** type, rarity, attunement, properties, damage, armor class, range, weight, price and uses. They appear beside the picture.
      - **Reveal unidentified items:** off by default. While it's off, unidentified items show their unidentified name and only the details dnd5e shows players (type and weight). The full description stays hidden.

  Pictures pop up for the players as well, unless you turn off **Show pictures to players too**. You can give a single mini its own tap action in its assign/reassign dialog (**When tapped**), and its own **Description shows** choices. For example, NPC minis can show a portrait while monster minis place tokens.
- **Several things at once:** in a mini's setup (Shift+tap, or ✎), drag anything into **Also on tap**. For example, the big boss mini can show the boss's picture, ready the boss encounter and start the boss music with one tap. They happen in order after the mini's own tap action, and each does what it would do on its own mini. The exception is attached music: tapping again leaves it playing instead of stopping it. An attached encounter does add another wave every tap. Attachments belong to this world; they aren't written to the sticker.
- **Already on the scene:** the default "smart" mode highlights a linked actor (such as a PC) instead of duplicating it, and adds another token for unlinked actors (monsters). You can change this in the module settings.
- **Manage minis** (Configure Settings → Duel Minis) lists every tag, including minis that only carry data on their sticker (marked with a memory-card icon). Those appear once they've been tapped in this world. Each row has these buttons:
  - ▶ do what a tap does, now
  - ✎ **reassign** it (you can also drag an Actor, Encounter, Item, Macro, Journal or Playlist onto the row)
  - 🏷 **write** it to the sticker
  - 🗑 forget it

## Using minis across worlds

NFC stickers hold very little: 144 bytes on an NTAG213, 504 on an NTAG215, 888 on an NTAG216. A full character sheet is tens to hundreds of kilobytes, so the sheet can't go on the sticker. Instead:

1. Click 🏷 **Write to tag** in Manage minis and place the mini on the reader.
2. If the actor or item exists only in this world, choose **Save to library & write**. This copies it into the **Duel Minis Library** compendium, which lives inside the module and so is shared by every D&D 5e world on that Foundry server. The sticker then stores a short link to the library copy, roughly `dm1|Compendium.duel-minis.mini-library-actors.Actor.…|Thorin`.
3. In any other world with the module enabled, tap the mini. The library copy is imported automatically (only once; after that the imported copy is reused) and placed.
4. After a character levels up, click 🏷 again to refresh the library copy. The link on the sticker stays the same.

If the library isn't available (non-5e world, or you chose **Just write**), other worlds match by name instead: tapping "Thorin" uses any actor named Thorin. Journals, journal pages, playlists, tracks and macros always match by name in other worlds.

An Encounter's library copy still points at its creatures. Creatures from a compendium come along to other worlds; creatures that exist only in this world are left out there.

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
| A tap does nothing | Open the browser console (F12): every tap Foundry receives is logged as `duel-minis | tap: …`. If it isn't there, check the bridge log for `Tag detected`. Taps made while Foundry is still loading are held for 15 seconds and delivered once it connects. On Windows, re-run `setup-windows.bat` and answer **Y** to turning off the smart-card driver search. |
| The reader beeps, or doesn't | The bridge turns off the reader's own beep and beeps once it has actually read the mini (twice after writing a sticker). No beep means the bridge didn't read it: hold the mini still on the reader a little longer. The first tap after plugging the reader in still beeps the old way. To get the reader's own beep back, start the bridge with `--hardware-beep`. |
| Test Foundry without the reader | F12 console: `game.modules.get("duel-minis").api.simulateTap("TEST01")` |
