import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { vst } from './load.mjs';

const {
    emptyState, getState, getSettings, regCfg, regMigrateSettings, regActive, regEmpty, regGet, regSave, regEnsure, regMerge, regMergeFacts, regMergeRels,
    regRelKey, regRelSentence, regBuildPrompt, regFirstJson, regParse, regTexts, regInject, regRun, regCheckAuto, regSeed, regMeasure,
    regHeightChart, registryInner, registryBody, sectionsHtml, messageHtml, modulesHtml, MODULE_INFO, presetModules, MODULES,
    buildTemplate, regSchedule, enqueue, readImport,
    regMatchName, regResolveName, regKnownNames, regPlan, regSetField, regSetLock, regSetFlag, regAddEntity, regDeleteEntity, regAddFact, regRemoveFact, regResolveConflict,
    regResolveRelConflict, regAddRelationship, regSetRelLock, regSetRelLabel, regDeleteRel, regSetNotes, regSetNotesLock, registrySettingsHtml, buildExport, REG_MAX_FACTS,
} = vst;

const ctx = globalThis.__vstCtx;
const calls = [];
ctx.setExtensionPrompt = (...a) => calls.push(a);
const fresh = () => {
    ctx.chatMetadata = {}; ctx.chat = []; ctx.chatId = 'chatA'; ctx.name1 = 'Hero'; calls.length = 0; delete ctx.generateRaw;
    Object.assign(regCfg(), { autoExtract: true, autoLock: true, extractEveryN: 30, extractionWindow: 40, koboldUrl: '', injectionDepth: 1, criticalDepth: 0 });
    getSettings().enabled = true; getSettings().profileId = '';
};
const turnOn = () => { getState().settings.modules.registry = true; };
const upd = (o) => ({ updates: o });
const msgs = (n) => Array.from({ length: n }, (_, i) => ({ name: i % 2 ? 'Mira' : 'Hero', is_user: i % 2 === 0, mes: `line ${i}` }));
const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));

/* ================= module wiring ================= */
test('the registry is an opt-in, per-chat module in the Character group', () => {
    fresh();
    assert.ok(MODULES.includes('registry'));
    assert.equal(emptyState().settings.modules.registry, false);
    assert.equal(MODULE_INFO.registry.group, 'Character');
    assert.equal(regActive(), false, 'off by default');
    turnOn();
    assert.equal(regActive(), true);
    getSettings().enabled = false;
    assert.equal(regActive(), false, 'the extension switch wins');
});
test('the Roleplay and RPG presets turn it on, Minimal does not', () => {
    assert.equal(presetModules('story').registry, true);
    assert.equal(presetModules('rpg').registry, true);
    assert.equal(presetModules('minimal').registry, false);
});
test('the main extractor template knows nothing about the registry (it has its own call)', () => {
    const m = Object.fromEntries(MODULES.map((x) => [x, true]));
    assert.ok(!Object.keys(buildTemplate(m)).some((k) => /regist/i.test(k)));
});
test('the Modules tab shows the card with its chip; the panel shows the section only when the module is on', () => {
    fresh();
    const s = emptyState();
    assert.match(modulesHtml(s), /data-mod="registry"/);
    assert.match(modulesHtml(s), /own extractor call/);
    assert.ok(!/Character registry<\/span>|Character registry <span/.test(sectionsHtml(s, true)), 'off: no dropdown');
    s.settings.modules.registry = true;
    assert.match(sectionsHtml(s, true), /Character registry/);
    assert.ok(!/Character registry/.test(sectionsHtml(s, false)), 'never in the per-message block');
    assert.ok(!/Character registry/.test(messageHtml({ s }, 1)));
});

/* ================= settings ================= */
test('settings: defaults are filled in place; the carry-over from the standalone plugin runs once', () => {
    fresh();
    const cfg = regCfg();
    assert.equal(regCfg(), cfg, 'one stable object');
    assert.equal(cfg.extractEveryN, 30);
    cfg.migrated = false;
    globalThis.__vstExt.character_registry_tracker = { extractEveryN: 12, koboldBaseUrl: 'http://x:5001', criticalFactsDepth: 2, autoLockIdentityFields: false, extractionWindow: 'junk' };
    assert.equal(regMigrateSettings(), true);
    assert.equal(cfg.extractEveryN, 12); assert.equal(cfg.koboldUrl, 'http://x:5001'); assert.equal(cfg.criticalDepth, 2); assert.equal(cfg.autoLock, false);
    assert.equal(cfg.extractionWindow, 40, 'a value of the wrong type is ignored');
    cfg.extractEveryN = 99;
    assert.equal(regMigrateSettings(), false, 'second time: nothing');
    assert.equal(cfg.extractEveryN, 99);
    delete globalThis.__vstExt.character_registry_tracker;
});

/* ================= merging ================= */
test('merge: the first value of an identity field locks it; a later disagreement is queued, not applied', () => {
    fresh();
    const r = regEmpty();
    regMerge(r, upd({ Mira: { sex: 'Female', species: 'elf', height: '170', status: 'tired' } }));
    const e = r.entities.Mira;
    assert.equal(e.fields.sex, 'female'); assert.equal(e.fields.height, '170cm');
    assert.ok(e.locks.sex && e.locks.species); assert.ok(!e.locks.height && !e.locks.status);
    regMerge(r, upd({ Mira: { species: 'human', status: 'rested', height: '172' } }));
    assert.equal(e.fields.species, 'elf');
    assert.equal(r.pendingConflicts.length, 1); assert.equal(r.pendingConflicts[0].field, 'species');
    assert.equal(e.fields.status, 'rested'); assert.equal(e.fields.height, '172cm', 'unlocked fields follow the story');
});
test('merge: auto-lock can be switched off; a locked EMPTY field is still filled', () => {
    fresh(); regCfg().autoLock = false;
    const r = regEmpty();
    regMerge(r, upd({ A: { species: 'orc' } }));
    assert.ok(!r.entities.A.locks.species);
    regEnsure(r, 'B').locks.age = true;
    regMerge(r, upd({ B: { age: '30' } }));
    assert.equal(r.entities.B.fields.age, '30'); assert.equal(r.pendingConflicts.length, 0);
});
test('merge: bad values are rejected (sex, units without a number), junk shapes are skipped', () => {
    fresh();
    const r = regEmpty();
    regMerge(r, upd({ A: { sex: 'robot', height: 'tall', weight: '' }, '': { age: '3' }, B: 'oops', C: null }));
    assert.deepEqual(r.entities.A.fields, {});
    assert.deepEqual(Object.keys(r.entities), ['A']);
    assert.equal(regMerge(r, { updates: [] }), 0); assert.equal(regMerge(r, null), 0);
});
test('key facts are append-only, deduplicated case-insensitively and capped (oldest dropped)', () => {
    const e = { fields: {} };
    assert.equal(regMergeFacts(e, ['Fears fire', ' ']), true);
    assert.equal(regMergeFacts(e, ['fears FIRE']), false);
    assert.equal(regMergeFacts(e, 'Likes tea'), true);
    for (let i = 0; i < 15; i++) regMergeFacts(e, [`fact ${i}`]);
    assert.equal(e.fields.key_facts.length, REG_MAX_FACTS);
    assert.equal(e.fields.key_facts.at(-1), 'fact 14'); assert.ok(!e.fields.key_facts.includes('Fears fire'));
});
test('merge: sloppy types are coerced, not stored raw (booleans/objects, numeric age, imperial units)', () => {
    fresh();
    const r = regEmpty();
    regMerge(r, upd({ A: { status: true, species: { kind: 'elf' }, age: 25, height: "5'6\"", weight: '80 lbs', physique: ['tall'] } }));
    assert.deepEqual(r.entities.A.fields, { age: '25', height: '168cm', weight: '36kg' }, 'only text / number facts survive, units converted');
    assert.equal(regMeasure('1.7 m', 'cm'), '170cm');
    assert.equal(regMeasure('66 in', 'cm'), '168cm');
    assert.equal(regMeasure('5 ft 6 in', 'cm'), '168cm');
    regMerge(r, upd({ A: { age: '26 years' } }));
    assert.equal(r.entities.A.fields.age, '26');
    const before = r.pendingConflicts.length;
    regMerge(r, upd({ A: { age: 26 } })); // numeric vs string is the same fact: no conflict churn
    assert.equal(r.pendingConflicts.length, before);
});
test('key facts: non-text items are dropped, an object fact keeps its text', () => {
    const e = { fields: {} };
    assert.equal(regMergeFacts(e, [{ text: 'Scarred hand' }, 42, true, { kind: 'elf' }, 'Likes tea']), true);
    assert.deepEqual(e.fields.key_facts, ['Scarred hand', 'Likes tea']);
});
test('an excluded character is never updated', () => {
    fresh();
    const r = regEmpty(); regEnsure(r, 'Bob').excludeFromExtraction = true;
    assert.equal(regMerge(r, upd({ Bob: { age: '40', key_facts: ['x'] } })), 0);
    assert.deepEqual(r.entities.Bob.fields, {});
});

/* ================= relationships ================= */
test('relationships: valid edges are added once; unknown people and self-links are dropped', () => {
    fresh();
    const r = regEmpty(); ['Halfrun', 'Runa', 'Tom'].forEach((n) => regEnsure(r, n));
    assert.equal(regMergeRels(r, [{ type: 'parent_child', parent: 'halfrun', child: 'Runa' }, { type: 'sibling', a: 'Tom', b: 'Tom' }, { type: 'spouse', a: 'Tom', b: 'Ghost' }, { type: 'bogus', a: 'Tom', b: 'Runa' }]), 1);
    assert.equal(r.relationships.length, 1);
    assert.equal(r.relationships[0].parent, 'Halfrun', 'canonical casing');
    assert.equal(regMergeRels(r, [{ type: 'parent_child', parent: 'Halfrun', child: 'Runa' }]), 0, 'same fact, no duplicate');
    assert.equal(regRelSentence(r.relationships[0]), "Halfrun is Runa's parent. Runa is Halfrun's child.");
    assert.equal(regRelKey({ type: 'sibling', a: 'B', b: 'A' }), regRelKey({ type: 'sibling', a: 'A', b: 'B' }), 'symmetric types share a key');
});
test('relationships: synonyms and swapped role keys map to the canonical type instead of being dropped', () => {
    fresh();
    const r = regEmpty(); ['Halfrun', 'Runa', 'Tom', 'Ana'].forEach((n) => regEnsure(r, n));
    assert.equal(regMergeRels(r, [{ type: 'mother', a: 'Halfrun', b: 'Runa' }, { type: 'friend', parent: 'Tom', child: 'Ana', label: 'is friends with' }]), 2);
    assert.equal(r.relationships[0].type, 'parent_child'); assert.equal(r.relationships[0].parent, 'Halfrun');
    assert.equal(r.relationships[1].type, 'other'); assert.equal(r.relationships[1].a, 'Tom'); assert.equal(r.relationships[1].label, 'is friends with');
    assert.equal(regMergeRels(r, [{ type: 'Parent_Child', parent: 'Halfrun', child: 'Runa' }]), 0, 'same fact via a synonym: no duplicate');
    const r2 = regEmpty(); ['A', 'B'].forEach((n) => regEnsure(r2, n));
    assert.equal(regMergeRels(r2, [{ type: 'other', a: 'A', b: 'B', label: 42 }]), 1);
    assert.ok(!('label' in r2.relationships[0]), 'a non-text label is dropped, not rendered as "42" / "[object Object]"');
});
test('relationships: an unlocked label is updated, a locked one queues a conflict', () => {
    fresh();
    const r = regEmpty(); ['A', 'B'].forEach((n) => regEnsure(r, n));
    regMergeRels(r, [{ type: 'other', a: 'A', b: 'B', label: 'is mentor to' }]);
    assert.equal(regMergeRels(r, [{ type: 'other', a: 'A', b: 'B', label: 'is rival of' }]), 1);
    assert.equal(r.relationships[0].label, 'is rival of');
    r.relationships[0].locked = true;
    regMergeRels(r, [{ type: 'other', a: 'A', b: 'B', label: 'works for' }]);
    assert.equal(r.relationships[0].label, 'is rival of');
    assert.equal(r.pendingRelationshipConflicts.length, 1);
});
test('relationships: a second parent for a child with a LOCKED parent is queued, not added; same for spouses', () => {
    fresh();
    const r = regEmpty(); ['P1', 'P2', 'K'].forEach((n) => regEnsure(r, n));
    regMergeRels(r, [{ type: 'parent_child', parent: 'P1', child: 'K' }]);
    r.relationships[0].locked = true;
    regMergeRels(r, [{ type: 'parent_child', parent: 'P2', child: 'K' }]);
    assert.equal(r.relationships.length, 1);
    assert.equal(r.pendingRelationshipConflicts[0].isNewContradictingEdge, true);
    regMergeRels(r, [{ type: 'spouse', a: 'P1', b: 'P2' }]); r.relationships.find((x) => x.type === 'spouse').locked = true;
    regMergeRels(r, [{ type: 'spouse', a: 'P1', b: 'K' }]);
    assert.equal(r.relationships.filter((x) => x.type === 'spouse').length, 1);
});

/* ================= prompt ================= */
test('prompt: small casts are sent in full, big casts only when named, excluded never; the user name replaces the macro', () => {
    fresh();
    const r = regEmpty(); for (const n of ['Ann', 'Bea', 'Cid']) regEnsure(r, n).fields.age = '1';
    regEnsure(r, 'Hidden').excludeFromExtraction = true;
    let p = regBuildPrompt([{ name: 'Ann', mes: 'hi' }], r, 'Hero');
    assert.match(p.user, /"Bea"/); assert.ok(!/Hidden/.test(p.user));
    assert.match(p.system, /relationship to Hero/); assert.ok(!/\{\{user\}\}/.test(p.system));
    for (const n of ['D1', 'D2', 'D3', 'D4', 'D5', 'D6']) regEnsure(r, n);
    p = regBuildPrompt([{ name: 'Ann', mes: 'Ann meets D2' }], r, 'Hero');
    assert.match(p.user, /"Ann"/); assert.match(p.user, /"D2"/); assert.ok(!/"Bea"/.test(p.user), 'not in the window: left out');
});
test("prompt: system messages and the tracker's own state blocks never reach the extractor", () => {
    const p = regBuildPrompt([{ name: 'X', is_system: true, mes: 'SYSTEMLINE' }, { name: 'Mira', mes: 'Hello <!-- GFX_START --><internal_states>SECRET</internal_states><!-- GFX_END -->' }], regEmpty(), 'Hero');
    assert.ok(!/SYSTEMLINE|SECRET/.test(p.user)); assert.match(p.user, /Mira: Hello/);
});

/* ================= parsing ================= */
test('parse: fences and think blocks are ignored; each failure has its own code', () => {
    assert.equal(regParse('<think>{"x":1}</think>```json\n{"updates":{"A":{"age":"3"}}}\n```').ok, true);
    assert.equal(regParse('no json here').code, 'NO_JSON');
    assert.equal(regParse('{"updates": {"A": {age: 3}}}').ok, true, 'unquoted key is repaired, not BAD_JSON');
    assert.equal(regParse('{"updates": {"A": {"age": "3"').ok, true, 'cut off: closeJson salvages the fragment');
    assert.equal(regParse('{"nothing": 1}').code, 'BAD_SHAPE');
    assert.equal(regParse('{"updates": @@@}').code, 'BAD_JSON', 'unrecoverable junk');
    assert.equal(regParse('{"updates": {').code, 'BAD_JSON', 'empty cut-off skeleton: repair pass, not a silent no-op');
    assert.equal(regFirstJson('x {"a":"}{"} y'), '{"a":"}{"}', 'braces inside strings are skipped');
});
test('parse: trailing commas, single quotes and channel headers (Basalt / Muse Glimmer) are repaired', () => {
    assert.equal(regParse('{"updates":{"A":{"age":"3",},},"relationships":[],}').ok, true);
    assert.equal(regParse("{'updates': {'A': {'age': '3', 'name': \"O'Brien\"}}}").ok, true, 'single-quoted keys/values, apostrophe kept');
    const channeled = '<|start|>assistant to=self<|message|>{"thought": true} <|start|>assistant to=user<|message|>{"updates":{"A":{"age":"3"}}}';
    assert.equal(regParse(channeled).ok, true, 'only the to=user message is the answer');
    assert.equal(regParse('<|start|>assistant to=self<|message|>still thinking').code, 'NO_JSON', 'reasoning alone is not an answer');
});

/* ================= injection ================= */
test('injection text: registry line, relationships, world notes, critical constraints', () => {
    fresh();
    const r = regEmpty();
    const m = regEnsure(r, 'Mira'); Object.assign(m.fields, { age: '25', pronouns: 'she/her', species: 'elf', height: '170cm', relationship_to_user: 'friend', key_facts: ['fears fire'] }); m.criticalFacts.push('cannot enter doorways');
    regEnsure(r, 'Tom').fields.age = '40';
    r.relationships.push({ id: '1', type: 'other', a: 'Mira', b: 'Tom', label: 'is mentor to', locked: false });
    r.worldNotes.text = ' Athens, 430 BCE ';
    const t = regTexts(r, 'Hero');
    assert.match(t.registry, /^\[Character Registry\]\nMira: 25 y\/o, she\/her, elf, 170cm\. Relationship to Hero: friend\. Facts: fears fire\n/);
    assert.match(t.registry, /\[Relationships\]\nMira is mentor to Tom\.\n\[\/Relationships\]$/);
    assert.equal(t.world, '[World Info]\nAthens, 430 BCE\n[/World Info]');
    assert.equal(t.critical, '[Critical Constraints]\nMUST NOT be contradicted — Mira: cannot enter doorways.\n[/Critical Constraints]');
    r.entities.Tom.included = false;
    assert.ok(!/Tom/.test(regTexts(r).registry), 'an entry that is not included is not told to the narrator, nor are its relationships');
    assert.deepEqual(regTexts(regEmpty()), { registry: '', world: '', critical: '', omitted: 0 });
});
test('regInject: the module off (or the extension off) clears all three blocks; on fills them', () => {
    fresh();
    const r = regEmpty(); regEnsure(r, 'Mira').fields.age = '25'; r.worldNotes.text = 'W'; r.entities.Mira.criticalFacts.push('c'); regSave(r);
    const by = () => Object.fromEntries(calls.splice(0).map((c) => [c[0], c[1]]));
    regInject();
    assert.deepEqual(Object.values(by()), ['', '', ''], 'off by default: data is kept but nothing is injected');
    turnOn(); regInject();
    const on = by();
    assert.match(on.CRT_REGISTRY_BLOCK, /Mira/); assert.match(on.CRT_WORLD_NOTES_BLOCK, /W/); assert.match(on.CRT_CRITICAL_FACTS_BLOCK, /MUST NOT/);
    getSettings().enabled = false; regInject();
    assert.deepEqual(Object.values(by()), ['', '', '']);
});
test('regInject: depths come from the settings; world notes use the depth-0 position', () => {
    fresh(); turnOn(); regCfg().injectionDepth = 3; regCfg().criticalDepth = 1;
    regInject();
    const c = Object.fromEntries(calls.map((a) => [a[0], a]));
    assert.equal(c.CRT_REGISTRY_BLOCK[3], 3); assert.equal(c.CRT_CRITICAL_FACTS_BLOCK[3], 1); assert.equal(c.CRT_WORLD_NOTES_BLOCK[3], 0);
    assert.equal(c.CRT_REGISTRY_BLOCK[2], 1, 'rolling chat depth'); assert.equal(c.CRT_WORLD_NOTES_BLOCK[2], 0, 'next to the scenario, not in the chat');
});

/* ================= running the extractor ================= */
const answer = (obj) => async () => (typeof obj === 'string' ? obj : JSON.stringify(obj));
test('a pass merges the answer, advances the watermark and injects', async () => {
    fresh(); turnOn(); ctx.chat = msgs(10);
    ctx.generateRaw = answer({ updates: { Mira: { sex: 'female', key_facts: ['x'] } }, relationships: [] });
    const r = await regRun(true);
    assert.deepEqual([r.ok, r.touched], [true, 1]);
    assert.equal(regGet().lastExtractedIndex, 10); assert.equal(regGet().entities.Mira.fields.sex, 'female');
    assert.ok(calls.some((c) => c[0] === 'CRT_REGISTRY_BLOCK' && /Mira/.test(c[1])));
});
test('a broken first answer gets one repair pass; two bad answers report the code and change nothing', async () => {
    fresh(); turnOn(); ctx.chat = msgs(4);
    let n = 0;
    ctx.generateRaw = async () => (++n === 1 ? 'sorry, here you go: {"updates": {' : '{"updates":{"A":{"age":"9"}}}');
    assert.equal((await regRun(true)).ok, true); assert.equal(n, 2);
    n = 0; ctx.generateRaw = async () => { n++; return 'nope'; };
    const bad = await regRun(true);
    assert.deepEqual([bad.ok, bad.code, n], [false, 'NO_JSON', 2]);
    assert.equal(regGet().entities.A.fields.age, '9');
});
test('the repair pass gets a larger token budget and (with schema on) a JSON schema', async () => {
    fresh(); turnOn(); ctx.chat = msgs(4);
    const lens = []; const schemas = [];
    let n = 0;
    ctx.generateRaw = async (opts) => { lens.push(opts.responseLength); schemas.push(opts.jsonSchema?.name ?? null); return ++n === 1 ? 'sorry, here you go: {"updates": {' : '{"updates":{"A":{"age":"9"}}}'; };
    getSettings().useSchema = true;
    try { assert.equal((await regRun(true)).ok, true); } finally { getSettings().useSchema = false; }
    assert.equal(n, 2);
    assert.ok(lens[1] > lens[0], `repair budget ${lens[1]} beats first ${lens[0]}`);
    assert.deepEqual(schemas, ['character_registry', 'character_registry']);
});
test('empty answers, a failing connection and an empty chat each have a code', async () => {
    fresh(); turnOn();
    assert.equal((await regRun(true)).code, 'NO_CHAT');
    ctx.chat = msgs(3);
    ctx.generateRaw = answer('   '); assert.equal((await regRun(true)).code, 'EMPTY_RESPONSE');
    ctx.generateRaw = async () => { throw new Error('down'); }; assert.equal((await regRun(true)).code, 'GENERATION_FAILED');
});
test('a result for a chat the user has left is discarded', async () => {
    fresh(); turnOn(); ctx.chat = msgs(5);
    ctx.generateRaw = async () => { ctx.chatId = 'chatB'; return '{"updates":{"Ghost":{"age":"1"}}}'; };
    assert.equal((await regRun(true)).code, 'CHAT_CHANGED');
    assert.equal(regGet().entities.Ghost, undefined);
});
test('edits made while the call runs survive (the result is merged into a fresh read)', async () => {
    fresh(); turnOn(); ctx.chat = msgs(5);
    const r0 = regEmpty(); regEnsure(r0, 'Keep'); r0.relationships.push({ id: 'x', type: 'other', a: 'Keep', b: 'Keep2', label: 'l', locked: false }); regSave(r0);
    ctx.generateRaw = async () => { const r = regGet(); r.relationships = []; delete r.entities.Keep; regEnsure(r, 'Added'); regSave(r); return '{"updates":{"Mira":{"age":"2"}}}'; };
    await regRun(true);
    const r = regGet();
    assert.deepEqual(Object.keys(r.entities).sort(), ['Added', 'Mira']);
    assert.equal(r.relationships.length, 0, 'a deleted relationship is not resurrected');
});
test('two passes never overlap', async () => {
    fresh(); turnOn(); ctx.chat = msgs(5);
    let release; ctx.generateRaw = () => new Promise((res) => { release = () => res('{"updates":{}}'); });
    const first = regRun(false);
    assert.equal((await regRun(true)).code, 'BUSY');
    release(); assert.equal((await first).ok, true);
});
test('auto extraction: every N messages, only with the module and the switch on, and a stale watermark cannot stall it', async () => {
    fresh(); ctx.chat = msgs(30); ctx.generateRaw = answer({ updates: {} });
    assert.equal(regCheckAuto(), false, 'module off');
    turnOn(); regCfg().autoExtract = false; assert.equal(regCheckAuto(), false, 'auto off');
    regCfg().autoExtract = true; ctx.chat = msgs(29); assert.equal(regCheckAuto(), false, 'not yet');
    ctx.chat = msgs(30); assert.equal(regCheckAuto(), true);
    await wait();
    assert.equal(regGet().lastExtractedIndex, 30);
    const g = regGet(); g.lastExtractedIndex = 100; regSave(g);
    ctx.chat = msgs(35); assert.equal(regCheckAuto(), false, 'the chat shrank: nothing new');
    assert.equal(regGet().lastExtractedIndex, 35, 'the watermark follows the shorter chat');
    ctx.chat = msgs(64); assert.equal(regCheckAuto(), false);
    ctx.chat = msgs(65); assert.equal(regCheckAuto(), true, 'N messages after the shrink, not after the old watermark');
    await wait();
});

/* ================= integration with the rest of VST ================= */
test('seeding takes bonds, party and named foes, without duplicates', () => {
    fresh();
    const s = emptyState();
    s.bonds.mira = { name: 'Mira' }; s.levels.party = { tom: { name: 'Tom' } }; s.levels.foes = { orc: { name: 'Orc', named: false }, vex: { name: 'Vex', named: true } };
    const r = regEmpty(); regEnsure(r, 'Mira');
    assert.equal(regSeed(r, s), 2);
    assert.deepEqual(Object.keys(r.entities).sort(), ['Mira', 'Tom', 'Vex']);
    assert.equal(regSeed(r, s), 0);
});
test('the registry is not state: an import file carrying it does not put it into the state', () => {
    fresh();
    const file = { ...buildExport(emptyState()), registry: { entities: { A: { fields: {} } } } };
    const next = readImport(file);
    assert.ok(!('registry' in next)); assert.ok(!('registry' in next.snapshots[-1].s));
    assert.ok(!('registry' in buildExport(getState())));
});
test('height chart export: only characters with a height, stencil by sex', () => {
    const r = regEmpty(); regEnsure(r, 'B').fields = { height: '180cm', sex: 'male' }; regEnsure(r, 'A').fields = { height: '150cm', sex: 'female' }; regEnsure(r, 'C').fields = { sex: 'male' };
    const d = regHeightChart(r, () => 0);
    assert.deepEqual(d.entries.map((e) => [e.name, e.heightCm, e.stencil]), [['A', 150, 'figure-pose'], ['B', 180, 'figure-male']]);
});

/* ================= the panel ================= */
test('the panel section escapes names and renders every part', () => {
    fresh(); turnOn();
    const r = regEmpty(); regEnsure(r, '<img src=x onerror=1>').fields.age = '3'; regEnsure(r, 'Mira').criticalFacts.push('<b>x</b>');
    r.pendingConflicts.push({ id: 'c', entity: 'Mira', field: 'age', oldValue: '1', newValue: '2' });
    r.relationships.push({ id: 'r1', type: 'other', a: 'Mira', b: 'Mira', label: 'l', locked: false });
    r.pendingRelationshipConflicts.push({ id: 'rc', oldSentence: 'o', newSentence: 'n' });
    regSave(r);
    const html = registryBody(getState(), true);
    assert.ok(!/<img src=x/.test(html)); assert.ok(!/<b>x<\/b>/.test(html));
    for (const c of ['ff5reg_c_ok', 'ff5reg_rc_ok', 'ff5reg_rel_del', 'ff5reg_rescan', 'ff5reg_notes', 'ff5reg_seed']) assert.ok(html.includes(c), c);
    assert.equal(registryBody(getState(), false), '');
});
test('every ff5reg_ class the section puts on screen has a CSS rule', () => {
    fresh(); turnOn();
    const css = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const r = regEmpty(); const m = regEnsure(r, 'Mira'); m.fields.key_facts = ['a']; m.criticalFacts.push('b'); m.excludeFromExtraction = true; m.included = false; regEnsure(r, 'Tom');
    r.relationships.push({ id: 'r1', type: 'other', a: 'Mira', b: 'Tom', label: 'l', locked: true });
    r.pendingConflicts.push({ id: 'c', entity: 'Mira', field: 'age', oldValue: '1', newValue: '2' });
    r.pendingRelationshipConflicts.push({ id: 'rc', oldSentence: 'o', newSentence: 'n' });
    r.worldNotes.locked = true; regSave(r);
    const html = registryInner();
    const used = [...new Set([...html.matchAll(/class="([^"]+)"/g)].flatMap((x) => x[1].split(/\s+/)).filter((c) => c.startsWith('ff5reg_')))];
    // classes that only mark an element for a click / change handler (the look comes from the shared ff5vst_ rules)
    const hooks = /^ff5reg_(field_input|lock_toggle|rescan|seed|heights|new_name|add_entity|expand|collapse|c_ok|c_no|rc_ok|rc_no|rel_lock|rel_del|rel_a|rel_b|rel_phrase|rel_add|notes_lock|del_entity|rel_label|flag_toggle|fact_add|fact_del|fact_input)$/;
    const missing = used.filter((c) => !hooks.test(c) && !new RegExp(`\\.${c}(?![\\w-])`).test(css));
    assert.deepEqual(missing, []);
    assert.ok(used.length > 15);
});

test('the registry pass waits for the state extractor, so the two calls never overlap', async () => {
    fresh(); turnOn(); ctx.chat = msgs(30);
    const order = [];
    ctx.generateRaw = async () => { order.push('registry'); return '{"updates":{}}'; };
    enqueue(async () => { await wait(60); order.push('state'); });
    regSchedule();
    await wait(150);
    assert.deepEqual(order, ['state', 'registry']);
});
