import test from 'node:test';
import assert from 'node:assert/strict';
import { vst } from './load.mjs';

const {
    emptyState, applyTurn, mergeNpc, possibleDuplicates, castBody, saveMutation, restoreBefore, commitEntry, msgHash, getState, getSettings, buildExport, readImport, STORES,
    regEmpty, regEnsure, regSave, regGet, regMerge, regMergeEntity, regKnownNames, regRun, regCfg, REG_DEFAULTS, nameKey, focusCfg,
} = vst;

const ctx = globalThis.__vstCtx;
const nk = (x) => x.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim().replace(/\s+/g, '_');
const bond = (n, b = 3, o = {}) => ({ name: n, bond: b, sparks: 0, grudge: 0, locked: false, history: [], ...o });
let mes = 1500;
const turn = (s, markers, narrative, extra = {}) => applyTurn(s, { markers }, { mesId: mes++, userName: 'Hero', narrative, recent: [], levelEdits: {}, levelCodex: {}, ...extra });
const spark = (n) => ({ key: 'SPARK', sign: '', args: [n, 'kindness'], src: 'llm' });
const two = () => {
    getSettings().rollsEnabled = false; Object.assign(focusCfg(), { mode: 'all', recent: 8, notebookFull: 6, budget: 0 });
    const s = emptyState();
    s.bonds.aria = bond('Aria', 2, { sparks: 1, history: [{ turn: 1, type: 'spark', note: 'a' }] });
    s.bonds.aria_voss = bond('Aria Voss', 6, { sparks: 3, history: [{ turn: 2, type: 'spark', note: 'b' }] });
    return s;
};

/* ================= merging in the tracker ================= */
test('mergeNpc: the character that is kept keeps its values, the other one disappears, the history is combined', () => {
    const s = two();
    const r = mergeNpc(s, 'Aria', 'Aria Voss');
    assert.deepEqual(r, { ok: true, message: 'Merged Aria into Aria Voss.' });
    assert.deepEqual(Object.keys(s.bonds), ['aria_voss']);
    assert.deepEqual([s.bonds.aria_voss.bond, s.bonds.aria_voss.sparks], [6, 3]);
    assert.deepEqual(s.bonds.aria_voss.history.map((h) => h.note), ['a', 'b']);
});
test('mergeNpc: when the kept character has nothing of a kind, it takes the other one\'s (renamed)', () => {
    const s = emptyState();
    s.bonds.aria = bond('Aria', 4); s.npcLocations.aria = { name: 'Aria', location: 'the inn', activity: 'resting', turn: 5 };
    s.bonds.aria_voss = bond('Aria Voss', 1);
    mergeNpc(s, 'Aria', 'Aria Voss');
    assert.deepEqual(s.npcLocations.aria_voss, { name: 'Aria Voss', location: 'the inn', activity: 'resting', turn: 5 }); assert.equal(s.npcLocations.aria, undefined);
});
test('mergeNpc: newer location wins, an unfinished plan is kept, status gaps are filled, thoughts and threads are renamed, the party entry moves', () => {
    const s = emptyState(); s.settings.modules.levels = true;
    s.bonds.aria = bond('Aria'); s.bonds.aria_voss = bond('Aria Voss');
    s.npcLocations.aria = { name: 'Aria', location: 'the gate', activity: 'arguing', turn: 9 }; s.npcLocations.aria_voss = { name: 'Aria Voss', location: 'the inn', activity: 'resting', turn: 4 };
    s.agendas.aria = { name: 'Aria', agenda: 'old plan', step: 0, max: 2, location: '', setTurn: 1, done: false };
    s.agendas.aria_voss = { name: 'Aria Voss', agenda: 'finished plan', step: 2, max: 2, location: '', setTurn: 1, done: true };
    s.npcInfo.aria = { name: 'Aria', standing: 'Wary.', body: 'tired' }; s.npcInfo.aria_voss = { name: 'Aria Voss', body: 'fine' };
    s.thoughts = [{ turn: 1, npc: 'Aria', text: 'hmm' }]; s.threads = [{ id: 't1', npc: 'Aria', kind: 'promise', text: 'x', status: 'open', turn: 1 }];
    s.levels.party.aria = { name: 'Aria', level: 20, rank: 'x', xp: 0, totalXp: 0, ups: [], wound: 0 };
    mergeNpc(s, 'aria', 'aria voss');
    assert.equal(s.npcLocations.aria_voss.location, 'the gate'); assert.equal(s.agendas.aria_voss.agenda, 'old plan');
    assert.deepEqual([s.npcInfo.aria_voss.standing, s.npcInfo.aria_voss.body], ['Wary.', 'fine']);
    assert.equal(s.thoughts[0].npc, 'Aria Voss'); assert.equal(s.threads[0].npc, 'Aria Voss');
    assert.deepEqual(Object.keys(s.levels.party), ['aria_voss']); assert.equal(s.levels.party.aria_voss.name, 'Aria Voss');
});
test('in an older state that does not have the target yet, a merge is a rename (this is how a swipe keeps it)', () => {
    const s = emptyState(); s.bonds.aria_lane = bond('Aria Lane', 4); s.npcLocations.aria_lane = { name: 'Aria Lane', location: 'inn', activity: '', turn: 1 };
    assert.equal(mergeNpc(s, 'Aria Lane', 'Aria Voss').ok, true);
    assert.deepEqual(Object.keys(s.bonds), ['aria_voss']); assert.equal(s.bonds.aria_voss.name, 'Aria Voss'); assert.equal(s.npcLocations.aria_voss.name, 'Aria Voss');
    assert.equal(mergeNpc(emptyState(), 'Aria Lane', 'Aria Voss').ok, false, 'nothing to merge when the source is not there either');
});
test('mergeNpc: an OLDER location of the merged-away entry never replaces a newer one', () => {
    const s = emptyState();
    s.bonds.aria = bond('Aria'); s.bonds.aria_voss = bond('Aria Voss');
    s.npcLocations.aria = { name: 'Aria', location: 'the old mill', activity: 'waiting', turn: 2 }; s.npcLocations.aria_voss = { name: 'Aria Voss', location: 'the market', activity: 'haggling', turn: 8 };
    mergeNpc(s, 'Aria', 'Aria Voss');
    assert.deepEqual([s.npcLocations.aria_voss.location, s.npcLocations.aria_voss.turn], ['the market', 8]);
});
test('mergeNpc leaves an alias (and re-points older ones) and refuses nonsense', () => {
    const s = two(); s.aliases = { lady_aria: 'Aria' };
    mergeNpc(s, 'Aria', 'Aria Voss');
    assert.deepEqual(s.aliases, { lady_aria: 'Aria Voss', aria: 'Aria Voss' });
    assert.equal(mergeNpc(s, 'Aria Voss', 'Aria Voss').ok, false); assert.equal(mergeNpc(s, 'Nobody', 'Aria Voss').ok, false);
});
test('after a merge, a later report under the old spelling counts for the merged character', () => {
    const s = two(); mergeNpc(s, 'Aria', 'Aria Voss');
    turn(s, [spark('Aria')], 'Aria smiles at Hero.', { aliases: s.aliases });
    assert.deepEqual(Object.keys(s.bonds), ['aria_voss']); assert.equal(s.bonds.aria_voss.sparks, 4);
});

/* ================= it survives swipes ================= */
test('a merge made by hand survives a swipe (it is replayed on every restore point) and the alias stays', () => {
    ctx.chatMetadata = {}; ctx.name1 = 'Hero'; ctx.chatId = 'mg';
    ctx.chat = [{ is_user: false, mes: 'Hello.' }, { is_user: true, mes: 'Hi.' }, { is_user: false, mes: 'Aria Voss and Aria Lane talk.' }, { is_user: true, mes: 'ok' }, { is_user: false, mes: 'Aria Voss waves.' }];
    getState();
    commitEntry(2, msgHash(ctx.chat[2].mes), { m: [spark('Aria Lane')], ok: true });
    commitEntry(4, msgHash(ctx.chat[4].mes), { m: [spark('Aria Voss')], ok: true });
    saveMutation((s) => { mergeNpc(s, 'Aria Lane', 'Aria Voss'); });
    restoreBefore(4);
    assert.deepEqual(Object.keys(getState().bonds), ['aria_voss'], 'the merged state is what the swipe goes back to');
    assert.equal(getState().aliases.aria_lane, 'Aria Voss');
    for (const snap of Object.values(getState().snapshots)) for (const k of STORES) assert.ok(!(k in snap.s), `${k} stays out of snapshots`);
});

/* ================= duplicates are suggested, never merged on their own ================= */
test('possibleDuplicates: a shorter form that sits inside a longer one; not unrelated names, not merged ones, at most 5', () => {
    const s = two(); s.bonds.bram = bond('Bram'); s.bonds.cora_lane = bond('Cora Lane');
    assert.deepEqual(possibleDuplicates(s).map((d) => [d.from, d.into]), [['Aria', 'Aria Voss']]);
    s.aliases = { aria: 'Aria Voss' }; assert.deepEqual(possibleDuplicates(s), []);
    const many = emptyState(); for (let i = 0; i < 9; i++) { many.bonds[`n${i}`] = bond(`Name${i}`); many.bonds[`n${i}b`] = bond(`Name${i} Surname`); }
    assert.equal(possibleDuplicates(many).length, 5);
    const stop = emptyState(); stop.bonds.the = bond('The Baker'); stop.bonds.the2 = bond('The Smith');
    assert.deepEqual(possibleDuplicates(stop), [], 'a title or article is not a name');
});
test('the Cast offers the merge: a suggestion block, a button on every card, names escaped', () => {
    const s = two(); ctx.chat = [];
    const html = castBody(s);
    assert.match(html, /<div class="ff5vst_dupe">⚠ <b>Aria<\/b> may be <b>Aria Voss<\/b> <button class="ff5vst_btn_s" data-act="npc-merge" data-k="aria\|aria_voss">Merge Aria into Aria Voss<\/button>/);
    assert.equal((html.match(/data-act="npc-merge-ask"/g) || []).length, 2);
    s.bonds.x = bond('<img src=x onerror=1> Voss'); s.bonds.y = bond('<img src=x onerror=1>');
    assert.ok(!/<img src=x/.test(castBody(s)));
});

/* ================= the registry follows ================= */
test('regMergeEntity: the kept entry keeps its values and gains what it lacked; relationships and conflicts follow', () => {
    const r = regEmpty();
    Object.assign(regEnsure(r, 'Aria').fields, { age: '25', species: 'elf', key_facts: ['likes tea'] }); regEnsure(r, 'Aria').criticalFacts = ['cannot enter doors']; regEnsure(r, 'Aria').locks.species = true; regEnsure(r, 'Aria').pinned = true;
    Object.assign(regEnsure(r, 'Aria Voss').fields, { age: '27', status: 'tired', key_facts: ['likes tea', 'fears fire'] });
    regEnsure(r, 'Bram');
    r.relationships = [{ id: '1', type: 'sibling', a: 'Aria', b: 'Bram', locked: false }, { id: '2', type: 'sibling', a: 'Aria Voss', b: 'Bram', locked: false }, { id: '3', type: 'other', a: 'Aria', b: 'Aria Voss', label: 'is', locked: false }];
    r.pendingConflicts = [{ id: 'c', entity: 'Aria', field: 'age', oldValue: '1', newValue: '2' }];
    assert.deepEqual(regMergeEntity(r, 'aria', 'ARIA VOSS'), { ok: true, message: 'Merged Aria into Aria Voss.' });
    const e = r.entities['Aria Voss'];
    assert.deepEqual([e.fields.age, e.fields.species, e.fields.status], ['27', 'elf', 'tired']); assert.deepEqual(e.fields.key_facts, ['likes tea', 'fears fire']);
    assert.deepEqual(e.criticalFacts, ['cannot enter doors']); assert.equal(e.locks.species, true); assert.equal(e.pinned, true); assert.equal(r.entities.Aria, undefined);
    assert.equal(r.relationships.length, 1, 'the duplicate sibling link and the link with themselves are gone'); assert.deepEqual([r.relationships[0].a, r.relationships[0].b], ['Aria Voss', 'Bram']);
    assert.equal(r.pendingConflicts[0].entity, 'Aria Voss');
    assert.equal(regMergeEntity(r, 'Aria Voss', 'Aria Voss').ok, false); assert.equal(regMergeEntity(r, 'Ghost', 'Bram').ok, false);
});
test('the registry honours merges and removals when it records an extraction', () => {
    const r = regEmpty(); regEnsure(r, 'Aria Voss');
    const out = {};
    regMerge(r, { updates: { 'Red Fox': { age: '27' }, 'The Innkeeper': { age: '50' }, innkeeper: { age: '51' } } }, [], out, { aliases: { red_fox: 'Aria Voss' }, ignored: { the_innkeeper: { name: 'The Innkeeper', turn: 1 } } });
    assert.deepEqual(Object.keys(r.entities), ['Aria Voss']); assert.equal(r.entities['Aria Voss'].fields.age, '27');
    assert.deepEqual(out.ignored, ['The Innkeeper', 'innkeeper']);
});
test('regKnownNames does not offer a removed character, and a full pass passes the merges and removals on', async () => {
    assert.deepEqual(regKnownNames({ bonds: { a: bond('Aria'), b: bond('Bram') }, ignored: { bram: { name: 'Bram' } } }), ['Aria']);
    ctx.chatMetadata = {}; ctx.chatId = 'mr'; ctx.name1 = 'Hero'; ctx.chat = [{ is_user: true, mes: 'hi' }];
    Object.assign(regCfg(), { ...REG_DEFAULTS, migrated: true }); getSettings().enabled = true; getSettings().profileId = '';
    const st = getState(); st.settings.modules.registry = true; st.aliases = { red_fox: 'Aria Voss' }; st.ignored = { the_innkeeper: { name: 'The Innkeeper', turn: 1 } };
    const r0 = regEmpty(); regEnsure(r0, 'Aria Voss'); regSave(r0);
    ctx.generateRaw = async () => JSON.stringify({ updates: { 'Red Fox': { age: '27' }, 'The Innkeeper': { age: '50' } } });
    const res = await regRun(true);
    assert.equal(res.ok, true); assert.deepEqual(Object.keys(regGet().entities), ['Aria Voss']); assert.equal(regGet().entities['Aria Voss'].fields.age, '27');
});

/* ================= export / import, and one key rule ================= */
test('merges and removals travel with an exported chat and come back on import', () => {
    const s = emptyState(); s.aliases = { aria: 'Aria Voss' }; s.ignored = { the_innkeeper: { name: 'The Innkeeper', turn: 2 } };
    const file = JSON.parse(JSON.stringify(buildExport(s)));
    assert.deepEqual([file.aliases, file.ignored], [s.aliases, s.ignored]);
    const back = readImport(file);
    assert.deepEqual([back.aliases, back.ignored], [s.aliases, s.ignored]);
    assert.ok(!('aliases' in back.snapshots[-1].s) && !('ignored' in back.snapshots[-1].s));
    assert.deepEqual(readImport({ ...file, aliases: 'junk', ignored: 5 }).aliases, {});
});
test('the registry and the tracker make the same key from a name', () => {
    for (const n of ['Aria Voss', "O'Brien-Smith", '  Élodie  Roux ', 'A.B. Cole', 'Mira (the Elder)']) assert.equal(nameKey(n), nk(n), n);
});
