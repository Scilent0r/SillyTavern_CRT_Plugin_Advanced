import test from 'node:test';
import assert from 'node:assert/strict';
import { vst } from './load.mjs';

const {
    emptyState, applyTurn, applyThreads, normalizeProposal, buildLedger, buildExtractionPrompt, buildSchema, buildTemplate, threadsBody, castRows, castBody, sectionsHtml,
    messageHtml, MODULES, MODULE_INFO, presetModules, THREAD_KINDS, openThreads, focusCfg, getSettings, getState, saveMutation, commitEntry, restoreBefore, msgHash,
    regEmpty, regEnsure, regSave,
} = vst;

const ctx = globalThis.__vstCtx;
const nk = (x) => x.toLowerCase().replace(/\s+/g, '_');
let mes = 800;
const turn = (s, markers, narrative = 'Aria Voss and Hero talk.') => applyTurn(s, { markers }, { mesId: mes++, userName: 'Hero', narrative, recent: [], levelEdits: {}, levelCodex: {} });
const th = (id, npc, kind, text, status = 'open') => ({ key: 'THREAD', sign: '', args: [id, npc, kind, text, status], src: 'llm' });
const fresh = () => { getSettings().rollsEnabled = false; Object.assign(focusCfg(), { mode: 'focus', recent: 8, notebookFull: 6, budget: 2500 }); ctx.chat = []; ctx.chatMetadata = {}; ctx.chatId = 't'; ctx.name1 = 'Hero'; return emptyState(); };

/* ================= the module ================= */
test('open threads is a normal module: on by default, in the story and RPG presets, not in Minimal', () => {
    assert.ok(MODULES.includes('threads')); assert.equal(MODULE_INFO.threads.group, 'Story');
    assert.equal(emptyState().settings.modules.threads, true);
    assert.equal(presetModules('story').threads, true); assert.equal(presetModules('rpg').threads, true); assert.equal(presetModules('minimal').threads, false);
});
test('the extractor can report a new thread and settle one by id; broken entries are dropped', () => {
    const all = Object.fromEntries(MODULES.map((m) => [m, true]));
    const { markers } = normalizeProposal({ threads: [
        { id: '', npc: 'Aria Voss', kind: 'Promise', text: 'Promised the player a map by dawn.', status: 'open' },
        { id: 't3', npc: 'Aria Voss', kind: 'promise', text: '', status: 'Kept' },
        { id: '', npc: 'Bram', kind: 'debt', text: '', status: 'open' }, { id: '', npc: 'Cora', text: 'x', status: 'resolved' }, 'junk'] }, all, 'Hero');
    assert.deepEqual(markers.filter((m) => m.key === 'THREAD').map((m) => m.args), [['', 'Aria Voss', 'promise', 'Promised Hero a map by dawn.', 'open'], ['t3', 'Aria Voss', 'promise', '', 'resolved']]);
});
test('schema and template carry the field and its kinds', () => {
    const items = buildSchema({ threads: true }).properties.threads.items.properties;
    assert.deepEqual(items.kind.enum, THREAD_KINDS); assert.deepEqual(items.status.enum, ['open', 'resolved']);
    assert.deepEqual(buildTemplate({ threads: true }).threads, []);
});

/* ================= the engine ================= */
test('a new thread is stored with an id, a kind, the turn, and reported as an event', () => {
    const s = fresh();
    turn(s, [th('', 'Aria Voss', 'promise', 'Will bring the map by dawn.')]);
    assert.deepEqual(s.threads, [{ id: 't1', npc: 'Aria Voss', kind: 'promise', text: 'Will bring the map by dawn.', status: 'open', turn: s.turn }]);
    assert.ok(s.lastCommit.events.includes('thread: Aria Voss (promise) — Will bring the map by dawn.'));
    turn(s, [th('', 'Aria Voss', 'wish', 'Wants to see the sea someday.')]);
    assert.equal(s.threads[1].kind, 'promise', 'an unknown kind becomes a promise'); assert.equal(s.threads[1].id, 't2');
});
test('text is cut at 20 words; the NPC must be in this reply and not be the user', () => {
    const s = fresh();
    turn(s, [th('', 'Aria Voss', 'secret', Array.from({ length: 30 }, (_, i) => `w${i}`).join(' ')), th('', 'Zed', 'debt', 'Owes gold.'), th('', 'Hero', 'promise', 'Will win.')]);
    assert.equal(s.threads.length, 1); assert.equal(s.threads[0].text.split(' ').length, 20);
    assert.ok(s.lastCommit.rejected.some((r) => /^THREAD_NOT_IN_TEXT: Zed/.test(r))); assert.ok(s.lastCommit.rejected.some((r) => /^THREAD_TARGET/.test(r)));
});
test('the same thread is not opened twice, whatever the wording; limits: 4 per NPC, 3 per reply, 30 open', () => {
    const s = fresh();
    turn(s, [th('', 'Aria Voss', 'debt', 'Owes Hero fifty gold coins.'), th('', 'Aria Voss', 'debt', 'owes hero fifty gold coins')]);
    assert.equal(s.threads.length, 1); assert.ok(s.lastCommit.rejected.some((r) => /^THREAD_DUPLICATE/.test(r)));
    turn(s, ['Wants a horse from the stables', 'Needs a letter delivered north', 'Asks for healing herbs tomorrow', 'Begs shelter during the storm'].map((t) => th('', 'Aria Voss', 'request', t)));
    assert.equal(s.threads.length, 4, 'three new in a reply, and that also fills the per-NPC cap'); assert.ok(s.lastCommit.rejected.some((r) => /^THREAD_CAP/.test(r)));
    turn(s, [th('', 'Aria Voss', 'secret', 'Hides a second letter somewhere')]); assert.equal(s.threads.length, 4);
    const big = fresh();
    for (let i = 0; i < 12; i++) { const n = `Npc${i}`; applyThreads(big, ['Brings fresh bread tomorrow', 'Returns the borrowed sword', 'Delivers the sealed letter'].map((x) => th('', n, 'promise', x)), { turn: i, narr: n, isUser: () => false, events: [], rej: () => {} }); }
    assert.equal(openThreads(big).length, 30, 'never more than 30 open');
});
test('a thread is settled by its id only, once', () => {
    const s = fresh();
    turn(s, [th('', 'Aria Voss', 'promise', 'Will bring the map by dawn.')]);
    turn(s, [th('t1', '', 'promise', '', 'resolved'), th('t9', '', 'promise', '', 'resolved')], 'The map arrives.');
    assert.equal(s.threads[0].status, 'resolved'); assert.equal(s.threads[0].resolvedTurn, s.turn);
    assert.ok(s.lastCommit.events.some((e) => /^thread settled: Aria Voss/.test(e)));
    assert.ok(s.lastCommit.rejected.some((r) => /^THREAD_UNKNOWN: "t9"/.test(r)));
    turn(s, [th('t1', '', 'promise', '', 'resolved')]); assert.ok(s.lastCommit.rejected.some((r) => /^THREAD_UNKNOWN/.test(r)));
});
test('only the 5 newest settled threads are kept, and ids are never reused', () => {
    const s = fresh();
    for (let i = 0; i < 9; i++) { turn(s, [th('', 'Aria Voss', 'promise', `Distinct promise number${i} word${i}x`)]); turn(s, [th(`t${i + 1}`, '', 'promise', '', 'resolved')]); }
    assert.equal(s.threads.filter((t) => t.status === 'resolved').length, 5);
    turn(s, [th('', 'Aria Voss', 'debt', 'A completely fresh debt appears')]);
    assert.equal(s.threads.at(-1).id, 't10');
});
test('a module that is off collects nothing', () => {
    const s = fresh(); s.settings.modules.threads = false;
    turn(s, [th('', 'Aria Voss', 'promise', 'Will bring the map by dawn.')]);
    assert.deepEqual(s.threads, []);
});

/* ================= what the narrator and the extractor are told ================= */
const withThreads = () => {
    const s = fresh();
    for (const n of ['Aria Voss', 'Bram Hale']) s.bonds[nk(n)] = { name: n, bond: 3, sparks: 0, grudge: 0, locked: false, history: [] };
    s.threads = [{ id: 't1', npc: 'Aria Voss', kind: 'promise', text: 'Will bring the map by dawn.', status: 'open', turn: 3 }, { id: 't2', npc: 'Bram Hale', kind: 'secret', text: 'Knows who took the key.', status: 'open', turn: 4 }, { id: 't3', npc: 'Aria Voss', kind: 'debt', text: 'Paid already.', status: 'resolved', turn: 1 }];
    s.threadSeq = 3;
    return s;
};
test('the narrator reads the open threads of NPCs in focus, never the settled ones; the tightest budget level drops them', () => {
    const s = withThreads();
    assert.match(buildLedger(s), /Open threads \(remember them, honor them, do not repeat them\): Aria Voss \(promise\): Will bring the map by dawn\.; Bram Hale \(secret\): Knows who took the key\./);
    const focus = new Set(['aria_voss']);
    const text = buildLedger(s, { focus });
    assert.match(text, /Aria Voss \(promise\)/); assert.ok(!/Bram Hale \(secret\)/.test(text)); assert.ok(!/Paid already/.test(text));
    assert.ok(!/Open threads/.test(buildLedger(s, { focus, level: 3 })));
    assert.ok(!/Open threads/.test(buildLedger(s, { forExtractor: true })), 'no reply text: no block');
});
test('the extractor sees the ids of the open threads of NPCs named in the reply, and is told the rule', () => {
    const s = withThreads();
    const text = buildLedger(s, { forExtractor: true, replyText: 'Aria Voss arrives with the map.' });
    assert.match(text, /Open threads \(settle one by its id only when this reply clearly settles it\):\n- t1 Aria Voss \(promise\): Will bring the map by dawn\./);
    assert.ok(!/t2 Bram Hale/.test(text));
    const p = buildExtractionPrompt({ s, userName: 'Hero', userMsg: '', prevReplies: [], reply: 'Aria Voss arrives with the map.', modules: { threads: true } });
    assert.match(p.user, /- t1 Aria Voss/); assert.match(p.user, /threads: open loops that belong to a NAMED NPC/);
});

/* ================= the panel ================= */
test('the threads list shows kind, owner and age, escapes text, keeps settled ones in a closed block, and offers buttons only in the panel', () => {
    const s = withThreads(); s.threads[0].text = '<b>x</b>'; s.threads[2].text = 'Paid already, and the long story of how it was paid is told in full detail right here.';
    const panel = threadsBody(s, true); const msg = threadsBody(s, false);
    assert.match(panel, /🤝 <b>Aria Voss<\/b>: &lt;b&gt;x&lt;\/b&gt;/); assert.match(panel, /🤫 <b>Bram Hale<\/b>/);
    assert.match(panel, /data-act="thread-done" data-k="t1"/); assert.match(panel, /data-act="thread-del" data-k="t2"/); assert.match(panel, /data-act="thread-add"/);
    assert.match(panel, /data-act="thread-clear"/); assert.ok(!/data-act/.test(msg));
    assert.match(panel, /<details class="ff5vst_keep ff5vst_settled" data-keep="threads:settled"><summary>Settled \(1\)<\/summary><div class="ff5vst_line">✓ <b>Aria Voss<\/b> — Paid already, and the long story of how it was paid is told…/);
    assert.ok(!/ open>/.test(panel.slice(panel.indexOf('ff5vst_settled'), panel.indexOf('ff5vst_settled') + 80)), 'closed by default');
    assert.match(threadsBody(fresh(), false), /None/); assert.ok(!/Settled/.test(threadsBody(fresh(), false)));
});
test('the section follows its module', () => {
    const s = withThreads();
    assert.match(sectionsHtml(s, true), /🧵 Open threads/);
    s.settings.modules.threads = false; assert.ok(!/🧵 Open threads/.test(sectionsHtml(s, true)));
});
test('a thread removed by hand stays removed after a swipe (BUG-1 for threads)', () => {
    ctx.chatMetadata = {}; ctx.chatId = 'th'; ctx.name1 = 'Hero';
    ctx.chat = [{ is_user: false, mes: 'Hello.' }, { is_user: true, mes: 'Hi.' }, { is_user: false, mes: 'Aria Voss promises a map.' }, { is_user: true, mes: 'ok' }, { is_user: false, mes: 'Aria Voss waves.' }];
    getState();
    commitEntry(2, msgHash(ctx.chat[2].mes), { m: [th('', 'Aria Voss', 'promise', 'Promises the map.')], ok: true });
    commitEntry(4, msgHash(ctx.chat[4].mes), { m: [], ok: true });
    assert.equal(getState().threads.length, 1);
    saveMutation((s) => { s.threads = s.threads.filter((x) => x.id !== 't1'); });
    restoreBefore(4);
    assert.equal(getState().threads.length, 0);
});

/* ================= the cast ================= */
const cast = () => {
    const s = withThreads();
    s.settings.modules.levels = true;
    s.agendas.aria_voss = { name: 'Aria Voss', agenda: 'buy supplies', step: 1, max: 3, location: '', setTurn: 1, done: false };
    s.npcLocations.aria_voss = { name: 'Aria Voss', location: 'the market', activity: 'haggling' };
    s.npcInfo.aria_voss = { name: 'Aria Voss', standing: 'Wary but curious.' };
    s.levels.party.cora_lane = { name: 'Cora Lane', level: 20, rank: 'x', xp: 0, totalXp: 0, ups: [], wound: 2 };
    s.thoughts = [{ turn: 1, npc: 'Aria Voss', text: 'Old thought.' }, { turn: 2, npc: 'Aria Voss', text: 'Can I trust him?' }];
    s.bonds.bram_hale.grudge = 3;
    return s;
};
test('the cast lists everybody the tracker knows, from every source, once each', () => {
    const s = cast();
    ctx.chat = [{ mes: 'Aria Voss speaks.' }];
    s.bonds.abel_zane = { name: 'Abel Zane', bond: 0, sparks: 0, grudge: 0, locked: false, history: [] }; // sorts first by name, but is not in the scene
    const r = regEmpty(); Object.assign(regEnsure(r, 'Dov Reyes').fields, { age: '40', species: 'dwarf', relationship_to_user: 'rival', status: 'angry' }); regSave(r); s.settings.modules.registry = true;
    const rows = castRows(s);
    assert.deepEqual(rows.map((x) => x.name), ['Cora Lane', 'Aria Voss', 'Bram Hale', 'Abel Zane', 'Dov Reyes'], 'in focus first (party before the rest), then everybody else by name');
    const [cora, aria, bram, , dov] = rows;
    assert.deepEqual([aria.inFocus, bram.inFocus, cora.inFocus, dov.inFocus], [true, true, true, false]);
    assert.equal(aria.standing, 'Wary but curious.'); assert.equal(aria.thought, 'Can I trust him?'); assert.equal(aria.threads, 1); assert.equal(aria.where.location, 'the market');
    assert.equal(cora.party, true); assert.equal(cora.wound, 2); assert.equal(dov.reg.species, 'dwarf');
});
test('the cast is one collapsible card per character: tags, chips, details; markup in names is escaped', () => {
    const s = cast(); s.npcInfo.aria_voss.standing = '<i>wary</i>';
    s.bonds.evil = { name: '<img src=x onerror=1>', bond: 0, sparks: 0, grudge: 0, locked: false, history: [] };
    ctx.chat = [{ mes: 'Aria Voss speaks.' }];
    const html = castBody(s);
    assert.match(html, /<details class="ff5vst_castc ff5vst_keep ff5vst_tier_warm" data-keep="cast:aria_voss" open><summary><b>Aria Voss<\/b><span class="ff5vst_tag scene">in scene<\/span><span class="ff5vst_tag focus"[^>]*>⭐<\/span><span class="ff5vst_castchips"><span class="ff5vst_castchip warm">warm \+3<\/span><span class="ff5vst_castchip">🧵 1<\/span>/);
    assert.match(html, /📍<\/i><span>the market — haggling/); assert.match(html, /💬<\/i><span>&lt;i&gt;wary&lt;\/i&gt;/); assert.match(html, /💭<\/i><span>Can I trust him\?/);
    assert.match(html, /🧵<\/i><span>🤝 Will bring the map by dawn\./);
    assert.match(html, /<summary><b>Bram Hale<\/b><span class="ff5vst_tag focus"[^>]*>⭐<\/span><span class="ff5vst_castchips"><span class="ff5vst_castchip warm">warm \+3 ⚠/);
    assert.match(html, /Cora Lane<\/b><span class="ff5vst_tag">party<\/span>[\s\S]*●●○○/);
    assert.ok(!/<img src=x/.test(html)); assert.match(html, /&lt;img src=x onerror=1&gt;/);
    assert.match(html, /data-act="cast-open"/); assert.match(html, /data-act="cast-close"/);
});
test('cards start open for characters in the scene or in focus and closed for the rest; a card with nothing says so', () => {
    const s = cast(); s.bonds.zed = { name: 'Zed', bond: 0, sparks: 0, grudge: 0, locked: false, history: [] };
    ctx.chat = [{ mes: 'Aria Voss speaks.' }];
    const html = castBody(s);
    assert.match(html, /data-keep="cast:aria_voss" open>/); assert.match(html, /data-keep="cast:zed">/);
    assert.match(html, /data-keep="cast:zed"><summary><b>Zed<\/b>[\s\S]*?<span class="ff5vst_castchip neutral">neutral 0<\/span>/);
    const lone = fresh(); lone.bonds.q = { name: 'Quiet', bond: 0, sparks: 0, grudge: 0, locked: false, history: [] }; ctx.chat = [];
    assert.match(castBody(lone), /nothing recorded yet/);
});
test('the plan of a character who is in the scene is shown on hold, and the live activity is what they are doing', () => {
    const s = cast(); ctx.chat = [{ mes: 'Aria Voss sits down.' }];
    s.npcLocations.aria_voss.turn = 12;
    let html = castBody(s);
    assert.match(html, /<div class="ff5vst_castrow hold"><i>🎯<\/i><span>Plan on hold while in the scene: buy supplies \(1\/3\)/);
    assert.match(html, /the market — haggling <em>t12<\/em>/);
    ctx.chat = [{ mes: 'Somebody else entirely.' }];
    html = castBody(s);
    assert.match(html, /<div class="ff5vst_castrow"><i>🎯<\/i><span>Plan: buy supplies \(1\/3\)/); assert.ok(!/hold/.test(html.slice(html.indexOf('cast:aria_voss'), html.indexOf('cast:aria_voss') + 900)));
    s.agendas.aria_voss.done = true;
    assert.ok(!/🎯/.test(castBody(s).slice(castBody(s).indexOf('cast:aria_voss'), castBody(s).indexOf('cast:bram_hale'))), 'a finished plan is not shown');
});
test('the cast section is panel-only, needs one of its modules and at least one character', () => {
    const s = cast();
    ctx.chat = [{ mes: 'Aria Voss speaks.' }];
    assert.match(sectionsHtml(s, true), /🎭 Cast/); assert.ok(!/🎭 Cast/.test(sectionsHtml(s, false)), 'not in the per-message block');
    assert.ok(!/🎭 Cast/.test(messageHtml({ s }, 1)));
    for (const m of ['bonds', 'agendas', 'threads', 'registry', 'levels']) s.settings.modules[m] = false;
    assert.ok(!/🎭 Cast/.test(sectionsHtml(s, true)));
    assert.ok(!/🎭 Cast/.test(sectionsHtml(fresh(), true)), 'nobody known yet');
});
test('without a chat, nobody is marked in focus; the list stays capped', () => {
    const s = cast();
    ctx.chat = [];
    assert.ok(castRows(s).every((r) => r.inFocus === null));
    for (let i = 0; i < 60; i++) s.bonds[`n${i}`] = { name: `Npc ${i}`, bond: 0, sparks: 0, grudge: 0, locked: false, history: [] };
    assert.equal(castRows(s).length, 40);
});

test('an NPC who only has an open thread (no bond, no agenda) is in focus when named, and the thread reaches the narrator', () => {
    const s = fresh();
    s.threads = [{ id: 't1', npc: 'Mara Quill', kind: 'debt', text: 'Owes the innkeeper two silver.', status: 'open', turn: 2 }];
    const none = vst.focusKeys(s, 'Nobody relevant here.'); assert.ok(!none.has('mara_quill'));
    const named = vst.focusKeys(s, 'Mara Quill walks in.'); assert.ok(named.has('mara_quill'));
    assert.match(buildLedger(s, { focus: named }), /Mara Quill \(debt\): Owes the innkeeper two silver\./);
    assert.ok(!/Mara Quill/.test(buildLedger(s, { focus: none })));
});
test('a party member with nothing else recorded is in focus', () => {
    const s = fresh(); s.settings.modules.levels = true;
    s.levels.party.cora_lane = { name: 'Cora Lane', level: 20, rank: 'x', xp: 0, totalXp: 0, ups: [], wound: 0 };
    assert.ok(vst.focusKeys(s, 'Something else entirely.').has('cora_lane'));
});

test('one reply opens at most three threads, even across different NPCs', () => {
    const s = fresh();
    turn(s, ['Aria Voss', 'Bram Hale', 'Cora Lane', 'Dov Reyes'].map((n, i) => th('', n, 'promise', ['Brings bread tomorrow', 'Returns the sword', 'Delivers the letter', 'Guards the gate'][i])), 'Aria Voss, Bram Hale, Cora Lane and Dov Reyes arrive.');
    assert.equal(s.threads.length, 3);
    assert.ok(s.lastCommit.rejected.some((r) => /^THREAD_CAP: too many threads/.test(r)));
});
