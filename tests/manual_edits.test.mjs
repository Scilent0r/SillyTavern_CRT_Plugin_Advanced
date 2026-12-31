import test from 'node:test';
import assert from 'node:assert/strict';
import { vst } from './load.mjs';

const { STORES, emptyState, buildExport, readImport, getState, putState, commitEntry, restoreBefore, msgHash, saveMutation, rebuildFrom } = vst;
const ctx = () => globalThis.__vstCtx;
const spark = (name) => ({ key: 'SPARK', sign: '', args: [name, 'kindness'], src: 'llm' });

/** A chat with AI messages at 2, 4 and 6, each committed; message 2 introduces Tyler Moss. */
function chat() {
    ctx().chatMetadata = {}; ctx().name1 = 'Hero'; ctx().chatId = 'edits';
    ctx().chat = [
        { is_user: false, mes: 'Hello.' }, { is_user: true, mes: 'Hi.' },
        { is_user: false, mes: 'Tyler Moss thanks Hero for the help.' }, { is_user: true, mes: 'Sure.' },
        { is_user: false, mes: 'Tyler Moss and Hero walk on.' }, { is_user: true, mes: 'Go.' },
        { is_user: false, mes: 'They reach the gate.' },
    ];
    getState();
    commitEntry(2, msgHash(ctx().chat[2].mes), { m: [spark('Tyler Moss')], ok: true });
    commitEntry(4, msgHash(ctx().chat[4].mes), { m: [], ok: true });
    commitEntry(6, msgHash(ctx().chat[6].mes), { m: [], ok: true });
}

test('BUG-1, ordinary chat: removing a bond, then swiping the last reply, keeps it removed', () => {
    chat();
    assert.ok(getState().bonds.tyler_moss);
    saveMutation((s) => { delete s.bonds.tyler_moss; });
    assert.equal(getState().bonds.tyler_moss, undefined);
    restoreBefore(6);                                          // swipe / regenerate the last reply
    assert.equal(getState().bonds.tyler_moss, undefined, 'the edit survived the swipe');
    restoreBefore(4);                                          // and an earlier one
    assert.equal(getState().bonds.tyler_moss, undefined);
});
test('BUG-1, right after an import there is no processed message: the edit must still survive', () => {
    ctx().chatMetadata = {}; ctx().chat = [{ is_user: false, mes: 'Hello.' }, { is_user: true, mes: 'Hi.' }, { is_user: false, mes: 'Next.' }];
    const src = emptyState(); src.bonds.tyler_moss = { name: 'Tyler Moss', bond: 2, sparks: 0, grudge: 0, locked: false, history: [] };
    getState(); putState(readImport(JSON.parse(JSON.stringify(buildExport(src)))));
    assert.equal(getState().lastProcessedMesId, null);
    saveMutation((s) => { delete s.bonds.tyler_moss; });
    restoreBefore(2);
    assert.equal(getState().bonds.tyler_moss, undefined);
});
test('other manual edits survive too: an item, a note, a setting', () => {
    chat();
    saveMutation((s) => { s.inventory.items.push({ name: 'old key', turn: 0 }); });
    saveMutation((s) => { s.gmNotebook.push({ tag: 'R', text: 'Tyler does not know about the key.', turn: 0, manual: true }); });
    saveMutation((s) => { s.settings.modules.factions = false; });
    restoreBefore(6);
    const st = getState();
    assert.deepEqual(st.inventory.items.map((i) => i.name), ['old key']);
    assert.equal(st.gmNotebook.length, 1);
    assert.equal(st.settings.modules.factions, false);
});
test('an edit to something that only exists in the newer state leaves the older restore points alone', () => {
    chat();
    commitEntry(6, msgHash(ctx().chat[6].mes), { m: [spark('Tyler Moss')], ok: true }); // the second spark belongs to message 6
    saveMutation((s) => { s.bonds.tyler_moss.sparks = 5; });                              // fine in the newest state
    saveMutation((s) => { s.bonds.nobody_here = { name: 'x' }; delete s.bonds.nobody_here; });
    restoreBefore(6);                                                                     // swipe 6: back to the state before it
    assert.equal(getState().bonds.tyler_moss.sparks, 5, 'older state had the bond, so the edit applies there too');
    restoreBefore(2);
    assert.equal(getState().bonds.tyler_moss, undefined, 'before message 2 the bond did not exist and still does not');
});
test('an edit that cannot apply to an older restore point does not break the save', () => {
    chat();
    assert.doesNotThrow(() => saveMutation((s) => { s.bonds.tyler_moss.bond = 3; s.quests.push({ kind: 'side', status: 'active', objective: 'x', progress: '', reward: '', turn: 1 }); }));
    restoreBefore(6);
    assert.equal(getState().bonds.tyler_moss.bond, 3);
});
test('side stores never leak into the restore points', () => {
    chat();
    saveMutation((s) => { s.levelEdits.e1 = { id: 'e1' }; s.bonds.tyler_moss.bond = 4; });
    for (const snap of Object.values(getState().snapshots)) for (const k of STORES) assert.ok(!(k in snap.s), `${k} is not in a snapshot`);
});
test('a restore point where the edit fails is left exactly as it was, and the save still works', () => {
    chat();
    const oldest = JSON.stringify(getState().snapshots[2].s);
    assert.doesNotThrow(() => saveMutation((s) => { if (s.turn === 1) throw new Error('cannot edit this one'); s.bonds.tyler_moss.bond = 5; }));
    assert.equal(JSON.stringify(getState().snapshots[2].s), oldest, 'the failing restore point is untouched');
    assert.equal(getState().snapshots[4].s.bonds.tyler_moss.bond, 5);
    assert.equal(getState().bonds.tyler_moss.bond, 5);
});
test('a rebuild replays the chat from its cached extractions (that is what its confirmation warns about)', () => {
    chat();
    saveMutation((s) => { delete s.bonds.tyler_moss; });
    rebuildFrom(0);
    assert.ok(getState().bonds.tyler_moss, 'Rebuild is the documented way to start over from the cache');
});
