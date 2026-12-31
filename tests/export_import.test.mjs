import test from 'node:test';
import assert from 'node:assert/strict';
import { vst } from './load.mjs';

const {
    emptyState, applyTurn, buildExport, readImport, reconcileAfterDelete, STORES, applyLevelEdit,
    getState, putState, commitEntry, restoreBefore, rebuildFrom, msgHash, needXp, cumXp, levelCfg,
} = vst;

const KEY = 'ff5_verified_tracker';
const enc = (foe, o = {}) => ({ key: 'ENCOUNTER', sign: '', args: [foe, String(o.count || 1), o.rank || 'trained', o.role || 'standard', o.outcome || 'ongoing', 'main', o.named ? '1' : '0'], src: 'llm' });
let mes = 6000;
const turn = (s, markers, narrative, extra = {}) => applyTurn(s, { markers }, { mesId: mes++, userName: 'Hero', narrative, recent: [], levelEdits: s.levelEdits || {}, levelCodex: s.levelCodex || {}, ...extra });

/** A state that has seen real play: levels, party, foes, a skill, growth, settings, edits, codex, and junk in the per-message stores. */
function richState() {
    const s = emptyState();
    s.settings.modules.levels = true;
    s.settings.levels = { pace: 2, combatMult: 1.5, partyShare: 0.4 };
    s.levelEdits = {
        e1: { id: 'e1', atTurn: 0, target: 'player', op: 'set', level: 30, xpPct: 10 },
        e2: { id: 'e2', atTurn: 0, target: 'diana', op: 'join', name: 'Diana', level: 50, xpPct: 0 },
        e3: { id: 'e3', atTurn: 2, target: 'diana', op: 'away', name: 'Diana' },
    };
    s.levelCodex = { vael: { name: 'Vael', lo: 300, hi: 300 }, goblin: { name: 'goblin', lo: 5, hi: 8, word: true } };
    turn(s, [{ key: 'SKILL', sign: '+', args: ['Swordsmanship', 'combat', '1'], src: 'llm' }, enc('Kael', { named: true, rank: 'veteran' }), enc('goblin scout', { outcome: 'ongoing' })], 'Kael and a goblin scout attack. You learn swordsmanship.');
    turn(s, [{ key: 'GROWTH', sign: '', args: ['Kael', 'training'], src: 'llm' }], 'Kael trains grimly.');
    turn(s, [], 'Quiet.');
    s.cache = { abc: { m: [{ key: 'X' }] } };
    s.snapshots = { 2: { h: 'hash', s: { turn: 1 } } };
    s.preflight = { k: { checks: [] } };
    s.dismissed = { r1: 1 };
    return s;
}
const tracked = (s) => { const c = JSON.parse(JSON.stringify(s)); for (const k of STORES) delete c[k]; delete c.lastProcessedMesId; delete c.version; return c; };
const viaFile = (s) => readImport(JSON.parse(JSON.stringify(buildExport(s)))); // what a download and a re-upload does

/* ================= the export file ================= */
test('EXPORT holds the tracker state and the level stores, and none of the per-message stores', () => {
    const s = richState();
    const exp = buildExport(s);
    for (const k of ['snapshots', 'cache', 'preflight', 'dismissed']) assert.ok(!(k in exp), `${k} is not exported`);
    assert.deepEqual(exp.levelEdits, s.levelEdits);
    assert.deepEqual(exp.levelCodex, s.levelCodex);
    assert.equal(exp.turn, s.turn);
    assert.deepEqual(exp.levels, s.levels);
    // a copy: changing the export never changes the live state
    exp.levels.player.level = 999; exp.levelEdits.e1.level = 1;
    assert.notEqual(s.levels.player.level, 999);
    assert.equal(s.levelEdits.e1.level, 30);
});

test('EXPORT of a chat that never had the level stores still works (older state objects)', () => {
    const s = emptyState(); delete s.levelEdits; delete s.levelCodex;
    const exp = buildExport(s);
    assert.deepEqual(exp.levelEdits, {});
    assert.deepEqual(exp.levelCodex, {});
});

/* ================= the round trip ================= */
test('ROUND TRIP: everything the tracker knows comes back (levels, party, foes, skills, growth, settings, level edits, codex)', () => {
    const s = richState();
    const back = viaFile(s);
    assert.deepEqual(tracked(back), tracked(s));
    assert.deepEqual(back.levelEdits, s.levelEdits);
    assert.deepEqual(back.levelCodex, s.levelCodex);
    // spot checks that the thing really is rich
    assert.ok(back.levels.party.diana && back.levels.party.diana.away === true);
    assert.ok(back.levels.foes.kael.grown > 0);
    assert.equal(back.inventory.skills[0].name, 'Swordsmanship');
    assert.equal(back.inventory.skills[0].rank, 1);
    assert.equal(levelCfg(back).combatMult, 1.5);
    assert.equal(back.levelCodex.goblin.word, true);
    assert.deepEqual(back.levels.applied, s.levels.applied);
});

test('ROUND TRIP is stable: exporting an import gives the same file', () => {
    const s = richState();
    const once = buildExport(s);
    const twice = buildExport(readImport(JSON.parse(JSON.stringify(once))));
    assert.equal(twice.lastProcessedMesId, null, 'a message index of the old chat means nothing in the new one');
    assert.deepEqual({ ...twice, lastProcessedMesId: once.lastProcessedMesId }, once, 'everything else is identical');
});

test('IMPORT resets only what must not travel: the per-message stores, the "processed" marker and the version', () => {
    const back = viaFile(richState());
    assert.deepEqual(back.cache, {});
    assert.deepEqual(back.preflight, {});
    assert.deepEqual(back.dismissed, {});
    assert.equal(back.lastProcessedMesId, null);
    assert.equal(back.version, emptyState().version);
});

test('IMPORT never trusts per-message stores found in a file (a hand-made file, or one from another chat)', () => {
    const s = readImport({ turn: 1, snapshots: { 5: { h: 'x', s: { turn: 99 } } }, cache: { a: { m: [] } }, preflight: { k: 1 }, dismissed: { r: 1 } });
    assert.deepEqual(Object.keys(s.snapshots), ['-1'], 'only the baseline');
    assert.equal(s.snapshots[-1].s.turn, 1);
    assert.deepEqual([s.cache, s.preflight, s.dismissed], [{}, {}, {}]);
});

/* ================= what a file may contain ================= */
test('IMPORT rejects what is not a state file', () => {
    for (const bad of [null, undefined, 0, '', 'text', [], {}, { turn: '5' }, { turn: null }, { version: 3 }]) assert.throws(() => readImport(bad), /not a VST state file/, JSON.stringify(bad));
});

test('IMPORT of an older export (made before the level system) fills every default, with levels OFF', () => {
    const old = { turn: 7, version: 3, settings: { modules: { bonds: true, inventory: true } }, bonds: { alice: { name: 'Alice', bond: 3 } }, quests: [], location: 'Mill' };
    const s = readImport(old);
    assert.equal(s.turn, 7);
    assert.equal(s.location, 'Mill');
    assert.equal(s.settings.modules.levels, false, 'old chats get no RPG layer');
    assert.equal(s.levels.player.level, 1);
    assert.deepEqual(s.levelEdits, {});
    assert.deepEqual(s.levelCodex, {});
    assert.ok(Array.isArray(s.dndLog));
});

test('IMPORT repairs wrong-typed level data and ignores wrong-typed stores', () => {
    const a = readImport({ turn: 1, levels: 'oops', levelEdits: 'x', levelCodex: [1, 2] });
    assert.equal(a.levels.player.level, 1);
    assert.deepEqual(a.levelEdits, {});
    assert.deepEqual(a.levelCodex, {}, 'an array is not a codex');
    const b = readImport({ turn: 1, levels: { player: { level: 5000, xp: 3, totalXp: 3, activityXp: 0, ups: [] }, foes: null, party: [] } });
    assert.equal(b.levels.player.level, 999, 'clamped');
    assert.deepEqual(b.levels.foes, {});
    assert.deepEqual(b.levels.party, {});
});

test('an imported state keeps working: the engine runs on it and a pending level edit still applies', () => {
    const s = richState();
    s.levelEdits.late = { id: 'late', atTurn: s.turn, target: 'player', op: 'set', level: 80, xpPct: 0 }; // made after the last turn, not yet applied
    const back = viaFile(s);
    assert.equal(back.levels.player.level, s.levels.player.level, 'not applied by the import itself');
    turn(back, [], 'The story goes on.');
    assert.equal(back.levels.player.level, 80, 'applied at the end of the next turn, exactly as without an export');
    assert.equal(back.turn, s.turn + 1);
});

/* ================= the data-loss bug: import, then swipe or delete ================= */
const ctx = () => globalThis.__vstCtx;
function chatWithImport() {
    ctx().chatMetadata = {};
    ctx().chat = [
        { is_user: false, mes: 'Greetings, traveller.' },
        { is_user: true, mes: 'We go on.' },
        { is_user: false, mes: 'You and Diana cut down the wolf; the wolf dies.' },
        { is_user: true, mes: 'Again.' },
    ];
    const file = JSON.parse(JSON.stringify(buildExport(richState())));
    getState(); // a fresh chat
    putState(readImport(file));
    return file;
}
const levelsNow = () => JSON.stringify(getState().levels);

test('IMPORT stores a baseline snapshot below every message', () => {
    chatWithImport();
    const st = getState();
    assert.deepEqual(Object.keys(st.snapshots), ['-1']);
    assert.equal(st.snapshots[-1].h, null);
    assert.equal(JSON.stringify(st.snapshots[-1].s.levels), JSON.stringify(st.levels));
    for (const k of ['levelEdits', 'levelCodex', 'snapshots', 'cache']) assert.ok(!(k in st.snapshots[-1].s), `${k} is not copied into the snapshot`);
});

test('DATA LOSS REGRESSION: after an import, swiping a new reply does NOT wipe the imported state', () => {
    chatWithImport();
    const imported = levelsNow();
    ctx().chat.push({ is_user: false, mes: 'You cut down the orc; the orc dies.' });            // new reply, message 4
    assert.ok(commitEntry(4, msgHash(ctx().chat[4].mes), { m: [enc('orc', { outcome: 'defeated' })], ok: true }));
    assert.notEqual(levelsNow(), imported, 'the new reply changed something');
    restoreBefore(4);                                                                          // swipe it
    assert.equal(levelsNow(), imported, 'back to the imported state, not an empty one');
    assert.equal(getState().levels.player.level >= 30, true);
    assert.ok(getState().levels.party.diana, 'the party survived');
});

test('DATA LOSS REGRESSION: after an import, deleting messages does NOT wipe the imported state', () => {
    chatWithImport();
    const imported = levelsNow();
    ctx().chat.pop();               // delete the last message
    reconcileAfterDelete();
    assert.equal(levelsNow(), imported);
    ctx().chat.push({ is_user: false, mes: 'A new reply after the deletion.' });
    assert.ok(commitEntry(3, msgHash(ctx().chat[3].mes), { m: [], ok: true }));
    ctx().chat.pop();               // delete the new reply too
    reconcileAfterDelete();
    assert.equal(levelsNow(), imported);
    assert.ok(getState().levels.foes.kael, 'foes survived');
    assert.ok(getState().levelCodex.vael, 'the level stores survived');
});

test('after an import, new replies still build on the imported state and roll back one by one', () => {
    chatWithImport();
    const imported = levelsNow();
    for (const [i, text] of [[4, 'You cut down the orc; the orc dies.'], [5, 'You cut down the troll; the troll dies.']]) {
        ctx().chat.push({ is_user: false, mes: text });
        commitEntry(i, msgHash(text), { m: [enc(text.includes('orc') ? 'orc' : 'troll', { outcome: 'defeated' })], ok: true });
    }
    const afterTwo = levelsNow();
    ctx().chat.pop();                // delete message 5
    reconcileAfterDelete();
    assert.notEqual(levelsNow(), afterTwo);
    assert.notEqual(levelsNow(), imported, 'message 4 is still counted');
    ctx().chat.pop();                // delete message 4
    reconcileAfterDelete();
    assert.equal(levelsNow(), imported);
});

test('a Rebuild after an import replays from the (empty) cache and keeps the level edits and codex, as documented', () => {
    chatWithImport();
    rebuildFrom(0);
    assert.ok(getState().levelCodex.vael, 'the level stores are kept');
    assert.ok(getState().levelEdits.e2, 'the level edits are kept');
});
