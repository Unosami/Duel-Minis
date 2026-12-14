/**
 * Duel Minis — tap a physical mini (with an NFC sticker) on the reader to bring it into Foundry.
 *
 * The bridge (bridge/duel_minis_bridge.py) runs on the computer the reader is plugged into and sends tag
 * events over a WebSocket. Only GM clients connect. A tag resolves to a Document in this order:
 *   1. this world's assignment for the tag's UID (world setting)
 *   2. a reference written onto the tag itself ("dm1|<uuid>|<name>"), which works across worlds
 *   3. otherwise the GM is asked to assign it.
 * Actors are placed as tokens, Items are given to the selected token's actor, Macros are run.
 */
const MODULE_ID = "duel-minis";
const TAG_PREFIX = "dm1|";
const TAG_TEXT_MAX = 130; // bytes; keeps the NDEF message within a 144-byte NTAG213
const SUPPORTED = ["Actor", "Item", "Macro"];
const LIBRARY = { Actor: `${MODULE_ID}.mini-library-actors`, Item: `${MODULE_ID}.mini-library-items` };
const TYPE_ICONS = { Actor: "fa-solid fa-user", Item: "fa-solid fa-suitcase", Macro: "fa-solid fa-code" };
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
const ALL_FIELDS = Object.values(DESCRIBE).flatMap(c => Object.keys(c.fields));
/** Which description an Item shows. */
const ITEM_TEXT = {
  chat: "Chat description (if empty: the unidentified description for unidentified items, otherwise the full one)",
  full: "Full description",
  unidentified: "Unidentified description"
};
const SOCKET = `module.${MODULE_ID}`;
/** What tapping a mini can do. "use" is the classic behaviour: place / give / run. */
const TAP_ACTIONS = {
  use: { label: "Bring it into the game (place token, give item, run macro)", icon: "fa-solid fa-play" },
  sheet: { label: "Open its sheet (on my screen)", icon: "fa-solid fa-book-open" },
  image: { label: "Show its picture", icon: "fa-solid fa-image" },
  card: { label: "Show its picture and description", icon: "fa-solid fa-id-card" }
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
    default: { fields: Object.values(DESCRIBE).filter(c => c.def).flatMap(c => Object.keys(c.fields)), itemText: "chat" }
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
      else if (msg.type === "tag" && msg.uid) onTag(msg.uid, msg.text);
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
    this.retryMs = Math.min(this.retryMs * 2, 15000);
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

async function onTag(uid, text) {
  if (busy) return;
  busy = true;
  try {
    const doc = await resolveTag(uid, text);
    if (doc) await tapDocument(doc, Bindings.get(uid));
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
    const collection = { Actor: game.actors, Item: game.items, Macro: game.macros }[type];
    doc = collection?.getName(ref.name) ?? null;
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
  const card = (doc, what) => `<div class="dm-choice"><img src="${esc(doc.img)}" width="48" height="48">
    <div><b>${esc(doc.name)}</b><br><small>${what} · ${doc.documentName}${doc.pack ? " (compendium)" : ""}</small></div></div>`;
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

async function resolveTag(uid, text) {
  let binding = Bindings.get(uid);
  const ref = parseTagText(text);
  if (ref && (binding?.tag?.uuid !== ref.uuid || binding?.tag?.name !== ref.name)) {
    await Bindings.set(uid, { tag: { uuid: ref.uuid, name: ref.name } }); // so it's listed in Manage minis
    binding = Bindings.get(uid);
  }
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

/** Do whatever a tap on this mini is set to do. `binding` carries the mini's own choices (may be null). */
async function tapDocument(doc, binding) {
  switch (tapActionFor(binding?.action)) {
    case "sheet": return doc.sheet?.render(true);
    case "image": return showMini(doc, { withText: false });
    case "card": return showMini(doc, { withText: true, binding });
    default: return useDocument(doc);
  }
}

/** Do the thing a tapped mini means: place an Actor, give an Item, run a Macro. */
async function useDocument(doc) {
  switch (doc.documentName) {
    case "Actor": return placeActor(await worldCopy(doc));
    case "Item": return giveItem(doc);
    case "Macro": return doc.execute();
    default: notify("warn", `don't know what to do with a ${doc.documentName}.`);
  }
}

/** Compendium Actors can't be placed directly: reuse an earlier import, or import it now. */
async function worldCopy(doc) {
  if (!doc.pack) return doc;
  const existing = game.actors.find(a => a._stats?.compendiumSource === doc.uuid);
  if (existing) return existing;
  const imported = await game.actors.importFromCompendium(doc.compendium, doc.id);
  notify("info", `imported ${imported.name} into this world.`);
  return imported;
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

/** Which description source an item uses: the mini's own choice, else the world default. */
function itemTextFor(binding) {
  if (ITEM_TEXT[binding?.itemText]) return binding.itemText;
  const def = game.settings.get(MODULE_ID, "description")?.itemText;
  return ITEM_TEXT[def] ? def : "chat";
}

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
    const source = itemTextFor(binding);
    const html = source === "full" ? s.description?.value
      : source === "unidentified" ? s.unidentified?.description
      : s.description?.chat || (s.identified === false ? s.unidentified?.description : s.description?.value);
    return html ? [{ html }] : [];
  }
  if (doc.documentName !== "Actor") return [];
  const d = s.details ?? {};
  const fields = new Set(fieldsFor(binding));
  const parts = [];
  const rows = actorCharacteristics(doc, fields);
  if (rows.length) parts.push({ side: true, heading: "Characteristics", html: `<dl class="dm-traits">${rows.map(([, k, v]) =>
    `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>` });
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
  if (binding?.itemText === "full") return doc.name; // the GM chose to reveal it for this mini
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
function fieldPickerHTML(enabled) {
  const on = new Set(enabled);
  return `<div class="dm-picker">${Object.entries(DESCRIBE).map(([cat, c]) => {
    const keys = Object.keys(c.fields);
    if (keys.length === 1) return `<div class="dm-cat"><label class="checkbox">
      <input type="checkbox" name="f.${keys[0]}" ${on.has(keys[0]) ? "checked" : ""}> ${esc(c.label)}</label></div>`;
    return `<div class="dm-cat" data-cat="${cat}">
      <div class="dm-cat-row"><label class="checkbox"><input type="checkbox" class="dm-cat-toggle"> ${esc(c.label)}</label>
        <span class="dm-count"></span>
        <a class="dm-expand" data-tooltip="Choose individual fields"><i class="fa-solid fa-chevron-down"></i></a></div>
      <div class="dm-fields" hidden>${keys.map(k => `<label class="checkbox">
        <input type="checkbox" name="f.${k}" ${on.has(k) ? "checked" : ""}> ${esc(c.fields[k])}</label>`).join("")}</div>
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

const readFieldPicker = form => ALL_FIELDS.filter(k => form.elements[`f.${k}`]?.checked);

function itemTextSelect(name, selected, defaultLabel = null) {
  return `<select name="${name}">${defaultLabel ? `<option value="">${esc(defaultLabel)}</option>` : ""}
    ${Object.entries(ITEM_TEXT).map(([k, v]) => `<option value="${k}" ${k === selected ? "selected" : ""}>${esc(v)}</option>`).join("")}</select>`;
}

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
    const cfg = game.settings.get(MODULE_ID, "description") ?? {};
    const div = document.createElement("div");
    div.innerHTML = `
      <p class="hint">What a <b>picture and description</b> tap shows. Tick a category for all of it, or open it
        (<i class="fa-solid fa-chevron-down"></i>) to pick single fields. Each mini can override this in its assign/reassign dialog.</p>
      <fieldset><legend>Characters &amp; monsters</legend>${fieldPickerHTML(defaultFields())}</fieldset>
      <fieldset><legend>Items</legend><div class="form-group"><label>Show</label>
        <div class="form-fields">${itemTextSelect("itemText", ITEM_TEXT[cfg.itemText] ? cfg.itemText : "chat")}</div></div>
        <p class="hint">Unidentified items always show their unidentified name, unless a mini is set to the full description.</p></fieldset>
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
    await game.settings.set(MODULE_ID, "description", { fields: readFieldPicker(form), itemText: form.elements.itemText.value });
  }

  static async #onReset() {
    await game.settings.set(MODULE_ID, "description", game.settings.settings.get(`${MODULE_ID}.description`).default);
    this.render();
  }
}

/* -------------------------------------------- */
/*  Assign dialog                               */
/* -------------------------------------------- */

/** Ask the GM what a tag should be: pick an actor, or drag in any Actor/Item/Macro. Returns {uuid,label} or null. */
async function promptAssign(uid, { label = "", currentUuid = null, action = "", fields = null, itemText = "", title = "New mini detected" } = {}) {
  const actors = game.actors.filter(a => a.isOwner);
  const byType = Object.groupBy(actors, a => a.type);
  const typeOrder = Object.keys(byType).sort((a, b) => (a === "character" ? -1 : b === "character" ? 1 : a.localeCompare(b)));
  const typeLabel = t => game.i18n.localize(CONFIG.Actor.typeLabels?.[t] ?? t);
  let current = currentUuid ? await fromUuid(currentUuid) : null;
  const options = (current && !actors.includes(current)
    ? `<option value="${current.uuid}" selected>${esc(current.name)} (${current.documentName})</option>` : "")
    + typeOrder.map(t => `<optgroup label="${esc(typeLabel(t))}">${
      byType[t].sort((a, b) => a.name.localeCompare(b.name))
        .map(a => `<option value="${a.uuid}" ${a === current ? "selected" : ""}>${esc(a.name)}</option>`).join("")}</optgroup>`).join("");

  const result = await DialogV2.prompt({
    window: { title, icon: "fa-solid fa-chess-knight" },
    classes: ["duel-minis-assign"],
    position: { width: 440 },
    content: `
      <p>Tag <span class="dm-uid">${esc(uid)}</span>: what is this mini?</p>
      <div class="dm-drop"><i class="fa-solid fa-hand-pointer"></i> Drag an <b>Actor</b>, <b>Item</b> or <b>Macro</b> here
        from the sidebar or a compendium, or choose an actor below.</div>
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
        <div class="dm-for-item form-group"><label>Item text</label><div class="form-fields">${
          itemTextSelect("itemText", itemText, `Default: ${ITEM_TEXT[itemTextFor(null)]}`)}</div></div>
      </fieldset>`,
    render: (event, dialog) => {
      const zone = dialog.element.querySelector(".dm-drop");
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
          `<option class="dm-dropped" value="${doc.uuid}">${esc(doc.name)} (${doc.documentName}${doc.pack ? ", compendium" : ""})</option>`);
        select.value = doc.uuid;
        zone.innerHTML = `<i class="${TYPE_ICONS[doc.documentName]}"></i> ${esc(doc.name)}`;
        sync();
      });
    },
    ok: {
      label: "Assign", icon: "fa-solid fa-check",
      callback: (event, button) => {
        const f = button.form.elements;
        const picked = readFieldPicker(button.form);
        const same = picked.join() === defaultFields().sort((a, b) => ALL_FIELDS.indexOf(a) - ALL_FIELDS.indexOf(b)).join(); // = default → keep following it
        return {
          uuid: f.uuid.value, label: f.label.value.trim(), action: f.action.value || null,
          fields: same ? null : picked, sections: null, itemText: f.itemText.value || null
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
    notify("warn", "drop an Actor, Item or Macro.");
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

  // Centre of the GM's view if they're looking at that scene, otherwise the scene's centre.
  const rect = scene.dimensions.sceneRect;
  const centre = onCanvas
    ? { x: Math.clamp(canvas.stage.pivot.x, rect.left, rect.right), y: Math.clamp(canvas.stage.pivot.y, rect.top, rect.bottom) }
    : { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };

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

/** Spiral outward from `centre` over grid cells until we find a spot not overlapping another token. */
function findFreeSpot(scene, tokenDoc, centre) {
  const size = scene.dimensions.size;
  const w = tokenDoc.width * size;
  const h = tokenDoc.height * size;
  const rect = scene.dimensions.sceneRect;
  const others = scene.tokens.map(t => ({ x: t.x, y: t.y, w: t.width * size, h: t.height * size }));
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
  busy = true; // taps that happen while we're writing shouldn't also place a token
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
        Run this again after levelling up to refresh the library copy. Other worlds fall back to matching by name.</p>`,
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
      return {
        uid, label: b.label, name: doc?.name ?? (b.tag?.name ? `⚠ ${b.tag.name} (not in this world)` : "⚠ missing"),
        missing: !doc, img: doc?.img ?? "icons/svg/mystery-man.svg", type: doc?.documentName ?? "",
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
              <a data-action="flip" data-tooltip="Switch which one this mini uses"><i class="fa-solid fa-right-left"></i> switch</a></small>` : ""}</td>
          <td>${r.type ? `<i class="${TYPE_ICONS[r.type]}" data-tooltip="${r.type}"></i>` : ""}
              ${r.fromTag ? `<i class="fa-solid fa-sd-card" data-tooltip="Comes from the sticker (not assigned in this world)"></i>`
                : r.written ? `<i class="fa-solid fa-tag" data-tooltip="Written to the tag: works in other worlds"></i>` : ""}
              ${r.action ? `<i class="${TAP_ACTIONS[r.action].icon}" data-tooltip="When tapped: ${esc(TAP_ACTIONS[r.action].label)}"></i>` : ""}</td>
          <td class="dm-uid">${esc(r.uid)}</td>
          <td class="dm-actions">
            ${r.missing ? "" : `<a data-action="use" data-tooltip="Do what a tap does, now"><i class="fa-solid fa-play"></i></a>`}
            <a data-action="reassign" data-tooltip="Reassign (or drag an Actor, Item or Macro onto this row)"><i class="fa-solid fa-pen-to-square"></i></a>
            ${r.missing ? "" : `<a data-action="write" data-tooltip="Write to tag (use this mini in other worlds)"><i class="fa-solid fa-tag"></i></a>`}
            <a data-action="remove" data-tooltip="Forget this tag"><i class="fa-solid fa-trash"></i></a>
          </td></tr>`).join("")
      : `<tr><td colspan="5" class="dm-empty">No minis assigned yet. Tap a mini with an NFC sticker on the reader to assign it.</td></tr>`;

    const div = document.createElement("div");
    div.innerHTML = `
      <div class="dm-status"><span class="dm-dot ${dot}"></span><span>${status}</span>
        <span class="dm-buttons">${findBtn ? `<button type="button" data-action="findReader"><i class="fa-solid fa-magnifying-glass"></i> Find my reader</button>` : ""}
        <button type="button" data-action="reconnect" data-tooltip="${esc(Bridge.url ?? "")}"><i class="fa-solid fa-rotate"></i> Reconnect</button></span></div>
      <p class="hint">Reassign a mini with <i class="fa-solid fa-pen-to-square"></i> or by dragging an Actor, Item or Macro onto its row.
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
    if (doc) await tapDocument(doc, b);
  }

  static async #onFlip(event, target) {
    const uid = target.closest("tr").dataset.uid;
    const b = Bindings.get(uid);
    if (!b?.choice) return;
    await Bindings.set(uid, { choice: { ...b.choice, use: b.choice.use === "tag" ? "world" : "tag" } });
  }

  static async #onReassign(event, target) {
    const uid = target.closest("tr").dataset.uid;
    const b = Bindings.get(uid);
    const { doc } = await effectiveDoc(b);
    const picked = await promptAssign(uid, { label: b?.label, currentUuid: b?.uuid ?? doc?.uuid, action: b?.action,
      fields: b?.fields ?? (b?.sections ? fieldsFor(b) : null), itemText: ITEM_TEXT[b?.itemText] ? b.itemText : "", title: "Reassign mini" });
    if (!picked) return;
    const same = picked.uuid === b?.uuid;
    await Bindings.set(uid, { ...picked, written: same ? b.written : null, choice: explicitChoice(b, picked.uuid) });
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
  Bridge.connect();
});
