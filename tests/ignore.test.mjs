import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { vst } from './load.mjs';

const { emptyState, npcRemove, castBody, castRows, sectionsHtml, saveMutation, restoreBefore, rebuildFrom, commitEntry, msgHash, getState, getSettings, STORES, focusCfg } = vst;

const ctx = globalThis.__vstCtx;
const bond = (n, b = 3) => ({ name: n, bond: b, sparks: 0, grudge: 0, locked: false, history: [] });
const spark = (n) => ({ key: 'SPARK', sign: '', args: [n, 'kindness'], src: 'llm' });
const full = () => {
    getSettings().rollsEnabled = false; Object.assign(focusCfg(), { mode: 'all', recent: 8, notebookFull: 6, budget: 0 });
    const s = emptyState(); s.turn = 7; s.settings.modules.levels = true;
    for (const n of ['The Innkeeper', 'Bram Hale']) { const k = n.toLowerCase().replace(/\s+/g, '_'); s.bonds[k] = bond(n); s.agendas[k] = { name: n, agenda: 'work', step: 0, max: 2, location: '', setTurn: 1, done: false }; s.npcLocations[k] = { name: n, location: 'inn', activity: '', turn: 3 }; s.npcInfo[k] = { name: n, standing: 'x' }; }
    s.thoughts = [{ turn: 1, npc: 'The Innkeeper', text: 'hm' }, { turn: 1, npc: 'Bram Hale', text: 'ok' }];
    s.threads = [{ id: 't1', npc: 'The Innkeeper', kind: 'debt', text: 'owes', status: 'open', turn: 1 }, { id: 't2', npc: 'The Innkeeper', kind: 'promise', text: 'old', status: 'resolved', turn: 1 }, { id: 't3', npc: 'Bram Hale', kind: 'secret', text: 's', status: 'open', turn: 1 }];
    s.levels.party.the_innkeeper = { name: 'The Innkeeper', level: 10, rank: 'x', xp: 0, totalXp: 0, ups: [], wound: 0 };
    return s;
};

/* ================= removing a character ================= */
test('npcRemove deletes the character from every list, keeps everybody else, and remembers the decision', () => {
    const s = full();
    const r = npcRemove(s, 'the innkeeper');
    assert.deepEqual(r, { ok: true, message: 'Removed The Innkeeper. They are ignored from now on (Cast > Ignored lists them).' });
    for (const store of [s.bonds, s.agendas, s.npcLocations, s.npcInfo]) assert.deepEqual(Object.keys(store), ['bram_hale']);
    assert.deepEqual(s.thoughts.map((t) => t.npc), ['Bram Hale']); assert.deepEqual(s.threads.map((t) => t.id), ['t3'], 'open and settled threads of the character go');
    assert.deepEqual(s.ignored, { the_innkeeper: { name: 'The Innkeeper', turn: 7 } });
    assert.ok(s.levels.party.the_innkeeper, 'the party is a separate, explicit action');
});
test('npcRemove also works for a name the tracker has not recorded (a spurious one) and refuses an empty name', () => {
    const s = full();
    assert.equal(npcRemove(s, '  The Crowd ').ok, true); assert.deepEqual(s.ignored.the_crowd, { name: 'The Crowd', turn: 7 });
    assert.equal(npcRemove(s, '').ok, false);
});

/* ================= it stays removed ================= */
function chat() {
    getSettings().rollsEnabled = false;
    ctx.chatMetadata = {}; ctx.name1 = 'Hero'; ctx.chatId = 'ign';
    ctx.chat = [{ is_user: false, mes: 'Hello.' }, { is_user: true, mes: 'Hi.' }, { is_user: false, mes: 'The Innkeeper thanks Hero.' }, { is_user: true, mes: 'ok' }, { is_user: false, mes: 'The Innkeeper pours a drink for Hero.' }];
    getState();
    commitEntry(2, msgHash(ctx.chat[2].mes), { m: [spark('The Innkeeper')], ok: true });
    commitEntry(4, msgHash(ctx.chat[4].mes), { m: [spark('The Innkeeper')], ok: true });
}
test('a removed character stays removed after a swipe, a rebuild and a new report about them', () => {
    chat();
    assert.ok(getState().bonds.the_innkeeper);
    saveMutation((s) => { npcRemove(s, 'The Innkeeper'); });
    assert.equal(getState().bonds.the_innkeeper, undefined);
    restoreBefore(4);
    assert.equal(getState().bonds.the_innkeeper, undefined, 'the swipe went back to a state that has them removed');
    assert.ok(getState().ignored.the_innkeeper, 'and the decision is still remembered');
    rebuildFrom(0);
    assert.equal(getState().bonds.the_innkeeper, undefined, 'a Rebuild replays the cached reports, which are now ignored');
    ctx.chat.push({ is_user: true, mes: 'again' }, { is_user: false, mes: 'The Innkeeper nods at Hero.' });
    commitEntry(6, msgHash(ctx.chat[6].mes), { m: [spark('The Innkeeper')], ok: true });
    assert.equal(getState().bonds.the_innkeeper, undefined, 'a new report about them is dropped too');
    for (const snap of Object.values(getState().snapshots)) for (const k of STORES) assert.ok(!(k in snap.s), `${k} stays out of the snapshots`);
});
test('un-ignoring lets the character be recorded again', () => {
    chat();
    saveMutation((s) => { npcRemove(s, 'The Innkeeper'); });
    saveMutation((s) => { delete s.ignored.the_innkeeper; });
    ctx.chat.push({ is_user: true, mes: 'again' }, { is_user: false, mes: 'The Innkeeper nods at Hero.' });
    commitEntry(6, msgHash(ctx.chat[6].mes), { m: [spark('The Innkeeper')], ok: true });
    assert.ok(getState().bonds.the_innkeeper);
});

/* ================= the panel ================= */
test('every Cast card has a Remove button; the Ignored list shows removed names (escaped) with an undo', () => {
    const s = full(); ctx.chat = [];
    npcRemove(s, 'Bram Hale'); s.ignored.evil = { name: '<img src=x onerror=1>', turn: 1 };
    const html = castBody(s);
    assert.equal((html.match(/data-act="npc-remove"/g) || []).length, castRows(s).length);
    assert.match(html, /Ignored \(2\): <span class="ff5vst_ign">Bram Hale<span class="ff5vst_x" data-act="npc-unignore" data-k="bram_hale" title="Stop ignoring">↩<\/span><\/span>/);
    assert.ok(!/<img src=x/.test(html)); assert.match(html, /&lt;img src=x onerror=1&gt;/);
    assert.ok(!/Ignored \(/.test(castBody(full())));
});
test('the Cast stays reachable when only removed characters are left (so they can be un-ignored)', () => {
    const s = emptyState(); s.ignored = { the_crowd: { name: 'The Crowd', turn: 1 } }; ctx.chat = [];
    assert.match(sectionsHtml(s, true), /🎭 Cast/); assert.match(sectionsHtml(s, true), /data-act="npc-unignore" data-k="the_crowd"/);
    s.ignored = {}; assert.ok(!/🎭 Cast/.test(sectionsHtml(s, true)));
});
test('removing asks first and takes the registry entry with it (the handler needs a browser, so this checks the source)', () => {
    const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const f = src.slice(src.indexOf('function removeNpcAsked'), src.indexOf('export function castBody'));
    assert.ok(f.indexOf("typeof confirm === 'function' && !confirm(") > 0 && f.indexOf("!confirm(") < f.indexOf('saveMutation(('), 'the confirm comes before the removal');
    assert.ok(f.includes('regDeleteEntity('), 'the registry entry goes too');
    assert.match(src, /case 'bond-del': removeNpcAsked\(k\); break;/); assert.match(src, /case 'npc-remove': removeNpcAsked\(k\); break;/);
});
test('the undo button in the Ignored list is wired to remove the entry (source guard: the handler needs a browser)', () => {
    const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.match(src, /case 'npc-unignore': saveMutation\(\(s\) => \{ delete s\.ignored\[k\]; \}\); break;/);
});
