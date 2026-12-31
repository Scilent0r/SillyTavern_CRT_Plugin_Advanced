import test from 'node:test';
import assert from 'node:assert/strict';
import { vst } from './load.mjs';

const { emptyState, applyTurn, normalizeProposal, buildLedger, buildExtractionPrompt, buildSchema, buildTemplate, sectionsHtml, gateFor, gateShort, clipWords, focusCfg, getSettings, MODULES } = vst;

const nk = (x) => x.toLowerCase().replace(/\s+/g, '_');
let mes = 700;
const turn = (s, markers, narrative, recent = []) => applyTurn(s, { markers }, { mesId: mes++, userName: 'Hero', narrative, recent, levelEdits: {}, levelCodex: {} });
const stand = (name, line) => ({ key: 'NPCINFO', sign: '', args: [name, '', '', '', '', line], src: 'llm' });
const world = () => {
    getSettings().rollsEnabled = false;
    Object.assign(focusCfg(), { mode: 'focus', recent: 8, notebookFull: 6, budget: 2500 });
    const s = emptyState();
    for (const n of ['Aria Voss', 'Bram Hale']) s.bonds[nk(n)] = { name: n, bond: 3, sparks: 0, grudge: 0, locked: false, history: [] };
    return s;
};

/* ================= the compact bond row ================= */
test('gateShort says the same thing as gateFor, in fewer words, for every bond value', () => {
    const band = (b) => (b >= 12 ? 4 : b >= 8 ? 3 : b >= 5 ? 2 : b >= 2 ? 1 : 0);
    const seen = new Map();
    for (let b = -5; b <= 20; b++) {
        const long = gateFor(b); const short = gateShort(b);
        assert.ok(short.length <= long.length, `${b}: ${short}`);
        assert.equal(seen.get(band(b)) ?? (seen.set(band(b), short), short), short, 'one wording per band');
        assert.equal(gateShort(b) === gateShort(band(b) ? [0, 2, 5, 8, 12][band(b)] : 0), true);
    }
    assert.equal(new Set([...seen.values()]).size, 5);
});
test('the narrator bond row is compact: name, tier and number, what touch is allowed, a DC only when it matters', () => {
    const s = world(); s.bonds.aria_voss.grudge = 3; s.bonds.aria_voss.bond = 9;
    const text = buildLedger(s);
    assert.match(text, /- Aria Voss: trusting \(resentful\) \+9; kissing ok\./);
    assert.match(text, /- Bram Hale: warm \+3; hug \/ brief shoulder touch only\./);
    assert.ok(!/↔|BOND|dc_mod/.test(text));
    s.settings.modules.dnd = true; getSettings().rollsEnabled = true;
    assert.match(buildLedger(s), /- Bram Hale: warm \+3; hug \/ brief shoulder touch only\./, 'dc 0 is not printed');
    s.bonds.bram_hale.bond = 5; assert.match(buildLedger(s), /- Bram Hale: warm \+5; hand-holding, sustained touch ok; dc -1\./);
    getSettings().rollsEnabled = false;
});
test('the extractor ledger keeps its short form (name and tier only)', () => {
    assert.match(buildLedger(world(), { forExtractor: true }), /Known NPCs with bonds: Aria Voss \(warm\); Bram Hale \(warm\)/);
});

/* ================= reporting a standing line ================= */
test('the extractor can report a stance; the player wording is cleaned; the old shape still works', () => {
    const all = Object.fromEntries(MODULES.map((m) => [m, true]));
    const { markers } = normalizeProposal({ npc_status: [{ npc: 'Aria Voss', aware: '', fibs: '', circle: '', body: '', standing: 'Wary of the player; wants the map; speaks in clipped sentences.' }, { npc: 'Bram Hale', stance: 'Loyal, wants rest.' }, { npc: 'Cora', body: 'tired' }, { npc: 'Dov' }] }, all, 'Hero');
    const info = markers.filter((m) => m.key === 'NPCINFO');
    assert.deepEqual(info.map((m) => m.args), [['Aria Voss', '', '', '', '', 'Wary of Hero; wants the map; speaks in clipped sentences.'], ['Bram Hale', '', '', '', '', 'Loyal, wants rest.'], ['Cora', '', '', '', 'tired', '']]);
});
test('the schema, template and prompt carry the new field', () => {
    const m = { agendas: true };
    assert.ok('standing' in buildSchema(m).properties.npc_status.items.properties);
    assert.deepEqual(buildTemplate(m).npc_status, []);
    const s = world(); s.npcInfo.aria_voss = { name: 'Aria Voss', standing: 'Wary; wants the map; speaks clipped.' };
    const p = buildExtractionPrompt({ s, userName: 'Hero', userMsg: '', prevReplies: [], reply: 'Aria Voss nods.', modules: m });
    assert.match(p.user, /standing = ONE line, at most 25 words/);
    assert.match(p.user, /Standing lines \(write a new one only if it clearly changed in this reply\):\n- Aria Voss: Wary; wants the map; speaks clipped\./);
    assert.ok(!/- Aria Voss: Wary/.test(buildExtractionPrompt({ s, userName: 'Hero', userMsg: '', prevReplies: [], reply: 'Nobody here.', modules: m }).user), 'only for NPCs in the reply');
});

/* ================= what the engine accepts ================= */
test('a stance is stored with its turn, cut at 25 words, and reported as an event', () => {
    const s = world();
    const long = Array.from({ length: 40 }, (_, i) => `w${i}`).join(' ');
    turn(s, [stand('Aria Voss', long)], 'Aria Voss looks at Hero.');
    const line = s.npcInfo.aria_voss.standing;
    assert.equal(line.split(' ').length, 25); assert.ok(line.endsWith('…'));
    assert.equal(s.npcInfo.aria_voss.standingTurn, s.turn); assert.ok(s.lastCommit.events.includes('stance: Aria Voss'));
    assert.equal(clipWords('  a   b ', 5), 'a b'); assert.equal(clipWords('', 5), '');
});
test('the same line is no change; a new line replaces the old one', () => {
    const s = world();
    turn(s, [stand('Aria Voss', 'Warm and curious.')], 'Aria Voss smiles.');
    turn(s, [stand('Aria Voss', 'warm and curious.')], 'Aria Voss smiles again.');
    assert.ok(!s.lastCommit.events.some((e) => /stance/.test(e)));
    turn(s, [stand('Aria Voss', 'Cold now; wants Hero gone.')], 'Aria Voss glares.');
    assert.equal(s.npcInfo.aria_voss.standing, 'Cold now; wants Hero gone.');
});
test('an NPC who is not in this reply cannot change; names only from earlier replies do not count; the user cannot be an NPC', () => {
    const s = world();
    turn(s, [stand('Aria Voss', 'Plotting.'), stand('Hero', 'Brave.')], 'Bram Hale waits outside.', ['Aria Voss spoke yesterday.']);
    assert.equal(s.npcInfo.aria_voss?.standing, undefined);
    assert.ok(s.lastCommit.rejected.some((r) => /^STANDING_NOT_IN_TEXT: Aria Voss/.test(r)));
    assert.equal(s.npcInfo.hero, undefined);
});
test('at most three stance changes per reply', () => {
    const s = world();
    turn(s, ['A One', 'B Two', 'C Three', 'D Four'].map((n) => stand(n, `${n} is calm.`)), 'A One, B Two, C Three and D Four stand in a row.');
    assert.equal(Object.values(s.npcInfo).filter((n) => n.standing).length, 3);
    assert.ok(s.lastCommit.rejected.some((r) => /^STANDING_CAP/.test(r)));
});

/* ================= what the narrator is told ================= */
test('the narrator reads the stance right after the bond, only for NPCs in focus, and it is the first thing trimmed at level 3', () => {
    const s = world();
    s.npcInfo.aria_voss = { name: 'Aria Voss', standing: 'Wary but curious; wants the map; speaks in clipped sentences.' };
    s.npcInfo.bram_hale = { name: 'Bram Hale', standing: 'Loyal; wants rest.' };
    const focus = new Set(['aria_voss']);
    const text = buildLedger(s, { focus });
    assert.match(text, /- Aria Voss: warm \+3; hug \/ brief shoulder touch only\. Stance: Wary but curious; wants the map; speaks in clipped sentences\./);
    assert.ok(!/Loyal; wants rest/.test(text), 'out of focus: only the one-line list');
    assert.ok(!/Stance:/.test(buildLedger(s, { focus, level: 3 })));
    assert.match(buildLedger(s, { focus, level: 2 }), /Stance:/);
    assert.ok(!/Stance:/.test(buildLedger(s, { forExtractor: true })), 'the extractor gets standing lines in their own block');
});
test('an NPC without a bond still shows the stance (in the NPC status line)', () => {
    const s = world(); s.npcInfo.cora = { name: 'Cora', body: 'tired', standing: 'Suspicious; wants answers.' };
    assert.match(buildLedger(s), /NPC status: Cora \[tired\] stance: Suspicious; wants answers\./);
});
test('the panel shows the stance and escapes it', () => {
    const s = world(); s.npcInfo.cora = { name: 'Cora', standing: '<b>x</b> wary' };
    const html = sectionsHtml(s, true);
    assert.match(html, /💬<\/i><span>&lt;b&gt;x&lt;\/b&gt; wary/); assert.ok(!/<b>x<\/b> wary/.test(html));
    assert.match(html, /\| Stance: &lt;b&gt;x&lt;\/b&gt; wary/, 'also in the NPC status list of the agendas section');
});
