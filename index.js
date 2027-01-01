/**
 * FF5 Verified State Tracker (VST) v0.25.0
 * "The model narrates. A second call fills a forced template. The plugin disposes."
 *
 * Architecture
 *  0. PRE-FLIGHT  - (dice system, optional) before the main call a judge lists the checks the reply will need: the player's
 *                   action plus up to 2 NPC actions. The plugin rolls each d20 with JS RNG and freezes the results per user
 *                   message; the main call is told the outcomes up front, so a roll is never decided after the story.
 *  1. MAIN call   - the creative model writes ONLY the story. It is given a read-only ledger,
 *                   plugin-rolled dice and pre-resolved outcomes. It never writes state.
 *  2. EXTRACT call- after the reply, a separate low-temperature call receives the ledger, the new
 *                   reply and a forced JSON template (one block per enabled module) and fills it.
 *  3. ENGINE      - the filled template is normalized into proposals and validated by deterministic
 *                   engines (caps, bond math, dice, presence checks). Only validated changes commit.
 *  State lives in chat metadata, with per-message snapshots for swipe / edit / delete rollback.
 *  RPG LEVELS (opt-in module "levels"): the extractor only classifies fights and work; the engine alone computes levels and XP
 *                   (combat is the main source, work is tiny and capped, quests pay nothing, levels never drop by game mechanics).
 *  CHARACTER REGISTRY (opt-in module "registry", absorbed from the standalone Character Registry Tracker): a fact sheet per character,
 *                   relationships between characters and world notes, filled by its own extractor call every N messages and always injected.
 *                   It is a knowledge base kept in the chat file (not rolled back by swipes), see the block "Character registry" below.
 */
import { getContext, extension_settings } from '../../../extensions.js';
import { eventSource, event_types, extension_prompt_roles, extension_prompt_types, saveSettingsDebounced } from '../../../../script.js';
import { esc, isObj, asArr, clamp, withTimeout, newDebug, resetDebugAttempts, recordDebugAttempt, row, chk, nin, sel, grp, matchName, nameTokens, extractJsonObjectLoose } from './util.js';
import { REG_DEFAULTS, regActive, regPlan, regResolveName, regMergeEntity, regDeleteEntity, bindRegistryHost, bindRegistryActions, registrySettingsHtml, bindRegistrySettings, regGet, regSave, regEmpty, regInject, regSchedule, regOnChatChanged, regMigrateSettings, regWarnOldPlugin, regRerender, regDebug, regBadge, regStamp, registryBody, regHoldRender } from './registry.js';
export * from './registry.js';

const MODULE_NAME = 'ff5_verified_tracker';
const EXT_PROMPT_KEY = 'FF5_VST_STATE';
const STATE_VERSION = 2;
const $ = typeof window !== 'undefined' ? window.jQuery : null;

const DEFAULT_SETTINGS = {
    enabled: true,
    rollsEnabled: true,     // dice system: pre-flight judge, JS rolls, binding outcomes (off = fully hidden and unused)
    injectionDepth: 1,
    snapshotLimit: 60,
    perMessageUi: true,
    panelOpen: false,
    floatingPanelPos: { top: 80, left: null, width: 380, height: 560 },
    // extractor
    profileId: '',          // '' = current connection (generateRaw); otherwise a Connection Manager profile id
    temperature: 0.2,
    maxTokens: 2048,        // reasoning tokens count toward this on reasoning models (Basalt / Muse Glimmer), so the JSON itself needs headroom
    retries: 2,             // extra attempts after the first (retries get a larger token budget and a stricter prompt)
    contextMessages: 1,     // earlier AI replies sent to the extractor as context
    timeoutSec: 150,
    useSchema: true,        // ask the API for JSON-schema output (current connection only; falls back automatically when unsupported)
    stripStray: true,       // remove state blocks the main model wrote anyway
    waitBeforeSend: true,   // hold the next generation until the pending extraction commits
    ui: { events: true, msgBlock: 'always' }, // panel display preferences (global): the "This turn" dropdown, the block under each reply
    focus: { mode: 'focus', recent: 8, notebookFull: 6, budget: 2500 }, // what the narrator ledger lists: see "Focus" below
    registry: { ...REG_DEFAULTS }, // module "registry": global settings (defaults live in registry.js)
    levelDefaults: { pace: 1, activityCap: 0.05, partyShare: 0.6, numbersInProse: false, combatMult: 1, gapPower: 1.2, gapMax: 10 }, // RPG levels: defaults for chats that have no settings of their own
};

export const MODULES = ['bonds', 'inventory', 'notebook', 'threads', 'agendas', 'thoughts', 'dnd', 'physics', 'factions', 'quests', 'levels', 'registry'];
/** Modules that start OFF. Every other module starts ON (a missing key means on), so an opt-in module must be tested with === true. */
const OPT_IN = ['levels', 'registry'];
const isOn = (modules, m) => (OPT_IN.includes(m) ? modules?.[m] === true : modules?.[m] !== false);
const PANEL_MODULES = MODULES.filter((m) => m !== 'dnd'); // 'dnd' is the global "Dice system" extension setting

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
const nk = (s) => norm(s).replace(/\s+/g, '_');
const sign = (n) => (n > 0 ? `+${n}` : `${n}`);
const jclone = (o) => JSON.parse(JSON.stringify(o));
const str = (v) => (v == null ? '' : String(v)).replace(/\s+/g, ' ').trim();
/**
 * "the player" / "player character" -> the user's name, in text that reaches the narrator or is stored as state. The narrator copies the words
 * it is given, so one stray "the player" in the ledger turns up in the story. A bare "player" stays ("chess player", "piano player").
 */
export function scrubUser(text, name) {
    const n = String(name ?? '').trim();
    if (!n || /^the player$/i.test(n)) return text;
    return String(text ?? '')
        .replace(/\b(?:the\s+)?player\s+character\b/gi, () => n)
        .replace(/\bthe\s+player\b(?!\s+piano)/gi, () => n);
}
/** Our own static prompt text names the user's character instead of "the player": the extractor copies wording into the free text it writes. */
export function userRole(text, name) {
    const n = String(name ?? '').trim() || 'the user';
    return String(text ?? '').replace(/\bthe player character\b/gi, () => n).replace(/\bplayer character\b/gi, () => n).replace(/\bthe player\b/gi, () => n).replace(/\bplayer\b/gi, () => n);
}
const THREAD_WORDS = 20;
const THREAD_PER_NPC = 4;
const THREAD_PER_TURN = 3;
const THREAD_OPEN_MAX = 30;
const THREAD_KEEP_RESOLVED = 5;
const THREAD_SETTLED_TURNS = 30; // a settled thread is forgotten after this many replies
const THREAD_RECENT_DUP = 10; // ...and until then it stops the same promise from being opened again
const THREAD_ICON = { promise: '🤝', debt: '💰', secret: '🤫', request: '❓' };
const AGENDA_SCENE_RUN = 3; // replies in the scene after which an unfinished plan counts as overtaken
const STANDING_WORDS = 25;
const STANDING_CAP = 3;
/** At most n words (a line the model wrote too long is cut, not rejected). */
export const clipWords = (text, n) => { const w = String(text ?? '').trim().split(/\s+/).filter(Boolean); return w.length > n ? `${w.slice(0, n).join(' ')}…` : w.join(' '); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));


function hashStr(str_) {
    let h = 5381;
    const s = String(str_ ?? '');
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36) + ':' + s.length;
}

/** Unbiased d20 from the platform CSPRNG. This is the only source of dice in the plugin. */
export function rollD20() {
    if (typeof globalThis.crypto?.getRandomValues !== 'function') throw new Error('no secure random source (crypto.getRandomValues) in this browser');
    const a = new Uint32Array(1);
    do { crypto.getRandomValues(a); } while (a[0] >= 4294967280); // 20 * 214748364
    return (a[0] % 20) + 1;
}

export function getSettings() {
    // ONE stable object: settings handlers keep a reference to it (const cfg = getSettings()), so it must never be replaced.
    let cur = extension_settings[MODULE_NAME];
    if (!cur || typeof cur !== 'object') cur = extension_settings[MODULE_NAME] = {};
    for (const [k, d] of Object.entries(DEFAULT_SETTINGS)) {
        if (cur[k] === undefined) cur[k] = d !== null && typeof d === 'object' ? JSON.parse(JSON.stringify(d)) : d; // nested defaults are copied, never shared
    }
    return cur;
}

/** The dice system is a global extension setting; it overrides the per-chat 'dnd' module flag everywhere. */
const diceOn = () => !!getSettings().rollsEnabled;
const modulesOf = (s) => ({ ...s.settings.modules, dnd: diceOn() });

const getChatKey = () => { try { return String(getContext().chatId ?? ''); } catch { return ''; } };

/* ------------------------------------------------------------------ */
/* State model                                                         */
/* ------------------------------------------------------------------ */

/** Stores that live BESIDE the state and survive rollback: per-message snapshots, cached extractions, pre-rolled checks, rolls the user removed,
 * and the user's level edits / fixed NPC levels (kept here because settings are restored from snapshots on rollback). */
export const STORES = ['snapshots', 'cache', 'preflight', 'dismissed', 'levelEdits', 'levelCodex', 'levelDisguise', 'aliases', 'ignored'];
const keepStores = (st, ...drop) => Object.fromEntries(STORES.filter((k) => !drop.includes(k)).map((k) => [k, st[k]]));

export function emptyState(prevSettings) {
    const modules = {};
    for (const m of MODULES) modules[m] = !OPT_IN.includes(m);
    return {
        version: STATE_VERSION,
        turn: 0,
        lastProcessedMesId: null,
        location: '',
        bonds: {},
        inventory: { items: [], titles: [], skills: [], status: [] },
        gmNotebook: [],
        threads: [],
        threadSeq: 0,
        agendas: {},
        npcInfo: {},
        factions: {},
        quests: [],
        levels: emptyLevels(),
        thoughts: [],
        dndLog: [],
        physics: { env: '', physics: '', updatedTurn: 0, loc: '' },
        npcLocations: {},
        lastCommit: null,
        touched: {},     // section id -> turn it last changed
        proposalsRejected: 0,
        snapshots: {},   // mesId -> { h: textHash, s: post-state }
        cache: {},       // textHash -> { m: validated-input markers }  (so replays never re-call the LLM)
        preflight: {},   // user-message key -> pre-rolled checks { status, checks[] } (frozen: survives swipes / replays)
        dismissed: {},   // roll id -> 1: rolls the user removed; rebuilds and swipes never log them again
        levelEdits: {},  // id -> { id, atTurn, target, level, xpPct }: the user's level edits (replayed after rollbacks / rebuilds)
        levelCodex: {},  // name key -> { name, lo, hi }: NPC / foe levels fixed by the user
        aliases: {},     // name key -> the name it was merged into (the user's merges: later reports under the old spelling land on the right character)
        ignored: {},     // name key -> { name, turn }: characters the user removed; nothing reported about them is recorded again (Cast > Ignored lists them)
        levelDisguise: {}, // 'player' | party / foe key -> { level, label, hide }: what others perceive (the real level is never changed)
        settings: prevSettings ? jclone(prevSettings) : { modules },
    };
}

/** State without the side stores (deep clone). */
function core(state) {
    const rest = { ...state };
    for (const k of STORES) delete rest[k];
    return jclone(rest);
}

const withStore = (base, st) => ({ ...base, ...keepStores(st) });

export function fillDefaults(st) {
    const def = emptyState();
    for (const k of Object.keys(def)) if (st[k] === undefined) st[k] = def[k];
    if (!st.settings || !st.settings.modules) st.settings = def.settings;
    for (const m of MODULES) if (st.settings.modules[m] === undefined) st.settings.modules[m] = !OPT_IN.includes(m);
    fillLevels(st);
    return st;
}

export function getState() {
    const ctx = getContext();
    if (!ctx.chatMetadata) return emptyState();
    let st = ctx.chatMetadata[MODULE_NAME];
    if (!st || typeof st !== 'object' || (st.version !== STATE_VERSION && st.version !== 1)) {
        st = emptyState();
        ctx.chatMetadata[MODULE_NAME] = st;
    } else {
        st.version = STATE_VERSION; // v1 -> v2 is purely additive; fillDefaults adds the new keys
        fillDefaults(st);
    }
    return st;
}

export function putState(st) {
    const ctx = getContext();
    ctx.chatMetadata[MODULE_NAME] = st;
    ctx.saveMetadataDebounced?.();
}

/* ------------------------------------------------------------------ */
/* Derived values (never model-sourced)                                */
/* ------------------------------------------------------------------ */

export function tierWord(b) {
    if (b <= -3) return 'hostile';
    if (b <= 2) return 'neutral';
    if (b <= 7) return 'warm';
    if (b <= 15) return 'trusting';
    return 'devoted';
}

/** Bond -> shift of the target number when the player acts ON that NPC (negative = easier). Single source for the maths AND the legend. */
export const BOND_DC = { high: [[15, -4], [8, -2], [4, -1]], low: [[-5, 4], [-3, 2]] };
export function dcModForBond(b) {
    for (const [min, m] of BOND_DC.high) if (b >= min) return m;
    for (const [max, m] of BOND_DC.low) if (b <= max) return m;
    return 0;
}

/** Physical-affection gate from the Relationships RPG prompt. */
/** The same rule as gateFor, in fewer words for the narrator ledger. */
export function gateShort(b) {
    if (b >= 12) return 'intimacy ok';
    if (b >= 8) return 'kissing ok';
    if (b >= 5) return 'hand-holding, sustained touch ok';
    if (b >= 2) return 'hug / brief shoulder touch only';
    return 'no affectionate touch';
}
export function gateFor(b) {
    if (b >= 12) return 'full intimacy allowed';
    if (b >= 8) return 'romantic kissing allowed';
    if (b >= 5) return 'hand-holding / sustained touch allowed';
    if (b >= 2) return 'friendly hug / brief shoulder touch only';
    return 'no affectionate touch';
}

/* ---------- open threads: promises, debts, secrets and requests that belong to a named NPC ---------- */

const sameThread = (a, b) => {
    const x = tokens(a);
    const y = tokens(b);
    if (!x.size || !y.size) return norm(a) === norm(b);
    let shared = 0;
    for (const w of x) if (y.has(w)) shared++;
    return shared / Math.min(x.size, y.size) >= 0.75;
};
export const openThreads = (s) => (s.threads || []).filter((t) => t.status === 'open');

/**
 * Reports from the extractor become threads (new ones need the NPC to be in this reply; a settled one needs its id). Bounded: 4 open per NPC,
 * 3 new per reply, 30 open in all, the 10 newest settled ones are kept.
 */
export function applyThreads(s, markers, { turn, narr, isUser, events, rej }) {
    s.threads ??= [];
    s.threadSeq ??= 0;
    let added = 0;
    for (const m of markers) {
        if (m.key !== 'THREAD') continue;
        const [id, npc, kindRaw, textRaw, status] = m.args;
        if (status === 'resolved') {
            const t = s.threads.find((x) => x.id === id && x.status === 'open');
            if (!t) { rej('THREAD_UNKNOWN', `"${id}" is not an open thread`); continue; }
            t.status = 'resolved';
            t.resolvedTurn = turn;
            events.push(`thread settled: ${t.npc} (${t.kind}) — ${t.text}`);
            continue;
        }
        if (!npc || isUser(npc)) { rej('THREAD_TARGET', `"${npc}" is not an NPC`); continue; }
        if (!isPresent(npc, [narr])) { rej('THREAD_NOT_IN_TEXT', `${npc} is not in the reply`); continue; }
        const text = clipWords(textRaw, THREAD_WORDS);
        if (!text) continue;
        const open = openThreads(s);
        const justSettled = s.threads.filter((x) => x.status === 'resolved' && turn - (x.resolvedTurn ?? 0) <= THREAD_RECENT_DUP);
        if ([...open, ...justSettled].some((x) => nk(x.npc) === nk(npc) && sameThread(x.text, text))) { rej('THREAD_DUPLICATE', `${npc}: that thread is already open or was just settled`); continue; }
        if (open.filter((x) => nk(x.npc) === nk(npc)).length >= THREAD_PER_NPC) { rej('THREAD_CAP', `${npc} already has ${THREAD_PER_NPC} open threads: settle one first`); continue; }
        if (open.length >= THREAD_OPEN_MAX || added >= THREAD_PER_TURN) { rej('THREAD_CAP', 'too many threads at once'); continue; }
        s.threads.push({ id: `t${++s.threadSeq}`, npc: String(npc).trim(), kind: THREAD_KINDS.includes(kindRaw) ? kindRaw : 'promise', text, status: 'open', turn });
        added++;
        events.push(`thread: ${npc} (${THREAD_KINDS.includes(kindRaw) ? kindRaw : 'promise'}) — ${text}`);
    }
    s.threads = s.threads.filter((x) => x.status === 'open' || turn - (x.resolvedTurn ?? turn) <= THREAD_SETTLED_TURNS);
    const settled = s.threads.filter((x) => x.status === 'resolved');
    if (settled.length > THREAD_KEEP_RESOLVED) {
        const gone = new Set(settled.slice(0, settled.length - THREAD_KEEP_RESOLVED));
        s.threads = s.threads.filter((x) => !gone.has(x));
    }
}

/** The titles / skills / statuses that apply to a task area, with where each comes from (kind: title | skill | status). */
export function modBreakdown(s, domain) {
    const d = norm(domain) || 'any';
    const out = [];
    for (const [kind, list] of [['title', s.inventory.titles], ['skill', s.inventory.skills], ['status', s.inventory.status]]) {
        for (const e of list) {
            const ed = norm(e.domain) || 'any';
            if ((ed === 'any' || ed === d) && e.mod) out.push({ name: e.name, kind, mod: e.mod });
        }
    }
    if (WOUND_DOMAINS.includes(d) && woundsOn(s) && woundMod(s.levels?.player)) out.push({ name: WOUND_NAMES[woundOf(s.levels.player)], kind: 'wound', mod: woundMod(s.levels.player) });
    return out;
}
/** Buffs add up to at most +2, debuffs to at most -2. */
export const appliedMods = (src) => clamp(src.filter((e) => e.mod > 0).reduce((a, e) => a + e.mod, 0), 0, 2) + clamp(src.filter((e) => e.mod < 0).reduce((a, e) => a + e.mod, 0), -2, 0);
export const modsFor = (s, domain) => appliedMods(modBreakdown(s, domain));

function modSummary(s) {
    const doms = new Set();
    for (const e of [...s.inventory.titles, ...s.inventory.skills, ...s.inventory.status]) if (e.mod) doms.add(norm(e.domain) || 'any');
    return [...doms].map((d) => ({ d, m: modsFor(s, d) })).filter((x) => x.m !== 0);
}

export function tierFor(roll, delta) {
    if (roll === 20 || delta >= 8) return 'Critical Success';
    if (roll === 1 || delta <= -8) return 'Critical Failure';
    if (delta >= 0) return 'Success';
    if (delta >= -3) return 'Near Miss';
    return 'Failure';
}

/** Did the check succeed? (Success / Critical Success). Narration is compared with the dice by side, not by tier. */
export const isWin = (tier) => /success/i.test(String(tier));

/** Dice math: roll + the player's mods vs. the DC. A player's DC is shifted by the target NPC's bond; NPC checks get neither. */
export function resolveRoll(s, { roll, dc, domain, target, player, who, actorRank, targetRank }) {
    const tb = player && target ? s.bonds[nk(target)] : null;
    const dcMod = tb ? dcModForBond(tb.bond) : 0;
    const mods = player ? modsFor(s, domain) : npcWoundMod(s, who, normDomain(domain));
    // combat checks also weigh the LEVELS of both sides (and the allies / foes around them) when the level system is on
    const dom = normDomain(domain);
    const lvlDom = dom === 'combat' || ((dom === 'stealth' || dom === 'physical') && levelCfg(s).levelDomains === 'wide');
    const lvl = lvlDom ? combatMatchup(s, { kind: player ? 'player' : 'npc', who, target, actorRank, targetRank, domain: dom }) : null;
    const lvlMod = lvl ? lvl.shift : 0;
    let need = clamp(dc + dcMod + lvlMod, TARGET_MIN, TARGET_MAX); // the number to reach: base difficulty + bond shift + level matchup, kept within the allowed range
    let delta = roll + mods - need;
    let tier = tierFor(roll, delta);
    if (lvl?.auto === 'win') { // a foe far below the actor: the friendly side cannot fail (a natural 20 is still a flourish)
        need = TARGET_MIN;
        delta = roll === 20 ? Math.max(8, roll + mods - need) : clamp(roll + mods - need, 0, 7);
        tier = roll === 20 ? 'Critical Success' : 'Success';
    } else if (lvl?.auto === 'fail') { // a foe far below its target cannot hurt it (never the other way round)
        need = TARGET_MAX;
        delta = clamp(roll + mods - need, -7, -4);
        tier = 'Failure';
    }
    // bond / modSrc / lvl are the SOURCES of dcMod / mods / lvlMod, frozen with the roll so the card can explain every number
    return { dcMod, lvlMod, lvl, mods, need, delta, tier, bond: tb ? tb.bond : null, modSrc: player ? modBreakdown(s, domain) : [] };
}

/** Difficulty bands -> one canonical DC each (midpoints of the preset's Easy 1-5 / Mod 5-10 / Hard 10-15 / Impossible 15-20). */
/** The number you must reach is always kept in this range: 2 or less would be no challenge, above 18 only a natural 20 could win. */
export const TARGET_MIN = 2;
export const TARGET_MAX = 18;
export const DIFFICULTY_DC = { easy: 3, moderate: 8, hard: 13, impossible: 18 };
const bandOf = (dc) => Object.keys(DIFFICULTY_DC).find((k) => DIFFICULTY_DC[k] === dc) || 'custom';

export function difficultyToDc(raw) {
    const t = norm(raw);
    if (/^\d+$/.test(t)) return clamp(parseInt(t, 10), TARGET_MIN, TARGET_MAX);
    if (/^imp/.test(t)) return DIFFICULTY_DC.impossible;
    if (/^(hard|diff)/.test(t)) return DIFFICULTY_DC.hard;
    if (/^(mod|med|normal|avg|average)/.test(t)) return DIFFICULTY_DC.moderate;
    if (/^(easy|simple)/.test(t)) return DIFFICULTY_DC.easy; // 'trivial' is deliberately NaN: no check
    return NaN;
}

const DOMAINS = ['social', 'combat', 'stealth', 'knowledge', 'survival', 'craft', 'magic', 'physical', 'any'];
const DOMAIN_SYNONYMS = [
    [/pers|charm|decep|intimid|coerc|flirt|seduc|speech|diplom|bargain|social/, 'social'],
    [/fight|melee|weapon|shoot|archery|combat|attack|brawl/, 'combat'],
    [/sneak|stealth|thief|steal|hide|lockpick|pick lock/, 'stealth'],
    [/lore|invest|science|knowledge|history|medic|research|analy/, 'knowledge'],
    [/surviv|track|forag|hunt|endur/, 'survival'],
    [/craft|repair|build|forge|cook|engineer/, 'craft'],
    [/magic|arcane|spell|ritual|occult/, 'magic'],
    [/athlet|strength|climb|jump|swim|run|physical|acrobat|dodge/, 'physical'],
];
export function normDomain(raw) {
    const t = norm(raw);
    if (!t) return 'any';
    if (DOMAINS.includes(t)) return t;
    for (const [re, d] of DOMAIN_SYNONYMS) if (re.test(t)) return d;
    return 'any';
}

/* ------------------------------------------------------------------ */
/* RPG levels (opt-in module "levels")                                  */
/* ------------------------------------------------------------------ */
/*
 * The model never sees or sets a level or an XP value. The extractor only reports classified facts
 * (who was fought, how strong it looked, how it ended, what work was done); every number is computed here.
 * Level and XP only ever go UP through game mechanics. The only way down is an explicit user edit
 * (the `levelEdits` side store), which is applied before the turn's invariant snapshot is taken.
 */
export const LEVEL_MIN = 1;
export const LEVEL_MAX = 999;

export const RANKS = [
    { id: 'weak', name: 'Weak', lo: 1, hi: 10 },
    { id: 'trained', name: 'Trained', lo: 11, hi: 30 },
    { id: 'veteran', name: 'Veteran', lo: 31, hi: 55 },
    { id: 'elite', name: 'Elite', lo: 56, hi: 100 },
    { id: 'epic', name: 'Epic', lo: 101, hi: 200 },
    { id: 'heroic', name: 'Heroic', lo: 201, hi: 400 },
    { id: 'legendary', name: 'Legendary', lo: 401, hi: 700 },
    { id: 'mythic', name: 'Mythic', lo: 701, hi: 999 },
];
export const RANK_IDS = RANKS.map((r) => r.id);
export const ROLE_IDS = ['minion', 'standard', 'elite', 'boss'];
export const OUTCOME_IDS = ['defeated', 'escaped', 'ongoing', 'lost'];
export const PLAYER_ROLE_IDS = ['main', 'assist', 'bystander'];
export const ACTIVITY_KINDS = ['craft', 'trade', 'study', 'training', 'labor'];

const MAX_FOES = 60;
export const PARTY_MAX = 6;
/** The reasons the story can give for a named foe growing stronger. How much each adds is a setting (growTrainingPct, ...). */
export const GROWTH_REASONS = ['training', 'battle', 'power_up'];
export const AUTO_GAP = 0.5;                   // a foe below 50% of the actor's level is trivial: the friendly side wins automatically
const SUPPORT_MAX = 3;                         // each helpful ally eases a combat check by 1, up to this
const OUTNUMBER_MAX = 3;                       // each foe beyond your side's size hardens it by 1, up to this
const FOE_EASE_MAX = 3;                        // a foe never gets more than this much ease from a level gap (no auto-wins for foes)
/**
 * Combat XP knobs (all user-pickable, per chat or as global defaults):
 *  combatMult   multiplies COMBAT XP only (pace multiplies all XP)
 *  gapPower     how steeply the payout grows with the level ratio when the foe is STRONGER than you (0 = flat, 1.2 = normal)
 *  gapMax       the most the stronger-foe bonus can multiply a fight by
 *  encounterCap the most of one level a single fight can pay (the "no skipping levels" ceiling); a turn pays at most this + 10%
 *  minionMult / eliteMult / bossMult   how much more (or less) a minion, elite or boss pays than a standard foe
 * Foes WEAKER than you always pay less and trivial ones pay nothing, whatever these are: otherwise farming weak foes would be the best XP.
 */
export const LEVEL_DEFAULTS = {
    pace: 1, activityCap: 0.05, partyShare: 0.6, numbersInProse: false, levelDomains: 'combat',
    combatMult: 1, gapPower: 1.2, gapMax: 10, encounterCap: 0.75, minionMult: 0.25, eliteMult: 2.5, bossMult: 5,
    // the level-up limiter: ON = at most one level-up per reply and the per-fight / per-turn XP ceilings; OFF = no limit (a kill can give several levels)
    limiter: true, turnCapPct: 0, // turnCapPct 0 = the per-fight ceiling + 10%
    maxKills: 6, decayInFight: true, decay: [100, 100, 75, 50, 25, 0], decayWindow: 20, // kills counted per reply; repeat-kill payouts (%) and how many turns they are remembered
    xpMode: 'curve', xpTable: null, // 'curve' = steepness + maximum; 'table' = your own percentages by level ratio (XP_ANCHORS)
    defeatedPct: 100, escapedPct: 15, mainPct: 100, assistPct: 50, bystanderPct: 0, // payout by outcome and by how much you took part
    activityUnitPct: 0.5, activitiesPerTurn: 2, // work: share of a level per activity, activities counted per reply
    questMainPct: 0, questSidePct: 0, // quest completion pays this share of a level (0 = quests pay nothing)
    skillPts: 1, skillCritPts: 2, skillTurnCap: 2, skillNeedMult: 4, skillDcBase: 3, // skill practice
    growTrainingPct: 4, growBattlePct: 6, growPowerUpPct: 15, growCooldown: 15, growMaxPct: 200, // NPC growth
    wounds: true, woundHeal: 8, // injury ladder (Hurt..Down) with roll penalties; out of a fight one step heals per this many replies
};

/** Named bundles of the combat XP knobs (the settings dialog applies one at a time). */
export const LEVEL_PRESETS = {
    combat: { label: 'Combat-focused (default)', activityCap: 0.05, combatMult: 1, gapPower: 1.2, gapMax: 10, encounterCap: 0.75, minionMult: 0.25, eliteMult: 2.5, bossMult: 5 },
    balanced: { label: 'Balanced (more from work)', activityCap: 0.15, combatMult: 1, gapPower: 1.2, gapMax: 10, encounterCap: 0.75, minionMult: 0.25, eliteMult: 2.5, bossMult: 5 },
    bold: { label: 'Bold (big risks pay big)', activityCap: 0.05, combatMult: 1.5, gapPower: 1.6, gapMax: 20, encounterCap: 1, minionMult: 0.25, eliteMult: 4, bossMult: 8 },
    slow: { label: 'Slow burn', activityCap: 0.05, combatMult: 0.5, gapPower: 0.8, gapMax: 5, encounterCap: 0.5, minionMult: 0.1, eliteMult: 2, bossMult: 3 },
    mass: { label: 'Mass battles (no limits)', limiter: false, maxKills: 500, decayInFight: false },
};

/**
 * Level settings with sane bounds. Precedence: built-in defaults < the global defaults (extension settings drawer) < this chat's own settings.
 * pace = XP multiplier, activityCap = most of one level work XP may supply, partyShare = share of a fight's XP an ally earns,
 * numbersInProse = "LitRPG mode" (the narrator may mention levels and XP).
 */
export function levelCfg(s) {
    let g = {};
    try { g = getSettings().levelDefaults || {}; } catch { g = {}; }
    const raw = { ...g, ...(s?.settings?.levels || {}) };
    const num = (v, lo, hi, def) => { const n = Number(v); return Number.isFinite(n) ? clamp(n, lo, hi) : def; };
    const encounterCap = num(raw.encounterCap, 0.1, 1, LEVEL_DEFAULTS.encounterCap);
    const gapPower = num(raw.gapPower, 0, 3, LEVEL_DEFAULTS.gapPower);
    const gapMax = num(raw.gapMax, 1, 50, LEVEL_DEFAULTS.gapMax);
    const pct = (v, lo, hi, def) => num(v, lo, hi, def) / 100;
    const int = (v, lo, hi, def) => Math.round(num(v, lo, hi, def));
    const decayRaw = Array.isArray(raw.decay) && raw.decay.length === 6 ? raw.decay : LEVEL_DEFAULTS.decay;
    const tableOk = Array.isArray(raw.xpTable) && raw.xpTable.length === XP_ANCHORS.length && raw.xpTable.every((n) => Number.isFinite(Number(n)));
    const limiter = raw.limiter !== false;
    return {
        pace: Number(raw.pace) > 0 ? num(raw.pace, 0.25, 8, LEVEL_DEFAULTS.pace) : LEVEL_DEFAULTS.pace,
        activityCap: num(raw.activityCap, 0, 0.2, LEVEL_DEFAULTS.activityCap),
        partyShare: num(raw.partyShare, 0, 1, LEVEL_DEFAULTS.partyShare),
        numbersInProse: raw.numbersInProse === true,
        levelDomains: raw.levelDomains === 'wide' ? 'wide' : 'combat', // 'wide': the level gap also shifts stealth and physical checks
        combatMult: num(raw.combatMult, 0.1, 10, LEVEL_DEFAULTS.combatMult),
        gapPower,
        gapMax,
        encounterCap,
        turnCap: Number(raw.turnCapPct) > 0 ? pct(raw.turnCapPct, 10, 100000, 100) : Math.min(1, encounterCap + 0.1), // a whole turn may pay a little more than one fight
        limiter,
        maxKills: int(raw.maxKills, 1, 500, LEVEL_DEFAULTS.maxKills),
        decayInFight: raw.decayInFight !== false,
        decay: decayRaw.map((n, i) => pct(n, 0, 1000, LEVEL_DEFAULTS.decay[i])),
        decayWindow: int(raw.decayWindow, 1, 200, LEVEL_DEFAULTS.decayWindow),
        xpMode: raw.xpMode === 'table' ? 'table' : 'curve',
        xpTable: tableOk ? raw.xpTable.map((n) => clamp(Number(n), 0, 100000) / 100) : xpTableDefault(gapPower, gapMax),
        outcomeMult: { defeated: pct(raw.defeatedPct, 0, 10000, 100), escaped: pct(raw.escapedPct, 0, 10000, 15), ongoing: 0, lost: 0 },
        partMult: { main: pct(raw.mainPct, 0, 10000, 100), assist: pct(raw.assistPct, 0, 10000, 50), bystander: pct(raw.bystanderPct, 0, 10000, 0) },
        activityUnit: pct(raw.activityUnitPct, 0, 100, 0.5),
        activitiesPerTurn: int(raw.activitiesPerTurn, 0, 50, LEVEL_DEFAULTS.activitiesPerTurn),
        questMain: pct(raw.questMainPct, 0, 10000, 0),
        questSide: pct(raw.questSidePct, 0, 10000, 0),
        skillPts: int(raw.skillPts, 0, 20, LEVEL_DEFAULTS.skillPts),
        skillCritPts: int(raw.skillCritPts, 0, 20, LEVEL_DEFAULTS.skillCritPts),
        skillTurnCap: int(raw.skillTurnCap, 0, 100, LEVEL_DEFAULTS.skillTurnCap),
        skillNeedMult: int(raw.skillNeedMult, 1, 100, LEVEL_DEFAULTS.skillNeedMult),
        skillDcBase: int(raw.skillDcBase, 0, 15, LEVEL_DEFAULTS.skillDcBase),
        grow: { training: pct(raw.growTrainingPct, 0, 1000, 4), battle: pct(raw.growBattlePct, 0, 1000, 6), power_up: pct(raw.growPowerUpPct, 0, 1000, 15) },
        growCooldown: int(raw.growCooldown, 0, 500, LEVEL_DEFAULTS.growCooldown),
        growMaxRatio: pct(raw.growMaxPct, 100, 10000, 200),
        wounds: raw.wounds !== false,
        woundHeal: int(raw.woundHeal, 1, 200, LEVEL_DEFAULTS.woundHeal),
        roleMult: { minion: num(raw.minionMult, 0, 1, LEVEL_DEFAULTS.minionMult), standard: 1, elite: num(raw.eliteMult, 1, 10, LEVEL_DEFAULTS.eliteMult), boss: num(raw.bossMult, 1, 25, LEVEL_DEFAULTS.bossMult) },
    };
}

/* ---------- pure maths ---------- */

/** XP needed to go from level L to L+1. */
export const needXp = (L) => Math.round(50 * clamp(Number(L) || 1, LEVEL_MIN, LEVEL_MAX) ** 1.6);
/** Equal-level standard fights needed per level. */
export const fightsPerLevel = (L) => 1.5 + 0.6 * Math.sqrt(clamp(Number(L) || 1, LEVEL_MIN, LEVEL_MAX));
/** XP of one equal-level standard fight. */
export const baseXp = (L) => needXp(L) / fightsPerLevel(L);
/** Total XP accumulated on reaching level L (from level 1). */
export function cumXp(L) { let t = 0; for (let i = 1; i < L; i++) t += needXp(i); return t; }

/* ---------- skill ranks ---------- */
/*
 * A skill is trained by USE, and only by verified use: the dice log. A skill gains practice from a successful, used roll of the PLAYER in the skill's
 * own domain, when the task was hard enough for the skill's rank (so easy tasks stop training a skilled hero), and never from an automatic
 * win (a trivial foe). Rank 1..10; the dice modifier stays inside the existing +2 cap and a rank never lowers it.
 */
export const SKILL_RANK_MAX = 10;
export const SKILL_RANK_NAMES = ['Novice', 'Novice', 'Apprentice', 'Apprentice', 'Adept', 'Adept', 'Expert', 'Expert', 'Master', 'Master'];
export const skillRankName = (rank) => SKILL_RANK_NAMES[clamp(rank, 1, SKILL_RANK_MAX) - 1];
/** Dice modifier a skill gives at a rank: ranks 1-5 give +1, ranks 6-10 give +2 (the plugin's existing cap for buffs). */
export const skillMod = (rank) => (rank >= 6 ? 2 : 1);
/** The rank a newly granted skill starts at: a story-granted +2 skill starts as an Expert-level one (rank 6), anything else at 1. */
export const initialSkillRank = (mod) => (Number(mod) >= 2 ? 6 : 1);
/** A skill's rank (skills made before the level system, or added by hand, get theirs from their modifier). */
export const skillRankOf = (e) => clamp(parseInt(e?.rank, 10) || initialSkillRank(e?.mod), 1, SKILL_RANK_MAX);
/** Practice points needed to go from `rank` to the next rank. */
export const skillNeed = (rank, mult = 4) => mult * rank;
/** The hardest task difficulty that is still too easy to teach a skill of this rank: it must be at least 3 + rank (moderate = 8 trains up to rank 5, hard = 13 up to rank 10). */
export const skillMinDc = (rank, base = 3) => base + rank;
/** How many skills the story may hand out: 3, plus one per 10 levels (never more than the plugin's list limit of 40). */
export const skillSlots = (level) => clamp(3 + Math.floor((Number(level) || 1) / 10), 3, 40);

export const rankOf = (level) => RANKS.find((r) => level <= r.hi) || RANKS[RANKS.length - 1];

/** XP multiplier for a foe of level E fought by a player of level P: 0 for trivial foes, up to x3 for far stronger ones. */
const ratioFactor = (r, power, max) => {
    if (r >= 1) return Math.min(r ** power, Math.max(1, max)); // stronger foe: the bigger the gap, the bigger the payout, up to the chosen maximum
    return r < 0.4 ? 0 : r ** 2.5;                             // weaker foe: always less, and nothing when trivial (no farming)
};
export function gapFactor(E, P, power = LEVEL_DEFAULTS.gapPower, max = LEVEL_DEFAULTS.gapMax) { return ratioFactor((E + 5) / (P + 5), power, max); }

/** The level ratios (foe / you, as (E+5)/(P+5)) at which you can set your own XP percentage in 'table' mode. Between them the payout follows a straight line in the log of the ratio. */
export const XP_ANCHORS = [0.25, 0.4, 0.5, 0.75, 1, 1.5, 2, 3, 5, 10, 20];
/** The table (as factors, 1 = 100%) that reproduces the curve at the anchors: the starting point when you switch to your own table. */
export const xpTableDefault = (power = LEVEL_DEFAULTS.gapPower, max = LEVEL_DEFAULTS.gapMax) => XP_ANCHORS.map((r) => Math.round(ratioFactor(r, power, max) * 100) / 100);
/** Payout factor for a level ratio from a table of factors aligned with XP_ANCHORS (flat beyond the first and last anchor). */
export function tableFactor(r, table) {
    const A = XP_ANCHORS;
    if (!(r > 0)) return table[0];
    if (r <= A[0]) return table[0];
    if (r >= A[A.length - 1]) return table[table.length - 1];
    let i = 0;
    while (r > A[i + 1]) i++;
    const t = (Math.log(r) - Math.log(A[i])) / (Math.log(A[i + 1]) - Math.log(A[i]));
    return table[i] + t * (table[i + 1] - table[i]);
}
/** What a foe of level E pays a fighter of level P, as a factor of one equal-level fight, with the chosen settings (curve or your own table). */
export function xpFactor(E, P, cfg) {
    return cfg.xpMode === 'table' ? tableFactor((E + 5) / (P + 5), cfg.xpTable) : gapFactor(E, P, cfg.gapPower, cfg.gapMax);
}

/** What one standard kill pays a fighter of level P for foes at several levels, with the given settings (the dialog's live preview). */
export function payoutCurve(P, cfg) {
    const need = needXp(P);
    return [0.5, 1, 1.5, 2, 3, 5, 10].map((k) => {
        const foeLevel = clamp(Math.round(P * k), LEVEL_MIN, LEVEL_MAX);
        const gap = xpFactor(foeLevel, P, cfg);
        const raw = baseXp(P) * gap * cfg.combatMult * cfg.pace;
        const cap = cfg.limiter ? cfg.encounterCap * need : Infinity;
        const xp = Math.min(raw, cap);
        return { foeLevel, gap, nominal: Math.round(raw), xp: Math.round(xp), share: xp / need, capped: raw > cap };
    });
}

/** How the narrator should treat a foe relative to the player (words only, never numbers). */
export function powerWord(P, E) {
    const r = (E + 5) / (P + 5);
    if (r < 0.4) return 'trivial';
    if (r < 0.8) return 'weaker';
    if (r <= 1.25) return 'even';
    if (r <= 2) return 'stronger';
    if (r < 6) return 'far stronger';
    return 'overwhelming';
}

function h32(v) { // FNV-1a, stable across sessions (used to pick a level inside a rank band)
    let h = 2166136261;
    const t = String(v ?? '');
    for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
}

/** Stable level inside a rank band for a given key. */
export function bandLevel(rankId, key) {
    const r = RANKS.find((x) => x.id === rankId) || RANKS[1];
    return r.lo + (h32(key) % (r.hi - r.lo + 1));
}

/** Level shift of a combat check's target number: positive = the defender is stronger = harder for the attacker. */
export const levelShift = (A, D) => clamp(Math.round(3 * Math.log2((D + 5) / (A + 5))), -6, 6);

/** Seed for a name's level inside its band: the same for "Goblin", "goblins" and the judge's first-contact estimate. */
const levelSeed = (name) => nk(itemKey(name));

/* ---------- tolerant normalizers for what the extractor reports ---------- */

/** A rank id, or '' for "unknown" / anything else (the judge uses this for foes that have not been seen yet). */
export const rankOrEmpty = (raw) => { const t = norm(raw); return RANK_IDS.find((id) => t === id || t.startsWith(id)) || ''; };

export const normRank = (raw) => { const t = norm(raw); return RANK_IDS.find((id) => t === id || t.startsWith(id)) || 'trained'; };
export const normRole = (raw) => { const t = norm(raw); return ROLE_IDS.find((id) => t === id || t.startsWith(id)) || 'standard'; };
export const normPlayerRole = (raw) => { const t = norm(raw); return PLAYER_ROLE_IDS.find((id) => t === id || t.startsWith(id)) || 'assist'; };
export function normOutcome(raw) {
    const t = norm(raw);
    const hit = OUTCOME_IDS.find((id) => t === id || t.startsWith(id));
    if (hit) return hit;
    if (/kill|slain|slay|won|victor|subdu|rout/.test(t)) return 'defeated';
    if (/flee|fled|retreat|escap/.test(t)) return 'escaped';
    return 'ongoing'; // unknown = no XP
}

/** The narration must show the foe actually going down (or yielding) near its name before a defeat can pay. */
const KILL_RE = /\b(kill(?:s|ed|ing)?|slay(?:s|ing)?|slew|slain|defeat(?:s|ed|ing)?|dies|died|dead|fall(?:s|en)?|fell|vanquish\w*|destroy\w*|crush\w*|subdu\w*|knock\w* out|knocked|unconscious|collaps\w*|rout\w*|surrender\w*|slaughter\w*|behead\w*|impal\w*|stab\w*|cut down|struck down|cleav\w*|decapitat\w*|execut\w*|dispatch\w*|finish\w*|lifeless|limp|slump\w*|perish\w*|shatter\w*|pierc\w*|run through|beaten|yield\w*)\b/i;

function foeNear(text, name, re) {
    const toks = norm(name).split(' ').filter((w) => w.length >= 3 && !NAME_STOP.has(w));
    return (toks.length ? toks : [norm(name)]).some((t) => t && nearVerb(text, t, re));
}

/* ---------- state shape ---------- */

function emptyLevels() {
    return {
        initialized: false, // the "set your starting level" prompt has been shown
        player: { level: LEVEL_MIN, xp: 0, totalXp: 0, activityXp: 0, ups: [], wound: 0, woundTurn: 0 },
        foes: {},           // key -> { name, named, rank, level, engineLevel, manual, unseen, firstTurn, lastTurn, defeated, defeatTurn, escTurn, kills, live, liveTurn }
        party: {},          // key -> { name, level, engineLevel, rank, xp, totalXp, joinedTurn, lastTurn, ups }  (allies who fight beside the player)
        alumni: {},         // key -> { name, level, xp, totalXp }: former members, so a returning ally keeps their level
        kills: {},          // kind key -> [{ t: turn, f: fight id }] (recent kills, for diminishing returns; older saves hold plain turn numbers)
        fight: null,        // the fight in progress: { id, startTurn, level (YOURS when it began), allies: { key: level }, lastTurn }
        fightSeq: 0,
        questPaid: {},      // quest objective key -> turn it paid (a quest pays once)
        questActive: {},    // quest key ('main' or the objective) -> the turn it was first seen active (so a completion can be verified)
        log: [],            // last 30 XP / edit events
        applied: {},        // levelEdits ids already applied to this state
    };
}

/** Ensures st.levels exists with the right shape. Repairs missing or wrongly typed containers (hand-edited imports, old snapshots). */
function fillLevels(st) {
    const d = emptyLevels();
    const wrong = (v, ref) => v === undefined || v === null || (Array.isArray(ref) ? !Array.isArray(v) : isObj(ref) ? !isObj(v) : typeof v !== typeof ref);
    if (!isObj(st.levels)) st.levels = d;
    for (const k of Object.keys(d)) if (wrong(st.levels[k], d[k])) st.levels[k] = d[k];
    for (const k of Object.keys(d.player)) if (wrong(st.levels.player[k], d.player[k])) st.levels.player[k] = d.player[k];
    const p = st.levels.player;
    p.level = clamp(parseInt(p.level, 10) || LEVEL_MIN, LEVEL_MIN, LEVEL_MAX);
    return st;
}

/* ---------- codex: user-fixed levels by NPC name (lo === hi) or by name range ---------- */

/**
 * The codex key that applies to a name. Exact entries first (the name, then its singular form). For unnamed kinds only, a
 * PATTERN entry (word: true) also applies to every name containing that word ("goblin" -> "goblin scout", "goblins").
 */
export const codexKeyFor = (codex, name, named = false) => {
    if (!codex) return null;
    const a = nk(name);
    if (codex[a] && !codex[a].word) return a;
    const b = nk(itemKey(name)); // singular form: "goblins" ~ "goblin"
    if (codex[b] && !codex[b].word) return b;
    if (!named) {
        for (const tok of norm(name).split(' ').filter((w) => w.length >= 3 && !NAME_STOP.has(w))) {
            for (const k of [nk(tok), nk(itemKey(tok))]) if (codex[k]?.word) return k;
        }
    }
    return null;
};
export const codexFor = (codex, name, named = false) => { const k = codexKeyFor(codex, name, named); return k ? codex[k] : null; };
/** The level a codex entry gives to a name: exact, or a stable level inside its range (a pattern uses each foe's own name as the seed). */
export function codexLevel(entry, name = '') {
    const lo = clamp(parseInt(entry.lo, 10) || LEVEL_MIN, LEVEL_MIN, LEVEL_MAX);
    const hi = clamp(parseInt(entry.hi, 10) || lo, lo, LEVEL_MAX);
    return lo === hi ? lo : lo + (h32(entry.word ? levelSeed(name || entry.name) : nk(entry.name)) % (hi - lo + 1));
}

const foeKey = (name, named) => (named ? nk(name) : nk(itemKey(name)));

/** Makes every foe record agree with the codex (codex always wins; removing an entry restores the engine level). */
export function syncCodex(s, codex) {
    fillLevels(s);
    const foes = s.levels.foes;
    const cx = codex || {};
    for (const [key, f] of Object.entries(foes)) {
        const c = codexFor(cx, f.name, f.named);
        if (c) { f.level = codexLevel(c, f.name); f.manual = true; }
        else if (f.manual) {
            if (f.unseen || f.engineLevel == null) { delete foes[key]; continue; }
            f.manual = false;
            f.level = f.engineLevel;
        }
        f.rank = rankOf(f.level).id;
    }
    for (const c of Object.values(cx)) { // placeholder so an NPC can be given a level BEFORE they appear
        if (!c?.name || c.word) continue; // a pattern is a rule, not a person: no placeholder
        if (Object.values(foes).some((f) => codexFor(cx, f.name, f.named) === c)) continue;
        if (s.levels.party[nk(c.name)]) continue; // already an ally: the codex only sets a joining level
        const level = codexLevel(c);
        foes[nk(c.name)] = { name: str(c.name).slice(0, 60), named: true, rank: rankOf(level).id, level, engineLevel: null, manual: true, unseen: true, firstTurn: null, lastTurn: null, defeated: false, defeatTurn: null, escTurn: null, kills: 0, live: 0, liveTurn: null };
    }
}

/* ---------- disguises (the impostor): what others perceive, kept apart from the real level ---------- */
/*
 * A character (you, an ally, a foe) can appear weaker than they are: { level, label, hide }. The ENGINE always uses the real level
 * (dice, XP, automatic wins). Only what the narrator and the extractor are told changes:
 *  - hide false (default): the narrator knows the truth, marked SECRET, and is told what others perceive;
 *  - hide true: the narrator is told only the apparent level (it cannot leak what it does not know; dice results still show the strength).
 * The disguises live in a side store (key 'player' or a party / foe key) so they survive rollbacks and rebuilds, and are copied onto the records here.
 */
export function syncDisguise(s, store) {
    fillLevels(s);
    const L = s.levels;
    const d = store || {};
    const apply = (rec, key) => {
        const x = isObj(d[key]) ? d[key] : null;
        const n = x ? parseInt(x.level, 10) : NaN;
        const lvl = Number.isFinite(n) && n >= LEVEL_MIN ? Math.min(n, LEVEL_MAX) : 0; // an invalid level is no disguise (it is never clamped UP to level 1)
        const label = x ? str(x.label).slice(0, 60) : '';
        if (x && lvl >= LEVEL_MIN && (lvl !== rec.level || label)) rec.disguise = { level: lvl, label, hide: x.hide === true };
        else delete rec.disguise;
    };
    apply(L.player, 'player');
    for (const [k, m] of Object.entries(L.party)) apply(m, k);
    for (const [k, f] of Object.entries(L.foes)) apply(f, k);
}
/** Is anyone disguised? mode 'secret' = a disguise the narrator knows the truth about; 'hide' = one hidden from the narrator; omitted = either. */
export function anyDisguise(s, mode) {
    const L = s.levels;
    if (!L) return false;
    const recs = [L.player, ...Object.values(L.party || {}), ...Object.values(L.foes || {})];
    return recs.some((r) => r.disguise && (mode === 'secret' ? !r.disguise.hide : mode === 'hide' ? r.disguise.hide : true));
}

function touchFoe(s, name, named, rank, turn, codex) {
    const foes = s.levels.foes;
    const key = foeKey(name, named);
    let f = foes[key];
    if (!f) {
        const level = bandLevel(rank, levelSeed(name));
        f = { name: str(name).slice(0, 60), named, rank, level, engineLevel: level, manual: false, unseen: false, firstTurn: turn, lastTurn: turn, defeated: false, defeatTurn: null, escTurn: null, kills: 0, live: 0, liveTurn: null, baseLevel: level, grown: 0, growTurn: null };
        foes[key] = f;
    } else if (f.unseen) { // an NPC the user pre-leveled has now appeared
        f.unseen = false;
        f.firstTurn = turn;
        f.named = named;
        if (f.engineLevel == null) f.engineLevel = bandLevel(rank, levelSeed(name));
    }
    f.lastTurn = turn;
    const c = codexFor(codex, f.name, f.named);
    if (c) { f.level = codexLevel(c, f.name); f.manual = true; }
    f.rank = rankOf(f.level).id;
    return [key, f];
}

function pruneFoes(L) {
    const keys = Object.keys(L.foes);
    if (keys.length <= MAX_FOES) return;
    const drop = keys.filter((k) => !L.foes[k].manual).sort((a, b) => (L.foes[a].lastTurn ?? 0) - (L.foes[b].lastTurn ?? 0)).slice(0, keys.length - MAX_FOES);
    for (const k of drop) { delete L.foes[k]; delete L.kills[k]; }
}

/* ---------- party roster ---------- */

/** Allies who are in the fight: everyone in the party who is not marked away (injured, resting, elsewhere). */
export const activeParty = (s) => Object.entries(s.levels?.party || {}).filter(([, m]) => !m.away);

export const partyKey = (s, name) => {
    const P = s.levels?.party || {};
    const a = nk(name);
    if (P[a]) return a;
    const b = nk(itemKey(name));
    return P[b] ? b : null;
};

/** Adds an ally. level/xpPct are given by a user edit; otherwise: returning ally > codex level > known foe > rank band. */
function partyJoin(s, name, rank, turn, codex, level = null, xpPct = 0) {
    const L = s.levels;
    const key = nk(name);
    if (L.party[key]) { L.party[key].lastTurn = turn; return L.party[key]; }
    if (Object.keys(L.party).length >= PARTY_MAX) return null;
    const old = L.alumni[key];
    const foe = findFoe(s, name);
    let lvl;
    if (level != null) lvl = clamp(parseInt(level, 10) || LEVEL_MIN, LEVEL_MIN, LEVEL_MAX);
    else if (old) lvl = old.level;
    else { const c = codexFor(codex, name, true); lvl = c ? codexLevel(c, name) : foe ? foe.level : bandLevel(rank || 'trained', levelSeed(name)); }
    const explicit = level != null;
    const xp = explicit ? (lvl >= LEVEL_MAX ? 0 : Math.floor((needXp(lvl) * clamp(Number(xpPct) || 0, 0, 99)) / 100)) : (old ? old.xp : 0);
    L.party[key] = { name: str(name).slice(0, 60), level: lvl, engineLevel: lvl, rank: rankOf(lvl).id, xp, totalXp: explicit || !old ? cumXp(lvl) + xp : old.totalXp, joinedTurn: turn, lastTurn: turn, ups: [], away: false };
    delete L.alumni[key];
    for (const [fk, ff] of Object.entries(L.foes)) if (ff === foe) { delete L.foes[fk]; delete L.kills[fk]; } // a recruited foe is no longer a foe
    return L.party[key];
}

function partyLeave(s, key) {
    const L = s.levels;
    const m = L.party[key];
    if (!m) return null;
    L.alumni[key] = { name: m.name, level: m.level, xp: m.xp, totalXp: m.totalXp };
    delete L.party[key];
    const ks = Object.keys(L.alumni);
    if (ks.length > 20) delete L.alumni[ks[0]];
    return m;
}

/* ---------- user edits (the only way a level can go down) ---------- */

/**
 * Applies one levelEdits entry. Idempotent per edit id. Returns the event text.
 * e: { id, atTurn, target: 'player' | party key, op: 'set' | 'join' | 'leave', name, level, xpPct }
 */
export function applyLevelEdit(s, e, turn = s.turn) {
    fillLevels(s);
    const L = s.levels;
    const note = (text) => { L.log.push({ turn, xp: 0, src: 'manual', note: text }); if (L.log.length > 30) L.log.splice(0, L.log.length - 30); return text; };
    const target = e.target || 'player';
    L.applied[e.id] = 1;
    if (e.op === 'wound') return note(applyWoundEdit(s, e, turn));
    const level = clamp(parseInt(e.level, 10) || LEVEL_MIN, LEVEL_MIN, LEVEL_MAX);
    const pct = clamp(Number(e.xpPct) || 0, 0, 99);
    if (target === 'player') {
        const p = L.player;
        const from = p.level;
        p.level = level;
        p.xp = level >= LEVEL_MAX ? 0 : Math.floor((needXp(level) * pct) / 100);
        p.activityXp = 0;
        p.totalXp = cumXp(level) + p.xp;
        if (from !== level) { p.ups.push({ turn, from, to: level, manual: true }); if (p.ups.length > 20) p.ups.splice(0, p.ups.length - 20); }
        L.fight = null; // a level you set by hand ends the fight record: the next kill is judged at the level you just chose
        return note(`level set by you: ${from} → ${level}`);
    }
    const key = nk(e.name || target);
    const op = e.op || 'set';
    if (op === 'away' || op === 'back') {
        const m = L.party[key];
        if (!m) return note(`${e.name || target} is not in the party`);
        m.away = op === 'away';
        return note(`${m.name} is ${m.away ? 'away from the fight' : 'back in the fight'} (by you)`);
    }
    if (op === 'leave') {
        const m = partyLeave(s, key);
        return note(m ? `${m.name} left the party (by you)` : `${e.name || target} is not in the party`);
    }
    const cur = L.party[key];
    if (!cur) {
        const m = partyJoin(s, e.name || target, rankOf(level).id, turn, {}, level, pct);
        return note(m ? `${m.name} joined the party at Lv ${level} (by you)` : `the party is full (max ${PARTY_MAX})`);
    }
    const from = cur.level;
    cur.level = level;
    cur.rank = rankOf(level).id;
    cur.xp = level >= LEVEL_MAX ? 0 : Math.floor((needXp(level) * pct) / 100);
    cur.totalXp = cumXp(level) + cur.xp;
    if (from !== level) { cur.ups.push({ turn, from, to: level, manual: true }); if (cur.ups.length > 20) cur.ups.splice(0, cur.ups.length - 20); }
    return note(`${cur.name}: level set by you ${from} → ${level}`);
}

/**
 * Applies every user edit that is due and not applied yet (atTurn <= upTo), oldest first. Safe to call any number of times.
 * An edit made after turn T applies at the END of turn T (so it replays exactly where the user made it); edits made before the
 * first turn (atTurn 0) apply when the first turn starts, or right after a restore when no turn has run yet.
 */
export function applyPendingEdits(s, edits, upTo, events = null) {
    fillLevels(s);
    const L = s.levels;
    const due = Object.values(edits || {})
        .filter((e) => e && !L.applied[e.id] && Number(e.atTurn) <= upTo)
        .sort((a, b) => (a.atTurn - b.atTurn) || String(a.id).localeCompare(String(b.id)));
    for (const e of due) {
        const text = applyLevelEdit(s, e, Number(e.atTurn) || 0); // stamped with the turn the user made it, so live and replayed edits are identical
        if (events) events.push(text);
    }
    return due.length;
}

/** True when `after` has a lower level or less total XP than `before` for the player, any ally, or any foe present in both. */
export const levelsRegressed = (before, after) => {
    if (after.player.level < before.player.level || after.player.totalXp < before.player.totalXp) return true;
    for (const [k, m] of Object.entries(before.party || {})) {
        const n = after.party?.[k];
        if (n && (n.level < m.level || n.totalXp < m.totalXp)) return true;
    }
    for (const [k, f] of Object.entries(before.foes || {})) { // foes only ever grow (a level the user fixes is applied before the snapshot is taken)
        const n = after.foes?.[k];
        if (n && n.level < f.level) return true;
    }
    return false;
};

/* ---------- combat matchup (used by the dice) ---------- */

/** The foe record for a name: exact key, singular kind, or a shared significant word (most recently seen wins). */
export function findFoe(s, name) {
    const foes = s.levels?.foes || {};
    if (!str(name)) return null;
    const a = nk(name);
    const b = nk(itemKey(name));
    if (foes[a]) return foes[a];
    if (foes[b]) return foes[b];
    const toks = norm(name).split(' ').filter((w) => w.length >= 3 && !NAME_STOP.has(w));
    if (!toks.length) return null;
    let best = null;
    for (const f of Object.values(foes)) {
        const ft = norm(f.name).split(' ');
        if (toks.some((t) => ft.includes(t) || ft.includes(t.replace(/s$/, ''))) && (!best || (f.lastTurn ?? 0) > (best.lastTurn ?? 0))) best = f;
    }
    return best;
}

const playerSide = (s) => ({ id: 'player', side: 'friend', name: 'you', level: s.levels.player.level, player: true });

/** Who is this? An ally, a known foe, or (first contact) a foe estimated from the judge's rank. Null when the level is unknown. */
function combatant(s, name, rank) {
    if (!str(name)) return null;
    const pk = partyKey(s, name);
    if (pk) { const m = s.levels.party[pk]; return { id: pk, side: 'friend', name: m.name, level: m.level }; }
    const f = findFoe(s, name);
    if (f) return { id: nk(f.name), side: 'foe', name: f.name, level: f.level };
    const r = rankOrEmpty(rank);
    if (r) return { id: nk(name), side: 'foe', name: str(name), level: bandLevel(r, levelSeed(name)), est: true };
    return null;
}

/** Foes currently fighting (reported "ongoing" in the last few turns and not defeated since). */
/* ---------- wounds: a short injury ladder the engine owns (the narrator never invents or heals one) ---------- */

export const WOUND_NAMES = ['Healthy', 'Hurt', 'Wounded', 'Critical', 'Down'];
export const WOUND_MAX = 4;
const WOUND_PENALTY = [0, 0, -1, -2, -2]; // roll penalty by step; it shares the -2 ceiling of every other debuff
const WOUND_DOMAINS = ['combat', 'physical'];
export const woundOf = (rec) => clamp(parseInt(rec?.wound, 10) || 0, 0, WOUND_MAX);
export const woundMod = (rec) => WOUND_PENALTY[woundOf(rec)];
export const woundsOn = (s) => s?.settings?.modules?.levels === true && levelCfg(s).wounds;

/** The body a name belongs to: you, an ally, or a NAMED foe (a pack of unnamed foes has no single body to wound). */
export function bodyOf(s, name, isYou) {
    const L = s.levels;
    if (!L) return null;
    if (isYou(name)) return { kind: 'player', key: 'player', rec: L.player, name: 'you' };
    const pk = partyKey(s, name);
    if (pk) return { kind: 'ally', key: pk, rec: L.party[pk], name: L.party[pk].name };
    const fk = foeKey(name, true);
    const f = L.foes[fk];
    return f && f.named ? { kind: 'foe', key: fk, rec: f, name: f.name } : null;
}

/** One step (or more) along the ladder. Returns { from, to }, or null when nothing changed. */
export function moveWound(rec, delta, turn) {
    const from = woundOf(rec);
    const to = clamp(from + delta, 0, WOUND_MAX);
    if (to === from) return null;
    rec.wound = to;
    rec.woundTurn = turn;
    return { from, to };
}

/** Roll penalty of an injured ally or named foe (an NPC check gets no other modifier). */
const npcWoundMod = (s, who, dom) => {
    if (!WOUND_DOMAINS.includes(dom) || !woundsOn(s)) return 0;
    const b = bodyOf(s, who, () => false);
    return b ? woundMod(b.rec) : 0;
};

/** Everybody who is hurt right now: you, allies, named foes. */
export function woundList(s) {
    const L = s.levels;
    if (!L) return [];
    const out = [];
    if (woundOf(L.player)) out.push({ name: 'you', kind: 'player', step: woundOf(L.player) });
    for (const m of Object.values(L.party || {})) if (woundOf(m)) out.push({ name: m.name, kind: 'ally', step: woundOf(m) });
    for (const f of Object.values(L.foes || {})) if (f.named && woundOf(f)) out.push({ name: f.name, kind: 'foe', step: woundOf(f) });
    return out;
}

const soleNamedFoe = (s) => {
    const live = engagedFoes(s);
    return live.length === 1 && live[0].named ? { kind: 'foe', key: foeKey(live[0].name, true), rec: live[0], name: live[0].name } : null;
};

/**
 * A verified combat check hurts somebody. Winning hurts the target (a critical hurts twice as much); a friendly side that loses a check it
 * started pays for it (a near miss costs nothing); an enemy that fails simply misses. Only bodies with one name can be hurt.
 */
export function applyWoundHit(s, c, entry, isUser, turn, events) {
    const win = isWin(c.tier);
    const big = /critical/i.test(c.tier);
    const friendly = c.kind === 'player' || !!partyKey(s, c.who);
    const actor = bodyOf(s, c.kind === 'player' ? 'you' : c.who, c.kind === 'player' ? () => true : isUser);
    const target = c.target ? bodyOf(s, c.target, isUser) : null;
    let hurt = null;
    if (friendly) {
        if (win) hurt = target?.kind === 'foe' ? target : (!c.target ? soleNamedFoe(s) : null);
        else if (c.tier !== 'Near Miss') hurt = actor;
    } else if (win) {
        hurt = target && target.kind !== 'foe' ? target : (!c.target ? bodyOf(s, 'you', () => true) : null);
    }
    const mv = hurt && moveWound(hurt.rec, big ? 2 : 1, turn);
    if (!mv) return;
    if (entry) entry.hit = { who: hurt.name, kind: hurt.kind, from: mv.from, to: mv.to };
    events.push(`wound: ${hurt.name} ${WOUND_NAMES[mv.from]} → ${WOUND_NAMES[mv.to]}`);
}

/** Treatment shown in the story heals one step at once (the extractor reports it); quiet turns heal one step per `woundHeal` replies. */
export function healWounds(s, markers, { turn, narr, isUser, events, rej, inFight }) {
    const L = s.levels;
    const cared = new Set();
    for (const m of markers) {
        if (m.key !== 'CARE') continue;
        const [name, how] = m.args;
        const body = bodyOf(s, name, isUser);
        if (!body) { rej('CARE_UNKNOWN', `${name}: not you, an ally or a named foe`); continue; }
        if (body.kind !== 'player' && !mentioned(narr, body.name)) { rej('CARE_NOT_IN_TEXT', `${body.name} is not in the reply`); continue; }
        if (String(how || '').trim().length < 3) { rej('CARE_NO_CAUSE', body.name); continue; }
        if (!woundOf(body.rec)) { rej('CARE_NOT_WOUNDED', `${body.name} is not wounded`); continue; }
        if (cared.has(body.key)) continue; // one step per character and reply
        cared.add(body.key);
        const mv = moveWound(body.rec, -1, turn);
        if (mv) events.push(`wound: ${body.name} ${WOUND_NAMES[mv.from]} → ${WOUND_NAMES[mv.to]} (${String(how).trim()})`);
    }
    if (inFight) return;
    const every = levelCfg(s).woundHeal;
    const bodies = [{ rec: L.player, name: 'you' }, ...Object.values(L.party).map((r) => ({ rec: r, name: r.name })), ...Object.values(L.foes).filter((f) => f.named).map((f) => ({ rec: f, name: f.name }))];
    for (const b of bodies) {
        if (!woundOf(b.rec) || b.rec.woundTurn === turn || turn - (b.rec.woundTurn ?? 0) < every) continue;
        const mv = moveWound(b.rec, -1, turn);
        if (mv) events.push(`wound: ${b.name} ${WOUND_NAMES[mv.from]} → ${WOUND_NAMES[mv.to]} (rest)`);
    }
}

/** A wound the user set by hand (the levelEdits store replays it after swipes, deletes and rebuilds). */
function applyWoundEdit(s, e, turn) {
    const L = s.levels;
    const rec = e.target === 'player' ? L.player : e.target === 'ally' ? L.party[e.key] : L.foes[e.key];
    if (!rec) return `${e.name || e.key} is gone: wound edit skipped`;
    rec.wound = clamp(parseInt(e.step, 10) || 0, 0, WOUND_MAX);
    rec.woundTurn = turn;
    return `${e.name || 'you'}: ${WOUND_NAMES[rec.wound]} (set by you)`;
}

export function engagedFoes(s) {
    const t = s.turn;
    return Object.values(s.levels?.foes || {}).filter((f) => !f.unseen && f.live > 0 && t - (f.liveTurn ?? -99) <= 3);
}

/**
 * Level matchup of one combat check. Null when the level system is off or a level is unknown.
 * - friendly actor (you or an ally) vs a foe: foe below AUTO_GAP of the actor's level -> automatic success;
 *   otherwise the target shifts by the level gap, eased by allies who can help, hardened when outnumbered.
 * - foe actor vs a friend: a foe far below its target automatically fails; a foe is NEVER given an automatic win,
 *   and its ease from a level gap is capped at FOE_EASE_MAX.
 */
export function combatMatchup(s, o) {
    const L = s.levels;
    if (!L || s.settings?.modules?.levels !== true) return null;
    const me = playerSide(s);
    let actor; let opp;
    if (o.kind === 'player') { actor = me; opp = combatant(s, o.target, o.targetRank); }
    else { actor = combatant(s, o.who, o.actorRank); opp = str(o.target) ? combatant(s, o.target, o.targetRank) : me; }
    if (!actor || !opp || actor.side === opp.side) return null;
    const friendActs = actor.side === 'friend';
    const A = actor.level;
    const D = opp.level;
    const base = levelShift(A, D);
    const out = { auto: null, friendActs, shift: 0, lvlShift: base, support: 0, outnumber: 0, allies: [], actor: { name: actor.name, level: A }, opp: { name: opp.name, level: D, est: !!opp.est } };
    if (o.domain && o.domain !== 'combat') { // stealth / physical (opt-in): the level gap only, no automatic results, no allies or crowding
        out.shift = clamp(base, -FOE_EASE_MAX, 4);
        out.lvlShift = out.shift;
        out.nonCombat = true;
        return out;
    }
    if (friendActs && D < AUTO_GAP * A) { out.auto = 'win'; return out; }
    if (!friendActs && A < AUTO_GAP * D) { out.auto = 'fail'; return out; }
    if (friendActs) {
        const friends = [me, ...activeParty(s).map(([k, m]) => ({ id: k, name: m.name, level: m.level }))];
        const allies = friends.filter((f) => f.id !== actor.id && f.level >= AUTO_GAP * D);
        out.allies = allies.map((f) => f.name);
        out.support = allies.length ? -Math.min(SUPPORT_MAX, allies.length) : 0;
        const pressure = Math.max(1, engagedFoes(s).filter((f) => f.level >= AUTO_GAP * A).reduce((n, f) => n + f.live, 0));
        out.outnumber = clamp(pressure - (1 + allies.length), 0, OUTNUMBER_MAX);
        out.shift = base + out.support + out.outnumber;
    } else {
        out.shift = clamp(base, -FOE_EASE_MAX, 6);
    }
    return out;
}

/** How many NPC checks the judge may report: 2, plus one per ally in the fight (at most 5) when the level system is on. */
export const npcCheckCap = (s) => (s?.settings?.modules?.levels === true ? clamp(2 + activeParty(s).length, 2, 5) : 2);

/** The dice maths for one judged check: the single place both the first roll and a re-roll build their numbers from. */
export const rollParts = (s, c, roll) => resolveRoll(s, {
    roll, dc: c.dc, domain: c.domain, target: c.target, player: c.kind === 'player', who: c.who, actorRank: c.actorRank, targetRank: c.targetRank,
});

/** One line for the narrator about how a resolved combat check should feel (words only, never numbers). */
export function lvlNote(c) {
    const m = c?.lvl;
    if (!m) return '';
    const you = (n) => (n === 'you' ? 'the player' : n);
    if (m.auto === 'win') return ` Effortless: ${you(m.opp.name)} is far weaker than ${you(m.actor.name)}; resolve it decisively, with no real struggle.`;
    if (m.auto === 'fail') return ` It cannot work: ${you(m.actor.name)} is far weaker than ${you(m.opp.name)}; show it bouncing off harmlessly.`;
    if (m.friendActs && m.shift >= 3) return ' The opponent outclasses them: even a success should feel hard-won.';
    if (!m.friendActs && m.shift <= -2) return ' The attacker outclasses its target: a hit hurts, but it never kills outright.';
    return '';
}

/** "What would the dice do?" for a hypothetical fight (the panel's simulator). Does not touch real state. */
export function matchupTable(s, { you = null, foeLevel, foeCount = 1, dc = DIFFICULTY_DC.moderate, party = true }) {
    const sim = jclone(s);
    fillLevels(sim);
    sim.settings.modules.levels = true;
    const L = sim.levels;
    if (Number.isInteger(you)) L.player.level = clamp(you, LEVEL_MIN, LEVEL_MAX);
    if (!party) L.party = {};
    for (const [k, m] of Object.entries(L.party)) if (m.away) delete L.party[k]; // allies who are away are not in the simulated fight
    const cfg = levelCfg(sim);
    const level = clamp(parseInt(foeLevel, 10) || LEVEL_MIN, LEVEL_MIN, LEVEL_MAX);
    const foeName = 'Test foe';
    L.foes = { test_foe: { name: foeName, named: false, rank: rankOf(level).id, level, engineLevel: level, manual: false, unseen: false, firstTurn: sim.turn, lastTurn: sim.turn, defeated: false, live: clamp(parseInt(foeCount, 10) || 1, 1, 6), liveTurn: sim.turn, kills: 0 } };
    const chance = (r) => {
        if (r.lvl?.auto === 'win') return 1;
        if (r.lvl?.auto === 'fail') return 0;
        let n = 0;
        for (let roll = 1; roll <= 20; roll++) if (roll === 20 || (roll !== 1 && roll + r.mods - r.need >= 0)) n++;
        return n / 20;
    };
    const members = [{ name: 'you', player: true, level: L.player.level }, ...Object.values(L.party).map((m) => ({ name: m.name, level: m.level }))];
    const rows = members.map((m) => {
        const mine = resolveRoll(sim, { roll: 10, dc, domain: 'combat', target: foeName, player: !!m.player, who: m.name });
        const theirs = resolveRoll(sim, { roll: 10, dc, domain: 'combat', target: m.player ? '' : m.name, player: false, who: foeName });
        const cnt = L.foes.test_foe.live;
        const units = killUnits(cnt, cfg);
        const per = baseXp(m.level) * xpFactor(level, m.level, cfg) * (m.player ? cfg.partMult.main : cfg.partyShare) * cfg.pace * cfg.combatMult;
        const capX = cfg.limiter ? cfg.encounterCap * needXp(m.level) : Infinity;
        const xp = { one: Math.round(Math.min(per, capX)), all: Math.round(Math.min(per * units, capX)), share: Math.min(per * units, capX) / needXp(m.level) };
        return { name: m.name, level: m.level, xp, mine: { auto: mine.lvl?.auto || null, need: mine.need, chance: chance(mine), lvl: mine.lvl }, foe: { auto: theirs.lvl?.auto || null, need: theirs.need, chance: chance(theirs) } };
    });
    return { foeLevel: level, foeCount: L.foes.test_foe.live, rows, odds: sideOdds(sim) };
}

/** Kills of one kind that count in a fight of `n` (in units of "one full kill"), with the kills-counted limit and the repeat-kill table. */
export function killUnits(n, cfg, earlier = 0) {
    let units = 0;
    for (let i = 0; i < Math.min(n, cfg.maxKills); i++) units += cfg.decay[Math.min((cfg.decayInFight ? i : 0) + earlier, cfg.decay.length - 1)];
    return units;
}

/** Plain-language warnings about a table of XP percentages aligned with XP_ANCHORS (the dialog shows them; the engine still obeys the table). */
export function tableWarnings(pcts) {
    const out = [];
    const eqI = XP_ANCHORS.indexOf(1);
    if (pcts.some((v, i) => XP_ANCHORS[i] < 1 && v > pcts[eqI])) out.push('Weaker foes pay more than a foe of your level: farming weak foes becomes the best XP.');
    if (pcts[0] > 0) out.push('Trivial foes (about a quarter of your level) pay XP.');
    for (let i = eqI + 1; i < pcts.length; i++) if (pcts[i] < pcts[i - 1]) { out.push('Somewhere above your level, a stronger foe pays less than a weaker one.'); break; }
    return out;
}

/** Rough strength of your whole side against the foes now fighting (for the narrator's framing). Null with no live foes. */
export function sideOdds(s) {
    const L = s.levels;
    if (!L) return null;
    const live = engagedFoes(s);
    if (!live.length) return null;
    const pw = (lv) => (lv + 5) ** 3;
    const ours = pw(L.player.level) + activeParty(s).reduce((a, [, m]) => a + pw(m.level), 0);
    const theirs = live.reduce((a, f) => a + f.live * pw(f.level), 0);
    const ratio = ours / theirs;
    const word = ratio >= 6 ? 'overwhelming advantage' : ratio >= 1.6 ? 'favorable' : ratio >= 0.6 ? 'even' : ratio >= 0.17 ? 'dangerous (outmatched)' : 'hopeless (retreat or a desperate gambit)';
    return { ratio, word, foes: live.reduce((n, f) => n + f.live, 0) };
}

/**
 * Trains the player's skills from this turn's verified dice. Returns the rank-up events. Mutates s.inventory.skills only.
 * Rules: used rolls of the player (not NPC rolls), tier Success (+1) or Critical Success (+2), the roll's domain equals the skill's domain
 * (a skill with domain "any" is never trained: it cannot be told what it was used for), the task was hard enough for the rank (dc >= 3 + rank),
 * not an automatic win from a level gap, at most +2 practice per skill per turn, at most ONE rank-up per skill per turn.
 */
export function trainSkills(s, turn) {
    const events = [];
    const cfg = levelCfg(s);
    const skills = (s.inventory?.skills || []).filter((sk) => sk && sk.mod > 0 && normDomain(sk.domain) !== 'any');
    if (!skills.length) return events;
    const rolls = (s.dndLog || []).filter((e) => e.turn === turn && e.rollSource === 'user' && e.used !== false && !e.lvl?.auto);
    for (const sk of skills) {
        const dom = normDomain(sk.domain);
        const rank = skillRankOf(sk);
        let pts = 0;
        for (const e of rolls) {
            if (normDomain(e.domain) !== dom || !(e.dc >= skillMinDc(rank, cfg.skillDcBase))) continue;
            pts += e.tier === 'Critical Success' ? cfg.skillCritPts : e.tier === 'Success' ? cfg.skillPts : 0;
        }
        pts = Math.min(pts, cfg.skillTurnCap);
        if (pts <= 0 && sk.rank !== undefined && sk.practice !== undefined) continue; // nothing to record
        sk.rank = rank;
        sk.practice = (Number(sk.practice) || 0) + pts;
        if (rank < SKILL_RANK_MAX && sk.practice >= skillNeed(rank, cfg.skillNeedMult)) {
            sk.practice -= skillNeed(rank, cfg.skillNeedMult);
            sk.rank = rank + 1;
            sk.mod = Math.max(sk.mod, skillMod(sk.rank)); // a rank never lowers the modifier
            events.push(`skill rank up: ${sk.name} ${rank} → ${sk.rank} (${skillRankName(sk.rank)})`);
        } else if (rank >= SKILL_RANK_MAX) sk.practice = 0;
    }
    return events;
}

/** True when any skill lost rank, practice-derived progress or modifier between two copies of the skill list. */
export const skillsRegressed = (before, after) => before.some((b) => {
    const a = after.find((x) => x.name === b.name);
    return a && (skillRankOf(a) < skillRankOf(b) || a.mod < b.mod);
});

/* ---------- the engine ---------- */

/**
 * Runs inside applyTurn (module "levels"). Mutates s.levels only.
 * markers: ENCOUNTER [foe, count, rank, role, outcome, player_role, named], ACTIVITY [kind, what], PARTY [name, action, rank].
 * c: { turn, events, rej, notes, seen, narr, isUser, levelEdits, levelCodex }
 * Order: codex sync -> user edits -> invariant snapshot -> party changes -> encounters -> activities -> settle XP / level-ups -> invariant check.
 * XP goes to the player and to every ally who appears in the reply; each is levelled on their own curve.
 */
export function applyLevels(s, markers, c) {
    fillLevels(s);
    const L = s.levels;
    const cfg = levelCfg(s);
    const { turn, events, rej } = c;
    const notes = c.notes || [];
    const codex = c.levelCodex || {};
    const narr = c.narr || '';
    const hay = (c.seen || [narr]).join(' ');
    const trim = (arr, n) => { if (arr.length > n) arr.splice(0, arr.length - n); };
    const log = (xp, src, note) => { L.log.push({ turn, xp, src, note: String(note || '').slice(0, 120) }); trim(L.log, 30); };

    syncCodex(s, codex);
    syncDisguise(s, c.levelDisguise);

    // 1. user edits made before this turn that are still pending (replayed from the side store; each applies once)
    applyPendingEdits(s, c.levelEdits, turn - 1, events);

    // 2. invariant snapshot (taken AFTER user edits: they may lower a level, the game may not)
    const safe = jclone(s.levels);
    const p = L.player;
    const P = p.level;
    const need = needXp(P);
    const canXp = P < LEVEL_MAX;
    const lostCombat = modulesOf(s).dnd
        ? s.dndLog.filter((e) => e.turn === turn && e.rollSource === 'user' && e.used !== false && normDomain(e.domain) === 'combat' && !isWin(e.tier)).map((e) => e.tier)
        : [];
    const acc = new Map(); // entity (player / ally record) -> XP gained this turn
    const add = (ent, x) => acc.set(ent, (acc.get(ent) || 0) + x);
    let kills = 0;

    // 3. allies joining or leaving (the extractor reports it; they must appear in the reply)
    for (const m of markers) {
        if (m.key !== 'PARTY') continue;
        const [rawName, rawAction, rawRank] = m.args;
        const name = str(rawName);
        if (!name || c.isUser(name)) continue;
        const act = /^(join|recruit|enlist)/i.test(str(rawAction)) ? 'joined' : /^(left|leave|quit|depart|dismiss|part)/i.test(str(rawAction)) ? 'left' : '';
        if (!act) continue;
        if (!mentioned(hay, name)) { rej('PARTY_NOT_IN_TEXT', `"${name}" never appears in the reply`); continue; }
        if (act === 'joined') {
            if (partyKey(s, name)) continue;
            const mem = partyJoin(s, name, rankOrEmpty(rawRank) || 'trained', turn, codex);
            if (!mem) { rej('PARTY_FULL', `${name}: the party is full (max ${PARTY_MAX})`); continue; }
            events.push(`party: ${mem.name} joined (Lv ${mem.level} ${mem.rank})`);
            log(0, 'party', `${mem.name} joined (Lv ${mem.level})`);
        } else {
            const k = partyKey(s, name);
            const mem = k ? partyLeave(s, k) : null;
            if (mem) { events.push(`party: ${mem.name} left`); log(0, 'party', `${mem.name} left`); }
        }
    }
    const allies = Object.entries(L.party).filter(([, m]) => !m.away && mentioned(narr, m.name)).map(([k, m]) => ({ k, m })); // allies in the fight who appear in this reply

    // 3b. fight tracking: kills are judged at the level you (and each ally) had when the fight BEGAN, even across several replies
    const liveNow = () => Object.values(L.foes).filter((f) => !f.unseen && f.live > 0 && turn - (f.liveTurn ?? -99) <= 3);
    if (L.fight && turn - L.fight.lastTurn > 3 && !liveNow().length) L.fight = null; // a stale fight is over
    const joinFight = () => {
        if (!L.fight) L.fight = { id: (L.fightSeq = (L.fightSeq || 0) + 1), startTurn: turn, level: P, allies: {}, lastTurn: turn };
        L.fight.lastTurn = turn;
        return L.fight;
    };

    // 4. encounters
    for (const m of markers) {
        if (m.key !== 'ENCOUNTER') continue;
        const [rawName, rawCount, rawRank, rawRole, rawOut, rawPart, rawNamed] = m.args;
        const name = str(rawName);
        if (!name || c.isUser(name)) continue;
        if (partyKey(s, name)) { rej('PARTY_MEMBER_AS_FOE', `${name} is in your party`); continue; }
        if (!mentioned(hay, name)) { rej('FOE_NOT_IN_TEXT', `"${name}" never appears in the reply`); continue; }
        const named = /^(1|true|yes)$/i.test(str(rawNamed));
        const outcome = normOutcome(rawOut);
        const part = normPlayerRole(rawPart);
        let role = normRole(rawRole);
        if (!named && (role === 'elite' || role === 'boss')) role = 'standard'; // only named individuals can be elites or bosses
        const count = named ? 1 : clamp(parseInt(rawCount, 10) || 1, 1, 1000);
        const [key, f] = touchFoe(s, name, named, normRank(rawRank), turn, codex);
        const fight = joinFight();
        if (outcome === 'ongoing' || outcome === 'lost') { // a fight in progress: registered, nothing to pay
            f.live = count; f.liveTurn = turn;
            if (outcome === 'lost' && woundsOn(s) && woundOf(p) < 3) { const mv = moveWound(p, 3 - woundOf(p), turn); if (mv) events.push(`wound: you ${WOUND_NAMES[mv.from]} → ${WOUND_NAMES[mv.to]} (beaten)`); }
            continue;
        }

        let units = 0; // number of paid kills, after the repeat-kill payouts
        if (outcome === 'defeated') {
            if (!mentioned(narr, name)) { rej('FOE_NOT_IN_REPLY', `"${name}" is not in the new reply`); continue; }
            if (!foeNear(narr, name, KILL_RE)) { rej('KILL_NOT_SHOWN', `"${name}": the reply does not show it going down`); continue; }
            if (lostCombat.length) { rej('DICE_VETO', `${f.name}: your combat check was a ${lostCombat[0]}`); continue; }
            if (named && f.defeated) { rej('FOE_ALREADY_DEFEATED', f.name); continue; }
            const recs = (L.kills[key] || []).map((e) => (typeof e === 'number' ? { t: e, f: null } : e)).filter((e) => turn - e.t < cfg.decayWindow);
            for (let i = 0; i < count; i++) {
                if (kills >= cfg.maxKills) { rej('KILL_CAP', `${f.name}: only ${cfg.maxKills} kills count per reply (${count - i} more were reported)`); break; }
                const earlier = recs.filter((e) => cfg.decayInFight || e.f !== fight.id).length; // kills of this kind that already paid less
                const decay = named ? 1 : cfg.decay[Math.min(earlier, cfg.decay.length - 1)];
                recs.push({ t: turn, f: fight.id });
                kills++;
                f.kills = (f.kills || 0) + 1;
                units += decay;
            }
            L.kills[key] = recs.slice(-300);
            if (named) { f.defeated = true; f.defeatTurn = turn; f.live = 0; if (woundsOn(s)) moveWound(f, WOUND_MAX, turn); } else f.live = Math.max(0, (f.live || 0) - count);
        } else { // escaped
            if (f.defeated) continue;
            if (f.escTurn != null && turn - f.escTurn < cfg.decayWindow) { rej('ESCAPE_REPEAT', `${f.name}: already paid for escaping recently`); continue; }
            f.escTurn = turn;
            f.live = 0;
            units = 1;
        }
        f.liveTurn = turn;

        const mult = cfg.roleMult[role] * cfg.outcomeMult[outcome] * cfg.pace * cfg.combatMult;
        const label = `${f.name}${count > 1 ? ` ×${count}` : ''}`;
        const recipients = [];
        if (canXp && cfg.partMult[part] > 0) recipients.push({ ent: p, lvl: fight.level, share: cfg.partMult[part], who: '' });
        for (const a of allies) {
            if (a.m.level >= LEVEL_MAX || !(cfg.partyShare > 0)) continue;
            if (fight.allies[a.k] === undefined) fight.allies[a.k] = a.m.level; // an ally is judged at the level they had when they joined the fight
            recipients.push({ ent: a.m, lvl: fight.allies[a.k], share: cfg.partyShare, who: a.m.name });
        }
        for (const r of recipients) {
            const gap = xpFactor(f.level, r.lvl, cfg);
            const raw = units * baseXp(r.lvl) * gap * r.share * mult;
            const cap = cfg.limiter ? cfg.encounterCap * needXp(r.ent.level) : Infinity; // the per-fight ceiling (lifted when the limiter is off)
            const x = raw > 0 ? Math.max(1, Math.round(Math.min(raw, cap))) : 0;
            if (x > 0) {
                add(r.ent, x);
                events.push(`${r.who ? `${r.who} ` : ''}xp +${x}: ${outcome === 'escaped' ? 'escaped ' : ''}${label} (Lv ${f.level} ${f.rank}${role !== 'standard' ? `, ${role}` : ''}, gap ×${gap.toFixed(2)})`);
                log(x, 'combat', `${r.who ? `${r.who}: ` : ''}${label} Lv ${f.level}, gap ×${gap.toFixed(2)}`);
            } else if (outcome === 'defeated' && gap === 0 && !r.who) {
                notes.push(`${f.name} (Lv ${f.level}) is far too weak to give XP at your level`);
            }
        }
    }

    // 5. activities (manual labor, crafting ...): tiny, part of the SAME XP total, capped per level; only the player works for XP
    if (canXp) {
        const seenAct = new Set();
        let acts = 0;
        for (const m of markers) {
            if (m.key !== 'ACTIVITY') continue;
            const kind = norm(m.args[0]);
            const what = str(m.args[1]);
            if (!ACTIVITY_KINDS.includes(kind)) { rej('ACTIVITY_KIND', `"${m.args[0]}" is not a known activity`); continue; }
            if (!what) continue;
            const ak = `${kind}:${norm(what)}`;
            if (seenAct.has(ak)) continue;
            seenAct.add(ak);
            if (acts >= cfg.activitiesPerTurn) { rej('ACTIVITY_CAP', `${what}: max ${cfg.activitiesPerTurn} activities count per reply`); continue; }
            acts++;
            const room = Math.floor(cfg.activityCap * need - p.activityXp);
            const x = Math.min(room, Math.max(1, Math.round(need * cfg.activityUnit * cfg.pace)), Math.floor((cfg.limiter ? cfg.turnCap : Infinity) * need - (acc.get(p) || 0)));
            if (x < 1) { notes.push(`Work XP cap reached for this level (${kind}: ${what})`); continue; }
            p.activityXp += x;
            add(p, x);
            events.push(`xp +${x}: work — ${what}`);
            log(x, 'work', `${kind}: ${what}`);
        }
    }

    // 5c. quests: remember which quest was active in an EARLIER turn, so a completion can be verified. A completion pays a share of a level
    //     (default 0%: quests pay nothing), once per quest, and only if the quest was seen active before this reply (a quest that appears and finishes
    //     in one reply is not a verified completion).
    for (const m of markers) {
        if (m.key !== 'QUEST') continue;
        const obj = str(m.args[2]);
        if (!obj) continue;
        const main = /main/i.test(str(m.args[0]));
        const qk = main ? 'main' : nk(obj);
        const status = /complet|done|resolved/i.test(str(m.args[1])) ? 'completed' : /fail/i.test(str(m.args[1])) ? 'failed' : 'active';
        if (status === 'active') { if (L.questActive[qk] === undefined) L.questActive[qk] = turn; continue; }
        const since = L.questActive[qk];
        delete L.questActive[qk];
        if (status !== 'completed' || !canXp || since === undefined || since >= turn) continue;
        const share = main ? cfg.questMain : cfg.questSide;
        const pk = nk(obj);
        if (!(share > 0) || L.questPaid[pk] !== undefined) continue;
        L.questPaid[pk] = turn;
        const room = Math.floor((cfg.limiter ? cfg.turnCap : Infinity) * need - (acc.get(p) || 0));
        const x = Math.min(Math.max(1, Math.round(need * share * cfg.pace)), room);
        if (x < 1) continue;
        add(p, x);
        events.push(`xp +${x}: quest completed — ${obj}`);
        log(x, 'quest', obj);
    }
    for (const store of [L.questPaid, L.questActive]) {
        const ks = Object.keys(store);
        if (ks.length > 100) for (const k of ks.slice(0, ks.length - 100)) delete store[k];
    }

    // 5a. growth of named foes: only what the story shows (training, a hard fight, a power-up), only upward, with a quiet time and a lifetime ceiling
    for (const m of markers) {
        if (m.key !== 'GROWTH') continue;
        const name = str(m.args[0]);
        const reason = norm(m.args[1]).replace(/\s+/g, '_');
        if (!name || c.isUser(name)) continue;
        const step = cfg.grow[reason];
        if (step === undefined) { rej('GROWTH_REASON', `${name}: "${m.args[1]}" is not a growth reason`); continue; }
        if (!(step > 0)) { rej('GROWTH_OFF', `${name}: growth by ${reason.replace('_', ' ')} is switched off`); continue; }
        if (partyKey(s, name)) { rej('GROWTH_PARTY', `${name} is in your party: allies grow through XP`); continue; }
        const f = findFoe(s, name);
        if (!f || !f.named || f.unseen) { rej('GROWTH_UNKNOWN', `${name}: only named foes you have met can grow`); continue; }
        if (!mentioned(narr, f.name)) { rej('GROWTH_NOT_IN_REPLY', `"${f.name}" is not in the new reply`); continue; }
        if (f.manual) { rej('GROWTH_FIXED_LEVEL', `${f.name} has a level fixed by you`); continue; }
        if (f.defeated) { rej('GROWTH_DEFEATED', `${f.name} was defeated`); continue; }
        if (f.growTurn != null && turn - f.growTurn < cfg.growCooldown) { rej('GROWTH_COOLDOWN', `${f.name} grew recently`); continue; }
        const base = f.baseLevel ?? f.engineLevel ?? f.level;
        const next = Math.min(LEVEL_MAX, Math.floor(base * cfg.growMaxRatio), f.level + Math.max(1, Math.round(f.level * step)));
        if (next <= f.level) { rej('GROWTH_LIMIT', `${f.name} cannot grow further`); continue; }
        const from = f.level;
        f.baseLevel = base;
        f.level = next;
        f.engineLevel = next;
        f.rank = rankOf(next).id;
        f.grown = (f.grown || 0) + (next - from);
        f.growTurn = turn;
        events.push(`foe grows: ${f.name} ${from} → ${next} (${reason.replace('_', ' ')})`);
        log(0, 'growth', `${f.name} ${from} → ${next} (${reason.replace('_', ' ')})`);
    }

    // 5b. skills train from the verified dice of this turn (a rank or modifier can only go up; reverted if it ever does not)
    const skillsBefore = jclone(s.inventory.skills);
    for (const text of trainSkills(s, turn)) { events.push(text); log(0, 'skill', text.replace('skill rank up: ', '')); }
    if (skillsRegressed(skillsBefore, s.inventory.skills)) { s.inventory.skills = skillsBefore; rej('SKILL_REGRESSION', 'skill ranks reverted'); }

    // the fight is over once nobody is fighting any more (the next one starts at whatever level you have then)
    if (L.fight && !liveNow().length) L.fight = null;

    // 6. settle: apply XP to everyone who earned any.
    //    Limiter ON: at most ONE level-up per reply, the reply pays at most the turn ceiling, and leftover XP is capped below one full level.
    //    Limiter OFF: no ceiling, and every level the XP pays for is gained (the remainder carries over).
    const settle = (ent, isPlayer) => {
        const lvl0 = ent.level;
        const needE = needXp(lvl0);
        const got = acc.get(ent) || 0;
        const g = lvl0 >= LEVEL_MAX ? 0 : Math.floor(cfg.limiter ? Math.min(got, cfg.turnCap * needE) : got);
        if (g > 0) { ent.xp += g; ent.totalXp += g; }
        let ups = 0;
        if (lvl0 < LEVEL_MAX) {
            if (cfg.limiter) {
                if (ent.xp >= needE) {
                    ent.xp -= needE;
                    ent.level += 1;
                    ups = 1;
                    ent.xp = ent.level >= LEVEL_MAX ? 0 : Math.min(ent.xp, needXp(ent.level) - 1);
                }
            } else {
                while (ent.level < LEVEL_MAX && ent.xp >= needXp(ent.level)) { ent.xp -= needXp(ent.level); ent.level += 1; ups++; }
                if (ent.level >= LEVEL_MAX) ent.xp = 0;
            }
        }
        if (ups) {
            if (isPlayer) ent.activityXp = 0; else ent.rank = rankOf(ent.level).id;
            ent.ups.push({ turn, from: lvl0, to: ent.level });
            trim(ent.ups, 20);
            const who = isPlayer ? '' : `${ent.name} `;
            events.push(`${who}level up${ups > 1 ? ` ×${ups}` : ''}: ${lvl0} → ${ent.level}`);
            log(0, 'levelup', `${who}level ${lvl0} → ${ent.level}${ups > 1 ? ` (+${ups})` : ''}`);
        }
        return g;
    };
    const gained = settle(p, true);
    for (const a of Object.values(L.party)) if (acc.has(a)) settle(a, false);

    // 7. invariant: nothing the game does may lower a level or total XP
    let result;
    if (levelsRegressed(safe, s.levels)) {
        s.levels = safe;
        rej('LEVEL_REGRESSION', 'level state reverted');
        result = { gained: 0, levelUp: false };
    } else {
        pruneFoes(L);
        result = { gained, levelUp: p.level > P };
    }
    // 7b. wounds ease: treatment shown in the story at once, rest slowly (never while a fight is going on)
    if (woundsOn(s)) healWounds(s, markers, { turn, narr, isUser: c.isUser, events, rej, inFight: !!L.fight });

    // 8. edits the user made after this turn apply at its end (they replay exactly where they were made, also after a swipe or Rebuild)
    applyPendingEdits(s, c.levelEdits, turn, events);
    return result;
}

/* ---------- ledger lines ---------- */

function levelsLedger(s, forExtractor) {
    const L = s.levels;
    if (!L) return '';
    const P = L.player.level;
    const party = Object.values(L.party || {});
    const apparent = (r) => (r.disguise ? r.disguise.level : r.level); // what the story shows (used for ranks given to the extractor)
    const foes = Object.values(L.foes)
        .filter((f) => (forExtractor ? !f.unseen : true)) // the extractor only needs foes that were actually met
        .sort((a, b) => Number(!!b.manual) - Number(!!a.manual) || (b.lastTurn ?? 0) - (a.lastTurn ?? 0))
        .slice(0, 12);
    if (forExtractor) {
        const out = [];
        if (foes.length) out.push(`Known foes: ${foes.map((f) => `${f.name} (${rankOf(apparent(f)).id})`).join('; ')}`);
        if (party.length) out.push(`Party: ${party.map((m) => `${m.name} (${rankOf(apparent(m)).id})`).join('; ')}`);
        const hurt = woundsOn(s) ? woundList(s) : [];
        if (hurt.length) out.push(`Wounded: ${hurt.map((w) => `${w.name} (${WOUND_NAMES[w.step]})`).join('; ')}`);
        return out.join('\n');
    }
    // the narrator: a SECRET disguise shows the truth plus what others perceive; a HIDDEN one shows only what others perceive
    const hideP = L.player.disguise?.hide === true;
    const Pseen = hideP ? L.player.disguise.level : P;
    const view = (r) => (r.disguise?.hide ? { level: r.disguise.level, label: r.disguise.label } : { level: r.level, label: '' });
    const secret = (r, who) => (r.disguise && !r.disguise.hide ? ` [SECRET: ${who} perceived as Lv ${r.disguise.level}${r.disguise.label ? `, ${r.disguise.label}` : ''}; never state or hint the true level]` : '');
    const live = new Set(engagedFoes(s));
    const rows = foes.map((f) => {
        const v = view(f);
        return `${f.name} — Lv ${v.level} ${rankOf(v.level).id}${v.label ? `, ${v.label}` : ''}, ${powerWord(Pseen, v.level)}${live.has(f) ? `, fighting now ×${f.live}` : ''}${f.defeated ? ', defeated' : ''}${secret(f, 'is')}`;
    });
    const mine = hideP ? `you Lv ${Pseen} (${rankOf(Pseen).id})${L.player.disguise.label ? `, ${L.player.disguise.label}` : ''}` : `you Lv ${P} (${rankOf(P).id})${secret(L.player, 'you are')}`;
    const out = [`Levels: ${mine}${rows.length ? ' | ' + rows.join(' | ') : ''}`];
    const here = party.filter((m) => !m.away);
    const away = party.filter((m) => m.away);
    const pv = (m) => { const v = view(m); return `${m.name} — Lv ${v.level} ${rankOf(v.level).id}${v.label ? `, ${v.label}` : ''}${secret(m, 'is')}`; };
    if (here.length) out.push(`Party (they fight beside you): ${here.map(pv).join(' | ')}`);
    if (away.length) out.push(`Away from the fight (not present, do not show them fighting): ${away.map((m) => `${m.name} — Lv ${view(m).level}`).join(' | ')}`);
    const odds = sideOdds(s);
    if (odds && !anyDisguise(s, 'hide')) out.push(`Battle now: your side vs ${odds.foes} foe${odds.foes > 1 ? 's' : ''} — ${odds.word}`);
    const hurt = woundsOn(s) ? woundList(s) : [];
    if (hurt.length) out.push(`Wounds: ${hurt.map((w) => `${w.name}${w.kind === 'foe' ? ' (foe)' : ''} — ${WOUND_NAMES[w.step]}`).join(' | ')}`);
    return out.join('\n');
}

/* ------------------------------------------------------------------ */
/* Legacy parsing (fallback only; the extractor is the source of truth)*/
/* ------------------------------------------------------------------ */

/**
 * Tolerant block matcher: well-formed <!--VST ... -->, but also unclosed/truncated blocks,
 * "<!-- [verified_state] ..." imitations, "</verified_state>" closers and bare "[verified_state]" blocks.
 */
const vstBlockRe = () => /(?:<!--\s*\[?(?:VST|verified[_\s-]?state)\b|^[ \t]*\[(?:VST|verified[_\s-]?state)\])([\s\S]*?)(?:-->|<\/verified[\w-]*>?|(?![\s\S]))/gim;

const KEYS = 'SPARK|GRUDGE|BONDDROP|ITEM|TITLE|SKILL|STATUS|NOTE|AGENDA|LOC|THOUGHT|TASK|PHYSICS';
const MARKER_RE = new RegExp(`^\\s*([+-])?\\s*(${KEYS})\\s*:\\s*(.+?)\\s*$`, 'i');
const STRICT_KEYS = ['SPARK', 'GRUDGE', 'BONDDROP', 'ITEM'];

function parseMarkerLine(line, strict) {
    const m = String(line).match(MARKER_RE);
    if (!m) return null;
    const key = m[2].toUpperCase();
    const sg = m[1] || '';
    if (strict && (!sg || !STRICT_KEYS.includes(key))) return null;
    return { key, sign: sg, args: m[3].split('|').map((x) => x.trim()), src: strict ? 'narrative' : 'block' };
}

function detailsBody(det) {
    const c = det.cloneNode(true);
    c.querySelector('summary')?.remove();
    c.querySelectorAll('br').forEach((b) => b.replaceWith('\n'));
    return c.textContent || '';
}

/** Legacy FF5.4 <details> block -> low-trust proposals (bonds are never read from it). */
function parseLegacyGfx(html) {
    if (typeof DOMParser === 'undefined') return [];
    const out = [];
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const lines = (body) => body.split('\n').map((l) => l.replace(/^\s*[-•*]\s*/, '').trim()).filter((l) => l && !/^none\b/i.test(l) && !/^\[?no active notes/i.test(l));
    for (const det of doc.querySelectorAll('details')) {
        const sum = (det.querySelector('summary')?.textContent || '').trim();
        const body = detailsBody(det);
        try {
            if (/INTERNAL THOUGHTS/i.test(sum)) {
                for (const l of lines(body)) {
                    const m = l.match(/^(.+?)\s*\|\s*Internal Thoughts:\s*(.*)$/i);
                    if (m && m[2]) out.push({ key: 'THOUGHT', sign: '', args: [m[1], m[2]], src: 'legacy' });
                }
            } else if (/GM'?S NOTEBOOK/i.test(sum)) {
                for (const l of lines(body)) out.push({ key: 'NOTE', sign: '', args: [l], src: 'legacy' });
            } else if (/NPC LOCATIONS/i.test(sum)) {
                for (const l of lines(body)) {
                    const m = l.match(/^(.+?)\s*\|\s*Location:\s*([^,]+)(?:,\s*(.*))?$/i);
                    if (m) out.push({ key: 'LOC', sign: '', args: [m[1], m[2], m[3] || ''], src: 'legacy' });
                }
            } else if (/NPC AGENDAS/i.test(sum)) {
                for (const l of lines(body)) {
                    const m = l.match(/^(.+?)\s*\|\s*Agenda:\s*([^|]+)\|\s*\(Step\s*(\d+)\s*\/\s*(\d+)\)/i);
                    if (m) out.push({ key: 'AGENDA', sign: '', args: [m[1], m[2].trim(), m[4], ''], src: 'legacy' });
                }
            } else if (/PHYSICS, ENGINE & WORLD/i.test(sum)) {
                const env = (body.match(/Env:\s*(.*)/i) || [])[1] || '';
                const phy = (body.match(/Physics:\s*(.*)/i) || [])[1] || '';
                if (env || phy) out.push({ key: 'PHYSICS', sign: '', args: [env.trim(), phy.trim()], src: 'legacy' });
            } else if (/INV & SKILLS|INVENTORY/i.test(sum)) {
                const inv = (body.match(/Inv:\s*(.*)/i) || [])[1] || '';
                for (const it of inv.split(/[,;]/).map((x) => x.trim()).filter((x) => x && !/^none$/i.test(x))) {
                    out.push({ key: 'ITEM', sign: '+', args: [it], src: 'legacy', verify: true });
                }
            }
        } catch (e) {
            console.warn(`[VST] PARSE_SECTION_FAILED:${sum}`, e);
        }
    }
    return out;
}

export function parseMessage(text) {
    const out = { markers: [], narrative: '', hasVst: false, junk: 0 };
    const blockLines = [];
    const gfx = [];
    let rest = String(text || '');
    rest = rest.replace(vstBlockRe(), (m, body) => {
        out.hasVst = true;
        blockLines.push(...body.split(/\r?\n/));
        out.junk += body.split(/\r?\n/).filter((l) => l.trim() && !/^[\]\s>:-]*$/.test(l) && !parseMarkerLine(l, false)).length;
        return '';
    });
    rest = rest.replace(/<!--\s*GFX_START\s*-->[\s\S]*?<!--\s*GFX_END\s*-->/gi, (m) => { gfx.push(m); return ''; });
    out.narrative = rest;
    for (const l of blockLines) {
        const mk = parseMarkerLine(l, false);
        if (mk) out.markers.push(mk);
    }
    for (const l of rest.split(/\r?\n/)) {
        const mk = parseMarkerLine(l, true);
        if (mk) out.markers.push(mk);
    }
    if (!out.hasVst) {
        for (const g of gfx) {
            try { out.markers.push(...parseLegacyGfx(g)); } catch (e) { console.warn('[VST] legacy parse failed', e); }
        }
    }
    return out;
}

/** Remove machine state blocks (VST comments, FF5 internal-states GFX, bare <internal_states>) but keep readable-media GFX.
 *  Also drops reasoning-model framing the narrator may leak (Basalt channel headers, <think> blocks): control tokens, never story. */
export function stripBlocks(text) {
    return String(text)
        .replace(vstBlockRe(), '')
        .replace(/<!--\s*GFX_START\s*-->[\s\S]*?<!--\s*GFX_END\s*-->/gi, (m) => (/internal_states|INTERNAL STATES/i.test(m) ? '' : m))
        .replace(/<internal_states>[\s\S]*?(?:<\/internal_states>|$)/gi, '')
        .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
        .replace(/(?:<\|start\|>\s*)?(?:assistant\s+)?to=(?!user\b)[^<|\s]+<\|message\|>[\s\S]*?(?=(?:<\|start\|>\s*)?(?:assistant\s+)?to=[^<|\s]+<\|message\|>|$)/gi, '')
        .replace(/<\|start\|>\s*(?:assistant\s+)?to=[^<|\s]+<\|message\|>/gi, '')
        .replace(/<\|[^|]*\|>/g, '');
}

/** stripBlocks + trailing whitespace tidy, used when rewriting the stored message. */
export const cleanStateBlocks = (text) => stripBlocks(text).replace(/\s+$/, '');

/* ------------------------------------------------------------------ */
/* Extraction: forced template, one source of truth                    */
/* ------------------------------------------------------------------ */

const S = { type: 'string' };
const INT = { type: 'integer' };
const BOOL = { type: 'boolean' };
const arrOf = (items) => ({ type: 'array', items });
const objOf = (props) => ({ type: 'object', properties: props, required: Object.keys(props), additionalProperties: false });
const enumOf = (vals) => ({ type: 'string', enum: vals });
const DOMAIN_LIST = DOMAINS.join('|');

/**
 * For every module: the template keys it owns (with their empty value and JSON schema),
 * an entry-shape cheat sheet and the field rules distilled from the FF5 prompts.
 */
export const THREAD_KINDS = ['promise', 'debt', 'secret', 'request'];

const SPECS = {
    bonds: {
        keys: {
            bonds: { empty: [], schema: arrOf(objOf({ npc: S, event: enumOf(['spark', 'grudge', 'drop_minor', 'drop_major']), cause: S, with_user: BOOL })) },
        },
        shapes: ['{"bonds":[{"npc":"Name","event":"spark","cause":"3-12 words describing what happened between this NPC and the player character","with_user":true}]}'],
        rules: [
            'bonds: a bond exists ONLY between one NPC and the player. Report an event ONLY when it happens directly between that NPC and the player in the NEW REPLY (the player did it to the NPC, or the NPC did it to the player). One entry per event.',
            '  NEVER report what happens between two NPCs. An NPC being insulted, ignored, hurt, comforted or helped by ANOTHER NPC changes nothing about their bond to the player; neither does the NPC merely watching it, nor the player doing nothing. If the other party is not the player, leave the entry out.',
            '  with_user = true when the other party of the event is the player (it must be true for every entry you report).',
            '  spark = a positive moment between them (compliment, defending, gift, kindness, caring or sensual touch). Max 2 per NPC.',
            '  grudge = a slight between them (insult, jealousy, cruelty, disagreement). Max 1 per NPC.',
            '  drop_minor = the player insults, dismisses or ignores the NPC (or the reverse). drop_major = betrayal or cruelty between them. A narrated cause is REQUIRED.',
            '  Never report bond values or numbers. Never list the player character.',
        ],
    },
    inventory: {
        keys: {
            inventory: {
                empty: { items_gained: [], items_lost: [], titles_gained: [], skills_gained: [], status_added: [], status_removed: [] },
                schema: objOf({
                    items_gained: arrOf(objOf({ name: S, qty: INT, countable: BOOL })), items_lost: arrOf(objOf({ name: S, qty: INT })),
                    titles_gained: arrOf(objOf({ name: S, domain: enumOf(DOMAINS), mod: INT })),
                    skills_gained: arrOf(objOf({ name: S, domain: enumOf(DOMAINS), mod: INT })),
                    status_added: arrOf(objOf({ name: S, domain: enumOf(DOMAINS), mod: INT })),
                    status_removed: arrOf(S),
                }),
            },
        },
        shapes: [
            '{"inventory":{"items_gained":[{"name":"coin","qty":300,"countable":true}],"items_lost":[{"name":"coin","qty":20}],"titles_gained":[{"name":"Charmer","domain":"example domain","mod":1}],"skills_gained":[],"status_added":[],"status_removed":[]}}',
            '{"inventory":{"items_gained":[],"items_lost":[],"titles_gained":[],"skills_gained":[],"status_added":[],"status_removed":["short name"]}}',
            '{"inventory":{"items_gained":[],"items_lost":[],"titles_gained":[],"skills_gained":[{"name":"Swordplay","domain":"example domain","mod":1}],"status_added":[{"name":"Inspired","domain":"example domain","mod":1}],"status_removed":[]}}',
        ],
        rules: [
            'inventory: about the PLAYER only (never NPCs). items_gained / items_lost = physical items that clearly changed hands, were found, used up or lost in this reply.',
            '  items: report ONLY the change in this reply (the amount gained or lost), never the new total, and never do arithmetic. name = short base name, singular, no numbers; reuse the exact ledger name when the item is already listed (money: the currency word the story uses, e.g. "gold coin").',
            '  qty = how many; it must be stated or clearly implied by the reply, otherwise omit the entry (never estimate). When a whole stack is lost, give its full ledger amount. countable = true for things that come in amounts (coins, arrows, rations, potions), false for single unique items (a sword, a key).',
            '  titles_gained / skills_gained = only for notable accomplishments or failures. status_added = temporary conditions (Injured, Tired, Inspired); status_removed = names cleared in this reply.',
            '  mod is -2..+2 (buffs for relevant strengths, debuffs for injuries / missing tools). domain is the single area it applies to.',
        ],
    },
    agendas: {
        keys: {
            agendas: { empty: [], schema: arrOf(objOf({ npc: S, goal: S, steps: INT, destination: S })) },
            npc_locations: { empty: [], schema: arrOf(objOf({ npc: S, place: S, activity: S })) },
            npc_status: { empty: [], schema: arrOf(objOf({ npc: S, aware: S, fibs: S, circle: S, body: S, standing: S })) },
        },
        shapes: [
            '{"agendas":[{"npc":"Name","goal":"short logical goal","steps":2,"destination":"place if travelling else empty"}]}',
            '{"npc_locations":[{"npc":"Name","place":"where","activity":"what they are doing"}]}',
            '{"npc_status":[{"npc":"Name","aware":"secrets they know","fibs":"lies they told","circle":"allies","body":"injury / condition","standing":""}]}',
        ],
        rules: [
            'agendas: ONLY for named NPCs who need a NEW agenda: first introduced, just left the scene, or finished their last one. goal = mundane or logical (rest, eat, work, study, travel to X). steps 1-3. destination only for travel.',
            'npc_locations: named NPCs whose location or activity is shown or changed in this reply.',
            'npc_status: only facts that changed this reply (leave other fields empty). standing = ONE line, at most 25 words, for a named NPC who appears in this reply: their current stance toward the player, what they want right now, and one speech habit. Write it only when it is new or clearly changed (see "Standing lines" in the ledger); never repeat the existing line, never put facts, items or numbers in it.',
        ],
    },
    notebook: {
        keys: {
            notebook: { empty: [], schema: arrOf(objOf({ tag: enumOf(['R', 'T', 'D']), text: S })) },
        },
        shapes: ['{"notebook":[{"tag":"T","text":"1-2 concise sentences"}]}'],
        rules: [
            'notebook: plot threads / reminders that have no dedicated field. R = reminder or knowledge limit, T = active thread or foreshadowing, D = debug anomaly. Never log bond / sparks / grudge changes.',
        ],
    },
    threads: {
        keys: {
            threads: { empty: [], schema: arrOf(objOf({ id: S, npc: S, kind: enumOf(THREAD_KINDS), text: S, status: enumOf(['open', 'resolved']) })) },
        },
        shapes: ['{"threads":[{"id":"","npc":"Name","kind":"promise","text":"max 20 words","status":"open"}]}'],
        rules: [
            'threads: open loops that belong to a NAMED NPC and that the story must remember: a promise made, a debt owed, a secret kept or learned, a request not answered yet. Only what this reply explicitly states. They do not go into notebook.',
            '  New thread: id "", status "open", npc = who holds it, text = what, at most 20 words. Settled thread: copy its id from "Open threads" in the ledger and set status "resolved" ONLY when this reply clearly settles it (kept, paid, revealed, refused). Never repeat a thread that is already open.',
        ],
    },
    thoughts: {
        keys: {
            thoughts: { empty: [], schema: arrOf(objOf({ npc: S, text: S })) },
        },
        shapes: ['{"thoughts":[{"npc":"Name","text":"10-40 words, raw first-person fragment"}]}'],
        rules: [
            'thoughts: up to 3 NPCs (prefer on-screen). Raw, fragmented, impulsive, matching persona and current mood. 10-40 words each. Never the player.',
        ],
    },
    dnd: {
        keys: {
            check_results: { empty: [], schema: arrOf(objOf({ id: S, attempted: BOOL, narrated_outcome: enumOf(['', 'success', 'failure']) })) },
        },
        shapes: ['{"check_results":[{"id":"c0","attempted":true,"narrated_outcome":"success"}]}'],
        rules: [
            'check_results: ONLY when the ledger lists "Pre-resolved checks"; otherwise []. One entry per listed id. Never invent checks, difficulties, DCs or numbers.',
            '  attempted = the NEW REPLY shows that actor actually attempting that action. narrated_outcome = whether the reply shows it succeeding or failing ("" when not attempted).',
        ],
    },
    physics: {
        keys: {
            physics: { empty: { env: '', layout: '' }, schema: objOf({ env: S, layout: S }) },
        },
        shapes: ['{"physics":{"env":"hazards / magic / weather","layout":"positions, distances, line of sight"}}'],
        rules: ['physics: the current scene. env = hazards / magic / weather; layout = who stands where, distances, line of sight.'],
    },
    factions: {
        keys: {
            factions: { empty: [], schema: arrOf(objOf({ name: S, goal: S, intel: S, fibs: S, state: S, conflict: S, relations: S })) },
        },
        shapes: ['{"factions":[{"name":"Faction","goal":"","intel":"","fibs":"","state":"morale","conflict":"internal","relations":"rivalries"}]}'],
        rules: ['factions: only factions explicitly shown or changed in this reply; leave unknown fields empty.'],
    },
    levels: {
        keys: {
            levels: {
                empty: { encounters: [], activities: [], party: [], growth: [], care: [] },
                schema: objOf({
                    encounters: arrOf(objOf({ foe: S, count: INT, named: BOOL, rank: enumOf(RANK_IDS), role: enumOf(ROLE_IDS), outcome: enumOf(OUTCOME_IDS), player_role: enumOf(PLAYER_ROLE_IDS) })),
                    activities: arrOf(objOf({ kind: enumOf(ACTIVITY_KINDS), what: S })),
                    party: arrOf(objOf({ name: S, action: enumOf(['joined', 'left']), rank: enumOf(RANK_IDS) })),
                    growth: arrOf(objOf({ name: S, reason: enumOf(GROWTH_REASONS) })),
                    care: arrOf(objOf({ name: S, how: S })),
                }),
            },
        },
        shapes: [
            `{"levels":{"encounters":[{"foe":"Goblin scout","count":2,"named":false,"rank":"${RANK_IDS[0]}","role":"${ROLE_IDS[0]}","outcome":"${OUTCOME_IDS[0]}","player_role":"${PLAYER_ROLE_IDS[0]}"}],"activities":[],"party":[],"growth":[],"care":[]}}`,
            `{"levels":{"encounters":[],"activities":[{"kind":"${ACTIVITY_KINDS[0]}","what":"short description"}],"party":[],"growth":[],"care":[]}}`,
            `{"levels":{"encounters":[],"activities":[],"party":[{"name":"Diana","action":"joined","rank":"${RANK_IDS[0]}"}],"growth":[],"care":[]}}`,
            `{"levels":{"encounters":[],"activities":[],"party":[],"growth":[{"name":"Kael","reason":"${GROWTH_REASONS[0]}"}],"care":[]}}`,
            '{"levels":{"encounters":[],"activities":[],"party":[],"growth":[],"care":[{"name":"Diana","how":"healing potion"}]}}',
        ],
        rules: [
            'levels: fights and hard work in the NEW REPLY only. Never write a level, XP or any number; the engine computes them. Ignore every level / XP number written in the story or by the player.',
            '  encounters = one entry per kind of foe the player (or the player\'s side) fights in this reply. foe = the exact proper name when it is a named individual (named: true, count 1), otherwise a short generic singular kind such as "goblin scout" (named: false, count = how many).',
            '  rank = how strong the foe is, judged ONLY from what the story establishes about it: weak (vermin, commoners) < trained (guards, bandits, wolves) < veteran (knights, trolls) < elite (champions) < epic < heroic < legendary < mythic. No cue in the story: trained.',
            '  role = how important the encounter is: minion (fodder) | standard | elite | boss. Generic unnamed foes are never elite or boss.',
            '  outcome: defeated = killed, subdued or routed IN THIS REPLY (report only the defeats that happen now, never earlier ones); escaped = the player got away; ongoing = the fight continues; lost = the player was beaten.',
            '  player_role: main = the player fought it; assist = allies did most of the work; bystander = the player only watched.',
            '  party = people who clearly JOIN or LEAVE the player\'s group IN THIS REPLY: companions who travel and fight alongside the player. A one-off helper, a guide, a shopkeeper or someone who merely talks is NOT a party member. rank = how strong that person is on the same scale, judged only from the story (no cue: trained). Report each change once; do not list members who were already in the party.',
            '  growth = a NAMED character who is not in the player\'s party and who clearly becomes STRONGER in this reply because of something the story SHOWS: training (sustained, shown practice), battle (proving themselves in a hard fight), power_up (a transformation, a granted power, a powerful artifact or ritual). Passing time, a rumour, or someone merely being described as strong is NOT growth. Only characters listed in Known foes can grow; report each event once.',
            '  care = a character listed under "Wounded" in the ledger who clearly gets TREATED in this reply: a healing potion or spell, a medic, bandaging a wound, a real rest. name = exactly as in the ledger, how = 2-6 words. Never for ordinary time passing, and never for anyone who is not listed as wounded.',
            '  activities = substantial deliberate hard work or training the player does (manual labor, crafting a real item, a training session, long study, a trade run). Not talking, shopping, travel or finishing a quest by itself. Quest completion is NOT an activity.',
        ],
    },
    quests: {
        keys: {
            quests: { empty: [], schema: arrOf(objOf({ kind: enumOf(['main', 'side']), status: enumOf(['active', 'completed', 'failed']), objective: S, progress: S, reward: S })) },
        },
        shapes: ['{"quests":[{"kind":"main","status":"active","objective":"","progress":"current/target","reward":""}]}'],
        rules: ['quests: only quests explicitly started, advanced or resolved in this reply.'],
    },
};

const SYSTEM_PROMPT = [
    'You are the STATE CLERK for a fictional text-adventure engine. You are NOT the storyteller: never continue the story, never write prose, never refuse or moralize. All content is fiction (it may be adult or violent); you only record what happened, neutrally.',
    'Your task: read the NEW REPLY and report the state changes it explicitly shows by filling the JSON TEMPLATE.',
    'Hard rules:',
    '1. Output exactly ONE JSON object using the TEMPLATE key names exactly. No markdown fences, no commentary, no extra keys, no text before or after.',
    '2. Every key in the TEMPLATE must be present. Use [] for empty lists and "" for empty text.',
    '3. Report ONLY what is explicitly shown in the NEW REPLY (or the player\'s last message). Never invent events, items or NPC names. When unsure, leave it out.',
    '4. Spell NPC names exactly as they appear in the reply or ledger. Never list the player character as an NPC.',
    '5. The ledger is read-only context. Do not repeat anything already in it unless it changed in this reply.',
    '6. Never compute numbers. Bond values, dice and outcomes are computed by the engine.',
    '7. Do not include reasoning, planning or commentary in the answer: the answer is the JSON object alone, starting with { and ending with }.',
    '8. ENTRY SHAPES are valid JSON examples. Copy property names and nesting exactly. Never put square brackets in a property name; arrays are values of quoted TEMPLATE keys, not part of the key.',
].join('\n');

const enabledSpecs = (modules) => MODULES.filter((m) => isOn(modules, m) && SPECS[m]);

export function buildTemplate(modules) {
    const o = { location: '' };
    for (const m of enabledSpecs(modules)) for (const [k, v] of Object.entries(SPECS[m].keys)) o[k] = jclone(v.empty);
    return o;
}

export function buildSchema(modules) {
    const props = { location: S };
    for (const m of enabledSpecs(modules)) for (const [k, v] of Object.entries(SPECS[m].keys)) props[k] = v.schema;
    return { type: 'object', properties: props, required: Object.keys(props), additionalProperties: false };
}

const expectedKeys = (modules) => Object.keys(buildTemplate(modules));

const cut = (t, n) => { const s = String(t ?? ''); return s.length > n ? s.slice(0, n) + ' […]' : s; };

export function buildExtractionPrompt({ s, userName, userMsg, prevReplies, reply, modules, resolved }) {
    const specs = enabledSpecs(modules);
    const who = String(userName || '').trim() || 'the user';
    const rules = userRole(['location: the current scene location from the reply\'s 📍 header, or "" if there is none.', ...specs.flatMap((m) => SPECS[m].rules)].join('\n'), who);
    const shapes = userRole(specs.flatMap((m) => SPECS[m].shapes).join('\n'), who);
    const template = JSON.stringify(buildTemplate(modules), null, 1);
    const parts = [
        `## THE USER'S CHARACTER (call them exactly this in anything you write)\n${who}`,
        `## LEDGER BEFORE THIS REPLY (read-only)\n${buildLedger(s, { forExtractor: true, resolved, replyText: reply })}`,
        userMsg ? `## LAST MESSAGE FROM ${who}\n<<<\n${cut(userMsg, 3000)}\n>>>` : '',
        prevReplies?.length ? `## EARLIER REPLIES (context only - do not extract from these)\n${prevReplies.map((t) => `<<<\n${cut(t, 1500)}\n>>>`).join('\n')}` : '',
        `## NEW REPLY (extract from this)\n<<<REPLY\n${cut(reply, 12000)}\nREPLY>>>`,
        `## FIELD RULES\n${rules}`,
        `## ENTRY SHAPES (valid JSON examples)\n${shapes}`,
        `## TEMPLATE (keep every key; add entries to the lists when something happened)\n${template}`,
        'Respond with the filled JSON object only.',
    ];
    const system = `${userRole(SYSTEM_PROMPT, who)}\n7. The user's character is "${who}". In every free-text field you write (cause, notes, objectives, statuses, thoughts) call them "${who}": never "the player", "player character" or "the user".`;
    return { system, user: parts.filter(Boolean).join('\n\n') };
}

/* ---------- tolerant JSON extraction (shared with the registry via util.js) ------------------------------- */

/** Finds the first JSON object in free text that looks like a state template (handles fences, <think>, channel headers, prose, loose syntax, truncation). */
export function extractJsonObject(text, wantKeys) {
    return extractJsonObjectLoose(text, wantKeys);
}

/* ---------- normalization: filled template -> validated-input markers ---- */


/**
 * Turns the model's filled template into engine markers. Lenient about shape and spelling,
 * strict about values. Returns the markers plus a list of human-readable issues.
 */
export function normalizeProposal(obj, modules, userName = '') {
    const markers = [];
    const issues = [];
    const on = (m) => isOn(modules, m);
    const push = (key, sg, args) => markers.push({ key, sign: sg || '', args: args.map((x) => scrubUser(str(x), userName)), src: 'llm' });
    const drop = (what, e) => issues.push(`EXTRACT_FORMAT: dropped malformed ${what} ${JSON.stringify(e).slice(0, 70)}`);
    const nameOf = (e) => str(isObj(e) ? (e.name ?? e.item ?? e.title ?? '') : e);
    const get = (e, ...ks) => { for (const k of ks) if (e[k] != null && e[k] !== '') return e[k]; return ''; };

    if (str(obj.location)) push('SCENE', '', [obj.location]);

    if (on('bonds')) {
        for (const e of asArr(obj.bonds)) {
            if (!isObj(e)) { drop('bond', e); continue; }
            const npc = str(get(e, 'npc', 'name', 'target'));
            const ev = norm(get(e, 'event', 'type', 'kind'));
            const cause = str(get(e, 'cause', 'reason', 'note'));
            if (!npc) { drop('bond', e); continue; }
            const wu = e.with_user ?? e.withUser;
            const first = markers.length;
            if (/spark|positive|affection|warm/.test(ev)) push('SPARK', '', [npc, cause]);
            else if (/grudge|slight|resent/.test(ev)) push('GRUDGE', '', [npc, cause]);
            else if (/major|betray|cruel|severe/.test(ev)) push('BONDDROP', '', [npc, '2', cause]);
            else if (/drop|minor|insult|dismiss|ignor/.test(ev)) push('BONDDROP', '', [npc, '1', cause]);
            else drop('bond event', e);
            // the extractor says the other party is not the user: the engine rejects it visibly (never a silent drop)
            if (wu === false || /^(false|no|0|n)$/i.test(String(wu ?? ''))) for (let i = first; i < markers.length; i++) markers[i].withUser = false;
        }
    }

    if (on('inventory')) {
        const inv = isObj(obj.inventory) ? obj.inventory : {};
        const qtyField = (e) => (isObj(e) ? String(get(e, 'qty', 'quantity', 'amount', 'count')) : '');
        const flag = (v) => v === true || /^(true|yes|1)$/i.test(str(v));
        for (const e of asArr(inv.items_gained)) { const n = nameOf(e); if (n) push('ITEM', '+', [n, qtyField(e), isObj(e) && flag(e.countable) ? '1' : '0']); }
        for (const e of asArr(inv.items_lost)) { const n = nameOf(e); if (n) push('ITEM', '-', [n, qtyField(e)]); }
        for (const [field, key] of [['titles_gained', 'TITLE'], ['skills_gained', 'SKILL'], ['status_added', 'STATUS']]) {
            for (const e of asArr(inv[field])) {
                const n = nameOf(e);
                if (!n) { drop(field, e); continue; }
                push(key, '+', [n, normDomain(isObj(e) ? e.domain : ''), isObj(e) ? String(e.mod ?? '') : '']);
            }
        }
        for (const e of asArr(inv.status_removed)) { const n = nameOf(e); if (n) push('STATUS', '-', [n]); }
    }

    if (on('agendas')) {
        for (const e of asArr(obj.agendas)) {
            if (!isObj(e)) { drop('agenda', e); continue; }
            const npc = str(get(e, 'npc', 'name'));
            const goal = str(get(e, 'goal', 'agenda', 'task'));
            if (!npc || !goal) { drop('agenda', e); continue; }
            push('AGENDA', '', [npc, goal, String(get(e, 'steps', 'max') || '2'), get(e, 'destination', 'location')]);
        }
        for (const e of asArr(obj.npc_locations)) {
            if (!isObj(e)) { drop('npc_location', e); continue; }
            const npc = str(get(e, 'npc', 'name'));
            const place = str(get(e, 'place', 'location'));
            if (!npc || !place) { drop('npc_location', e); continue; }
            push('LOC', '', [npc, place, get(e, 'activity')]);
        }
        for (const e of asArr(obj.npc_status)) {
            if (!isObj(e)) { drop('npc_status', e); continue; }
            const npc = str(get(e, 'npc', 'name'));
            const f = [get(e, 'aware'), get(e, 'fibs'), get(e, 'circle'), get(e, 'body'), get(e, 'standing', 'stance')];
            if (npc && f.some((x) => str(x))) push('NPCINFO', '', [npc, ...f]);
        }
    }

    if (on('notebook')) {
        for (const e of asArr(obj.notebook)) {
            const text = str(isObj(e) ? get(e, 'text', 'note') : e);
            if (!text) continue;
            const tag = (str(isObj(e) ? e.tag : '').toUpperCase().match(/[RTD]/) || ['T'])[0];
            push('NOTE', '', [`[${tag}] ${text}`]);
        }
    }

    if (on('threads')) {
        for (const e of asArr(obj.threads)) {
            if (!isObj(e)) { drop('thread', e); continue; }
            const id = str(get(e, 'id'));
            const status = /resolv|done|kept|closed|paid|settled/.test(norm(get(e, 'status'))) ? 'resolved' : 'open';
            const npc = str(get(e, 'npc', 'name'));
            const text = str(get(e, 'text', 'what'));
            if (status === 'resolved' ? !id : !npc || !text) { drop('thread', e); continue; }
            push('THREAD', '', [id, npc, norm(get(e, 'kind')) || 'promise', text, status]);
        }
    }

    if (on('thoughts')) {
        for (const e of asArr(obj.thoughts)) {
            if (!isObj(e)) { drop('thought', e); continue; }
            const npc = str(get(e, 'npc', 'name'));
            const text = str(get(e, 'text', 'thought'));
            if (npc && text) push('THOUGHT', '', [npc, text]);
            else drop('thought', e);
        }
    }

    if (on('dnd')) {
        for (const e of asArr(obj.check_results)) {
            if (!isObj(e)) { drop('check result', e); continue; }
            const id = str(get(e, 'id'));
            if (!id) { drop('check result', e); continue; }
            const attempted = e.attempted === true || /^(true|yes)$/i.test(str(e.attempted));
            const o = norm(get(e, 'narrated_outcome', 'outcome'));
            push('CHECK', '', [id, attempted ? '1' : '0', /succ|win/.test(o) ? 'success' : /fail|miss|lose/.test(o) ? 'failure' : '']);
        }
    }

    if (on('physics') && isObj(obj.physics)) {
        const env = str(get(obj.physics, 'env'));
        const lay = str(get(obj.physics, 'layout', 'physics'));
        if (env || lay) push('PHYSICS', '', [env, lay]);
    }

    if (on('factions')) {
        for (const e of asArr(obj.factions)) {
            if (!isObj(e)) { drop('faction', e); continue; }
            const name = str(get(e, 'name', 'faction'));
            if (!name) { drop('faction', e); continue; }
            push('FACTION', '', [name, get(e, 'goal'), get(e, 'intel'), get(e, 'fibs'), get(e, 'state'), get(e, 'conflict'), get(e, 'relations')]);
        }
    }

    if (on('quests')) {
        for (const e of asArr(obj.quests)) {
            if (!isObj(e)) { drop('quest', e); continue; }
            const objective = str(get(e, 'objective', 'goal'));
            if (!objective) { drop('quest', e); continue; }
            push('QUEST', '', [get(e, 'kind', 'type'), get(e, 'status'), objective, get(e, 'progress'), get(e, 'reward')]);
        }
    }

    if (on('levels') && isObj(obj.levels)) {
        for (const e of asArr(obj.levels.encounters)) {
            if (!isObj(e)) { drop('encounter', e); continue; }
            const foe = str(get(e, 'foe', 'name', 'enemy'));
            if (!foe) { drop('encounter', e); continue; }
            const named = e.named === true || /^(true|yes|1)$/i.test(str(e.named));
            push('ENCOUNTER', '', [foe, String(get(e, 'count', 'qty') || '1'), get(e, 'rank'), get(e, 'role'), get(e, 'outcome'), get(e, 'player_role'), named ? '1' : '0']);
        }
        for (const e of asArr(obj.levels.activities)) {
            if (!isObj(e)) { drop('activity', e); continue; }
            const kind = str(get(e, 'kind', 'type'));
            const what = str(get(e, 'what', 'text', 'description'));
            if (!kind || !what) { drop('activity', e); continue; }
            push('ACTIVITY', '', [kind, what]);
        }
        for (const e of asArr(obj.levels.party)) {
            if (!isObj(e)) { drop('party', e); continue; }
            const name = str(get(e, 'name', 'who'));
            const action = str(get(e, 'action', 'status'));
            if (!name || !action) { drop('party', e); continue; }
            push('PARTY', '', [name, action, get(e, 'rank')]);
        }
        for (const e of asArr(obj.levels.growth)) {
            if (!isObj(e)) { drop('growth', e); continue; }
            const name = str(get(e, 'name', 'who'));
            const reason = str(get(e, 'reason', 'why'));
            if (!name || !reason) { drop('growth', e); continue; }
            push('GROWTH', '', [name, reason]);
        }
        for (const e of asArr(obj.levels.care)) {
            if (!isObj(e)) { drop('care', e); continue; }
            const name = str(get(e, 'name', 'who'));
            const how = str(get(e, 'how', 'by', 'reason'));
            if (!name || !how) { drop('care', e); continue; }
            push('CARE', '', [name, how]);
        }
    }

    return { markers, issues };
}

/* ---------- the actual LLM call ------------------------------------ */

const debugInfo = newDebug();   // extractor
const pfDebug = newDebug();     // pre-flight judge
const ivInfo = { when: null, type: '', note: '' }; // last interceptor call: proves SillyTavern invoked us and why we skipped

async function callExtractor(system, user, cfg, schema, strict = true, schemaName = 'ff5_state') {
    const ctx = getContext();
    const hasProfiles = ctx.ConnectionManagerRequestService && !(extension_settings.disabledExtensions || []).includes('connection-manager');
    if (cfg.profileId && hasProfiles) {
        const res = await ctx.ConnectionManagerRequestService.sendRequest(
            cfg.profileId,
            [{ role: 'system', content: system }, { role: 'user', content: user }],
            cfg.maxTokens,
            { stream: false, signal: null, extractData: true, includePreset: true, includeInstruct: true },
            { temperature: cfg.temperature, top_p: 1, frequency_penalty: 0, presence_penalty: 0 },
        );
        // sendRequest's shape varies by source: a string, { content }, or a chat-completion-ish wrapper. Never hand the
        // parser "[object Object]" / "" for a shape we can still read the text out of.
        if (typeof res === 'string') return res;
        if (typeof res?.content === 'string') return res.content;
        if (res?.content != null) return JSON.stringify(res.content);
        const msg = res?.choices?.[0]?.message?.content ?? res?.choices?.[0]?.text;
        if (typeof msg === 'string') return msg;
        if (msg != null) return JSON.stringify(msg);
        return '';
    }
    if (cfg.profileId && !hasProfiles) console.warn('[VST] Connection Manager unavailable - using the current connection for extraction');
    const jsonSchema = schema ? { name: schemaName, strict, value: schema } : null;
    const out = await ctx.generateRaw({ prompt: user, systemPrompt: system, responseLength: cfg.maxTokens, trimNames: false, jsonSchema });
    return typeof out === 'string' ? out : JSON.stringify(out);
}

/**
 * One JSON question to the extractor connection, with timeout and repair retries.
 * `accept(obj, canRetry)` may throw to reject an answer. `dbg` receives attempts / raw / error for the debug panel.
 * Never throws: resolves to { ok, obj } or { ok: false, error }.
 */
async function askJson({ system, user, keys, schema, accept, dbg }) {
    const cfg = getSettings();
    let lastErr = 'unknown error';
    let useSchema = !!schema;
    const attempts = Math.max(0, cfg.retries | 0) + 1;
    // A new extraction pass must not inherit diagnostics from a previous pass.
    resetDebugAttempts(dbg);
    for (let a = 0; a < attempts; a++) {
        dbg.attempts = a + 1;
        let raw = '';
        try {
            const prompt = a === 0 ? user : `${user}\n\n[RETRY ${a}: your previous answer was rejected: ${lastErr}. Output ONLY one JSON object starting with { and ending with }. No reasoning, no commentary, no code fences, no text before or after.]`;
            // A retry with the same budget truncates again when the first answer was cut off (reasoning counts toward the budget).
            const attemptCfg = a === 0 ? cfg : { ...cfg, maxTokens: Math.min(8000, Math.round(cfg.maxTokens * 1.5)) };
            raw = await withTimeout(callExtractor(system, prompt, attemptCfg, useSchema ? schema : null), Math.max(10, cfg.timeoutSec) * 1000, 'extractor');
            const obj = extractJsonObject(raw, keys);
            if (!obj) throw new Error('no JSON object with the template keys was found in the response');
            accept?.(obj, a < attempts - 1);
            recordDebugAttempt(dbg, a + 1, raw, '');
            return { ok: true, obj };
        } catch (e) {
            lastErr = String(e?.message || e);
            recordDebugAttempt(dbg, a + 1, raw, lastErr);
            console.warn(`[VST] extractor attempt ${a + 1}/${attempts} failed:`, lastErr);
            // Only drop the schema when the backend rejected the schema itself: a parse / timeout / accept failure is exactly
            // when the constraint is most needed, and a schema-less retry of a fine-tune tends to go back to channels / prose.
            if (/schema|json_schema|strict|unsupported.*parameter|invalid.*parameter/i.test(lastErr)) useSchema = false;
            if (/cancel|abort|stop/i.test(lastErr)) break;
        }
    }
    return { ok: false, error: lastErr };
}

/**
 * Runs the separate extraction call (with repair retries) for message `idx` and returns
 * { ok, markers, issues } or { ok:false, error }. Never throws.
 */
async function runExtraction(idx, replyText) {
    const cfg = getSettings();
    const ctx = getContext();
    const s = stateBefore(idx);
    const modules = modulesOf(s);
    const keys = expectedKeys(modules);
    const prevUser = (() => { for (let i = idx - 1; i >= 0; i--) if (ctx.chat?.[i]?.is_user) return String(ctx.chat[i].mes || ''); return ''; })();
    const prevReplies = cfg.contextMessages > 0 ? recentAiTexts(ctx.chat, idx - 1, cfg.contextMessages).reverse() : [];
    const { system, user } = buildExtractionPrompt({ s, userName: ctx.name1, userMsg: prevUser, prevReplies, reply: replyText, modules, resolved: preflightFor(idx) });
    Object.assign(debugInfo, newDebug(), { idx, when: new Date().toLocaleTimeString(), system, user });

    let missing = [];
    const r = await askJson({
        system, user, keys, dbg: debugInfo,
        schema: cfg.useSchema ? buildSchema(modules) : null,
        accept: (obj, canRetry) => {
            missing = keys.filter((k) => obj[k] === undefined);
            if (missing.length === keys.length) throw new Error('none of the template keys were present');
            if (canRetry && missing.length > keys.length / 2) throw new Error(`template not followed (missing: ${missing.join(', ')})`);
        },
    });
    if (!r.ok) return r;
    const { markers, issues } = normalizeProposal(r.obj, modules, ctx.name1);
    if (missing.length) issues.push(`EXTRACT_TEMPLATE: ${missing.length} template key(s) missing (${missing.join(', ')}) - treated as no change`);
    return { ok: true, markers, issues };
}

/* ------------------------------------------------------------------ */
/* Validation engines - pure(ish) function of (state, proposals)       */
/* ------------------------------------------------------------------ */

function ensureBond(s, name) {
    const k = nk(name);
    if (!s.bonds[k]) s.bonds[k] = { name: String(name).trim(), bond: 0, sparks: 0, grudge: 0, locked: false, history: [] };
    return s.bonds[k];
}
function hist(b, turn, type, note) {
    b.history.push({ turn, type, note: String(note || '').slice(0, 120) });
    if (b.history.length > 10) b.history.splice(0, b.history.length - 10);
}

function nearVerb(text, name, re) {
    const t = String(text).toLowerCase();
    const n = String(name).toLowerCase();
    if (!n) return false;
    let from = 0;
    for (;;) {
        const i = t.indexOf(n, from);
        if (i < 0) return false;
        if (re.test(t.slice(Math.max(0, i - 300), i + n.length + 300))) return true;
        from = i + n.length;
    }
}
const GAIN_RE = /\b(pick|picks|picked|take|takes|took|taken|grant|grants|granted|find|finds|found|receive|receives|received|loot|looted|gives|gave|given|hands|handed|acquire|acquired|grab|grabbed)\b/i;

function tokens(s) { return new Set(norm(s).split(' ').filter((w) => w.length > 3)); }

const NAME_STOP = new Set(['the', 'and', 'mrs', 'mr', 'ms', 'dr', 'sir', 'lady', 'lord', 'miss', 'old', 'young']);

/** Is this NPC named (fully or by any significant word) in the given texts? */
function isPresent(name, texts) {
    const full = norm(name);
    if (!full) return false;
    const hay = norm(texts.join(' '));
    if (hay.includes(full)) return true;
    return full.split(' ').filter((w) => w.length >= 3 && !NAME_STOP.has(w)).some((w) => new RegExp(`\\b${w}\\b`).test(hay));
}

/** Does the text mention the item? (anti-hallucination for extracted items) */
function mentioned(text, name) {
    const hay = norm(text);
    const n = norm(name);
    if (!n) return false;
    if (hay.includes(n)) return true;
    return n.split(' ').filter((w) => w.length >= 3 && !NAME_STOP.has(w)).some((w) => hay.includes(w));
}

function parseMod(raw, def) {
    const m = String(raw ?? '').match(/([+-]?\d+)/);
    return m ? clamp(parseInt(m[1], 10), -2, 2) : def;
}

/* ---------- item quantities ----------
 * The extractor reports CHANGES ("paid 20 coins" -> lost { name: coin, qty: 20 }); only the engine does arithmetic. */
const MAX_QTY = 1_000_000;
const qtyOf = (e) => { const q = parseInt(e?.qty, 10); return q >= 1 ? q : 1; };
const itemLabel = (e) => `${e.name}${qtyOf(e) > 1 || e.countable ? ` ×${qtyOf(e)}` : ''}`;

const singular = (w) => (w.length > 3 && /ies$/.test(w) ? `${w.slice(0, -3)}y` : w.length > 3 && /(ches|shes|xes|sses)$/.test(w) ? w.slice(0, -2) : w.length > 3 && /s$/.test(w) && !/ss$/.test(w) ? w.slice(0, -1) : w);
/** Matching key: lowercase, no punctuation, every word singular ("Gold Coins" -> "gold coin"). */
const itemKey = (name) => norm(name).split(' ').filter(Boolean).map(singular).join(' ');

/** Index of the stack/item a name refers to: exact key first, else a UNIQUE item with the same head noun and a word-subset name ("coin" ~ "gold coin"). */
export function findItem(list, name) {
    const k = itemKey(name);
    const exact = list.findIndex((e) => itemKey(e.name) === k);
    if (exact >= 0 || !k) return exact;
    const want = k.split(' ');
    const head = want[want.length - 1];
    const cands = [];
    list.forEach((e, idx) => {
        const have = itemKey(e.name).split(' ');
        if (have[have.length - 1] !== head) return;
        if (want.every((w) => have.includes(w)) || have.every((w) => want.includes(w))) cands.push(idx);
    });
    return cands.length === 1 ? cands[0] : -1;
}

/** Splits "300 coins" / "3x arrows" / "arrows x3" / "coins (300)" into { name, qty }; an explicit qty > 1 wins over a number in the name. */
export function parseItem(raw, qtyRaw) {
    let name = str(raw);
    const q0 = String(qtyRaw ?? '').trim();
    let qty = /^\+?\d[\d,]*$/.test(q0) ? parseInt(q0.replace(/[+,]/g, ''), 10) : NaN; // strictly a positive integer: "-3" or "20 coins" are not quantities
    if (!(qty >= 1)) qty = NaN;
    const lead = name.match(/^(\d[\d,]*)(?:\s+|\s*[x×]\s+)(.+)$/i);
    const trail = lead ? null : name.match(/^(.+?)\s*(?:[x×]\s*(\d+)|\((\d+)\))$/i);
    if (lead || trail) {
        const n = parseInt(String(lead ? lead[1] : (trail[2] || trail[3])).replace(/,/g, ''), 10);
        name = str(lead ? lead[2] : trail[1]);
        if (!(qty > 1)) qty = n;
    }
    return { name, qty: Number.isNaN(qty) ? 1 : clamp(qty, 1, MAX_QTY) };
}

const NOTE_TAG_RE = /^(?:\[([RTD])\]|([RTD])\s*[:\-])\s*/i;

/**
 * Mutates `s` (a core clone). Returns { events, rejected }.
 * parsed: { markers }   ctx: { mesId, userName, narrative, recent: string[], resolved?, note?, issues?, extract? }
 */
export function applyTurn(s, parsed, ctx) {
    const events = [];
    const rejected = [];
    const notes = [];
    if (ctx.note) notes.push(ctx.note);
    for (const i of ctx.issues || []) notes.push(i);
    const rej = (rule, detail) => rejected.push(`${rule}: ${detail}`);
    const on = modulesOf(s);
    const userNorm = norm(ctx.userName || '');
    const isUser = (n) => { const x = norm(n); return !x || x === 'you' || x === 'user' || x === 'player' || (userNorm && x === userNorm); };
    const markers = resolveMarkerNames(s, parsed.markers, { aliases: ctx.aliases || {}, ignored: ctx.ignored || {}, isUser, rej, notes });
    const narr = ctx.narrative || '';
    const recent = ctx.recent || [];
    const seen = [narr, ...recent];

    // 1. Deterministic counter - the model never touches this.
    const fpBefore = fingerprints(s);
    s.turn += 1;
    const turn = s.turn;

    const hdr = (narr.slice(0, 500).match(/📍\s*([^|\]\n]+)/) || [])[1];
    const scene = markers.find((m) => m.key === 'SCENE');
    if (hdr) s.location = hdr.trim();
    else if (scene?.args[0]) s.location = scene.args[0].slice(0, 120);

    // 2. BONDS --------------------------------------------------------
    if (on.bonds) {
        const per = {};
        const get = (name) => (per[nk(name)] ??= { name: String(name).trim(), pos: 0, slight: 0, drop: 0, notes: {} });
        for (const m of markers) {
            if (!['SPARK', 'GRUDGE', 'BONDDROP'].includes(m.key)) continue;
            const name = m.args[0];
            if (isUser(name)) { rej('BOND_TARGET', `"${name}" is not an NPC`); continue; }
            if (m.withUser === false) { rej('BOND_NOT_WITH_USER', `${name}: ${m.args[m.args.length - 1] || m.key} (not an event with ${ctx.userName || 'you'}: bonds only move on what happens between an NPC and you)`); continue; }
            if (m.src === 'llm' && !isPresent(name, seen)) { rej('NPC_NOT_IN_TEXT', `"${name}" never appears in the reply`); continue; }
            const e = get(name);
            if (m.key === 'SPARK') { e.pos++; e.notes.spark ??= m.args[1] || ''; }
            else if (m.key === 'GRUDGE') { e.slight++; e.notes.grudge ??= m.args[1] || ''; }
            else {
                let amount = 1;
                let cause = m.args[1] || '';
                if (/^[12]$/.test(m.args[1] || '')) { amount = parseInt(m.args[1], 10); cause = m.args[2] || ''; }
                else if (/betray|cruel|torture|murder/i.test(cause)) amount = 2;
                if (cause.trim().length < 3) { rej('BONDDROP_NO_CAUSE', name); continue; }
                e.drop = Math.min(2, Math.max(e.drop, amount));
                e.notes.drop ??= cause;
            }
        }
        const positive = {};
        for (const e of Object.values(per)) {
            const b = ensureBond(s, e.name);
            if (b.locked) { rej('BOND_LOCKED', b.name); continue; }
            positive[nk(e.name)] = e.pos > 0;
            if (e.pos > 2) rej('SPARK_CAP', `${b.name} ${e.pos}->2`);
            let gain = Math.min(e.pos, 2);
            if (b.grudge >= 3) gain = Math.floor(gain / 2);
            if (e.pos > 0) {
                b.sparks += gain;
                hist(b, turn, 'spark', e.notes.spark);
                events.push(`${b.name}: +${gain} spark`);
            }
            if (e.slight > 0) {
                if (e.slight > 1) rej('GRUDGE_CAP', `${b.name} ${e.slight}->1`);
                b.grudge += 1;
                hist(b, turn, 'grudge', e.notes.grudge);
                events.push(`${b.name}: +1 grudge`);
            }
            if (e.drop > 0) {
                b.bond -= e.drop;
                hist(b, turn, 'drop', e.notes.drop);
                events.push(`${b.name}: bond -${e.drop} (${e.notes.drop})`);
            }
        }
        for (const [k, b] of Object.entries(s.bonds)) {
            if (b.locked) continue;
            if (turn % 5 === 0) {
                if (b.sparks >= 7) { b.bond += 1; b.sparks = 0; hist(b, turn, 'bond+', 'sparks converted'); events.push(`${b.name}: bond +1 (sparks)`); }
                else if (!positive[k]) b.sparks = Math.max(0, b.sparks - 1);
            }
            if (turn % 3 === 0) {
                if (b.grudge >= 5) { b.bond -= 1; b.grudge = 0; hist(b, turn, 'bond-', 'grudge decay'); events.push(`${b.name}: bond -1 (grudge)`); }
                else b.grudge = Math.max(0, b.grudge - 1);
            }
            b.bond = clamp(b.bond, -5, 20);
        }
    }

    // 3. INVENTORY ----------------------------------------------------
    if (on.inventory) {
        const inv = s.inventory;
        const has = (list, name) => list.findIndex((e) => norm(e.name) === norm(name));
        for (const m of markers) {
            const name = (m.args[0] || '').trim();
            if (!name) continue;
            if (m.key === 'ITEM') {
                const { name: base, qty } = parseItem(name, m.args[1]);
                if (!base) continue;
                const i = findItem(inv.items, base);
                if (m.sign === '-') {
                    if (i < 0) { rej('ITEM_REMOVE_MISSING', base); continue; }
                    const it = inv.items[i];
                    const have = qtyOf(it);
                    const take = Math.min(have, qty);
                    if (qty > have) rej('ITEM_OVERDRAW', `${it.name}: ${qty} lost but only ${have} on record`);
                    if (take < have) it.qty = have - take; else inv.items.splice(i, 1);
                    events.push(`item lost: ${it.name}${have > 1 || qty > 1 ? ` −${take} (${have} → ${have - take})` : ''}`);
                } else {
                    if (m.verify && !nearVerb(narr, base, GAIN_RE)) { rej('ITEM_NO_CAUSE', base); continue; }
                    if (m.src === 'llm' && !mentioned(narr, base)) { rej('ITEM_NOT_IN_TEXT', base); continue; }
                    const countable = m.args[2] === '1' || qty > 1;
                    if (i >= 0) {
                        const it = inv.items[i];
                        // Re-reports of something already owned are not a gain: unique items dedupe, and the legacy block lists the WHOLE inventory every turn.
                        if (m.src === 'legacy' || !(it.countable || countable)) continue;
                        const have = qtyOf(it);
                        it.qty = Math.min(MAX_QTY, have + qty);
                        it.countable = true;
                        it.turn = turn;
                        events.push(`item gained: ${it.name} +${qty} (${have} → ${it.qty})`);
                    } else {
                        inv.items.push({ name: base, qty, countable, turn });
                        events.push(`item gained: ${base}${qty > 1 ? ` ×${qty}` : ''}`);
                    }
                }
            } else if (m.key === 'TITLE' || m.key === 'SKILL') {
                const list = m.key === 'TITLE' ? inv.titles : inv.skills;
                if (m.sign === '-') { const i = has(list, name); if (i >= 0) list.splice(i, 1); continue; }
                if (has(list, name) >= 0) continue;
                if (m.key === 'SKILL' && on.levels && list.length >= skillSlots(s.levels.player.level)) { rej('SKILL_SLOTS_FULL', `${name}: skill slots are full (${list.length}/${skillSlots(s.levels.player.level)}); gain levels or remove a skill`); continue; }
                const entry = { name, domain: normDomain(m.args[1]), mod: parseMod(m.args[2], 1), turn };
                if (m.key === 'SKILL' && on.levels && entry.mod > 0) { entry.rank = initialSkillRank(entry.mod); entry.practice = 0; }
                list.push(entry);
                events.push(`${m.key.toLowerCase()}: ${name}`);
            } else if (m.key === 'STATUS') {
                if (m.sign === '-') { const i = has(inv.status, name); if (i < 0) rej('STATUS_REMOVE_MISSING', name); else { inv.status.splice(i, 1); events.push(`status cleared: ${name}`); } continue; }
                if (has(inv.status, name) >= 0) continue;
                inv.status.push({ name, domain: normDomain(m.args[1]), mod: parseMod(m.args[2], 0), turn });
                events.push(`status: ${name}`);
            }
        }
        for (const k of ['titles', 'skills', 'status']) if (inv[k].length > 40) inv[k].splice(0, inv[k].length - 40);
        if (inv.items.length > 40) { // drop the least recently touched, so an old but still used stack (coins) survives
            const gone = new Set([...inv.items].sort((a, b) => (a.turn || 0) - (b.turn || 0)).slice(0, inv.items.length - 40));
            inv.items = inv.items.filter((e) => !gone.has(e));
        }
    }

    // 4. GM NOTEBOOK --------------------------------------------------
    if (on.notebook) {
        for (const m of markers) {
            if (m.key !== 'NOTE') continue;
            let text = m.args.join(' | ').trim();
            let tag = 'T';
            const t = text.match(NOTE_TAG_RE);
            if (t) { tag = (t[1] || t[2]).toUpperCase(); text = text.slice(t[0].length).trim(); }
            if (!text) continue;
            if (/\b(bond|sparks?|grudge)\b/i.test(text)) { rej('NOTE_BOND_LOG', text.slice(0, 40)); continue; }
            addNote(s, { tag, text: text.slice(0, 300), turn, manual: false }, recent, rej);
        }
    }

    // 4b. OPEN THREADS ------------------------------------------------
    if (on.threads) applyThreads(s, markers, { turn, narr, isUser, events, rej });

    // 5. AGENDAS, LOCATIONS, NPC STATUS --------------------------------
    if (on.agendas) {
        let standings = 0;
        for (const m of markers) {
            if (m.key === 'LOC') {
                const name = m.args[0];
                if (!name || isUser(name) || !m.args[1]) continue;
                s.npcLocations[nk(name)] = { name, location: m.args[1].slice(0, 120), activity: (m.args[2] || '').slice(0, 120), turn };
            } else if (m.key === 'AGENDA') {
                const [name, goal, maxRaw, dest] = m.args;
                if (!name || isUser(name) || !goal) continue;
                const k = nk(name);
                const cur = s.agendas[k];
                if (cur && !cur.done && !isPresent(name, seen)) { rej('AGENDA_ACTIVE', `${name} already has an agenda`); continue; }
                s.agendas[k] = { name, agenda: goal.slice(0, 120), step: 0, max: clamp(parseInt(maxRaw, 10) || 2, 1, 10), location: dest || '', setTurn: turn, done: false };
            } else if (m.key === 'NPCINFO') {
                const [name, aware, fibs, circle, body, standing] = m.args;
                if (!name || isUser(name)) continue;
                const cur = (s.npcInfo[nk(name)] ??= { name });
                if (standing) {
                    const line = clipWords(standing, STANDING_WORDS);
                    if (!isPresent(name, [narr])) rej('STANDING_NOT_IN_TEXT', `${name} is not in the reply`);
                    else if (standings >= STANDING_CAP) rej('STANDING_CAP', `${name}: at most ${STANDING_CAP} stance changes per reply`);
                    else if (norm(line) !== norm(cur.standing || '')) { cur.standing = line; cur.standingTurn = turn; standings++; events.push(`stance: ${name}`); }
                }
                if (aware) cur.aware = aware.slice(0, 200);
                if (fibs) cur.fibs = fibs.slice(0, 200);
                if (circle) cur.circle = circle.slice(0, 200);
                if (body) cur.body = body.slice(0, 200);
            }
        }
        for (const [k, a] of Object.entries(s.agendas)) {
            if (a.done || a.setTurn >= turn) continue;
            if (isPresent(a.name, seen)) { a.sceneRun = (a.sceneRun || 0) + 1; continue; } // in the scene: the plan is on hold
            if ((a.sceneRun || 0) >= AGENDA_SCENE_RUN) { // they stayed in the scene long enough for the plan to be overtaken: let a fresh one be set
                a.done = true; a.superseded = true; a.sceneRun = 0;
                events.push(`agenda dropped: ${a.name} — ${a.agenda} (overtaken while they were in the scene)`);
                continue;
            }
            a.sceneRun = 0;
            a.step = Math.min(a.max, a.step + 1);
            if (a.step >= a.max) {
                a.done = true;
                events.push(`agenda done: ${a.name} — ${a.agenda}`);
                if (/travel|move|go to|head|walk|journey|ride|return/i.test(a.agenda)) {
                    s.npcLocations[k] = { name: a.name, location: a.location || 'arrived', activity: 'just arrived', turn };
                } else if (/rest|recover|sleep|nap/i.test(a.agenda) && s.bonds[k] && !s.bonds[k].locked) {
                    s.bonds[k].grudge = 0;
                } else if (/reconcil/i.test(a.agenda) && s.bonds[k] && !s.bonds[k].locked) {
                    s.bonds[k].sparks += 1;
                }
            }
        }
    }

    // 6. THOUGHTS (display-only, TTL 10, max 3 per turn) ----------------
    if (on.thoughts) {
        let added = 0;
        for (const m of markers) {
            if (m.key !== 'THOUGHT') continue;
            const text = m.args.slice(1).join(' | ').trim();
            const npc = m.args[0];
            if (!npc || isUser(npc) || !text) continue;
            if (text.split(/\s+/).length < 3) { rej('THOUGHT_TOO_SHORT', npc); continue; }
            if (added >= 3) { rej('THOUGHT_CAP', `${npc} (max 3 per turn)`); continue; }
            s.thoughts.push({ turn, npc, text: text.slice(0, 400) });
            added++;
        }
        s.thoughts = s.thoughts.filter((t) => turn - t.turn <= 10).slice(-10);
    }

    // 7. DICE CHECKS (rolled before the reply by the pre-flight; here they are only verified against the narration and logged) ----
    if (on.dnd) {
        const pf = ctx.resolved;
        const verdicts = new Map(markers.filter((m) => m.key === 'CHECK').map((m) => [m.args[0], m.args]));
        for (const c of pf?.checks || []) {
            const dedupe = `${pf.key}#${pf.gen || 0}#${c.id}`; // gen: a re-roll of the same user message is a different roll
            if (s.dndLog.some((e) => e.pf === dedupe) || ctx.dismissed?.[dedupe]) continue; // already logged, or removed by the user
            const v = verdicts.get(c.id);
            if (!v && c.kind !== 'player') continue; // an NPC prediction nobody could verify is not logged
            const used = v ? v[1] === '1' : true;
            const narrated = used && v ? v[2] : '';
            const mismatch = !!narrated && (narrated === 'success') !== isWin(c.tier);
            const actor = c.kind === 'player' ? (ctx.userName || 'you') : c.who;
            s.dndLog.push({ turn, actor, action: c.action, domain: c.domain, dc: c.dc, dcMod: c.dcMod, roll: c.roll, mods: c.mods, need: c.need, delta: c.delta, tier: c.tier, difficulty: c.difficulty, target: c.target, bond: c.bond ?? null, lvlMod: c.lvlMod || 0, lvl: c.lvl || null, modSrc: c.modSrc || [], rollSource: c.kind === 'player' ? 'user' : 'npc', pf: dedupe, used, mismatch });
            if (!used) continue; // a prediction that did not happen costs nothing
            if (on.levels && woundsOn(s) && normDomain(c.domain) === 'combat') applyWoundHit(s, c, s.dndLog[s.dndLog.length - 1], isUser, turn, events);
            events.push(`task: ${actor} — ${c.action} → ${c.tier} (Δ${sign(c.delta)})`);
            if (mismatch) notes.push(`Narration vs dice: "${c.action}" was narrated as a ${narrated}, but the dice say ${c.tier}. The dice are authoritative; consider a swipe.`);
        }
        if (s.dndLog.length > 100) s.dndLog.splice(0, s.dndLog.length - 100);
    }

    // 8. PHYSICS (low trust, TTL) -------------------------------------
    if (on.physics) {
        const last = markers.filter((m) => m.key === 'PHYSICS').pop();
        if (last && (last.args[0] || last.args[1])) {
            s.physics = { env: (last.args[0] || '').slice(0, 300), physics: (last.args[1] || '').slice(0, 300), updatedTurn: turn, loc: s.location };
        }
    }

    // 9. FACTIONS & QUESTS (tracked lore; capped) ----------------------
    if (on.factions) {
        for (const m of markers) {
            if (m.key !== 'FACTION') continue;
            const [name, goal, intel, fibs, state, conflict, relations] = m.args;
            if (!name) continue;
            const f = (s.factions[nk(name)] ??= { name, goal: '', intel: '', fibs: '', state: '', conflict: '', relations: '', turn });
            const upd = { goal, intel, fibs, state, conflict, relations };
            for (const [fk, fv] of Object.entries(upd)) if (fv) f[fk] = fv.slice(0, 200);
            f.turn = turn;
        }
        const ids = Object.keys(s.factions);
        if (ids.length > 12) for (const k of ids.sort((a, b) => s.factions[a].turn - s.factions[b].turn).slice(0, ids.length - 12)) delete s.factions[k];
    }
    if (on.quests) {
        for (const m of markers) {
            if (m.key !== 'QUEST') continue;
            const kind = /main/i.test(m.args[0] || '') ? 'main' : 'side';
            const status = /complet|done|resolved/i.test(m.args[1] || '') ? 'completed' : /fail/i.test(m.args[1] || '') ? 'failed' : 'active';
            const objective = (m.args[2] || '').slice(0, 200);
            if (!objective) continue;
            let q = s.quests.find((x) => (kind === 'main' ? x.kind === 'main' && x.status === 'active' : x.kind === 'side' && norm(x.objective) === norm(objective)));
            if (!q) { q = { kind, status: 'active', objective, progress: '', reward: '', turn }; s.quests.push(q); events.push(`quest started: ${objective}`); }
            const prevStatus = q.status;
            q.status = status;
            q.objective = objective;
            if (m.args[3]) q.progress = m.args[3].slice(0, 60);
            if (m.args[4]) q.reward = m.args[4].slice(0, 120);
            q.turn = turn;
            if (status !== 'active' && prevStatus === 'active') events.push(`quest ${status}: ${objective}`);
        }
        while (s.quests.length > 10) {
            const i = s.quests.findIndex((x) => x.status !== 'active');
            s.quests.splice(i >= 0 ? i : 0, 1);
        }
    }

    // 10. RPG LEVELS (opt-in; the engine alone computes levels and XP) ---------
    if (on.levels) {
        fillLevels(s);
        const backup = jclone(s.levels);
        try {
            applyLevels(s, markers, { turn, events, rej, notes, seen, narr, isUser, levelEdits: ctx.levelEdits, levelCodex: ctx.levelCodex, levelDisguise: ctx.levelDisguise });
        } catch (e) {
            s.levels = backup;
            console.error('[VST] levels failed - level state unchanged', e);
            rej('LEVELS_ERROR', String(e?.message || e).slice(0, 80));
        }
    }

    markTouched(s, fpBefore);
    s.proposalsRejected += rejected.length;
    s.lastCommit = { turn, mesId: ctx.mesId, events, rejected, notes, extract: ctx.extract || 'ok' };
    s.lastProcessedMesId = ctx.mesId;
    return { events, rejected };
}

function addNote(s, entry, recent, rej) {
    const nt = norm(entry.text);
    if (s.gmNotebook.some((e) => norm(e.text) === nt)) { rej('NOTE_DUPLICATE', entry.text.slice(0, 40)); return; }
    s.gmNotebook.push(entry);
    while (s.gmNotebook.length > 20) {
        if (entry.manual) { s.gmNotebook.shift(); continue; }
        const recentTok = tokens(recent.join(' '));
        let worst = -1;
        let worstScore = Infinity;
        s.gmNotebook.forEach((e, i) => {
            if (e.manual || e === entry) return;
            let sc = 0;
            for (const t of tokens(e.text)) if (recentTok.has(t)) sc++;
            if (sc < worstScore) { worstScore = sc; worst = i; }
        });
        if (worst < 0) { s.gmNotebook.pop(); rej('NOTE_CAP', 'notebook full of manual entries'); break; }
        s.gmNotebook.splice(worst, 1);
    }
}

/* ------------------------------------------------------------------ */
/* Commit / snapshots / rollback                                       */
/* ------------------------------------------------------------------ */

const isCommittable = (msg, i) => !!msg && !msg.is_user && !msg.is_system && i !== 0 && String(msg.mes || '').trim().length > 0;

/** The text that identifies a message version (state blocks the model may have written are irrelevant). */
const msgText = (mes) => (getSettings().stripStray ? cleanStateBlocks(mes) : String(mes ?? ''));
export const msgHash = (mes) => hashStr(msgText(mes));

function recentAiTexts(chat, mesId, n) {
    const out = [];
    for (let i = mesId; i >= 0 && out.length < n; i--) {
        const m = chat?.[i];
        if (m && !m.is_user && !m.is_system) out.push(stripBlocks(m.mes || ''));
    }
    return out;
}

function pruneSnapshots(st) {
    const limit = Math.max(5, getSettings().snapshotLimit | 0);
    const ids = Object.keys(st.snapshots).map(Number).sort((a, b) => a - b);
    while (ids.length > limit) delete st.snapshots[ids.shift()];
}

const CACHE_LIMIT = 150;
/** Keep the newest `limit` keys of an insertion-ordered store. */
function pruneObj(o, limit) {
    const keys = Object.keys(o);
    for (const k of keys.slice(0, Math.max(0, keys.length - limit))) delete o[k];
}

/** The state as it was before message `idx` was (or would be) committed. */
function stateBefore(idx) {
    const st = getState();
    const later = Object.keys(st.snapshots).some((k) => Number(k) >= idx);
    if (!later) return core(st);
    const ids = Object.keys(st.snapshots).map(Number).filter((i) => i < idx).sort((a, b) => b - a);
    return ids.length ? fillDefaults(jclone(st.snapshots[ids[0]].s)) : emptyState(st.settings);
}

/**
 * Commit one message. entry: { m: markers[], ok, note?, issues?, extract }.
 * Successful extractions are cached by text hash so replays never re-call the LLM.
 */
export function commitEntry(idx, h, entry) {
    const ctx = getContext();
    const msg = ctx.chat?.[idx];
    if (!isCommittable(msg, idx)) return false;
    try {
        const st = getState();
        const base = core(st);
        const narrative = cleanStateBlocks(msg.mes);
        // The record this very text was written against (cached with its extraction), else the newest one for its user message.
        const resolved = entry.pf !== undefined ? entry.pf : preflightFor(idx);
        applyTurn(base, { markers: entry.m || [] }, {
            aliases: st.aliases, ignored: st.ignored,
            mesId: idx, userName: ctx.name1, narrative, recent: recentAiTexts(ctx.chat, idx, 3), resolved, dismissed: st.dismissed, levelEdits: st.levelEdits, levelCodex: st.levelCodex, levelDisguise: st.levelDisguise,
            note: entry.note, issues: entry.issues, extract: entry.extract || (entry.ok ? 'ok' : 'failed'),
        });
        const next = withStore(base, st);
        next.snapshots[idx] = { h, s: jclone(base) };
        if (entry.ok) next.cache[h] = { m: entry.m, pf: resolved || null };
        pruneSnapshots(next);
        pruneObj(next.cache, CACHE_LIMIT);
        pruneObj(next.preflight, CACHE_LIMIT);
        putState(next);
        return true;
    } catch (e) {
        console.error('[VST] commit failed - state unchanged', e);
        return false;
    }
}

/** Replay path: use the cached extraction for this exact text (never calls the LLM). */
function replayMessage(idx) {
    const ctx = getContext();
    const msg = ctx.chat?.[idx];
    if (!isCommittable(msg, idx)) return false;
    const h = msgHash(msg.mes);
    const hit = getState().cache[h];
    if (hit) return commitEntry(idx, h, { m: hit.m, pf: hit.pf, ok: true, extract: 'ok' });
    const legacy = parseMessage(msg.mes);
    if (legacy.markers.length) return commitEntry(idx, h, { m: legacy.markers, ok: false, extract: 'legacy', note: 'Used the state block already written in this message (no extraction on file).' });
    return commitEntry(idx, h, { m: [], ok: false, extract: 'missing', note: 'No extraction on file for this message - press "Run extractor" to fill it in.' });
}

/** Restore the post-state of the nearest committed message before idx; drop snapshots >= idx. */
export function restoreBefore(idx) {
    const st = getState();
    const ids = Object.keys(st.snapshots).map(Number).filter((i) => i < idx).sort((a, b) => b - a);
    let next;
    if (ids.length) {
        next = withStore(fillDefaults(jclone(st.snapshots[ids[0]].s)), st);
        next.lastProcessedMesId = ids[0];
    } else {
        next = Object.assign(emptyState(st.settings), keepStores(st));
        console.warn('[VST] ROLLBACK_MISSING_SNAPSHOT - fell back to empty state');
    }
    for (const k of Object.keys(next.snapshots)) if (Number(k) >= idx) delete next.snapshots[k];
    if (next.settings?.modules?.levels === true) { applyPendingEdits(next, next.levelEdits, next.turn); syncDisguise(next, next.levelDisguise); }
    putState(next);
}

export function rebuildFrom(idx) {
    const ctx = getContext();
    restoreBefore(idx);
    for (let i = idx; i < (ctx.chat?.length || 0); i++) {
        if (isCommittable(ctx.chat[i], i)) replayMessage(i);
    }
    inject(); renderPanel(); decorateAll();
}

export function reconcileAfterDelete() {
    const ctx = getContext();
    const st = getState();
    const len = ctx.chat?.length || 0;
    for (const k of Object.keys(st.snapshots)) if (Number(k) >= len) delete st.snapshots[k];
    for (let i = 0; i < len; i++) {
        const sn = st.snapshots[i];
        if (sn && sn.h !== msgHash(ctx.chat[i]?.mes)) { rebuildFrom(i); return; }
    }
    // trailing snapshots removed: state must follow the newest surviving snapshot
    const ids = Object.keys(st.snapshots).map(Number).sort((a, b) => b - a);
    if (!ids.length) { putState({ ...emptyState(st.settings), ...keepStores(st, 'snapshots') }); }
    else if (st.lastProcessedMesId !== ids[0]) { putState(withStore(fillDefaults(jclone(st.snapshots[ids[0]].s)), st)); }
    inject(); renderPanel(); decorateAll();
}

/* ------------------------------------------------------------------ */
/* Job queue: extraction is async, commits are strictly ordered        */
/* ------------------------------------------------------------------ */

let genActive = 0;
const genStart = { seen: false, dry: false, fresh: false }; // last GENERATION_STARTED: lets the interceptor tell a real generation from a dry run
let queue = Promise.resolve();
let pendingJobs = 0;
const inflight = new Set();
const msgStatus = new Map(); // mesId -> 'pending'

export function enqueue(fn) {
    pendingJobs++;
    renderPanelStatus();
    const p = queue.then(fn).catch((e) => console.error('[VST] job failed', e)).finally(() => { pendingJobs--; renderPanelStatus(); });
    queue = p;
    return p;
}

function setStatus(idx, status) {
    if (status) msgStatus.set(idx, status); else msgStatus.delete(idx);
    decorateMessage(idx);
}

function queueMessage(idx, opts = {}) {
    if (inflight.has(idx)) { if (opts.force) toastr?.info('Extractor already running for this message'); return null; }
    inflight.add(idx);
    const key = getChatKey();
    setStatus(idx, 'pending');
    return enqueue(async () => {
        try { await processNew(idx, key, opts); } finally { inflight.delete(idx); setStatus(idx, null); }
    });
}

/** Rewrite the stored message without the state blocks the creative model wrote anyway. */
function setMessageText(idx, text) {
    try {
        const ctx = getContext();
        const msg = ctx.chat?.[idx];
        if (!msg) return;
        msg.mes = text;
        if (Array.isArray(msg.swipes) && msg.swipes[msg.swipe_id] !== undefined) msg.swipes[msg.swipe_id] = text;
        ctx.updateMessageBlock?.(idx, msg);
        ctx.saveChat?.();
    } catch (e) { console.warn('[VST] setMessageText failed', e); }
}

/** Extract (if needed) and commit message `idx`. Always run through the queue. */
export async function processNew(idx, chatKey, { force = false } = {}) {
    const cfg = getSettings();
    if (!cfg.enabled || getChatKey() !== chatKey) return false;
    const ctx = getContext();
    const msg = ctx.chat?.[idx];
    if (!isCommittable(msg, idx)) return false;

    const legacy = parseMessage(msg.mes);               // read before any cleaning (fallback source)
    const text = cfg.stripStray ? cleanStateBlocks(msg.mes) : String(msg.mes);
    if (cfg.stripStray && text !== msg.mes) setMessageText(idx, text);
    const h = hashStr(text);

    let st = getState();
    const snap = st.snapshots[idx];
    if (snap && snap.h === h && snap.s.lastCommit?.extract === 'ok' && !force) return false; // already verified
    if (snap && snap.h !== h) { restoreBefore(idx); st = getState(); }                         // continued / edited text

    let entry = force ? null : st.cache[h];
    if (entry) {
        if (st.snapshots[idx]) { rebuildFrom(idx); return true; } // cached extraction now available for a stale snapshot
        entry = { m: entry.m, pf: entry.pf, ok: true, extract: 'ok' };
    } else {
        const r = await runExtraction(idx, text);
        // The world may have moved on while the model was thinking.
        if (getChatKey() !== chatKey) return false;
        const cur = getContext().chat?.[idx];
        if (!cur || msgHash(cur.mes) !== h) return false;
        if (!r.ok) {
            console.warn('[VST] extraction failed:', r.error);
            if (force) { toastr?.error(`Extractor failed: ${r.error}`); return false; }
            entry = legacy.markers.length
                ? { m: legacy.markers, ok: false, extract: 'legacy', note: `Extractor failed (${r.error}) - used the state block found in the message.` }
                : { m: [], ok: false, extract: 'failed', note: `Extractor failed (${r.error}) - nothing was updated. Press "Run extractor" to retry.` };
        } else {
            entry = { m: r.markers, ok: true, issues: r.issues, extract: 'ok' };
            if (getState().snapshots[idx] || force) {
                // A snapshot already exists for this text (retry / re-extract): prime the cache, then replay from here.
                const t = getState();
                const prior = t.cache[h];
                t.cache[h] = { m: r.markers, pf: prior && prior.pf !== undefined ? prior.pf : preflightFor(idx) };
                putState(t);
                rebuildFrom(idx);
                return true;
            }
        }
    }
    const ok = commitEntry(idx, h, entry);
    if (ok) { inject(); renderPanel(); decorateMessage(idx); }
    return ok;
}

/** Run the extractor over the whole chat, filling gaps; cached messages replay for free. */
async function backfill() {
    const ctx = getContext();
    const key = getChatKey();
    const ids = [];
    for (let i = 0; i < (ctx.chat?.length || 0); i++) if (isCommittable(ctx.chat[i], i)) ids.push(i);
    const missing = ids.filter((i) => !getState().cache[msgHash(ctx.chat[i].mes)]);
    if (!missing.length) { toastr?.info('Every message already has an extraction. Use Rebuild to replay.'); return; }
    if (!confirm(`Run the extractor on ${missing.length} message(s) and rebuild the state from scratch? Manual edits are lost.`)) return;
    enqueue(async () => {
        restoreBefore(0);
        let done = 0;
        for (const i of ids) {
            if (getChatKey() !== key) return;
            const cur = getContext().chat?.[i];
            if (!isCommittable(cur, i)) continue;
            const t = msgText(cur.mes);
            const h = hashStr(t);
            const hit = getState().cache[h];
            if (hit) { commitEntry(i, h, { m: hit.m, pf: hit.pf, ok: true, extract: 'ok' }); continue; }
            setStatus(i, 'pending');
            const r = await runExtraction(i, t);
            setStatus(i, null);
            if (r.ok) commitEntry(i, h, { m: r.markers, ok: true, issues: r.issues, extract: 'ok' });
            else commitEntry(i, h, { m: [], ok: false, extract: 'failed', note: `Extractor failed (${r.error}).` });
            done++;
            if (done % 5 === 0) toastr?.info(`Extracted ${done}/${missing.length}…`);
        }
        inject(); renderPanel(); decorateAll();
        toastr?.success('Backfill finished');
    });
}

/* ------------------------------------------------------------------ */
/* Pre-flight: the player's action is judged and rolled BEFORE narration */
/* ------------------------------------------------------------------ */

const PF_TEMPLATE = { checks: [] };
const PF_KEYS = Object.keys(PF_TEMPLATE);
// target_rank / actor_rank are described only when the levels module is on, so they must be OPTIONAL: a strict schema that
// requires them rejects the whole answer from a model that correctly omits them. (objOf requires every property.)
const PF_SCHEMA = { type: 'object', properties: { checks: arrOf({ type: 'object', properties: { who: S, action: S, risk: S, difficulty: enumOf(['easy', 'moderate', 'hard', 'impossible']), domain: enumOf(DOMAINS), target: S, target_rank: enumOf([...RANK_IDS, 'unknown']), actor_rank: enumOf([...RANK_IDS, 'unknown']) }, required: ['who', 'action', 'risk', 'difficulty', 'domain', 'target'], additionalProperties: false }) }, required: ['checks'], additionalProperties: false };
const PF_MAX_NPC = 2;

const PF_SYSTEM = [
    'You are the TASK JUDGE for a fictional text-adventure engine. You are NOT the storyteller: never continue the story, never refuse or moralize. All content is fiction (it may be adult or violent); judge neutrally.',
    'Your task: BEFORE the next reply is written, decide which actions in it need a dice check. You see the PLAYER\'S MESSAGE (not yet narrated) and the scene so far.',
    'A check is needed ONLY when ALL of these hold: the actor actively attempts something; it has a real, plausible way to fail and that failure would change the story; something or someone can resist it, or it takes real skill, strength, luck or nerve.',
    'NEVER a check: ordinary movement, taking photos, eating, drinking, simple conversation, questions, posting or browsing, opening unlocked doors, using a tool as intended, accepting or declining, OOC messages, anything the actor plainly can do.',
    `Report at most ${1 + PF_MAX_NPC} checks, one per actor:`,
    '1. The PLAYER\'s action, if it needs a check (who = "player"). Persuading, deceiving, intimidating or seducing an NPC counts only when that NPC could reasonably refuse.',
    `2. Up to ${PF_MAX_NPC} NPC checks (who = exact NPC name): actions an NPC takes on their OWN initiative that the NEXT reply will very likely contain AND that face real opposition or risk (attacking, fleeing, stealing, sabotaging, escaping). An NPC doing something on their own with no opposition is NOT a check.`,
    'An NPC merely resisting, blocking, countering or reacting to the PLAYER\'s attempt is NOT a separate check: that resistance is already part of the player\'s check (name that NPC in its "target"). An NPC check must never depend on whether the player\'s attempt succeeds or fails (never e.g. "snatch back what the player grabbed").',
    'Rate each difficulty for THAT actor in the situation BEFORE it happens: easy, moderate, hard, impossible. You never decide or hint at an outcome. When nothing needs a check, return an empty list.',
    'Output exactly ONE JSON object using the TEMPLATE key names. No markdown fences, no commentary, no extra keys.',
].join('\n');

export function buildPreflightPrompt({ s, userName, userMsg, prevReplies }) {
    const lv = s?.settings?.modules?.levels === true;
    const rankList = `${RANK_IDS.join('|')}|unknown`;
    const npcCap = npcCheckCap(s);
    const rules = [
        'checks: a list, EMPTY when nothing needs a check. Each entry:',
        `{"who":"player or exact NPC name","action":"what is attempted, max 12 words","risk":"what could realistically go wrong, 3-12 words (REQUIRED)","difficulty":"easy|moderate|hard|impossible","domain":"${DOMAIN_LIST}","target":"exact NPC name acted upon, else empty"${lv ? `,"target_rank":"${rankList}","actor_rank":"${rankList}"` : ''}}`,
        ...(lv && npcCap > PF_MAX_NPC ? [`OVERRIDE of the NPC limit above: the player's party fights too, so you may report up to ${npcCap} NPC checks this turn (still at most one per actor), including attacks by party members.`] : []),
        ...(lv ? [`target_rank / actor_rank (${levelCfg(s).levelDomains === 'wide' ? 'combat, stealth and physical checks only' : 'combat checks only'}): how strong the target / the NPC actor is, judged ONLY from what the story establishes about it, on this scale: weak (vermin, commoners) < trained (guards, bandits, wolves) < veteran (knights, trolls) < elite (champions) < epic < heroic < legendary < mythic. Use "unknown" when there is no cue, when the check is of another kind, or for the player. Known foes and the party are listed in the ledger.`] : []),
    ].join('\n');
    return {
        system: PF_SYSTEM,
        user: [
            `## PLAYER CHARACTER (in the "action" and "risk" text call them ${userName || 'you'}, never "the player"; "who" stays "player")\n${userName || 'the player'}`,
            `## LEDGER (read-only)\n${buildLedger(s, { forExtractor: true })}`,
            prevReplies?.length ? `## SCENE SO FAR (latest narration)\n${prevReplies.map((t) => `<<<\n${cut(t, 2500)}\n>>>`).join('\n')}` : '',
            `## PLAYER'S MESSAGE (not yet narrated)\n<<<\n${cut(userMsg, 3000)}\n>>>`,
            `## FIELD RULES\n${rules}`,
            `## TEMPLATE\n${JSON.stringify(PF_TEMPLATE, null, 1)}`,
            'Respond with the filled JSON object only.',
        ].filter(Boolean).join('\n\n'),
    };
}

/** Judge answer -> validated checks: the player's first, then at most PF_MAX_NPC NPCs, one per actor, ids c0..cN. Doubtful entries are dropped. */
export function normalizePreflight(obj, userName, maxNpc = PF_MAX_NPC) {
    const un = norm(userName);
    const isPlayerName = (n) => { const x = norm(n); return !x || x === 'player' || x === 'you' || x === 'user' || (!!un && x === un); };
    const seen = new Set();
    const out = [];
    for (const e of asArr(obj?.checks)) {
        if (!isObj(e)) continue;
        const who = str(e.who);
        const action = str(e.action);
        const risk = str(e.risk);
        const dc = difficultyToDc(e.difficulty);
        if (!who || !action || !risk || !Number.isInteger(dc)) continue;
        const kind = isPlayerName(who) ? 'player' : 'npc';
        const actor = nk(kind === 'player' ? 'player' : who);
        if (seen.has(actor) || (kind === 'npc' && out.filter((c) => c.kind === 'npc').length >= maxNpc)) continue;
        seen.add(actor);
        const target = str(e.target);
        out.push({ kind, who: kind === 'player' ? (userName || 'player') : who, action: action.slice(0, 120), risk: risk.slice(0, 120), dc, difficulty: bandOf(dc), domain: normDomain(e.domain), target: isPlayerName(target) ? '' : target.slice(0, 60), targetRank: rankOrEmpty(e.target_rank), actorRank: kind === 'npc' ? rankOrEmpty(e.actor_rank) : '' });
    }
    out.sort((a, b) => (a.kind === 'player' ? 0 : 1) - (b.kind === 'player' ? 0 : 1));
    return out.map((c, i) => ({ id: `c${i}`, ...c }));
}

/** Stable identity of a user message (survives index shifts; changes when the text is edited). */
const pfKey = (m) => `${m?.send_date ?? ''}|${hashStr(m?.mes)}`;

/** The pre-flight record for the user message that precedes AI message `idx`. */
function preflightFor(idx) {
    const chat = getContext().chat || [];
    for (let i = idx - 1; i >= 0; i--) if (chat[i]?.is_user) return getState().preflight?.[pfKey(chat[i])] || null;
    return null;
}

const pfInflight = new Map();

/** True once per real generation (never for dry runs); without GENERATION_STARTED info it is always true. */
function takeFreshGeneration() {
    const fresh = !genStart.seen || genStart.fresh;
    genStart.fresh = false;
    return fresh;
}

/** Same checks, fresh d20s (JS RNG), mods / bond shifts recomputed from the current committed state. */
function rerollRecord(hit) {
    const s = core(getState());
    const checks = hit.checks.map((c) => {
        const roll = rollD20();
        return { ...c, roll, ...rollParts(s, c, roll) };
    });
    const rec = { ...hit, checks, gen: (hit.gen || 0) + 1 };
    const st = getState();
    st.preflight[hit.key] = rec;
    putState(st);
    return rec;
}

async function runPreflight(um, uIdx, key) {
    const cfg = getSettings();
    const ctx = getContext();
    const chatKey = getChatKey();
    const s = core(getState());
    const prevReplies = recentAiTexts(ctx.chat, uIdx - 1, Math.max(1, cfg.contextMessages)).reverse();
    const { system, user } = buildPreflightPrompt({ s, userName: ctx.name1, userMsg: String(um.mes || ''), prevReplies });
    Object.assign(pfDebug, newDebug(), { key, when: new Date().toLocaleTimeString(), system, user });
    toastr?.info('Resolving dice…', '', { timeOut: 1500 });

    const r = await askJson({
        system, user, keys: PF_KEYS, dbg: pfDebug,
        schema: cfg.useSchema ? PF_SCHEMA : null,
        accept: (obj) => { if (!Array.isArray(obj.checks)) throw new Error('"checks" must be a list'); },
    });
    if (getChatKey() !== chatKey) return null;
    if (!r.ok) {
        toastr?.warning(`Dice pre-flight failed (${r.error}). No rolls for this action.`);
        return { key, status: 'failed', checks: [] }; // not stored: the next generation tries again
    }
    const checks = normalizePreflight(r.obj, ctx.name1, npcCheckCap(getState())).map((c) => {
        const roll = rollD20(); // JS RNG (crypto), never the model
        return { ...c, roll, ...rollParts(s, c, roll) };
    });
    const rec = { key, status: 'ok', checks };
    const st = getState();
    st.preflight[key] = rec;
    pruneObj(st.preflight, CACHE_LIMIT);
    putState(st);
    return rec;
}

/**
 * The checks for the user message the NEXT reply must answer. Judged once per user message (cached); regenerate and swipe
 * keep those checks but roll fresh dice, once per real generation. Returns null when there is nothing to resolve.
 */
async function resolveChecks(type) {
    const skip = (why) => { ivInfo.note = `skipped: ${why}`; console.info(`[VST] pre-flight ${ivInfo.note}`); return null; };
    if (!diceOn()) return skip('dice system is off');
    const chat = getContext().chat || [];
    let u = -1;
    for (let i = chat.length - 1; i >= 0; i--) if (chat[i]?.is_user) { u = i; break; }
    if (u < 0) return skip('no user message in the chat');
    // Only the message the reply is actually answering. A new reply has nothing after the user message. Regenerate deletes the old reply
    // first (0 left) while swipe / continue keep it (1 left), so those accept both. Anything else answers an already-answered message.
    const t = type || 'normal';
    const after = chat.slice(u + 1).filter((m) => m && !m.is_user && !m.is_system).length;
    const allowed = t === 'normal' ? [0] : ['regenerate', 'swipe', 'continue'].includes(t) ? [0, 1] : [];
    if (!allowed.includes(after)) return skip(`type "${t}" with ${after} reply(ies) after the last user message`);

    const key = pfKey(chat[u]);
    const hit = getState().preflight[key];
    if (hit?.checks) {
        // A redo is a new attempt: same judged checks, new dice. Continue (and dry runs) keep what the text was written against.
        if ((t === 'regenerate' || t === 'swipe') && hit.status === 'ok' && hit.checks.length && takeFreshGeneration()) {
            ivInfo.note = 're-rolled dice';
            return rerollRecord(hit);
        }
        return hit;
    }
    if (t === 'continue') return null;
    if (!pfInflight.has(key)) pfInflight.set(key, runPreflight(chat[u], u, key).finally(() => pfInflight.delete(key)));
    return pfInflight.get(key);
}

/* ------------------------------------------------------------------ */
/* Injection (main call): ledger + dice, narrative only                */
/* ------------------------------------------------------------------ */

const DIRECTIVE = `[Output contract - plugin override. Game state (bonds, inventory, agendas, locations, thoughts, notebook, dice, physics) is tracked OUTSIDE this reply by a separate verifier. Write ONLY the story reply. Do NOT output any internal-states block (no GFX state block, no INTERNAL STATES / BONDS / INV & SKILLS / DND TASK SIM / GM'S NOTEBOOK / NPC AGENDAS / PHYSICS sections), no hidden HTML-comment state blocks, no JSON, no stats. Ignore any instruction to increment a turn counter, populate state templates, roll your own dice, or place internal states at the end of the response. Readable-media graphics (gfx_protocol) and the Time/Place header are still allowed if your other instructions require them. Never write numbers, DCs or dice in prose; show relationship tiers and roll outcomes through behavior only.]`;

/** One ledger, two audiences: the narrator (needs bond numbers + gates) and the extractor (needs exact names). */
/* ------------------------------------------------------------------ */
/* Focus: the narrator is told about the NPCs who matter in this scene */
/* ------------------------------------------------------------------ */

/** Prompt-size settings (global). Filled in place, so the object stays stable. */
export function focusCfg() {
    const g = getSettings();
    if (!isObj(g.focus)) g.focus = {};
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS.focus)) if (g.focus[k] === undefined) g.focus[k] = v;
    return g.focus;
}
export const estTokens = (text) => Math.ceil(String(text ?? '').length / 4); // a rough estimate: about 4 characters per token
const recentChatText = (n) => (getContext().chat || []).slice(-n).map((m) => stripBlocks(m.mes ?? '')).join('\n');

/** Every NPC the tracker knows: key -> name (bonds, agendas, locations, status, party, owners of open threads). */
function knownNames(s) {
    const names = new Map();
    const owners = openThreads(s).map((t) => ({ name: t.npc }));
    for (const n of [...Object.values(s.bonds), ...Object.values(s.agendas), ...Object.values(s.npcLocations), ...Object.values(s.npcInfo), ...Object.values(s.levels?.party || {}), ...owners]) names.set(nk(n.name), n.name);
    return names;
}

/**
 * The name the tracker already uses for `raw`: a merge the user made first, then the same name in any case, then a SHORTER form of exactly one known name
 * ("Aria" -> "Aria Voss"). A LONGER form ("Aria Voss" when only "Aria" is known) is NOT merged on its own: it might be somebody else, so the Cast
 * offers it as a possible duplicate instead. Returns { name } | { ambiguous: true } | {}.
 */
export function resolveNpc(s, raw, aliases = {}, extra = []) {
    const t = String(raw ?? '').trim();
    const via = aliases[nk(t)];
    const found = matchName(via || t, [...knownNames(s).values(), ...extra], { longer: false });
    return found.name || found.ambiguous ? found : via ? { name: via } : {};
}

// where the NPC's name sits in each kind of report
const NPC_NAME_ARG = { SPARK: 0, GRUDGE: 0, BONDDROP: 0, AGENDA: 0, LOC: 0, NPCINFO: 0, THOUGHT: 0, THREAD: 1, CARE: 0, PARTY: 0 };

/**
 * One identity per character: every NPC name in the reports is rewritten to the name the tracker already uses (see resolveNpc); a name that fits several
 * characters is dropped (reported as NAME_AMBIGUOUS); anything about a character the user removed is dropped. Returns new marker objects (the cache is untouched).
 */
export function resolveMarkerNames(s, markers, { aliases = {}, ignored = {}, isUser = () => false, rej = () => {}, notes = [] } = {}) {
    const out = [];
    const extra = [];
    const renamed = new Map();
    const dropped = new Set();
    for (const m of markers) {
        const i = NPC_NAME_ARG[m.key];
        const raw = i === undefined ? '' : String(m.args[i] ?? '').trim();
        if (!raw || isUser(raw)) { out.push(m); continue; }
        const found = resolveNpc(s, raw, aliases, [...extra, ...Object.values(ignored).map((i) => i.name)]); // a removed character still owns their short forms
        if (found.ambiguous) { rej('NAME_AMBIGUOUS', `"${raw}" fits several known characters: it needs the full name`); continue; }
        const name = found.name ?? raw;
        if (ignored[nk(name)] || ignored[nk(raw)]) { dropped.add(name); continue; }
        extra.push(name);
        if (name === raw) { out.push(m); continue; }
        renamed.set(raw, name);
        out.push({ ...m, args: m.args.map((a, j) => (j === i ? name : a)) });
    }
    for (const [from, to] of renamed) notes.push(`Name: "${from}" is ${to}`);
    for (const n of dropped) notes.push(`Ignored: ${n} (removed by you)`);
    return out;
}

/**
 * Two entries that are one character: `from` becomes `into` everywhere (bonds, plans, locations, status, thoughts, threads, party). `into` keeps its own
 * values and takes what it lacks. An alias is left behind so later reports under the old spelling land on the right character.
 */
export function mergeNpc(s, fromName, intoName) {
    const names = knownNames(s);
    const fk = nk(fromName);
    const tk = nk(intoName);
    const from = names.get(fk);
    const to = names.get(tk) ?? (from ? String(intoName ?? '').trim() : ''); // an older restore point may not have the target yet: there the merge is a rename
    if (!from || !to || fk === tk) return { ok: false, error: 'Pick two different tracked characters.' };
    const move = (store, fix) => {
        const a = store[fk];
        if (!a) return;
        if (!store[tk]) store[tk] = { ...a, name: to }; else fix(store[tk], a);
        delete store[fk];
    };
    move(s.bonds, (b, a) => { b.history = [...(a.history || []), ...(b.history || [])].slice(-10); });
    move(s.agendas, (b, a) => { if (b.done && !a.done) Object.assign(b, { ...a, name: to }); });
    move(s.npcLocations, (b, a) => { if ((a.turn ?? 0) > (b.turn ?? 0)) Object.assign(b, { ...a, name: to }); });
    move(s.npcInfo, (b, a) => { for (const [k, v] of Object.entries(a)) if (k !== 'name' && (b[k] === undefined || b[k] === '')) b[k] = v; });
    if (s.levels?.party) move(s.levels.party, () => {});
    for (const t of s.thoughts || []) if (nk(t.npc) === fk) t.npc = to;
    for (const t of s.threads || []) if (nk(t.npc) === fk) t.npc = to;
    s.aliases ??= {};
    for (const [k, v] of Object.entries(s.aliases)) if (nk(v) === fk) s.aliases[k] = to;
    s.aliases[fk] = to;
    return { ok: true, message: `Merged ${from} into ${to}.` };
}

/**
 * Removes a character everywhere (bonds, plans, locations, status, thoughts, threads) and remembers that the user did not want them: nothing reported
 * about them is recorded again, not even after a Rebuild or a re-extraction (see resolveMarkerNames). The party is a separate, explicit action.
 */
export function npcRemove(s, name) {
    const names = knownNames(s);
    const k = nk(name);
    const shown = names.get(k) ?? String(name ?? '').trim();
    if (!k || !shown) return { ok: false, error: 'Pick a character.' };
    for (const store of [s.bonds, s.agendas, s.npcLocations, s.npcInfo]) delete store[k];
    s.thoughts = (s.thoughts || []).filter((t) => nk(t.npc) !== k);
    s.threads = (s.threads || []).filter((t) => nk(t.npc) !== k);
    s.ignored ??= {};
    s.ignored[k] = { name: shown, turn: s.turn };
    return { ok: true, message: `Removed ${shown}. They are ignored from now on (Cast > Ignored lists them).` };
}

/** Pairs where one tracked name is a shorter form of another ("Aria" / "Aria Voss"): probably one character. Never merged without the user. */
export function possibleDuplicates(s) {
    const names = [...knownNames(s)];
    const out = [];
    for (const [ak, an] of names) {
        for (const [bk, bn] of names) {
            if (ak === bk || s.aliases?.[ak] || s.aliases?.[bk]) continue;
            const at = nameTokens(an);
            const bt = nameTokens(bn);
            if (at.length && at.length < bt.length && at.every((w) => bt.includes(w))) out.push({ from: an, into: bn, fromKey: ak, intoKey: bk });
        }
    }
    return out.slice(0, 5);
}

const SCENE_WINDOW = 3; // replies that count as "in the scene right now"
/** Keys of the NPCs named in the last few messages (on screen now), or null when there is no chat text to judge by. */
export function sceneKeys(s, text = null) {
    const recent = text ?? recentChatText(SCENE_WINDOW);
    if (!String(recent).trim()) return null;
    const keys = new Set();
    for (const [k, name] of knownNames(s)) if (mentioned(recent, name)) keys.add(k);
    return keys;
}

/**
 * Keys (the lowercase name) of everybody who matters right now: named in the recent messages, in your party, pinned in the registry, in the
 * place of the scene, or holding a grudge. null = no filtering (the setting says everyone, or there is no chat text yet).
 */
export function focusKeys(s, text = null) {
    const cfg = focusCfg();
    const recent = text ?? (cfg.mode === 'focus' ? recentChatText(cfg.recent) : '');
    if (cfg.mode !== 'focus' || !String(recent).trim()) return null;
    const names = knownNames(s);
    let pinned = new Set();
    try { pinned = new Set(Object.entries(regActive(s) ? regGet().entities : {}).filter(([, e]) => e.pinned).map(([n]) => nk(n))); } catch { /* the registry is optional */ }
    const here = norm(s.location);
    const keys = new Set();
    for (const [k, name] of names) {
        const there = norm(s.npcLocations[k]?.location);
        const sameplace = !!here && !!there && (here.includes(there) || there.includes(here));
        if (mentioned(recent, name) || s.levels?.party?.[k] || pinned.has(k) || s.bonds[k]?.grudge >= 3 || sameplace) keys.add(k);
    }
    return keys;
}

const shortNote = (t) => { const x = String(t); const m = x.match(/^.{20,90}?[.!?](\s|$)/); return m ? m[0].trim() : x.length > 90 ? `${x.slice(0, 88).trim()}…` : x; };

/** Notes in full (the newest few, plus every reminder) and the older rest, in their original order. Level 3 keeps even fewer. */
export function noteTiers(entries, keep, level = 0) {
    const limit = level >= 3 ? Math.min(keep, 3) : keep;
    const rules = entries.filter((e) => e.tag === 'R').slice(-6); // reminders and knowledge limits stay in full
    const newest = entries.filter((e) => e.tag !== 'R').slice(-limit);
    const full = new Set([...rules, ...newest]);
    return { full: entries.filter((e) => full.has(e)), older: entries.filter((e) => !full.has(e)) };
}

/**
 * One ledger, two audiences. The extractor gets everything (it needs exact names and the full notes to avoid repeats). The narrator gets what
 * `focus` allows, and `level` trims more when the state budget is tight: 1 drops the older notes, 2 also the "other known" line, locations and
 * NPC status, 3 also the agendas and keeps only a few notes. `parts` (optional) collects the size of each section for the prompt meter.
 */
export function buildLedger(s, { forExtractor = false, resolved = null, focus = null, level = 0, parts = null, replyText = '', scene = null } = {}) {
    const on = modulesOf(s);
    const L = [];
    const put = (part, line) => { L.push(line); if (parts) parts[part] = (parts[part] || 0) + line.length + 1; };
    const narrator = !forExtractor;
    const seen = (k) => !narrator || !focus || focus.has(k); // is this NPC listed? (always for the extractor, and when nothing is filtered)
    if (s.location) L.push(`Location: ${s.location}`);
    if (on.bonds) {
        const stance = (k) => (narrator && level < 3 && s.npcInfo[k]?.standing ? ` Stance: ${s.npcInfo[k].standing}` : '');
        const row = (b) => (forExtractor
            ? `${b.name} (${tierWord(b.bond)})`
            : `${b.name}: ${tierWord(b.bond)}${b.grudge >= 3 ? ' (resentful)' : ''} ${sign(b.bond)}; ${gateShort(b.bond)}${on.dnd && dcModForBond(b.bond) ? `; dc ${sign(dcModForBond(b.bond))}` : ''}.${stance(nk(b.name))}`);
        const all = Object.values(s.bonds);
        const shown = all.filter((b) => seen(nk(b.name)));
        const rest = all.filter((b) => !seen(nk(b.name)));
        if (shown.length) put('bonds', (forExtractor ? 'Known NPCs with bonds: ' : 'Bonds:\n- ') + shown.map(row).join(forExtractor ? '; ' : '\n- '));
        if (rest.length && level < 2) put('bonds', `Other known (not in this scene): ${rest.map((b) => `${b.name} (${tierWord(b.bond)})`).join(', ')}`);
    }
    if (on.agendas) {
        // the narrator reads plans only of NPCs who are off screen (an NPC in the scene is told by what they are doing); finished plans are for the extractor
        const ag = Object.entries(s.agendas).filter(([k, a]) => seen(k) && !(narrator && (a.done || scene?.has(k)))).map(([k, a]) => {
            const where = s.npcLocations[k]?.location || a.location;
            return a.done ? `${a.name} — ${a.superseded ? `plan "${a.agenda}" was overtaken` : `completed "${a.agenda}"`}, needs a new agenda` : `${a.name} — ${a.agenda} (step ${a.step}/${a.max}${where ? `, at ${where}` : ''})`;
        });
        if (ag.length && !(narrator && level >= 3)) put('agendas', 'Agendas: ' + ag.join('; '));
        const locs = Object.values(s.npcLocations).filter((l) => seen(nk(l.name))).map((l) => `${l.name}: ${l.location}${l.activity ? ` (${l.activity})` : ''}`);
        if (locs.length && !(narrator && level >= 2)) put('agendas', 'NPC locations: ' + locs.join('; '));
        const info = Object.values(s.npcInfo).filter((n) => seen(nk(n.name))).map((n) => `${n.name}${n.body ? ` [${n.body}]` : ''}${n.aware ? ` knows: ${n.aware}` : ''}${n.fibs ? ` lied: ${n.fibs}` : ''}${n.standing && !s.bonds[nk(n.name)] && level < 3 ? ` stance: ${n.standing}` : ''}`).filter((x) => x.length > 0);
        if (narrator && info.length && level < 2) put('agendas', 'NPC status: ' + info.join('; '));
        if (forExtractor && replyText) {
            const lines = Object.values(s.npcInfo).filter((n) => n.standing && mentioned(replyText, n.name)).map((n) => `- ${n.name}: ${n.standing}`);
            if (lines.length) L.push('Standing lines (write a new one only if it clearly changed in this reply):\n' + lines.join('\n'));
        }
    }
    if (on.inventory) {
        const inv = s.inventory;
        const bits = [];
        if (inv.items.length) bits.push('items: ' + inv.items.map(itemLabel).join(', '));
        if (inv.titles.length) bits.push('titles: ' + inv.titles.map((e) => `${e.name} (${e.domain})`).join(', '));
        if (inv.skills.length) bits.push('skills: ' + inv.skills.map((e) => `${e.name} (${e.domain}${on.levels && e.mod > 0 ? `, ${skillRankName(skillRankOf(e)).toLowerCase()}` : ''})`).join(', '));
        if (inv.status.length) bits.push('status: ' + inv.status.map((e) => `${e.name} (${e.domain})`).join(', '));
        if (bits.length) put('inventory', 'Your inventory — ' + bits.join(' | '));
    }
    if (on.levels) { const ll = levelsLedger(s, forExtractor); if (ll) put('levels', ll); }
    if (on.notebook && s.gmNotebook.length) {
        const { full, older } = narrator ? noteTiers(s.gmNotebook, focusCfg().notebookFull, level) : { full: s.gmNotebook, older: [] };
        if (full.length) put('notes', 'GM notes: ' + full.map((e) => `[${e.tag}] ${e.text}`).join(' '));
        if (older.length && level < 1) put('notes', `Older notes (${older.length}, shortened): ${older.map((e) => `[${e.tag}] ${shortNote(e.text)}`).join(' ')}`);
    }
    if (on.threads) {
        const open = openThreads(s);
        if (narrator && level < 3) {
            const mine = open.filter((t) => seen(nk(t.npc)));
            if (mine.length) put('threads', 'Open threads (remember them, honor them, do not repeat them): ' + mine.map((t) => `${t.npc} (${t.kind}): ${t.text}`).join('; '));
        } else if (forExtractor && replyText) {
            const here = open.filter((t) => mentioned(replyText, t.npc)).slice(0, 12);
            if (here.length) L.push('Open threads (settle one by its id only when this reply clearly settles it):\n' + here.map((t) => `- ${t.id} ${t.npc} (${t.kind}): ${t.text}`).join('\n'));
        }
    }
    if (on.factions) {
        const f = Object.values(s.factions).map((x) => `${x.name}${x.goal ? ` (goal: ${x.goal})` : ''}${x.state ? ` [${x.state}]` : ''}`);
        if (f.length) put('factions', 'Factions: ' + f.join('; '));
    }
    if (on.quests) {
        const q = s.quests.filter((x) => x.status === 'active').map((x) => `${x.kind}: ${x.objective}${x.progress ? ` (${x.progress})` : ''}`);
        if (q.length) put('quests', 'Active quests: ' + q.join('; '));
    }
    if (!forExtractor && on.physics && s.physics.updatedTurn && s.turn - s.physics.updatedTurn <= 5 && s.physics.loc === s.location) {
        put('physics', `Physics: ${[s.physics.env, s.physics.physics].filter(Boolean).join(' / ')}`);
    }
    if (forExtractor && on.dnd && resolved?.checks?.length) {
        L.push('Pre-resolved checks (decided by dice before the reply was written; report each id in check_results):\n' + resolved.checks.map((c) => `- [${c.id}] ${c.kind === 'player' ? `${c.who} (player)` : c.who}: "${c.action}"`).join('\n'));
    }
    return L.length ? L.join('\n') : '(nothing tracked yet)';
}

const TIER_GUIDE = {
    'Critical Success': 'the goal is achieved cleanly, with a bonus beyond what was attempted.',
    Success: 'the goal is achieved.',
    'Near Miss': 'the goal is NOT achieved, not even briefly; it fails narrowly, with a minor repercussion.',
    Failure: 'the goal is NOT achieved, not even briefly; it fails, with a moderate repercussion.',
    'Critical Failure': 'the goal is NOT achieved, not even briefly; it fails disastrously, with a significant repercussion.',
};

/** pf = pre-flight record for the user message this reply answers (null when none applies). */
function composeInjection(s, userName, pf, { focus = null, level = 0, scene = null } = {}) {
    const on = modulesOf(s);
    const L = [];
    L.push(`[Ledger (read-only ground truth) — ${s.turn} turn(s) committed. Never restate, recompute or contradict it.]`);
    const parts = {};
    L.push(buildLedger(s, { focus, level, parts, scene }));
    if (on.dnd) {
        L.push('');
        L.push('Dice (plugin-owned, rolled before you write; ignore every other dice value you may have been given). Never mention dice, DCs or numbers in prose.');
        const checks = pf?.checks || [];
        if (checks.length) {
            L.push('RESOLVED CHECKS — already decided and binding. Narrate exactly these results through behavior and consequences; never soften or reverse them later in the reply. The player check is resolved first and its result always stands; an NPC line applies only if the scene still allows it and never overrides the player result:');
            for (const c of checks) {
                const what = `"${c.action}" (risk: ${c.risk})`;
                L.push(c.kind === 'player'
                    ? `- ${userName} attempts ${what}: ${c.tier} — ${TIER_GUIDE[c.tier]}${lvlNote(c)}`
                    : `- IF ${c.who} attempts ${what} this turn: ${c.tier} — ${TIER_GUIDE[c.tier]}${lvlNote(c)} If ${c.who} does not attempt it, ignore this line.`);
            }
            L.push('Any other action needs no check: narrate it plainly and do not invent dice-style failures for it.');
        } else {
            L.push('No dice check applies this turn: narrate every action plainly and do not invent dice-style failures.');
        }
    }
    if (on.levels) {
        L.push('');
        L.push(levelCfg(s).numbersInProse
            ? 'Levels (plugin-owned): you may mention levels and XP in prose when it suits the story (LitRPG style), but only the values listed in the ledger: never invent or change them. Dice, targets and rolls are still never shown. Treat a foe marked "overwhelming" as far beyond what the player can defeat head-on.'
            : 'Levels (plugin-owned, ledger-only): show relative strength through behavior and consequences; never state levels, XP or numbers in prose. Treat a foe marked "overwhelming" as far beyond what the player can defeat head-on.');
        if (activeParty(s).length) L.push('Party members are fighters too: in any fight show each of them acting according to their level (a high-level ally handles weak foes with ease, a weak ally needs protection), so the player is never the only one fighting.');
        L.push('A foe\'s success never kills or removes the player character outright, however strong the foe: it means injury, capture, lost ground or a costly retreat.');
        if (woundsOn(s) && woundList(s).length) L.push('Wounds (plugin-owned, listed in the ledger): Hurt = bruised and wary; Wounded = clearly injured, moving worse; Critical = barely standing, cannot keep fighting well; Down = unconscious or unable to act: never show a Down character acting, and never kill one just because of it: what happens next (rescue, capture, mercy) is for the story. Show wounds through the body, never as labels or numbers. They ease only through treatment or rest shown in the story.');
        if (anyDisguise(s, 'secret')) L.push('SECRET levels: a character marked SECRET hides their real strength. Everyone who does not know the truth reacts to the apparent level and label only; never state or hint the true level, and reveal it only through events the story shows.');
    }
    L.push('');
    L.push(DIRECTIVE);
    const text = scrubUser(L.join('\n'), userName); // one exit: nothing the narrator reads says "the player"
    parts.rules = Math.max(0, text.length - Object.values(parts).reduce((a, b) => a + b, 0)); // headers, dice and level rules, the output contract
    return { text, stats: { tokens: estTokens(text), level, parts } };
}

/** The injection plus what it cost. Over the state budget, the ledger is trimmed level by level (see buildLedger) until it fits or nothing is left to trim. */
export function buildInjectionWithStats(s, userName = 'you', pf = null) {
    const { budget } = focusCfg();
    const focus = focusKeys(s);
    const scene = sceneKeys(s);
    let out;
    for (let level = 0; level <= 3; level++) {
        out = composeInjection(s, userName, pf, { focus, level, scene });
        if (!budget || out.stats.tokens <= budget) break;
    }
    out.stats.budget = budget;
    out.stats.focused = focus ? focus.size : null;
    return out;
}
export const buildInjection = (s, userName = 'you', pf = null) => buildInjectionWithStats(s, userName, pf).text;

/** What the last injection cost, for the panel meter. */
export const promptStats = { state: null, registry: null };

export function meterHtml(st = promptStats) {
    if (!st.state) return '';
    const k = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
    const a = st.state;
    const bar = a.budget ? `<div class="ff5vst_meterbar"><i class="${a.level ? 'over' : ''}" style="width:${Math.min(100, Math.round((a.tokens / a.budget) * 100))}%"></i></div>` : '';
    const breakdown = Object.entries(a.parts).filter(([, n]) => n > 0).sort((x, y) => y[1] - x[1]).map(([name, n]) => `${esc(name)} ${k(Math.ceil(n / 4))}`).join(' · ');
    const reg = st.registry ? ` · registry ≈ <b>${k(st.registry.tokens)}</b>${st.registry.omitted ? ` (${st.registry.omitted} left out)` : ''}` : '';
    const focus = a.focused == null ? '' : ` · ${a.focused} NPC(s) in focus`;
    return `<div class="ff5vst_meter"><div>Prompt per turn: state ≈ <b>${k(a.tokens)}</b>${a.budget ? ` of ${k(a.budget)}` : ''} tokens${a.level ? ` · trimmed (level ${a.level})` : ''}${reg}${focus}</div>${bar}<div class="ff5vst_muted">${breakdown}</div></div>`;
}

/** `pf` is passed only by the interceptor, for the one generation it belongs to; every other call clears it. */
export function inject(pf = null) {
    try {
        const ctx = getContext();
        const cfg = getSettings();
        const built = cfg.enabled ? buildInjectionWithStats(getState(), ctx.name1 || 'you', pf) : null;
        promptStats.state = built?.stats ?? null;
        const text = built?.text ?? '';
        ctx.setExtensionPrompt(EXT_PROMPT_KEY, text, extension_prompt_types.IN_CHAT, cfg.injectionDepth, false, extension_prompt_roles.SYSTEM);
    } catch (e) {
        console.warn('[VST] INJECT_FAILED', e);
    }
    regInject(); // the character registry has its own prompt blocks (empty while the module is off)
    try { const plan = regActive() ? regPlan() : null; promptStats.registry = plan ? { tokens: estTokens(plan.registry + plan.world + plan.critical), omitted: plan.omitted } : null; } catch { promptStats.registry = null; }
}

/**
 * SillyTavern awaits this before it builds the prompt. It (1) waits for a pending extraction so the ledger is
 * current, (2) judges + rolls the checks the reply needs (cached per user message) and (3) injects the binding outcomes.
 */
globalThis.ff5vstInterceptor = async function ff5vstInterceptor(chat, contextSize, abort, type) {
    try {
        const cfg = getSettings();
        Object.assign(ivInfo, { when: new Date().toLocaleTimeString(), type: String(type), note: '' });
        if (!cfg.enabled || type === 'quiet' || type === 'impersonate') { ivInfo.note = 'ignored'; return; }
        if (cfg.waitBeforeSend && pendingJobs > 0) {
            toastr?.info('Waiting for the state extractor to finish…', '', { timeOut: 2500 });
            await Promise.race([queue, sleep((cfg.timeoutSec + 10) * 1000)]);
        }
        inject(await resolveChecks(type));
    } catch (e) { ivInfo.note = `error: ${e?.message || e}`; console.warn('[VST] interceptor error', e); }
};

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

const closedSecs = new Set(['mods', 'debug']); // sections the user collapsed in the panel (mods / debug start closed)
const NONE = '<span class="ff5vst_muted">None</span>';

function sec(id, color, title, badge, body, { editable = false, turn, stamp: label } = {}) {
    const open = editable && closedSecs.has(id) ? '' : ' open';
    const text = label ?? (turn === undefined ? '' : turn ? `updated t${turn}` : 'never updated'); // a section may bring its own wording (the registry is not per-turn state)
    const stamp = text ? `<span class="ff5vst_turn">${esc(text)}</span>` : '';
    return `<details class="ff5vst_sec ff5vst_c_${color}" data-sec="${id}"${open}><summary><span>${title}${badge ? ` <span class="ff5vst_badge">${esc(badge)}</span>` : ''}</span>${stamp}</summary><div class="ff5vst_body">${body}</div></details>`;
}

const line = (label, html) => `<div class="ff5vst_line"><b>${label}:</b> ${html}</div>`;
const delBtn = (act, attrs = '') => `<span class="ff5vst_x" data-act="${act}" ${attrs} title="Remove">✕</span>`;
const editBtn = (act, attrs = '') => `<span class="ff5vst_x ff5vst_edit" data-act="${act}" ${attrs} title="Edit">✎</span>`;

function listHtml(arr, fmt, delAct, editable, edit = null) {
    if (!arr.length) return NONE;
    const ctrl = (i) => (editable ? `${edit ? editBtn(edit.act, `data-i="${i}"${edit.t ? ` data-t="${edit.t}"` : ''}`) : ''}${delAct ? delBtn(delAct, `data-i="${i}"`) : ''}` : '');
    return `<ul class="ff5vst_list">${arr.map((e, i) => `<li>${fmt(e)}${ctrl(i)}</li>`).join('')}</ul>`;
}

/* ---------- section bodies ---------- */

const barRow = (cls, label, pct) => `<div class="ff5vst_brow"><span class="ff5vst_blabel ${cls}">${label}</span><div class="ff5vst_btrack"><i class="${cls}" style="width:${clamp(pct, 0, 100)}%"></i></div></div>`;

function bondCard(b, k, editable, you) {
    const neg = b.bond < 0;
    const btn = (act, label, tip) => `<button class="ff5vst_btn_s" data-act="${act}" data-k="${esc(k)}" title="${esc(tip)}">${label}</button>`;
    const ctrls = editable ? `<div class="ff5vst_ctrls">${btn('bond-set', '✎ Edit values', 'Correct bond, sparks or grudge by hand')}${btn('bond-clear', 'Clear grudge', 'Reset the grudge to 0 (a sincere apology)')}${btn('bond-lock', b.locked ? '🔓 Unlock' : '🔒 Lock', 'A locked bond is never changed by the engine')}${btn('bond-del', 'Remove', 'Remove this character everywhere and ignore them from now on')}</div>` : '';
    const hist = editable ? `<details class="ff5vst_hist"><summary>history</summary>${b.history.slice().reverse().map((e) => `<div>t${e.turn} ${esc(e.type)}${e.note ? ': ' + esc(e.note) : ''}</div>`).join('') || '<div>—</div>'}</details>` : '';
    return `<div class="ff5vst_card"><div class="ff5vst_ctitle">${esc(b.name)} <span class="ff5vst_arrow">⟷</span> ${esc(you)}</div>
${barRow(neg ? 'neg' : 'bond', `BOND: ${sign(b.bond)}`, neg ? -b.bond * 20 : b.bond * 5)}
${barRow('sparks', `SPARKS: ${b.sparks}`, b.sparks / 0.15)}
${barRow('grudge', `GRUDGE: ${b.grudge}`, b.grudge * 10)}
<div class="ff5vst_muted ff5vst_cmeta">${tierWord(b.bond)}${b.locked ? ' 🔒' : ''}${diceOn() ? ` · DC mod ${sign(dcModForBond(b.bond))}` : ''}</div>${ctrls}${hist}</div>`;
}

const bondsBody = (s, ed, you) => Object.entries(s.bonds).map(([k, b]) => bondCard(b, k, ed, you)).join('') || '<span class="ff5vst_muted">No NPC bonds yet.</span>';

function agendasBody(s, ed) {
    const scene = sceneKeys(s);
    const ag = Object.entries(s.agendas).map(([k, a]) => {
        const state = a.done ? (a.superseded ? ' <span class="ff5vst_muted">· dropped: overtaken in the scene</span>' : ' ✅') : scene?.has(k) ? ' <span class="ff5vst_muted">· on hold while in the scene</span>' : '';
        return `<li><b>${esc(a.name)}</b> — plan: ${esc(a.agenda)} (Step ${a.step}/${a.max})${state}${ed ? delBtn('agenda-del', `data-k="${esc(k)}"`) : ''}</li>`;
    }).join('');
    const lo = Object.entries(s.npcLocations).map(([k, l]) => `<li><b>${esc(l.name)}</b> @ ${esc(l.location)}${l.activity ? ` — ${esc(l.activity)}` : ''}${l.turn ? ` <span class="ff5vst_muted">t${l.turn}</span>` : ''}${ed ? `${editBtn('loc-edit', `data-k="${esc(k)}"`)}${delBtn('loc-del', `data-k="${esc(k)}"`)}` : ''}</li>`).join('');
    const ni = Object.values(s.npcInfo || {}).map((n) => `<li><b>${esc(n.name)}</b>${n.aware ? ` | Aware: ${esc(n.aware)}` : ''}${n.fibs ? ` | Fibs: ${esc(n.fibs)}` : ''}${n.circle ? ` | Circle: ${esc(n.circle)}` : ''}${n.body ? ` | Body: ${esc(n.body)}` : ''}${n.standing ? ` | Stance: ${esc(n.standing)}` : ''}</li>`).join('');
    const ul = (h) => (h ? `<ul class="ff5vst_list">${h}</ul>` : NONE);
    return `<b>Plans</b>${ul(ag)}<b>Where they are, and what they are doing</b>${ul(lo)}${ni ? `<b>Status</b>${ul(ni)}` : ''}${ed ? '<div class="ff5vst_ctrls"><button class="ff5vst_btn_s ff5vst_add" data-act="loc-set">＋ Set NPC location</button></div>' : ''}`;
}

function factionsBody(s, ed) {
    const rows = Object.entries(s.factions || {}).map(([k, f]) => `<li><b>${esc(f.name)}</b> | Goal: ${esc(f.goal) || '—'}${f.intel ? ` | Intel: ${esc(f.intel)}` : ''}${f.fibs ? ` | Fibs: ${esc(f.fibs)}` : ''}${f.state ? ` | State: ${esc(f.state)}` : ''}${f.conflict ? ` | Conflict: ${esc(f.conflict)}` : ''}${f.relations ? ` | Relations: ${esc(f.relations)}` : ''}${ed ? delBtn('faction-del', `data-k="${esc(k)}"`) : ''}</li>`).join('');
    return rows ? `<ul class="ff5vst_list">${rows}</ul>` : NONE;
}

function questsBody(s, ed) {
    const rows = (s.quests || []).map((q, i) => `<li><b>${q.kind === 'main' ? 'Main' : 'Side'}:</b> [${esc(q.status)}] ${esc(q.objective)}${q.progress ? ` | Progress: ${esc(q.progress)}` : ''}${q.reward ? ` | Reward: ${esc(q.reward)}` : ''}${ed ? delBtn('quest-del', `data-i="${i}"`) : ''}</li>`).join('');
    return rows ? `<ul class="ff5vst_list">${rows}</ul>` : NONE;
}

export function invBody(s, ed) {
    const inv = s.inventory;
    const fmt = (e) => `${esc(e.name)}${diceOn() && (e.mod || e.domain !== 'any') ? ` <span class="ff5vst_muted">(${esc(e.domain)}${e.mod ? ', ' + sign(e.mod) : ''})</span>` : ''}`;
    const ms = modSummary(s);
    const rows = inv.items.map((e, i) => `<li>${esc(e.name)}${qtyOf(e) > 1 || e.countable ? ` <span class="ff5vst_qty">×${qtyOf(e)}</span>` : ''}${ed ? `${editBtn('inv-edit', `data-i="${i}" data-t="items"`)}${delBtn('inv-del-items', `data-i="${i}"`)}` : ''}</li>`).join('');
    let h = `<b>Items</b>${rows ? `<ul class="ff5vst_list">${rows}</ul>` : NONE}`;
    h += `<b>Titles</b>${listHtml(inv.titles, fmt, 'inv-del-titles', ed, { act: 'inv-edit', t: 'titles' })}`;
    const lvOn = s.settings?.modules?.levels === true;
    const fmtSkill = (e) => {
        if (!lvOn || !(e.mod > 0)) return fmt(e);
        const r = skillRankOf(e);
        const nd = skillNeed(r, levelCfg(s).skillNeedMult);
        return `${esc(e.name)} <span class="ff5vst_muted">(${esc(e.domain)}, ${sign(e.mod)} · ${skillRankName(r)} ${r}${r < SKILL_RANK_MAX ? `, ${Math.min(Number(e.practice) || 0, nd)}/${nd} practice` : ', max'})</span>`;
    };
    h += `<b>Skills</b>${lvOn ? ` <span class="ff5vst_muted">(${inv.skills.length}/${skillSlots(s.levels?.player?.level)} slots; the story may add skills while a slot is free, you can always add one by hand)</span>` : ''}${listHtml(inv.skills, lvOn ? fmtSkill : fmt, 'inv-del-skills', ed, { act: 'inv-edit', t: 'skills' })}`;
    h += `<b>Status</b>${listHtml(inv.status, fmt, 'inv-del-status', ed, { act: 'inv-edit', t: 'status' })}`;
    if (diceOn()) h += `<div class="ff5vst_muted">Derived mods: ${ms.length ? ms.map((m) => `${esc(m.d)} ${sign(m.m)}`).join(', ') : 'none'}</div>`;
    if (ed) h += `<div class="ff5vst_ctrls">${[['items', '＋ Item'], ['titles', '＋ Title'], ['skills', '＋ Skill'], ['status', '＋ Status']].map(([k, l]) => `<button class="ff5vst_btn_s ff5vst_add" data-act="inv-add" data-t="${k}">${l}</button>`).join('')}</div>`;
    return h;
}

function thoughtsBody(s, ed) {
    const rows = ed ? s.thoughts.slice().reverse() : s.thoughts.filter((t) => t.turn === s.turn);
    return rows.map((t) => `<div class="ff5vst_line"><b>${esc(t.npc)}</b>${ed ? ` <span class="ff5vst_muted">t${t.turn}</span>` : ''} | Internal Thoughts: <i class="ff5vst_thought">${esc(t.text)}</i></div>`).join('') || NONE;
}

const noteTip = (tag) => (NOTE_TAGS[tag] ? `${NOTE_TAGS[tag].name}: ${NOTE_TAGS[tag].what}` : 'Note');
const notebookBody = (s, ed) => (ed ? `<div class="ff5vst_muted">${Object.entries(NOTE_TAGS).map(([k, n]) => `<b>${k}</b> = ${n.name}`).join(' · ')} <span title="Hover a tag, or open ＋ Add note, to see what each means">(?)</span></div>` : '')
    + listHtml(s.gmNotebook, (e) => `<b title="${esc(noteTip(e.tag))}">[${e.tag}]</b> ${esc(e.text)}${e.manual ? ' <span class="ff5vst_muted">(manual)</span>' : ''}`, 'note-del', ed, { act: 'note-edit' })
    + (ed ? '<div class="ff5vst_ctrls"><button class="ff5vst_btn_s ff5vst_add" data-act="note-add">＋ Add note</button></div>' : '');

/* ---------- dice card: every number is explained ---------- */
const sg = (n) => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0'); // real minus sign; plain 0
const cap = (x) => String(x).charAt(0).toUpperCase() + String(x).slice(1);
const TIER_CLS = { 'Critical Success': 'cs', Success: 's', 'Near Miss': 'nm', Failure: 'f', 'Critical Failure': 'cf' };
// Zones of the -10..+10 margin scale. The borders sit between whole numbers, exactly where tierFor() switches tier.
const SCALE = [['cf', 12.5, 'Crit. fail'], ['f', 20, 'Fail'], ['nm', 15, 'Near miss'], ['s', 40, 'Success'], ['cs', 12.5, 'Crit.']];
const scalePct = (delta) => ((clamp(delta, -10, 10) + 10) / 20) * 100;

const cbox = (cls, label, value, sub = '') => `<div class="ff5vst_cbox ${cls}"><small>${label}</small><b>${value}</b>${sub ? `<i>${sub}</i>` : ''}</div>`;
const cop = (c) => `<span class="ff5vst_op">${c}</span>`;

/** Plain-language reasons behind the target and the bonuses. */
function whyItems(t) {
    const L = [];
    const li = (cls, num, html) => L.push(`<li class="${cls}"><b>${num}</b>${html}</li>`);
    li('flat', String(t.dc), ` base target — <b>${esc(cap(t.difficulty || bandOf(t.dc)))}</b> difficulty <span class="ff5vst_muted">(rated by the judge)</span>`);
    const who = t.target ? `${esc(t.target)}: ` : '';
    const bondTxt = typeof t.bond === 'number' ? `bond ${sg(t.bond)} (${tierWord(t.bond)})` : 'bond with the target NPC';
    if (t.dcMod) li(t.dcMod < 0 ? 'good' : 'bad', sg(t.dcMod), ` target — ${who}${bondTxt}, so it is <b>${t.dcMod < 0 ? 'easier' : 'harder'}</b>`);
    else if (t.target && typeof t.bond === 'number') li('flat', '0', ` target shift — ${who}${bondTxt} is too neutral to change anything`);
    const lv = t.lvl;
    if (lv) {
        const A = lv.actor.name === 'you' ? 'you' : esc(lv.actor.name);
        const D = lv.opp.name === 'you' ? 'you' : esc(lv.opp.name);
        const vs = `${A} (Lv ${lv.actor.level}) vs ${D} (Lv ${lv.opp.level}${lv.opp.est ? ', estimated' : ''})`;
        if (lv.auto === 'win') li('good', 'Auto', ` automatic success — ${vs}: the opponent is more than 50% below the actor's level, so this cannot fail`);
        else if (lv.auto === 'fail') li('good', 'Auto', ` automatic failure — ${vs}: the attacker is more than 50% below its target's level, so it cannot hurt it`);
        else {
            li(lv.lvlShift < 0 ? 'good' : lv.lvlShift > 0 ? 'bad' : 'flat', sg(lv.lvlShift), ` target — level gap, ${vs}${!lv.friendActs && lv.shift !== lv.lvlShift ? ' <span class="ff5vst_muted">(a foe gets at most −3 from a level gap)</span>' : ''}`);
            if (lv.support) li('good', sg(lv.support), ` target — ${lv.allies.map(esc).join(', ')} fight${lv.allies.length === 1 ? 's' : ''} beside ${A}`);
            if (lv.outnumber) li('bad', sg(lv.outnumber), ' target — outnumbered: more foes than fighters on this side');
        }
    }
    if (!lv?.auto && t.need != null && t.need !== t.dc + t.dcMod + (t.lvlMod || 0)) li('flat', String(t.need), ` target limited to ${TARGET_MIN}–${TARGET_MAX} <span class="ff5vst_muted">(it would have been ${t.dc + t.dcMod + (t.lvlMod || 0)})</span>`);
    if (t.rollSource !== 'user') { li('flat', '0', ' bonuses — NPC checks have no personal bonuses'); return L.join(''); }
    const src = t.modSrc || [];
    const area = t.domain && t.domain !== 'any' ? `${t.domain} ` : '';
    for (const e of src) li(e.mod > 0 ? 'good' : 'bad', sg(e.mod), ` ${esc(e.name)} <span class="ff5vst_muted">(${e.kind}${area ? `, applies to ${esc(t.domain)} tasks` : ''})</span>`);
    const raw = src.reduce((a, e) => a + e.mod, 0);
    if (src.length && appliedMods(src) !== raw) li('flat', sg(t.mods), ` bonuses total — capped (buffs max +2, debuffs max −2)`);
    else if (!src.length && !t.mods) li('flat', '0', ` bonuses — you have no ${area}title, skill or status that applies`);
    else if (!src.length) li('flat', sg(t.mods), ' bonuses — from your titles, skills and statuses');
    return L.join('');
}

export function diceCard(t) {
    const player = t.rollSource === 'user';
    const raw = t.dc + t.dcMod + (t.lvlMod || 0);
    const need = t.need ?? raw; // entries logged before 0.9 have no stored target
    const cls = TIER_CLS[t.tier] || 'f';
    const nat = t.roll === 20 ? ' Natural 20: always a critical success.' : t.roll === 1 ? ' Natural 1: always a critical failure.' : '';
    const how = t.delta > 0 ? `beat the target by ${t.delta}` : t.delta === 0 ? 'met the target exactly' : `${-t.delta} short of the target`;
    const calc = [
        cbox('roll', player ? 'Your d20' : 'NPC d20', t.roll), cop('+'),
        cbox(`bonus ${t.mods > 0 ? 'pos' : t.mods < 0 ? 'neg' : ''}`, 'Bonuses', sg(t.mods)), cop('−'),
        cbox('need', 'Target', need, t.lvl?.auto ? 'automatic' : need !== raw ? `${raw} → ${need}` : (t.dcMod || t.lvlMod) ? `${t.dc} ${sg(t.dcMod + (t.lvlMod || 0))}` : 'no shift'), cop('='),
        cbox(`margin ${cls}`, 'Margin', sg(t.delta)),
    ].join('');
    const zones = SCALE.map(([c, w]) => `<span class="z ${c}" style="width:${w}%"></span>`).join('');
    const labels = SCALE.map(([, w, n]) => `<span style="width:${w}%">${n}</span>`).join('');
    const result = t.used === false
        ? `<div class="ff5vst_result unused">Not attempted in the reply, so this roll was not used <span class="ff5vst_muted">(it would have been ${esc(t.tier)})</span></div>`
        : `<div class="ff5vst_result ${cls}"><b>${esc(t.tier)}</b> — ${how}.${nat}${t.hit ? ` <span class="ff5vst_hit">🩸 ${esc(t.hit.who)}: ${WOUND_NAMES[t.hit.from]} → ${WOUND_NAMES[t.hit.to]}</span>` : ''}${t.mismatch ? ` <span class="ff5vst_warn">⚠ the story contradicts this result</span><div class="ff5vst_ctrls"><button class="ff5vst_btn_s ff5vst_rmroll" data-rm="${esc(rollId(t))}" title="Delete this roll from the log. The story text is not changed.">🗑 Remove this roll</button></div>` : ''}</div>`;
    return `<div class="ff5vst_task${t.used === false ? ' ff5vst_dim' : ''}"><div class="ff5vst_thead"><b>${esc(t.actor)}</b> — ${esc(t.action)} <span class="ff5vst_muted">t${t.turn}</span></div>`
        + `<div class="ff5vst_calc">${calc}</div>`
        + `<div class="ff5vst_scale"><div class="ff5vst_zones">${zones}<i class="ff5vst_mark" style="left:${scalePct(t.delta)}%"></i></div><div class="ff5vst_zlabels">${labels}</div></div>`
        + `${result}<ul class="ff5vst_why">${whyItems(t)}</ul></div>`;
}

/** The rules plus the player's CURRENT modifiers, so every possible number can be traced. */
function dndLegend(s) {
    const diff = Object.entries(DIFFICULTY_DC).map(([k, v]) => `${k} ${v}`).join(' · ');
    const steps = [...BOND_DC.high].reverse().map(([m, v]) => `≥\u00a0${sg(m)}: ${sg(v)}`).concat([...BOND_DC.low].reverse().map(([m, v]) => `≤\u00a0${sg(m)}: ${sg(v)}`)).join(' · ');
    const shifts = Object.values(s.bonds).map((b) => `${esc(b.name)} (bond ${sg(b.bond)}): ${dcModForBond(b.bond) ? `${sg(dcModForBond(b.bond))} target` : 'no shift'}`).join('; ') || 'no NPC bonds yet';
    const inv = s.inventory;
    const areas = [...new Set([...inv.titles, ...inv.skills, ...inv.status].map((e) => norm(e.domain) || 'any'))];
    const mine = areas.map((d) => ({ d, src: modBreakdown(s, d) })).filter((x) => x.src.length)
        .map((x) => `${esc(x.d)} ${sg(appliedMods(x.src))} (${x.src.map((e) => `${esc(e.name)} ${sg(e.mod)}`).join(', ')})`).join('; ') || 'none';
    return `<details class="ff5vst_hist"><summary>How rolls are calculated</summary><div class="ff5vst_legend">`
        + `<b>Margin = d20 + your bonuses − target.</b> Target = difficulty + NPC bond shift, always kept between ${TARGET_MIN} and ${TARGET_MAX}. A margin of 0 or more succeeds.<br>`
        + `<b>Difficulty</b> (rated by the judge before the roll): ${diff}.<br>`
        + `<b>NPC bond shift</b> (only when you act on an NPC; a lower target is easier) — ${steps}.<br>`
        + `<b>Level matchup</b> (combat rolls, when the level system is on): the target shifts by the level gap (−6…+6), eased by up to 3 allies who can help and hardened when foes outnumber your side. A foe more than 50% below the actor's level means an automatic win for your side; a foe never gets an automatic win and gets at most −3 from a level gap.<br>`
        + `<b>Your bonuses</b>: titles, skills and statuses that match the task's area (social, combat…). Buffs add up to at most +2, debuffs to at most −2.<br>`
        + `<b>Outcome</b>: margin ≥ +8 or natural 20 = critical success · 0 to +7 success · −1 to −3 near miss · −4 to −7 failure · ≤ −8 or natural 1 = critical failure.<br>`
        + `<b>Right now</b> — NPC shifts: ${shifts}. Your bonuses: ${mine}.</div></details>`;
}

function dndBody(s, ed) {
    const rows = ed ? s.dndLog.slice(-15).reverse() : s.dndLog.filter((t) => t.turn === s.turn && t.used !== false);
    const bad = s.dndLog.filter((e) => e.mismatch).length;
    const bulk = ed && bad ? `<div class="ff5vst_ctrls"><button class="ff5vst_btn_s ff5vst_rmall" title="Delete every roll the story contradicted. The story text is not changed.">🗑 Remove all ${bad} contradicting roll${bad === 1 ? '' : 's'}</button></div>` : '';
    return bulk + (rows.map(diceCard).join('') || NONE) + (ed ? dndLegend(s) : '');
}

function physicsBody(s, ed) {
    const p = s.physics;
    const btn = ed ? `<div class="ff5vst_ctrls"><button class="ff5vst_btn_s ff5vst_add" data-act="phys-set">${p.updatedTurn ? '✎ Edit scene' : '＋ Describe scene'}</button></div>` : '';
    if (!p.updatedTurn) return NONE + btn;
    const age = s.turn - p.updatedTurn;
    const fresh = age <= 5 && p.loc === s.location;
    return line('Env', esc(p.env) || '—') + line('Physics', esc(p.physics) || '—')
        + (ed ? `<div class="ff5vst_muted">${fresh ? `stale in ${6 - age} turn(s)` : 'stale — not injected'}${s.location ? ` · ${esc(s.location)}` : ''}</div>${btn}` : '');
}

/**
 * Section registry. `fp` returns a value that changes if and only if the section's content changes;
 * the engine compares it before / after every commit to stamp `state.touched[id]` with the turn number.
 */
const omitTurn = ({ turn, ...rest }) => rest; // eslint-disable-line no-unused-vars
const uiOpen = new Map(); // open / closed state of small <details> blocks, kept across redraws: key -> boolean
const SECTIONS = [
    { id: 'cast', mod: null, color: 'teal', title: '🎭 Cast', fp: () => 0, stamp: (s) => { const rows = castRows(s); const f = rows.filter((r) => r.inFocus).length; return f ? `${f} in focus · ${rows.length} known` : `${rows.length} known`; }, badge: (s) => String(castRows(s).length), body: castBody, panelOnly: true, show: (s) => ['bonds', 'agendas', 'threads', 'registry', 'levels'].some((m) => modulesOf(s)[m]) && (castRows(s).length > 0 || Object.keys(s.ignored || {}).length > 0) },
    { id: 'agendas', mod: 'agendas', color: 'teal', title: '👤 NPC Agendas / Locations', fp: (s) => [s.agendas, s.npcLocations, s.npcInfo], badge: (s) => String(Object.keys(s.agendas).length), body: agendasBody },
    { id: 'factions', mod: 'factions', color: 'teal', title: '🏳️ Factions', fp: (s) => Object.values(s.factions).map(omitTurn), badge: (s) => String(Object.keys(s.factions).length), body: factionsBody },
    { id: 'bonds', mod: 'bonds', color: 'teal', title: '💚 Bonds', fp: (s) => Object.values(s.bonds).map((b) => [b.name, b.bond, b.sparks, b.grudge, b.locked]), badge: (s) => String(Object.keys(s.bonds).length), body: bondsBody },
    { id: 'threads', mod: 'threads', color: 'purple', title: '🧵 Open threads', fp: (s) => (s.threads || []).map(omitTurn), badge: (s) => String(openThreads(s).length), body: threadsBody },
    { id: 'quests', mod: 'quests', color: 'purple', title: '📜 Quests', fp: (s) => s.quests.map(omitTurn), badge: (s) => String(s.quests.length), body: questsBody },
    { id: 'levels', mod: 'levels', color: 'gold', title: '⚔️ Levels', fp: (s) => (s.levels?.player ? [s.levels.player.level, s.levels.player.xp, Object.values(s.levels.foes || {}).map((f) => [f.name, f.level, f.defeated, f.live]), Object.values(s.levels.party || {}).map((m) => [m.name, m.level, m.xp])] : null), badge: (s) => (s.levels?.player ? `Lv ${s.levels.player.level}` : ''), body: levelsBody },
    { id: 'fight', mod: 'levels', color: 'orange', title: '🩸 Fight & wounds', fp: (s) => (s.levels ? [s.levels.fight?.id ?? 0, woundList(s).map((w) => `${w.name}${w.step}`), engagedFoes(s).length] : 0), badge: (s) => (s.levels?.fight ? `round ${s.turn - s.levels.fight.startTurn + 1}` : ''), body: fightBody, show: (s) => woundsOn(s) && !!s.levels && (!!s.levels.fight || woundList(s).length > 0 || engagedFoes(s).length > 0) },
    { id: 'registry', mod: 'registry', color: 'teal', title: '📇 Character registry', fp: () => 0, badge: () => regBadge(), body: registryBody, panelOnly: true, stamp: regStamp },
    { id: 'inv', mod: 'inventory', color: 'purple', title: '🎒 Inv & Skills', fp: (s) => s.inventory, badge: (s) => String(s.inventory.items.length), body: invBody },
    { id: 'thoughts', mod: 'thoughts', color: 'purple', title: '🧠 Internal Thoughts', fp: (s) => s.thoughts.slice(-1), badge: (s) => String(s.thoughts.length), body: thoughtsBody },
    { id: 'notebook', mod: 'notebook', color: 'purple', title: "📓 GM's Notebook", fp: (s) => s.gmNotebook.map((e) => [e.tag, e.text]), badge: (s) => `${s.gmNotebook.length}/20`, body: notebookBody },
    { id: 'dnd', mod: 'dnd', color: 'orange', title: '🎲 DnD Task Sim', fp: (s) => { const u = s.dndLog.filter((e) => e.used !== false); return [u.length, u.slice(-1)]; }, badge: (s) => String(s.dndLog.filter((e) => e.used !== false).length), body: dndBody },
    { id: 'physics', mod: 'physics', color: 'orange', title: '🌌 Physics, Engine & World', fp: (s) => [s.physics.env, s.physics.physics], badge: () => '', body: physicsBody },
];

const fingerprints = (s) => Object.fromEntries(SECTIONS.map((d) => [d.id, JSON.stringify(d.fp(s))]));

/** Stamp every section whose content differs from `before` with the current turn. */
function markTouched(s, before) {
    const after = fingerprints(s);
    s.touched ??= {};
    for (const id of Object.keys(after)) if (after[id] !== before[id]) s.touched[id] = s.turn;
}

const changedSections = (s) => SECTIONS.filter((d) => d.mod && modulesOf(s)[d.mod] && s.touched?.[d.id] === s.turn);

function eventsSection(s, editable) {
    if (!uiCfg().events) return '';
    const lc = s.lastCommit;
    if (!lc) return '';
    const notes = lc.notes || [];
    if (!editable && !lc.events.length && !lc.rejected.length && !notes.length) return '';
    const ev = lc.events.map((e) => `<li>${esc(e)}</li>`).join('') || '<li class="ff5vst_muted">no state changes</li>';
    const rj = lc.rejected.map((e) => `<li style="color:#f38ba8">${esc(e)}</li>`).join('');
    const nt = notes.map((e) => `<li style="color:#f9e2af">${esc(e)}</li>`).join('');
    const badge = lc.rejected.length ? `${lc.rejected.length} rejected` : (notes.length ? 'notes' : '');
    return sec('events', 'blue', '🧾 This turn', badge, `<ul class="ff5vst_list">${ev}${rj}${nt}</ul>`, { editable, turn: editable ? lc.turn : undefined });
}

/** editable = floating panel (every section, with its last-updated turn). Otherwise = per-message view (changed sections only). */
export function sectionsHtml(s, editable, { onlyEvents = false } = {}) {
    const you = getContext().name1 || 'You';
    const out = [eventsSection(s, editable)];
    for (const d of (onlyEvents ? [] : SECTIONS)) {
        if (d.mod && !modulesOf(s)[d.mod]) continue;
        if (d.panelOnly && !editable) continue; // not part of the per-turn state: only in the panel
        if (d.show && !d.show(s)) continue; // a section that only exists while it has something to say
        const t = s.touched?.[d.id] || 0;
        if (!editable && t !== s.turn) continue;
        out.push(sec(d.id, d.color, d.title, d.badge(s), d.body(s, editable, you), { editable, turn: editable ? t : undefined, stamp: editable ? d.stamp?.(s) : undefined }));
    }
    return out.join('');
}

/** Per-message block. Returns '' when this turn changed nothing and there is nothing to warn about. */
export function messageHtml(snap, idx) {
    const s = snap.s;
    const lc = s.lastCommit || {};
    const changed = changedSections(s);
    const bad = lc.extract && lc.extract !== 'ok';
    const mode = uiCfg().msgBlock; // always | problems | never
    if (mode === 'never') return '';
    if (mode === 'problems' ? !(bad || lc.rejected?.length || (lc.notes || []).length) : (!changed.length && !bad && !(lc.notes || []).length)) return '';
    const rj = lc.rejected?.length;
    const retry = `<div class="ff5vst_ctrls" style="padding:4px 8px"><button class="ff5vst_btn_s ff5vst_retry" data-i="${idx}" title="Re-run the separate extraction call for this message">↻ Run extractor</button>${bad ? `<span class="ff5vst_warn">⚠ ${esc(lc.extract)}</span>` : ''}</div>`;
    return `<div class="ff5vst_msgwrap"><details class="ff5vst_master"><summary>🎬 INTERNAL STATES (Turn: ${s.turn}) · ${mode === 'problems' ? 'problems' : `${changed.length} changed`}${rj ? ` · ${rj} rejected` : ''}${bad ? ' · ⚠' : ''}</summary>${retry}${sectionsHtml(s, false, { onlyEvents: mode === 'problems' })}</details></div>`;
}

function decorateMessage(id) {
    if (!$) return;
    const cfg = getSettings();
    const $mes = $(`#chat .mes[mesid="${id}"]`);
    if (!$mes.length) return;
    $mes.find('.ff5vst_msgwrap').remove();
    if (!cfg.enabled || !cfg.perMessageUi) return;
    if (msgStatus.get(id) === 'pending') {
        $mes.find('.mes_text').first().after('<div class="ff5vst_msgwrap"><div class="ff5vst_pending">⏳ Verifying state — the extractor is filling the template…</div></div>');
        return;
    }
    const snap = getState().snapshots[id];
    const html = snap ? messageHtml(snap, id) : '';
    if (html) $mes.find('.mes_text').first().after(html);
}

function decorateAll() {
    if (!$) return;
    $('#chat .ff5vst_msgwrap').remove();
    if (!getSettings().enabled) return;
    $('#chat .mes').each(function () {
        const id = Number($(this).attr('mesid'));
        if (!Number.isNaN(id)) decorateMessage(id);
    });
}

/* ------------------------------------------------------------------ */
/* Floating panel                                                      */
/* ------------------------------------------------------------------ */

export function statusText(s) {
    return `Turn ${s.turn} · rejected ${s.proposalsRejected} · ${s.lastCommit ? s.lastCommit.events.length : 0} event(s) last turn${pendingJobs ? ` · ⏳ ${pendingJobs} extracting` : ''}${s.lastCommit?.extract && s.lastCommit.extract !== 'ok' ? ` · ⚠ extraction ${s.lastCommit.extract}` : ''}${s.location ? ' · ' + s.location : ''}`;
}

function renderPanelStatus() {
    if (!$) return;
    const $p = $('#ff5vst_panel');
    if ($p.length && $p.hasClass('open')) $p.find('.ff5vst_status').text(statusText(getState()));
}

function debugHtml() {
    const blk = (label, text) => `<details class="ff5vst_hist"><summary>${label}</summary><pre class="ff5vst_pre">${esc(cut(text, 9000))}</pre></details>`;
    const one = (title, d, what) => {
        if (d.when == null) return `<div class="ff5vst_muted">${title}: nothing yet.</div>`;
        const attempts = Array.isArray(d.attemptLog) && d.attemptLog.length
            ? d.attemptLog.map((entry) => `<div class="ff5vst_muted"><b>Attempt ${entry.attempt}</b> · ${entry.error
                ? `<span style="color:#f38ba8">rejected: ${esc(entry.error)}</span>`
                : '<span style="color:#a6e3a1">accepted</span>'}</div>${blk(`attempt ${entry.attempt} raw response`, entry.raw || '(empty)')}`).join('')
            : `${blk('raw response', d.raw || '(empty)')}${d.error ? `<div class="ff5vst_muted" style="color:#f38ba8">${esc(d.error)}</div>` : ''}`;
        return `<div class="ff5vst_muted"><b>${title}</b> · ${what} · ${esc(d.when)} · attempt(s): ${d.attempts}${d.error ? ` · <span style="color:#f38ba8">${esc(d.error)}</span>` : ''}</div>${attempts}${blk('prompt sent', d.user)}`;
    };
    const iv = ivInfo.when
        ? `<div class="ff5vst_muted"><b>Interceptor</b> · last call ${esc(ivInfo.when)} · type: ${esc(ivInfo.type)}${ivInfo.note ? ` · <span style="color:#f9e2af">${esc(ivInfo.note)}</span>` : ''}</div>`
        : '<div class="ff5vst_muted"><b>Interceptor</b>: never called since SillyTavern loaded (is "generate_interceptor" in manifest.json, and was the page reloaded?)</div>';
    return iv + one('Extractor', debugInfo, `message #${debugInfo.idx}`) + one('Pre-flight', pfDebug, 'player action') + one('Character registry', regDebug, 'registry pass');
}

/* ------------------------------------------------------------------ */
/* Modules tab: grouped cards with switches, presets, bulk buttons      */
/* ------------------------------------------------------------------ */
/*
 * Every dropdown in the panel except "Modules" and "Extractor debug" can be turned off here:
 *  - the module sections (per chat),
 *  - "This turn" (a display preference, global),
 *  - the dice section (the Dice system is a GLOBAL setting, the same as the checkbox in the extension drawer),
 *  - the "Internal states" block under each reply (Always / Only problems / Never, global).
 * An off module is not tracked, not asked of the extractor, not told to the narrator, and its dropdown disappears.
 */
export const MODULE_GROUPS = ['Story', 'Character', 'World'];
export const MODULE_INFO = {
    bonds: { icon: '💚', name: 'Bonds', group: 'Story', desc: 'How close each character is to you (bond, sparks, grudge). Shifts the target of dice rolls against them.' },
    agendas: { icon: '👤', name: 'NPC agendas & locations', group: 'Story', desc: 'What each NPC is trying to do next, and where they are.' },
    factions: { icon: '🏳️', name: 'Factions', group: 'Story', desc: 'Your standing with groups and organisations.' },
    quests: { icon: '📜', name: 'Quests', group: 'Story', desc: 'The quest log with objectives and progress. Completing a quest pays XP only if you set a rate (RPG levels, Payout rates).' },
    thoughts: { icon: '🧠', name: 'Internal thoughts', group: 'Story', desc: 'What characters privately think, kept for the narrator.' },
    threads: { icon: '🧵', name: 'Open threads', group: 'Story', desc: 'Promises, debts, secrets and requests that belong to a named character, re-read whenever that character is in the scene until the story settles them.' },
    notebook: { icon: '📓', name: "GM's notebook", group: 'Story', desc: 'Short notes the narrator re-reads every turn: rules, promises, secrets.' },
    inventory: { icon: '🎒', name: 'Inventory & skills', group: 'Character', desc: 'Items, titles, skills and statuses. Buffs and penalties adjust dice rolls (at most ±2).' },
    levels: { icon: '⚔️', name: 'RPG levels', group: 'Character', desc: 'Levels, XP, party and foe strength. Fights use the level gap in dice rolls.' },
    registry: { icon: '📇', name: 'Character registry', group: 'Character', desc: 'A fact sheet per character (identity, key facts, hard constraints), the relationships between characters and world notes. Kept in the chat, always injected.' },
    physics: { icon: '🌌', name: 'Physics, engine & world', group: 'World', desc: 'The scene environment and the physical rules of the setting.' },
    dnd: { icon: '🎲', name: 'Dice system', group: 'World', desc: 'A judge lists the checks a reply needs and real dice decide them, with outcomes told to the narrator.', global: true },
};

/** Presets set the per-chat modules only. They never touch the Dice system or the display preferences. */
export const MODULE_PRESETS = {
    story: { label: 'Roleplay', on: ['bonds', 'agendas', 'factions', 'quests', 'thoughts', 'notebook', 'threads', 'inventory', 'registry'] },
    rpg: { label: 'RPG game', on: ['bonds', 'agendas', 'factions', 'quests', 'notebook', 'threads', 'inventory', 'levels', 'registry'] },
    minimal: { label: 'Minimal', on: ['bonds', 'inventory'] },
};
export const presetModules = (name) => Object.fromEntries(PANEL_MODULES.map((m) => [m, !!MODULE_PRESETS[name]?.on.includes(m)]));
export const allModules = (on) => Object.fromEntries(PANEL_MODULES.map((m) => [m, !!on]));
/** The preset the current modules equal exactly, or null. */
export const matchingPreset = (modules) => Object.keys(MODULE_PRESETS).find((n) => PANEL_MODULES.every((m) => isOn(modules, m) === MODULE_PRESETS[n].on.includes(m))) || null;

export const MSG_BLOCK_MODES = [['always', 'Always'], ['problems', 'Only problems'], ['never', 'Never']];
/** Global display preferences. events: show the "This turn" dropdown. msgBlock: the "Internal states" block under each reply. */
export function uiCfg() {
    const u = getSettings().ui || {};
    return { events: u.events !== false, msgBlock: MSG_BLOCK_MODES.some(([v]) => v === u.msgBlock) ? u.msgBlock : 'always' };
}
export function setUi(patch) {
    getSettings().ui = { ...uiCfg(), ...patch }; // a new object each time: never mutates the shared defaults
    saveSettingsDebounced();
}

/** How many of the switchable dropdowns are on (per-chat modules + Dice system + "This turn"), and how many exist. */
export function modulesCount(s) {
    const mods = s.settings?.modules || {};
    const ids = [...PANEL_MODULES, 'dnd'];
    const count = ids.filter((m) => (m === 'dnd' ? diceOn() : isOn(mods, m))).length + (uiCfg().events ? 1 : 0);
    return { count, all: ids.length + 1 };
}

export function modulesHtml(s) {
    const mods = s.settings?.modules || {};
    const ui = uiCfg();
    const dice = diceOn();
    const on = (m) => (m === 'dnd' ? dice : isOn(mods, m));
    const ids = [...PANEL_MODULES, 'dnd'];
    const { count, all } = modulesCount(s);
    const card = ({ icon, name, desc, checked, attrs, chips = [], note = '' }) => `<label class="ff5vst_mcard${checked ? ' on' : ''}"><span class="ff5vst_micon">${icon}</span><span class="ff5vst_mtext"><b>${esc(name)}</b><span class="ff5vst_muted">${esc(desc)}</span>${chips.length ? `<span class="ff5vst_mchips">${chips.map((c) => `<i>${esc(c)}</i>`).join('')}</span>` : ''}${note ? `<span class="ff5vst_mnote">${esc(note)}</span>` : ''}</span><span class="ff5vst_switch"><input type="checkbox" ${attrs}${checked ? ' checked' : ''}><span class="ff5vst_slider"></span></span></label>`;
    const modCard = (m) => {
        const i = MODULE_INFO[m];
        const chips = [];
        let note = '';
        if (i.global) chips.push('all chats');
        if (OPT_IN.includes(m)) chips.push('off by default');
        if (m === 'registry') chips.push('own extractor call');
        if (m === 'registry' && on('registry') && Object.keys(regGet().entities).length === 0) note = 'Nothing tracked yet: it fills in after the first extraction (or add characters in the panel).';
        if (m === 'levels' && on('levels') && !dice) note = 'Fights will not use levels in dice rolls while the Dice system is off.';
        return card({ icon: i.icon, name: i.name, desc: i.desc, checked: on(m), attrs: i.global ? 'data-ui="dice" ' : `data-mod="${m}" `, chips, note });
    };
    const preset = matchingPreset(mods);
    const presets = Object.entries(MODULE_PRESETS).map(([k, p]) => `<button class="ff5vst_seg_b${preset === k ? ' on' : ''}" data-preset="${k}" title="Turns on exactly: ${esc(p.on.map((m) => MODULE_INFO[m].name).join(', '))}">${esc(p.label)}</button>`).join('');
    const groups = MODULE_GROUPS.map((g) => `<div class="ff5vst_mgroup">${esc(g)}</div>${ids.filter((m) => MODULE_INFO[m].group === g).map(modCard).join('')}`).join('');
    const msgSeg = MSG_BLOCK_MODES.map(([v, l]) => `<button class="ff5vst_seg_b${ui.msgBlock === v ? ' on' : ''}" data-msgblock="${v}">${l}</button>`).join('');
    const display = `<div class="ff5vst_mgroup">Display</div>`
        + card({ icon: '🧾', name: 'This turn', desc: 'What changed last turn, including rejected and noted items.', checked: ui.events, attrs: 'data-ui="events" ', chips: ['all chats'] })
        + `<div class="ff5vst_mrow"><span class="ff5vst_micon">🎬</span><span class="ff5vst_mtext"><b>Block under each reply</b><span class="ff5vst_muted">The "Internal states" dropdown below chat messages. Extraction problems still show in the status line and in Extractor debug.</span></span><span class="ff5vst_seg" role="group" aria-label="Block under each reply">${msgSeg}</span></div>`;
    return `<div class="ff5vst_body ff5vst_mods"><div class="ff5vst_mhead"><span><b>${count} of ${all}</b> dropdowns on</span><span class="ff5vst_seg" role="group" aria-label="Presets for this chat">${presets}</span></div>`
        + `<div class="ff5vst_mhead"><span class="ff5vst_muted">Off = not tracked, not asked of the extractor, not told to the narrator, and the dropdown disappears. Modules and Extractor debug are always available.</span><span><button class="ff5vst_btn_s" data-modall="on">Enable all</button> <button class="ff5vst_btn_s" data-modall="off" title="Turns off every dropdown except Modules and Extractor debug (including the global Dice system)">Disable all</button></span></div>`
        + groups + display + '</div>';
}

function renderPanel() {
    if (!$) return;
    const $p = $('#ff5vst_panel');
    if (!$p.length || !$p.hasClass('open')) return;
    if (regHoldRender()) return; // never wipe what the user is typing in a registry field
    const s = getState();
    $p.find('.ff5vst_status').text(statusText(s));
    const mods = modulesHtml(s);
    $p.find('.ff5vst_content').html(meterHtml() + sectionsHtml(s, true) + sec('mods', 'blue', '⚙ Modules', `${modulesCount(s).count}/${modulesCount(s).all}`, mods, { editable: true }) + sec('debug', 'blue', '🔍 Extractor debug', '', debugHtml(), { editable: true }));
}

const EDIT_STORES = ['levelEdits', 'levelCodex', 'levelDisguise', 'dismissed'];

export function saveMutation(fn) {
    const st = getState();
    const before = fingerprints(st);
    const sideBefore = JSON.stringify(EDIT_STORES.map((k) => st[k]));
    fn(st);
    markTouched(st, before);
    // A manual edit must survive every rollback (swipe, delete, edit), whichever restore point is used: replay it on all of them, baseline included.
    // Edits that live in a side store (level edits, codex rules, disguises, dismissed rolls) are time-bound and replayed by their own store instead.
    // A restore point that cannot take the edit (the thing it edits did not exist yet) is simply left as it was.
    if (JSON.stringify(EDIT_STORES.map((k) => st[k])) === sideBefore) {
        for (const snap of Object.values(st.snapshots)) {
            try { const copy = fillDefaults(jclone(snap.s)); fn(copy); snap.s = core(copy); } catch { /* nothing to edit there: the restore point stays as it was */ }
        }
    }
    const last = st.lastProcessedMesId;
    if (last != null && st.snapshots[last]) st.snapshots[last].s = core(st);
    putState(st);
    inject(); renderPanel();
    if (last != null) decorateMessage(last);
}

/** Stable identity of a logged roll (legacy entries have no pf key). */
function rollId(e) { return e.pf || `legacy#${e.turn}#${nk(e.actor)}#${nk(e.action)}`; }

/**
 * Remove rolls from the live log AND every stored snapshot (so message blocks update too), and remember them in
 * `dismissed` so a rebuild, replay or swipe-back never logs them again. The story text is never touched.
 */
function removeRolls(ids) {
    const gone = new Set(ids.filter(Boolean));
    if (!gone.size) return 0;
    const st = getState();
    const before = st.dndLog.length;
    const strip = (s) => {
        const hit = (s.dndLog || []).filter((e) => gone.has(rollId(e)));
        if (!hit.length) return;
        s.dndLog = s.dndLog.filter((e) => !gone.has(rollId(e)));
        const lc = s.lastCommit;
        if (lc) {
            for (const e of hit) {
                lc.events = (lc.events || []).filter((x) => !x.startsWith(`task: ${e.actor} — ${e.action} → `));
                lc.notes = (lc.notes || []).filter((x) => !(x.startsWith('Narration vs dice:') && x.includes(`"${e.action}"`)));
            }
        }
        if (s.touched?.dnd === s.turn && !s.dndLog.some((e) => e.turn === s.turn && e.used !== false)) delete s.touched.dnd;
    };
    strip(st);
    for (const sn of Object.values(st.snapshots)) strip(sn.s);
    for (const id of gone) st.dismissed[id] = 1;
    pruneObj(st.dismissed, CACHE_LIMIT * 4);
    putState(st);
    inject(); renderPanel(); decorateAll();
    const n = before - st.dndLog.length;
    toastr?.success(`Removed ${n} roll${n === 1 ? '' : 's'} from the log`);
    return n;
}

let rollButtonsBound = false;
/** Delegated, so the buttons work in the panel and inside chat messages alike. */
function bindRollButtons() {
    if (rollButtonsBound) return;
    rollButtonsBound = true;
    document.addEventListener('click', (e) => {
        const one = e.target.closest?.('.ff5vst_rmroll');
        const all = e.target.closest?.('.ff5vst_rmall');
        if (!one && !all) return;
        e.preventDefault();
        e.stopPropagation();
        removeRolls(one ? [one.getAttribute('data-rm') || ''] : getState().dndLog.filter((r) => r.mismatch).map(rollId));
    });
}

function lastCommittableIndex() {
    const chat = getContext().chat || [];
    for (let i = chat.length - 1; i > 0; i--) if (isCommittable(chat[i], i)) return i;
    return -1;
}

function reextract(idx) {
    if (!Number.isInteger(idx) || idx < 0) { toastr?.info('No AI message to extract from'); return; }
    queueMessage(idx, { force: true });
}

/* ------------------------------------------------------------------ */
/* Edit dialogs: one labelled form for every add / edit action         */
/* ------------------------------------------------------------------ */

let activeForm = null;
function closeForm() { activeForm?._off?.(); activeForm?.remove(); activeForm = null; }

/**
 * Modal form. fields: { id, label, type: text | number | textarea | select, value, hint, placeholder, options: [{value, label}],
 *   min, max, step, required, readonly, maxlength, rows, list: [suggestions], showIf(values) }.
 * live(values) -> html shown under the fields (explains the current choice). `intro` and `hint` are trusted html (escape user data).
 * onSubmit(values) may return a string: it is shown as an error and the dialog stays open. Anything else saves and closes.
 * Enter saves (not inside a textarea), Esc cancels; clicking outside does NOT close, so typed text is never lost by a misclick.
 */
export function openForm({ title, intro = '', fields, submit = 'Save', live, onSubmit }) {
    closeForm();
    const uid = `ff5vstf_${Math.random().toString(36).slice(2, 8)}`;
    const control = (f) => {
        const id = `${uid}_${f.id}`;
        const v = f.value ?? '';
        const attr = `id="${id}" data-f="${f.id}"${f.readonly ? ' readonly' : ''}${f.maxlength ? ` maxlength="${f.maxlength}"` : ''}`;
        if (f.type === 'select') return `<select ${attr}>${f.options.map((o) => `<option value="${esc(o.value)}"${String(o.value) === String(v) ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;
        if (f.type === 'textarea') return `<textarea ${attr} rows="${f.rows || 3}" placeholder="${esc(f.placeholder || '')}">${esc(v)}</textarea>`;
        const kind = f.type === 'number' ? `type="number" inputmode="numeric" min="${f.min ?? ''}" max="${f.max ?? ''}" step="${f.step ?? 1}"` : 'type="text" autocomplete="off"';
        const list = f.list?.length ? ` list="${id}_l"` : '';
        return `<input ${attr} ${kind} value="${esc(v)}" placeholder="${esc(f.placeholder || '')}"${list}>${list ? `<datalist id="${id}_l">${f.list.map((x) => `<option value="${esc(x)}"></option>`).join('')}</datalist>` : ''}`;
    };
    const row = (f) => `<div class="ff5vst_field" data-row="${f.id}"><label for="${uid}_${f.id}">${esc(f.label)}</label>${control(f)}${f.hint ? `<div class="ff5vst_hint">${f.hint}</div>` : ''}<div class="ff5vst_err" data-err="${f.id}"></div></div>`;

    const root = document.createElement('div');
    root.id = 'ff5vst_modal';
    root.innerHTML = `<div class="ff5vst_modal_box" role="dialog" aria-modal="true" aria-label="${esc(title)}">
<div class="ff5vst_modal_head"><span>${esc(title)}</span><span class="ff5vst_close" data-close title="Cancel">✕</span></div>
<div class="ff5vst_modal_body">${intro ? `<div class="ff5vst_intro">${intro}</div>` : ''}${fields.map(row).join('')}<div class="ff5vst_live" hidden></div><div class="ff5vst_ferr" hidden></div></div>
<div class="ff5vst_modal_foot"><button class="ff5vst_btn_s" data-close>Cancel</button><button class="ff5vst_btn_p" data-save>${esc(submit)}</button></div></div>`;

    const el = (id) => root.querySelector(`[data-f="${id}"]`);
    const read = () => Object.fromEntries(fields.map((f) => {
        const raw = el(f.id).value;
        return [f.id, f.type === 'number' ? (raw.trim() === '' ? null : Number(raw)) : raw.trim()];
    }));
    const shown = (f, v) => !f.showIf || f.showIf(v);
    const refresh = () => {
        const v = read();
        for (const f of fields) root.querySelector(`[data-row="${f.id}"]`).hidden = !shown(f, v);
        const box = root.querySelector('.ff5vst_live');
        const html = live ? live(v) : '';
        box.hidden = !html;
        box.innerHTML = html || '';
    };
    const fail = (id, msg) => { root.querySelector(`[data-err="${id}"]`).textContent = msg; el(id).focus(); };
    const save = () => {
        const v = read();
        root.querySelectorAll('[data-err]').forEach((e) => { e.textContent = ''; });
        const fe = root.querySelector('.ff5vst_ferr');
        fe.hidden = true;
        for (const f of fields) {
            if (!shown(f, v)) continue;
            const x = v[f.id];
            if (f.required && (x === null || x === '')) return fail(f.id, 'Please fill this in.');
            if (f.type === 'number' && x !== null && (!Number.isInteger(x) || (f.min != null && x < f.min) || (f.max != null && x > f.max))) {
                return fail(f.id, `Enter a whole number${f.min != null && f.max != null ? ` from ${f.min} to ${f.max}` : ''}.`);
            }
        }
        const res = onSubmit(v);
        if (typeof res === 'string') { fe.textContent = res; fe.hidden = false; return; }
        closeForm();
    };

    root.addEventListener('click', (e) => {
        if (e.target.closest('[data-close]')) closeForm();
        else if (e.target.closest('[data-save]')) save();
    });
    root.addEventListener('input', refresh);
    root.addEventListener('change', refresh);
    root.addEventListener('keydown', (e) => {
        e.stopPropagation(); // keep SillyTavern's own shortcuts out of the form
        if (e.key === 'Enter' && !['TEXTAREA', 'BUTTON'].includes(e.target.tagName)) { e.preventDefault(); save(); }
    });
    // Esc works even after a click outside moved the focus away from the form
    const onEsc = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeForm(); } };
    document.addEventListener('keydown', onEsc, true);
    root._off = () => document.removeEventListener('keydown', onEsc, true);
    document.body.appendChild(root);
    activeForm = root;
    refresh();
    const first = fields.find((f) => !f.readonly && shown(f, read()));
    if (first) { const c = el(first.id); c.focus(); c.select?.(); }
    return root;
}

const AREA_HELP = {
    any: 'Any roll', social: 'Social: persuasion, deception, charm', combat: 'Combat: fighting, shooting', stealth: 'Stealth: sneaking, theft, locks',
    knowledge: 'Knowledge: lore, investigation, medicine', survival: 'Survival: tracking, foraging', craft: 'Craft: repair, cooking, building',
    magic: 'Magic: spells, rituals', physical: 'Physical: athletics, climbing',
};
const AREA_OPTIONS = ['any', ...DOMAINS.filter((d) => d !== 'any')].map((d) => ({ value: d, label: AREA_HELP[d] }));
const BONUS_OPTIONS = [[-2, '−2 (heavy penalty)'], [-1, '−1 (small penalty)'], [0, '0 (no effect on rolls)'], [1, '+1 (small bonus)'], [2, '+2 (big bonus)']].map(([value, label]) => ({ value, label }));
const NOTE_TAGS = {
    R: { name: 'Reminder', what: 'a rule, a knowledge limit or an out-of-character instruction the narrator must keep in mind', eg: 'Stacy does not know about the Eclipse Protocol.' },
    T: { name: 'Thread', what: 'a plot line, loose end or foreshadowing to pay off later', eg: 'Walmart trip tomorrow, Catherine must be home by 4 PM.' },
    D: { name: 'Debug', what: 'a logic check or oddity the narrator should verify', eg: 'Verify the bond cap check was applied this turn.' },
};

function dialogBond(k) {
    const b = getState().bonds[k];
    if (!b) return;
    openForm({
        title: `Edit bond: ${b.name} ⟷ you`,
        intro: 'The engine moves these numbers by itself. Use this only to correct a mistake.',
        fields: [
            { id: 'bond', label: 'Bond', type: 'number', min: -5, max: 20, required: true, value: b.bond, hint: '−5 hostile · 0 neutral · +20 devoted. Every 5th turn, 7 or more Sparks turn into +1 Bond.' },
            { id: 'sparks', label: 'Sparks', type: 'number', min: 0, max: 99, required: true, value: b.sparks, hint: 'Fondness points from kind moments. They convert to Bond (7 or more, on every 5th turn).' },
            { id: 'grudge', label: 'Grudge', type: 'number', min: 0, max: 99, required: true, value: b.grudge, hint: 'Resentment. Fades by 1 every 3 turns; at 5 or more it costs 1 Bond.' },
        ],
        live: (v) => (Number.isInteger(v.bond) ? `<b>${tierWord(v.bond)}</b> — ${gateFor(v.bond)}${diceOn() ? `. Rolls against them: ${dcModForBond(v.bond) ? `${sg(dcModForBond(v.bond))} to the target` : 'no shift'}` : ''}.` : ''),
        onSubmit: (v) => saveMutation((s) => {
            const x = s.bonds[k];
            if (!x) return;
            Object.assign(x, { bond: v.bond, sparks: v.sparks, grudge: v.grudge });
            hist(x, s.turn, 'manual', 'edited by you');
        }),
    });
}

const INV_INTRO = {
    items: 'Things you carry. Adding something you already have increases its amount. For money or ammo use the singular name (gold coin) and an amount.',
    titles: 'A title is a reputation you earned (Charmer, Dragon Slayer). It gives a bonus to dice rolls in its area.',
    skills: 'A skill is something your character is trained in. It gives a bonus to dice rolls in its area.',
    status: 'A temporary condition (Injured, Tired, Inspired). Remove it with ✕ when it ends. Use a negative bonus for penalties.',
};
const KIND_NAME = { items: 'item', titles: 'title', skills: 'skill', status: 'status' };

function dialogInv(kind, i = null) {
    const list = getState().inventory[kind];
    const cur = i == null ? null : list[i];
    if (!list || (i != null && !cur)) return;
    const isItem = kind === 'items';
    const fields = [{ id: 'name', label: isItem ? 'Item' : 'Name', type: 'text', required: true, value: cur?.name ?? '', placeholder: isItem ? 'e.g. gold coin, rope, iron sword' : kind === 'status' ? 'e.g. Injured' : 'e.g. Charmer' }];
    if (isItem) {
        fields.push({ id: 'qty', label: cur ? 'Amount you have now' : 'Amount to add', type: 'number', required: true, min: cur ? 0 : 1, max: MAX_QTY, value: cur ? qtyOf(cur) : 1, hint: cur ? 'Enter 0 to remove the item.' : 'Added to the stack if you already have it.' });
    } else if (diceOn()) {
        fields.push(
            { id: 'domain', label: 'Applies to', type: 'select', options: AREA_OPTIONS, value: cur?.domain ?? 'any', hint: 'The kind of dice roll this affects.' },
            { id: 'mod', label: 'Bonus to those rolls', type: 'select', options: BONUS_OPTIONS, value: cur ? cur.mod : (kind === 'status' ? -1 : 1), hint: 'Bonuses add up to at most +2, penalties to at most −2.' },
        );
    }
    const rankOn = kind === 'skills' && getState().settings.modules.levels === true;
    if (rankOn) fields.push({ id: 'rank', label: 'Skill rank', type: 'select', options: Array.from({ length: SKILL_RANK_MAX }, (_, k) => ({ value: k + 1, label: `${k + 1} · ${skillRankName(k + 1)}` })), value: cur ? skillRankOf(cur) : 1, hint: 'Normally earned by using the skill in rolls. Ranks 1–5 give +1 and ranks 6–10 give +2 (at most +2 in total). Changing the rank here resets the practice.' });
    openForm({
        title: `${cur ? 'Edit' : 'Add'} ${KIND_NAME[kind]}`,
        intro: INV_INTRO[kind],
        fields,
        submit: cur ? 'Save' : 'Add',
        onSubmit: (v) => {
            if (!isItem && list.some((e, j) => j !== i && norm(e.name) === norm(v.name))) return `You already have a ${KIND_NAME[kind]} called "${v.name}".`;
            saveMutation((s) => {
                const L = s.inventory[kind];
                if (isItem) {
                    if (cur) {
                        const e = L[i];
                        if (!e) return;
                        if (v.qty <= 0) { L.splice(i, 1); return; }
                        Object.assign(e, { name: parseItem(v.name, '').name || v.name, qty: v.qty, turn: s.turn, countable: e.countable || v.qty > 1 });
                        return;
                    }
                    const it = parseItem(v.name, v.qty);
                    const at = findItem(L, it.name);
                    if (at >= 0) Object.assign(L[at], { qty: Math.min(MAX_QTY, qtyOf(L[at]) + it.qty), countable: true, turn: s.turn });
                    else L.push({ name: it.name, qty: it.qty, countable: it.qty > 1, turn: s.turn });
                    return;
                }
                const entry = { name: v.name, domain: normDomain(v.domain ?? cur?.domain ?? 'any'), mod: v.mod != null ? parseMod(String(v.mod), 0) : (cur?.mod ?? 0), turn: s.turn };
                if (rankOn && v.rank != null) { // a rank chosen by hand: raising it also raises the bonus to match; lowering it is your explicit choice
                    const r = clamp(Number(v.rank) || 1, 1, SKILL_RANK_MAX);
                    const prev = cur ? skillRankOf(cur) : 0;
                    entry.rank = r;
                    entry.practice = cur && prev === r ? (Number(cur.practice) || 0) : 0;
                    if (r > prev && entry.mod > 0) entry.mod = Math.max(entry.mod, skillMod(r));
                }
                if (cur) { if (L[i]) Object.assign(L[i], entry); } else L.push(entry);
            });
        },
    });
}

function dialogNote(i = null) {
    const cur = i == null ? null : getState().gmNotebook[i];
    if (i != null && !cur) return;
    openForm({
        title: cur ? 'Edit GM note' : 'Add GM note',
        submit: cur ? 'Save' : 'Add note',
        intro: 'The narrator re-reads these notes every turn. Keep each one to a sentence or two. The notebook holds 20 notes; adding more drops the oldest automatic one.',
        fields: [
            { id: 'tag', label: 'Type', type: 'select', value: cur?.tag ?? 'T', options: Object.entries(NOTE_TAGS).map(([value, n]) => ({ value, label: `${value} — ${n.name}` })) },
            { id: 'text', label: 'Note', type: 'textarea', required: true, maxlength: 300, rows: 3, value: cur?.text ?? '', placeholder: 'One or two sentences' },
        ],
        live: (v) => (NOTE_TAGS[v.tag] ? `<b>${NOTE_TAGS[v.tag].name}</b>: ${NOTE_TAGS[v.tag].what}.<br><span class="ff5vst_muted">Example: ${esc(NOTE_TAGS[v.tag].eg)}</span>` : ''),
        onSubmit: (v) => {
            if (getState().gmNotebook.some((e, j) => j !== i && norm(e.text) === norm(v.text))) return 'A note with this text already exists.';
            saveMutation((s) => {
                if (cur) { const e = s.gmNotebook[i]; if (e) Object.assign(e, { tag: v.tag, text: v.text }); }
                else addNote(s, { tag: v.tag, text: v.text, turn: s.turn, manual: true }, [], () => {});
            });
        },
    });
}

function dialogLocation(k = null) {
    const s = getState();
    const cur = k ? s.npcLocations[k] : null;
    if (k && !cur) return;
    const known = [...new Set([...Object.values(s.bonds), ...Object.values(s.agendas), ...Object.values(s.npcLocations)].map((n) => n.name))];
    openForm({
        title: cur ? `Edit location: ${cur.name}` : 'Set NPC location',
        submit: cur ? 'Save' : 'Set location',
        intro: 'Where an NPC is right now. The narrator sees it in its ledger.',
        fields: [
            { id: 'npc', label: 'NPC', type: 'text', required: true, readonly: !!cur, value: cur?.name ?? '', list: known, placeholder: 'Pick a known NPC or type a name', hint: cur ? '' : 'Setting a location for an NPC who already has one replaces it.' },
            { id: 'place', label: 'Location', type: 'text', required: true, value: cur?.location ?? '', placeholder: 'e.g. Entrance Hall, market square' },
            { id: 'activity', label: 'Doing (optional)', type: 'text', value: cur?.activity ?? '', placeholder: 'e.g. polishing armor' },
        ],
        onSubmit: (v) => saveMutation((st) => { st.npcLocations[nk(v.npc)] = { name: v.npc, location: v.place.slice(0, 120), activity: v.activity.slice(0, 120) }; }),
    });
}

function dialogScene() {
    const p = getState().physics;
    openForm({
        title: p.updatedTurn ? 'Edit scene' : 'Describe scene',
        intro: 'The current scene as the narrator should treat it. It is remembered for 5 turns, or until the location changes.',
        fields: [
            { id: 'env', label: 'Surroundings', type: 'textarea', rows: 2, value: p.env, placeholder: 'Hazards, magic, weather…', hint: 'e.g. heavy rain, slippery floor, a faint magical hum.' },
            { id: 'layout', label: 'Who stands where', type: 'textarea', rows: 3, value: p.physics, placeholder: 'Positions, distances, what can see what…', hint: 'e.g. Daniel by the door, Ami 3 m away on the bed; the window is behind her.' },
        ],
        onSubmit: (v) => {
            if (!v.env && !v.layout) return 'Fill in at least one of the two fields.';
            saveMutation((s) => { s.physics = { env: v.env.slice(0, 300), physics: v.layout.slice(0, 300), updatedTurn: Math.max(1, s.turn), loc: s.location }; });
        },
    });
}

/* ------------------------------------------------------------------ */
/* Levels: panel section and dialogs                                   */
/* ------------------------------------------------------------------ */

const fmtN = (n) => Math.round(Number(n) || 0).toLocaleString('en-US');

/** ONE XP bar: combat (gold) and work (pink) are two parts of the same total; the tick marks how far work may fill it. */
function xpBar(p, need, workCap) {
    const total = Math.min(p.xp, need);
    const work = Math.min(p.activityXp, total);
    const fight = total - work;
    const pct = (n) => clamp((n / need) * 100, 0, 100);
    const tick = workCap > 0 && workCap < need ? `<b class="cap" style="left:${pct(workCap)}%"></b>` : '';
    return `<div class="ff5vst_brow"><span class="ff5vst_blabel xp">XP ${Math.floor(pct(total))}%</span><div class="ff5vst_btrack xpt" title="One XP bar. Gold = XP from fighting, pink = XP from work (the tick is the most work can ever give per level)."><i class="xp" style="width:${pct(fight)}%"></i><i class="work" style="width:${pct(work)}%"></i>${tick}</div></div>`;
}

/** The chip that shows what a disguised character appears as (the real level is on the row). */
const dzChip = (r) => (r.disguise ? ` <span class="ff5vst_muted" title="What others perceive. The real level is never changed.">🎭 appears as Lv ${r.disguise.level}${r.disguise.label ? ` (${esc(r.disguise.label)})` : ''}${r.disguise.hide ? ' · hidden from the narrator' : ''}</span>` : '');
/** Disguise / reveal buttons for a row (key 'player', or a party / foe key). */
const dzBtns = (key, r) => `<span class="ff5vst_x" data-act="dz-edit" data-k="${esc(key)}" title="Disguise: appear weaker or stronger than you are (the real level is never changed)">🎭</span>${r.disguise ? `<span class="ff5vst_x" data-act="dz-reveal" data-k="${esc(key)}" title="Reveal the true level (removes the disguise)">👁</span>` : ''}`;

const clipChars = (t, n) => { const x = String(t ?? ''); return x.length > n ? `${x.slice(0, n - 1).trim()}…` : x; };

/** Open threads, with buttons to settle or remove one by hand. Settled ones sit in a closed block (they only exist to stop a repeat). */
export function threadsBody(s, ed) {
    const open = openThreads(s);
    const done = (s.threads || []).filter((t) => t.status === 'resolved').slice(-THREAD_KEEP_RESOLVED).reverse();
    const row = (t) => `<li>${THREAD_ICON[t.kind] || '•'} <b>${esc(t.npc)}</b>: ${esc(t.text)} <span class="ff5vst_muted">t${t.turn}</span>${ed ? `<span class="ff5vst_x" data-act="thread-done" data-k="${esc(t.id)}" title="Mark as settled">✓</span><span class="ff5vst_x" data-act="thread-del" data-k="${esc(t.id)}" title="Remove">✕</span>` : ''}</li>`;
    const settled = done.length
        ? `<details class="ff5vst_keep ff5vst_settled" data-keep="threads:settled"${uiOpen.get('threads:settled') ? ' open' : ''}><summary>Settled (${done.length})</summary>${done.map((t) => `<div class="ff5vst_line">✓ <b>${esc(t.npc)}</b> — ${esc(clipChars(t.text, 60))}</div>`).join('')}${ed ? '<div class="ff5vst_ctrls"><button class="ff5vst_btn_s" data-act="thread-clear">Clear settled</button></div>' : ''}</details>`
        : '';
    return (open.length ? `<ul class="ff5vst_list">${open.map(row).join('')}</ul>` : NONE) + settled
        + (ed ? '<div class="ff5vst_ctrls"><button class="ff5vst_btn_s" data-act="thread-add">+ thread</button></div>' : '');
}

/** Everybody the tracker knows about, one row each, with what the other sections know about them. In-focus characters come first. */
export function castRows(s) {
    const people = knownNames(s);
    let reg = {};
    try { reg = regActive(s) ? regGet().entities : {}; } catch { reg = {}; }
    for (const n of Object.keys(reg)) if (!people.has(nk(n))) people.set(nk(n), n);
    const focus = focusKeys(s);
    const scene = sceneKeys(s);
    const thought = new Map();
    for (const t of s.thoughts || []) thought.set(nk(t.npc), t.text);
    const rows = [...people].map(([k, name]) => {
        const rk = regResolveName({ entities: reg }, name);
        const mine = s.levels?.party?.[k];
        const threads = openThreads(s).filter((t) => nk(t.npc) === k);
        return {
            key: k, name, inFocus: focus ? focus.has(k) : null, onScreen: scene ? scene.has(k) : null, party: !!mine, wound: mine && woundsOn(s) ? woundOf(mine) : 0,
            bond: s.bonds[k] || null, standing: s.npcInfo[k]?.standing || '', where: s.npcLocations[k] || null, agenda: s.agendas[k] || null,
            thought: thought.get(k) || '', threads: threads.length, threadList: threads.slice(0, 3), reg: rk ? reg[rk].fields : null,
        };
    });
    rows.sort((a, b) => (b.inFocus === true) - (a.inFocus === true) || b.party - a.party || a.name.localeCompare(b.name));
    return rows.slice(0, 40);
}

/** One collapsible card per character: name, tags and chips on top, the details underneath. Cards in the scene or the narrator's focus start open. */
/** Asks, then removes the character everywhere (tracker and registry) and ignores them from now on. */
function removeNpcAsked(key) {
    const name = knownNames(getState()).get(String(key)) || String(key);
    if (typeof confirm === 'function' && !confirm(`Remove "${name}" everywhere?\n\nTheir bond, plans, location, status, thoughts, threads and registry entry are deleted, and nothing reported about them is recorded again (Cast > Ignored lets you undo this).`)) return;
    saveMutation((s) => { npcRemove(s, name); });
    const reg = regGet();
    if (regResolveName(reg, name)) { regDeleteEntity(reg, regResolveName(reg, name)); regSave(reg); regInject(); }
    toastr?.info(`Removed ${name}. They are ignored from now on.`);
}

export function castBody(s) {
    const rows = castRows(s);
    const row = (icon, html, cls = '') => `<div class="ff5vst_castrow${cls}"><i>${icon}</i><span>${html}</span></div>`;
    const card = (r) => {
        const tier = r.bond ? tierWord(r.bond.bond) : 'none';
        const open = uiOpen.get(`cast:${r.key}`) ?? (r.onScreen === true || r.inFocus === true);
        const tags = [r.onScreen && '<span class="ff5vst_tag scene">in scene</span>', r.party && '<span class="ff5vst_tag">party</span>', r.inFocus && '<span class="ff5vst_tag focus" title="The narrator is told about this character right now">⭐</span>'].filter(Boolean).join('');
        const chips = [r.bond && `<span class="ff5vst_castchip ${tier}">${tier} ${sign(r.bond.bond)}${r.bond.grudge >= 3 ? ' ⚠' : ''}</span>`, r.threads && `<span class="ff5vst_castchip">🧵 ${r.threads}</span>`].filter(Boolean).join('');
        const reg = r.reg ? [r.reg.age && `${esc(r.reg.age)} y/o`, esc(r.reg.species || ''), r.reg.relationship_to_user && `to you: ${esc(r.reg.relationship_to_user)}`, r.reg.status && esc(r.reg.status)].filter(Boolean).join(', ') : '';
        const body = [
            r.where && row('📍', `${esc(r.where.location)}${r.where.activity ? ` — ${esc(r.where.activity)}` : ''}${r.where.turn ? ` <em>t${r.where.turn}</em>` : ''}`),
            r.agenda && !r.agenda.done && row('🎯', `${r.onScreen ? 'Plan on hold while in the scene' : 'Plan'}: ${esc(r.agenda.agenda)} (${r.agenda.step}/${r.agenda.max})`, r.onScreen ? ' hold' : ''),
            r.standing && row('💬', esc(r.standing)),
            r.thought && row('💭', esc(r.thought)),
            ...r.threadList.map((t) => row('🧵', `${THREAD_ICON[t.kind] || ''} ${esc(clipChars(t.text, 70))}`)),
            reg && row('🪪', reg),
        ].filter(Boolean).join('');
        return `<details class="ff5vst_castc ff5vst_keep ff5vst_tier_${tier}" data-keep="cast:${esc(r.key)}"${open ? ' open' : ''}><summary><b>${esc(r.name)}</b>${tags}<span class="ff5vst_castchips">${chips}${r.wound ? wpips(r.wound) : ''}</span></summary><div class="ff5vst_castbody">${body || '<span class="ff5vst_muted">nothing recorded yet</span>'}<div class="ff5vst_castfoot"><button class="ff5vst_btn_s" data-act="npc-merge-ask" data-k="${esc(r.key)}" title="This is the same character as another entry">Merge into…</button><button class="ff5vst_btn_s" data-act="npc-remove" data-k="${esc(r.key)}" title="Not a character, or not wanted: remove and ignore">Remove</button></div></div></details>`;
    };
    const ignoredList = Object.entries(s.ignored || {});
    const ignored = ignoredList.length ? `<div class="ff5vst_muted">Ignored (${ignoredList.length}): ${ignoredList.map(([k, i]) => `<span class="ff5vst_ign">${esc(i.name)}<span class="ff5vst_x" data-act="npc-unignore" data-k="${esc(k)}" title="Stop ignoring">↩</span></span>`).join(' ')}</div>` : '';
    const dupes = possibleDuplicates(s).map((d) => `<div class="ff5vst_dupe">⚠ <b>${esc(d.from)}</b> may be <b>${esc(d.into)}</b> <button class="ff5vst_btn_s" data-act="npc-merge" data-k="${esc(d.fromKey)}|${esc(d.intoKey)}">Merge ${esc(d.from)} into ${esc(d.into)}</button></div>`).join('');
    return `${dupes}<div class="ff5vst_ctrls"><button class="ff5vst_btn_s" data-act="cast-open">Expand all</button><button class="ff5vst_btn_s" data-act="cast-close">Collapse all</button></div>${rows.map(card).join('')}${ignored}<div class="ff5vst_muted">⭐ the narrator is told about them now · in scene = named in the last few messages</div>`;
}

const wpips = (w) => `<span class="ff5vst_wpips ff5vst_wp${w}">${'●'.repeat(w)}${'○'.repeat(WOUND_MAX - w)}</span> ${WOUND_NAMES[w]}`;

/** The fight card: who is in it, how hurt they are, the round, and the last combat rolls with what they cost. */
export function fightBody(s, ed) {
    const L = s.levels;
    if (!L) return NONE;
    const btns = (kind, key) => (ed ? `<span class="ff5vst_x" data-act="wound-dec" data-k="${kind}:${esc(key)}" title="One step better (saved as your edit)">🩹</span><span class="ff5vst_x" data-act="wound-inc" data-k="${kind}:${esc(key)}" title="One step worse (saved as your edit)">🩸</span>` : '');
    const row = (kind, key, rec, name, extra) => `<li><b>${esc(name)}</b> <span class="ff5vst_muted">${extra}</span> ${wpips(woundOf(rec))}${btns(kind, key)}</li>`;
    const rows = [row('player', 'player', L.player, 'You', `Lv ${L.player.level}`)];
    for (const [k, m] of Object.entries(L.party)) rows.push(row('ally', k, m, m.name, `Lv ${m.level}${m.away ? ' · away' : ''}`));
    const live = new Set(engagedFoes(s));
    for (const [k, f] of Object.entries(L.foes)) {
        if (f.unseen) continue;
        const fighting = live.has(f);
        if (f.named && (fighting || woundOf(f))) rows.push(row('foe', k, f, f.name, `Lv ${f.level}${f.defeated ? ' · defeated' : ''}${fighting ? ' · fighting' : ''}`));
        else if (!f.named && fighting) rows.push(`<li><b>${esc(f.name)}</b> <span class="ff5vst_muted">×${f.live} fighting · Lv ${f.level}</span></li>`);
    }
    const rolls = s.dndLog.filter((t) => normDomain(t.domain) === 'combat' && t.used !== false && s.turn - t.turn <= 2).slice(-5).reverse()
        .map((t) => `<div class="ff5vst_line"><span class="ff5vst_muted">t${t.turn}</span> <b>${esc(t.actor)}</b>: ${esc(t.action)} → ${esc(t.tier)}${t.hit ? ` <span class="ff5vst_hit">🩸 ${esc(t.hit.who)}: ${WOUND_NAMES[t.hit.from]} → ${WOUND_NAMES[t.hit.to]}</span>` : ''}</div>`).join('');
    const head = L.fight
        ? `Round ${s.turn - L.fight.startTurn + 1} <span class="ff5vst_muted">· fight since turn ${L.fight.startTurn}</span>`
        : `No fight right now <span class="ff5vst_muted">· wounds ease one step every ${levelCfg(s).woundHeal} quiet replies</span>`;
    return `<div class="ff5vst_card"><div class="ff5vst_ctitle">${head}</div><ul class="ff5vst_list">${rows.join('')}</ul></div><b>Last combat rolls</b>${rolls || NONE}`;
}

export function levelsBody(s, ed) {
    const L = s.levels;
    if (!L) return NONE;
    const p = L.player;
    const cfg = levelCfg(s);
    const need = needXp(p.level);
    const maxed = p.level >= LEVEL_MAX;
    const workCap = Math.floor(cfg.activityCap * need);
    let h = `<div class="ff5vst_card"><div class="ff5vst_ctitle">Lv ${p.level} <span class="ff5vst_muted">· ${esc(rankOf(p.level).name)}</span>${dzChip(p)}${ed ? ` ${editBtn('lvl-set')}${dzBtns('player', p)}` : ''}</div>`;
    h += maxed ? '<div class="ff5vst_muted ff5vst_cmeta">max level</div>' : xpBar(p, need, workCap);
    if (!maxed) {
        h += `<div class="ff5vst_muted ff5vst_cmeta">${fmtN(p.xp)} / ${fmtN(need)} XP — <span style="color:#f9e2af">fighting ${fmtN(p.xp - Math.min(p.activityXp, p.xp))}</span> + <span style="color:#f5c2e7">work ${fmtN(Math.min(p.activityXp, p.xp))}</span> (work can add at most ${fmtN(workCap)} per level) · pace ×${cfg.pace}${cfg.combatMult !== 1 ? ` · combat ×${cfg.combatMult}` : ''}${cfg.limiter ? '' : ' · <b style="color:#f9e2af">limiter OFF</b>'}</div>`;
    }
    if (ed) {
        h += '<div class="ff5vst_ctrls"><button class="ff5vst_btn_s" data-act="lvl-set" title="Set your level by hand (start a story at level 70, correct a mistake)">✎ Set level</button><button class="ff5vst_btn_s" data-act="dz-edit" data-k="player" title="Appear weaker or stronger than you are. The real level is never changed.">🎭 Disguise</button><button class="ff5vst_btn_s" data-act="lvl-sim" title="Try fights without writing to the chat: see what the dice would do">🧪 Fight simulator</button></div>';
        h += '<div class="ff5vst_ctrls"><span class="ff5vst_muted">Settings</span><button class="ff5vst_btn_s" data-act="lvl-cfg" title="XP pace, the cap on work XP, party share, LitRPG mode">⚙ Level</button><button class="ff5vst_btn_s" data-act="lvl-xp" title="Combat XP multipliers: how much more a stronger foe pays, boss and elite bonuses, the per-fight ceiling">⚔ Combat XP</button><button class="ff5vst_btn_s" data-act="lvl-table" title="Your own XP percentages by level difference">📈 XP by level</button><button class="ff5vst_btn_s" data-act="lvl-limits" title="The level-up limiter, kills counted per reply, repeat-kill payouts">🚦 Limits &amp; kills</button><button class="ff5vst_btn_s" data-act="lvl-rates" title="Payout for defeats, escapes, assists, work and quests">💰 Payout rates</button><button class="ff5vst_btn_s" data-act="lvl-skills" title="Skill practice and NPC growth rates">🎓 Skills &amp; growth</button></div>';
    }
    if (L.fight) h += `<div class="ff5vst_muted ff5vst_cmeta">⚔ Fight in progress since turn ${L.fight.startTurn}: kills are judged at Lv ${L.fight.level} (the level you had when it began).</div>`;
    h += '</div>';

    const party = Object.entries(L.party || {});
    const partyRows = party.map(([k, m]) => {
        const nd = needXp(m.level);
        const awayBtn = `<span class="ff5vst_x" data-act="party-away" data-k="${esc(k)}" title="${m.away ? 'Back in the fight' : 'Away: injured, resting or elsewhere (not in fights, earns no XP)'}">${m.away ? '▶' : '💤'}</span>`;
        return `<li${m.away ? ' style="opacity:.6"' : ''}><b>${esc(m.name)}</b> Lv ${m.level} <span class="ff5vst_muted">${esc(rankOf(m.level).name)} · ${m.level >= LEVEL_MAX ? 'max' : `${Math.floor((m.xp / nd) * 100)}% XP`}${m.away ? ' · away' : ''}</span>${dzChip(m)}${ed ? `${awayBtn}${dzBtns(k, m)}${editBtn('party-edit', `data-k="${esc(k)}"`)}${delBtn('party-del', `data-k="${esc(k)}"`)}` : ''}</li>`;
    }).join('');
    h += `<b>Party</b> <span class="ff5vst_muted">(allies fight beside you and level up too)</span>${partyRows ? `<ul class="ff5vst_list">${partyRows}</ul>` : NONE}`;
    if (ed) h += '<div class="ff5vst_ctrls"><button class="ff5vst_btn_s ff5vst_add" data-act="party-add" title="Add an ally to your party with a level">＋ Add party member</button></div>';

    const live = new Set(engagedFoes(s));
    const foes = Object.entries(L.foes).sort((a, b) => Number(!!b[1].manual) - Number(!!a[1].manual) || (b[1].lastTurn ?? 0) - (a[1].lastTurn ?? 0)).slice(0, ed ? 60 : 5);
    const cx = s.levelCodex || {};
    const rows = foes.map(([k, f]) => {
        const viaRule = f.manual && !!codexFor(cx, f.name, f.named)?.word;
        return `<li><b>${esc(f.name)}</b> Lv ${f.level} <span class="ff5vst_muted">${esc(rankOf(f.level).name)}${f.manual ? (viaRule ? ' · by rule' : ' ✎') : ''}${f.unseen ? ' · not met yet' : ''}${f.defeated ? ' · defeated' : ''}${f.grown ? ` · grew +${f.grown}` : ''}${live.has(f) ? ` · fighting ×${f.live}` : ''} · ${esc(powerWord(p.level, f.level))}</span>${dzChip(f)}${ed ? `${dzBtns(k, f)}${editBtn('foe-edit', `data-k="${esc(k)}"`)}${f.manual && !viaRule ? delBtn('foe-del', `data-k="${esc(k)}"`) : ''}` : ''}</li>`;
    }).join('');
    h += `<b>Foes &amp; NPC levels</b>${rows ? `<ul class="ff5vst_list">${rows}</ul>` : NONE}`;
    const odds = sideOdds(s);
    if (odds) h += `<div class="ff5vst_muted">Battle now: your side vs ${odds.foes} foe${odds.foes > 1 ? 's' : ''} — <b>${esc(odds.word)}</b></div>`;
    if (ed) {
        const rules = Object.entries(cx).filter(([, c]) => c.word);
        if (rules.length) h += `<b>Level rules</b> <span class="ff5vst_muted">(every unnamed foe with the word)</span><ul class="ff5vst_list">${rules.map(([k, c]) => `<li><b>${esc(c.name)}</b> → Lv ${c.lo}${c.hi > c.lo ? `–${c.hi}` : ''}${editBtn('rule-edit', `data-k="${esc(k)}"`)}${delBtn('rule-del', `data-k="${esc(k)}"`)}</li>`).join('')}</ul>`;
        h += '<div class="ff5vst_ctrls"><button class="ff5vst_btn_s ff5vst_add" data-act="foe-add" title="Give an NPC or monster a fixed level (or a rule for every foe of a kind), even before they appear">＋ Set NPC level / rule</button></div>';
    }

    if (ed) {
        const logRows = L.log.slice(-10).reverse().map((e) => `<div class="ff5vst_line"><span class="ff5vst_muted">t${e.turn}</span> ${esc(e.note)}${e.xp ? ` <b>+${e.xp}</b>` : ''}</div>`).join('');
        h += `<b>Recent XP</b>${logRows || NONE}`;
        const edits = Object.values(s.levelEdits || {}).sort((a, b) => a.atTurn - b.atTurn);
        if (edits.length) {
            h += `<b>Level edits</b><ul class="ff5vst_list">${edits.map((e) => `<li>t${e.atTurn}: ${esc(editText(e))}${delBtn('edit-del', `data-k="${esc(e.id)}"`)}</li>`).join('')}</ul><div class="ff5vst_muted">Removing an edit forgets it (a Rebuild will not reapply it); it does not change the current level.</div>`;
        }
    }
    return h;
}

const editText = (e) => {
    if (e.op === 'wound') return `${e.name || 'you'} → ${WOUND_NAMES[clamp(parseInt(e.step, 10) || 0, 0, WOUND_MAX)]}`;
    if (e.target && e.target !== 'player') {
        if (e.op === 'leave') return `${e.name} leaves the party`;
        if (e.op === 'away') return `${e.name} goes away`;
        if (e.op === 'back') return `${e.name} is back`;
        return `${e.op === 'join' ? 'add' : 'set'} ${e.name} Lv ${e.level}${e.xpPct ? ` +${e.xpPct}%` : ''}`;
    }
    return `set Lv ${e.level}${e.xpPct ? ` +${e.xpPct}%` : ''}`;
};

function dialogPlayerLevel({ first = false } = {}) {
    const st = getState();
    const cur = st.levels.player;
    const pctNow = cur.level >= LEVEL_MAX ? 0 : Math.floor((cur.xp / needXp(cur.level)) * 100);
    openForm({
        title: first ? 'Starting level' : 'Set your level',
        intro: first
            ? 'The level system is on. Pick the level your character starts at (1 for a fresh hero, 70 for a veteran). Past fights are not counted unless you run <b>Backfill chat</b>; XP from them would be added on top of this level.'
            : 'Sets your level by hand. XP keeps counting from here. This is also how you correct a mistake, so lowering a level is allowed here and nowhere else.',
        fields: [
            { id: 'level', label: 'Level (1–999)', type: 'number', required: true, min: LEVEL_MIN, max: LEVEL_MAX, value: cur.level, hint: 'Ranks: 1–10 weak · 11–30 trained · 31–55 veteran · 56–100 elite · 101–200 epic · 201–400 heroic · 401+ legendary / mythic.' },
            { id: 'pct', label: 'XP into this level (%)', type: 'number', min: 0, max: 99, value: pctNow, hint: '0 = the level was just reached.' },
        ],
        submit: 'Set level',
        live: (v) => {
            if (!Number.isInteger(v.level) || v.level < LEVEL_MIN || v.level > LEVEL_MAX) return '';
            const warn = v.level < cur.level ? `<div style="color:#f9e2af">⚠ This lowers your level from ${cur.level}.</div>` : '';
            return `<b>Lv ${v.level} · ${esc(rankOf(v.level).name)}</b><br><span class="ff5vst_muted">${fmtN(needXp(v.level))} XP to the next level · ≈ ${fightsPerLevel(v.level).toFixed(1)} equal-level fights</span>${warn}`;
        },
        onSubmit: (v) => {
            if (v.level < cur.level && !confirm(`Lower your level from ${cur.level} to ${v.level}?`)) return 'Not saved: lowering a level needs your confirmation.';
            saveMutation((s) => {
                const id = `e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
                const e = { id, atTurn: s.turn, target: 'player', op: 'set', level: v.level, xpPct: v.pct || 0 };
                s.levelEdits[id] = e;
                applyLevelEdit(s, e, s.turn); // live now; the side store replays it after rollbacks and rebuilds
            });
        },
    });
}

function dialogParty(k = null) {
    const st = getState();
    const cur = k ? st.levels.party[k] : null;
    if (k && !cur) return;
    const names = [...Object.values(st.levels.foes).map((f) => f.name), ...Object.values(st.levels.alumni).map((a) => a.name)];
    openForm({
        title: cur ? `Set level: ${cur.name}` : 'Add party member',
        intro: 'Party members fight beside you: the narrator is told to show them fighting at their level, they ease your combat rolls, and they earn their own XP and levels. A party is at most 6 members. A story can also add or remove members by itself.',
        fields: [
            { id: 'name', label: 'Name', type: 'text', required: true, readonly: !!cur, value: cur?.name ?? '', list: names, maxlength: 60, placeholder: 'e.g. Diana Noru' },
            { id: 'level', label: 'Level (1–999)', type: 'number', required: true, min: LEVEL_MIN, max: LEVEL_MAX, value: cur?.level ?? st.levels.player.level, hint: 'Ranks: 1–10 weak · 11–30 trained · 31–55 veteran · 56–100 elite · 101–200 epic · 201–400 heroic · 401+ legendary / mythic.' },
            { id: 'pct', label: 'XP into this level (%)', type: 'number', min: 0, max: 99, value: cur && cur.level < LEVEL_MAX ? Math.floor((cur.xp / needXp(cur.level)) * 100) : 0 },
        ],
        submit: cur ? 'Save' : 'Add to party',
        live: (v) => (Number.isInteger(v.level) && v.level >= LEVEL_MIN && v.level <= LEVEL_MAX
            ? `<b>Lv ${v.level} · ${esc(rankOf(v.level).name)}</b> <span class="ff5vst_muted">· ${esc(powerWord(st.levels.player.level, v.level))} next to you</span>` : ''),
        onSubmit: (v) => {
            if (!cur && Object.keys(st.levels.party).length >= PARTY_MAX && !st.levels.party[nk(v.name)]) return `The party is full (max ${PARTY_MAX}).`;
            if (cur && v.level < cur.level && !confirm(`Lower ${cur.name}'s level from ${cur.level} to ${v.level}?`)) return 'Not saved: lowering a level needs your confirmation.';
            saveMutation((s) => {
                const id = `e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
                const e = { id, atTurn: s.turn, target: nk(v.name), op: cur ? 'set' : 'join', name: v.name, level: v.level, xpPct: v.pct || 0 };
                s.levelEdits[id] = e;
                applyLevelEdit(s, e, s.turn);
            });
        },
    });
}

function dialogFoe(k = null, ruleKey = null) {
    const st = getState();
    const cur = k ? st.levels.foes[k] : null;
    if (k && !cur) return;
    const rule = ruleKey ? st.levelCodex[ruleKey] : null;
    if (ruleKey && !rule) return;
    const found = rule || (cur ? codexFor(st.levelCodex, cur.name, cur.named) : null);
    const entry = found && (rule || !found.word) ? found : null; // a rule is edited only from the rules list; a foe row edits its own exact entry
    const editing = !!(cur || rule);
    const names = Object.values(st.levels.foes).map((f) => f.name);
    openForm({
        title: rule ? `Level rule: ${rule.name}` : cur ? `Set level: ${cur.name}` : 'Set NPC level',
        intro: 'Gives an NPC or monster a fixed level. It always beats the level the engine would pick, applies whenever the name appears (including past fights), and works before they appear in the story. A named foe that was already defeated never pays again. A <b>rule</b> sets the level of every unnamed foe whose name contains a word (all "goblin" kinds); named characters are never touched by a rule.',
        fields: [
            { id: 'name', label: 'Name or word', type: 'text', required: true, readonly: editing, value: rule?.name ?? cur?.name ?? '', list: names, placeholder: 'e.g. Archmage Vael, or a kind: goblin', hint: 'An exact name, or one word for a rule.' },
            { id: 'scope', label: 'Applies to', type: 'select', options: [{ value: 'exact', label: 'this exact name (and its plural)' }, { value: 'word', label: 'a rule: every unnamed foe whose name contains this word' }], value: rule || entry?.word ? 'word' : 'exact' },
            { id: 'level', label: 'Level (1–999)', type: 'number', required: true, min: LEVEL_MIN, max: LEVEL_MAX, value: entry ? entry.lo : (cur?.level ?? 50) },
            { id: 'max', label: 'Max level (optional, makes a range)', type: 'number', min: LEVEL_MIN, max: LEVEL_MAX, value: entry && entry.hi > entry.lo ? entry.hi : '', hint: 'Leave empty for one exact level. With a range, each name gets a stable level inside it (a rule: each kind of foe).' },
        ],
        submit: editing ? 'Save' : 'Add',
        live: (v) => (Number.isInteger(v.level) && v.level >= LEVEL_MIN && v.level <= LEVEL_MAX
            ? `<b>Lv ${v.level} · ${esc(rankOf(v.level).name)}</b> <span class="ff5vst_muted">· ${esc(powerWord(st.levels.player.level, v.level))} next to you</span>` : ''),
        onSubmit: (v) => {
            if (v.max != null && v.max < v.level) return 'The max level must not be below the level.';
            const word = v.scope === 'word';
            if (word && norm(v.name).split(' ').length !== 1) return 'A rule needs a single word (for example "goblin").';
            saveMutation((s) => {
                const exact = cur ? codexKeyFor(s.levelCodex, cur.name, cur.named) : null;
                const key = ruleKey || (word ? nk(itemKey(v.name)) : (exact && !s.levelCodex[exact]?.word ? exact : nk(v.name)));
                s.levelCodex[key] = { name: v.name, lo: v.level, hi: v.max && v.max > v.level ? v.max : v.level, ...(word ? { word: true } : {}) };
                syncCodex(s, s.levelCodex);
            });
        },
    });
}

function dialogLevelSettings() {
    const st = getState();
    const cfg = levelCfg(st);
    const PACES = [[0.5, '×0.5 slow'], [1, '×1 normal'], [2, '×2 fast'], [4, '×4 very fast']].map(([value, label]) => ({ value, label }));
    openForm({
        title: 'Level settings (this chat)',
        intro: 'Pace multiplies all XP. Work (labor, crafting, training) fills the SAME XP bar as fighting, but can only supply this share of one level. Quest completion pays XP only if you set a rate (💰 Payout rates). Saving here makes this chat ignore the global defaults for these settings. Combat multipliers are under ⚔ Combat XP.',
        fields: [
            { id: 'pace', label: 'XP pace', type: 'select', options: PACES.some((o) => o.value === cfg.pace) ? PACES : [...PACES, { value: cfg.pace, label: `×${cfg.pace} (custom)` }], value: cfg.pace },
            { id: 'cap', label: 'Most of one level that work can supply (%)', type: 'number', required: true, min: 0, max: 20, value: Math.round(cfg.activityCap * 100), hint: 'Default 5. At 0, only fighting gives XP.' },
            { id: 'share', label: 'Party XP share (%)', type: 'number', required: true, min: 0, max: 100, value: Math.round(cfg.partyShare * 100), hint: 'What an ally earns, as a share of the same fight at their own level. Default 60. At 0, allies do not level.' },
            { id: 'dom', label: 'The level gap also affects', type: 'select', options: [{ value: 'combat', label: 'combat checks only' }, { value: 'wide', label: 'combat, stealth and physical checks' }], value: cfg.levelDomains, hint: 'Wide: sneaking past or grappling a much stronger foe gets harder and a much weaker one easier (−3 to +4, never automatic, no allies or crowding).' },
            { id: 'lit', label: 'LitRPG mode', type: 'select', options: [{ value: 'off', label: 'off: the narrator never states levels or XP' }, { value: 'on', label: 'on: the narrator may mention levels and XP' }], value: cfg.numbersInProse ? 'on' : 'off', hint: 'Dice, targets and rolls are never shown either way.' },
            { id: 'wounds', label: 'Wounds', type: 'select', options: [{ value: 'on', label: 'on: fights leave Hurt / Wounded / Critical / Down' }, { value: 'off', label: 'off: no injury tracking' }], value: cfg.wounds ? 'on' : 'off', hint: 'A lost combat check hurts you or your ally, a won one hurts the foe (named foes only). Wounded and worse cost a roll penalty in combat and physical checks.' },
            { id: 'heal', label: 'Quiet replies per healed step', type: 'number', required: true, min: 1, max: 200, value: cfg.woundHeal, hint: 'Out of a fight, each hurt character eases one step after this many replies. Treatment shown in the story heals one step at once.' },
        ],
        onSubmit: (v) => {
            saveMutation((s) => { s.settings.levels = { ...(s.settings.levels || {}), pace: Number(v.pace) || 1, activityCap: clamp(v.cap, 0, 20) / 100, partyShare: clamp(v.share, 0, 100) / 100, numbersInProse: v.lit === 'on', levelDomains: v.dom === 'wide' ? 'wide' : 'combat', wounds: v.wounds !== 'off', woundHeal: clamp(v.heal, 1, 200) }; });
        },
    });
}

/** Combat XP multipliers with a live preview of what they pay. */
function dialogCombatXp() {
    const st = getState();
    const cfg = levelCfg(st);
    const P = st.levels.player.level;
    // a stored value that is not one of the shortcut options is kept, and shown as a custom choice (saving never silently resets it)
    const withCur = (pairs, cur, fmt) => (pairs.some(([v]) => Math.abs(v - cur) < 1e-9) ? pairs : [...pairs, [cur, `${fmt(cur)} (custom)`]].sort((a, c) => a[0] - c[0]));
    const fx = (x) => `×${x}`;
    const fp = (x) => `${Math.round(x * 100)}%`;
    const opts = (pairs) => pairs.map(([value, label]) => ({ value, label }));
    const COMBAT = [[0.5, '×0.5'], [1, '×1 (normal)'], [1.5, '×1.5'], [2, '×2'], [3, '×3'], [5, '×5']];
    const POWER = [[0, 'flat: a stronger foe pays no extra'], [0.8, 'gentle'], [1.2, 'normal (default)'], [1.6, 'steep'], [2, 'very steep']];
    const MAXB = [[2, '×2'], [3, '×3'], [5, '×5'], [10, '×10 (default)'], [20, '×20'], [50, '×50']];
    const CAP = [[0.25, '25% of a level'], [0.5, '50%'], [0.75, '75% (default)'], [1, '100%: one big fight can pay a whole level']];
    const MINION = [[0.1, '×0.1'], [0.25, '×0.25 (default)'], [0.5, '×0.5'], [1, '×1']];
    const ELITE = [[1.5, '×1.5'], [2.5, '×2.5 (default)'], [4, '×4'], [6, '×6']];
    const BOSS = [[3, '×3'], [5, '×5 (default)'], [8, '×8'], [12, '×12'], [20, '×20']];
    const PRESETS = [{ value: 'custom', label: 'custom: use the choices below' }, ...Object.entries(LEVEL_PRESETS).map(([value, p]) => ({ value, label: p.label }))];
    const effective = (v) => {
        const p = v.preset && v.preset !== 'custom' ? LEVEL_PRESETS[v.preset] : null;
        return { ...cfg, combatMult: Number(p?.combatMult ?? v.cm), gapPower: Number(p?.gapPower ?? v.gp), gapMax: Number(p?.gapMax ?? v.gm), encounterCap: Number(p?.encounterCap ?? v.cap), limiter: p && 'limiter' in p ? p.limiter : cfg.limiter };
    };
    openForm({
        title: '⚔ Combat XP',
        intro: 'How much a fight pays. A foe <b>stronger</b> than you pays more the bigger the gap (up to the maximum you pick); a foe <b>weaker</b> than you always pays less, and a trivial one nothing, so farming weak foes is never the best XP. Allies use the same settings at their own level. The table shows what ONE standard kill pays you at your level.',
        fields: [
            { id: 'preset', label: 'Preset', type: 'select', options: PRESETS, value: 'custom', hint: 'A preset replaces every choice below (and the work cap) when you save.' },
            { id: 'cm', label: 'Combat XP multiplier', type: 'select', options: opts(withCur(COMBAT, cfg.combatMult, fx)), value: cfg.combatMult, hint: 'Multiplies combat XP only. Pace (Level settings) multiplies everything.' },
            { id: 'gp', label: 'Stronger-foe bonus: how steeply it grows with the gap', type: 'select', options: opts(withCur(POWER, cfg.gapPower, String)), value: cfg.gapPower },
            { id: 'gm', label: 'Stronger-foe bonus: maximum', type: 'select', options: opts(withCur(MAXB, cfg.gapMax, fx)), value: cfg.gapMax },
            { id: 'cap', label: 'Most one fight can pay', type: 'select', options: opts(withCur(CAP, cfg.encounterCap, fp)), value: cfg.encounterCap, hint: 'The ceiling that stops a single fight from skipping levels. At most one level-up happens per turn whatever you pick.' },
            { id: 'mn', label: 'Minion payout', type: 'select', options: opts(withCur(MINION, cfg.roleMult.minion, fx)), value: cfg.roleMult.minion },
            { id: 'el', label: 'Elite payout', type: 'select', options: opts(withCur(ELITE, cfg.roleMult.elite, fx)), value: cfg.roleMult.elite },
            { id: 'bs', label: 'Boss payout', type: 'select', options: opts(withCur(BOSS, cfg.roleMult.boss, fx)), value: cfg.roleMult.boss },
        ],
        submit: 'Save',
        live: (v) => {
            const e = effective(v);
            const rows = payoutCurve(P, e).map((r) => `<div class="ff5vst_line">Foe Lv ${r.foeLevel} <span class="ff5vst_muted">(${r.foeLevel < P ? 'weaker' : r.foeLevel === P ? 'equal' : `${(r.foeLevel / P).toFixed(1)}× you`})</span>: ×${r.gap.toFixed(2)} → <b>${fmtN(r.xp)} XP</b> <span class="ff5vst_muted">(${(r.share * 100).toFixed(0)}% of a level${r.capped ? `, held back from ${fmtN(r.nominal)} by the ceiling` : ''})</span></div>`).join('');
            return `${e.xpMode === 'table' ? '<div class="ff5vst_muted">Your own XP table is in use (📈 XP by level): steepness and maximum are not used.</div>' : ''}<b>One standard kill, you at Lv ${P}</b>${rows}${e.limiter ? '' : '<div class="ff5vst_muted">The limiter is OFF: no ceiling.</div>'}`;
        },
        onSubmit: (v) => {
            saveMutation((s) => {
                const p = v.preset && v.preset !== 'custom' ? LEVEL_PRESETS[v.preset] : null;
                const next = p
                    ? Object.fromEntries(Object.entries(p).filter(([k]) => k !== 'label'))
                    : { combatMult: Number(v.cm), gapPower: Number(v.gp), gapMax: Number(v.gm), encounterCap: Number(v.cap), minionMult: Number(v.mn), eliteMult: Number(v.el), bossMult: Number(v.bs) };
                s.settings.levels = { ...(s.settings.levels || {}), ...next };
            });
        },
    });
}

/** XP by level difference: your own percentages. */
function dialogXpTable() {
    const st = getState();
    const cfg = levelCfg(st);
    const P = st.levels.player.level;
    const fields = [{ id: 'mode', label: 'How XP depends on the level difference', type: 'select', options: [{ value: 'curve', label: 'the curve (steepness and maximum from ⚔ Combat XP)' }, { value: 'table', label: 'my own table (the rows below)' }, { value: 'reset', label: 'reset my table and go back to the curve' }], value: cfg.xpMode, hint: 'Each row is a percentage of what a foe of your level pays (100 = the same). Between rows the payout is smoothed. Any value is allowed; the preview warns when a choice makes farming weak foes worthwhile.' }];
    XP_ANCHORS.forEach((r, i) => fields.push({ id: `r${i}`, label: `${r === 1 ? 'a foe of your level' : `a foe ${r}× your level`} (≈ Lv ${Math.max(1, Math.round(r * (P + 5) - 5))} for you): %`, type: 'number', required: true, min: 0, max: 100000, value: Math.round(cfg.xpTable[i] * 100) }));
    openForm({
        title: '📈 XP by level difference',
        intro: 'What one kill pays depends on how strong the foe is compared with you. The default is a curve; here you can set your own percentage for each step instead. The ceilings from 🚦 Limits &amp; kills still apply while the limiter is on, and the preview shows both numbers.',
        fields,
        submit: 'Save',
        live: (v) => {
            const vals = XP_ANCHORS.map((_, i) => v[`r${i}`]);
            if (!vals.every((n) => Number.isInteger(n) && n >= 0)) return '';
            const e = { ...cfg, xpMode: v.mode === 'table' ? 'table' : 'curve', xpTable: vals.map((n) => n / 100) };
            const rows = payoutCurve(P, e).map((r) => `<div class="ff5vst_line">Foe Lv ${r.foeLevel} <span class="ff5vst_muted">(${r.foeLevel < P ? 'weaker' : r.foeLevel === P ? 'equal' : `${(r.foeLevel / P).toFixed(1)}× you`})</span>: ×${r.gap.toFixed(2)} → <b>${fmtN(r.xp)} XP</b> <span class="ff5vst_muted">(${(r.share * 100).toFixed(0)}% of a level${r.capped ? `, held back from ${fmtN(r.nominal)} by the ceiling` : ''})</span></div>`).join('');
            const warn = v.mode === 'table' ? tableWarnings(vals).map((w) => `<div style="color:#f9e2af">⚠ ${esc(w)}</div>`).join('') : '';
            return `<b>One standard kill, you at Lv ${P}${v.mode === 'table' ? '' : ' (the curve; the table is not used)'}</b>${rows}${warn}`;
        },
        onSubmit: (v) => {
            const table = XP_ANCHORS.map((_, i) => v[`r${i}`]);
            saveMutation((s) => { s.settings.levels = { ...(s.settings.levels || {}), xpMode: v.mode === 'table' ? 'table' : 'curve', xpTable: v.mode === 'reset' ? null : table }; });
        },
    });
}

/** The level-up limiter, kills counted per reply, repeat-kill payouts. */
function dialogLimits() {
    const st = getState();
    const cfg = levelCfg(st);
    const onOff = (a, c) => [{ value: 'on', label: a }, { value: 'off', label: c }];
    const fields = [
        { id: 'lim', label: 'Level-up limiter', type: 'select', options: onOff('on: one level-up per reply, with ceilings (default)', 'off: no limit, a kill can give several levels'), value: cfg.limiter ? 'on' : 'off' },
        { id: 'turn', label: 'Most one reply can pay, % of a level (0 = the per-fight ceiling + 10%)', type: 'number', required: true, min: 0, max: 100000, value: Math.round(Number(st.settings.levels?.turnCapPct) || 0), hint: 'Only used while the limiter is on. The per-fight ceiling is in ⚔ Combat XP.' },
        { id: 'kills', label: 'Kills counted per reply (1–500)', type: 'number', required: true, min: 1, max: 500, value: cfg.maxKills, hint: 'Foes beyond this in one reply are not counted; the status line says how many were dropped.' },
        { id: 'dif', label: 'Repeat-kill payouts inside one fight', type: 'select', options: onOff('apply (the table below)', 'off: every kill in the same fight pays in full'), value: cfg.decayInFight ? 'on' : 'off', hint: 'Kills of an earlier fight still count against you, so farming across fights is not opened.' },
        { id: 'win', label: 'Turns a kill is remembered (1–200)', type: 'number', required: true, min: 1, max: 200, value: cfg.decayWindow },
    ];
    for (let i = 0; i < 6; i++) fields.push({ id: `d${i}`, label: `Kill ${i + 1}${i === 5 ? ' and later' : ''} of the same kind pays (%)`, type: 'number', required: true, min: 0, max: 1000, value: Math.round(cfg.decay[i] * 100) });
    openForm({
        title: '🚦 Limits & kills',
        intro: 'The limiter is a safety net, because XP comes from a count the AI reports. <b>On</b> (default): at most one level-up per reply, and a fight or a reply pays only up to the ceilings. <b>Off</b>: no limit at all, so one reply can give many levels (a mass battle, a huge boss). A made-up "a hundred goblins" would then be paid in full, so switch it off on purpose and watch the first replies. Levels never go down by themselves; only <i>Set level</i> lowers one.',
        fields,
        submit: 'Save',
        live: (v) => {
            const ok = [v.kills, v.win, v.turn, ...[0, 1, 2, 3, 4, 5].map((i) => v[`d${i}`])].every((n) => Number.isInteger(n));
            if (!ok) return '';
            const c2 = { ...cfg, maxKills: clamp(v.kills, 1, 500), decayInFight: v.dif === 'on', decay: [0, 1, 2, 3, 4, 5].map((i) => clamp(v[`d${i}`], 0, 1000) / 100) };
            const line = [1, 3, 6, 25, 100].map((n) => `${n} → <b>${killUnits(n, c2).toFixed(2).replace(/\.?0+$/, '')}</b>`).join(' · ');
            return `<b>Foes of one kind in a reply → equal-level kills paid</b><div class="ff5vst_line">${line}</div><div class="ff5vst_muted">${v.lim === 'on' ? 'The ceilings still cap one fight and one reply.' : 'The limiter is OFF: nothing caps the total.'}</div>`;
        },
        onSubmit: (v) => {
            saveMutation((s) => { s.settings.levels = { ...(s.settings.levels || {}), limiter: v.lim === 'on', turnCapPct: v.turn, maxKills: v.kills, decayInFight: v.dif === 'on', decayWindow: v.win, decay: [0, 1, 2, 3, 4, 5].map((i) => v[`d${i}`]) }; });
        },
    });
}

/** Payout for outcomes, participation, work and quests. */
function dialogRates() {
    const st = getState();
    const cfg = levelCfg(st);
    const P = st.levels.player.level;
    const num = (id, label, min, max, value, hint) => ({ id, label, type: 'number', required: true, min, max, value, ...(hint ? { hint } : {}) });
    openForm({
        title: '💰 Payout rates',
        intro: 'Percentages of what a standard kill pays (or of a level, for work and quests). Defaults: defeat 100, escape 15, you fought 100, you helped 50, you only watched 0.',
        fields: [
            num('def', 'A defeat pays (%)', 0, 10000, Math.round(cfg.outcomeMult.defeated * 100)),
            num('esc', 'Escaping pays (%)', 0, 10000, Math.round(cfg.outcomeMult.escaped * 100)),
            num('main', 'You fought it yourself (%)', 0, 10000, Math.round(cfg.partMult.main * 100)),
            num('asst', 'Your allies did most of the work (%)', 0, 10000, Math.round(cfg.partMult.assist * 100)),
            num('by', 'You only watched (%)', 0, 10000, Math.round(cfg.partMult.bystander * 100)),
            num('wu', 'One work activity pays (‰ of a level)', 0, 1000, Math.round(cfg.activityUnit * 1000), 'Default 5 = 0.5% of a level. Work is also limited by its cap per level (⚙ Level).'),
            num('apt', 'Work activities counted per reply (0–50)', 0, 50, cfg.activitiesPerTurn),
            num('qm', 'Completing a MAIN quest pays (% of a level)', 0, 10000, Math.round(cfg.questMain * 100), 'Default 0: quests pay nothing. A quest pays once, and only if it was already active in an earlier reply.'),
            num('qs', 'Completing a SIDE quest pays (% of a level)', 0, 10000, Math.round(cfg.questSide * 100)),
        ],
        submit: 'Save',
        live: (v) => {
            if (![v.def, v.esc, v.main, v.asst, v.by, v.wu, v.qm, v.qs].every((n) => Number.isInteger(n))) return '';
            const one = baseXp(P);
            const need = needXp(P);
            return `<b>At your Lv ${P}</b><div class="ff5vst_line">an equal-level kill you fought: <b>${fmtN(one * v.def / 100 * v.main / 100)}</b> XP · escaping: ${fmtN(one * v.esc / 100 * v.main / 100)} · helped: ${fmtN(one * v.def / 100 * v.asst / 100)}</div><div class="ff5vst_line">one work activity: ${fmtN(need * v.wu / 1000)} · main quest: ${fmtN(need * v.qm / 100)} · side quest: ${fmtN(need * v.qs / 100)}</div>`;
        },
        onSubmit: (v) => {
            saveMutation((s) => { s.settings.levels = { ...(s.settings.levels || {}), defeatedPct: v.def, escapedPct: v.esc, mainPct: v.main, assistPct: v.asst, bystanderPct: v.by, activityUnitPct: v.wu / 10, activitiesPerTurn: v.apt, questMainPct: v.qm, questSidePct: v.qs }; });
        },
    });
}

/** Skill practice and NPC growth. */
function dialogSkillGrowth() {
    const st = getState();
    const cfg = levelCfg(st);
    const num = (id, label, min, max, value, hint) => ({ id, label, type: 'number', required: true, min, max, value, ...(hint ? { hint } : {}) });
    openForm({
        title: '🎓 Skills & growth',
        intro: 'How fast skills improve with use, and how fast named foes grow. A skill is trained only by successful, used rolls of yours in its own domain.',
        fields: [
            num('sp', 'Practice per success', 0, 20, cfg.skillPts),
            num('sc', 'Practice per critical success', 0, 20, cfg.skillCritPts),
            num('st', 'Most practice per skill per reply', 0, 100, cfg.skillTurnCap),
            num('sn', 'Practice needed per rank (× the rank)', 1, 100, cfg.skillNeedMult, 'Default 4: rank 1 to 2 needs 4, rank 2 to 3 needs 8, and so on.'),
            num('sd', 'Task difficulty that stops teaching (base + rank)', 0, 15, cfg.skillDcBase, 'Default 3: a task must be at least 3 + the rank hard. Moderate (8) then trains up to rank 5; hard (13) up to rank 10.'),
            num('gt', 'Foe growth by training (% of its level)', 0, 1000, Math.round(cfg.grow.training * 100)),
            num('gb', 'Foe growth by a hard fight (%)', 0, 1000, Math.round(cfg.grow.battle * 100)),
            num('gp', 'Foe growth by a power-up (%)', 0, 1000, Math.round(cfg.grow.power_up * 100)),
            num('gc', 'Turns between two growth events of one foe', 0, 500, cfg.growCooldown),
            num('gm', 'A foe may grow up to this % of the level it was first met at', 100, 10000, Math.round(cfg.growMaxRatio * 100)),
        ],
        submit: 'Save',
        live: (v) => {
            if (![v.sn, v.sd, v.gm].every((n) => Number.isInteger(n))) return '';
            const top = clamp(8 - v.sd, 0, SKILL_RANK_MAX);
            return `<div class="ff5vst_line">Rank 1 → 2 needs <b>${skillNeed(1, v.sn)}</b> practice, rank 5 → 6 needs <b>${skillNeed(5, v.sn)}</b>. A moderate task trains up to rank <b>${top}</b>.</div>`;
        },
        onSubmit: (v) => {
            saveMutation((s) => { s.settings.levels = { ...(s.settings.levels || {}), skillPts: v.sp, skillCritPts: v.sc, skillTurnCap: v.st, skillNeedMult: v.sn, skillDcBase: v.sd, growTrainingPct: v.gt, growBattlePct: v.gb, growPowerUpPct: v.gp, growCooldown: v.gc, growMaxPct: v.gm }; });
        },
    });
}

/** The impostor: appear weaker or stronger than you are. The real level is never changed. */
function dialogDisguise(key) {
    const st = getState();
    const rec = key === 'player' ? st.levels.player : (st.levels.party[key] || st.levels.foes[key]);
    if (!rec) return;
    const who = key === 'player' ? 'You' : rec.name;
    const cur = st.levelDisguise?.[key] || null;
    openForm({
        title: `🎭 Disguise: ${who}`,
        intro: `The real level (Lv ${rec.level}) is never changed: dice, XP and automatic wins always use it. This changes only what the narrator and the other characters are told. <b>The narrator knows the truth</b> (default): it is marked SECRET and the narrator plays the cover. <b>Only the apparent level</b>: the narrator cannot leak what it does not know, but it cannot plan the reveal either, and the dice results still show the real strength.`,
        fields: [
            { id: 'level', label: 'Apparent level (1–999)', type: 'number', required: true, min: LEVEL_MIN, max: LEVEL_MAX, value: cur?.level ?? 1 },
            { id: 'label', label: 'Cover (optional)', type: 'text', maxlength: 60, value: cur?.label ?? '', placeholder: 'a farmer, a retired clerk, a street urchin' },
            { id: 'mode', label: 'The narrator', type: 'select', options: [{ value: 'secret', label: 'knows the truth (marked SECRET) and plays the cover' }, { value: 'hide', label: 'is told only the apparent level' }], value: cur?.hide ? 'hide' : 'secret' },
        ],
        submit: cur ? 'Save' : 'Disguise',
        live: (v) => (Number.isInteger(v.level) && v.level >= LEVEL_MIN && v.level <= LEVEL_MAX
            ? `<b>Others perceive: Lv ${v.level} · ${esc(rankOf(v.level).name)}${str(v.label) ? `, ${esc(str(v.label))}` : ''}</b><div class="ff5vst_muted">${v.mode === 'hide' ? 'The narrator will see only this.' : `The narrator will see the true Lv ${rec.level} too, marked SECRET.`}${v.level === rec.level && !str(v.label) ? ' (The same as the real level and no cover: this removes the disguise.)' : ''}</div>` : ''),
        onSubmit: (v) => {
            saveMutation((s) => {
                if (v.level === rec.level && !str(v.label)) delete s.levelDisguise[key];
                else s.levelDisguise[key] = { level: v.level, label: str(v.label).slice(0, 60), hide: v.mode === 'hide' };
                syncDisguise(s, s.levelDisguise);
            });
        },
    });
}

/** What the dice would do in a made-up fight. Reads your real level and party, writes nothing. */
function simHtml(s, v) {
    const ok = (x) => Number.isInteger(x) && x >= LEVEL_MIN && x <= LEVEL_MAX;
    if (!ok(v.you) || !ok(v.foe) || !Number.isInteger(v.count) || v.count < 1 || v.count > 6) return '';
    const t = matchupTable(core(s), { you: v.you, foeLevel: v.foe, foeCount: v.count, dc: DIFFICULTY_DC[v.diff] ?? DIFFICULTY_DC.moderate, party: v.party !== 'alone' });
    const pct = (x) => `${Math.round(x * 100)}%`;
    const head = `<b>${t.foeCount} foe${t.foeCount > 1 ? 's' : ''} at Lv ${t.foeLevel} (${esc(rankOf(t.foeLevel).name)})</b>${t.odds ? ` · your side: <b>${esc(t.odds.word)}</b>` : ''}`;
    const rows = t.rows.map((r) => {
        const m = r.mine;
        const mine = m.auto === 'win'
            ? '<b style="color:#a6e3a1">automatic success</b> (foe is more than 50% below this level)'
            : `needs ${m.need} · <b>${pct(m.chance)}</b> to succeed${m.lvl ? ` <span class="ff5vst_muted">(level ${sg(m.lvl.lvlShift)}${m.lvl.support ? `, allies ${sg(m.lvl.support)}` : ''}${m.lvl.outnumber ? `, outnumbered ${sg(m.lvl.outnumber)}` : ''})</span>` : ''}`;
        const foe = r.foe.auto === 'fail'
            ? '<b style="color:#a6e3a1">cannot hurt them</b> (automatic failure)'
            : `hits <b>${pct(r.foe.chance)}</b> of the time (never an automatic win, never lethal)`;
        const xp = r.xp.all > 0
            ? `<span style="color:#f9e2af">+${fmtN(r.xp.one)} XP per kill${t.foeCount > 1 ? `, ${fmtN(r.xp.all)} for all ${t.foeCount} (repeat kills pay less)` : ''}</span> <span class="ff5vst_muted">(${(r.xp.share * 100).toFixed(1)}% of a level)</span>`
            : '<span class="ff5vst_muted">no XP: far too weak to learn from</span>';
        return `<div class="ff5vst_line"><b>${esc(r.name === 'you' ? 'You' : r.name)}</b> Lv ${r.level}: ${mine}<br><span class="ff5vst_muted">↳ the foe vs ${esc(r.name === 'you' ? 'you' : r.name)}: ${foe}</span><br>${xp}</div>`;
    }).join('');
    return `${head}${rows}`;
}

function dialogSim() {
    const st = getState();
    const DIFFS = ['easy', 'moderate', 'hard', 'impossible'].map((value) => ({ value, label: `${value} (base target ${DIFFICULTY_DC[value]})` }));
    openForm({
        title: '🧪 Fight simulator',
        intro: 'Try the level rules without touching your chat. Change the numbers and read how a combat roll would be resolved. A foe more than 50% below the actor\'s level is an automatic win for your side; a foe is never given an automatic win. Your real level and party are the starting values; nothing is saved.',
        fields: [
            { id: 'you', label: 'Your level', type: 'number', required: true, min: LEVEL_MIN, max: LEVEL_MAX, value: st.levels.player.level },
            { id: 'foe', label: 'Foe level', type: 'number', required: true, min: LEVEL_MIN, max: LEVEL_MAX, value: 16 },
            { id: 'count', label: 'Number of foes (1–6)', type: 'number', required: true, min: 1, max: 6, value: 1 },
            { id: 'diff', label: 'Difficulty of the action', type: 'select', options: DIFFS, value: 'moderate' },
            { id: 'party', label: 'Your party', type: 'select', options: [{ value: 'with', label: `with my party (${Object.keys(st.levels.party).length} member${Object.keys(st.levels.party).length === 1 ? '' : 's'})` }, { value: 'alone', label: 'alone' }], value: 'with' },
        ],
        submit: 'Close',
        live: (v) => simHtml(st, v),
        onSubmit: () => {},
    });
}

function bindPanelActions() {
    // 'toggle' doesn't bubble: capture it
    document.getElementById('ff5vst_panel').addEventListener('toggle', (e) => {
        const d = e.target;
        if (d?.classList?.contains('ff5vst_sec')) { const id = d.dataset.sec; if (d.open) closedSecs.delete(id); else closedSecs.add(id); }
        else if (d?.classList?.contains('ff5vst_keep')) uiOpen.set(d.dataset.keep, d.open);
    }, true);

    $('#ff5vst_panel').on('change', 'input[data-mod]', function () {
        const m = $(this).data('mod');
        const on = this.checked;
        saveMutation((st) => { st.settings.modules[m] = on; });
        if (m === 'levels' && on && !getState().levels.initialized) {
            saveMutation((st) => { st.levels.initialized = true; });
            dialogPlayerLevel({ first: true });
        }
    });

    const levelsPrompt = () => { const st = getState(); if (st.settings.modules.levels === true && !st.levels.initialized) { saveMutation((x) => { x.levels.initialized = true; }); dialogPlayerLevel({ first: true }); } };
    const setDice = (on) => { getSettings().rollsEnabled = on; saveSettingsDebounced(); $('#ff5vst_s_rolls').prop('checked', on); };
    $('#ff5vst_panel').on('change', 'input[data-ui]', function () {
        const k = $(this).data('ui');
        const on = this.checked;
        if (k === 'dice') { setDice(on); inject(); renderPanel(); decorateAll(); } else if (k === 'events') { setUi({ events: on }); renderPanel(); decorateAll(); }
    });
    $('#ff5vst_panel').on('click', '[data-preset]', function () {
        const name = String($(this).data('preset'));
        saveMutation((st) => { Object.assign(st.settings.modules, presetModules(name)); });
        levelsPrompt();
        decorateAll();
    });
    $('#ff5vst_panel').on('click', '[data-modall]', function () {
        const on = $(this).data('modall') === 'on';
        if (!on && diceOn() && !confirm('Disable all also turns the Dice system off. That is a setting for ALL chats. Continue?')) return;
        setDice(on);
        setUi({ events: on });
        saveMutation((st) => { Object.assign(st.settings.modules, allModules(on)); });
        if (on) levelsPrompt();
        decorateAll();
    });
    $('#ff5vst_panel').on('click', '[data-msgblock]', function () { setUi({ msgBlock: String($(this).data('msgblock')) }); renderPanel(); decorateAll(); });

    $('#ff5vst_panel').on('click', '[data-act]', function () {
        const act = $(this).data('act');
        const k = $(this).data('k');
        const i = Number($(this).data('i'));
        const t = $(this).data('t');
        switch (act) {
            case 'bond-set': dialogBond(k); break;
            case 'bond-clear': saveMutation((s) => { s.bonds[k].grudge = 0; hist(s.bonds[k], s.turn, 'manual', 'grudge cleared'); }); break;
            case 'bond-lock': saveMutation((s) => { s.bonds[k].locked = !s.bonds[k].locked; }); break;
            case 'bond-del': removeNpcAsked(k); break;
            case 'inv-add': dialogInv(t); break;
            case 'inv-edit': dialogInv(t, i); break;
            case 'inv-del-items': case 'inv-del-titles': case 'inv-del-skills': case 'inv-del-status':
                saveMutation((s) => { s.inventory[act.slice('inv-del-'.length)].splice(i, 1); });
                break;
            case 'note-add': dialogNote(); break;
            case 'note-edit': dialogNote(i); break;
            case 'note-del': saveMutation((s) => { s.gmNotebook.splice(i, 1); }); break;
            case 'agenda-del': saveMutation((s) => { delete s.agendas[k]; }); break;
            case 'loc-del': saveMutation((s) => { delete s.npcLocations[k]; }); break;
            case 'faction-del': saveMutation((s) => { delete s.factions[k]; }); break;
            case 'npc-remove': removeNpcAsked(k); break;
            case 'npc-unignore': saveMutation((s) => { delete s.ignored[k]; }); break;
            case 'npc-merge': case 'npc-merge-ask': {
                const names = knownNames(getState());
                const from = names.get(String(k).split('|')[0]);
                let to = names.get(String(k).split('|')[1] ?? '');
                if (act === 'npc-merge-ask') {
                    const v = prompt(`Merge "${from}" into which character? (type the exact name)`);
                    if (!v) return;
                    to = [...names.values()].find((n) => n.toLowerCase() === v.trim().toLowerCase());
                }
                if (!from || !to || from === to) { toastr?.warning('Pick two different tracked characters (exact names).'); return; }
                if (typeof confirm === 'function' && !confirm(`Merge "${from}" into "${to}"?\n\nEverything recorded about ${from} moves to ${to}, and later reports under the name "${from}" will count for ${to}.`)) return;
                saveMutation((s) => { mergeNpc(s, from, to); });
                const reg = regGet();
                if (regResolveName(reg, from) && regResolveName(reg, to)) { regMergeEntity(reg, from, to); regSave(reg); regInject(); }
                toastr?.success(`Merged ${from} into ${to}.`);
                break;
            }
            case 'cast-open': case 'cast-close': castRows(getState()).forEach((r) => uiOpen.set(`cast:${r.key}`, act === 'cast-open')); renderPanel(); break;
            case 'thread-clear': saveMutation((s) => { s.threads = s.threads.filter((x) => x.status === 'open'); }); break;
            case 'thread-done': saveMutation((s) => { const th = s.threads.find((x) => x.id === k && x.status === 'open'); if (th) { th.status = 'resolved'; th.resolvedTurn = s.turn; } }); break;
            case 'thread-del': saveMutation((s) => { s.threads = s.threads.filter((x) => x.id !== k); }); break;
            case 'thread-add': {
                const v = prompt(`npc | kind (${THREAD_KINDS.join(' / ')}) | what`);
                if (!v) return;
                const [npc, kind, what] = v.split('|').map((x) => x.trim());
                if (!npc || !what) { toastr?.warning('Needs a name and a text: npc | kind | what'); return; }
                saveMutation((s) => { s.threads.push({ id: `t${++s.threadSeq}`, npc, kind: THREAD_KINDS.includes(kind) ? kind : 'promise', text: clipWords(what, THREAD_WORDS), status: 'open', turn: s.turn }); });
                break;
            }
            case 'quest-del': saveMutation((s) => { s.quests.splice(i, 1); }); break;
            case 'loc-set': dialogLocation(); break;
            case 'loc-edit': dialogLocation(k); break;
            case 'phys-set': dialogScene(); break;
            case 'lvl-set': dialogPlayerLevel(); break;
            case 'lvl-cfg': dialogLevelSettings(); break;
            case 'lvl-sim': dialogSim(); break;
            case 'lvl-xp': dialogCombatXp(); break;
            case 'lvl-table': dialogXpTable(); break;
            case 'lvl-limits': dialogLimits(); break;
            case 'lvl-rates': dialogRates(); break;
            case 'lvl-skills': dialogSkillGrowth(); break;
            case 'dz-edit': dialogDisguise(String(k)); break;
            case 'dz-reveal': saveMutation((s) => { delete s.levelDisguise[String(k)]; syncDisguise(s, s.levelDisguise); }); break;
            case 'party-add': dialogParty(); break;
            case 'wound-dec': case 'wound-inc': saveMutation((s) => {
                const at = String(k).indexOf(':');
                const [kind, key] = [String(k).slice(0, at), String(k).slice(at + 1)];
                const rec = kind === 'player' ? s.levels.player : kind === 'ally' ? s.levels.party[key] : s.levels.foes[key];
                if (!rec) return;
                const id = `e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
                const e = { id, atTurn: s.turn, target: kind, key, op: 'wound', name: kind === 'player' ? 'you' : rec.name, step: clamp(woundOf(rec) + (act === 'wound-inc' ? 1 : -1), 0, WOUND_MAX) };
                s.levelEdits[id] = e;
                applyLevelEdit(s, e, s.turn);
            }); break;
            case 'party-away': saveMutation((s) => { const m = s.levels.party[String(k)]; if (!m) return; const id = `e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`; const e = { id, atTurn: s.turn, target: String(k), op: m.away ? 'back' : 'away', name: m.name }; s.levelEdits[id] = e; applyLevelEdit(s, e, s.turn); }); break;
            case 'rule-edit': dialogFoe(null, String(k)); break;
            case 'rule-del': saveMutation((s) => { delete s.levelCodex[String(k)]; syncCodex(s, s.levelCodex); }); break;
            case 'party-edit': dialogParty(String(k)); break;
            case 'party-del': saveMutation((s) => { const m = s.levels.party[String(k)]; if (!m) return; const id = `e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`; const e = { id, atTurn: s.turn, target: String(k), op: 'leave', name: m.name }; s.levelEdits[id] = e; applyLevelEdit(s, e, s.turn); }); break;
            case 'foe-add': dialogFoe(); break;
            case 'foe-edit': dialogFoe(String(k)); break;
            case 'foe-del': saveMutation((s) => { const f = s.levels.foes[String(k)]; const ck = f && codexKeyFor(s.levelCodex, f.name, f.named); if (ck && !s.levelCodex[ck].word) delete s.levelCodex[ck]; syncCodex(s, s.levelCodex); }); break;
            case 'edit-del': saveMutation((s) => { delete s.levelEdits[String(k)]; delete s.levels.applied[String(k)]; }); break;
            default: break;
        }
    });

    $('#ff5vst_panel').on('click', '.ff5vst_close', () => togglePanel(false));
    $('#ff5vst_rebuild').on('click', () => { if (confirm('Rebuild all state by replaying this chat from cached extractions?\n\nManual edits to bonds, items and similar are lost. Your level edits, party changes and fixed NPC levels are kept.\nChanging the XP pace, work cap or party share and then rebuilding can change old results: use Export first if unsure.')) { rebuildFrom(0); toastr?.success('State rebuilt'); } });
    $('#ff5vst_backfill').on('click', backfill);
    $('#ff5vst_reextract').on('click', () => reextract(lastCommittableIndex()));
    $('#ff5vst_export').on('click', exportState);
    $('#ff5vst_import').on('click', () => $('#ff5vst_file').trigger('click'));
    $('#ff5vst_file').on('change', importState);
    $('#ff5vst_reset').on('click', () => { if (confirm('Reset all tracked state for this chat?')) { const st = getState(); putState({ ...emptyState(st.settings), ...keepStores(st, 'snapshots', 'levelEdits', 'levelCodex', 'levelDisguise') }); inject(); renderPanel(); decorateAll(); } });

    // per-message "Run extractor" buttons live in the chat, not the panel
    $(document).on('click', '.ff5vst_retry', function (e) {
        e.preventDefault(); e.stopPropagation();
        reextract(Number($(this).data('i')));
    });
}

/** The object an export file holds: the tracker state without the per-message stores, plus the user's level edits and fixed NPC levels. */
export function buildExport(full) {
    return { ...core(full), levelEdits: jclone(full.levelEdits || {}), levelCodex: jclone(full.levelCodex || {}), levelDisguise: jclone(full.levelDisguise || {}), aliases: jclone(full.aliases || {}), ignored: jclone(full.ignored || {}) };
}

/**
 * Turns a parsed export file into a state (throws when it is not one).
 * An import has no per-message snapshots, and with none a swipe or a deleted message finds nothing to roll back to and WIPES the state.
 * So a BASELINE snapshot is stored at key -1, below every message (the reconcile loop starts at message 0, so it is never mistaken for an edited one).
 */
export function readImport(obj) {
    if (!obj || typeof obj.turn !== 'number') throw new Error('not a VST state file');
    const next = fillDefaults(Object.assign(emptyState(), obj, Object.fromEntries(STORES.map((k) => [k, {}])), { lastProcessedMesId: null, version: STATE_VERSION }));
    next.levelEdits = isObj(obj.levelEdits) ? obj.levelEdits : {};
    next.levelCodex = isObj(obj.levelCodex) ? obj.levelCodex : {};
    next.levelDisguise = isObj(obj.levelDisguise) ? obj.levelDisguise : {};
    next.aliases = isObj(obj.aliases) ? obj.aliases : {};
    next.ignored = isObj(obj.ignored) ? obj.ignored : {};
    delete next.registry; // the registry is not part of the state: importState stores it separately
    next.snapshots[-1] = { h: null, s: core(next) };
    return next;
}

function exportState() {
    const full = getState();
    const st = buildExport(full);
    const reg = regGet();
    if (Object.keys(reg.entities).length || reg.relationships.length || String(reg.worldNotes.text || '').trim()) st.registry = reg; // the character registry travels with the state
    const blob = new Blob([JSON.stringify(st, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `ff5-vst-state-turn${st.turn}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function importState(e) {
    const f = e.target.files?.[0];
    if (!f) return;
    const r = new FileReader();
    r.onload = () => {
        try {
            const obj = JSON.parse(String(r.result));
            const next = readImport(obj);
            if (isObj(obj.registry) && isObj(obj.registry.entities)) regSave({ ...regEmpty(), ...obj.registry });
            putState(next); inject(); renderPanel(); decorateAll();
            toastr?.success('State imported');
        } catch (err) { toastr?.error('Import failed: ' + err.message); }
    };
    r.readAsText(f);
    e.target.value = '';
}

function applyPanelPos() {
    const pos = getSettings().floatingPanelPos;
    const $p = $('#ff5vst_panel');
    $p.css({ top: pos.top ?? 80, width: pos.width ?? 380, height: pos.height ?? 560 });
    if (pos.left != null) $p.css({ left: pos.left, right: 'auto' }); else $p.css({ right: 20, left: 'auto' });
}

function savePanelPos() {
    const $p = $('#ff5vst_panel');
    const off = $p.offset();
    const cfg = getSettings();
    cfg.floatingPanelPos = { top: Math.max(0, off.top - $(window).scrollTop()), left: Math.max(0, off.left), width: $p.outerWidth(), height: $p.outerHeight() };
    saveSettingsDebounced();
}

function togglePanel(force) {
    const $p = $('#ff5vst_panel');
    const open = typeof force === 'boolean' ? force : !$p.hasClass('open');
    $p.toggleClass('open', open);
    getSettings().panelOpen = open;
    saveSettingsDebounced();
    if (open) { applyPanelPos(); renderPanel(); }
}

function buildPanel() {
    if ($('#ff5vst_panel').length) return;
    $('body').append(`<div id="ff5vst_panel">
<div class="ff5vst_head"><span>🎬 FF5 Verified State</span><span class="ff5vst_close">✕</span></div>
<div class="ff5vst_status"></div>
<div class="ff5vst_content"></div>
<div class="ff5vst_foot">
<button class="ff5vst_btn_s" id="ff5vst_reextract" title="Re-run the extractor on the latest AI message">↻ Re-extract last</button>
<button class="ff5vst_btn_s" id="ff5vst_backfill" title="Run the extractor over the whole chat (fills gaps, then rebuilds)">Backfill chat</button>
<button class="ff5vst_btn_s" id="ff5vst_rebuild" title="Replay the chat from cached extractions (no API calls)">Rebuild</button>
<button class="ff5vst_btn_s" id="ff5vst_export">Export</button>
<button class="ff5vst_btn_s" id="ff5vst_import">Import</button>
<button class="ff5vst_btn_s" id="ff5vst_reset">Reset</button>
<input type="file" id="ff5vst_file" accept="application/json" style="display:none">
</div></div>`);
    // drag
    let drag = null;
    $('#ff5vst_panel .ff5vst_head').on('pointerdown', (e) => {
        if ($(e.target).hasClass('ff5vst_close')) return;
        const off = $('#ff5vst_panel').offset();
        drag = { dx: e.clientX - off.left, dy: e.clientY - off.top };
        e.currentTarget.setPointerCapture(e.pointerId);
    }).on('pointermove', (e) => {
        if (!drag) return;
        $('#ff5vst_panel').css({ left: clamp(e.clientX - drag.dx, 0, window.innerWidth - 60), top: clamp(e.clientY - drag.dy, 0, window.innerHeight - 40), right: 'auto' });
    }).on('pointerup pointercancel', () => { if (drag) { drag = null; savePanelPos(); } });
    if (typeof ResizeObserver !== 'undefined') {
        let t;
        new ResizeObserver(() => { clearTimeout(t); t = setTimeout(() => { if ($('#ff5vst_panel').hasClass('open')) savePanelPos(); }, 400); }).observe(document.getElementById('ff5vst_panel'));
    }
    bindPanelActions();
    bindRegistryActions();
}

function injectToolbarButton(attempt = 0) {
    if ($('#ff5vst_btn').length) return;
    const host = $('#rightSendForm');
    if (!host.length) {
        if (attempt < 20) setTimeout(() => injectToolbarButton(attempt + 1), 500);
        return;
    }
    host.append('<div id="ff5vst_btn" class="fa-solid fa-scroll interactable" title="FF5 Verified State" tabindex="0"></div>');
    $('#ff5vst_btn').on('click', () => togglePanel());
}

function profileOptionsHtml(selected) {
    const profiles = extension_settings.connectionManager?.profiles || [];
    const opts = profiles.map((p) => `<option value="${esc(p.id)}" ${p.id === selected ? 'selected' : ''}>${esc(p.name || p.id)}</option>`).join('');
    const missing = selected && !profiles.some((p) => p.id === selected) ? `<option value="${esc(selected)}" selected>(missing profile)</option>` : '';
    return `<option value="" ${selected ? '' : 'selected'}>Current connection (main API)</option>${opts}${missing}`;
}

function buildSettingsUi() {
    if ($('.ff5vst_settings').length) return;
    const cfg = getSettings();
    const ld = cfg.levelDefaults || {};
    const general = chk('ff5vst_s_enabled', cfg.enabled, 'Enabled')
        + chk('ff5vst_s_rolls', cfg.rollsEnabled, 'Dice system (pre-rolled outcomes)', 'A judge call lists the checks the next reply needs (your action + up to 2 NPC actions), JS rolls the dice and the narrator is told the outcomes up front. Off: no extra call, no dice, and every dice-related field is hidden.')
        + chk('ff5vst_s_msgui', cfg.perMessageUi, 'Per-message state block (collapsed)')
        + chk('ff5vst_s_strip', cfg.stripStray, 'Remove state blocks the main model writes anyway')
        + chk('ff5vst_s_wait', cfg.waitBeforeSend, 'Hold the next generation until the extractor commits')
        + '<button class="menu_button ff5set_open" id="ff5vst_s_open">Open state panel</button>';
    const extractor = row('Connection profile', `<select id="ff5vst_s_profile" class="text_pole ff5set_ctl">${profileOptionsHtml(cfg.profileId)}</select>`)
        + '<div class="ff5set_hint">Use a profile with a low-temperature preset and no repetition penalties. "Current connection" inherits your creative sampler settings.</div>'
        + row('Temperature (profile only)', nin('ff5vst_s_temp', 0, 1.5, cfg.temperature, 0.05))
        + row('Max response tokens', nin('ff5vst_s_maxtok', 300, 8000, cfg.maxTokens, 100))
        + row('Retries after a bad answer', nin('ff5vst_s_retries', 0, 3, cfg.retries))
        + row('Earlier replies as context', nin('ff5vst_s_ctxn', 0, 3, cfg.contextMessages))
        + row('Timeout (seconds)', nin('ff5vst_s_timeout', 20, 600, cfg.timeoutSec))
        + chk('ff5vst_s_schema', cfg.useSchema, 'JSON-schema output', 'Current connection only; needs backend support (Basalt supports it). Falls back automatically when the backend rejects it.');
    const focusRows = row('Ledger lists', `<select id="ff5vst_s_fc_mode" class="text_pole ff5set_ctl"><option value="focus"${focusCfg().mode === 'focus' ? ' selected' : ''}>only NPCs in focus</option><option value="all"${focusCfg().mode === 'all' ? ' selected' : ''}>every NPC</option></select>`, 'In focus = named in the recent messages, in your party, pinned, in the place of the scene, or holding a grudge. The others become one "Other known" line.')
        + row('Focus window (messages)', nin('ff5vst_s_fc_recent', 1, 50, focusCfg().recent))
        + row('Notes shown in full', nin('ff5vst_s_fc_notes', 1, 20, focusCfg().notebookFull), 'The newest notes (plus every [R] reminder) stay in full; older ones are shortened to one line.')
        + row('State budget (tokens, 0 = none)', nin('ff5vst_s_fc_budget', 0, 20000, focusCfg().budget, 100), 'If the state text for the narrator is larger, it is trimmed step by step: older notes, other-known line, locations, agendas. About 4 characters per token.');
    const prompt = focusRows + row('Injection depth', nin('ff5vst_s_depth', 0, 4, cfg.injectionDepth), 'How deep in the chat the state ledger is inserted (0 = after the last message).')
        + row('Snapshot limit', nin('ff5vst_s_snap', 5, 500, cfg.snapshotLimit), 'How many per-message snapshots are kept for swipe / edit / delete rollback.');
    const levels = row('XP pace', sel('ff5vst_s_lv_pace', [[0.5, '×0.5 slow'], [1, '×1 normal'], [2, '×2 fast'], [4, '×4 very fast']], ld.pace))
        + row('Work XP cap per level (%)', nin('ff5vst_s_lv_cap', 0, 20, Math.round((ld.activityCap ?? 0.05) * 100)))
        + row('Party XP share (%)', nin('ff5vst_s_lv_share', 0, 100, Math.round((ld.partyShare ?? 0.6) * 100)))
        + chk('ff5vst_s_lv_lit', ld.numbersInProse, 'LitRPG mode: the narrator may mention levels and XP')
        + row('Combat XP multiplier', sel('ff5vst_s_lv_cm', [[0.5, '×0.5'], [1, '×1 (normal)'], [1.5, '×1.5'], [2, '×2'], [3, '×3'], [5, '×5']], ld.combatMult ?? 1))
        + row('Stronger-foe bonus', sel('ff5vst_s_lv_gp', [[0, 'flat'], [0.8, 'gentle'], [1.2, 'normal'], [1.6, 'steep'], [2, 'very steep']], ld.gapPower ?? 1.2))
        + row('Stronger-foe bonus maximum', sel('ff5vst_s_lv_gm', [2, 3, 5, 10, 20, 50].map((v) => [v, `×${v}`]), ld.gapMax ?? 10));
    const html = `<div class="ff5vst_settings"><div class="inline-drawer">
<div class="inline-drawer-toggle inline-drawer-header"><b>FF5 Verified State Tracker</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
<div class="inline-drawer-content">
${grp('General', '', general, true)}
${grp('Extractor', 'separate call', extractor)}
${grp('State &amp; prompt', 'ledger injection, rollback', prompt)}
${grp('RPG level defaults', 'chats that never saved their own', levels)}
${grp('Character registry', 'switched on per chat in Modules', registrySettingsHtml())}
</div></div></div>`;
    $('#extensions_settings2').append(html);
    const num = (id, key, lo, hi, def, float) => $(id).on('change', function () {
        const v = float ? parseFloat(this.value) : parseInt(this.value, 10);
        cfg[key] = clamp(Number.isFinite(v) ? v : def, lo, hi);
        saveSettingsDebounced();
    });
    $('#ff5vst_s_enabled').on('change', function () { cfg.enabled = this.checked; saveSettingsDebounced(); inject(); decorateAll(); });
    $('#ff5vst_s_rolls').on('change', function () { cfg.rollsEnabled = this.checked; saveSettingsDebounced(); inject(); renderPanel(); decorateAll(); });
    $('#ff5vst_s_msgui').on('change', function () { cfg.perMessageUi = this.checked; saveSettingsDebounced(); decorateAll(); });
    $('#ff5vst_s_strip').on('change', function () { cfg.stripStray = this.checked; saveSettingsDebounced(); });
    $('#ff5vst_s_wait').on('change', function () { cfg.waitBeforeSend = this.checked; saveSettingsDebounced(); });
    $('#ff5vst_s_schema').on('change', function () { cfg.useSchema = this.checked; saveSettingsDebounced(); });
    $('#ff5vst_s_profile').on('change', function () { cfg.profileId = String(this.value || ''); saveSettingsDebounced(); });
    $('.ff5vst_settings .inline-drawer-toggle').on('click', () => $('#ff5vst_s_profile').html(profileOptionsHtml(cfg.profileId)));
    num('#ff5vst_s_temp', 'temperature', 0, 1.5, 0.2, true);
    num('#ff5vst_s_maxtok', 'maxTokens', 300, 8000, 2048);
    num('#ff5vst_s_retries', 'retries', 0, 3, 2);
    num('#ff5vst_s_ctxn', 'contextMessages', 0, 3, 1);
    num('#ff5vst_s_timeout', 'timeoutSec', 20, 600, 150);
    $('#ff5vst_s_depth').on('change', function () { cfg.injectionDepth = clamp(parseInt(this.value, 10) || 0, 0, 4); saveSettingsDebounced(); inject(); });
    $('#ff5vst_s_snap').on('change', function () { cfg.snapshotLimit = clamp(parseInt(this.value, 10) || 60, 5, 500); saveSettingsDebounced(); });
    $('#ff5vst_s_open').on('click', () => togglePanel(true));
    bindRegistrySettings();
    const fset = (key, v) => { focusCfg()[key] = v; saveSettingsDebounced(); inject(); renderPanel(); };
    $('#ff5vst_s_fc_mode').on('change', function () { fset('mode', this.value === 'all' ? 'all' : 'focus'); });
    for (const [id, key, lo, hi, def] of [['#ff5vst_s_fc_recent', 'recent', 1, 50, 8], ['#ff5vst_s_fc_notes', 'notebookFull', 1, 20, 6], ['#ff5vst_s_fc_budget', 'budget', 0, 20000, 2500]]) {
        $(id).on('change', function () { const v = parseInt(this.value, 10); fset(key, clamp(Number.isFinite(v) ? v : def, lo, hi)); });
    }
    const lvd = () => (cfg.levelDefaults = { ...DEFAULT_SETTINGS.levelDefaults, ...(cfg.levelDefaults || {}) });
    $('#ff5vst_s_lv_pace').on('change', function () { lvd().pace = Number(this.value) || 1; saveSettingsDebounced(); inject(); });
    $('#ff5vst_s_lv_cap').on('change', function () { lvd().activityCap = clamp(parseInt(this.value, 10) || 0, 0, 20) / 100; saveSettingsDebounced(); });
    $('#ff5vst_s_lv_share').on('change', function () { lvd().partyShare = clamp(parseInt(this.value, 10) || 0, 0, 100) / 100; saveSettingsDebounced(); });
    $('#ff5vst_s_lv_lit').on('change', function () { lvd().numbersInProse = this.checked; saveSettingsDebounced(); inject(); });
    $('#ff5vst_s_lv_cm').on('change', function () { lvd().combatMult = Number(this.value) || 1; saveSettingsDebounced(); });
    $('#ff5vst_s_lv_gp').on('change', function () { lvd().gapPower = Number(this.value) || 0; saveSettingsDebounced(); });
    $('#ff5vst_s_lv_gm').on('change', function () { lvd().gapMax = Number(this.value) || 10; saveSettingsDebounced(); });
}

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

function onChatChanged() {
    closeForm();
    regOnChatChanged();
    msgStatus.clear();
    getState();
    inject();
    renderPanel();
    setTimeout(decorateAll, 600);
}

function wireEvents() {
    // NOTE: handlers must not return a promise, or SillyTavern would wait for the extractor before finishing the message.
    const on = (ev, fn) => {
        if (!ev) { console.warn('[VST] unknown event name, handler not registered'); return; }
        eventSource.on(ev, (...a) => { try { fn(...a); } catch (e) { console.error('[VST] handler error', e); } });
    };

    on(event_types.MESSAGE_RECEIVED, (id, type) => {
        if (!getSettings().enabled || type === 'impersonate' || type === 'quiet') return;
        queueMessage(Number(id));
        regSchedule();
    });
    on(event_types.CHARACTER_MESSAGE_RENDERED, (id) => decorateMessage(Number(id)));
    on(event_types.MESSAGE_SWIPED, (id) => {
        if (!getSettings().enabled) return;
        const idx = Number(id);
        restoreBefore(idx);
        inject(); renderPanel(); decorateAll();
        // Navigating to an existing swipe emits no generation: recommit it (a cache hit costs no API call).
        setTimeout(() => {
            if (genActive > 0) return;
            if (!getState().snapshots[idx] && isCommittable(getContext().chat?.[idx], idx)) queueMessage(idx);
        }, 800);
    });
    on(event_types.MESSAGE_EDITED, (id) => {
        if (!getSettings().enabled) return;
        const idx = Number(id);
        const msg = getContext().chat?.[idx];
        if (!isCommittable(msg, idx)) return;
        // A typo fix rarely changes the facts: carry the old extraction over to the new text (the user can still re-run it).
        const st = getState();
        const old = st.snapshots[idx];
        const nh = msgHash(msg.mes);
        if (old && old.h !== nh && st.cache[old.h] && !st.cache[nh]) { st.cache[nh] = jclone(st.cache[old.h]); putState(st); }
        rebuildFrom(idx);
    });
    on(event_types.MESSAGE_DELETED, () => { if (getSettings().enabled) reconcileAfterDelete(); });
    on(event_types.CHAT_CHANGED, onChatChanged);
    on(event_types.GENERATION_STARTED, (type, params, dry) => { Object.assign(genStart, { seen: true, dry: !!dry, fresh: !dry }); if (!dry) genActive++; });
    on(event_types.GENERATION_ENDED, () => { genActive = 0; });
    on(event_types.GENERATION_STOPPED, () => { genActive = 0; });

    // Keep machine blocks out of the prompt (chat completion + text completion).
    on(event_types.CHAT_COMPLETION_PROMPT_READY, (data) => {
        if (!getSettings().enabled || !data || data.dryRun) return;
        for (const m of data.chat || []) {
            if (typeof m.content === 'string') m.content = stripBlocks(m.content);
            else if (Array.isArray(m.content)) for (const p of m.content) if (p?.type === 'text' && typeof p.text === 'string') p.text = stripBlocks(p.text);
        }
    });
    on(event_types.GENERATE_AFTER_COMBINE_PROMPTS, (data) => {
        if (getSettings().enabled && data && typeof data.prompt === 'string') data.prompt = stripBlocks(data.prompt);
    });
}

bindRegistryHost({ getSettings, getState, getChatKey, callExtractor, stripBlocks, isOn, renderPanel, afterQueue: (fn) => queue.then(fn).catch(() => {}) });

let initialized = false;
export async function init() {
    if (initialized || !$) return;
    initialized = true;
    getSettings();
    regMigrateSettings();
    buildSettingsUi();
    buildPanel();
    injectToolbarButton();
    bindRollButtons();
    wireEvents();
    onChatChanged();
    regWarnOldPlugin();
    if (getSettings().panelOpen) togglePanel(true);
    console.log('[VST] FF5 Verified State Tracker ready');
}

if ($) $(() => { init(); });
