import test from 'node:test';
import assert from 'node:assert/strict';
import { vst } from './load.mjs';

const {
    emptyState, applyTurn, applyLevelEdit, syncDisguise, anyDisguise, buildLedger, buildInjection, resolveRoll, STORES, buildExport, readImport,
    getState, putState, commitEntry, restoreBefore, rebuildFrom, saveMutation, msgHash, cumXp, powerWord,
} = vst;

const nk = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim().replace(/\s+/g, '_');
const mk = ({ you = 999, foes = [], party = [], store = {}, settings = null } = {}) => {
    const s = emptyState();
    s.settings.modules.levels = true;
    if (settings) s.settings.levels = settings;
    s.turn = 5;
    Object.assign(s.levels.player, { level: you, xp: 0, totalXp: cumXp(you) });
    for (const f of foes) s.levels.foes[nk(f.name)] = { name: f.name, named: f.named ?? true, rank: 'trained', level: f.level, engineLevel: f.level, manual: false, unseen: false, firstTurn: 1, lastTurn: 5, defeated: false, defeatTurn: null, escTurn: null, kills: 0, live: f.live ?? 0, liveTurn: f.live ? 5 : null, baseLevel: f.level, grown: 0, growTurn: null };
    for (const m of party) s.levels.party[nk(m.name)] = { name: m.name, level: m.level, engineLevel: m.level, rank: 'x', xp: 0, totalXp: cumXp(m.level), joinedTurn: 1, lastTurn: 5, ups: [], away: false };
    s.levelDisguise = store;
    syncDisguise(s, store);
    return s;
};
const enc = (foe, count = 1) => ({ key: 'ENCOUNTER', sign: '', args: [foe, String(count), 'trained', 'standard', 'defeated', 'main', '0'], src: 'llm' });
let mes = 9000;
const turn = (s, markers, narrative, extra = {}) =>
    applyTurn(s, { markers }, { mesId: mes++, userName: 'Hero', narrative, recent: [], levelEdits: {}, levelCodex: {}, levelDisguise: s.levelDisguise || {}, ...extra });
const FARMER = { level: 1, label: 'a farmer' };
const lvlLine = (s, o) => buildLedger(s, o).split('\n').find((l) => l.startsWith('Levels:')) || '';

test('syncDisguise copies the store onto you, allies and foes, and removes it when the store entry is gone', () => {
    const s = mk({ foes: [{ name: 'Kael', level: 400 }], party: [{ name: 'Diana', level: 140 }], store: { player: FARMER, diana: { level: 3, label: 'a maid', hide: true }, kael: { level: 5, label: 'an innkeeper' } } });
    assert.deepEqual(s.levels.player.disguise, { level: 1, label: 'a farmer', hide: false });
    assert.deepEqual(s.levels.party.diana.disguise, { level: 3, label: 'a maid', hide: true });
    assert.deepEqual(s.levels.foes.kael.disguise, { level: 5, label: 'an innkeeper', hide: false });
    syncDisguise(s, { diana: { level: 3, label: 'a maid', hide: true } });
    assert.equal(s.levels.player.disguise, undefined);
    assert.equal(s.levels.foes.kael.disguise, undefined);
    assert.ok(s.levels.party.diana.disguise);
    syncDisguise(s, {});
    assert.equal(anyDisguise(s), false);
    syncDisguise(s, null);
    assert.equal(anyDisguise(s), false);
});

test('syncDisguise: label-only is allowed, an equal level with no label is no disguise, bad values are ignored, levels are clamped', () => {
    const s = mk({ you: 50, foes: [{ name: 'Kael', level: 40 }] });
    syncDisguise(s, { player: { level: 50, label: '' } });
    assert.equal(s.levels.player.disguise, undefined, 'the same level and no label hides nothing');
    syncDisguise(s, { player: { level: 50, label: 'incognito' } });
    assert.deepEqual(s.levels.player.disguise, { level: 50, label: 'incognito', hide: false });
    for (const bad of [{ level: 0 }, { level: -4 }, { level: 'abc' }, null, 'x', 7, { label: 'no level' }]) { syncDisguise(s, { player: bad }); assert.equal(s.levels.player.disguise, undefined, JSON.stringify(bad)); }
    syncDisguise(s, { player: { level: 5000, label: 'x'.repeat(200) } });
    assert.equal(s.levels.player.disguise.level, 999);
    assert.equal(s.levels.player.disguise.label.length, 60);
    syncDisguise(s, { nobody: FARMER, kael: { level: 7, label: '' } });
    assert.equal(s.levels.foes.kael.disguise.level, 7, 'a key that matches no record is simply ignored');
    syncDisguise(s, { kael: { level: 7, label: '' } });
    const once = JSON.stringify(s.levels);
    syncDisguise(s, { kael: { level: 7, label: '' } });
    assert.equal(JSON.stringify(s.levels), once, 'idempotent');
});

test('a disguise can also be a BLUFF: appearing stronger than you are', () => {
    const s = mk({ you: 1, store: { player: { level: 999, label: 'a legend', hide: false } } });
    assert.equal(s.levels.player.disguise.level, 999);
    assert.match(lvlLine(s), /you Lv 1 \(weak\) \[SECRET: you are perceived as Lv 999, a legend/);
});

test('NARRATOR, secret mode (default): the truth plus what others perceive, marked SECRET; power words use the TRUE level', () => {
    const s = mk({ foes: [{ name: 'goblin', level: 16, named: false, live: 2 }], store: { player: FARMER } });
    assert.match(lvlLine(s), /^Levels: you Lv 999 \(mythic\) \[SECRET: you are perceived as Lv 1, a farmer; never state or hint the true level\]/);
    assert.match(lvlLine(s), /goblin — Lv 16 trained, trivial/);
    assert.match(buildLedger(s), /Battle now: your side vs 2 foes — overwhelming advantage/);
});

test('NARRATOR, hide mode: only the apparent level appears anywhere, power words use the apparent level, and no odds line leaks the strength', () => {
    const s = mk({ foes: [{ name: 'goblin', level: 16, named: false, live: 2 }], store: { player: { ...FARMER, hide: true } } });
    const all = buildLedger(s);
    assert.match(lvlLine(s), /^Levels: you Lv 1 \(weak\), a farmer/);
    assert.ok(!/999/.test(all) && !/mythic/.test(all), 'the true level and its rank appear nowhere');
    assert.ok(!/SECRET/.test(all));
    assert.match(lvlLine(s), new RegExp(`goblin — Lv 16 trained, ${powerWord(1, 16)}`));
    assert.ok(!/Battle now/.test(all));
    assert.ok(!/SECRET levels/.test(buildInjection(s, 'Hero', null)));
});

test('NARRATOR: a disguised FOE and a disguised ALLY, in both modes', () => {
    const secret = mk({ you: 100, foes: [{ name: 'Kael', level: 400 }], party: [{ name: 'Diana', level: 140 }], store: { kael: { level: 5, label: 'an innkeeper' }, diana: { level: 3, label: 'a maid' } } });
    assert.match(buildLedger(secret), /Kael — Lv 400 heroic, [a-z ]+ \[SECRET: is perceived as Lv 5, an innkeeper; never state or hint the true level\]/);
    assert.match(buildLedger(secret), /Diana — Lv 140 epic \[SECRET: is perceived as Lv 3, a maid/);
    const hidden = mk({ you: 100, foes: [{ name: 'Kael', level: 400 }], party: [{ name: 'Diana', level: 140 }], store: { kael: { level: 5, label: 'an innkeeper', hide: true }, diana: { level: 3, label: 'a maid', hide: true } } });
    const all = buildLedger(hidden);
    assert.match(all, /Kael — Lv 5 weak, an innkeeper/);
    assert.match(all, /Diana — Lv 3 weak, a maid/);
    assert.ok(!/400|140|heroic|epic/.test(all), 'the real strength of the foe and the ally is nowhere in it');
});

test('EXTRACTOR ledger: ranks come from the apparent level (what the story shows) and never contain a level number', () => {
    const s = mk({ you: 100, foes: [{ name: 'Kael', level: 400 }], party: [{ name: 'Diana', level: 140 }], store: { kael: { level: 5, label: 'an innkeeper' }, diana: { level: 3 }, player: FARMER } });
    const e = buildLedger(s, { forExtractor: true });
    assert.match(e, /Known foes: Kael \(weak\)/);
    assert.match(e, /Party: Diana \(weak\)/);
    assert.ok(!/\d/.test(e), 'no numbers');
    assert.match(buildLedger(mk({ you: 100, foes: [{ name: 'Kael', level: 400 }] }), { forExtractor: true }), /Kael \(heroic\)/);
});

test('the SECRET rule is told to the narrator only while a secret disguise exists', () => {
    const rule = /SECRET levels: a character marked SECRET hides their real strength/;
    assert.match(buildInjection(mk({ store: { player: FARMER } }), 'Hero', null), rule);
    assert.ok(!rule.test(buildInjection(mk({ store: { player: { ...FARMER, hide: true } } }), 'Hero', null)));
    assert.ok(!rule.test(buildInjection(mk({}), 'Hero', null)));
    const off = mk({ store: { player: FARMER } }); off.settings.modules.levels = false;
    assert.ok(!rule.test(buildInjection(off, 'Hero', null)));
    assert.equal(anyDisguise(mk({ store: { player: FARMER } }), 'secret'), true);
    assert.equal(anyDisguise(mk({ store: { player: FARMER } }), 'hide'), false);
    assert.equal(anyDisguise(mk({ store: { player: { ...FARMER, hide: true } } }), 'hide'), true);
});

test('DICE use the REAL level: a Lv 999 hero posing as Lv 1 still wins outright against a Lv 16 goblin', () => {
    const s = mk({ foes: [{ name: 'goblin', level: 16, named: false }], store: { player: { ...FARMER, hide: true } } });
    const r = resolveRoll(s, { roll: 1, dc: 18, domain: 'combat', player: true, target: 'goblin' });
    assert.equal(r.lvl.auto, 'win');
    assert.equal(r.lvl.actor.level, 999);
});

test('DICE use the real level of a disguised FOE too: a Lv 400 "innkeeper" is a hard opponent for a Lv 35 hero', () => {
    const s = mk({ you: 35, foes: [{ name: 'Kael', level: 400 }], store: { kael: { level: 5, label: 'an innkeeper', hide: true } } });
    const r = resolveRoll(s, { roll: 10, dc: 8, domain: 'combat', player: true, target: 'Kael' });
    assert.equal(r.lvl.opp.level, 400);
    assert.equal(r.lvl.auto, null);
    assert.equal(r.need, 14);
});

test('XP uses the real level: a disguised Lv 999 hero gets nothing from a trivial foe, and a bluffing Lv 1 hero is paid as a Lv 1', () => {
    const strong = mk({ foes: [{ name: 'goblin', level: 16, named: false }], store: { player: FARMER } });
    turn(strong, [enc('goblin')], 'You cut down the goblin; the goblin dies.');
    assert.equal(strong.levels.player.totalXp, cumXp(999));
    const bluff = mk({ you: 1, foes: [{ name: 'goblin', level: 6, named: false }], store: { player: { level: 999, label: 'a legend' } } });
    turn(bluff, [enc('goblin')], 'You cut down the goblin; the goblin dies.');
    assert.ok(bluff.levels.player.totalXp > cumXp(1));
});

test('applyTurn syncs the store every turn, and a removed entry disappears', () => {
    const s = emptyState(); s.settings.modules.levels = true;
    turn(s, [], 'Quiet.', { levelDisguise: { player: FARMER } });
    assert.equal(s.levels.player.disguise.level, 1);
    turn(s, [], 'Quiet.', { levelDisguise: {} });
    assert.equal(s.levels.player.disguise, undefined);
});

test('the disguise store is a side store: listed, empty by default, exported, imported, round-tripped, and bad data is ignored', () => {
    assert.ok(STORES.includes('levelDisguise'));
    assert.deepEqual(emptyState().levelDisguise, {});
    const s = mk({ foes: [{ name: 'Kael', level: 400 }], store: { player: FARMER, kael: { level: 5, label: 'an innkeeper', hide: true } } });
    const exp = buildExport(s);
    assert.deepEqual(exp.levelDisguise, s.levelDisguise);
    exp.levelDisguise.player.level = 77;
    assert.equal(s.levelDisguise.player.level, 1, 'a copy');
    assert.deepEqual(readImport(JSON.parse(JSON.stringify(buildExport(s)))).levelDisguise, s.levelDisguise);
    for (const bad of ['x', [1], undefined]) assert.deepEqual(readImport({ turn: 1, levelDisguise: bad }).levelDisguise, {});
    assert.ok(!('levelDisguise' in readImport({ turn: 1 }).snapshots[-1].s), 'not copied into the snapshot');
});

const ctx = () => globalThis.__vstCtx;
function chat() {
    ctx().chatMetadata = {};
    ctx().chat = [{ is_user: false, mes: 'Greetings.' }, { is_user: true, mes: 'go' }, { is_user: false, mes: 'Kael pours you a drink.' }, { is_user: true, mes: 'go' }, { is_user: false, mes: 'Kael wipes the bar.' }];
    const st = getState(); st.settings.modules.levels = true; putState(st);
    saveMutation((x) => { const e = { id: 'e', atTurn: 0, target: 'player', op: 'set', level: 500, xpPct: 0 }; x.levelEdits.e = e; applyLevelEdit(x, e, 0); });
}
const commit = (i) => assert.ok(commitEntry(i, msgHash(ctx().chat[i].mes), { m: [], ok: true }));
test('INTEGRATION: a disguise set in the panel survives a swipe, a rollback and a Rebuild, and a reveal stays revealed', () => {
    chat();
    commit(2);
    saveMutation((s) => { s.levelDisguise.player = { level: 1, label: 'a farmer', hide: false }; syncDisguise(s, s.levelDisguise); });
    commit(4);
    assert.equal(getState().levels.player.disguise.level, 1);
    restoreBefore(4);
    assert.equal(getState().levels.player.disguise.level, 1, 'after a swipe');
    commit(4);
    restoreBefore(2);
    assert.equal(getState().levels.player.disguise?.level, 1, 'after a deeper rollback (the store is applied again on restore)');
    commit(2); commit(4);
    rebuildFrom(0);
    assert.equal(getState().levels.player.disguise?.level, 1, 'after a Rebuild');
    saveMutation((s) => { delete s.levelDisguise.player; syncDisguise(s, s.levelDisguise); });
    restoreBefore(4);
    assert.equal(getState().levels.player.disguise, undefined, 'revealed stays revealed after a rollback');
    assert.equal(getState().levels.player.level, 500, 'and the real level was never touched');
});
