/**
 * Duel Minis — tap a physical mini (with an NFC sticker) on the reader to bring it into Foundry.
 *
 * The bridge (bridge/duel_minis_bridge.py) runs on the computer the reader is plugged into and sends tag
 * events over a WebSocket. Only GM clients connect. A tag resolves to a Document in this order:
 *   1. this world's assignment for the tag's UID (world setting)
 *   2. a reference written onto the tag itself ("dm1|<uuid>|<name>"), which works across worlds
 *   3. otherwise the GM is asked to assign it.
 * Actors are placed as tokens, Items are given to the selected token's actor, Macros are run, Journal entries (or
 * pages) are opened and shown to players, Playlists (or tracks) start/stop, and dnd5e Encounters are placed and put
 * into combat.
 */
const MODULE_ID = "duel-minis";
const TAG_PREFIX = "dm1|";
const TAG_TEXT_MAX = 130; // bytes; keeps the NDEF message within a 144-byte NTAG213
const SUPPORTED = ["Actor", "Item", "Macro", "JournalEntry", "JournalEntryPage", "Playlist", "PlaylistSound"];
const LIBRARY = { Actor: `${MODULE_ID}.mini-library-actors`, Item: `${MODULE_ID}.mini-library-items` };
const TYPE_ICONS = {
  Actor: "fa-solid fa-user", Item: "fa-solid fa-suitcase", Macro: "fa-solid fa-code",
  JournalEntry: "fa-solid fa-book-open", JournalEntryPage: "fa-solid fa-file-lines",
  Playlist: "fa-solid fa-music", PlaylistSound: "fa-solid fa-music", Encounter: "fa-solid fa-skull"
};
const TYPE_LABELS = {
  Actor: "Actor", Item: "Item", Macro: "Macro", JournalEntry: "Journal entry", JournalEntryPage: "Journal page",
  Playlist: "Playlist", PlaylistSound: "Music track", Encounter: "Encounter"
};
/** Pictures for documents that don't have one of their own. */
const TYPE_IMAGES = {
  JournalEntry: "icons/svg/book.svg", JournalEntryPage: "icons/svg/book.svg",
  Playlist: "icons/svg/sound.svg", PlaylistSound: "icons/svg/sound.svg"
};
/** A dnd5e encounter: its own actor type since dnd5e 5, a group of type "encounter" before that. */
const isEncounter = doc => doc?.documentName === "Actor"
  && (doc.type === "encounter" || (doc.type === "group" && doc.system?.type?.value === "encounter"));
/** "Actor", "Item", …, or "Encounter" for a dnd5e encounter. */
const kindOf = doc => (isEncounter(doc) ? "Encounter" : doc?.documentName ?? "");
const docImg = doc => doc?.img || TYPE_IMAGES[doc?.documentName] || "icons/svg/mystery-man.svg";
/** Tap actions that only make sense for these types; anything else falls back to "use". */
const PICTURE_TYPES = ["Actor", "Item"];
const DEFAULT_PORT = 8765;
/** What a "picture and description" tap can show about a character, by category. `def`: on by default. */
const DESCRIBE = {
  bio: { label: "Public biography", def: true, fields: { bio: "Public biography" } },
  appearance: { label: "Appearance", def: true, fields: { appearance: "Appearance" } },
  looks: {
    label: "Characteristics", def: true, fields: {
      size: "Size", species: "Species / creature type", gender: "Gender", age: "Age", height: "Height",
      weight: "Weight", eyes: "Eyes", hair: "Hair", skin: "Skin"
    }
  },
  personality: {
    label: "Personality", def: false, fields: {
      trait: "Personality traits", ideal: "Ideals", bond: "Bonds", flaw: "Flaws", alignment: "Alignment", faith: "Faith"
    }
  },
  secret: {
    label: "GM-only biography (NPC Details box; secret blocks in a character's Biography: spoilers!)", def: false,
    fields: { secret: "GM-only biography" }
  }
};
/** What a "picture and description" tap can show about an item, by category. `def`: on by default (true = all). */
const ITEM_DESCRIBE = {
  text: {
    label: "Description", def: ["chat"], fields: {
      chat: "Chat description (if empty: the unidentified description for unidentified items, otherwise the full one)",
      full: "Full description",
      unidentified: "Unidentified description (unidentified items only)"
    }
  },
  details: {
    label: "Details", def: ["type", "rarity", "attunement", "properties", "damage", "armor", "range"], fields: {
      type: "Type", rarity: "Rarity", attunement: "Attunement", properties: "Properties", damage: "Damage",
      armor: "Armor class", range: "Range", weight: "Weight", price: "Price", uses: "Uses / charges"
    }
  },
  reveal: {
    label: "Reveal unidentified items (real name, full description, rarity, attunement, properties, damage, price, uses: spoilers!)",
    def: false, fields: { reveal: "Reveal unidentified items" }
  }
};
const fieldsOf = config => Object.values(config).flatMap(c => Object.keys(c.fields));
const defaultsOf = config => Object.values(config).flatMap(c => c.def === true ? Object.keys(c.fields) : Array.isArray(c.def) ? c.def : []);
const ALL_FIELDS = fieldsOf(DESCRIBE);
const ALL_ITEM_FIELDS = fieldsOf(ITEM_DESCRIBE);
/** Items set up before 1.8 stored one description source; turn it into fields. */
function legacyItemFields(source) {
  const details = ITEM_DESCRIBE.details.def;
  if (source === "full") return ["full", ...details, "reveal"];
  if (source === "unidentified") return ["unidentified", ...details];
  return ["chat", ...details];
}
const SOCKET = `module.${MODULE_ID}`;
/** What tapping a mini can do. "use" is the classic behaviour: place / give / run. */
const TAP_ACTIONS = {
  use: { label: "Bring it into the game (place token, give item, run macro, show journal, play music, start encounter)", icon: "fa-solid fa-play" },
  sheet: { label: "Open its sheet (on my screen)", icon: "fa-solid fa-book-open" },
  image: { label: "Show its picture (characters and items)", icon: "fa-solid fa-image" },
  card: { label: "Show its picture and description (characters and items)", icon: "fa-solid fa-id-card" }
};
const { DialogV2, ApplicationV2 } = foundry.applications.api;
const TextEditorImpl = () => foundry.applications.ux.TextEditor.implementation;

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const notify = (level, msg) => ui.notifications[level](`Duel Minis: ${msg}`);

/* -------------------------------------------- */
/*  Settings & bindings                         */
/* -------------------------------------------- */

function registerSettings() {
  game.settings.register(MODULE_ID, "bindings", {
    scope: "world", config: false, type: Object, default: {},
    onChange: () => BindingsManager.instance?.render()
  });
  game.settings.registerMenu(MODULE_ID, "manager", {
    name: "NFC minis", label: "Manage minis", icon: "fa-solid fa-chess-knight",
    hint: "See which NFC tags are assigned to what, reassign them, and write them for use in other worlds.",
    type: BindingsManager, restricted: true
  });
  game.settings.register(MODULE_ID, "tapAction", {
    name: "When a mini is tapped",
    hint: "What tapping a mini does. You can choose differently for a single mini when you assign or reassign it (Manage minis).",
    scope: "world", config: true, type: String, default: "use",
    choices: Object.fromEntries(Object.entries(TAP_ACTIONS).map(([k, v]) => [k, v.label]))
  });
  game.settings.register(MODULE_ID, "shareWithPlayers", {
    name: "Show pictures to players too",
    hint: "When a tap shows a picture (and description), it pops up for everyone. Turn off to see it only yourself.",
    scope: "world", config: true, type: Boolean, default: true
  });
  game.settings.register(MODULE_ID, "description", {
    scope: "world", config: false, type: Object,
    default: { fields: defaultsOf(DESCRIBE), itemFields: defaultsOf(ITEM_DESCRIBE) }
  });
  game.settings.registerMenu(MODULE_ID, "descriptionMenu", {
    name: "Picture and description", label: "Choose what's shown", icon: "fa-solid fa-id-card",
    hint: "What a \"picture and description\" tap shows about characters, monsters and items. Each mini can choose differently in its assign/reassign dialog.",
    type: DescriptionSettings, restricted: true
  });
  game.settings.register(MODULE_ID, "targetScene", {
    name: "Place tokens on",
    scope: "world", config: true, type: String, default: "active",
    choices: { active: "The active scene (what players see)", viewed: "The scene I'm currently viewing" }
  });
  game.settings.register(MODULE_ID, "existingBehavior", {
    name: "When the mini is already on the scene",
    hint: "Smart: player characters and other linked actors are highlighted instead of duplicated; monsters (unlinked) get another token.",
    scope: "world", config: true, type: String, default: "smart",
    choices: {
      smart: "Smart (highlight linked, add unlinked)",
      add: "Always add another token",
      highlight: "Highlight the existing token",
      toggle: "Remove it (tap again to take it off the scene)"
    }
  });
  game.settings.register(MODULE_ID, "hidden", {
    name: "Place tokens hidden",
    hint: "Hidden tokens are only visible to the GM until revealed.",
    scope: "world", config: true, type: Boolean, default: false
  });
  game.settings.register(MODULE_ID, "bridgeUrl", {
    name: "Reader computer (usually leave blank)",
    hint: "Leave blank and Duel Minis finds the reader by itself. If it can't, click \"Find my reader\" in Manage minis. "
      + "Only type something here if asked to: the name the reader computer's setup window showed, e.g. DM-PC.",
    scope: "client", config: true, type: String, default: "",
    onChange: () => Bridge.reconnect()
  });
  game.settings.register(MODULE_ID, "everConnected", { scope: "client", config: false, type: Boolean, default: false });
  game.settings.register(MODULE_ID, "enabled", {
    name: "Listen for NFC taps on this client",
    hint: "Only GM clients listen. Turn off on GM computers that don't have the reader plugged in.",
    scope: "client", config: true, type: Boolean, default: true,
    onChange: () => Bridge.reconnect()
  });
}

const Bindings = {
  all() {
    const all = foundry.utils.deepClone(game.settings.get(MODULE_ID, "bindings") ?? {});
    for (const b of Object.values(all)) if (b.actorUuid && !b.uuid) b.uuid = b.actorUuid; // v1.0 format
    return all;
  },
  get(uid) { return this.all()[uid] ?? null; },
  async set(uid, data) {
    const all = this.all();
    all[uid] = { ...all[uid], ...data };
    delete all[uid].actorUuid;
    await game.settings.set(MODULE_ID, "bindings", all);
  },
  async remove(uid) {
    const all = this.all();
    delete all[uid];
    await game.settings.set(MODULE_ID, "bindings", all);
  }
};

/* -------------------------------------------- */
/*  Bridge connection                           */
/* -------------------------------------------- */

/** Turn whatever the GM typed ("DM-PC", "192.168.1.5", "ws://DM-PC:8765") into a ws:// address. */
function normalizeBridgeUrl(value) {
  let v = String(value ?? "").trim();
  if (!v) return null;
  if (/^wss?:\/\//i.test(v)) return v;
  v = v.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  return /:\d+$/.test(v) ? `ws://${v}` : `ws://${v}:${DEFAULT_PORT}`;
}

/** Addresses to try, in order: what's configured, then the usual places the bridge lives. */
function bridgeCandidates() {
  const configured = normalizeBridgeUrl(game.settings.get(MODULE_ID, "bridgeUrl"));
  const port = configured ? (new URL(configured).port || DEFAULT_PORT) : DEFAULT_PORT;
  const urls = [configured, `ws://127.0.0.1:${port}`, `ws://localhost:${port}`];
  if (!["localhost", "127.0.0.1", "[::1]", ""].includes(location.hostname)) urls.push(`ws://${location.hostname}:${port}`);
  return [...new Set(urls.filter(Boolean))];
}

/** Can a bridge be reached at this address? Resolves true once it says hello. */
function probeBridge(url, timeoutMs = 4000) {
  return new Promise(resolve => {
    let ws;
    try { ws = new WebSocket(url); } catch { return resolve(false); }
    const finish = ok => { clearTimeout(timer); try { ws.close(); } catch {} resolve(ok); };
    const timer = setTimeout(() => finish(false), timeoutMs);
    ws.addEventListener("message", ev => {
      try { if (JSON.parse(ev.data)?.type === "status") finish(true); } catch {}
    });
    ws.addEventListener("error", () => finish(false));
    ws.addEventListener("close", () => finish(false));
  });
}

/* "Find my reader": open the bridge's pairing page on this computer; it sends back the addresses it can be reached at. */
function pairPageUrl() {
  const configured = normalizeBridgeUrl(game.settings.get(MODULE_ID, "bridgeUrl"));
  const port = Number(configured ? (new URL(configured).port || DEFAULT_PORT) : DEFAULT_PORT) + 1;
  return `http://localhost:${port}/?from=${encodeURIComponent(location.origin)}`;
}

function findReader() {
  const win = window.open(pairPageUrl(), "duel-minis-pair", "width=480,height=380");
  if (!win) return notify("warn", "your browser blocked the pop-up window. Allow pop-ups for this site and try again.");
  notify("info", "click Connect in the window that opened. If it says it can't connect, the bridge isn't running on this computer.");
}

async function onPairMessage(event) {
  if (event.data?.type !== "duel-minis-pair" || !game.user.isGM) return;
  let host;
  try { host = new URL(event.origin).hostname; } catch { return; }
  if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) return; // the pairing page is only ever served locally
  const addresses = (Array.isArray(event.data.addresses) ? event.data.addresses : [])
    .filter(a => typeof a === "string" && /^wss?:\/\//i.test(a)).slice(0, 12);
  const results = await Promise.all(addresses.map(a => probeBridge(a)));
  const url = addresses[results.indexOf(true)] ?? null;
  event.source?.postMessage({ type: "duel-minis-paired", ok: !!url, url }, event.origin);
  if (!url) return notify("error", "found the bridge, but this Foundry page can't connect to it. See the Troubleshooting section of the README.");
  await game.settings.set(MODULE_ID, "bridgeUrl", url.replace(new RegExp(`^ws://|:${DEFAULT_PORT}$`, "g"), ""));
  notify("info", "reader found. This computer will connect to it automatically from now on.");
}

const Bridge = {
  socket: null,
  connected: false,
  reader: null,
  url: null,
  attempt: 0,
  retryMs: 1000,
  timer: null,
  warnedOffline: false,
  requests: new Map(),

  shouldConnect() {
    return game.user.isGM && game.settings.get(MODULE_ID, "enabled");
  },

  connect() {
    clearTimeout(this.timer);
    if (!this.shouldConnect()) return;
    const candidates = bridgeCandidates();
    const url = candidates[this.attempt % candidates.length];
    let ws;
    try { ws = new WebSocket(url); }
    catch (err) { console.warn(`${MODULE_ID} | Bad bridge address ${url}`, err); return this.retry(candidates, false); }
    this.socket = ws;

    ws.addEventListener("open", () => {
      this.connected = true;
      this.url = url;
      this.retryMs = 1000;
      this.warnedOffline = false;
      console.log(`${MODULE_ID} | Connected to NFC bridge at ${url}`);
      if (!game.settings.get(MODULE_ID, "everConnected")) game.settings.set(MODULE_ID, "everConnected", true);
      BindingsManager.instance?.render();
    });
    ws.addEventListener("message", ev => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === "status") {
        const had = this.reader;
        this.reader = msg.reader;
        if (msg.reader && !had) notify("info", `NFC reader ready (${msg.reader}).`);
        else if (!msg.reader && had) notify("warn", "NFC reader disconnected.");
        BindingsManager.instance?.render();
      }
      else if (msg.type === "tag" && msg.uid) {
        console.log(`${MODULE_ID} | tap: ${msg.uid}${msg.text ? ` (sticker: ${msg.text})` : msg.textRead === false ? " (sticker not read)" : ""}`);
        onTag(msg.uid, msg.text, msg.textRead !== false);
      }
      else if (msg.type === "writeResult") this.requests.get(msg.id)?.(msg);
    });
    ws.addEventListener("close", () => {
      if (this.socket !== ws) return; // superseded by a reconnect
      const wasConnected = this.connected;
      this.connected = false;
      this.reader = null;
      this.socket = null;
      BindingsManager.instance?.render();
      if (wasConnected) notify("warn", "lost connection to the NFC bridge. Retrying…");
      this.retry(candidates, wasConnected);
    });
  },

  /** Try the next address straight away; after a full round of failures, wait (longer each time). */
  retry(candidates, wasConnected) {
    if (!this.shouldConnect()) return;
    if (wasConnected) return this.timer = setTimeout(() => this.connect(), this.retryMs); // same address first
    this.attempt = (this.attempt + 1) % candidates.length;
    if (this.attempt !== 0) return this.timer = setTimeout(() => this.connect(), 50);
    if (!this.warnedOffline) {
      this.warnedOffline = true;
      console.warn(`${MODULE_ID} | NFC bridge not found (tried ${candidates.join(", ")}). Retrying in the background.`);
      if (!game.settings.get(MODULE_ID, "everConnected")) notify("warn", "can't find the NFC reader on this computer yet. "
        + "Open Configure Settings → Duel Minis → Manage minis and click \"Find my reader\". "
        + "(No reader on this computer? Turn off \"Listen for NFC taps\" in the module settings.)");
    }
    this.timer = setTimeout(() => this.connect(), this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, 5000);
  },

  /** Coming back to this tab: if the bridge isn't connected, try again now rather than at the next scheduled retry. */
  wake() {
    if (this.connected || !this.shouldConnect() || this.socket?.readyState === WebSocket.CONNECTING) return;
    this.reconnect();
  },

  reconnect() {
    clearTimeout(this.timer);
    const old = this.socket;
    this.socket = null;
    this.connected = false;
    this.reader = null;
    this.attempt = 0;
    old?.close();
    this.retryMs = 1000;
    this.connect();
    BindingsManager.instance?.render();
  },

  /** Ask the bridge to write text to a tag; resolves with the bridge's writeResult message. */
  write({ uid = null, text = null, timeout = 20 }) {
    if (!this.connected) return Promise.resolve({ ok: false, error: "not connected to the NFC bridge" });
    const id = foundry.utils.randomID();
    return new Promise(resolve => {
      const timer = setTimeout(() => finish({ ok: false, error: "no answer from the bridge" }), (timeout + 5) * 1000);
      const finish = msg => { clearTimeout(timer); this.requests.delete(id); resolve(msg); };
      this.requests.set(id, finish);
      this.socket.send(JSON.stringify({ type: "write", id, uid, text, timeout }));
    });
  }
};

/* -------------------------------------------- */
/*  Tap handling                                */
/* -------------------------------------------- */

let busy = false; // ignore taps while a dialog, placement or tag write is in progress

/* Shift held while tapping → open that mini's setup instead of using it. */
let shiftHeld = false;
for (const type of ["keydown", "keyup"]) window.addEventListener(type, e => { shiftHeld = e.shiftKey; }, true);
window.addEventListener("blur", () => { shiftHeld = false; });
const isShiftHeld = () => shiftHeld || !!game.keyboard?.isModifierActive?.("Shift");

/** `textRead` false: the mini left the reader before its sticker data could be read (its UID is still known). */
async function onTag(uid, text, textRead = true) {
  if (busy === "write") return; // the mini is on the reader to be written
  if (busy) {
    console.log(`${MODULE_ID} | tap ignored: a Duel Minis dialog or action is still in progress`);
    return notify("warn", "finish the open Duel Minis window first, then tap again.");
  }
  busy = true;
  try {
    if (isShiftHeld()) {
      console.log(`${MODULE_ID} | Shift held: opening the setup for ${uid}`);
      if (textRead) await rememberTagRef(uid, parseTagText(text));
      return await setupMini(uid);
    }
    const doc = await resolveTag(uid, text, textRead);
    if (doc) await tapMini(doc, Bindings.get(uid));
  } catch (err) {
    console.error(`${MODULE_ID} |`, err);
    notify("error", err.message);
  } finally {
    busy = false;
  }
}

function parseTagText(text) {
  if (!text?.startsWith(TAG_PREFIX)) return null;
  const [uuid, ...name] = text.slice(TAG_PREFIX.length).split("|");
  return { uuid, name: name.join("|") };
}

/** Resolve a reference written on a tag: by uuid, or (in another world) by name and type. */
async function resolveTagRef(ref) {
  if (!ref) return null;
  let doc = null;
  try { doc = await fromUuid(ref.uuid); } catch { /* pack missing in this world */ }
  if (!doc && ref.name) {
    const type = foundry.utils.parseUuid(ref.uuid)?.type;
    const embedded = { JournalEntryPage: [game.journal, "pages"], PlaylistSound: [game.playlists, "sounds"] }[type];
    if (embedded) {
      const [parents, field] = embedded;
      doc = parents.contents.flatMap(p => p[field].contents).find(d => d.name === ref.name) ?? null;
    } else {
      const collection = { Actor: game.actors, Item: game.items, Macro: game.macros, JournalEntry: game.journal, Playlist: game.playlists }[type];
      doc = collection?.getName(ref.name) ?? null;
    }
  }
  return doc;
}

/** What a saved entry currently stands for: {doc, source: "world"|"tag", worldDoc, tagDoc}. */
async function effectiveDoc(b) {
  const worldDoc = b?.uuid ? await fromUuid(b.uuid).catch(() => null) : null;
  const tagUuid = b?.choice?.use === "tag" ? b.choice.tagUuid : b?.tag?.uuid;
  const tagName = b?.choice?.use === "tag" ? b.choice.tagName : b?.tag?.name;
  const tagDoc = tagUuid ? await resolveTagRef({ uuid: tagUuid, name: tagName }) : null;
  if (worldDoc && tagDoc && b.choice?.use === "tag") return { doc: tagDoc, source: "tag", worldDoc, tagDoc };
  if (worldDoc) return { doc: worldDoc, source: "world", worldDoc, tagDoc };
  return { doc: tagDoc, source: tagDoc ? "tag" : null, worldDoc, tagDoc };
}

/** Choice to store when the GM explicitly assigns something in this world to a sticker that carries data. */
function explicitChoice(b, uuid) {
  if (uuid === b?.uuid) return b.choice ?? null;
  return b?.tag ? { use: "world", tagUuid: b.tag.uuid, tagName: b.tag.name } : null;
}

/** Do the world assignment and the sticker refer to the same mini (e.g. a world actor and its library copy)? */
function sameMini(binding, worldDoc, ref, tagDoc) {
  if (worldDoc.uuid === tagDoc.uuid) return true;
  const mine = new Set([binding.uuid, binding.written, worldDoc.uuid, worldDoc._stats?.compendiumSource,
    worldDoc.getFlag?.(MODULE_ID, "sourceUuid")].filter(Boolean));
  return [ref.uuid, tagDoc.uuid, tagDoc._stats?.compendiumSource, tagDoc.getFlag?.(MODULE_ID, "sourceUuid")]
    .some(u => u && mine.has(u));
}

/** The world assignment and the sticker disagree: ask which this mini should be here. Returns "world" | "tag" | null. */
async function promptChoice(binding, worldDoc, tagDoc) {
  const card = (doc, what) => `<div class="dm-choice"><img src="${esc(docImg(doc))}" width="48" height="48">
    <div><b>${esc(doc.name)}</b><br><small>${what} · ${TYPE_LABELS[kindOf(doc)]}${doc.pack ? " (compendium)" : ""}</small></div></div>`;
  return DialogV2.wait({
    window: { title: "Which mini is this?", icon: "fa-solid fa-right-left" },
    classes: ["duel-minis-assign"],
    position: { width: 460 },
    content: `<p>This mini${binding.label ? ` (<b>${esc(binding.label)}</b>)` : ""} means two different things:</p>
      ${card(worldDoc, "assigned in this world")}${card(tagDoc, "written on the sticker")}
      <p class="hint">Your choice is remembered for this world. Change it any time in Manage minis.</p>`,
    buttons: [
      { action: "world", label: `Use ${worldDoc.name}`, icon: "fa-solid fa-globe", default: true },
      { action: "tag", label: `Use ${tagDoc.name}`, icon: "fa-solid fa-tag" }
    ]
  });
}

/** Note what the sticker carries, so the mini is listed in Manage minis. */
async function rememberTagRef(uid, ref) {
  const binding = Bindings.get(uid);
  if (ref && (binding?.tag?.uuid !== ref.uuid || binding?.tag?.name !== ref.name)) {
    await Bindings.set(uid, { tag: { uuid: ref.uuid, name: ref.name } });
  }
}

/** Open a mini's setup (what it is, label, tap action, description, what else happens) and save the answer. */
async function setupMini(uid) {
  const b = Bindings.get(uid);
  const { doc } = await effectiveDoc(b);
  const picked = await promptAssign(uid, {
    label: b?.label || b?.tag?.name || "", currentUuid: b?.uuid ?? doc?.uuid, action: b?.action,
    fields: b?.fields ?? (b?.sections ? fieldsFor(b) : null), itemFields: hasOwnItemFields(b) ? itemFieldsFor(b) : null,
    extras: b?.extras ?? [], title: b ? "Set up mini" : "New mini detected"
  });
  if (!picked) return;
  const same = picked.uuid === b?.uuid;
  await Bindings.set(uid, { ...picked, written: same ? b.written : null, choice: explicitChoice(b, picked.uuid) });
  notify("info", `saved the setup for ${picked.label || (await fromUuid(picked.uuid))?.name || "this mini"}.`);
}

async function resolveTag(uid, text, textRead = true) {
  // Sticker not read this time: go by what it said last time.
  const remembered = Bindings.get(uid)?.tag;
  const ref = textRead ? parseTagText(text) : (remembered ? { uuid: remembered.uuid, name: remembered.name } : null);
  if (textRead) await rememberTagRef(uid, ref);
  let binding = Bindings.get(uid);
  let worldDoc = null;
  if (binding?.uuid) {
    worldDoc = await fromUuid(binding.uuid).catch(() => null);
    if (!worldDoc) notify("warn", `the document assigned to "${binding.label || uid}" no longer exists.`);
  }
  const tagDoc = await resolveTagRef(ref);

  // Both exist and disagree: use the remembered choice for this sticker's contents, or ask.
  if (worldDoc && tagDoc && !sameMini(binding, worldDoc, ref, tagDoc)) {
    let use = binding.choice?.tagUuid === ref.uuid ? binding.choice.use : null;
    if (!use) {
      use = await promptChoice(binding, worldDoc, tagDoc);
      if (!use) return null;
      await Bindings.set(uid, { choice: { use, tagUuid: ref.uuid, tagName: ref.name || tagDoc.name } });
    }
    return use === "tag" ? tagDoc : worldDoc;
  }
  if (worldDoc) return worldDoc;
  if (tagDoc) return tagDoc;
  if (!textRead && !binding?.uuid) {
    notify("warn", "the mini left the reader before its sticker could be read. Hold it on the reader a moment longer and tap again.");
    return null;
  }
  if (ref) notify("warn", `this mini says it's "${ref.name || ref.uuid}", but that isn't available in this world. Pick something for it.`);

  // Nothing usable: ask.
  const picked = await promptAssign(uid, { label: binding?.label || ref?.name || "" });
  if (!picked) return null;
  await Bindings.set(uid, picked);
  const doc = await fromUuid(picked.uuid);
  notify("info", `mini assigned to ${doc.name}.`);
  return doc;
}

/** What tapping this mini does: its own choice, or the world default. */
function tapActionFor(action) {
  return TAP_ACTIONS[action] ? action : game.settings.get(MODULE_ID, "tapAction");
}

/** A tap: do what the mini is set to do, then everything attached to it ("Also on tap"). */
async function tapMini(doc, binding) {
  await tapDocument(doc, binding);
  for (const uuid of binding?.extras ?? []) {
    const extra = await fromUuid(uuid).catch(() => null);
    if (!extra) {
      notify("warn", `something attached to "${binding.label || doc.name}" no longer exists. Remove it in the mini's setup.`);
      continue;
    }
    try {
      // Attached music keeps playing when the mini is tapped again (e.g. to show the boss's picture once more).
      if (["Playlist", "PlaylistSound"].includes(extra.documentName)) await toggleMusic(extra, { toggle: false });
      else await useDocument(extra);
    } catch (err) {
      console.error(`${MODULE_ID} |`, err);
      notify("error", `${extra.name}: ${err.message}`);
    }
  }
}

/** Do whatever a tap on this mini is set to do. `binding` carries the mini's own choices (may be null). */
async function tapDocument(doc, binding) {
  let action = tapActionFor(binding?.action);
  if (["image", "card"].includes(action) && !PICTURE_TYPES.includes(doc.documentName)) action = "use";
  switch (action) {
    case "sheet": return doc.documentName === "JournalEntryPage" ? openJournal(doc) : doc.sheet?.render(true);
    case "image": return showMini(doc, { withText: false });
    case "card": return showMini(doc, { withText: true, binding });
    default: return useDocument(doc);
  }
}

/** Do the thing a tapped mini means: place an Actor (or run an Encounter), give an Item, run a Macro, show a Journal, play music. */
async function useDocument(doc) {
  switch (doc.documentName) {
    case "Actor": return isEncounter(doc) ? runEncounter(doc) : placeActor(await worldCopy(doc));
    case "Item": return giveItem(doc);
    case "Macro": return doc.execute();
    case "JournalEntry":
    case "JournalEntryPage": return showJournal(doc);
    case "Playlist":
    case "PlaylistSound": return toggleMusic(doc);
    default: notify("warn", `don't know what to do with a ${doc.documentName}.`);
  }
}

/** Compendium Actors and Playlists can't be used directly: reuse an earlier import, or import it now. */
async function worldCopy(doc) {
  if (!doc.pack) return doc;
  const collection = game.collections.get(doc.documentName);
  const existing = collection.find(d => d._stats?.compendiumSource === doc.uuid);
  if (existing) return existing;
  const imported = await collection.importFromCompendium(doc.compendium, doc.id);
  notify("info", `imported ${imported.name} into this world.`);
  return imported;
}

/* -------------------------------------------- */
/*  Journals                                    */
/* -------------------------------------------- */

/** Open a journal entry (or the entry at one page) on this screen only. */
function openJournal(doc) {
  const page = doc.documentName === "JournalEntryPage" ? doc : null;
  const entry = page ? page.parent : doc;
  return entry.sheet.render(true, page ? { pageId: page.id } : {});
}

/** Open a journal entry or page, and show it to the players too if pictures are shared with them. */
async function showJournal(doc) {
  if (!game.settings.get(MODULE_ID, "shareWithPlayers")) return openJournal(doc);
  const Journal = foundry.documents?.collections?.Journal ?? globalThis.Journal;
  try {
    // force: players see it even if they have no permission on it. This also opens it here.
    await Journal.show(doc, { force: true });
  } catch (err) {
    console.warn(`${MODULE_ID} | couldn't show ${doc.name} to players`, err);
    notify("warn", `couldn't show ${doc.name} to the players (${err.message}). Opened it on your screen only.`);
    return openJournal(doc);
  }
}

/* -------------------------------------------- */
/*  Music                                       */
/* -------------------------------------------- */

/**
 * Start a playlist or track, stopping any other music. If it's already playing, a tap stops it (`toggle`),
 * or leaves it playing (music that comes along with another mini).
 */
async function toggleMusic(doc, { toggle = true } = {}) {
  let sound = doc.documentName === "PlaylistSound" ? doc : null;
  let playlist = sound ? sound.parent : doc;
  if (playlist.pack) { // compendium playlists can't play: use (or make) a world copy
    playlist = await worldCopy(playlist);
    if (sound) sound = playlist.sounds.get(sound.id) ?? playlist.sounds.getName(sound.name);
    if (doc.documentName === "PlaylistSound" && !sound) return notify("warn", `couldn't find ${doc.name} in ${playlist.name}.`);
  }
  const target = sound ?? playlist;
  if (target.playing) {
    if (!toggle) return;
    if (sound) await playlist.stopSound(sound);
    else await playlist.stopAll();
    return notify("info", `stopped ${target.name}.`);
  }
  if (!sound && !playlist.sounds.size) return notify("warn", `${playlist.name} has no tracks in it.`);
  for (const other of game.playlists.playing) await other.stopAll();
  if (sound) await playlist.playSound(sound);
  // Foundry's "play all" does nothing for a Soundboard-only playlist: start its first track instead.
  else if (playlist.mode === CONST.PLAYLIST_MODES.DISABLED) {
    await playlist.playSound(playlist.sounds.get(playlist.playbackOrder[0]) ?? playlist.sounds.contents[0]);
  }
  else await playlist.playAll();
  notify("info", `playing ${target.name}${sound ? ` (${playlist.name})` : ""}.`);
}

/* -------------------------------------------- */
/*  Encounters (dnd5e)                          */
/* -------------------------------------------- */

/** Members of an encounter as [{actor, count}], with quantity formulas rolled and compendium monsters imported. */
async function encounterMembers(encounter) {
  const sys = encounter.system;
  if (typeof sys.getPlaceableMembers === "function") { // dnd5e 5+
    return (await sys.getPlaceableMembers()).map(m => ({ actor: m.actor, count: Number.isFinite(m.quantity?.value) ? m.quantity.value : 1 }));
  }
  // Older dnd5e encounter groups: members hold the actor itself and a quantity.
  return Promise.all((sys.members ?? []).map(async m => {
    let count = m.quantity?.value;
    if (!Number.isFinite(count) && m.quantity?.formula) count = (await new Roll(m.quantity.formula).evaluate()).total;
    return { actor: m.actor ?? m, count: Number.isFinite(count) ? count : 1 };
  })).then(list => list.filter(m => m.actor?.documentName === "Actor" && m.count > 0));
}

/** The combat to add an encounter to: the current one if it's on (or not tied to) this scene, else one on this scene. */
async function combatFor(scene) {
  const current = game.combat;
  if (current && (!current.scene || current.scene.id === scene.id)) return { combat: current, created: false };
  const existing = game.combats.find(c => c.scene?.id === scene.id);
  if (existing) {
    await existing.activate();
    return { combat: existing, created: false };
  }
  const combat = await CONFIG.Combat.documentClass.create({ scene: scene.id, active: true });
  return { combat, created: true };
}

/** Place every creature in an encounter near the GM's view, add them to combat and roll their initiative. */
async function runEncounter(encounter) {
  const scene = getTargetScene();
  if (!scene) return notify("warn", "there is no active scene to place the encounter on.");
  const onCanvas = scene === canvas.scene;
  const members = await encounterMembers(encounter);
  if (!members.length) return notify("warn", `${encounter.name} has no creatures in it.`);

  const centre = viewCentre(scene);
  const extra = { hidden: game.settings.get(MODULE_ID, "hidden") };
  if (onCanvas && canvas.level?.id) extra.level = canvas.level.id;
  const size = scene.dimensions.size;
  const taken = [];
  const tokens = [];
  for (const { actor, count } of members) {
    for (let i = 0; i < count; i++) {
      const tokenDoc = await actor.getTokenDocument(extra, { parent: scene });
      // Several copies made at once all get the same "(n)" suffix: number them on from it.
      const match = !tokenDoc.actorLink && tokenDoc.name?.match(/\((\d+)\)$/);
      if (match && i) tokenDoc.updateSource({ name: tokenDoc.name.replace(/\(\d+\)$/, `(${Number(match[1]) + i})`) });
      const { x, y } = findFreeSpot(scene, tokenDoc, centre, taken);
      tokenDoc.updateSource({ x, y });
      taken.push({ x, y, w: tokenDoc.width * size, h: tokenDoc.height * size });
      tokens.push(tokenDoc.toObject());
    }
  }
  const created = await scene.createEmbeddedDocuments("Token", tokens);
  if (!created.length) return;
  if (onCanvas) {
    canvas.animatePan({ x: centre.x, y: centre.y });
    canvas.ping(centre);
  }

  const { combat, created: isNew } = await combatFor(scene);
  const inCombat = new Set(combat.combatants.map(c => c.tokenId));
  const createdIds = new Set(created.map(t => t.id));
  // A new combat also gets the player characters already on the scene (they roll their own initiative).
  const pcs = isNew ? scene.tokens.filter(t => t.actor?.hasPlayerOwner && !inCombat.has(t.id) && !createdIds.has(t.id)) : [];
  const combatants = await combat.createEmbeddedDocuments("Combatant", [...created, ...pcs].map(t => ({
    tokenId: t.id, sceneId: scene.id, actorId: t.actorId, hidden: t.hidden
  })));
  const monsterIds = combatants.filter(c => createdIds.has(c.tokenId)).map(c => c.id);
  if (monsterIds.length) await combat.rollInitiative(monsterIds);
  ui.combat?.activate?.();
  notify("info", `${encounter.name}: placed ${created.length} creature${created.length === 1 ? "" : "s"} on ${scene.name} `
    + `and added ${isNew ? "them to a new combat" : "them to the combat"}.${combat.started ? "" : " Click Begin Combat when everyone has rolled."}`);
}

/* -------------------------------------------- */
/*  Picture & description pop-up                */
/* -------------------------------------------- */

/** World default for which character fields are described. */
function defaultFields() {
  const f = game.settings.get(MODULE_ID, "description")?.fields;
  return Array.isArray(f) ? f.filter(k => ALL_FIELDS.includes(k)) : [];
}

/** The fields a mini describes: its own choice (older versions stored whole categories), else the world default. */
function fieldsFor(binding) {
  if (Array.isArray(binding?.fields)) return binding.fields;
  if (Array.isArray(binding?.sections)) return binding.sections.flatMap(c => Object.keys(DESCRIBE[c]?.fields ?? {}));
  return defaultFields();
}

/** World default for which item fields are described. */
function defaultItemFields() {
  const cfg = game.settings.get(MODULE_ID, "description") ?? {};
  if (Array.isArray(cfg.itemFields)) return cfg.itemFields.filter(k => ALL_ITEM_FIELDS.includes(k));
  return legacyItemFields(cfg.itemText);
}

/** Whether a mini has its own item choices (as opposed to following the default). */
const hasOwnItemFields = b => Array.isArray(b?.itemFields) || ["chat", "full", "unidentified"].includes(b?.itemText);

/** The item fields a mini describes: its own choice, else the world default. */
function itemFieldsFor(binding) {
  if (Array.isArray(binding?.itemFields)) return binding.itemFields;
  if (hasOwnItemFields(binding)) return legacyItemFields(binding.itemText);
  return defaultItemFields();
}

/** Item details as [key, label, value] (dnd5e). Unrevealed unidentified items hide what dnd5e hides from players. */
function itemDetails(item, fields, reveal) {
  const s = item.system ?? {}, C = CONFIG.DND5E ?? {}, L = item.labels ?? {};
  let subtitle = [];
  try { subtitle = s.tooltipSubtitle ?? []; } catch { /* not a dnd5e item */ }
  const type = (Array.isArray(subtitle) ? subtitle.filter(Boolean).join(" • ") : "")
    || s.type?.label || i18nLabel(CONFIG.Item.typeLabels?.[item.type]);
  const weight = s.weight?.value ? `${s.weight.value} ${i18nLabel(C.weightUnits?.[s.weight.units]?.abbreviation) || s.weight.units || ""}`.trim() : "";
  let price = "";
  try { price = s.priceLabel ?? ""; } catch { /* not a dnd5e item */ }
  const hidden = reveal ? [] : ["rarity", "attunement", "properties", "damage", "price", "uses"];
  return [
    ["type", "Type", type],
    ["rarity", "Rarity", i18nLabel(C.itemRarity?.[s.rarity])],
    ["attunement", "Attunement", s.attunement ? i18nLabel(C.attunementTypes?.[s.attunement]) : ""],
    ["properties", "Properties", (L.properties ?? []).map(p => p.label && game.i18n.localize(p.label)).filter(Boolean).join(", ")],
    ["damage", "Damage", (Array.isArray(L.damages) ? L.damages : []).map(d => d.label ?? d.formula).filter(Boolean).join(", ")],
    ["armor", "Armor class", L.armor],
    ["range", "Range", L.range],
    ["weight", "Weight", weight],
    ["price", "Price", price],
    ["uses", "Uses", s.uses?.max ? `${s.uses.value ?? 0} / ${s.uses.max}` : ""]
  ].filter(([k, , v]) => fields.has(k) && !hidden.includes(k) && v && String(v).trim());
}

const detailsList = rows => `<dl class="dm-traits">${rows.map(([, k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>`;

/** Plain text (newlines) or HTML → HTML. */
function asHtml(v) {
  if (v == null) return "";
  if (typeof v !== "string") v = v.name ?? v.label ?? String(v);
  v = v.trim();
  return /<[a-z][\s\S]*>/i.test(v) ? v : esc(v).replace(/\n/g, "<br>");
}

const i18nLabel = v => (typeof v === "string" ? game.i18n.localize(v) : v?.label ? game.i18n.localize(v.label) : "");

/** Visible characteristics of an actor as [label, value] pairs (dnd5e fields; anything missing is skipped). */
function actorCharacteristics(actor, fields) {
  const s = actor.system ?? {}, d = s.details ?? {}, C = CONFIG.DND5E ?? {};
  const species = d.race?.name ?? (typeof d.race === "string" ? actor.items.get(d.race)?.name ?? d.race : "");
  const type = d.type?.value ? [i18nLabel(C.creatureTypes?.[d.type.value]), d.type.subtype].filter(Boolean).join(" ")
    || d.type.custom : "";
  return [
    ["size", "Size", i18nLabel(C.actorSizes?.[s.traits?.size])],
    ["species", actor.type === "character" ? "Species" : "Type", actor.type === "character" ? species : type || species],
    ["gender", "Gender", d.gender], ["age", "Age", d.age], ["height", "Height", d.height], ["weight", "Weight", d.weight],
    ["eyes", "Eyes", d.eyes], ["hair", "Hair", d.hair], ["skin", "Skin", d.skin]
  ].filter(([k, , v]) => fields.has(k) && v && String(v).trim());
}

/** The description sections to show for a document, as [{heading, html, side}] (raw, not yet enriched). `side`: goes beside the picture. */
function descriptionParts(doc, binding) {
  const s = doc.system ?? {};
  if (doc.documentName === "Item") {
    const fields = new Set(itemFieldsFor(binding));
    const unid = s.identified === false;
    const reveal = !unid || fields.has("reveal");
    const full = reveal ? s.description?.value : "";
    const unidText = unid ? s.unidentified?.description : "";
    const parts = [];
    const rows = itemDetails(doc, fields, reveal);
    if (rows.length) parts.push({ side: true, heading: "Details", html: detailsList(rows) });
    const texts = [];
    if (fields.has("chat")) {
      const fallbackShownAnyway = unid ? fields.has("unidentified") : fields.has("full");
      const t = s.description?.chat || (fallbackShownAnyway ? "" : unid ? unidText : full);
      if (t) texts.push({ heading: "Chat description", html: t });
    }
    if (fields.has("full") && full) texts.push({ heading: "Description", html: full });
    if (fields.has("unidentified") && unidText) texts.push({ heading: "Unidentified description", html: unidText });
    if (texts.length === 1) texts[0].heading = "";
    return [...parts, ...texts];
  }
  if (doc.documentName !== "Actor") return [];
  const d = s.details ?? {};
  const fields = new Set(fieldsFor(binding));
  const parts = [];
  const rows = actorCharacteristics(doc, fields);
  if (rows.length) parts.push({ side: true, heading: "Characteristics", html: detailsList(rows) });
  if (fields.has("appearance") && d.appearance) parts.push({ heading: "Appearance", html: asHtml(d.appearance) });
  // dnd5e NPCs have a separate Public box. Characters have one Biography box, which players see minus its secret blocks
  // (older characters may still have a public biography: that wins).
  const bio = d.biography ?? {};
  const charBio = doc.type === "character" && !bio.public;
  const showSecret = fields.has("secret");
  if ((fields.has("bio") || (charBio && showSecret)) && (charBio ? bio.value : bio.public)) {
    parts.push({ heading: "Biography", html: charBio ? bio.value : bio.public, secrets: charBio && showSecret });
  }
  const align = i18nLabel(CONFIG.DND5E?.alignments?.[d.alignment]) || d.alignment;
  for (const [key, v] of [["trait", d.trait], ["ideal", d.ideal], ["bond", d.bond], ["flaw", d.flaw], ["alignment", align], ["faith", d.faith]]) {
    if (fields.has(key) && v && String(v).trim()) parts.push({ side: true, heading: DESCRIBE.personality.fields[key], html: asHtml(v) });
  }
  if (showSecret && !charBio && bio.value) parts.push({ heading: "GM-only biography", html: bio.value, secrets: true });
  return parts;
}

/** Hide an unidentified item's real name unless the GM chose to show a description that gives it away. */
function publicName(doc, binding) {
  if (doc.documentName !== "Item" || doc.system?.identified !== false) return doc.name;
  if (itemFieldsFor(binding).includes("reveal")) return doc.name; // the GM chose to reveal it
  return doc.system.unidentified?.name || "Unidentified item";
}

function publicImage(doc) {
  const generic = [CONST.DEFAULT_TOKEN, "icons/svg/mystery-man.svg", "icons/svg/item-bag.svg"];
  if (doc.documentName === "Actor" && (!doc.img || generic.includes(doc.img))) return doc.prototypeToken?.texture?.src || doc.img;
  return doc.img;
}

/** Turn a document's text into display HTML; if enriching fails, still show the text. */
async function enrich(raw, doc, secrets = false) {
  try {
    let rollData;
    try { rollData = doc.getRollData?.(); } catch { /* some sheets can't build roll data outside the world */ }
    return await TextEditorImpl().enrichHTML(raw, { secrets, relativeTo: doc, rollData });
  } catch (err) {
    console.warn(`${MODULE_ID} | couldn't enrich the description of ${doc.name}`, err);
    if (secrets) return raw;
    const div = document.createElement("div"); // still never show secret blocks
    div.innerHTML = raw;
    div.querySelectorAll("section.secret").forEach(el => el.remove());
    return div.innerHTML;
  }
}

/** Show a mini's picture (and description) on this screen, and to the players if that's switched on. */
async function showMini(doc, { withText, binding = null }) {
  let html = "", side = "";
  if (withText) {
    const parts = await Promise.all(descriptionParts(doc, binding).map(async p => ({ ...p, html: await enrich(p.html, doc, !!p.secrets) })));
    const join = list => list.map(p => `<section>${p.heading ? `<h3>${esc(p.heading)}</h3>` : ""}${p.html}</section>`).join("");
    side = join(parts.filter(p => p.side));
    html = join(parts.filter(p => !p.side));
  }
  const data = { type: "show", uuid: doc.uuid, title: publicName(doc, binding), img: publicImage(doc), html, side, withText };
  MiniShowcase.show(data);
  if (game.settings.get(MODULE_ID, "shareWithPlayers")) game.socket.emit(SOCKET, data);
}

class MiniShowcase extends ApplicationV2 {
  static open = new Map(); // uuid → app, so tapping the same mini again doesn't stack windows

  static DEFAULT_OPTIONS = {
    classes: ["duel-minis-showcase"],
    window: { icon: "fa-solid fa-chess-knight", resizable: true },
    position: { width: 460, height: "auto" }
  };

  static async show(data) {
    let app = MiniShowcase.open.get(data.uuid);
    if (app && !app.rendered) { MiniShowcase.open.delete(data.uuid); app = null; } // a window that never appeared
    try {
      if (app) {
        app.data = data;
        await app.render({ force: true, window: { title: data.title }, position: { width: MiniShowcase.width(data), height: "auto" } });
        app.bringToFront?.();
      } else {
        app = new MiniShowcase(data);
        await app.render({ force: true });
        MiniShowcase.open.set(data.uuid, app);
      }
    } catch (err) {
      MiniShowcase.open.delete(data.uuid);
      console.error(`${MODULE_ID} | couldn't show ${data.title}`, err);
      notify("error", `couldn't show ${data.title}: ${err.message}`);
    }
  }

  static width(data) { return data.side ? 700 : 460; }

  constructor(data, options = {}) {
    super({ ...options, window: { title: data.title }, position: { width: MiniShowcase.width(data), height: "auto" } });
    this.data = data;
  }

  get title() { return this.data?.title ?? "Duel Minis"; }

  async _renderHTML() {
    const { img, title, html, side, withText } = this.data;
    const div = document.createElement("div");
    const picture = img ? `<img class="dm-show-img" src="${esc(img)}" alt="${esc(title)}">` : "";
    div.innerHTML = !withText ? picture : `<h2>${esc(title)}</h2>
      ${side ? `<div class="dm-show-top">${picture}<div class="dm-show-text dm-show-side">${side}</div></div>` : picture}
      ${html ? `<div class="dm-show-text">${html}</div>` : ""}`;
    return div;
  }

  _replaceHTML(result, content) {
    content.replaceChildren(result);
  }

  _onClose(options) {
    super._onClose(options);
    if (MiniShowcase.open.get(this.data.uuid) === this) MiniShowcase.open.delete(this.data.uuid);
  }
}

/* -------------------------------------------- */
/*  Description field picker & settings menu    */
/* -------------------------------------------- */

/** Checkboxes for each category (on/off for all its fields) with its fields listed underneath. */
function fieldPickerHTML(enabled, config = DESCRIBE, prefix = "f") {
  const on = new Set(enabled);
  return `<div class="dm-picker">${Object.entries(config).map(([cat, c]) => {
    const keys = Object.keys(c.fields);
    if (keys.length === 1) return `<div class="dm-cat"><label class="checkbox">
      <input type="checkbox" name="${prefix}.${keys[0]}" ${on.has(keys[0]) ? "checked" : ""}> ${esc(c.label)}</label></div>`;
    return `<div class="dm-cat" data-cat="${cat}">
      <div class="dm-cat-row"><label class="checkbox"><input type="checkbox" class="dm-cat-toggle"> ${esc(c.label)}</label>
        <span class="dm-count"></span>
        <a class="dm-expand" data-tooltip="Choose individual fields"><i class="fa-solid fa-chevron-down"></i></a></div>
      <div class="dm-fields" hidden>${keys.map(k => `<label class="checkbox">
        <input type="checkbox" name="${prefix}.${k}" ${on.has(k) ? "checked" : ""}> ${esc(c.fields[k])}</label>`).join("")}</div>
    </div>`;
  }).join("")}</div>`;
}

/** Keep each category checkbox in step with its fields (ticked, unticked, or partly). */
function wireFieldPicker(root, onResize) {
  for (const group of root.querySelectorAll(".dm-cat[data-cat]")) {
    const toggle = group.querySelector(".dm-cat-toggle");
    const boxes = [...group.querySelectorAll(".dm-fields input")];
    const fields = group.querySelector(".dm-fields");
    const update = () => {
      const n = boxes.filter(b => b.checked).length;
      toggle.checked = n === boxes.length;
      toggle.indeterminate = n > 0 && n < boxes.length;
      group.querySelector(".dm-count").textContent = n && n < boxes.length ? `${n} of ${boxes.length}` : "";
    };
    toggle.addEventListener("change", () => { for (const b of boxes) b.checked = toggle.checked; update(); });
    for (const b of boxes) b.addEventListener("change", update);
    group.querySelector(".dm-expand").addEventListener("click", () => {
      fields.hidden = !fields.hidden;
      group.classList.toggle("open", !fields.hidden);
      onResize?.();
    });
    update();
  }
}

const readFieldPicker = (form, config = DESCRIBE, prefix = "f") =>
  fieldsOf(config).filter(k => form.elements[`${prefix}.${k}`]?.checked);

/** Same fields as the default (in any order)? */
const sameFields = (a, b) => a.length === b.length && a.every(k => b.includes(k));

class DescriptionSettings extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "duel-minis-description",
    tag: "form",
    classes: ["duel-minis-assign", "duel-minis-describe-menu"],
    window: { title: "Duel Minis: picture and description", icon: "fa-solid fa-id-card" },
    position: { width: 480, height: "auto" },
    form: { handler: DescriptionSettings.#onSubmit, closeOnSubmit: true },
    actions: { reset: DescriptionSettings.#onReset }
  };

  async _renderHTML() {
    const div = document.createElement("div");
    div.innerHTML = `
      <p class="hint">What a <b>picture and description</b> tap shows. Tick a category for all of it, or open it
        (<i class="fa-solid fa-chevron-down"></i>) to pick single fields. Each mini can override this in its assign/reassign dialog.</p>
      <fieldset><legend>Characters &amp; monsters</legend>${fieldPickerHTML(defaultFields())}</fieldset>
      <fieldset><legend>Items</legend>${fieldPickerHTML(defaultItemFields(), ITEM_DESCRIBE, "i")}
        <p class="hint">Unidentified items show their unidentified name and only what dnd5e shows players, unless
          <i>Reveal unidentified items</i> is ticked.</p></fieldset>
      <footer class="form-footer">
        <button type="button" data-action="reset"><i class="fa-solid fa-rotate-left"></i> Defaults</button>
        <button type="submit"><i class="fa-solid fa-floppy-disk"></i> Save</button>
      </footer>`;
    return div;
  }

  _replaceHTML(result, content) {
    content.replaceChildren(result);
  }

  _onRender(context, options) {
    super._onRender?.(context, options);
    wireFieldPicker(this.element, () => this.setPosition({ height: "auto" }));
  }

  static async #onSubmit(event, form) {
    await game.settings.set(MODULE_ID, "description", { fields: readFieldPicker(form), itemFields: readFieldPicker(form, ITEM_DESCRIBE, "i") });
  }

  static async #onReset() {
    await game.settings.set(MODULE_ID, "description", game.settings.settings.get(`${MODULE_ID}.description`).default);
    this.render();
  }
}

/* -------------------------------------------- */
/*  Assign dialog                               */
/* -------------------------------------------- */

/** Ask the GM what a tag should be: pick an actor, journal or playlist, or drag in anything supported. Returns {uuid, label, …} or null. */
async function promptAssign(uid, { label = "", currentUuid = null, action = "", fields = null, itemFields = null, extras = [], title = "New mini detected" } = {}) {
  // Things that happen too when the mini is tapped (e.g. boss music, the boss's encounter).
  const extraDocs = await Promise.all((extras ?? []).map(async uuid => ({ uuid, doc: await fromUuid(uuid).catch(() => null) })));
  const actors = game.actors.filter(a => a.isOwner);
  const byType = Object.groupBy(actors, a => a.type);
  const typeOrder = Object.keys(byType).sort((a, b) => (a === "character" ? -1 : b === "character" ? 1 : a.localeCompare(b)));
  const typeLabel = t => game.i18n.localize(CONFIG.Actor.typeLabels?.[t] ?? t);
  let current = currentUuid ? await fromUuid(currentUuid) : null;
  const listed = d => actors.includes(d) || (["JournalEntry", "Playlist"].includes(d.documentName) && !d.pack && d.isOwner);
  const options = (current && !listed(current)
    ? `<option value="${current.uuid}" selected>${esc(current.name)} (${TYPE_LABELS[kindOf(current)]})</option>` : "")
    + typeOrder.map(t => `<optgroup label="${esc(typeLabel(t))}">${
      byType[t].sort((a, b) => a.name.localeCompare(b.name))
        .map(a => `<option value="${a.uuid}" ${a === current ? "selected" : ""}>${esc(a.name)}</option>`).join("")}</optgroup>`).join("")
    + [["Journal entries", game.journal], ["Playlists", game.playlists]].map(([groupLabel, collection]) => {
      const docs = collection.filter(d => d.isOwner).sort((a, b) => a.name.localeCompare(b.name));
      return docs.length ? `<optgroup label="${groupLabel}">${docs.map(d =>
        `<option value="${d.uuid}" ${d === current ? "selected" : ""}>${esc(d.name)}</option>`).join("")}</optgroup>` : "";
    }).join("");

  const result = await DialogV2.prompt({
    window: { title, icon: "fa-solid fa-chess-knight" },
    classes: ["duel-minis-assign"],
    position: { width: 440 },
    content: `
      <p>Tag <span class="dm-uid">${esc(uid)}</span>: what is this mini?</p>
      <div class="dm-drop dm-main-drop"><i class="fa-solid fa-hand-pointer"></i> Drag an <b>Actor</b>, <b>Encounter</b>, <b>Item</b>,
        <b>Macro</b>, <b>Journal entry or page</b>, or <b>Playlist or track</b> here from the sidebar or a compendium,
        or choose below.</div>
      <div class="form-group"><label>Assign to</label>
        <div class="form-fields"><select name="uuid" autofocus>${options}</select></div></div>
      <div class="form-group"><label>Mini label</label>
        <div class="form-fields"><input type="text" name="label" value="${esc(label)}" placeholder="optional, e.g. 'Red dragon mini'"></div></div>
      <div class="form-group"><label>When tapped</label>
        <div class="form-fields"><select name="action">
          <option value="">Default: ${esc(TAP_ACTIONS[game.settings.get(MODULE_ID, "tapAction")]?.label)}</option>
          ${Object.entries(TAP_ACTIONS).map(([k, v]) => `<option value="${k}" ${k === action ? "selected" : ""}>${esc(v.label)}</option>`).join("")}
        </select></div></div>
      <fieldset class="dm-describe"><legend>Description shows</legend>
        <div class="dm-for-actor">${fieldPickerHTML(fields ?? defaultFields())}</div>
        <div class="dm-for-item">${fieldPickerHTML(itemFields ?? defaultItemFields(), ITEM_DESCRIBE, "i")}</div>
      </fieldset>
      <fieldset class="dm-extras"><legend>Also on tap</legend>
        <ul class="dm-extra-list"></ul>
        <div class="dm-drop dm-extra-drop"><i class="fa-solid fa-plus"></i> Drag music, an encounter, a journal, a macro…
          here to have it happen too, e.g. boss music and the boss's encounter.</div>
      </fieldset>`,
    render: (event, dialog) => {
      const zone = dialog.element.querySelector(".dm-main-drop");
      const select = dialog.element.querySelector("select[name=uuid]");
      const actionSel = dialog.element.querySelector("select[name=action]");
      // Only show the description options that apply to what's picked, and only for "picture and description".
      const sync = () => {
        const type = foundry.utils.parseUuid(select.value)?.type;
        const card = tapActionFor(actionSel.value || null) === "card";
        dialog.element.querySelector(".dm-describe").hidden = !card || !["Actor", "Item"].includes(type);
        dialog.element.querySelector(".dm-for-actor").hidden = type !== "Actor";
        dialog.element.querySelector(".dm-for-item").hidden = type !== "Item";
        dialog.setPosition({ height: "auto" });
      };
      select.addEventListener("change", sync);
      actionSel.addEventListener("change", sync);
      wireFieldPicker(dialog.element, () => dialog.setPosition({ height: "auto" }));
      sync();
      zone.addEventListener("dragover", e => { e.preventDefault(); zone.classList.add("hover"); });
      zone.addEventListener("dragleave", () => zone.classList.remove("hover"));
      zone.addEventListener("drop", async e => {
        e.preventDefault();
        zone.classList.remove("hover");
        const doc = await docFromDrop(e);
        if (!doc) return;
        select.querySelector("option.dm-dropped")?.remove();
        select.insertAdjacentHTML("afterbegin",
          `<option class="dm-dropped" value="${doc.uuid}">${esc(doc.name)} (${TYPE_LABELS[kindOf(doc)]}${doc.pack ? ", compendium" : ""})</option>`);
        select.value = doc.uuid;
        zone.innerHTML = `<i class="${TYPE_ICONS[kindOf(doc)]}"></i> ${esc(doc.name)}`;
        sync();
      });

      // "Also on tap" list: drop to add, × to remove.
      const list = dialog.element.querySelector(".dm-extra-list");
      const extraZone = dialog.element.querySelector(".dm-extra-drop");
      const drawExtras = () => {
        list.innerHTML = extraDocs.map(({ doc }, i) => `<li>
          <i class="${doc ? TYPE_ICONS[kindOf(doc)] : "fa-solid fa-triangle-exclamation"}"></i>
          <span>${doc ? esc(doc.name) : "Missing (deleted?)"}</span>
          <small>${doc ? `${TYPE_LABELS[kindOf(doc)]}${doc.pack ? ", compendium" : ""}` : ""}</small>
          <a class="dm-extra-remove" data-index="${i}" data-tooltip="Remove"><i class="fa-solid fa-xmark"></i></a></li>`).join("");
        list.hidden = !extraDocs.length;
        dialog.setPosition({ height: "auto" });
      };
      list.addEventListener("click", e => {
        const remove = e.target.closest(".dm-extra-remove");
        if (!remove) return;
        extraDocs.splice(Number(remove.dataset.index), 1);
        drawExtras();
      });
      extraZone.addEventListener("dragover", e => { e.preventDefault(); extraZone.classList.add("hover"); });
      extraZone.addEventListener("dragleave", () => extraZone.classList.remove("hover"));
      extraZone.addEventListener("drop", async e => {
        e.preventDefault();
        extraZone.classList.remove("hover");
        const doc = await docFromDrop(e);
        if (!doc) return;
        if (doc.uuid === select.value) return notify("warn", `${doc.name} is already what this mini is.`);
        if (extraDocs.some(x => x.uuid === doc.uuid)) return notify("warn", `${doc.name} is already in the list.`);
        extraDocs.push({ uuid: doc.uuid, doc });
        drawExtras();
      });
      drawExtras();
    },
    ok: {
      label: "Assign", icon: "fa-solid fa-check",
      callback: (event, button) => {
        const f = button.form.elements;
        // Choices equal to the defaults are stored as "use the default", so later changes to the defaults apply.
        const picked = readFieldPicker(button.form);
        const pickedItem = readFieldPicker(button.form, ITEM_DESCRIBE, "i");
        return {
          uuid: f.uuid.value, label: f.label.value.trim(), action: f.action.value || null,
          fields: sameFields(picked, defaultFields()) ? null : picked, sections: null,
          itemFields: sameFields(pickedItem, defaultItemFields()) ? null : pickedItem, itemText: null,
          extras: extraDocs.map(x => x.uuid).filter(u => u !== f.uuid.value)
        };
      }
    }
  });
  if (!result?.uuid) return null;
  return result;
}

async function docFromDrop(event) {
  const data = TextEditorImpl().getDragEventData(event);
  if (!data?.uuid || !SUPPORTED.includes(data.type)) {
    notify("warn", "drop an Actor, Item, Macro, Journal entry or page, or Playlist or track.");
    return null;
  }
  return fromUuid(data.uuid);
}

/* -------------------------------------------- */
/*  Actors → tokens                             */
/* -------------------------------------------- */

function getTargetScene() {
  return game.settings.get(MODULE_ID, "targetScene") === "viewed"
    ? (canvas.scene ?? game.scenes.active)
    : (game.scenes.active ?? canvas.scene);
}

async function placeActor(actor) {
  const scene = getTargetScene();
  if (!scene) return notify("warn", "there is no active scene to place the token on.");
  const onCanvas = scene === canvas.scene;

  const existing = scene.tokens.filter(t => t.actorId === actor.id);
  if (existing.length) {
    let mode = game.settings.get(MODULE_ID, "existingBehavior");
    if (mode === "smart") mode = actor.prototypeToken.actorLink ? "highlight" : "add";
    if (mode === "highlight") {
      const tok = existing[0];
      if (onCanvas && tok.object) {
        tok.object.control({ releaseOthers: true });
        const c = tok.object.center;
        canvas.animatePan({ x: c.x, y: c.y });
        canvas.ping(c);
      }
      return notify("info", `${tok.name} is already on ${scene.name}.`);
    }
    if (mode === "toggle") {
      const tok = existing.at(-1);
      await tok.delete();
      return notify("info", `removed ${tok.name} from ${scene.name}.`);
    }
  }

  const centre = viewCentre(scene);
  const extra = { hidden: game.settings.get(MODULE_ID, "hidden") };
  if (onCanvas && canvas.level?.id) extra.level = canvas.level.id; // v14 scene levels: use the level being viewed
  const tokenDoc = await actor.getTokenDocument(extra, { parent: scene });
  const { x, y } = findFreeSpot(scene, tokenDoc, centre);
  tokenDoc.updateSource({ x, y });
  const [created] = await scene.createEmbeddedDocuments("Token", [tokenDoc.toObject()]);
  if (!created) return;
  if (onCanvas) {
    const size = scene.dimensions.size;
    canvas.ping({ x: x + (created.width * size) / 2, y: y + (created.height * size) / 2 });
  }
  notify("info", `placed ${created.name} on ${scene.name}.`);
}

/** Centre of the GM's view if they're looking at that scene, otherwise the scene's centre. */
function viewCentre(scene) {
  const rect = scene.dimensions.sceneRect;
  return scene === canvas.scene
    ? { x: Math.clamp(canvas.stage.pivot.x, rect.left, rect.right), y: Math.clamp(canvas.stage.pivot.y, rect.top, rect.bottom) }
    : { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

/**
 * Spiral outward from `centre` over grid cells until we find a spot not overlapping another token.
 * `taken`: extra {x, y, w, h} areas to avoid (tokens about to be created).
 */
function findFreeSpot(scene, tokenDoc, centre, taken = []) {
  const size = scene.dimensions.size;
  const w = tokenDoc.width * size;
  const h = tokenDoc.height * size;
  const rect = scene.dimensions.sceneRect;
  const others = [...scene.tokens.map(t => ({ x: t.x, y: t.y, w: t.width * size, h: t.height * size })), ...taken];
  const overlaps = (x, y) => others.some(o => x < o.x + o.w - 1 && x + w > o.x + 1 && y < o.y + o.h - 1 && y + h > o.y + 1);
  const inside = (x, y) => x >= rect.left && y >= rect.top && x + w <= rect.right && y + h <= rect.bottom;
  const snap = (x, y) => tokenDoc.getSnappedPosition({ x, y });

  const start = snap(centre.x - w / 2, centre.y - h / 2);
  for (let ring = 0; ring <= 12; ring++) {
    for (let dx = -ring; dx <= ring; dx++) {
      for (let dy = -ring; dy <= ring; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
        const p = snap(start.x + dx * size, start.y + dy * size);
        if (inside(p.x, p.y) && !overlaps(p.x, p.y)) return p;
      }
    }
  }
  return start;
}

/* -------------------------------------------- */
/*  Items → inventory                           */
/* -------------------------------------------- */

/** Give an item to the actors of the selected tokens, or ask which character gets it. */
async function giveItem(item) {
  let targets = [...new Set(canvas.tokens?.controlled.map(t => t.actor).filter(a => a?.isOwner) ?? [])];
  if (!targets.length) {
    const candidates = game.actors.filter(a => a.hasPlayerOwner || a.type === "character")
      .sort((a, b) => a.name.localeCompare(b.name));
    if (!candidates.length) return notify("warn", `select a token to give ${item.name} to.`);
    const uuid = await DialogV2.prompt({
      window: { title: `Give ${item.name} to…`, icon: "fa-solid fa-suitcase" },
      content: `<div class="form-group"><label>Character</label><div class="form-fields"><select name="actor">${
        candidates.map(a => `<option value="${a.uuid}">${esc(a.name)}</option>`).join("")}</select></div></div>
        <p class="hint">Tip: select a token first and the item goes straight to it.</p>`,
      ok: { label: "Give", icon: "fa-solid fa-hand-holding", callback: (e, button) => button.form.elements.actor.value }
    });
    const actor = uuid && await fromUuid(uuid);
    if (!actor) return;
    targets = [actor];
  }
  const data = game.items.fromCompendium(item, { clearFolder: true });
  for (const actor of targets) await actor.createEmbeddedDocuments("Item", [data]);
  notify("info", `gave ${item.name} to ${targets.map(a => a.name).join(", ")}.`);
}

/* -------------------------------------------- */
/*  Library & tag writing (portable minis)      */
/* -------------------------------------------- */

/** Copy a world Actor/Item into the module's library compendium (shared by every world). Returns the library doc. */
async function saveToLibrary(doc) {
  const pack = game.packs.get(LIBRARY[doc.documentName]);
  if (!pack) throw new Error(`the Duel Minis library isn't available in this world (it's for ${game.system.id === "dnd5e" ? "this system" : "D&D 5e worlds"}).`);
  if (pack.locked) await pack.configure({ locked: false });
  const index = await pack.getIndex({ fields: [`flags.${MODULE_ID}.sourceUuid`] });
  const old = index.find(e => foundry.utils.getProperty(e, `flags.${MODULE_ID}.sourceUuid`) === doc.uuid);
  const data = doc.toCompendium(pack, { clearFolder: true });
  data._id = old?._id ?? doc.id; // stable id → the uuid written on tags stays valid when you re-save
  foundry.utils.setProperty(data, `flags.${MODULE_ID}.sourceUuid`, doc.uuid);
  const cls = pack.documentClass;
  if (old) await cls.deleteDocuments([old._id], { pack: pack.collection });
  return cls.create(data, { pack: pack.collection, keepId: true });
}

function tagTextFor(uuid, name) {
  const enc = new TextEncoder();
  let text = `${TAG_PREFIX}${uuid}|${name}`;
  while (enc.encode(text).length > TAG_TEXT_MAX && name.length) {
    name = name.slice(0, -1);
    text = `${TAG_PREFIX}${uuid}|${name}`;
  }
  return text;
}

/** Write a tag so it carries its document with it into other worlds. */
async function writeTag(uid) {
  const binding = Bindings.get(uid);
  const { doc } = await effectiveDoc(binding);
  if (!doc) return notify("warn", "assign this mini to something first.");
  if (!Bridge.connected || !Bridge.reader) return notify("warn", "the NFC reader isn't connected.");
  if (busy) return notify("warn", "finish what you're doing first.");
  busy = "write"; // taps that happen while we're writing shouldn't also place a token
  try {
    await _writeTag(uid, binding, doc);
  } finally {
    busy = false;
  }
}

async function _writeTag(uid, binding, doc) {
  let target = doc;
  if (!doc.pack && LIBRARY[doc.documentName]) {
    const choice = await DialogV2.wait({
      window: { title: "Make this mini portable", icon: "fa-solid fa-tag" },
      content: `<p><b>${esc(doc.name)}</b> lives in this world only. Save a copy to the <b>Duel Minis Library</b>
        compendium so the mini works in any D&amp;D 5e world?</p>
        <p class="hint">The tag stores a link to the library copy (tags are far too small for the whole sheet).
        Run this again after levelling up to refresh the library copy. Other worlds fall back to matching by name.</p>
        ${isEncounter(doc) && (doc.system.members ?? []).some(m => m.uuid && !m.uuid.startsWith("Compendium."))
          ? `<p class="hint"><b>Note:</b> some creatures in this encounter only exist in this world. Other worlds will
            leave those out. Build the encounter from compendium monsters to take all of it with you.</p>` : ""}`,
      buttons: [
        { action: "library", label: "Save to library & write", icon: "fa-solid fa-book", default: true },
        { action: "name", label: "Just write (match by name)", icon: "fa-solid fa-tag" }
      ]
    });
    if (!choice) return;
    if (choice === "library") {
      target = await saveToLibrary(doc);
      notify("info", `saved ${doc.name} to the Duel Minis Library.`);
    }
  }

  notify("info", `place the ${binding.label || doc.name} mini on the reader to write it…`);
  const res = await Bridge.write({ uid, text: tagTextFor(target.uuid, doc.name) });
  if (!res.ok) return notify("error", `couldn't write the tag: ${res.error}`);
  await Bindings.set(uid, { written: target.uuid, choice: null, tag: { uuid: target.uuid, name: doc.name } });
  notify("info", `wrote ${doc.name} to the tag. It now works in other worlds too.`);
}

/* -------------------------------------------- */
/*  Manager window                              */
/* -------------------------------------------- */

class BindingsManager extends ApplicationV2 {
  static instance = null;

  static DEFAULT_OPTIONS = {
    id: "duel-minis-manager",
    classes: ["duel-minis-manager"],
    window: { title: "Duel Minis: NFC minis", icon: "fa-solid fa-chess-knight", resizable: true },
    position: { width: 640, height: "auto" },
    actions: {
      use: BindingsManager.#onUse,
      reassign: BindingsManager.#onReassign,
      write: BindingsManager.#onWrite,
      flip: BindingsManager.#onFlip,
      remove: BindingsManager.#onRemove,
      reconnect: () => Bridge.reconnect(),
      findReader: () => findReader()
    }
  };

  constructor(options) {
    super(options);
    BindingsManager.instance = this;
  }

  async _prepareContext() {
    const rows = await Promise.all(Object.entries(Bindings.all()).map(async ([uid, b]) => {
      const { doc, source, worldDoc } = await effectiveDoc(b);
      const extras = await Promise.all((b.extras ?? []).map(async u => (await fromUuid(u).catch(() => null))?.name ?? "⚠ missing"));
      return {
        extras,
        uid, label: b.label, name: doc?.name ?? (b.tag?.name ? `⚠ ${b.tag.name} (not in this world)` : "⚠ missing"),
        missing: !doc, img: docImg(doc), type: kindOf(doc),
        written: !!b.written, fromTag: source === "tag" && !worldDoc, action: TAP_ACTIONS[b.action] ? b.action : null,
        worldName: worldDoc?.name ?? "", choice: (worldDoc && b.choice) || null
      };
    }));
    rows.sort((a, b) => (a.label || a.name).localeCompare(b.label || b.name));
    return { rows };
  }

  async _renderHTML({ rows }) {
    let dot = "", status, findBtn = false;
    if (!game.settings.get(MODULE_ID, "enabled")) status = "Listening is turned off for this computer (module settings).";
    else if (!Bridge.connected) {
      findBtn = true;
      status = "Can't find the NFC reader yet. On the computer the reader is plugged into, click <b>Find my reader</b>.";
    }
    else if (!Bridge.reader) { dot = "warn"; status = "Bridge connected, but no NFC reader is plugged in."; }
    else { dot = "ok"; status = `Ready: ${esc(Bridge.reader)}. Tap a mini to use it; tap an unknown mini to assign it.`; }

    const body = rows.length
      ? rows.map(r => `<tr data-uid="${esc(r.uid)}">
          <td><img src="${esc(r.img)}" width="32" height="32" style="border:none"></td>
          <td>${esc(r.label || r.name)}${r.label ? `<br><small>${esc(r.name)}</small>` : ""}${r.choice ? `<br><small class="dm-choice-note">
              ${r.choice.use === "tag" ? `<b>Using the sticker's ${esc(r.choice.tagName)}</b>, not this world's ${esc(r.worldName)}`
                : `<b>Using this world's ${esc(r.worldName)}</b>, not the sticker's ${esc(r.choice.tagName)}`}
              <a data-action="flip" data-tooltip="Switch which one this mini uses"><i class="fa-solid fa-right-left"></i> switch</a></small>` : ""}${
            r.extras.length ? `<br><small class="dm-extras-note" data-tooltip="Also happens when tapped">
              <i class="fa-solid fa-plus"></i> ${r.extras.map(esc).join(", ")}</small>` : ""}</td>
          <td>${r.type ? `<i class="${TYPE_ICONS[r.type]}" data-tooltip="${TYPE_LABELS[r.type]}"></i>` : ""}
              ${r.fromTag ? `<i class="fa-solid fa-sd-card" data-tooltip="Comes from the sticker (not assigned in this world)"></i>`
                : r.written ? `<i class="fa-solid fa-tag" data-tooltip="Written to the tag: works in other worlds"></i>` : ""}
              ${r.action ? `<i class="${TAP_ACTIONS[r.action].icon}" data-tooltip="When tapped: ${esc(TAP_ACTIONS[r.action].label)}"></i>` : ""}</td>
          <td class="dm-uid">${esc(r.uid)}</td>
          <td class="dm-actions">
            ${r.missing ? "" : `<a data-action="use" data-tooltip="Do what a tap does, now"><i class="fa-solid fa-play"></i></a>`}
            <a data-action="reassign" data-tooltip="Reassign (or drag an Actor, Item, Macro, Journal or Playlist onto this row)"><i class="fa-solid fa-pen-to-square"></i></a>
            ${r.missing ? "" : `<a data-action="write" data-tooltip="Write to tag (use this mini in other worlds)"><i class="fa-solid fa-tag"></i></a>`}
            <a data-action="remove" data-tooltip="Forget this tag"><i class="fa-solid fa-trash"></i></a>
          </td></tr>`).join("")
      : `<tr><td colspan="5" class="dm-empty">No minis assigned yet. Tap a mini with an NFC sticker on the reader to assign it.</td></tr>`;

    const div = document.createElement("div");
    div.innerHTML = `
      <div class="dm-status"><span class="dm-dot ${dot}"></span><span>${status}</span>
        <span class="dm-buttons">${findBtn ? `<button type="button" data-action="findReader"><i class="fa-solid fa-magnifying-glass"></i> Find my reader</button>` : ""}
        <button type="button" data-action="reconnect" data-tooltip="${esc(Bridge.url ?? "")}"><i class="fa-solid fa-rotate"></i> Reconnect</button></span></div>
      <p class="hint">Reassign a mini with <i class="fa-solid fa-pen-to-square"></i> or by dragging an Actor, Encounter, Item, Macro, Journal or Playlist onto its row.
        <i class="fa-solid fa-right-left"></i> switches between this world's assignment and what's written on the sticker.
        <i class="fa-solid fa-tag"></i> writes the mini's identity onto the sticker so it works in your other worlds.</p>
      <table><thead><tr><th></th><th>Mini</th><th></th><th>Tag UID</th><th></th></tr></thead><tbody>${body}</tbody></table>`;
    return div;
  }

  _replaceHTML(result, content) {
    content.replaceChildren(result);
  }

  _onRender(context, options) {
    super._onRender?.(context, options);
    for (const row of this.element.querySelectorAll("tr[data-uid]")) {
      row.addEventListener("dragover", e => { e.preventDefault(); row.classList.add("dm-drop-hover"); });
      row.addEventListener("dragleave", () => row.classList.remove("dm-drop-hover"));
      row.addEventListener("drop", async e => {
        e.preventDefault();
        row.classList.remove("dm-drop-hover");
        const doc = await docFromDrop(e);
        if (!doc) return;
        const b = Bindings.get(row.dataset.uid);
        await Bindings.set(row.dataset.uid, { uuid: doc.uuid, written: null, choice: explicitChoice(b, doc.uuid) });
        notify("info", `mini reassigned to ${doc.name}.`);
      });
    }
  }

  _onClose(options) {
    super._onClose(options);
    if (BindingsManager.instance === this) BindingsManager.instance = null;
  }

  static async #onUse(event, target) {
    const b = Bindings.get(target.closest("tr").dataset.uid);
    if (!b) return;
    const { doc } = await effectiveDoc(b);
    if (doc) await tapMini(doc, b);
  }

  static async #onFlip(event, target) {
    const uid = target.closest("tr").dataset.uid;
    const b = Bindings.get(uid);
    if (!b?.choice) return;
    await Bindings.set(uid, { choice: { ...b.choice, use: b.choice.use === "tag" ? "world" : "tag" } });
  }

  static async #onReassign(event, target) {
    await setupMini(target.closest("tr").dataset.uid);
  }

  static async #onWrite(event, target) {
    try { await writeTag(target.closest("tr").dataset.uid); }
    catch (err) { console.error(`${MODULE_ID} |`, err); notify("error", err.message); }
  }

  static async #onRemove(event, target) {
    const uid = target.closest("tr").dataset.uid;
    const b = Bindings.get(uid);
    const note = b?.tag ? `<p class="hint">The sticker still carries ${esc(b.tag.name || "its own data")}, so it will reappear here the next time it's tapped.</p>` : "";
    const ok = await DialogV2.confirm({ window: { title: "Forget tag?" }, content: `<p>Forget tag <code>${esc(uid)}</code> in this world?</p>${note}` });
    if (ok) await Bindings.remove(uid);
  }
}

/* -------------------------------------------- */
/*  Hooks & API                                 */
/* -------------------------------------------- */

Hooks.once("init", registerSettings);

Hooks.once("ready", () => {
  game.modules.get(MODULE_ID).api = {
    /** Pretend a tag was tapped — handy for testing without the reader. */
    simulateTap: (uid, text = null) => onTag(String(uid).toUpperCase(), text),
    openManager: () => new BindingsManager().render({ force: true }),
    bindings: () => Bindings.all(),
    writeTag,
    saveToLibrary,
    findReader,
    /** Show a document's picture (and description) as a tap would. */
    show: async (uuidOrDoc, withText = true) => showMini(typeof uuidOrDoc === "string" ? await fromUuid(uuidOrDoc) : uuidOrDoc, { withText }),
    reconnect: () => Bridge.reconnect(),
    get status() { return { connected: Bridge.connected, reader: Bridge.reader }; }
  };
  game.socket.on(SOCKET, data => {
    if (data?.type === "show") MiniShowcase.show(data);
  });
  window.addEventListener("message", onPairMessage);
  window.addEventListener("focus", () => Bridge.wake());
  document.addEventListener("visibilitychange", () => { if (!document.hidden) Bridge.wake(); });
  Bridge.connect();
});
