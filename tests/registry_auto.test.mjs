import test from 'node:test';
import assert from 'node:assert/strict';
import { vst } from './load.mjs';

const { getState, getSettings, regCfg, regGet, regEmpty, regSave, REG_DEFAULTS, wireEvents, sectionsHtml, emptyState } = vst;

const ctx = globalThis.__vstCtx;
ctx.setExtensionPrompt = () => {};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const msgs = (n) => Array.from({ length: n }, (_, i) => ({ name: i % 2 ? 'Mira' : 'Hero', is_user: i % 2 === 0, mes: `line ${i}`, swipes: undefined }));
const calls = { registry: 0, state: 0 };

wireEvents(); // the real wiring: handlers land in globalThis.__vstHandlers
const fire = (ev, ...a) => Promise.all((globalThis.__vstHandlers[ev] || []).map((h) => h(...a)));

const fresh = (n, every = 15) => {
    ctx.chatMetadata = {}; ctx.chat = msgs(n); ctx.chatId = `chat${Math.random()}`; ctx.name1 = 'Hero';
    Object.assign(regCfg(), { ...REG_DEFAULTS, migrated: true, extractEveryN: every });
    getSettings().enabled = true; getSettings().profileId = ''; getSettings().waitBeforeSend = false;
    getState().settings.modules.registry = true;
    calls.registry = 0; calls.state = 0;
    // the one stub answers both extractor calls (state clerk / registry), told apart by their system prompt
    ctx.generateRaw = async ({ systemPrompt }) => {
        if (/fact registry/.test(systemPrompt)) { calls.registry++; return JSON.stringify({ updates: { Mira: { age: '25', key_facts: ['likes tea'] } }, relationships: [] }); }
        calls.state++; return JSON.stringify({ location: '' });
    };
};

test('the real event flow: the AI message that crosses the interval triggers a registry pass, nothing before that', async () => {
    fresh(14);
    await fire('MESSAGE_RECEIVED', 13, 'normal');
    await wait(300);
    assert.equal(calls.registry, 0, '14 messages < 15: not yet');
    ctx.chat = msgs(15);
    await fire('MESSAGE_RECEIVED', 14, 'normal');
    await wait(400);
    assert.equal(calls.registry, 1, 'the pass ran by itself');
    assert.equal(regGet().entities.Mira.fields.age, '25');
    assert.equal(regGet().lastExtractedIndex, 15);
});
test('the next pass is due N messages after the last one, again without any button', async () => {
    fresh(15);
    await fire('MESSAGE_RECEIVED', 14, 'normal'); await wait(400);
    assert.equal(calls.registry, 1);
    ctx.chat = msgs(29); await fire('MESSAGE_RECEIVED', 28, 'normal'); await wait(300);
    assert.equal(calls.registry, 1, '14 new messages: not yet');
    ctx.chat = msgs(30); await fire('MESSAGE_RECEIVED', 29, 'normal'); await wait(400);
    assert.equal(calls.registry, 2);
    assert.equal(regGet().lastExtractedIndex, 30);
});
test('the module off, or auto-extract off: no pass', async () => {
    fresh(20); getState().settings.modules.registry = false;
    await fire('MESSAGE_RECEIVED', 19, 'normal'); await wait(300);
    assert.equal(calls.registry, 0);
    fresh(20); regCfg().autoExtract = false;
    await fire('MESSAGE_RECEIVED', 19, 'normal'); await wait(300);
    assert.equal(calls.registry, 0);
});
test('a long existing chat is picked up on the first message after the module is switched on', async () => {
    fresh(120, 30);
    await fire('MESSAGE_RECEIVED', 119, 'normal'); await wait(400);
    assert.equal(calls.registry, 1);
});

/* ================= what the panel header says ================= */
const headerStamp = (html) => (html.match(/data-sec="registry"[\s\S]*?<span class="ff5vst_turn">([^<]*)<\/span>/) || [])[1];
test('the registry header says what is going on, not the state tracker\'s "never updated"', async () => {
    fresh(6, 15);
    const s = getState();
    assert.match(headerStamp(sectionsHtml(s, true)), /^not run yet · next pass in 9 messages$/);
    ctx.chat = msgs(15);
    assert.match(headerStamp(sectionsHtml(s, true)), /^not run yet · next pass is due/);
    await fire('MESSAGE_RECEIVED', 14, 'normal'); await wait(400);
    assert.match(headerStamp(sectionsHtml(s, true)), /^updated at message 15 · next pass in 15 messages$/);
    ctx.chat = msgs(20);
    assert.match(headerStamp(sectionsHtml(s, true)), /next pass in 10 messages$/);
    regCfg().autoExtract = false;
    assert.match(headerStamp(sectionsHtml(s, true)), /^updated at message 15 · auto-extract off$/);
});

test('an automatic pass is visible even with the panel closed: a note on success, a warning with the reason on failure', async () => {
    fresh(15); globalThis.__toasts = [];
    await fire('MESSAGE_RECEIVED', 14, 'normal'); await wait(400);
    assert.deepEqual(globalThis.__toasts.map((t) => t[0]), ['info']);
    assert.match(globalThis.__toasts[0][1], /1 character\(s\)/);
    fresh(15); globalThis.__toasts = [];
    const ok = ctx.generateRaw;
    ctx.generateRaw = async (a) => { if (/fact registry/.test(a.systemPrompt)) throw new Error('backend down'); return ok(a); };
    await fire('MESSAGE_RECEIVED', 14, 'normal'); await wait(400);
    const w = globalThis.__toasts.find((t) => t[0] === 'warning');
    assert.ok(w, 'a warning was shown'); assert.match(w[1], /extractor call failed/i);
    assert.equal(regGet().lastExtractedIndex, 0, 'a failed pass is retried on the next message');
});
test('a manual rescan does not add toasts (its status line is already on screen)', async () => {
    fresh(6); globalThis.__toasts = [];
    const { regRun } = vst;
    await regRun(true);
    assert.deepEqual(globalThis.__toasts, []);
});

test('after a failed automatic pass the next tries wait 3 messages, then resume (and a success clears it)', async () => {
    fresh(15); globalThis.__toasts = [];
    let fail = true;
    const ok = ctx.generateRaw;
    ctx.generateRaw = async (a) => { if (fail && /fact registry/.test(a.systemPrompt)) { calls.registry++; throw new Error('down'); } return ok(a); };
    await fire('MESSAGE_RECEIVED', 14, 'normal'); await wait(400);
    assert.equal(calls.registry, 1);
    for (const n of [16, 17]) { ctx.chat = msgs(n); await fire('MESSAGE_RECEIVED', n - 1, 'normal'); await wait(300); }
    assert.equal(calls.registry, 1, 'messages 16 and 17: still backing off');
    fail = false; ctx.chat = msgs(18); await fire('MESSAGE_RECEIVED', 17, 'normal'); await wait(400);
    assert.equal(calls.registry, 2, 'message 18: retried');
    assert.equal(regGet().lastExtractedIndex, 18);
});
