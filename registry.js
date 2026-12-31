/**
 * Character registry module of the FF5 Verified State Tracker (opt-in module "registry").
 * Everything the registry needs from the tracker comes in through bindRegistryHost(): this file never imports index.js.
 */
import { getContext, extension_settings } from '../../../extensions.js';
import { extension_prompt_roles, extension_prompt_types, saveSettingsDebounced } from '../../../../script.js';
import { esc, isObj, asArr, clamp, withTimeout, newDebug, row, chk, nin, sel, matchName, parseJsonLoose, scanJsonCandidates } from './util.js';

const $ = typeof window !== 'undefined' ? window.jQuery : null;

/** Registry settings (global). Lives here, the host copies it into its own settings object. */
export const REG_DEFAULTS = { autoExtract: true, autoLock: true, extractEveryN: 30, extractionWindow: 40, injectionDepth: 1, criticalDepth: 0, responseLength: 2048, koboldUrl: '', koboldMaxContext: 8192, koboldMaxLength: 512, injectMode: 'all', injectRecent: 10, injectMaxChars: 6000, migrated: false };

let host = null;
/** host = { getSettings, getState, getChatKey, callExtractor, stripBlocks, isOn, afterQueue(fn), renderPanel } */
export function bindRegistryHost(h) { host = h; }

/* ------------------------------------------------------------------ */
/* Character registry (opt-in module "registry")                       */
/* ------------------------------------------------------------------ */
/*
 * Absorbed from the standalone "Character Registry Tracker". A small, structured fact sheet per character
 * (identity, story state, append-only key facts, manual hard constraints), the relationships BETWEEN characters,
 * and freeform world notes. It is filled by its OWN extractor call every N messages and injected into every generation.
 *
 * Design decisions
 *  - Storage: chat metadata under the standalone plugin's own key, so a chat that already has a registry keeps it.
 *    It is a knowledge base, not per-message state: swipes, edits and deletes do NOT roll it back (same as before).
 *    That also keeps it clear of the snapshot stores. Turning the module off keeps the data and stops everything else.
 *  - Transport: the same extractor connection as the state tracker (connection profile, timeout), unless a KoboldCPP
 *    URL is set, which switches to grammar-constrained generation (structurally valid JSON).
 *  - Scheduling: runs after the state extractor has finished (never beside it) and never blocks the next generation.
 *  - Safety: a result for a chat the user has since left is discarded, and a result is merged into a FRESH read of the
 *    registry, so edits made while the call was running are not overwritten.
 */
const REG_KEY = 'character_registry_tracker';
const REG_PROMPT = 'CRT_REGISTRY_BLOCK';
const REG_WORLD_PROMPT = 'CRT_WORLD_NOTES_BLOCK';
const REG_CRIT_PROMPT = 'CRT_CRITICAL_FACTS_BLOCK';
export const REG_IDENTITY = ['name', 'sex', 'age', 'pronouns', 'species', 'height', 'physique'];
export const REG_STATE = ['relationship_to_user', 'weight', 'status'];
export const REG_FIELDS = [...REG_IDENTITY, ...REG_STATE];
const REG_SEX = ['', 'male', 'female'];
export const REG_MAX_FACTS = 12;
/** Fields that essentially never change: locked the first time they get a value, so later drift goes to the conflict queue. */
const REG_AUTO_LOCK = ['name', 'sex', 'pronouns', 'species'];
const REG_UNITS = { height: 'cm', weight: 'kg' };
/** Casts up to this size are always sent to the extractor in full; above it only characters named in the window are. */
const REG_FILTER_AT = 8;
const REG_REL_TYPES = ['parent_child', 'spouse', 'sibling', 'other'];
const REG_STENCILS_F = ['figure-pose', 'figure-back', 'figure'];
const REG_COLORS = ['#2E5C8A', '#B5502F', '#3E7A4C', '#C79A2E', '#6B4E8A', '#5B6B7B', '#1D3E5C', '#8A2E4E'];
const REG_ERRORS = {
    NO_CHAT: ['No chat messages yet', 'Send or receive at least one message first, then Rescan.'],
    GENERATION_FAILED: ['The extractor call failed', 'Check that your connection (or the extractor connection profile) is up. The registry uses the same extractor connection as the state tracker.'],
    EMPTY_RESPONSE: ['The model returned an empty response', 'Try Rescan again. If it keeps happening, raise "Registry response length" in the extension settings.'],
    NO_JSON: ['The model did not return any JSON at all', 'It ignored the instructions: use a more capable extractor profile, lower "messages sent per pass", or set a KoboldCPP URL for grammar mode.'],
    BAD_JSON: ['The model returned JSON-like text that failed to parse', 'Try Rescan again. If it persists, raise the response length (reasoning counts toward it) or use grammar mode.'],
    BAD_SHAPE: ['Parsed JSON but the expected "updates" object is missing', 'The model did not follow the format. Try Rescan again.'],
    MERGE_FAILED: ['Internal error while applying the extracted data', 'This looks like a bug, not a model problem: check the browser console.'],
    SAVE_FAILED: ['Failed to save the registry into the chat', 'Check the browser console.'],
    GRAMMAR_UNREACHABLE: ['Could not reach the KoboldCPP URL', 'Check the URL and that the server runs. A CORS error in the console means KoboldCPP must be reachable from this page.'],
    GRAMMAR_HTTP_ERROR: ['KoboldCPP rejected the grammar-constrained call', 'Check the KoboldCPP console for details.'],
    GRAMMAR_TIMEOUT: ['The grammar-constrained call timed out', 'KoboldCPP may be busy with the main generation: avoid Rescanning while a reply is being written.'],
    CHAT_CHANGED: ['The chat changed while the extractor was running', 'The result was discarded. Rescan in the chat you want.'],
};
const REG_GRAMMAR = `
root    ::= "{" ws "\\"updates\\"" ws ":" ws updates (ws "," ws "\\"relationships\\"" ws ":" ws relationships)? ws "}" ws
updates ::= "{" ws (pair ("," ws pair)*)? "}" ws
pair    ::= string ":" ws fields
fields  ::= "{" ws (fpair ("," ws fpair)*)? "}" ws
fpair   ::= string ":" ws value
relationships ::= "[" ws (fields ("," ws fields)*)? "]" ws
value  ::= object | array | string | number | ("true" | "false" | "null") ws
object ::= "{" ws (string ":" ws value ("," ws string ":" ws value)*)? "}" ws
array  ::= "[" ws (value ("," ws value)*)? "]" ws
string ::= "\\"" ([^"\\\\\\x7F\\x00-\\x1F] | "\\\\" (["\\\\bfnrt] | "u" [0-9a-fA-F]{4}))* "\\"" ws
number ::= ("-"? ([0-9] | [1-9] [0-9]{0,15})) ("." [0-9]+)? ([eE] [-+]? [0-9] [1-9]{0,15})? ws
ws ::= | " " | "\\n" [ \\t]{0,20}
`.trim();

export const regDebug = newDebug(); // last registry extraction, shown under "Extractor debug"
/** Session state of the panel: display only, never saved. */
const regUi = { expanded: new Set(), openSecs: new Set(['chars', 'notes']), busy: false, dirty: false, retryAt: 0, status: { text: '', level: 'info' } };
const regId = () => `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

/* ---------- settings ---------- */

/** The registry settings (global). Missing keys are filled in place, so the object stays stable. */
export function regCfg() {
    const s = host.getSettings();
    if (!isObj(s.registry)) s.registry = {};
    for (const [k, v] of Object.entries(REG_DEFAULTS)) if (s.registry[k] === undefined) s.registry[k] = v;
    return s.registry;
}

/** One-time carry-over of the standalone plugin's global settings (its URL, depths, intervals). Returns true when it ran. */
export function regMigrateSettings() {
    const cfg = regCfg();
    if (cfg.migrated) return false;
    cfg.migrated = true;
    const old = extension_settings.character_registry_tracker;
    if (isObj(old)) {
        const map = { autoExtract: 'autoExtract', autoLockIdentityFields: 'autoLock', extractEveryN: 'extractEveryN', extractionWindow: 'extractionWindow', injectionDepth: 'injectionDepth', criticalFactsDepth: 'criticalDepth', fallbackResponseLength: 'responseLength', koboldBaseUrl: 'koboldUrl', koboldMaxContext: 'koboldMaxContext', koboldMaxLength: 'koboldMaxLength' };
        for (const [from, to] of Object.entries(map)) if (old[from] !== undefined && typeof old[from] === typeof cfg[to]) cfg[to] = old[from];
    }
    saveSettingsDebounced();
    return true;
}

/** The module is live when the extension is enabled and this chat switched it on. */
export const regActive = (st) => {
    try { return !!host.getSettings().enabled && host.isOn((st || host.getState()).settings?.modules, 'registry'); } catch { return false; }
};

/* ---------- data ---------- */

export function regEmpty() {
    return { entities: {}, lastExtractedIndex: 0, pendingConflicts: [], worldNotes: { text: '', locked: false }, relationships: [], pendingRelationshipConflicts: [] };
}

export function regGet() {
    const ex = (getContext().chatMetadata || {})[REG_KEY];
    if (!isObj(ex)) return regEmpty();
    return {
        entities: isObj(ex.entities) ? ex.entities : {},
        lastExtractedIndex: Number(ex.lastExtractedIndex) || 0,
        pendingConflicts: asArr(ex.pendingConflicts),
        worldNotes: isObj(ex.worldNotes) ? ex.worldNotes : { text: '', locked: false },
        relationships: asArr(ex.relationships),
        pendingRelationshipConflicts: asArr(ex.pendingRelationshipConflicts),
    };
}

export function regSave(r) {
    const ctx = getContext();
    if (!ctx.chatMetadata) return;
    ctx.chatMetadata[REG_KEY] = r;
    ctx.saveMetadataDebounced?.();
}

export function regEnsure(r, name) {
    const e = (r.entities[name] ??= { fields: {}, locks: {}, included: true, excludeFromExtraction: false, criticalFacts: [] });
    e.fields ??= {}; e.locks ??= {}; e.criticalFacts ??= [];
    if (e.included === undefined) e.included = true;
    return e;
}

const regEq = (a, b) => {
    if (Array.isArray(a) || Array.isArray(b)) {
        const x = (Array.isArray(a) ? a : [a]).map(String).sort();
        const y = (Array.isArray(b) ? b : [b]).map(String).sort();
        return x.length === y.length && x.every((v, i) => v === y[i]);
    }
    // A numeric 25 and the string "25" are the same fact (sloppy models mix types); a boolean never equals a string.
    if ((typeof a === 'number' && typeof b === 'string') || (typeof a === 'string' && typeof b === 'number')) return String(a) === String(b);
    return a === b;
};

export const regNum = (raw) => { const m = String(raw ?? '').trim().match(/\d+(\.\d+)?/); return m ? m[0] : null; };

/** Coerce a free-text field to a plain string; objects, arrays and booleans are not text ("true", "[object Object]" must never be stored). */
export const regText = (raw) => {
    if (typeof raw === 'string') return raw.trim() || null;
    if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
    return null;
};

/** Canonical measure: height in cm, weight in kg. Converts imperial units ("5'6\"", "5 ft 6", "80 lbs", "1.7 m") instead of keeping the first number with the wrong unit. */
export function regMeasure(raw, unit) {
    const s = String(raw ?? '').trim();
    if (!s) return null;
    if (unit === 'cm') {
        const ft = s.match(/(\d+(?:\.\d+)?)\s*(?:'|ft\.?|feet)\b/i);
        if (ft) {
            const inch = s.match(/(\d+(?:\.\d+)?)\s*(?:"|in\.?|inch(?:es)?)/i);
            return `${Math.round((Number(ft[1]) * 12 + (inch ? Number(inch[1]) : 0)) * 2.54)}cm`;
        }
        const inchOnly = s.match(/(\d+(?:\.\d+)?)\s*(?:"|in\.?|inch(?:es)?)/i);
        if (inchOnly) return `${Math.round(Number(inchOnly[1]) * 2.54)}cm`;
        const metres = s.match(/(\d+(?:\.\d+)?)\s*m\b/i);
        if (metres) return `${Math.round(Number(metres[1]) * 100)}cm`;
    }
    if (unit === 'kg') {
        const lbs = s.match(/(\d+(?:\.\d+)?)\s*(?:lb\.?|lbs\.?|pounds?)\b/i);
        if (lbs) return `${Math.round(Number(lbs[1]) * 0.45359237)}kg`;
    }
    const n = regNum(s);
    return n ? `${n}${unit}` : null;
}

/** Which tracked name does `raw` mean (any case, short or long form, exactly one fit)? See matchName. */
export const regMatchName = (raw, names) => matchName(raw, names);
/** The canonical tracked name for `raw`, or null (also null when it is ambiguous). */
export const regResolveName = (r, raw, known = []) => regMatchName(raw, [...Object.keys(r.entities), ...known]).name ?? null;

/** Every NPC name the state tracker knows (bonds, party, named foes): the registry follows their spelling. */
export function regKnownNames(s) {
    const names = [...Object.values(s?.bonds || {}), ...Object.values(s?.levels?.party || {}), ...Object.values(s?.levels?.foes || {}).filter((f) => f.named)].map((x) => String(x.name || '').trim());
    return [...new Set(names.filter((n) => n && !s?.ignored?.[nameKey(n)]))]; // a character the user removed is not "known" any more
}
/** The lowercase key the tracker uses for a name (the same rule as the tracker's own keys). */
export const nameKey = (n) => String(n ?? '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim().replace(/\s+/g, '_');

/* ---------- relationships: one canonical edge per fact, both directions derived from it ---------- */

export function regRelKey(rel) {
    if (rel.type === 'parent_child') return `parent_child:${rel.parent}>${rel.child}`;
    if (rel.type === 'other') return `other:${rel.a}>${rel.b}`;
    const p = [rel.a, rel.b].sort();
    return `${rel.type}:${p[0]}|${p[1]}`;
}
export const regRelPeople = (rel) => (rel.type === 'parent_child' ? [rel.parent, rel.child] : [rel.a, rel.b]);
export function regRelSentence(rel) {
    switch (rel.type) {
        case 'parent_child': return `${rel.parent} is ${rel.child}'s parent. ${rel.child} is ${rel.parent}'s child.`;
        case 'spouse': return `${rel.a} is married to ${rel.b}.`;
        case 'sibling': return `${rel.a} and ${rel.b} are siblings.`;
        default: return `${rel.a} ${rel.label || 'is connected to'} ${rel.b}.`; // the label carries its own verb
    }
}

/** Sloppy models write synonyms ("mother", "Parent_Child", "friend") and swap role keys; map them onto the canonical types instead of dropping the fact. */
const REG_REL_SYNONYMS = [
    ['parent_child', ['parent_child', 'parent-child', 'parentchild', 'parent/child', 'mother', 'father', 'parent', 'child', 'parents']],
    ['spouse', ['spouse', 'spouses', 'married', 'marriage', 'husband', 'wife', 'partners']],
    ['sibling', ['sibling', 'siblings', 'brother', 'sister', 'brothers', 'sisters']],
    ['other', ['other', 'friend', 'friends', 'enemy', 'enemies', 'rival', 'rivals', 'ally', 'allies', 'acquaintance', 'partner', 'mentor', 'employer']],
];
const normRelType = (t) => {
    const k = String(t ?? '').trim().toLowerCase().replace(/\s+/g, '_');
    if (REG_REL_TYPES.includes(k)) return k;
    return REG_REL_SYNONYMS.find(([, words]) => words.includes(k))?.[0] ?? null;
};

function regRelValid(rel, r) {
    if (!isObj(rel)) return false;
    const type = normRelType(rel.type);
    if (!type) return false;
    const roles = type === 'parent_child' ? ['parent', 'child'] : ['a', 'b'];
    // Role keys may be swapped wholesale ({a,b} for a parent, {parent,child} for a spouse); the first of the pair is the first role.
    const alt = type === 'parent_child' ? ['a', 'b'] : ['parent', 'child'];
    const pick = (k, i) => rel[k] ?? rel[alt[i]];
    const res = {};
    for (let i = 0; i < roles.length; i++) { const c = regResolveName(r, pick(roles[i], i)); if (!c) return false; res[roles[i]] = c; }
    if (res[roles[0]] === res[roles[1]]) return false;
    Object.assign(rel, { type }, res);
    if (type === 'other') {
        // A label is prose: only a real string counts (a number/boolean/object label renders as "42" / "[object Object]").
        if (typeof rel.label === 'string' && rel.label.trim()) rel.label = rel.label.trim(); else delete rel.label;
    }
    return true;
}

/** A DIFFERENT locked edge already claims this slot (this child's parent / this person's spouse). */
function regLockedClash(r, rel) {
    if (rel.type === 'parent_child') return r.relationships.find((x) => x.type === 'parent_child' && x.locked && x.child === rel.child && x.parent !== rel.parent);
    if (rel.type === 'spouse') {
        const key = regRelKey(rel);
        return r.relationships.find((x) => x.type === 'spouse' && x.locked && regRelKey(x) !== key && ([x.a, x.b].includes(rel.a) || [x.a, x.b].includes(rel.b)));
    }
    return null;
}

export function regMergeRels(r, proposed) {
    let touched = 0;
    for (const raw of asArr(proposed)) {
        if (!regRelValid(raw, r)) continue;
        // Keep only the canonical shape: unknown keys from a sloppy answer must not be persisted verbatim.
        const rel = raw.type === 'parent_child' ? { type: raw.type, parent: raw.parent, child: raw.child } : { type: raw.type, a: raw.a, b: raw.b, ...(raw.label ? { label: raw.label } : {}) };
        const key = regRelKey(rel);
        const ex = r.relationships.find((x) => regRelKey(x) === key);
        if (ex) {
            if (ex.label === rel.label) continue;
            if (!ex.locked) { ex.label = rel.label; touched++; continue; }
            r.pendingRelationshipConflicts.push({ id: regId(), relationshipId: ex.id, newLabel: rel.label, oldSentence: regRelSentence(ex), newSentence: regRelSentence(rel) });
            continue;
        }
        const clash = regLockedClash(r, rel);
        if (clash) {
            r.pendingRelationshipConflicts.push({ id: regId(), relationshipId: clash.id, isNewContradictingEdge: true, proposedEdge: rel, oldSentence: regRelSentence(clash), newSentence: regRelSentence(rel) });
            continue;
        }
        r.relationships.push({ id: regId(), ...rel, locked: false });
        touched++;
    }
    return touched;
}

/* ---------- merging an extraction ---------- */

export function regMergeFacts(entity, proposed) {
    // Facts are append-only and evict the oldest at the cap, so a non-text item must never become a permanent "[object Object]" fact.
    const list = asArr(proposed).map((f) => {
        if (typeof f === 'string') return f.trim();
        if (isObj(f)) return regText(f.text ?? f.fact ?? f.value ?? f.description); // an object fact: keep its text, drop the wrapper
        return null;
    }).filter(Boolean);
    if (!list.length) return false;
    if (!Array.isArray(entity.fields.key_facts)) entity.fields.key_facts = [];
    const have = new Set(entity.fields.key_facts.map((f) => String(f).toLowerCase()));
    let added = false;
    for (const f of list) {
        if (have.has(f.toLowerCase())) continue; // append-only: a fact is never rewritten or dropped by extraction
        entity.fields.key_facts.push(f); have.add(f.toLowerCase()); added = true;
    }
    if (entity.fields.key_facts.length > REG_MAX_FACTS) entity.fields.key_facts = entity.fields.key_facts.slice(-REG_MAX_FACTS);
    return added;
}

export function regMerge(r, result, known = [], out = {}, { aliases = {}, ignored = {} } = {}) {
    let touched = 0;
    for (const [rawName, data] of Object.entries(isObj(result?.updates) ? result.updates : {})) {
        if (!String(rawName).trim() || !isObj(data)) continue;
        const shown = aliases[nameKey(rawName)] ?? rawName; // a merge the user made: the old spelling means the character it was merged into
        if (ignored[nameKey(shown)] || matchName(shown, Object.values(ignored).map((i) => i.name)).name) { (out.ignored ??= []).push(String(rawName).trim()); continue; } // removed by the user
        const m = regMatchName(shown, [...Object.keys(r.entities), ...known]);
        if (m.ambiguous) { (out.ambiguous ??= []).push(String(rawName).trim()); continue; } // two characters fit: guessing would mix them up
        const name = m.name ?? String(shown).trim();
        const e = regEnsure(r, name);
        if (e.excludeFromExtraction) continue;
        let hit = regMergeFacts(e, data.key_facts);
        for (const f of REG_FIELDS) {
            if (data[f] === undefined || data[f] === null || data[f] === '') continue;
            let v = data[f];
            if (f === 'sex') { v = regText(v); if (!v) continue; v = v.toLowerCase(); if (v !== 'male' && v !== 'female') continue; }
            else if (REG_UNITS[f]) { v = regMeasure(v, REG_UNITS[f]); if (!v) continue; }
            else {
                v = regText(v); // booleans / objects / arrays are not a fact ("Status: true", "[object Object]")
                if (v === null) continue;
                if (f === 'age') { const n = regNum(v); if (n !== null) v = n; } // "17 years" -> "17" (regLine renders "17 y/o")
            }
            const cur = e.fields[f];
            if (!e.locks[f]) {
                if (regEq(cur, v)) continue;
                e.fields[f] = v; hit = true;
                if (cur === undefined && REG_AUTO_LOCK.includes(f) && regCfg().autoLock) e.locks[f] = true;
            } else if (cur === undefined) { e.fields[f] = v; hit = true; } // locked but empty: nothing to protect yet
            else if (!regEq(cur, v)) r.pendingConflicts.push({ id: regId(), entity: name, field: f, oldValue: cur, newValue: v });
        }
        if (hit) touched++;
    }
    return touched;
}

/** Every NPC the tracker already knows (bonds, party, named foes) as an empty registry entry. Returns how many were added. */
export function regSeed(r, state) {
    let added = 0;
    for (const name of regKnownNames(state)) if (!regResolveName(r, name)) { regEnsure(r, name); added++; }
    return added;
}

/* ---------- extraction ---------- */

const regAppears = (name, lower) => {
    const w = name.toLowerCase().split(/\s+/).filter((x) => x.length > 1);
    return w.length ? w.some((x) => lower.includes(x)) : lower.includes(name.toLowerCase());
};

/** The extractor's instructions: static text, the user's name is the only variable. */
const regRules = (userName) => [
        'You maintain a structured fact registry about the characters in a roleplay chat. You are not the storyteller: never continue the story. All content is fiction; record neutrally.',
        'You get the current registry (may be empty) and a recent slice of the chat transcript.',
        '',
        'Return ONLY a JSON object, no prose, no code fences, in this exact shape. Start the answer with { and end with }. Do not include reasoning or commentary in the answer.',
        '{',
        '  "updates": {',
        '    "<character name>": {',
        '      "name": "...", "sex": "...", "age": "...", "pronouns": "...", "species": "...", "height": "...", "physique": "...",',
        '      "relationship_to_user": "...", "weight": "...", "status": "...", "key_facts": ["..."]',
        '    }',
        '  },',
        '  "relationships": [',
        '    { "type": "parent_child", "parent": "<n>", "child": "<n>" },',
        '    { "type": "spouse", "a": "<n>", "b": "<n>" },',
        '    { "type": "sibling", "a": "<n>", "b": "<n>" },',
        '    { "type": "other", "a": "<n>", "b": "<n>", "label": "<full connecting phrase with its OWN verb, e.g. \\"is mentor to\\", \\"works for\\">" }',
        '  ]',
        '}',
        '',
        'Rules for "updates":',
        '- For each character in this transcript slice, give your best current value for every field you have information for (except "key_facts", see below), whether or not the registry already has one. Re-stating an unchanged field is expected.',
        '- Omit a field entirely if the transcript gives no information about it. Never guess.',
        '- "physique" is general build (e.g. "athletic", "stocky", "slender").',
        '- "sex" must be exactly "male" or "female" if determinable, omitted otherwise.',
        '- "height" and "weight" are plain numbers only, in centimeters and kilograms (e.g. "180", not "180cm"). Convert imperial units. Omit if not a determinable number.',
        '- Only include characters who actually appear in this transcript slice.',
        `- "relationship_to_user" is ONLY that character's relationship to ${userName}. A relationship between two OTHER characters goes in the "relationships" array, never here and never in key_facts.`,
        '- "key_facts" is additive: what you list is appended to what is known and nothing is ever erased. Do not repeat facts already in "Current registry"; list only NEW facts. Omit the field if nothing new came up.',
        '',
        `Rules for "relationships" (between tracked characters, never involving ${userName}):`,
        '- "type" is exactly one of: "parent_child", "spouse", "sibling", "other".',
        '- "parent_child" uses "parent" / "child" (the direction matters). "spouse" and "sibling" use "a" / "b" (order does not matter).',
        '- "other" covers anything else (mentor, rival, employer, friend, enemy...): "a", "b" and a "label" that is the FULL connecting phrase with its own verb ("is mentor to"), inserted as-is between the names.',
        '- Only include a relationship the transcript states or clearly implies. Never invent a family or social structure.',
        '- Re-state a relationship from "Current relationships" if it is still true. Only contradict one if the transcript explicitly changed it.',
        '- Every name must already be a tracked character in "Current registry", or one you introduce in this same "updates" object.',
].join('\n');

export function regBuildPrompt(slice, r, userName = 'the user') {
    const transcript = slice.filter((m) => !m.is_system).map((m) => `${m.name || (m.is_user ? 'User' : 'Assistant')}: ${host.stripBlocks(m.mes ?? '')}`).join('\n');
    const tracked = Object.keys(r.entities).filter((n) => !r.entities[n].excludeFromExtraction);
    const lower = transcript.toLowerCase();
    const relevant = tracked.length > REG_FILTER_AT ? tracked.filter((n) => regAppears(n, lower)) : tracked;
    const set = new Set(relevant);
    const current = Object.fromEntries(relevant.map((n) => [n, r.entities[n].fields]));
    const rels = r.relationships.filter((x) => regRelPeople(x).some((p) => set.has(p))).map((x) => ({
        type: x.type, ...(x.type === 'parent_child' ? { parent: x.parent, child: x.child } : { a: x.a, b: x.b }), ...(x.type === 'other' ? { label: x.label } : {}),
    }));
    const system = regRules(userName);
    const user = ['### Current registry', JSON.stringify(current, null, 2), '', '### Current relationships', JSON.stringify(rels, null, 2), '', '### Recent transcript', transcript].join('\n');
    return { system, user };
}

/** First balanced {...} in the text (strings respected), or null when there is none or it is cut off. */
export function regFirstJson(text) {
    const start = text.indexOf('{');
    if (start < 0) return null;
    let depth = 0; let inStr = false; let esc_ = false;
    for (let i = start; i < text.length; i++) {
        const c = text[i];
        if (esc_) { esc_ = false; continue; }
        if (c === '\\') { esc_ = true; continue; }
        if (c === '"') { inStr = !inStr; continue; }
        if (inStr) continue;
        if (c === '{') depth++;
        else if (c === '}' && --depth === 0) return text.slice(start, i + 1);
    }
    return null;
}

/** { ok, value } or { ok:false, code }. NO_JSON = nothing JSON-like, BAD_JSON = does not parse even after repair, BAD_SHAPE = no "updates".
 *  Tolerant like the main extractor (util.js): channel headers, <think>, fences, trailing commas, loose syntax and truncation are repaired. */
export function regParse(raw) {
    const cands = scanJsonCandidates(String(raw ?? ''));
    if (!cands.length) return { ok: false, code: 'NO_JSON' };
    let sawParse = false;
    for (const { raw: cand, complete } of [...cands].sort((a, b) => Number(b.complete) - Number(a.complete))) {
        const v = parseJsonLoose(cand);
        if (!v) continue;
        // A cut-off fragment is salvaged only if it recovered real data; an empty skeleton (e.g. `{"updates": {`)
        // must trigger the repair pass, not silently commit as "no changes".
        if (!complete && !((isObj(v.updates) && Object.keys(v.updates).length) || asArr(v.relationships).length)) continue;
        sawParse = true;
        if (isObj(v.updates)) return { ok: true, value: v };
    }
    return { ok: false, code: sawParse ? 'BAD_SHAPE' : 'BAD_JSON' };
}

/** JSON-schema form of the registry answer, for backends that honor json_schema. Character names are dynamic, so this is non-strict. */
export const REG_SCHEMA = {
    type: 'object',
    properties: {
        updates: { type: 'object', additionalProperties: { type: 'object', properties: Object.fromEntries([...REG_FIELDS, 'key_facts'].map((f) => [f, f === 'key_facts' ? { type: 'array', items: { type: 'string' } } : { type: 'string' }])), additionalProperties: false } },
        relationships: { type: 'array', items: { type: 'object', properties: { type: { type: 'string', enum: REG_REL_TYPES }, parent: { type: 'string' }, child: { type: 'string' }, a: { type: 'string' }, b: { type: 'string' }, label: { type: 'string' } }, required: ['type'], additionalProperties: false } },
    },
    required: ['updates'],
    additionalProperties: false,
};

async function regCallGrammar(prompt, reg) {
    const url = `${reg.koboldUrl.replace(/\/+$/, '')}/api/v1/generate`;
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 120000);
    let res;
    try {
        res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt, grammar: REG_GRAMMAR, max_length: reg.koboldMaxLength, max_context_length: reg.koboldMaxContext, temperature: 0.2, rep_pen: 1.0 }), signal: ctl.signal });
    } catch (e) {
        throw Object.assign(new Error(e.message), { code: e.name === 'AbortError' ? 'GRAMMAR_TIMEOUT' : 'GRAMMAR_UNREACHABLE' });
    } finally { clearTimeout(t); }
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { code: 'GRAMMAR_HTTP_ERROR' });
    return (await res.json())?.results?.[0]?.text ?? '';
}

async function regAsk({ system, user, tokenScale = 1 }) {
    const reg = regCfg();
    if (reg.koboldUrl) return regCallGrammar(`${system}\n\n${user}`, reg);
    const cfg = host.getSettings();
    // The repair pass gets a larger budget: a first answer cut off by the token limit would be cut off again at the same limit.
    const maxTokens = Math.min(16384, Math.round(reg.responseLength * tokenScale));
    const schema = cfg.useSchema ? REG_SCHEMA : null;
    return withTimeout(host.callExtractor(system, user, { ...cfg, maxTokens }, schema, false, 'character_registry'), Math.max(10, cfg.timeoutSec) * 1000, 'registry extractor');
}

const regRepair = (broken) => ({
    system: 'You repair broken JSON. Return ONLY the corrected JSON object, no prose, no code fences.',
    user: ['The following text was supposed to be one JSON object of the exact shape { "updates": { "<character name>": { "<field>": "<value>" } }, "relationships": [ ... ] }. It is not valid JSON, or the "updates" key is missing.', '', '### Broken output', broken].join('\n'),
});

export function regSetStatus(text, level = 'info') {
    regUi.status = { text, level };
    if ($) $('#ff5vst_panel .ff5reg_status').text(text).attr('data-level', level);
}

const REG_RETRY_AFTER = 3; // messages to wait before an automatic pass is retried after a failure

function regFail(code, err, raw, manual = true) {
    const [message, hint] = REG_ERRORS[code] || ['Unknown error', 'Check the browser console.'];
    console.error(`[VST] registry [${code}] ${message}`, err || '', raw !== undefined ? { raw } : '');
    regDebug.error = `${code}: ${message}`;
    regSetStatus(`✗ [${code}] ${message}. ${hint}`, 'error');
    if (!manual) regUi.retryAt = (getContext().chat || []).length + REG_RETRY_AFTER; // back off: a down backend is not hammered on every message
    if (!manual && code !== 'CHAT_CHANGED') toastr?.warning(`${message}. ${hint}`, 'Character registry', { timeOut: 8000 }); // an automatic pass has nobody watching the panel
}

/** One extraction pass. Never throws. Resolves to { ok, touched?, rels?, code? }. */
export async function regRun(manual = false) {
    if (regUi.busy) { if (manual) regSetStatus('An extraction is already running: wait for it to finish.', 'info'); return { ok: false, code: 'BUSY' }; }
    regUi.busy = true;
    if ($) $('#ff5vst_panel .ff5reg_rescan').prop('disabled', true);
    try { return await regRunInner(manual); }
    finally { regUi.busy = false; if ($) $('#ff5vst_panel .ff5reg_rescan').prop('disabled', false); }
}

async function regRunInner(manual) {
    const reg = regCfg();
    const ctx = getContext();
    const key = host.getChatKey();
    const chat = ctx.chat || [];
    if (!chat.length) { if (manual) regFail('NO_CHAT', null, undefined, manual); return { ok: false, code: 'NO_CHAT' }; }
    const slice = chat.slice(Math.max(0, chat.length - reg.extractionWindow));
    const prompt = regBuildPrompt(slice, regGet(), ctx.name1 || 'the user');
    Object.assign(regDebug, newDebug(), { when: new Date().toLocaleTimeString(), system: prompt.system, user: prompt.user, attempts: 1 });
    regSetStatus(reg.koboldUrl ? 'Extracting characters (grammar-constrained)…' : 'Extracting characters…', 'info');

    let raw;
    try { raw = await regAsk(prompt); } catch (e) {
        const code = String(e.code || '').startsWith('GRAMMAR_') ? e.code : 'GENERATION_FAILED';
        regFail(code, e, undefined, manual); return { ok: false, code };
    }
    regDebug.raw = String(raw ?? '');
    if (!String(raw ?? '').trim()) { regFail('EMPTY_RESPONSE', null, undefined, manual); return { ok: false, code: 'EMPTY_RESPONSE' }; }

    let parsed = regParse(raw);
    if (!parsed.ok) { // one repair pass before an error is shown (grammar mode should never need it)
        regSetStatus('First answer was not usable: retrying with a repair pass…', 'info');
        regDebug.attempts = 2;
        try { const fixed = await regAsk({ ...regRepair(String(raw)), tokenScale: 1.5 }); const p2 = regParse(fixed); if (p2.ok) { parsed = p2; regDebug.raw = String(fixed); } } catch { /* report the original failure */ }
    }
    if (!parsed.ok) { regFail(parsed.code, null, raw, manual); return { ok: false, code: parsed.code }; }
    if (host.getChatKey() !== key) { regFail('CHAT_CHANGED', null, undefined, manual); return { ok: false, code: 'CHAT_CHANGED' }; }

    const r = regGet(); // a FRESH read: edits made during the call must survive
    let touched = 0; let rels = 0;
    const out = {};
    const tracked = host.getState();
    try { touched = regMerge(r, parsed.value, regKnownNames(tracked), out, { aliases: tracked.aliases, ignored: tracked.ignored }); rels = regMergeRels(r, parsed.value.relationships); } catch (e) { regFail('MERGE_FAILED', e, undefined, manual); return { ok: false, code: 'MERGE_FAILED' }; }
    try { r.lastExtractedIndex = chat.length; regSave(r); } catch (e) { regFail('SAVE_FAILED', e, undefined, manual); return { ok: false, code: 'SAVE_FAILED' }; }
    regUi.retryAt = 0;
    regInject(); regRerender(true);
    regSetStatus(`✓ Registry updated (${touched} character(s), ${rels} relationship(s) touched).${out.ambiguous ? ` Skipped (fits several characters): ${out.ambiguous.join(', ')}.` : ''}`, 'ok');
    if (!manual) toastr?.info(`${touched} character(s) and ${rels} relationship(s) updated.`, 'Character registry', { timeOut: 2500 });
    return { ok: true, touched, rels };
}

/** Fires an extraction when N messages have passed since the last one. */
export function regCheckAuto() {
    const reg = regCfg();
    if (!regActive() || !reg.autoExtract) return false;
    const n = (getContext().chat || []).length;
    if (n < regUi.retryAt) return false;
    const r = regGet();
    if (r.lastExtractedIndex > n) { r.lastExtractedIndex = n; regSave(r); } // messages were deleted: count from the shorter chat, or extraction would stall until it regrew
    if (n - r.lastExtractedIndex < reg.extractEveryN) return false;
    regRun(false);
    return true;
}

/** Runs the auto check once the state extractor has finished, so the two calls never overlap. */
export function regSchedule() {
    const key = host.getChatKey();
    host.afterQueue(() => { if (host.getChatKey() !== key) return; regCheckAuto(); regRefreshStamp(); });
}

/* ---------- injection ---------- */

export function regLine(name, e, userName = 'you') {
    const f = e.fields;
    const parts = [];
    const id = [f.age ? `${f.age} y/o` : null, f.pronouns, f.species, f.height].filter(Boolean);
    if (id.length) parts.push(id.join(', '));
    if (f.physique) parts.push(`Build: ${f.physique}`);
    if (f.relationship_to_user) parts.push(`Relationship to ${userName}: ${f.relationship_to_user}`);
    if (f.status) parts.push(`Status: ${f.status}`);
    if (f.weight) parts.push(`Weight: ${f.weight}`);
    if (Array.isArray(f.key_facts) && f.key_facts.length) parts.push(`Facts: ${f.key_facts.join('; ')}`);
    return `${name}: ${parts.join('. ')}`;
}
const regHasData = (e) => REG_FIELDS.some((f) => { const v = e.fields[f]; return Array.isArray(v) ? v.length > 0 : !!v; }) || (e.fields.key_facts || []).length > 0;

const regRecentText = (n) => (getContext().chat || []).slice(-n).map((m) => host.stripBlocks(m.mes ?? '')).join('\n');

/**
 * The three blocks the narrator reads (empty strings when there is nothing to say), plus how many characters the cap left out.
 * Priority for the registry block: pinned, then named in the recent messages, then the rest (alphabetical). mode "recent" drops the rest
 * up front; maxChars drops from the end until the block fits. Critical constraints and world notes are never filtered or capped.
 */
export function regTexts(r, userName = 'you', { mode = 'all', maxChars = 0, recent = '' } = {}) {
    const lower = recent.toLowerCase();
    const rank = (n, e) => (e.pinned ? 0 : regAppears(n, lower) ? 1 : 2);
    let list = Object.entries(r.entities).filter(([, e]) => e.included && regHasData(e));
    if (mode === 'recent') list = list.filter(([n, e]) => rank(n, e) < 2);
    list.sort(([an, ae], [bn, be]) => rank(an, ae) - rank(bn, be) || an.localeCompare(bn));
    const render = (l, restrict) => {
        const shown = new Set(l.map(([n]) => n));
        const rels = r.relationships.filter((x) => regRelPeople(x).every((p) => r.entities[p]?.included && (!restrict || shown.has(p)))).map(regRelSentence);
        return [l.length && ['[Character Registry]', ...l.map(([n, e]) => regLine(n, e, userName)), '[/Character Registry]'].join('\n'),
            rels.length && ['[Relationships]', ...rels, '[/Relationships]'].join('\n')].filter(Boolean).join('\n');
    };
    let omitted = 0;
    let registry = render(list, mode === 'recent');
    while (maxChars > 0 && list.length > 1 && registry.length > maxChars) { list = list.slice(0, -1); omitted++; registry = render(list, true); }
    const notes = String(r.worldNotes?.text || '').trim();
    const crit = Object.entries(r.entities).filter(([, e]) => e.included).flatMap(([n, e]) => (e.criticalFacts || []).filter(Boolean).map((c) => `MUST NOT be contradicted — ${n}: ${c}.`));
    return {
        registry, omitted,
        world: notes ? `[World Info]\n${notes}\n[/World Info]` : '',
        critical: crit.length ? ['[Critical Constraints]', ...crit, '[/Critical Constraints]'].join('\n') : '',
    };
}

/** What is injected right now, from the saved registry and the settings. */
export function regPlan() {
    const reg = regCfg();
    const needRecent = reg.injectMode === 'recent' || reg.injectMaxChars > 0;
    return regTexts(regGet(), getContext().name1 || 'you', { mode: reg.injectMode, maxChars: reg.injectMaxChars, recent: needRecent ? regRecentText(reg.injectRecent) : '' });
}

export function regInject() {
    try {
        const ctx = getContext();
        const reg = regCfg();
        const t = regActive() ? regPlan() : { registry: '', world: '', critical: '' };
        const role = extension_prompt_roles.SYSTEM;
        ctx.setExtensionPrompt(REG_PROMPT, t.registry, extension_prompt_types.IN_CHAT, reg.injectionDepth, false, role);
        ctx.setExtensionPrompt(REG_WORLD_PROMPT, t.world, extension_prompt_types.IN_PROMPT, 0, false, role); // next to the scenario, not in the rolling chat depth
        ctx.setExtensionPrompt(REG_CRIT_PROMPT, t.critical, extension_prompt_types.IN_CHAT, reg.criticalDepth, false, role);
    } catch (e) { console.warn('[VST] REGISTRY_INJECT_FAILED', e); }
}

/* ---------- export for the Height Comparison chart ---------- */

export function regHeightChart(r, rnd = Math.random) {
    const rows = Object.entries(r.entities).filter(([, e]) => regNum(e.fields.height) !== null).sort(([a], [b]) => a.localeCompare(b));
    const stencil = (e) => (e.fields.sex === 'male' ? 'figure-male' : e.fields.sex === 'female' ? REG_STENCILS_F[Math.floor(rnd() * REG_STENCILS_F.length)] : 'figure');
    return { settings: { unit: 'metric', pxPerCm: 2.0 }, entries: rows.map(([name, e], i) => ({ id: `crt_${i}_${Date.now()}`, name, heightCm: Number(regNum(e.fields.height)), color: REG_COLORS[i % REG_COLORS.length], stencil: stencil(e), customImage: null })) };
}

/**
 * Two registry entries that turned out to be one character: `into` keeps its own values and takes whatever it lacks from `from` (fields, key facts,
 * constraints, locks, flags); relationships and queued conflicts are re-pointed; `from` is removed.
 */
export function regMergeEntity(r, fromName, intoName) {
    const from = regResolveName(r, fromName);
    const into = regResolveName(r, intoName);
    if (!from || !into || from === into) return { ok: false, error: 'Pick two different tracked characters.' };
    const a = r.entities[from];
    const b = regEnsure(r, into);
    for (const [f, v] of Object.entries(a.fields || {})) if (f !== 'key_facts' && (b.fields[f] === undefined || b.fields[f] === '') && v !== undefined && v !== '') b.fields[f] = v;
    regMergeFacts(b, a.fields?.key_facts);
    b.criticalFacts = [...new Set([...(b.criticalFacts || []), ...(a.criticalFacts || [])])];
    for (const [f, on] of Object.entries(a.locks || {})) if (on) b.locks[f] = true;
    b.pinned = !!(b.pinned || a.pinned);
    b.excludeFromExtraction = !!(b.excludeFromExtraction || a.excludeFromExtraction);
    b.included = b.included !== false && a.included !== false;
    const seen = new Set();
    r.relationships = r.relationships.map((x) => {
        const rel = { ...x };
        for (const k of ['a', 'b', 'parent', 'child']) if (rel[k] === from) rel[k] = into;
        return rel;
    }).filter((x) => {
        const people = regRelPeople(x);
        if (people[0] === people[1]) return false; // a relationship with themselves
        const key = regRelKey(x);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
    for (const c of r.pendingConflicts) if (c.entity === from) c.entity = into;
    for (const c of r.pendingRelationshipConflicts) if (c.proposedEdge) for (const k of ['a', 'b', 'parent', 'child']) if (c.proposedEdge[k] === from) c.proposedEdge[k] = into;
    delete r.entities[from];
    return { ok: true, message: `Merged ${from} into ${into}.` };
}

/* ---------- edits: pure functions on a registry, each returns { ok, message? | error? }; the panel handlers only call these ---------- */

const ok = (message) => ({ ok: true, message });
const fail = (error) => ({ ok: false, error });
const gone = (name) => fail(`"${name}" no longer exists.`);
const entityOf = (r, name) => (r.entities[name] ? regEnsure(r, name) : null);
const FLAGS = ['included', 'excludeFromExtraction', 'pinned'];

export function regSetField(r, name, field, raw, autoLock = true) {
    const e = entityOf(r, name);
    if (!e) return gone(name);
    if (REG_UNITS[field]) {
        const v = regMeasure(raw, REG_UNITS[field]);
        if (String(raw).trim() && !v) return fail(`"${field}" needs a number (e.g. 175): not saved.`);
        e.fields[field] = v ?? '';
    } else {
        const wasEmpty = e.fields[field] === undefined || e.fields[field] === '';
        e.fields[field] = raw;
        if (wasEmpty && raw && REG_AUTO_LOCK.includes(field) && autoLock) e.locks[field] = true;
    }
    return ok();
}
export function regSetLock(r, name, field, on) { const e = entityOf(r, name); if (!e) return gone(name); e.locks[field] = !!on; return ok(); }
export function regSetFlag(r, name, flag, on) {
    const e = entityOf(r, name);
    if (!e) return gone(name);
    if (!FLAGS.includes(flag)) return fail(`Unknown setting "${flag}".`);
    e[flag] = !!on;
    return ok();
}
export function regAddEntity(r, raw, known = []) {
    const name = String(raw ?? '').trim();
    if (!name) return fail('Type a name first.');
    const m = regMatchName(name, [...Object.keys(r.entities), ...known]);
    if (m.name && r.entities[m.name]) return fail(`"${name}" is already tracked as "${m.name}": edit that entry instead.`);
    if (m.ambiguous) return fail(`"${name}" fits several tracked characters: use the full name.`);
    regEnsure(r, m.name ?? name);
    return ok(`Added "${m.name ?? name}". Fill in fields, or wait for the next extraction.`);
}
/** Removes the character and everything that points at them (relationships, queued conflicts). */
export function regDeleteEntity(r, name) {
    if (!r.entities[name]) return gone(name);
    delete r.entities[name];
    const dead = r.relationships.filter((x) => regRelPeople(x).includes(name)).map((x) => x.id);
    r.relationships = r.relationships.filter((x) => !dead.includes(x.id));
    r.pendingConflicts = r.pendingConflicts.filter((c) => c.entity !== name);
    r.pendingRelationshipConflicts = r.pendingRelationshipConflicts.filter((c) => !dead.includes(c.relationshipId) && !(c.proposedEdge && regRelPeople(c.proposedEdge).includes(name)));
    return ok(`Deleted "${name}"${dead.length ? ` and ${dead.length} relationship(s)` : ''}.`);
}
/** kind: "key_facts" (extraction may add more) or "criticalFacts" (manual only). A manual add is never trimmed by the key-fact cap. */
export function regAddFact(r, name, kind, raw) {
    const e = entityOf(r, name);
    const text = String(raw ?? '').trim();
    if (!e) return gone(name);
    if (!text) return fail('Type the text first.');
    const list = kind === 'criticalFacts' ? (e.criticalFacts ??= []) : (e.fields.key_facts ??= []);
    if (!list.some((x) => x.toLowerCase() === text.toLowerCase())) list.push(text);
    return ok();
}
export function regRemoveFact(r, name, kind, index) {
    const e = entityOf(r, name);
    if (!e) return gone(name);
    (kind === 'criticalFacts' ? e.criticalFacts : e.fields.key_facts)?.splice(index, 1);
    return ok();
}
export function regResolveConflict(r, id, accept) {
    const i = r.pendingConflicts.findIndex((c) => c.id === id);
    if (i < 0) return fail('That conflict was already resolved.');
    const c = r.pendingConflicts[i];
    if (accept && r.entities[c.entity]) regEnsure(r, c.entity).fields[c.field] = c.newValue;
    r.pendingConflicts.splice(i, 1);
    return ok();
}
export function regResolveRelConflict(r, id, accept) {
    const i = r.pendingRelationshipConflicts.findIndex((c) => c.id === id);
    if (i < 0) return fail('That conflict was already resolved.');
    const c = r.pendingRelationshipConflicts[i];
    if (accept && c.isNewContradictingEdge) { r.relationships = r.relationships.filter((x) => x.id !== c.relationshipId); r.relationships.push({ id: regId(), ...c.proposedEdge, locked: false }); }
    else if (accept) { const rel = r.relationships.find((x) => x.id === c.relationshipId); if (rel) rel.label = c.newLabel; }
    r.pendingRelationshipConflicts.splice(i, 1);
    return ok();
}
/** A manual relationship always wins over a lock (it is the user's own decision). */
export function regAddRelationship(r, a, b, label) {
    const [A, B, text] = [regResolveName(r, a), regResolveName(r, b), String(label ?? '').trim()];
    if (!A || !B) return fail('Pick both characters.');
    if (A === B) return fail('A character cannot have a relationship with themselves.');
    if (!text) return fail('Describe the relationship (e.g. "is rivals with").');
    const rel = { type: 'other', a: A, b: B, label: text };
    const i = r.relationships.findIndex((x) => regRelKey(x) === regRelKey(rel));
    if (i < 0) r.relationships.push({ id: regId(), ...rel, locked: false }); else r.relationships[i] = { ...r.relationships[i], ...rel };
    return ok(`Added: ${regRelSentence(rel)}`);
}
const relOf = (r, id) => r.relationships.find((x) => x.id === id);
export function regSetRelLock(r, id, on) { const x = relOf(r, id); if (!x) return fail('That relationship no longer exists.'); x.locked = !!on; return ok(); }
export function regSetRelLabel(r, id, text) { const x = relOf(r, id); if (!x) return fail('That relationship no longer exists.'); x.label = String(text ?? ''); return ok(); }
export function regDeleteRel(r, id) { r.relationships = r.relationships.filter((x) => x.id !== id); return ok(); }
export function regSetNotes(r, text) {
    if (r.worldNotes.locked) return fail('The world notes are locked.');
    r.worldNotes = { ...r.worldNotes, text: String(text ?? '') };
    return ok();
}
export function regSetNotesLock(r, on) { r.worldNotes = { ...r.worldNotes, locked: !!on }; return ok(); }

/* ---------- settings (global; shown in the extension drawer) ---------- */

export function registrySettingsHtml() {
    const c = regCfg();
    return chk('ff5vst_s_rg_auto', c.autoExtract, 'Extract automatically')
        + chk('ff5vst_s_rg_lock', c.autoLock, 'Auto-lock identity fields on first set', 'Locks name, sex, pronouns and species the first time each gets a value; a later disagreeing proposal goes to the conflict queue.')
        + row('Extract every N messages', nin('ff5vst_s_rg_n', 5, 500, c.extractEveryN))
        + row('Messages sent per pass', nin('ff5vst_s_rg_win', 5, 500, c.extractionWindow))
        + row('Response length (tokens)', nin('ff5vst_s_rg_len', 128, 16384, c.responseLength, 128))
        + '<div class="ff5set_sub">What the narrator gets <small>prompt size</small></div>'
        + row('Inject characters', `<select id="ff5vst_s_rg_mode" class="text_pole ff5set_ctl"><option value="all"${c.injectMode === 'all' ? ' selected' : ''}>all of them</option><option value="recent"${c.injectMode === 'recent' ? ' selected' : ''}>only recent + pinned</option></select>`, 'Recent = named in the last messages, plus pinned characters. Critical constraints and world notes are always injected.')
        + row('Recent window (messages)', nin('ff5vst_s_rg_recent', 1, 100, c.injectRecent))
        + row('Prompt cap (characters, 0 = none)', nin('ff5vst_s_rg_cap', 0, 100000, c.injectMaxChars, 500), 'Upper size of the registry block. Over it, characters are left out: unpinned and not-recent first. About 4 characters per token.')
        + row('Registry injection depth', nin('ff5vst_s_rg_depth', 0, 20, c.injectionDepth))
        + row('Critical constraints depth', nin('ff5vst_s_rg_cdepth', 0, 20, c.criticalDepth), 'Closer than the registry depth: for facts that must win the very next sentence.')
        + '<div class="ff5set_sub">KoboldCPP grammar mode <small>optional: valid-JSON extraction</small></div>'
        + row('KoboldCPP URL', `<input type="text" id="ff5vst_s_rg_kurl" class="text_pole ff5set_ctl" placeholder="http://127.0.0.1:5001" value="${esc(c.koboldUrl)}">`, 'Switches the registry extraction to KoboldCPP grammar-constrained generation. Leave blank to use the extractor connection above.')
        + row('Max context', nin('ff5vst_s_rg_kctx', 512, 200000, c.koboldMaxContext))
        + row('Max response', nin('ff5vst_s_rg_klen', 64, 8000, c.koboldMaxLength));
}

/** [element id, setting, min, max, default, what to refresh]: one table for every number box. */
const NUMBER_SETTINGS = [
    ['ff5vst_s_rg_n', 'extractEveryN', 5, 500, 30, () => regRerender(true)], ['ff5vst_s_rg_win', 'extractionWindow', 5, 500, 40],
    ['ff5vst_s_rg_len', 'responseLength', 128, 16384, 2048], ['ff5vst_s_rg_recent', 'injectRecent', 1, 100, 10, 'inject'],
    ['ff5vst_s_rg_cap', 'injectMaxChars', 0, 100000, 6000, 'inject'], ['ff5vst_s_rg_depth', 'injectionDepth', 0, 20, 1, 'inject'],
    ['ff5vst_s_rg_cdepth', 'criticalDepth', 0, 20, 0, 'inject'], ['ff5vst_s_rg_kctx', 'koboldMaxContext', 512, 200000, 8192], ['ff5vst_s_rg_klen', 'koboldMaxLength', 64, 8000, 512],
];

export function bindRegistrySettings() {
    const set = (key, value, refresh) => { regCfg()[key] = value; saveSettingsDebounced(); if (refresh) { regInject(); regRerender(true); } };
    $('#ff5vst_s_rg_auto').on('change', function () { set('autoExtract', this.checked); });
    $('#ff5vst_s_rg_lock').on('change', function () { set('autoLock', this.checked); });
    $('#ff5vst_s_rg_kurl').on('change', function () { set('koboldUrl', String(this.value || '').trim()); });
    $('#ff5vst_s_rg_mode').on('change', function () { set('injectMode', this.value === 'recent' ? 'recent' : 'all', true); });
    for (const [id, key, lo, hi, def, after] of NUMBER_SETTINGS) {
        $(`#${id}`).on('change', function () {
            const v = parseInt(this.value, 10);
            set(key, clamp(Number.isFinite(v) ? v : def, lo, hi), after === 'inject');
            if (typeof after === 'function') after();
        });
    }
}

/* ---------- panel ---------- */

/** Header text of the registry section: when it last ran and when the next automatic pass is due. */
export function regStamp() {
    const reg = regCfg();
    const done = regGet().lastExtractedIndex;
    const total = (getContext().chat || []).length;
    const head = done ? `updated at message ${done}` : 'not run yet';
    if (!reg.autoExtract) return `${head} · auto-extract off`;
    const left = Math.max(0, reg.extractEveryN - (total - Math.min(done, total)));
    return `${head} · ${left ? `next pass in ${left} message${left === 1 ? '' : 's'}` : 'next pass is due'}`;
}
const regRefreshStamp = () => { if ($) $('#ff5vst_panel details[data-sec="registry"] > summary .ff5vst_turn').text(regStamp()); };

export const regBadge = () => { const r = regGet(); const w = r.pendingConflicts.length + r.pendingRelationshipConflicts.length; return `${Object.keys(r.entities).length}${w ? ` ⚠${w}` : ''}`; };

const show = (v) => esc(Array.isArray(v) ? v.join('; ') : v ?? '');

function regFieldRow(name, field, value, locked) {
    const [n, f] = [esc(name), esc(field)];
    const id = `ff5reg_f_${n}_${f}`;
    const attrs = `id="${id}" class="text_pole ff5reg_field_input" data-entity="${n}" data-field="${f}"`;
    const lock = `<label class="ff5reg_lock" title="Lock: a later proposed change is queued as a conflict instead of applied."><input type="checkbox" class="ff5reg_lock_toggle" data-entity="${n}" data-field="${f}"${locked ? ' checked' : ''}> lock</label>`;
    const input = field === 'sex'
        ? `<select ${attrs}>${REG_SEX.map((o) => `<option value="${o}"${(value || '') === o ? ' selected' : ''}>${o ? o[0].toUpperCase() + o.slice(1) : '(unset)'}</option>`).join('')}</select>`
        : REG_UNITS[field]
            ? `<span class="ff5reg_unit"><input type="text" inputmode="decimal" ${attrs} value="${esc(regNum(value) ?? '')}" placeholder="e.g. 175"><i>${REG_UNITS[field]}</i></span>`
            : `<input type="text" ${attrs} value="${show(value)}">`;
    return `<div class="ff5reg_row"><label for="${id}">${f}</label>${input}${lock}</div>`;
}

function regFactsBlock(name, items, { kind, title, hint, ph }) {
    const n = esc(name);
    const rows = items.map((t, i) => `<div class="ff5reg_item"><span>${esc(t)}</span><button class="ff5vst_btn_s ff5reg_fact_del" data-entity="${n}" data-kind="${kind}" data-index="${i}">Delete</button></div>`).join('');
    return `<div class="ff5reg_group ff5reg_${kind === 'criticalFacts' ? 'cf' : 'kf'}_group"><em>${title}</em><div class="ff5vst_muted">${hint}</div>${rows || '<div class="ff5vst_muted">None yet.</div>'}<div class="ff5reg_add"><input type="text" class="text_pole ff5reg_fact_input" data-entity="${n}" data-kind="${kind}" placeholder="${esc(ph)}"><button class="ff5vst_btn_s ff5reg_fact_add" data-entity="${n}" data-kind="${kind}">Add</button></div></div>`;
}

const FLAG_LABELS = [['included', 'include in context', 'Off: this character is never told to the narrator.'], ['pinned', 'pinned', 'Always injected first, and the last to be cut by the prompt cap or the recent-only mode.'], ['excludeFromExtraction', 'exclude from extraction', 'Skip this character during extraction (permanent background characters). Does not affect injection.']];

function regEntityCard(name, e, relCount) {
    const n = esc(name);
    const collapsed = !regUi.expanded.has(name);
    const f = e.fields;
    const cn = (e.criticalFacts || []).length;
    const bits = [f.sex, f.age ? `${f.age}y` : null, f.height || null, relCount && `${relCount} relationship${relCount === 1 ? '' : 's'}`, cn && `${cn} constraint${cn === 1 ? '' : 's'}`].filter(Boolean);
    const badges = (e.pinned ? '<span class="ff5reg_flag" title="Pinned">📌</span>' : '') + (e.included === false ? '<span class="ff5reg_flag" title="Not injected into context">🙈</span>' : '') + (e.excludeFromExtraction ? '<span class="ff5reg_flag" title="Excluded from extraction">🚫</span>' : '');
    const toggles = FLAG_LABELS.map(([flag, label, tip]) => `<label title="${esc(tip)}"><input type="checkbox" class="ff5reg_flag_toggle" data-entity="${n}" data-flag="${flag}"${e[flag] ? ' checked' : ''}> ${label}</label>`).join('');
    const body = collapsed ? '' : `<div class="ff5reg_toggles">${toggles}</div>`
        + `<div class="ff5reg_group"><em>Identity</em>${REG_IDENTITY.map((k) => regFieldRow(name, k, f[k], !!e.locks[k])).join('')}</div>`
        + `<div class="ff5reg_group"><em>Story state</em>${REG_STATE.map((k) => regFieldRow(name, k, f[k], !!e.locks[k])).join('')}</div>`
        + regFactsBlock(name, f.key_facts || [], { kind: 'key_facts', title: 'Key facts', hint: `Extraction can add a fact, never rewrite or drop one. Capped at ${REG_MAX_FACTS} for extracted facts, oldest drops first.`, ph: 'e.g. distrusts merchants after being cheated' })
        + regFactsBlock(name, e.criticalFacts || [], { kind: 'criticalFacts', title: 'Critical constraints (manual, never touched by extraction)', hint: 'Injected as an explicit "MUST NOT be contradicted" rule, closer to the end of the prompt. Short and concrete, with the consequence.', ph: 'e.g. cannot fit inside buildings or doorways: he is 50m tall' });
    return `<div class="ff5reg_card${collapsed ? ' collapsed' : ''}" data-entity="${n}"><div class="ff5reg_head"><span class="ff5reg_zone" title="${collapsed ? 'Expand' : 'Collapse'}"><span class="ff5reg_chev">${collapsed ? '▸' : '▾'}</span><b>${n}</b>${badges}${collapsed ? `<span class="ff5reg_sum">${bits.length ? esc(bits.join(' · ')) : 'no details yet'}</span>` : ''}</span><button class="ff5vst_btn_s ff5reg_del_entity" data-entity="${n}">Delete</button></div>${body}</div>`;
}

function regRelRow(rel) {
    const id = esc(rel.id);
    return `<div class="ff5reg_rel" data-id="${id}"><div class="ff5reg_relsent">${esc(regRelSentence(rel))}</div>${rel.type === 'other' ? `<input type="text" class="text_pole ff5reg_rel_label" data-id="${id}" value="${esc(rel.label || '')}" placeholder="e.g. is mentor to">` : ''}<label class="ff5reg_lock" title="Lock: a contradicting proposal is queued for you instead of applied."><input type="checkbox" class="ff5reg_rel_lock" data-id="${id}"${rel.locked ? ' checked' : ''}> lock</label><button class="ff5vst_btn_s ff5reg_rel_del" data-id="${id}">Delete</button></div>`;
}

const regSub = (id, title, body, badge = '') => `<details class="ff5reg_sub" data-regsec="${id}"${regUi.openSecs.has(id) ? ' open' : ''}><summary>${title}${badge ? ` <span class="ff5vst_badge">${esc(badge)}</span>` : ''}</summary><div class="ff5reg_subbody">${body}</div></details>`;
const conflictRow = (text, id, okCls, noCls, okLabel, noLabel) => `<div class="ff5reg_conf">${text} <button class="ff5vst_btn_s ${okCls}" data-id="${esc(id)}">${okLabel}</button> <button class="ff5vst_btn_s ${noCls}" data-id="${esc(id)}">${noLabel}</button></div>`;

export function registryInner() {
    const r = regGet();
    const reg = regCfg();
    const names = Object.keys(r.entities).sort();
    const relCount = {};
    for (const rel of r.relationships) for (const p of regRelPeople(rel)) relCount[p] = (relCount[p] || 0) + 1;
    const opts = (ph) => `<option value="" disabled selected>${ph}</option>${names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('')}`;
    const warn = (title, rows) => (rows ? `<div class="ff5reg_warnh">⚠ ${title}</div>${rows}` : '');
    const conflicts = warn(`Pending conflicts on locked fields (${r.pendingConflicts.length})`, r.pendingConflicts.map((c) => conflictRow(`<b>${esc(c.entity)}.${esc(c.field)}</b> is locked at "${show(c.oldValue)}"; extraction proposed "${show(c.newValue)}".`, c.id, 'ff5reg_c_ok', 'ff5reg_c_no', 'Accept new value', 'Keep locked value')).join(''));
    const relConflicts = warn(`Pending relationship conflicts (${r.pendingRelationshipConflicts.length})`, r.pendingRelationshipConflicts.map((c) => conflictRow(`Locked: "${esc(c.oldSentence)}"; extraction proposed "${esc(c.newSentence)}".`, c.id, 'ff5reg_rc_ok', 'ff5reg_rc_no', 'Accept new', 'Keep existing')).join(''));
    const plan = regPlan();
    const planNote = (plan.omitted ? `<div class="ff5reg_warnh">⚠ ${plan.omitted} character(s) left out of the prompt: the cap is ${reg.injectMaxChars} characters. Pin characters to keep them, or raise the cap in the extension settings.</div>` : '')
        + (reg.injectMode === 'recent' ? `<div class="ff5vst_muted">Only characters named in the last ${reg.injectRecent} messages, and pinned ones, are injected.</div>` : '');
    const list = names.length
        ? (names.length > 1 ? '<div class="ff5vst_muted"><a href="#" class="ff5reg_expand">Expand all</a> · <a href="#" class="ff5reg_collapse">Collapse all</a></div>' : '') + names.map((n) => regEntityCard(n, r.entities[n], relCount[n] || 0)).join('')
        : '<span class="ff5vst_muted">No characters tracked yet. Send some messages, hit Rescan, or add them from your bonds and party.</span>';
    const chars = `<div class="ff5reg_add"><input type="text" class="text_pole ff5reg_new_name" placeholder="Character name (if a scan missed them)"><button class="ff5vst_btn_s ff5reg_add_entity">Add</button></div>`
        + `<div class="ff5vst_ctrls"><button class="ff5vst_btn_s ff5reg_seed" title="Add every NPC the tracker already knows (bonds, party, named foes) as an empty entry">＋ From bonds &amp; party</button><a href="#" class="ff5reg_heights" title="Downloads height-comparison.json for the standalone Height Comparison page">Data-only JSON</a></div>${conflicts}${list}`;
    const rels = `<div class="ff5vst_muted">How tracked characters relate to EACH OTHER (not to you: that is each character's own field). One shared entry per relationship, so two cards can never contradict.</div>${relConflicts}${r.relationships.map(regRelRow).join('') || '<span class="ff5vst_muted">No relationships tracked yet.</span>'}`
        + `<div class="ff5reg_add"><select class="text_pole ff5reg_rel_a">${opts('First person')}</select><input type="text" class="text_pole ff5reg_rel_phrase" placeholder="e.g. is rivals with"><select class="text_pole ff5reg_rel_b">${opts('Second person')}</select><button class="ff5vst_btn_s ff5reg_rel_add">Add</button></div>`;
    const notes = `<div class="ff5vst_muted">Freeform, written by you, never touched by extraction. Injected next to the scenario, not in the rolling chat depth.</div><textarea class="text_pole ff5reg_notes" rows="4" placeholder="e.g. Setting: Ancient Greece, 430 BCE. City: Athens."${r.worldNotes.locked ? ' readonly' : ''}>${esc(r.worldNotes.text || '')}</textarea><label class="ff5reg_lock"><input type="checkbox" class="ff5reg_notes_lock"${r.worldNotes.locked ? ' checked' : ''}> Lock (prevent edits)</label>`;
    return `<div class="ff5vst_ctrls"><button class="ff5vst_btn_s ff5reg_rescan" title="Run the registry extractor now">↻ Rescan now</button><span class="ff5vst_muted">every ${reg.extractEveryN} messages · settings in the extension drawer</span></div><div class="ff5reg_status" data-level="${esc(regUi.status.level)}">${esc(regUi.status.text)}</div>${planNote}`
        + regSub('chars', 'Tracked characters', chars, String(names.length)) + regSub('rels', 'Relationships', rels, String(r.relationships.length)) + regSub('notes', 'World notes', notes);
}

export function registryBody(s, ed) { return ed ? `<div class="ff5reg_root">${registryInner()}</div>` : ''; }

/** True while the user is typing in a registry field: a refresh then would wipe the keystrokes. */
function regTyping() {
    if (typeof document === 'undefined') return false;
    const a = document.activeElement;
    if (!a || !a.closest?.('#ff5vst_panel .ff5reg_root')) return false;
    return a.tagName === 'TEXTAREA' || a.tagName === 'SELECT' || (a.tagName === 'INPUT' && ['text', 'number', 'search', ''].includes(a.type));
}

/** Redraw just the registry section (and its badge). `force` is for handlers that run on blur / after a click. */
export function regRerender(force = false) {
    if (!$) return;
    const $root = $('#ff5vst_panel .ff5reg_root');
    if (!$root.length) return;
    if (!force && regTyping()) { regUi.dirty = true; return; }
    $root.html(registryInner());
    $('#ff5vst_panel details[data-sec="registry"] > summary .ff5vst_badge').text(regBadge());
    regRefreshStamp();
}

/** Fresh read -> change -> save -> inject -> redraw, with the outcome shown in the status line. The only way the panel changes the registry. */
function regEdit(change) {
    const r = regGet();
    const res = change(r) ?? ok();
    if (res.ok) { regSave(r); regInject(); }
    if (res.message || res.error) regSetStatus(res.message ?? res.error, res.ok ? 'ok' : 'error');
    regRerender(true);
    return res;
}

export function bindRegistryActions() {
    const $p = $('#ff5vst_panel');
    const at = (el, k) => String($(el).attr(k) ?? '');
    const [who, kind, field, flag] = ['data-entity', 'data-kind', 'data-field', 'data-flag'].map((k) => (el) => at(el, k));
    const row = (el, sel) => $(el).closest('.ff5reg_add').find(sel).val();

    document.getElementById('ff5vst_panel').addEventListener('toggle', (e) => {
        const d = e.target;
        if (d?.classList?.contains('ff5reg_sub')) { const id = d.dataset.regsec; if (d.open) regUi.openSecs.add(id); else regUi.openSecs.delete(id); }
    }, true);
    $p.on('focusout', () => setTimeout(() => { if (regUi.dirty && !regTyping()) { regUi.dirty = false; host.renderPanel(); } }, 0));

    // [event, selector, change(registry, element)]: every row is one call into the pure edit functions above
    const EDITS = [
        ['change', '.ff5reg_field_input', (r, el) => regSetField(r, who(el), field(el), $(el).val(), regCfg().autoLock)],
        ['change', '.ff5reg_lock_toggle', (r, el) => regSetLock(r, who(el), field(el), el.checked)],
        ['change', '.ff5reg_flag_toggle', (r, el) => regSetFlag(r, who(el), flag(el), el.checked)],
        ['click', '.ff5reg_fact_add', (r, el) => regAddFact(r, who(el), kind(el), $(el).siblings('.ff5reg_fact_input').val())],
        ['click', '.ff5reg_fact_del', (r, el) => regRemoveFact(r, who(el), kind(el), Number(at(el, 'data-index')))],
        ['click', '.ff5reg_add_entity', (r, el) => regAddEntity(r, $(el).siblings('.ff5reg_new_name').val(), regKnownNames(host.getState()))],
        ['click', '.ff5reg_seed', (r) => { const n = regSeed(r, host.getState()); return ok(n ? `Added ${n} character(s) from bonds and party.` : 'Every NPC the tracker knows is already in the registry.'); }],
        ['click', '.ff5reg_c_ok', (r, el) => regResolveConflict(r, at(el, 'data-id'), true)],
        ['click', '.ff5reg_c_no', (r, el) => regResolveConflict(r, at(el, 'data-id'), false)],
        ['click', '.ff5reg_rc_ok', (r, el) => regResolveRelConflict(r, at(el, 'data-id'), true)],
        ['click', '.ff5reg_rc_no', (r, el) => regResolveRelConflict(r, at(el, 'data-id'), false)],
        ['click', '.ff5reg_rel_add', (r, el) => regAddRelationship(r, row(el, '.ff5reg_rel_a'), row(el, '.ff5reg_rel_b'), row(el, '.ff5reg_rel_phrase'))],
        ['change', '.ff5reg_rel_lock', (r, el) => regSetRelLock(r, at(el, 'data-id'), el.checked)],
        ['change', '.ff5reg_rel_label', (r, el) => regSetRelLabel(r, at(el, 'data-id'), $(el).val())],
        ['click', '.ff5reg_rel_del', (r, el) => regDeleteRel(r, at(el, 'data-id'))],
        ['change', '.ff5reg_notes', (r, el) => regSetNotes(r, $(el).val())],
        ['change', '.ff5reg_notes_lock', (r, el) => regSetNotesLock(r, el.checked)],
    ];
    for (const [event, selector, change] of EDITS) $p.on(event, selector, function () { regEdit((r) => change(r, this)); });

    $p.on('click', '.ff5reg_del_entity', function () {
        const name = who(this);
        if (typeof confirm === 'function' && !confirm(`Delete "${name}" from the registry?\n\nTheir fields, locks, key facts, constraints and relationships are removed with them.`)) return;
        regUi.expanded.delete(name);
        regEdit((r) => regDeleteEntity(r, name));
    });
    $p.on('keydown', '.ff5reg_fact_input, .ff5reg_new_name', function (ev) { if (ev.key === 'Enter') { ev.preventDefault(); $(this).siblings('button').first().trigger('click'); } });

    $p.on('click', '.ff5reg_zone', function () {
        const name = String($(this).closest('.ff5reg_card').attr('data-entity') ?? '');
        if (!regUi.expanded.delete(name)) regUi.expanded.add(name);
        regRerender(true);
    });
    $p.on('click', '.ff5reg_expand', (e) => { e.preventDefault(); Object.keys(regGet().entities).forEach((n) => regUi.expanded.add(n)); regRerender(true); });
    $p.on('click', '.ff5reg_collapse', (e) => { e.preventDefault(); regUi.expanded.clear(); regRerender(true); });
    $p.on('click', '.ff5reg_rescan', () => { regRun(true); });
    $p.on('click', '.ff5reg_heights', (e) => {
        e.preventDefault();
        const data = regHeightChart(regGet());
        if (!data.entries.length) { regSetStatus('No tracked character has a height yet: nothing to export.', 'error'); return; }
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
        a.download = 'height-comparison.json'; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
        regSetStatus(`✓ Exported ${data.entries.length} character(s). Use the Height Comparison page's "Import JSON".`, 'ok');
    });
}

export function regOnChatChanged() {
    regUi.retryAt = 0;
    regUi.expanded.clear();
    regSetStatus('', 'info');
    regUi.dirty = false;
}

/** The standalone plugin and this module would both inject the same blocks. */
export function regWarnOldPlugin() {
    if ($ && $('#crt_panel').length) toastr?.warning('The standalone Character Registry Tracker is still enabled. VST now includes it as the "Character registry" module: disable the old extension so the registry is not injected and extracted twice.', 'VST', { timeOut: 15000 });
}


/** The host (index.js) asks this before a full panel redraw: true = skip it, the user is typing; it is redone on focus-out. */
export function regHoldRender() {
    if (!regTyping()) return false;
    regUi.dirty = true;
    return true;
}
