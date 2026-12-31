import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { vst } from './load.mjs';

const {
    emptyState, getState, getSettings, regCfg, regEmpty, regGet, regSave, regEnsure, regMerge, regMergeRels, regTexts, regPlan, regInject, regRun, regSeed,
    regMatchName, regResolveName, regKnownNames, regSetField, regSetLock, regSetFlag, regAddEntity, regDeleteEntity, regAddFact, regRemoveFact,
    regResolveConflict, regResolveRelConflict, regAddRelationship, regSetRelLock, regSetRelLabel, regDeleteRel, regSetNotes, regSetNotesLock,
    registryInner, registrySettingsHtml, REG_DEFAULTS,
} = vst;

const ctx = globalThis.__vstCtx;
const calls = [];
ctx.setExtensionPrompt = (...a) => calls.push(a);
const fresh = () => {
    ctx.chatMetadata = {}; ctx.chat = []; ctx.chatId = 'chatA'; ctx.name1 = 'Hero'; calls.length = 0; delete ctx.generateRaw;
    Object.assign(regCfg(), { ...REG_DEFAULTS, migrated: true });
    getSettings().enabled = true; getSettings().profileId = '';
    getState().settings.modules.registry = true;
};
const ppl = (...names) => { const r = regEmpty(); for (const n of names) regEnsure(r, n).fields.age = '30'; return r; };
const upd = (o) => ({ updates: o });

/* ================= A: names are not case-sensitive, and the same person is found again ================= */
test('regMatchName: exact (any case), then one unambiguous fit; several fits are reported, not guessed', () => {
    assert.deepEqual(regMatchName('MIRA', ['Mira']), { name: 'Mira' });
    assert.deepEqual(regMatchName('mira', ['Mira Voss']), { name: 'Mira Voss' }, 'the short form of a full name');
    assert.deepEqual(regMatchName('Mira Voss', ['Mira']), { name: 'Mira' }, 'the full form of a short name');
    assert.deepEqual(regMatchName('Mira', ['Mira Voss', 'Mira Chen']), { ambiguous: true });
    assert.deepEqual(regMatchName('Mira Chen', ['Mira Voss']), {}, 'a different surname is somebody else');
    assert.deepEqual(regMatchName('Anna', ['Hanna']), {}, 'no substring guessing');
    assert.deepEqual(regMatchName('The Baker', ['Baker']), { name: 'Baker' }, 'titles and articles do not count');
    assert.deepEqual(regMatchName('MIRA', ['Mira', 'Mira Voss']), { name: 'Mira' }, 'an exact match (any case) beats the looser fits');
    assert.deepEqual(regMatchName('', ['A']), {});
    assert.deepEqual(regMatchName('tom', ['Tom', 'TOM']), { name: 'Tom' }, 'the first spelling wins');
});
test('merge: "mira" and "Mira Voss" update the existing Mira instead of creating copies (the reported bug)', () => {
    fresh();
    const r = regEmpty();
    regMerge(r, upd({ Mira: { age: '25' } }));
    regMerge(r, upd({ mira: { status: 'tired' }, 'MIRA VOSS': { species: 'elf' } }));
    assert.deepEqual(Object.keys(r.entities), ['Mira']);
    assert.deepEqual([r.entities.Mira.fields.status, r.entities.Mira.fields.species], ['tired', 'elf']);
});
test('merge: the spelling the state tracker uses (bonds, party, named foes) wins; an ambiguous name is skipped and reported', () => {
    fresh();
    const known = regKnownNames({ bonds: { a: { name: 'Mira Voss' } }, levels: { party: { t: { name: 'Tom' } }, foes: { o: { name: 'Orc', named: false }, v: { name: 'Vex', named: true } } } });
    assert.deepEqual(known.sort(), ['Mira Voss', 'Tom', 'Vex']);
    const r = regEmpty();
    regMerge(r, upd({ mira: { age: '25' } }), known);
    assert.deepEqual(Object.keys(r.entities), ['Mira Voss']);
    regEnsure(r, 'Mira Chen');
    const out = {};
    assert.equal(regMerge(r, upd({ Mira: { age: '99' } }), [], out), 0);
    assert.deepEqual(out.ambiguous, ['Mira']);
    assert.equal(r.entities['Mira Voss'].fields.age, '25'); assert.equal(r.entities.Mira, undefined);
});
test('seeding follows the same matching: a known "Mira Voss" is not added next to "Mira"', () => {
    const r = regEmpty(); regEnsure(r, 'Mira');
    assert.equal(regSeed(r, { bonds: { a: { name: 'Mira Voss' }, b: { name: 'Cora' } } }), 1);
    assert.deepEqual(Object.keys(r.entities).sort(), ['Cora', 'Mira']);
});
test('relationships use the same matching', () => {
    const r = ppl('Mira Voss', 'Tom');
    assert.equal(regMergeRels(r, [{ type: 'spouse', a: 'mira', b: 'TOM' }]), 1);
    assert.deepEqual([r.relationships[0].a, r.relationships[0].b], ['Mira Voss', 'Tom']);
    assert.equal(regResolveName(ppl('Mira Voss', 'Mira Chen'), 'Mira'), null, 'ambiguous resolves to nobody');
});
test('a full pass uses the tracker names and says what it skipped', async () => {
    fresh();
    getState().bonds = { cora: { name: 'Cora Lane', bond: 0, sparks: 0, grudge: 0, history: [] } };
    ctx.chat = [{ name: 'Hero', is_user: true, mes: 'hi' }];
    ctx.generateRaw = async () => JSON.stringify({ updates: { cora: { age: '30' }, Mira: { age: '5' } } });
    const r0 = regGet(); regEnsure(r0, 'Mira Voss'); regEnsure(r0, 'Mira Chen'); regSave(r0);
    const res = await regRun(true);
    assert.equal(res.ok, true);
    assert.equal(regGet().entities['Cora Lane'].fields.age, '30');
    assert.equal(regGet().entities.Mira, undefined);
});

/* ================= B: the edits are pure functions with a result ================= */
test('regSetField: units must be numbers, identity fields lock on first set only, a missing character is not re-created', () => {
    fresh();
    const r = ppl('A');
    assert.deepEqual(regSetField(r, 'A', 'height', 'tall'), { ok: false, error: '"height" needs a number (e.g. 175): not saved.' });
    assert.equal(r.entities.A.fields.height, undefined);
    assert.equal(regSetField(r, 'A', 'height', '180cm').ok, true); assert.equal(r.entities.A.fields.height, '180cm');
    assert.equal(regSetField(r, 'A', 'height', '').ok, true); assert.equal(r.entities.A.fields.height, '', 'clearing is allowed');
    regSetField(r, 'A', 'species', 'elf'); assert.equal(r.entities.A.locks.species, true);
    regSetField(r, 'A', 'status', 'ok'); assert.ok(!r.entities.A.locks.status);
    r.entities.A.locks.species = false; regSetField(r, 'A', 'species', 'human'); assert.equal(r.entities.A.locks.species, false, 'only the first value locks');
    regSetField(r, 'A', 'pronouns', 'she', false); assert.ok(!r.entities.A.locks.pronouns, 'the auto-lock switch is honoured');
    assert.equal(regSetField(r, 'Ghost', 'age', '1').ok, false); assert.equal(r.entities.Ghost, undefined);
});
test('regSetLock / regSetFlag: only the known flags, never on a missing character', () => {
    const r = ppl('A');
    regSetLock(r, 'A', 'name', true); assert.equal(r.entities.A.locks.name, true);
    regSetFlag(r, 'A', 'pinned', true); regSetFlag(r, 'A', 'included', false);
    assert.deepEqual([r.entities.A.pinned, r.entities.A.included], [true, false]);
    assert.equal(regSetFlag(r, 'A', 'isAdmin', true).ok, false); assert.equal(r.entities.A.isAdmin, undefined);
    assert.equal(regSetFlag(r, 'Z', 'pinned', true).ok, false); assert.equal(regSetLock(r, 'Z', 'x', true).ok, false);
});
test('regAddEntity: not empty, not a duplicate in any case, not ambiguous, the tracker\'s spelling when known', () => {
    const r = ppl('Mira Voss', 'Mira Chen');
    assert.equal(regAddEntity(r, '  ').ok, false);
    assert.match(regAddEntity(r, 'mira voss').error, /already tracked as "Mira Voss"/);
    assert.match(regAddEntity(r, 'Mira').error, /fits several/);
    const res = regAddEntity(r, 'cora', ['Cora Lane']);
    assert.equal(res.ok, true); assert.ok(r.entities['Cora Lane']); assert.equal(r.entities.cora, undefined);
    assert.equal(regAddEntity(r, 'Zed').ok, true);
});
test('regDeleteEntity removes the character AND everything pointing at them', () => {
    const r = ppl('A', 'B', 'C');
    regMergeRels(r, [{ type: 'sibling', a: 'A', b: 'B' }, { type: 'sibling', a: 'B', b: 'C' }]);
    r.relationships[0].locked = true;
    r.pendingConflicts.push({ id: 'c1', entity: 'A', field: 'age', oldValue: '1', newValue: '2' }, { id: 'c2', entity: 'C', field: 'age', oldValue: '1', newValue: '2' });
    r.pendingRelationshipConflicts.push({ id: 'r1', relationshipId: r.relationships[0].id }, { id: 'r2', relationshipId: r.relationships[1].id }, { id: 'r3', isNewContradictingEdge: true, relationshipId: 'x', proposedEdge: { type: 'spouse', a: 'A', b: 'C' } });
    const res = regDeleteEntity(r, 'A');
    assert.equal(res.ok, true); assert.match(res.message, /and 1 relationship/);
    assert.deepEqual(Object.keys(r.entities), ['B', 'C']);
    assert.deepEqual(r.relationships.map((x) => [x.a, x.b]), [['B', 'C']]);
    assert.deepEqual(r.pendingConflicts.map((c) => c.id), ['c2']);
    assert.deepEqual(r.pendingRelationshipConflicts.map((c) => c.id), ['r2']);
    assert.equal(regDeleteEntity(r, 'A').ok, false);
});
test('facts: no duplicates in any case, manual adds are never trimmed by the extraction cap, removal by position', () => {
    const r = ppl('A');
    for (let i = 0; i < 15; i++) regAddFact(r, 'A', 'key_facts', `fact ${i}`);
    assert.equal(r.entities.A.fields.key_facts.length, 15);
    regAddFact(r, 'A', 'key_facts', 'FACT 3'); assert.equal(r.entities.A.fields.key_facts.length, 15);
    regAddFact(r, 'A', 'criticalFacts', 'cannot enter doorways'); regAddFact(r, 'A', 'criticalFacts', 'Cannot enter doorways');
    assert.deepEqual(r.entities.A.criticalFacts, ['cannot enter doorways']);
    assert.equal(regAddFact(r, 'A', 'key_facts', '  ').ok, false); assert.equal(regAddFact(r, 'Z', 'key_facts', 'x').ok, false);
    regRemoveFact(r, 'A', 'key_facts', 0); assert.equal(r.entities.A.fields.key_facts[0], 'fact 1');
    regRemoveFact(r, 'A', 'criticalFacts', 0); assert.deepEqual(r.entities.A.criticalFacts, []);
});
test('field conflicts: accept applies the new value, keep leaves the locked one, a second click is reported', () => {
    const r = ppl('A', 'B');
    r.entities.A.fields.species = 'elf';
    r.pendingConflicts.push({ id: 'x', entity: 'A', field: 'species', oldValue: 'elf', newValue: 'orc' }, { id: 'y', entity: 'A', field: 'species', oldValue: 'elf', newValue: 'orc' }, { id: 'z', entity: 'Gone', field: 'age', oldValue: '1', newValue: '2' });
    regResolveConflict(r, 'x', false); assert.equal(r.entities.A.fields.species, 'elf');
    regResolveConflict(r, 'y', true); assert.equal(r.entities.A.fields.species, 'orc');
    assert.equal(regResolveConflict(r, 'y', true).ok, false);
    regResolveConflict(r, 'z', true); assert.equal(r.entities.Gone, undefined, 'accepting for a deleted character does not bring them back');
    assert.equal(r.pendingConflicts.length, 0);
});
test('relationship conflicts: a new label replaces the locked one on accept; a contradicting edge replaces the locked edge', () => {
    const r = ppl('P1', 'P2', 'K');
    regMergeRels(r, [{ type: 'other', a: 'P1', b: 'K', label: 'is mentor to' }, { type: 'parent_child', parent: 'P1', child: 'K' }]);
    r.relationships.forEach((x) => { x.locked = true; });
    regMergeRels(r, [{ type: 'other', a: 'P1', b: 'K', label: 'works for' }, { type: 'parent_child', parent: 'P2', child: 'K' }]);
    assert.equal(r.pendingRelationshipConflicts.length, 2);
    const [labelC, edgeC] = r.pendingRelationshipConflicts;
    regResolveRelConflict(r, labelC.id, true); assert.equal(r.relationships.find((x) => x.type === 'other').label, 'works for');
    regResolveRelConflict(r, edgeC.id, true);
    assert.deepEqual(r.relationships.filter((x) => x.type === 'parent_child').map((x) => x.parent), ['P2']);
    assert.equal(regResolveRelConflict(r, edgeC.id, true).ok, false);
});
test('regAddRelationship: validated, case-insensitive, and a manual entry wins over a lock', () => {
    const r = ppl('Mira Voss', 'Tom');
    assert.equal(regAddRelationship(r, '', 'Tom', 'x').ok, false);
    assert.equal(regAddRelationship(r, 'Tom', 'tom', 'x').ok, false);
    assert.equal(regAddRelationship(r, 'Tom', 'Mira Voss', ' ').ok, false);
    assert.equal(regAddRelationship(r, 'mira', 'tom', 'is rivals with').ok, true);
    r.relationships[0].locked = true;
    regAddRelationship(r, 'Mira Voss', 'Tom', 'is allied with');
    assert.equal(r.relationships.length, 1); assert.equal(r.relationships[0].label, 'is allied with'); assert.equal(r.relationships[0].locked, true);
    regAddRelationship(r, 'Tom', 'Mira Voss', 'owes money to'); assert.equal(r.relationships.length, 2, 'the other direction is its own fact');
    const id = r.relationships[0].id;
    regSetRelLock(r, id, false); assert.equal(r.relationships[0].locked, false);
    regSetRelLabel(r, id, 'new'); assert.equal(r.relationships[0].label, 'new');
    regDeleteRel(r, id); assert.equal(r.relationships.length, 1);
    assert.equal(regSetRelLock(r, 'nope', true).ok, false);
});
test('world notes: a locked note cannot be edited, unlocking allows it', () => {
    const r = regEmpty();
    regSetNotes(r, 'Athens'); assert.equal(r.worldNotes.text, 'Athens');
    regSetNotesLock(r, true);
    assert.equal(regSetNotes(r, 'Sparta').ok, false); assert.equal(r.worldNotes.text, 'Athens');
    regSetNotesLock(r, false); regSetNotes(r, 'Sparta'); assert.equal(r.worldNotes.text, 'Sparta');
});

/* ================= E: what the narrator gets ================= */
const cast = () => {
    const r = regEmpty();
    for (const [n, age] of [['Ann', '20'], ['Bea', '21'], ['Cid', '22'], ['Dov', '23']]) regEnsure(r, n).fields.age = age;
    r.entities.Dov.pinned = true;
    return r;
};
test('mode recent: characters named in the recent messages plus pinned ones; relationships follow; constraints and notes always stay', () => {
    const r = cast();
    r.relationships.push({ id: '1', type: 'sibling', a: 'Ann', b: 'Bea', locked: false }, { id: '2', type: 'sibling', a: 'Ann', b: 'Cid', locked: false });
    r.entities.Cid.criticalFacts = ['is a giant']; r.worldNotes.text = 'Athens';
    const t = regTexts(r, 'Hero', { mode: 'recent', recent: 'Ann and Bea talk' });
    assert.match(t.registry, /Ann:/); assert.match(t.registry, /Bea:/); assert.match(t.registry, /Dov:/); assert.ok(!/Cid:/.test(t.registry));
    assert.match(t.registry, /Ann and Bea are siblings/); assert.ok(!/Cid/.test(t.registry.split('[Relationships]')[1]));
    assert.match(t.critical, /Cid: is a giant/); assert.match(t.world, /Athens/);
    assert.match(regTexts(r, 'Hero').registry, /Cid:/, 'mode all: everyone');
});
test('the cap drops the lowest priority first: pinned, then recent, then the rest; the block always keeps at least one character', () => {
    const r = cast();
    const full = regTexts(r, 'Hero').registry.length;
    const t = regTexts(r, 'Hero', { maxChars: full - 5, recent: 'only Cid is around' });
    assert.equal(t.omitted, 1);
    assert.match(t.registry, /Dov:/, 'pinned stays'); assert.match(t.registry, /Cid:/, 'recent stays'); assert.ok(!/Bea:/.test(t.registry), 'the last alphabetical of the rest goes first');
    const tiny = regTexts(r, 'Hero', { maxChars: 10 });
    assert.equal(tiny.omitted, 3); assert.match(tiny.registry, /Dov:/);
    assert.equal(regTexts(r, 'Hero', { maxChars: 0 }).omitted, 0, '0 = no cap');
    assert.equal(regTexts(r, 'Hero', { maxChars: 99999 }).omitted, 0);
});
test('a dropped character takes their relationships with them; critical constraints are never capped', () => {
    const r = cast(); r.entities.Ann.criticalFacts = ['must stay']; r.relationships.push({ id: '1', type: 'sibling', a: 'Ann', b: 'Bea', locked: false });
    const t = regTexts(r, 'Hero', { maxChars: 120 });
    assert.ok(t.omitted > 0);
    if (!/Bea:/.test(t.registry) || !/Ann:/.test(t.registry)) assert.ok(!/siblings/.test(t.registry));
    assert.match(t.critical, /must stay/);
});
test('regPlan / regInject read the settings and the recent chat', () => {
    fresh();
    const r = cast(); regSave(r);
    ctx.chat = [{ name: 'Hero', is_user: true, mes: 'old talk about Ann' }, { name: 'Cid', mes: 'Cid speaks' }];
    regCfg().injectMode = 'recent'; regCfg().injectRecent = 1;
    const t = regPlan();
    assert.match(t.registry, /Cid:/); assert.match(t.registry, /Dov:/); assert.ok(!/Ann:/.test(t.registry), 'Ann was only named before the window');
    regInject();
    assert.match(calls.find((c) => c[0] === 'CRT_REGISTRY_BLOCK')[1], /Cid:/);
    regCfg().injectMode = 'all'; regCfg().injectMaxChars = 80;
    assert.ok(regPlan().omitted > 0);
});
test('the panel says when the cap left characters out, and shows pins', () => {
    fresh();
    const r = cast(); regSave(r);
    regCfg().injectMaxChars = 80;
    const html = registryInner();
    assert.match(html, /character\(s\) left out of the prompt: the cap is 80 characters/);
    assert.match(html, /📌/);
    regCfg().injectMaxChars = 0; regCfg().injectMode = 'recent';
    assert.match(registryInner(), /Only characters named in the last 10 messages/);
});
test('the settings group shows the new controls with their defaults', () => {
    fresh();
    assert.deepEqual([REG_DEFAULTS.injectMode, REG_DEFAULTS.injectRecent, REG_DEFAULTS.injectMaxChars], ['all', 10, 6000]);
    const html = registrySettingsHtml();
    for (const id of ['rg_mode', 'rg_recent', 'rg_cap', 'rg_auto', 'rg_lock', 'rg_n', 'rg_win', 'rg_len', 'rg_depth', 'rg_cdepth', 'rg_kurl', 'rg_kctx', 'rg_klen']) assert.ok(html.includes(`id="ff5vst_s_${id}"`), id);
    assert.match(html, /id="ff5vst_s_rg_cap"[^>]*value="6000"/);
    assert.match(html, /<option value="all" selected>/);
});

/* ================= D / F: guards on the source itself ================= */
const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
test('deleting a character asks first (the handler itself needs a browser, so this checks the source)', () => {
    const src = read('registry.js');
    const h = src.slice(src.indexOf("'click', '.ff5reg_del_entity'"));
    const guard = h.indexOf("if (typeof confirm === 'function' && !confirm(");
    assert.ok(guard > 0 && guard < h.indexOf('regDeleteEntity'), 'the confirm guard comes before the delete');
});
test('the file split stays clean: registry.js never imports index.js, util.js imports nothing', () => {
    assert.ok(!/from '\.\/index\.js'/.test(read('registry.js')));
    assert.ok(!/^import /m.test(read('util.js')));
});
