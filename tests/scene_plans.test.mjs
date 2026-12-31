import test from 'node:test';
import assert from 'node:assert/strict';
import { vst } from './load.mjs';

const { emptyState, applyTurn, applyThreads, buildLedger, buildInjection, sceneKeys, sectionsHtml, focusCfg, getSettings, castRows, openThreads } = vst;

const ctx = globalThis.__vstCtx;
let mes = 900;
const turn = (s, markers, narrative, recent = []) => applyTurn(s, { markers }, { mesId: mes++, userName: 'Hero', narrative, recent, levelEdits: {}, levelCodex: {} });
const loc = (name, place, doing) => ({ key: 'LOC', sign: '', args: [name, place, doing], src: 'llm' });
const plan = (o = {}) => ({ name: 'Aria Voss', agenda: 'walk toward the brick buildings', step: 0, max: 1, location: 'the brick buildings', setTurn: 1, done: false, ...o });
const world = (mode = 'all') => {
    getSettings().rollsEnabled = false;
    Object.assign(focusCfg(), { mode, recent: 8, notebookFull: 6, budget: 0 });
    ctx.chat = []; ctx.chatMetadata = {}; ctx.chatId = 'sp'; ctx.name1 = 'Hero';
    const s = emptyState(); s.turn = 5;
    s.bonds.aria_voss = { name: 'Aria Voss', bond: 3, sparks: 0, grudge: 0, locked: false, history: [] };
    s.agendas.aria_voss = plan();
    s.npcLocations.aria_voss = { name: 'Aria Voss', location: 'the market', activity: 'sitting on a crate', turn: 4 };
    return s;
};
const present = 'Aria Voss sits and talks with Hero.';
const absent = 'Hero watches the street alone.';

/* ================= the engine: a plan is on hold while the NPC is in the scene ================= */
test('while the NPC is in the scene the plan does not advance', () => {
    const s = world();
    for (let i = 0; i < 2; i++) turn(s, [], present);
    assert.deepEqual([s.agendas.aria_voss.step, s.agendas.aria_voss.sceneRun, s.agendas.aria_voss.done], [0, 2, false]);
});
test('after three replies in the scene the plan counts as overtaken the moment they leave: dropped, so a fresh one can be set', () => {
    const s = world();
    for (let i = 0; i < 3; i++) turn(s, [], present);
    turn(s, [], absent);
    const a = s.agendas.aria_voss;
    assert.deepEqual([a.done, a.superseded, a.step, a.sceneRun], [true, true, 0, 0]);
    assert.ok(s.lastCommit.events.some((e) => /^agenda dropped: Aria Voss — walk toward the brick buildings \(overtaken while they were in the scene\)/.test(e)));
    assert.equal(s.npcLocations.aria_voss.activity, 'sitting on a crate', 'no false "just arrived"');
});
test('a short visit does not cost the plan: it resumes and completes as before', () => {
    const s = world();
    turn(s, [], present); turn(s, [], present);
    turn(s, [], absent);
    assert.equal(s.agendas.aria_voss.step, 1); assert.equal(s.agendas.aria_voss.done, true); assert.ok(!s.agendas.aria_voss.superseded);
    assert.equal(s.npcLocations.aria_voss.activity, 'just arrived'); assert.equal(s.npcLocations.aria_voss.turn, s.turn);
});
test('an NPC who was never in the scene keeps ticking, and the scene counter resets when they are away', () => {
    const s = world(); s.agendas.aria_voss.max = 3;
    turn(s, [], absent); turn(s, [], absent);
    assert.equal(s.agendas.aria_voss.step, 2);
    turn(s, [], present); assert.equal(s.agendas.aria_voss.sceneRun, 1);
    turn(s, [], absent); assert.equal(s.agendas.aria_voss.sceneRun, 0);
});
test('a reported activity is stamped with the turn it was seen', () => {
    const s = world();
    turn(s, [loc('Aria Voss', 'the market', 'standing up')], present);
    assert.deepEqual([s.npcLocations.aria_voss.activity, s.npcLocations.aria_voss.turn], ['standing up', s.turn]);
});

/* ================= who is in the scene ================= */
test('sceneKeys: named in the last three messages; null without chat text', () => {
    const s = world(); s.bonds.bram_hale = { name: 'Bram Hale', bond: 0, sparks: 0, grudge: 0, locked: false, history: [] };
    assert.equal(sceneKeys(s), null);
    assert.deepEqual([...sceneKeys(s, 'Aria Voss waves.')], ['aria_voss']);
    ctx.chat = [{ mes: 'Bram Hale was here earlier.' }, { mes: 'x' }, { mes: 'y' }, { mes: 'Aria Voss now.' }];
    assert.deepEqual([...sceneKeys(s)], ['aria_voss'], 'only the last three messages count');
});

/* ================= what the narrator reads ================= */
test('the narrator does not read the plan of an NPC who is in the scene (it reads what they are doing); finished plans are for the extractor', () => {
    const s = world();
    const away = buildLedger(s, { scene: new Set() });
    assert.match(away, /Agendas: Aria Voss — walk toward the brick buildings \(step 0\/1, at the market\)/);
    const here = buildLedger(s, { scene: new Set(['aria_voss']) });
    assert.ok(!/Agendas:/.test(here)); assert.match(here, /NPC locations: Aria Voss: the market \(sitting on a crate\)/);
    s.agendas.aria_voss.done = true; s.agendas.aria_voss.superseded = true;
    assert.ok(!/Agendas:/.test(buildLedger(s, { scene: new Set() })), 'the narrator gets no finished plans');
    assert.match(buildLedger(s, { forExtractor: true }), /Agendas: Aria Voss — plan "walk toward the brick buildings" was overtaken, needs a new agenda/);
    s.agendas.aria_voss.superseded = false;
    assert.match(buildLedger(s, { forExtractor: true }), /Aria Voss — completed "walk toward the brick buildings", needs a new agenda/);
});
test('end to end: the injected text follows the live chat', () => {
    const s = world();
    ctx.chat = [{ mes: 'Aria Voss sits down.' }];
    assert.ok(!/Agendas:/.test(buildInjection(s, 'Hero')));
    ctx.chat = [{ mes: 'The street is quiet.' }];
    assert.match(buildInjection(s, 'Hero'), /Agendas: Aria Voss/);
});

/* ================= the panel ================= */
test('the agendas list says plan, on hold, dropped, and how old each activity is', () => {
    const s = world(); ctx.chat = [{ mes: 'Aria Voss sits.' }];
    const html = sectionsHtml(s, true);
    assert.match(html, /<b>Plans<\/b>/); assert.match(html, /<b>Where they are, and what they are doing<\/b>/);
    assert.match(html, /plan: walk toward the brick buildings \(Step 0\/1\) <span class="ff5vst_muted">· on hold while in the scene<\/span>/);
    assert.match(html, /@ the market — sitting on a crate <span class="ff5vst_muted">t4<\/span>/);
    s.agendas.aria_voss.done = true; s.agendas.aria_voss.superseded = true;
    assert.match(sectionsHtml(s, true), /· dropped: overtaken in the scene/);
    s.agendas.aria_voss.superseded = false; assert.match(sectionsHtml(s, true), /Step 0\/1\) ✅/);
});
test('the Cast header says how many are in focus, not "never updated"', () => {
    const s = world('focus'); ctx.chat = [{ mes: 'Aria Voss sits.' }];
    s.bonds.bram_hale = { name: 'Bram Hale', bond: 0, sparks: 0, grudge: 0, locked: false, history: [] };
    const stamp = (html) => (html.match(/data-sec="cast"[\s\S]*?<span class="ff5vst_turn">([^<]*)<\/span>/) || [])[1];
    assert.equal(stamp(sectionsHtml(s, true)), '1 in focus · 2 known');
    ctx.chat = [];
    assert.equal(stamp(sectionsHtml(s, true)), '2 known');
    assert.equal(castRows(s).length, 2);
});

/* ================= settled threads ================= */
const t = (id, npc, text, status = 'open') => ({ key: 'THREAD', sign: '', args: [id, npc, 'promise', text, status], src: 'llm' });
const run = (s, markers, turnNo, narr = 'Aria Voss talks.') => applyThreads(s, markers, { turn: turnNo, narr, isUser: () => false, events: [], rej: (r, d) => (s.__rej ??= []).push(`${r}: ${d}`) });
test('a settled thread stops the same promise being opened again for 10 replies, then it may come back', () => {
    const s = emptyState();
    run(s, [t('', 'Aria Voss', 'Will bring the map by dawn.')], 1);
    run(s, [t('t1', '', '', 'resolved')], 5);
    run(s, [t('', 'Aria Voss', 'Will bring the map by dawn')], 8);
    assert.equal(openThreads(s).length, 0); assert.ok(s.__rej.some((r) => /^THREAD_DUPLICATE: Aria Voss: that thread is already open or was just settled/.test(r)));
    run(s, [t('', 'Aria Voss', 'Will bring the map by dawn')], 16);
    assert.equal(openThreads(s).length, 1, 'later it is a new promise');
});
test('settled threads are forgotten after 30 replies and at most 5 are kept', () => {
    const s = emptyState();
    run(s, [t('', 'Aria Voss', 'Distinct first promise about horses')], 1); run(s, [t('t1', '', '', 'resolved')], 2);
    run(s, [], 31); assert.equal(s.threads.length, 1, 'still there: 29 replies after it was settled');
    run(s, [], 33); assert.equal(s.threads.length, 0, 'gone after 30 replies');
    for (let i = 0; i < 8; i++) { run(s, [t('', 'Aria Voss', ['Feeds the stable horses nightly', 'Sharpens the captain blade', 'Delivers the sealed letters', 'Bakes fresh bread tomorrow', 'Pours wine for guests', 'Draws the northern map', 'Hides the cellar keys', 'Repairs the river boats'][i])], 40 + i * 2); run(s, [t(`t${s.threadSeq}`, '', '', 'resolved')], 41 + i * 2); }
    assert.equal(s.threads.filter((x) => x.status === 'resolved').length, 5);
});
