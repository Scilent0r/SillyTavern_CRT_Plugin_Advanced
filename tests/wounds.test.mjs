import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { vst } from './load.mjs';

const {
    emptyState, applyTurn, applyLevelEdit, resolveRoll, modBreakdown, levelCfg, cumXp, WOUND_NAMES, WOUND_MAX, woundOf, woundsOn, woundList, moveWound, bodyOf,
    fightBody, levelsBody, sectionsHtml, diceCard, buildLedger, buildInjection, normalizeProposal, buildTemplate, getSettings, getState, dialogLevelSettings, MODULES,
} = vst;

const nk = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim().replace(/\s+/g, '_');
const mk = ({ you = 35, foes = [], party = [], turn = 5 } = {}) => {
    getSettings().rollsEnabled = true;
    const s = emptyState();
    s.settings.modules.levels = true;
    s.turn = turn;
    Object.assign(s.levels.player, { level: you, xp: 0, totalXp: cumXp(you) });
    for (const f of foes) {
        s.levels.foes[nk(f.name)] = { name: f.name, named: !!f.named, rank: 'trained', level: f.level ?? 35, engineLevel: f.level ?? 35, manual: false, unseen: false, firstTurn: 1, lastTurn: turn, defeated: false, defeatTurn: null, escTurn: null, kills: 0, live: f.live ? 1 : 0, liveTurn: f.live ? turn : null, wound: f.wound || 0 };
    }
    for (const m of party) {
        s.levels.party[nk(m.name)] = { name: m.name, level: m.level ?? 35, engineLevel: m.level ?? 35, rank: 'x', xp: 0, totalXp: cumXp(m.level ?? 35), joinedTurn: 1, lastTurn: turn, ups: [], wound: m.wound || 0 };
    }
    return s;
};
let mes = 500;
const turn = (s, markers, narrative, extra = {}) => applyTurn(s, { markers }, { mesId: mes++, userName: 'Hero', narrative, recent: [], levelEdits: {}, levelCodex: {}, ...extra });
const enc = (foe, { outcome = 'ongoing', named = false } = {}) => ({ key: 'ENCOUNTER', sign: '', args: [foe, '1', 'trained', 'standard', outcome, 'main', named ? '1' : '0'], src: 'llm' });
const care = (name, how = 'healing potion') => ({ key: 'CARE', sign: '', args: [name, how], src: 'llm' });
const verdict = (id) => ({ key: 'CHECK', sign: '', args: [id, '1', 'success'], src: 'llm' });
let n = 0;
const chk = (o) => ({ id: `c${n++}`, kind: 'player', who: 'Hero', action: 'strike', risk: 'it bites back', dc: 8, difficulty: 'moderate', domain: 'combat', target: '', roll: 10, dcMod: 0, mods: 0, need: 8, delta: 0, tier: 'Success', lvl: null, ...o });
const checks = (s, list, narrative = 'Hero fights.') => turn(s, list.filter((c) => c.kind !== 'player').map((c) => verdict(c.id)), narrative, { resolved: { key: `k${n++}`, gen: 0, checks: list } });
const wound = (s, who) => woundOf(who === 'you' ? s.levels.player : s.levels.party[nk(who)] || s.levels.foes[nk(who)]);

/* ================= the roll penalty ================= */
test('your wounds cost rolls in combat and physical checks only; Hurt costs nothing; the -2 debuff ceiling still holds', () => {
    const s = mk();
    for (const [step, expect] of [[0, 0], [1, 0], [2, -1], [3, -2], [4, -2]]) {
        s.levels.player.wound = step;
        assert.equal(resolveRoll(s, { roll: 10, dc: 8, domain: 'combat', player: true }).mods, expect, `step ${step}`);
    }
    s.levels.player.wound = 2;
    const r = resolveRoll(s, { roll: 10, dc: 8, domain: 'physical', player: true });
    assert.equal(r.mods, -1); assert.deepEqual(r.modSrc, [{ name: 'Wounded', kind: 'wound', mod: -1 }], 'the dice card can explain it');
    for (const d of ['social', 'knowledge', 'stealth', 'any']) assert.equal(resolveRoll(s, { roll: 10, dc: 8, domain: d, player: true }).mods, 0, d);
    s.inventory.status.push({ name: 'Poisoned', domain: 'combat', mod: -2, turn: 1 }); s.levels.player.wound = 3;
    assert.equal(resolveRoll(s, { roll: 10, dc: 8, domain: 'combat', player: true }).mods, -2, 'debuffs never add up past -2');
});
test('wounds off, or the levels module off: no penalty and no bookkeeping', () => {
    const s = mk(); s.levels.player.wound = 3;
    s.settings.levels = { wounds: false };
    assert.equal(woundsOn(s), false);
    assert.equal(resolveRoll(s, { roll: 10, dc: 8, domain: 'combat', player: true }).mods, 0);
    s.settings.levels = {}; s.settings.modules.levels = false;
    assert.equal(woundsOn(s), false); assert.deepEqual(modBreakdown(s, 'combat'), []);
});
test('injured allies and named foes roll worse too; strangers do not', () => {
    const s = mk({ party: [{ name: 'Aria', wound: 2 }], foes: [{ name: 'Vex', named: true, wound: 3 }, { name: 'goblin' }] });
    const npc = (who) => resolveRoll(s, { roll: 10, dc: 8, domain: 'combat', player: false, who }).mods;
    assert.deepEqual([npc('Aria'), npc('Vex'), npc('goblin'), npc('Nobody')], [-1, -2, 0, 0]);
});

/* ================= verified combat checks wound people ================= */
test('you lose a check you started: Failure costs one step, Critical Failure two, a Near Miss nothing', () => {
    for (const [tier, want] of [['Failure', 1], ['Critical Failure', 2], ['Near Miss', 0], ['Success', 0]]) {
        const s = mk(); checks(s, [chk({ tier })]);
        assert.equal(wound(s, 'you'), want, tier);
    }
    const s = mk(); checks(s, [chk({ tier: 'Failure' })]);
    assert.deepEqual(s.dndLog.at(-1).hit, { who: 'you', kind: 'player', from: 0, to: 1 });
    assert.ok(s.lastCommit.events.includes('wound: you Healthy → Hurt'));
});
test('you win against a named foe: Success hurts it one step, a critical two', () => {
    for (const [tier, want] of [['Success', 1], ['Critical Success', 2]]) {
        const s = mk({ foes: [{ name: 'Vex', named: true }] }); checks(s, [chk({ tier, target: 'Vex' })]);
        assert.equal(wound(s, 'Vex'), want, tier); assert.equal(wound(s, 'you'), 0);
    }
});
test('a pack of unnamed foes has no body: nothing to wound; with no target it is the one named foe in the fight', () => {
    let s = mk({ foes: [{ name: 'goblin', live: true }] }); checks(s, [chk({ tier: 'Success', target: 'goblin' })]);
    assert.equal(woundList(s).length, 0);
    s = mk({ foes: [{ name: 'Vex', named: true, live: true }] }); checks(s, [chk({ tier: 'Success' })]);
    assert.equal(wound(s, 'Vex'), 1, 'the only named foe in the fight');
    s = mk({ foes: [{ name: 'Vex', named: true, live: true }, { name: 'Kor', named: true, live: true }] }); checks(s, [chk({ tier: 'Success' })]);
    assert.equal(woundList(s).length, 0, 'two foes: no guessing');
});
test('allies: a lost check hurts the ally, a won one hurts the foe they fought', () => {
    let s = mk({ party: [{ name: 'Aria' }], foes: [{ name: 'Vex', named: true }] });
    checks(s, [chk({ kind: 'npc', who: 'Aria', tier: 'Failure', target: 'Vex' })]);
    assert.deepEqual([wound(s, 'Aria'), wound(s, 'Vex')], [1, 0]);
    s = mk({ party: [{ name: 'Aria' }], foes: [{ name: 'Vex', named: true }] });
    checks(s, [chk({ kind: 'npc', who: 'Aria', tier: 'Critical Success', target: 'Vex' })]);
    assert.deepEqual([wound(s, 'Aria'), wound(s, 'Vex')], [0, 2]);
});
test('a foe that wins hurts its target (you when none is named); a foe that fails just misses', () => {
    let s = mk({ party: [{ name: 'Aria' }], foes: [{ name: 'Vex', named: true }] });
    checks(s, [chk({ kind: 'npc', who: 'Vex', tier: 'Success', target: 'Aria' })]);
    assert.deepEqual([wound(s, 'Aria'), wound(s, 'you')], [1, 0]);
    s = mk({ foes: [{ name: 'Vex', named: true }] }); checks(s, [chk({ kind: 'npc', who: 'Vex', tier: 'Success' })]);
    assert.equal(wound(s, 'you'), 1);
    s = mk({ foes: [{ name: 'Vex', named: true }] }); checks(s, [chk({ kind: 'npc', who: 'Vex', tier: 'Failure' })]);
    assert.equal(woundList(s).length, 0);
    s = mk({ foes: [{ name: 'Vex', named: true }] }); checks(s, [chk({ kind: 'npc', who: 'Vex', tier: 'Critical Success', target: 'Hero' })]);
    assert.equal(wound(s, 'you'), 2, 'the user can be targeted by name');
});
test('only used combat checks count; the ladder stops at Down', () => {
    let s = mk(); turn(s, [{ key: 'CHECK', sign: '', args: ['x1', '0', ''], src: 'llm' }], 'x', { resolved: { key: 'u', gen: 0, checks: [chk({ id: 'x1', kind: 'npc', who: 'Vex', tier: 'Success' })] } });
    assert.equal(woundList(s).length, 0, 'a roll that was not attempted costs nothing');
    s = mk(); checks(s, [chk({ domain: 'social', tier: 'Critical Failure' })]); assert.equal(woundList(s).length, 0);
    s = mk(); s.levels.player.wound = 3; checks(s, [chk({ tier: 'Critical Failure' })]); assert.equal(wound(s, 'you'), WOUND_MAX);
    s = mk(); s.settings.levels = { wounds: false }; checks(s, [chk({ tier: 'Failure' })]); assert.equal(wound(s, 'you'), 0);
});
test('losing a fight leaves you at least Critical; a named foe that is defeated is Down; a nameless one has no wound', () => {
    let s = mk({ foes: [{ name: 'Vex', named: true }] });
    turn(s, [enc('Vex', { outcome: 'lost', named: true })], 'Vex beats Hero down.');
    assert.equal(wound(s, 'you'), 3);
    s = mk({ foes: [{ name: 'Vex', named: true, live: true }] });
    turn(s, [enc('Vex', { outcome: 'defeated', named: true })], 'Hero cuts Vex down; Vex dies.');
    assert.equal(wound(s, 'Vex'), WOUND_MAX);
    s = mk({ foes: [{ name: 'goblin', live: true }] });
    turn(s, [enc('goblin', { outcome: 'defeated' })], 'Hero kills the goblin; the goblin dies.');
    assert.equal(woundList(s).length, 0);
});

/* ================= healing ================= */
test('quiet turns heal one step per woundHeal replies, then the timer restarts; a fight stops healing', () => {
    const s = mk({ turn: 10 }); s.levels.player.wound = 2; s.levels.player.woundTurn = 10;
    s.settings.levels = { woundHeal: 3 };
    for (let i = 0; i < 2; i++) turn(s, [], 'Quiet.');
    assert.equal(wound(s, 'you'), 2, '2 quiet replies: not yet');
    turn(s, [], 'Quiet.');
    assert.equal(wound(s, 'you'), 1); assert.ok(s.lastCommit.events.some((e) => /wound: you Wounded → Hurt \(rest\)/.test(e)));
    for (let i = 0; i < 2; i++) turn(s, [], 'Quiet.');
    assert.equal(wound(s, 'you'), 1, 'the timer restarted');
    turn(s, [], 'Quiet.'); assert.equal(wound(s, 'you'), 0);
    const f = mk({ turn: 10, foes: [{ name: 'Vex', named: true, live: true }] }); f.levels.player.wound = 3; f.levels.player.woundTurn = 0;
    f.levels.fight = { id: 1, startTurn: 9, level: 35, allies: {}, lastTurn: 10 };
    turn(f, [enc('Vex', { named: true })], 'The fight goes on.');
    assert.equal(wound(f, 'you'), 3, 'no rest during a fight');
});
test('allies and named foes also recover', () => {
    const s = mk({ turn: 20, party: [{ name: 'Aria', wound: 2 }], foes: [{ name: 'Vex', named: true, wound: 1 }] });
    s.levels.party.aria.woundTurn = 1; s.levels.foes.vex.woundTurn = 1;
    turn(s, [], 'Quiet.');
    assert.deepEqual([wound(s, 'Aria'), wound(s, 'Vex')], [1, 0]);
});
test('treatment shown in the story heals one step at once, once per reply, only for the wounded and the present', () => {
    const s = mk({ party: [{ name: 'Aria', wound: 3 }] }); s.levels.player.wound = 2; s.levels.player.woundTurn = s.turn;
    turn(s, [care('Aria'), care('Aria', 'a bandage'), care('Hero', 'a potion'), care('Ghost', 'magic')], 'Hero bandages Aria while Hero drinks a potion.');
    assert.deepEqual([wound(s, 'Aria'), wound(s, 'you')], [2, 1]);
    assert.ok(s.lastCommit.rejected.some((r) => /^CARE_UNKNOWN: Ghost/.test(r)));
    const t = mk({ party: [{ name: 'Aria', wound: 3 }, { name: 'Bram' }] });
    turn(t, [care('Aria'), care('Bram'), care('Aria', 'x')], 'Hero waits alone.');
    assert.equal(wound(t, 'Aria'), 3, 'Aria is not in the reply');
    assert.ok(t.lastCommit.rejected.some((r) => /^CARE_NOT_IN_TEXT/.test(r)));
    turn(t, [care('Bram')], 'Bram is fine.'); assert.ok(t.lastCommit.rejected.some((r) => /^CARE_NOT_WOUNDED/.test(r)));
    turn(t, [care('Aria', '')], 'Hero tends Aria.'); assert.ok(t.lastCommit.rejected.some((r) => /^CARE_NO_CAUSE/.test(r)));
});
test('the extractor can report care, and the template carries it', () => {
    const { markers } = normalizeProposal({ levels: { encounters: [], activities: [], party: [], growth: [], care: [{ name: 'Aria', how: 'healing potion' }, { name: '', how: 'x' }, 'junk'] } }, Object.fromEntries(MODULES.map((m) => [m, true])));
    assert.deepEqual(markers.filter((m) => m.key === 'CARE').map((m) => m.args), [['Aria', 'healing potion']]);
    assert.deepEqual(buildTemplate({ levels: true }).levels.care, []);
});

/* ================= edits by hand ================= */
test('a wound set by hand is an edit that replays: applied at the end of its turn, shown in the edit list', () => {
    const s = mk(); s.turn = 5;
    const e = { id: 'w1', atTurn: 5, target: 'ally', key: 'aria', op: 'wound', name: 'Aria', step: 3 };
    s.levels.party.aria = { name: 'Aria', level: 20, rank: 'x', xp: 0, totalXp: 0, ups: [], wound: 0 };
    turn(s, [], 'Quiet.', { levelEdits: { w1: e } });
    assert.equal(wound(s, 'Aria'), 3);
    s.levelEdits = { w1: e };
    assert.match(levelsBody(s, true), /Aria → Critical/);
    const s2 = mk(); applyLevelEdit(s2, { id: 'w2', atTurn: 5, target: 'player', key: 'player', op: 'wound', name: 'you', step: 9 }, 5);
    assert.equal(wound(s2, 'you'), WOUND_MAX, 'clamped');
    const s3 = mk(); assert.match(applyLevelEdit(s3, { id: 'w3', atTurn: 5, target: 'foe', key: 'gone', op: 'wound', name: 'Gone', step: 1 }, 5), /skipped/);
});

/* ================= what the narrator and the extractor are told ================= */
test('the narrator ledger lists wounds and the rules appear only while someone is hurt', () => {
    const s = mk({ party: [{ name: 'Aria', wound: 1 }], foes: [{ name: 'Vex', named: true, wound: 3 }] }); s.levels.player.wound = 2;
    assert.match(buildLedger(s), /Wounds: you — Wounded \| Aria — Hurt \| Vex \(foe\) — Critical/);
    assert.match(buildLedger(s, { forExtractor: true }), /Wounded: you \(Wounded\); Aria \(Hurt\); Vex \(Critical\)/);
    const text = buildInjection(s, 'Hero');
    assert.match(text, /Wounds \(plugin-owned/); assert.match(text, /never show a Down character acting/);
    const healthy = mk({ party: [{ name: 'Aria' }] });
    assert.ok(!/Wounds/.test(buildLedger(healthy)) && !/Wounds \(plugin-owned/.test(buildInjection(healthy, 'Hero')));
    s.settings.levels = { wounds: false };
    assert.ok(!/Wounds/.test(buildLedger(s)) && !/Wounds \(plugin-owned/.test(buildInjection(s, 'Hero')));
});

/* ================= the fight card ================= */
test('the fight card shows the round, everybody with their pips, the pack, and the last combat rolls with what they cost', () => {
    const s = mk({ turn: 8, party: [{ name: 'Aria', wound: 1 }], foes: [{ name: 'Vex', named: true, wound: 3, live: true }, { name: 'goblin', live: true }] });
    s.levels.fight = { id: 1, startTurn: 6, level: 35, allies: {}, lastTurn: 8 }; s.levels.player.wound = 2;
    s.dndLog.push({ turn: 8, actor: 'Hero', action: 'strike Vex', domain: 'combat', tier: 'Success', used: true, hit: { who: 'Vex', kind: 'foe', from: 2, to: 3 } }, { turn: 8, actor: 'Hero', action: 'bargain', domain: 'social', tier: 'Success' });
    const html = fightBody(s, false);
    assert.match(html, /Round 3/); assert.match(html, /fight since turn 6/);
    assert.match(html, /<b>You<\/b>[\s\S]*●●○○<\/span> Wounded/); assert.match(html, /<b>Aria<\/b>[\s\S]*●○○○<\/span> Hurt/); assert.match(html, /<b>Vex<\/b>[\s\S]*●●●○<\/span> Critical/);
    assert.match(html, /<b>goblin<\/b> <span class="ff5vst_muted">×1 fighting/);
    assert.match(html, /strike Vex → Success <span class="ff5vst_hit">🩸 Vex: Wounded → Critical/);
    assert.ok(!/bargain/.test(html), 'only combat rolls');
    assert.ok(!/data-act="wound/.test(html), 'no buttons in the per-message block');
    assert.match(fightBody(s, true), /data-act="wound-dec" data-k="player:player"/);
    assert.match(fightBody(s, true), /data-act="wound-inc" data-k="foe:vex"/);
});
test('the fight card escapes names and says so when nothing is going on', () => {
    const s = mk({ party: [{ name: '<img src=x>' }] });
    assert.ok(!/<img src=x>/.test(fightBody(s, true)));
    assert.match(fightBody(s, false), /No fight right now/);
});
test('the section exists only while there is a fight, a wound or a foe in the fight', () => {
    const s = mk();
    assert.ok(!/Fight &amp; wounds|Fight & wounds/.test(sectionsHtml(s, true)));
    s.levels.player.wound = 1;
    assert.match(sectionsHtml(s, true), /Fight & wounds/);
    s.levels.player.wound = 0; s.levels.fight = { id: 1, startTurn: 1, level: 35, allies: {}, lastTurn: 5 };
    assert.match(sectionsHtml(s, true), /round 5/);
    s.levels.fight = null; s.settings.levels = { wounds: false }; s.levels.player.wound = 2;
    assert.ok(!/Fight & wounds/.test(sectionsHtml(s, true)), 'wounds off: no card');
});
test('the dice card names the wound a roll caused', () => {
    const html = diceCard({ rollSource: 'user', actor: 'Hero', action: 'strike', turn: 3, dc: 8, dcMod: 0, roll: 4, mods: 0, need: 8, delta: -4, tier: 'Failure', domain: 'combat', hit: { who: 'you', from: 1, to: 2 } });
    assert.match(html, /ff5vst_hit">🩸 you: Hurt → Wounded/);
});

/* ================= settings ================= */
test('settings: wounds on by default, 8 quiet replies per step; the level dialog saves both per chat', () => {
    const s = emptyState(); assert.equal(levelCfg(s).wounds, true); assert.equal(levelCfg(s).woundHeal, 8);
    s.settings.levels = { wounds: false, woundHeal: 0 }; assert.deepEqual([levelCfg(s).wounds, levelCfg(s).woundHeal], [false, 1]);
    globalThis.__vstCtx.chatMetadata = {}; globalThis.__vstCtx.chatId = 'w'; getState().settings.modules.levels = true;
    dialogLevelSettings();
    const spec = globalThis.__formSpec;
    assert.ok(spec.fields.some((f) => f.id === 'wounds') && spec.fields.some((f) => f.id === 'heal'));
    spec.onSubmit({ pace: 1, cap: 5, share: 60, dom: 'combat', lit: 'off', wounds: 'off', heal: 12 });
    assert.deepEqual([levelCfg(getState()).wounds, levelCfg(getState()).woundHeal], [false, 12]);
});

test('every wound class the panel uses has a style', () => {
    const css = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
    for (const c of ['ff5vst_wpips', 'ff5vst_wp0', 'ff5vst_wp1', 'ff5vst_wp2', 'ff5vst_wp3', 'ff5vst_wp4', 'ff5vst_hit']) assert.ok(new RegExp(`\\.${c}\\b`).test(css), c);
});
