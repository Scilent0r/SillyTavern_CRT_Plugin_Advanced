import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { vst } from './load.mjs';

const {
    emptyState, getSettings, getState, focusCfg, focusKeys, noteTiers, buildLedger, buildInjection, buildInjectionWithStats, meterHtml, promptStats, inject,
    estTokens, regEmpty, regEnsure, regSave, MODULES,
} = vst;

const ctx = globalThis.__vstCtx;
const nk = (x) => x.toLowerCase().replace(/\s+/g, '_');
const calls = [];
ctx.setExtensionPrompt = (...a) => calls.push(a);
const NAMES = ['Aria Voss', 'Bram Hale', 'Cora Lane', 'Dov Reyes', 'Elin Marsh', 'Finn Cole'];

const reset = (over = {}) => {
    ctx.chatMetadata = {}; ctx.chat = []; ctx.name1 = 'Hero'; ctx.chatId = 'f';
    Object.assign(focusCfg(), { mode: 'focus', recent: 8, notebookFull: 6, budget: 2500, ...over });
    getSettings().enabled = true; getSettings().rollsEnabled = false;
};
const world = () => {
    const s = emptyState();
    for (const m of MODULES) s.settings.modules[m] = true;
    s.settings.modules.levels = false; s.settings.modules.registry = false;
    s.location = 'Greywatch - Market square';
    for (const n of NAMES) {
        s.bonds[nk(n)] = { name: n, bond: 3, sparks: 0, grudge: 0, locked: false, history: [] };
        s.agendas[nk(n)] = { name: n, agenda: 'buy supplies', step: 1, max: 3, location: '', setTurn: 1, done: false };
        s.npcLocations[nk(n)] = { name: n, location: 'the old mill', activity: 'resting' };
        s.npcInfo[nk(n)] = { name: n, body: 'tired' };
    }
    s.bonds.cora_lane.grudge = 3;                                  // holds a grudge
    s.npcLocations.dov_reyes.location = 'market square';            // in the place of the scene
    s.settings.modules.levels = true; s.levels.party.bram_hale = { name: 'Bram Hale', level: 20, rank: 'x', xp: 0, totalXp: 0, ups: [], wound: 0 };
    s.turn = 40;
    return s;
};

/* ================= who is in focus ================= */
test('settings: defaults, one stable object', () => {
    reset(); const c = focusCfg();
    assert.equal(focusCfg(), c);
    assert.deepEqual({ ...c }, { mode: 'focus', recent: 8, notebookFull: 6, budget: 2500 });
});
test('in focus: named in the recent text, party, same place, grudge; everybody else is out', () => {
    reset();
    const s = world();
    const k = focusKeys(s, 'Aria laughs and waves.');
    assert.deepEqual([...k].sort(), ['aria_voss', 'bram_hale', 'cora_lane', 'dov_reyes']);
    assert.ok(!k.has('elin_marsh') && !k.has('finn_cole'));
});
test('pinned registry characters are in focus, but only while the registry module is on', () => {
    reset();
    const s = world(); s.settings.modules.registry = true;
    const r = regEmpty(); regEnsure(r, 'Finn Cole').pinned = true; regSave(r);
    assert.ok(focusKeys(s, 'nothing about him').has('finn_cole'));
    s.settings.modules.registry = false;
    assert.ok(!focusKeys(s, 'nothing about him').has('finn_cole'));
});
test('no filtering when the setting says everyone, or when there is no chat text yet', () => {
    reset({ mode: 'all' }); assert.equal(focusKeys(world(), 'Aria'), null);
    reset(); assert.equal(focusKeys(world(), '   '), null);
    ctx.chat = []; assert.equal(focusKeys(world()), null);
    ctx.chat = [{ mes: 'Elin enters.' }]; assert.ok(focusKeys(world()).has('elin_marsh'), 'defaults to the live chat');
});
test('the focus window counts the last N messages only', () => {
    reset({ recent: 1 });
    ctx.chat = [{ mes: 'Finn was here.' }, { mes: 'Now only Aria.' }];
    const k = focusKeys(world());
    assert.ok(k.has('aria_voss') && !k.has('finn_cole'));
});

/* ================= what the narrator ledger lists ================= */
test('narrator ledger: full lines for NPCs in focus, one line for the rest; the extractor still sees everybody', () => {
    reset();
    const s = world(); const focus = focusKeys(s, 'Aria laughs.');
    const text = buildLedger(s, { focus });
    assert.match(text, /- Aria Voss: warm \+3;/); assert.ok(!/- Elin Marsh: warm/.test(text));
    assert.match(text, /Other known \(not in this scene\): Elin Marsh \(warm\), Finn Cole \(warm\)/);
    assert.match(text, /Agendas: Aria Voss/); assert.ok(!/Agendas:[^\n]*Elin Marsh/.test(text));
    assert.ok(!/NPC locations:[^\n]*Elin Marsh/.test(text)); assert.ok(!/NPC status:[^\n]*Elin Marsh/.test(text));
    const ex = buildLedger(s, { forExtractor: true, focus });
    for (const n of NAMES) assert.ok(ex.includes(n), n);
    assert.ok(!/Other known/.test(ex));
    const all = buildLedger(s);
    assert.match(all, /- Elin Marsh: warm \+3;/); assert.ok(!/Other known/.test(all), 'no focus = the old ledger');
});
test('notes: the newest few in full, reminders always, the older ones shortened', () => {
    reset({ notebookFull: 2 });
    const s = world();
    s.gmNotebook = [
        { tag: 'R', text: 'Elin does not know the secret.' },
        { tag: 'T', text: 'First thread has a very long tail of detail that nobody needs again and again and again, and then it keeps going on and on and on.' },
        { tag: 'T', text: 'Second thread.' }, { tag: 'T', text: 'Third thread.' }, { tag: 'D', text: 'Fourth thread.' },
    ];
    const text = buildLedger(s);
    assert.match(text, /GM notes: \[R\] Elin does not know the secret\. \[T\] Third thread\. \[D\] Fourth thread\./);
    assert.match(text, /Older notes \(2, shortened\): \[T\] First thread has a very long tail[^\n]{0,70}… \[T\] Second thread\./);
    assert.ok(!text.includes('keeps going on and on'), 'the tail is cut');
    assert.match(buildLedger(s, { forExtractor: true }), /GM notes: \[R\][^\n]*\[T\] First thread has a very long tail[^\n]*keeps going on and on and on\.[^\n]*Fourth thread\./);
    assert.ok(!/Older notes/.test(buildLedger(s, { forExtractor: true })));
    const t = noteTiers(Array.from({ length: 9 }, (_, i) => ({ tag: 'R', text: `r${i}` })), 4);
    assert.equal(t.full.length, 6, 'at most 6 reminders in full'); assert.equal(t.older.length, 3);
});
test('compaction levels trim the narrator ledger step by step', () => {
    reset({ notebookFull: 4 });
    const s = world(); const focus = focusKeys(s, 'Aria');
    s.gmNotebook = Array.from({ length: 10 }, (_, i) => ({ tag: 'T', text: `Plot thread number ${i} with some words.` }));
    const at = (level) => buildLedger(s, { focus, level });
    assert.match(at(0), /Older notes/); assert.match(at(0), /Other known/); assert.match(at(0), /NPC locations/);
    assert.ok(!/Older notes/.test(at(1))); assert.match(at(1), /Other known/);
    assert.ok(!/Other known|NPC locations|NPC status/.test(at(2))); assert.match(at(2), /Agendas:/);
    assert.ok(!/Agendas:/.test(at(3))); assert.equal((at(3).match(/\[T\]/g) || []).length, 3, 'level 3 keeps three notes');
    assert.ok(at(0).length > at(1).length && at(1).length > at(2).length && at(2).length > at(3).length);
    assert.match(buildLedger(s, { forExtractor: true, level: 3 }), /Agendas:/, 'the extractor ledger never shrinks');
});

/* ================= the budget ================= */
test('the state budget trims until the text fits, and never trims when it is off or already fits', () => {
    reset({ notebookFull: 3 });
    ctx.chat = [{ mes: 'Aria laughs.' }];
    const s = world();
    s.gmNotebook = Array.from({ length: 20 }, (_, i) => ({ tag: 'T', text: `Plot thread number ${i}: the merchant guild is hiding something about the northern road and Aria knows part of it.` }));
    const free = buildInjectionWithStats(s, 'Hero');
    assert.equal(free.stats.level, 0);
    focusCfg().budget = 0; assert.equal(buildInjectionWithStats(s, 'Hero').stats.level, 0, 'off');
    focusCfg().budget = free.stats.tokens + 10; assert.equal(buildInjectionWithStats(s, 'Hero').stats.level, 0, 'already fits');
    focusCfg().budget = free.stats.tokens - 50;
    const one = buildInjectionWithStats(s, 'Hero');
    assert.ok(one.stats.level >= 1 && one.stats.tokens <= focusCfg().budget);
    focusCfg().budget = 1;
    const max = buildInjectionWithStats(s, 'Hero');
    assert.equal(max.stats.level, 3); assert.ok(max.stats.tokens < free.stats.tokens);
    assert.match(max.text, /Output contract|Ledger \(read-only/, 'the rules stay even when everything else is trimmed');
    assert.equal(buildInjection(s, 'Hero'), max.text);
});
test('the stats say where the tokens go', () => {
    reset();
    ctx.chat = [{ mes: 'Aria laughs.' }];
    const { stats } = buildInjectionWithStats(world(), 'Hero');
    assert.ok(stats.parts.bonds > 0 && stats.parts.agendas > 0 && stats.parts.rules > 0);
    assert.equal(stats.budget, 2500); assert.equal(stats.focused, 4); assert.equal(stats.tokens, estTokens(buildInjection(world(), 'Hero')));
    assert.equal(estTokens('x'.repeat(401)), 101);
});
test('inject() records the cost for the meter, registry included while that module is on', () => {
    reset();
    const st = getState(); Object.assign(st.settings.modules, { registry: true });
    const r = regEmpty(); regEnsure(r, 'Mira').fields.age = '25'; regSave(r);
    inject();
    assert.ok(promptStats.state.tokens > 0); assert.ok(promptStats.registry.tokens > 0);
    st.settings.modules.registry = false; inject(); assert.equal(promptStats.registry, null);
    getSettings().enabled = false; inject(); assert.equal(promptStats.state, null); getSettings().enabled = true;
});
test('the meter shows tokens, budget, trimming, registry and the biggest parts first', () => {
    assert.equal(meterHtml({ state: null }), '');
    const html = meterHtml({ state: { tokens: 1800, budget: 2500, level: 1, focused: 3, parts: { bonds: 400, notes: 4000, rules: 1000, empty: 0 } }, registry: { tokens: 900, omitted: 2 } });
    assert.match(html, /state ≈ <b>1\.8k<\/b> of 2\.5k tokens/); assert.match(html, /trimmed \(level 1\)/);
    assert.match(html, /registry ≈ <b>900<\/b> \(2 left out\)/); assert.match(html, /3 NPC\(s\) in focus/);
    assert.match(html, /notes 1\.0k · rules 250 · bonds 100/); assert.ok(!/empty/.test(html));
    assert.match(html, /width:72%/); assert.match(html, /class="over"/);
    assert.ok(!/ff5vst_meterbar/.test(meterHtml({ state: { tokens: 10, budget: 0, level: 0, focused: null, parts: {} } })), 'no bar without a budget');
});

/* ================= the drawer and the stylesheet ================= */
test('every prompt-size control has markup and a handler; the meter classes are styled', () => {
    const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    for (const id of ['mode', 'recent', 'notes', 'budget']) assert.equal(src.split(`ff5vst_s_fc_${id}`).length - 1, 2, `${id}: markup and handler`);
    const css = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
    for (const c of ['ff5vst_meter', 'ff5vst_meterbar']) assert.ok(new RegExp(`\\.${c}\\b`).test(css), c);
});
