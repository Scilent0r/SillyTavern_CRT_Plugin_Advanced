import test from 'node:test';
import assert from 'node:assert/strict';
import { vst } from './load.mjs';

const { emptyState, applyTurn, resolveNpc, resolveMarkerNames, regMatchName, commitEntry, msgHash, getState, getSettings, STORES } = vst;

const ctx = globalThis.__vstCtx;
const nk = (x) => x.toLowerCase().replace(/\s+/g, '_');
let mes = 1200;
const bond = (n, b = 3) => ({ name: n, bond: b, sparks: 0, grudge: 0, locked: false, history: [] });
const world = (...names) => { getSettings().rollsEnabled = false; const s = emptyState(); for (const n of names) s.bonds[nk(n)] = bond(n); return s; };
const turn = (s, markers, narrative, extra = {}) => applyTurn(s, { markers }, { mesId: mes++, userName: 'Hero', narrative, recent: [], levelEdits: {}, levelCodex: {}, ...extra });
const spark = (n) => ({ key: 'SPARK', sign: '', args: [n, 'kindness'], src: 'llm' });

/* ================= the resolver ================= */
test('resolveNpc: any case, a shorter form of exactly one known name, never a longer form, never a guess', () => {
    const s = world('Aria Voss', 'Bram Hale');
    assert.deepEqual(resolveNpc(s, 'ARIA VOSS'), { name: 'Aria Voss' });
    assert.deepEqual(resolveNpc(s, 'aria'), { name: 'Aria Voss' }, 'a shorter form');
    assert.deepEqual(resolveNpc(s, 'Hale'), { name: 'Bram Hale' });
    const only = world('Aria');
    assert.deepEqual(resolveNpc(only, 'Aria Voss'), {}, 'a longer form is not merged by itself (it might be somebody else)');
    const two = world('Mira Voss', 'Mira Chen');
    assert.deepEqual(resolveNpc(two, 'Mira'), { ambiguous: true });
    assert.deepEqual(resolveNpc(world('Aria', 'Aria Voss'), 'ARIA'), { name: 'Aria' }, 'an exact match (any case) beats a shorter-form fit');
    assert.deepEqual(resolveNpc(s, 'Zed'), {}); assert.deepEqual(resolveNpc(s, ''), {});
});
test('resolveNpc: a merge the user made wins, even over a name that would fit; an alias to a character who is gone still names them', () => {
    const s = world('Aria Voss', 'Aria Lane');
    assert.deepEqual(resolveNpc(s, 'Aria', { aria: 'Aria Lane' }), { name: 'Aria Lane' }, 'without the alias "Aria" would be ambiguous');
    assert.deepEqual(resolveNpc(world('Bram'), 'Lady Aria', { lady_aria: 'Aria Voss' }), { name: 'Aria Voss' });
});
test('resolveNpc counts names introduced earlier in the same reply', () => {
    assert.deepEqual(resolveNpc(world(), 'Aria', {}, ['Aria Voss']), { name: 'Aria Voss' });
});
test('the registry matcher still works in both directions (it shares the code)', () => {
    assert.deepEqual(regMatchName('mira', ['Mira Voss']), { name: 'Mira Voss' });
    assert.deepEqual(regMatchName('Mira Voss', ['Mira']), { name: 'Mira' });
    assert.deepEqual(regMatchName('Mira', ['Mira Voss', 'Mira Chen']), { ambiguous: true });
});

/* ================= reports about the same person land on the same character ================= */
test('the reported bug: "Aria Voss" and then "Aria" is ONE bond', () => {
    const s = world();
    turn(s, [spark('Aria Voss')], 'Aria Voss smiles at Hero.');
    turn(s, [spark('Aria')], 'Aria thanks Hero warmly.');
    assert.deepEqual(Object.values(s.bonds).map((b) => b.name), ['Aria Voss']);
    assert.equal(s.bonds.aria_voss.sparks, 2);
    assert.ok(s.lastCommit.notes.includes('Name: "Aria" is Aria Voss'));
});
test('both spellings in ONE reply count for the same character', () => {
    const s = world();
    turn(s, [spark('Aria Voss'), spark('Aria')], 'Aria Voss and Aria nod; Hero thanks her.');
    assert.equal(Object.keys(s.bonds).length, 1); assert.equal(s.bonds.aria_voss.sparks, 2);
});
test('a longer form of a known name is a new character until the user says otherwise', () => {
    const s = world('Aria');
    turn(s, [spark('Aria Voss')], 'Aria Voss waves at Hero.');
    assert.deepEqual(Object.values(s.bonds).map((b) => b.name).sort(), ['Aria', 'Aria Voss']);
});
test('a name that fits two known characters is dropped, visibly, and nothing is created', () => {
    const s = world('Mira Voss', 'Mira Chen');
    turn(s, [spark('Mira')], 'Mira smiles at Hero.');
    assert.equal(Object.keys(s.bonds).length, 2); assert.equal(s.bonds.mira_voss.sparks, 0);
    assert.ok(s.lastCommit.rejected.some((r) => /^NAME_AMBIGUOUS: "Mira"/.test(r)));
});
test("the user's own name is never rewritten into an NPC", () => {
    const s = world('Hero Smith');
    const out = resolveMarkerNames(s, [spark('Hero')], { isUser: (n) => n === 'Hero' });
    assert.equal(out[0].args[0], 'Hero');
});

/* ================= every kind of report ================= */
test('the name is rewritten in the right place for every kind of report; the originals (the cache) are never changed', () => {
    const s = world('Aria Voss');
    const mk = (key, args) => ({ key, sign: '', args, src: 'llm' });
    const input = [mk('SPARK', ['aria', 'c']), mk('GRUDGE', ['aria', 'c']), mk('BONDDROP', ['aria', '1', 'c']), mk('AGENDA', ['aria', 'rest', '2', '']), mk('LOC', ['aria', 'inn', 'x']),
        mk('NPCINFO', ['aria', '', '', '', '', 'line']), mk('THOUGHT', ['aria', 'hmm']), mk('THREAD', ['', 'aria', 'promise', 'text', 'open']), mk('CARE', ['aria', 'potion']), mk('PARTY', ['aria', 'joined']),
        mk('ENCOUNTER', ['aria', '1']), mk('QUEST', ['aria'])];
    const frozen = JSON.stringify(input);
    const out = resolveMarkerNames(s, input, {});
    assert.deepEqual(out.map((m) => m.args[m.key === 'THREAD' ? 1 : 0]), ['Aria Voss', 'Aria Voss', 'Aria Voss', 'Aria Voss', 'Aria Voss', 'Aria Voss', 'Aria Voss', 'Aria Voss', 'Aria Voss', 'Aria Voss', 'aria', 'aria']);
    assert.deepEqual(out[8].args, ['Aria Voss', 'potion']); assert.deepEqual(out[7].args, ['', 'Aria Voss', 'promise', 'text', 'open']);
    assert.equal(JSON.stringify(input), frozen, 'the input markers are untouched');
});
test('a thread owner given under a short name lands on the known character', () => {
    const s = world('Aria Voss');
    turn(s, [{ key: 'THREAD', sign: '', args: ['', 'Aria', 'promise', 'Will bring the map.', 'open'], src: 'llm' }], 'Aria promises Hero the map.');
    assert.equal(s.threads[0].npc, 'Aria Voss');
});

/* ================= the user's decisions ================= */
test('ignored characters: nothing reported about them is recorded, one note says so, the others are untouched', () => {
    const s = world('Bram Hale');
    turn(s, [spark('The Innkeeper'), spark('Bram Hale'), spark('the innkeeper')], 'The Innkeeper nods. Bram Hale grins at Hero.', { ignored: { the_innkeeper: { name: 'The Innkeeper', turn: 1 } } });
    assert.equal(s.bonds.the_innkeeper, undefined); assert.equal(s.bonds.bram_hale.sparks, 1);
    assert.equal(s.lastCommit.notes.filter((n) => /^Ignored: The Innkeeper/.test(n)).length, 1);
});
test('a removed character still owns their short forms: "Aria" is dropped when "Aria Voss" was removed', () => {
    const s = world('Bram Hale');
    turn(s, [spark('Aria'), spark('Aria Voss')], 'Aria smiles; Aria Voss waves at Hero.', { ignored: { aria_voss: { name: 'Aria Voss', turn: 1 } } });
    assert.deepEqual(Object.keys(s.bonds), ['bram_hale']);
});
test('a merge the user made applies to later reports, and the alias target is the spelling used', () => {
    const s = world('Aria Voss');
    turn(s, [spark('Lady Aria')], 'Lady Aria thanks Hero.', { aliases: { lady_aria: 'Aria Voss' } });
    assert.deepEqual(Object.keys(s.bonds), ['aria_voss']); assert.equal(s.bonds.aria_voss.sparks, 1);
});

/* ================= through the commit path ================= */
test('commits use the side stores, and the cached extraction keeps the ORIGINAL names (so a later merge also fixes a Rebuild)', () => {
    ctx.chatMetadata = {}; ctx.name1 = 'Hero'; ctx.chatId = 'idn';
    ctx.chat = [{ is_user: false, mes: 'Hello.' }, { is_user: true, mes: 'Hi.' }, { is_user: false, mes: 'Lady Aria thanks Hero.' }];
    const st = getState(); st.aliases = { lady_aria: 'Aria Voss' }; st.ignored = {};
    const h = msgHash(ctx.chat[2].mes);
    commitEntry(2, h, { m: [spark('Lady Aria')], ok: true });
    assert.deepEqual(Object.keys(getState().bonds), ['aria_voss']);
    assert.equal(getState().cache[h].m[0].args[0], 'Lady Aria', 'the cache holds what the extractor said');
    for (const snap of Object.values(getState().snapshots)) for (const k of STORES) assert.ok(!(k in snap.s), `${k} is not copied into a snapshot`);
});
