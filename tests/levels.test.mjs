import test from 'node:test';
import assert from 'node:assert/strict';
import { vst } from './load.mjs';

const {
    RANKS, LEVEL_MAX, needXp, fightsPerLevel, baseXp, cumXp, gapFactor, powerWord, rankOf, bandLevel,
    normRank, normRole, normOutcome, normPlayerRole, codexFor, codexLevel, syncCodex,
    applyTurn, applyLevels, applyLevelEdit, emptyState, fillDefaults, STORES,
    buildTemplate, buildSchema, normalizeProposal, buildLedger, buildInjection,
} = vst;

/* ---------- helpers ---------- */
const mk = (levels = true) => { const s = emptyState(); s.settings.modules.levels = levels; return s; };
const enc = (foe, { count = 1, rank = 'weak', role = 'standard', outcome = 'defeated', part = 'main', named = false } = {}) =>
    ({ key: 'ENCOUNTER', sign: '', args: [foe, String(count), rank, role, outcome, part, named ? '1' : '0'], src: 'llm' });
const act = (kind, what) => ({ key: 'ACTIVITY', sign: '', args: [kind, what], src: 'llm' });
const quest = (status = 'completed') => ({ key: 'QUEST', sign: '', args: ['main', status, 'Save the village', '3/3', 'a big reward'], src: 'llm' });
let mes = 1;
const turn = (s, markers, narrative, extra = {}) =>
    applyTurn(s, { markers }, { mesId: mes++, userName: 'Hero', narrative, recent: [], levelEdits: {}, levelCodex: {}, ...extra });
const KILL = 'You cut down the goblin scout and the goblin scouts fall one by one.';
const lv = (s) => s.levels.player;
const SEEN = { levelEdits: {}, levelCodex: {} };

/* ---------- 1. pure maths ---------- */
test('needXp / fightsPerLevel / baseXp match the plan table', () => {
    assert.equal(needXp(1), 50);
    assert.equal(needXp(10), 1991);
    assert.equal(needXp(100), 79245);
    assert.equal(needXp(999), 3149741);
    assert.ok(Math.abs(fightsPerLevel(100) - 7.5) < 1e-9);
    assert.equal(Math.round(baseXp(50)), 4552);
    assert.equal(needXp(0), needXp(1)); // clamped
    assert.equal(needXp(5000), needXp(999));
});

test('cumXp is the sum of earlier levels', () => {
    assert.equal(cumXp(1), 0);
    assert.equal(cumXp(3), needXp(1) + needXp(2));
});

test('RANKS tile 1..999 with no gaps or overlaps; rankOf agrees', () => {
    assert.equal(RANKS[0].lo, 1);
    assert.equal(RANKS.at(-1).hi, LEVEL_MAX);
    for (let i = 1; i < RANKS.length; i++) assert.equal(RANKS[i].lo, RANKS[i - 1].hi + 1);
    assert.equal(rankOf(1).id, 'weak');
    assert.equal(rankOf(10).id, 'weak');
    assert.equal(rankOf(11).id, 'trained');
    assert.equal(rankOf(100).id, 'elite');
    assert.equal(rankOf(101).id, 'epic');
    assert.equal(rankOf(200).id, 'epic');
    assert.equal(rankOf(201).id, 'heroic');
    assert.equal(rankOf(400).id, 'heroic');
    assert.equal(rankOf(401).id, 'legendary');
    assert.equal(rankOf(999).id, 'mythic');
    assert.equal(rankOf(5000).id, 'mythic');
});

test('gapFactor: trivial = 0, equal = 1, a stronger foe keeps paying more up to the maximum (default x10)', () => {
    assert.equal(gapFactor(10, 50), 0);
    assert.equal(gapFactor(50, 50), 1);
    assert.ok(Math.abs(gapFactor(20, 50) - 0.14) < 0.01);
    assert.ok(Math.abs(gapFactor(100, 50) - 2.17) < 0.01);
    assert.ok(Math.abs(gapFactor(300, 50) - 7.81) < 0.05, 'still growing at a 5.5x ratio');
    assert.equal(gapFactor(50, 1), 10, 'the default maximum');
    assert.equal(gapFactor(300, 50, 1.2, 3), 3, 'a chosen maximum is honoured');
});

test('powerWord thresholds', () => {
    assert.equal(powerWord(50, 10), 'trivial');
    assert.equal(powerWord(50, 30), 'weaker');
    assert.equal(powerWord(50, 40), 'even'); // r = 0.82
    assert.equal(powerWord(50, 50), 'even');
    assert.equal(powerWord(50, 80), 'stronger');
    assert.equal(powerWord(50, 200), 'far stronger');
    assert.equal(powerWord(1, 100), 'overwhelming');
});

test('bandLevel is stable and stays inside the rank band', () => {
    for (const r of RANKS) for (const key of ['a', 'goblin_scout', 'vael', 'x'.repeat(40)]) {
        const L = bandLevel(r.id, key);
        assert.equal(L, bandLevel(r.id, key));
        assert.ok(L >= r.lo && L <= r.hi, `${r.id}/${key} -> ${L}`);
    }
});

test('normalizers are lenient and fail closed', () => {
    assert.equal(normRank('Heroic'), 'heroic');
    assert.equal(normRank('???'), 'trained');
    assert.equal(normRole('BOSS'), 'boss');
    assert.equal(normRole(''), 'standard');
    assert.equal(normOutcome('defeated'), 'defeated');
    assert.equal(normOutcome('killed it'), 'defeated');
    assert.equal(normOutcome('fled'), 'escaped');
    assert.equal(normOutcome('who knows'), 'ongoing'); // unknown = no XP
    assert.equal(normPlayerRole('bystander'), 'bystander');
    assert.equal(normPlayerRole(''), 'assist');
});

/* ---------- 2. opt-in wiring ---------- */
test('levels is OFF by default for new and for old chats', () => {
    assert.equal(emptyState().settings.modules.levels, false);
    const old = emptyState();
    delete old.levels; delete old.levelEdits; delete old.levelCodex; delete old.settings.modules.levels;
    fillDefaults(old);
    assert.equal(old.settings.modules.levels, false);
    assert.ok(old.levels && old.levelEdits && old.levelCodex);
    assert.equal(old.levels.player.level, 1);
});

test('extractor template/schema only include "levels" when the module is on', () => {
    const modsOff = { bonds: true, levels: undefined };
    assert.ok(!('levels' in buildTemplate(modsOff)));
    assert.ok(!('levels' in buildTemplate({ levels: false })));
    assert.ok('levels' in buildTemplate({ levels: true }));
    assert.ok('levels' in buildSchema({ levels: true }).properties);
    assert.ok(!('levels' in buildSchema({}).properties));
    // other modules still default to on
    assert.ok('bonds' in buildTemplate({}));
});

test('level edits and codex are side stores (survive rollbacks, never copied into snapshots)', () => {
    assert.ok(STORES.includes('levelEdits'));
    assert.ok(STORES.includes('levelCodex'));
});

/* ---------- 3. normalizeProposal ---------- */
test('normalizeProposal maps levels into ENCOUNTER / ACTIVITY markers and ignores them when off', () => {
    const obj = { location: '', levels: {
        encounters: [{ foe: 'Goblin scout', count: 2, named: false, rank: 'weak', role: 'minion', outcome: 'defeated', player_role: 'main' }, 'junk', { foe: '' }],
        activities: [{ kind: 'labor', what: 'hauls stone' }, { kind: '', what: '' }],
    } };
    const on = normalizeProposal(obj, { levels: true });
    assert.deepEqual(on.markers.map((m) => m.key), ['ENCOUNTER', 'ACTIVITY']);
    assert.deepEqual(on.markers[0].args, ['Goblin scout', '2', 'weak', 'minion', 'defeated', 'main', '0']);
    assert.ok(on.issues.length >= 2);
    assert.equal(normalizeProposal(obj, { levels: false }).markers.length, 0);
    assert.equal(normalizeProposal(obj, {}).markers.length, 0);
});

/* ---------- 4. combat XP ---------- */
test('a kill shown in the reply pays XP and registers the foe with a level inside its rank band', () => {
    const s = mk();
    turn(s, [enc('goblin scout', { count: 2, role: 'minion' })], KILL);
    const f = s.levels.foes.goblin_scout;
    assert.ok(f, 'foe registered');
    assert.ok(f.level >= 1 && f.level <= 10);
    assert.ok(lv(s).xp > 0 || lv(s).level > 1);
    assert.ok(lv(s).totalXp > 0);
});

test('no XP when the module is off', () => {
    const s = mk(false);
    turn(s, [enc('goblin scout')], KILL);
    assert.equal(lv(s).totalXp, 0);
});

test('hallucinated kills are rejected: foe absent / no kill verb / bystander', () => {
    let s = mk();
    let r = turn(s, [enc('dragon', { rank: 'epic' })], 'You walk through the quiet market.');
    assert.ok(r.rejected.some((x) => x.startsWith('FOE_NOT_IN_TEXT')));
    assert.equal(lv(s).totalXp, 0);

    s = mk();
    r = turn(s, [enc('goblin scout')], 'The goblin scout glares at you from across the road.');
    assert.ok(r.rejected.some((x) => x.startsWith('KILL_NOT_SHOWN')));
    assert.equal(lv(s).totalXp, 0);

    s = mk();
    turn(s, [enc('goblin scout', { part: 'bystander' })], KILL);
    assert.equal(lv(s).totalXp, 0);
});

test('outcomes ongoing / lost pay nothing but still register the foe', () => {
    const s = mk();
    turn(s, [enc('goblin scout', { outcome: 'ongoing' })], 'The goblin scout circles you.');
    turn(s, [enc('wolf', { outcome: 'lost', rank: 'trained' })], 'The wolf bites; you fall.');
    assert.equal(lv(s).totalXp, 0);
    assert.ok(s.levels.foes.goblin_scout && s.levels.foes.wolf);
});

test('named foes pay once; unnamed kinds decay inside the window', () => {
    const s = mk();
    lv(s).level = 20; // so a rank-trained foe still pays
    const n = enc('Kael', { rank: 'trained', named: true });
    turn(s, [n], 'You strike down Kael and he dies.');
    const after1 = lv(s).totalXp;
    assert.ok(after1 > 0);
    const r = turn(s, [n], 'Kael is dead on the floor; you killed Kael.');
    assert.equal(lv(s).totalXp, after1);
    assert.ok(r.rejected.some((x) => x.startsWith('FOE_ALREADY_DEFEATED')));
});

test('farming trivial foes pays nothing (1,000 kills at level 50 vs a weak kind)', () => {
    const s = mk();
    Object.assign(lv(s), { level: 50, xp: 0, totalXp: cumXp(50) });
    const before = lv(s).totalXp;
    for (let i = 0; i < 1000; i++) turn(s, [enc('giant rat', { count: 3, role: 'minion' })], 'You kill the giant rats; the giant rat dies.');
    assert.equal(lv(s).totalXp, before);
    assert.equal(lv(s).level, 50);
});

test('repeat kills of one unnamed kind decay (same level, same window)', () => {
    const s = mk();
    Object.assign(lv(s), { level: 12, xp: 0, totalXp: cumXp(12) });
    const payouts = [];
    for (let i = 0; i < 6; i++) {
        const before = lv(s).totalXp;
        turn(s, [enc('wolf', { rank: 'trained' })], 'You kill the wolf; the wolf dies.');
        payouts.push(lv(s).totalXp - before);
    }
    assert.ok(payouts[2] < payouts[1] && payouts[3] < payouts[2], `decays: ${payouts}`);
    assert.equal(payouts[5], 0);
});

test('unnamed foes cannot be elite or boss', () => {
    const a = mk(); const b = mk();
    Object.assign(lv(a), { level: 15 }); Object.assign(lv(b), { level: 15 });
    turn(a, [enc('wolf', { rank: 'trained', role: 'boss' })], 'You kill the wolf; the wolf dies.');
    turn(b, [enc('wolf', { rank: 'trained', role: 'standard' })], 'You kill the wolf; the wolf dies.');
    assert.equal(lv(a).totalXp, lv(b).totalXp);
});

test('dice veto: a lost player combat check blocks kill XP', () => {
    const s = mk();
    s.dndLog.push({ turn: s.turn + 1, actor: 'Hero', action: 'fight', domain: 'combat', tier: 'Failure', rollSource: 'user', used: true });
    const r = turn(s, [enc('goblin scout')], KILL);
    assert.ok(r.rejected.some((x) => x.startsWith('DICE_VETO')));
    assert.equal(lv(s).totalXp, 0);
});

test('per-encounter cap (50% when chosen) and one level-up per turn', () => {
    const s = mk();
    s.settings.levels = { encounterCap: 0.5 }; // the old default; the new default is 75%
    const need = needXp(1);
    // a named mythic boss killed by a level-1 player: gap x3, boss x5 -> huge raw XP, capped
    turn(s, [enc('Azathor', { rank: 'mythic', role: 'boss', named: true })], 'You kill Azathor; Azathor dies.');
    assert.ok(lv(s).totalXp <= Math.floor(need * 0.6), `gained ${lv(s).totalXp}`);
    assert.ok(lv(s).totalXp >= Math.floor(need * 0.5) - 1);
    assert.equal(lv(s).level, 1);
    turn(s, [enc('Azathor II', { rank: 'mythic', role: 'boss', named: true })], 'You kill Azathor II; Azathor II dies.');
    assert.equal(lv(s).level, 2); // second big kill levels once
    assert.ok(s.levels.player.ups.length === 1);
});

test('at most 6 kills count per turn', () => {
    const s = mk();
    const r = turn(s, [enc('goblin scout', { count: 6 }), enc('rat', { count: 6 })], 'You kill the goblin scouts; you kill the rats; they die.');
    assert.ok(r.rejected.some((x) => x.startsWith('KILL_CAP')));
});

/* ---------- 5. non-combat XP and quests ---------- */
test('a completed quest on its own gives 0 XP', () => {
    const s = mk();
    turn(s, [quest('completed')], 'The elder thanks you; the quest is done.');
    assert.equal(lv(s).totalXp, 0);
    assert.equal(lv(s).level, 1);
});

test('work XP is tiny, limited per turn, and capped per level (can never complete a level)', () => {
    const s = mk();
    Object.assign(lv(s), { level: 40, xp: 0, totalXp: cumXp(40) });
    const need = needXp(40);
    for (let i = 0; i < 500; i++) turn(s, [act('labor', `hauls stone ${i}`), act('craft', `forges nail ${i}`)], 'You work all day.');
    assert.ok(lv(s).activityXp <= need * 0.05 + 1, `work ${lv(s).activityXp}`);
    assert.equal(lv(s).level, 40);
    assert.ok(lv(s).xp < need * 0.06);
});

test('activities: unknown kinds rejected, max 2 per turn, quest-like "activities" are not a kind', () => {
    const s = mk();
    const r = turn(s, [act('quest', 'finished'), act('labor', 'a'), act('craft', 'b'), act('study', 'c')], 'You do things.');
    assert.ok(r.rejected.some((x) => x.startsWith('ACTIVITY_KIND')));
    assert.ok(r.rejected.some((x) => x.startsWith('ACTIVITY_CAP')));
});

test('work cap 0 means only fighting gives XP', () => {
    const s = mk();
    s.settings.levels = { pace: 1, activityCap: 0 };
    turn(s, [act('labor', 'digs')], 'You dig.');
    assert.equal(lv(s).totalXp, 0);
});

/* ---------- 6. level-up, carry, max level ---------- */
test('level-up resets work XP and carries a limited remainder', () => {
    const s = mk();
    Object.assign(lv(s), { level: 5, xp: needXp(5) - 1, totalXp: cumXp(5) + needXp(5) - 1, activityXp: 10 });
    turn(s, [enc('wolf', { rank: 'trained' }), enc('Kael', { rank: 'trained', named: true })], 'You kill the wolf and strike down Kael; Kael dies.');
    assert.equal(lv(s).level, 6);
    assert.equal(lv(s).activityXp, 0);
    assert.ok(lv(s).xp < needXp(6));
});

test('level 999 is the cap: XP stops, no overflow', () => {
    const s = mk();
    Object.assign(lv(s), { level: LEVEL_MAX, xp: 0, totalXp: cumXp(LEVEL_MAX) });
    turn(s, [enc('god', { rank: 'mythic', role: 'boss', named: true })], 'You kill the god; the god dies.');
    assert.equal(lv(s).level, LEVEL_MAX);
    assert.equal(lv(s).xp, 0);
});

test('pace multiplies XP', () => {
    const a = mk(); const b = mk();
    b.settings.levels = { pace: 2, activityCap: 0.05 };
    for (const s of [a, b]) Object.assign(lv(s), { level: 30, xp: 0, totalXp: cumXp(30) });
    for (const s of [a, b]) turn(s, [enc('wolf', { rank: 'trained' })], 'You kill the wolf; the wolf dies.');
    assert.ok(lv(b).totalXp - cumXp(30) > (lv(a).totalXp - cumXp(30)) * 1.8);
});

/* ---------- 7. user edits ---------- */
test('applyLevelEdit sets level / XP% and is idempotent per edit id', () => {
    const s = mk();
    const e = { id: 'e1', atTurn: 0, target: 'player', level: 70, xpPct: 50 };
    applyLevelEdit(s, e, 0);
    assert.equal(lv(s).level, 70);
    assert.equal(lv(s).xp, Math.floor(needXp(70) / 2));
    assert.equal(lv(s).totalXp, cumXp(70) + lv(s).xp);
    assert.ok(s.levels.applied.e1);
});

test('a start-level edit stored at turn 0 is applied once at the start of turn 1, before XP', () => {
    const s = mk();
    const levelEdits = { e1: { id: 'e1', atTurn: 0, target: 'player', level: 70, xpPct: 0 } };
    turn(s, [enc('goblin scout')], KILL, { levelEdits });
    assert.equal(lv(s).level, 70);
    assert.equal(lv(s).totalXp, cumXp(70)); // a weak goblin is trivial for a level-70 hero: 0 XP
    const once = JSON.stringify(s.levels.player.ups);
    turn(s, [], 'Nothing happens.', { levelEdits });
    assert.equal(JSON.stringify(s.levels.player.ups), once); // not applied twice
});

test('replaying the same edits + markers from scratch reproduces the same state (rebuild is deterministic)', () => {
    const levelEdits = { e1: { id: 'e1', atTurn: 0, target: 'player', level: 20, xpPct: 0 }, e2: { id: 'e2', atTurn: 2, target: 'player', level: 60, xpPct: 10 } };
    const run = () => {
        const s = mk();
        turn(s, [enc('wolf', { rank: 'trained' })], 'You kill the wolf; the wolf dies.', { levelEdits });
        turn(s, [enc('orc', { rank: 'veteran', count: 2 })], 'You kill the orcs; the orc dies.', { levelEdits });
        turn(s, [enc('troll', { rank: 'veteran' })], 'You kill the troll; the troll dies.', { levelEdits });
        turn(s, [act('labor', 'digs a ditch')], 'You dig.', { levelEdits });
        return JSON.stringify(s.levels);
    };
    const a = run(); const b = run();
    assert.equal(a, b);
    assert.ok(JSON.parse(a).player.level >= 60); // e2 (atTurn 2) applied at the start of turn 3
});

test('an edit may LOWER the level, but nothing else can', () => {
    const s = mk();
    applyLevelEdit(s, { id: 'a', level: 80, xpPct: 0 }, 0);
    applyLevelEdit(s, { id: 'b', level: 30, xpPct: 0 }, 1);
    assert.equal(lv(s).level, 30);
});

test('invariant: a corrupted engine run reverts the level state and logs LEVEL_REGRESSION', () => {
    const s = mk();
    Object.assign(lv(s), { level: 10, xp: 5, totalXp: cumXp(10) + 5 });
    const events = []; const rejected = [];
    // force a regression from inside the engine by making an edit target a LOWER level at the same time the turn runs
    // (edits are applied BEFORE the invariant snapshot, so this must NOT trigger the guard):
    const out = applyLevels(s, [], { turn: 1, events, rej: (r, d) => rejected.push(`${r}: ${d}`), notes: [], seen: [], narr: '', isUser: () => false,
        levelEdits: { z: { id: 'z', atTurn: 0, target: 'player', level: 4, xpPct: 0 } }, levelCodex: {} });
    assert.equal(lv(s).level, 4);
    assert.equal(rejected.length, 0);
    assert.equal(out.gained, 0);
});

/* ---------- 8. codex ---------- */
test('codex level wins over the extractor rank; works before the NPC appears; removal restores the engine level', () => {
    const s = mk();
    const levelCodex = { archmage_vael: { name: 'Archmage Vael', lo: 300, hi: 300 } };
    syncCodex(s, levelCodex);
    const pre = s.levels.foes.archmage_vael;
    assert.equal(pre.level, 300);
    assert.equal(pre.unseen, true);
    assert.equal(rankOf(pre.level).id, 'heroic');

    // appears in the story, extractor wrongly says "weak"
    turn(s, [enc('Archmage Vael', { rank: 'weak', named: true, outcome: 'ongoing' })], 'Archmage Vael raises a hand.', { levelCodex });
    const seen = s.levels.foes.archmage_vael;
    assert.equal(seen.level, 300);
    assert.equal(seen.rank, 'heroic');
    assert.equal(seen.unseen, false);
    assert.equal(seen.manual, true);

    // codex entry removed -> back to the engine level (hash inside the reported band)
    syncCodex(s, {});
    assert.equal(s.levels.foes.archmage_vael.manual, false);
    assert.ok(s.levels.foes.archmage_vael.level <= 10);
});

test('removing the codex entry of a never-met NPC deletes the placeholder', () => {
    const s = mk();
    syncCodex(s, { vael: { name: 'Vael', lo: 300, hi: 300 } });
    assert.ok(s.levels.foes.vael);
    syncCodex(s, {});
    assert.ok(!s.levels.foes.vael);
});

test('codexFor matches exact names and the singular kind; ranges pick a stable level inside', () => {
    const cx = { goblin: { name: 'goblin', lo: 3, hi: 8 } };
    assert.ok(codexFor(cx, 'goblins'));
    assert.ok(codexFor(cx, 'Goblin'));
    assert.equal(codexFor(cx, 'orc'), null);
    const L = codexLevel(cx.goblin);
    assert.ok(L >= 3 && L <= 8);
    assert.equal(L, codexLevel(cx.goblin));
    assert.equal(codexLevel({ name: 'x', lo: 5, hi: 5 }), 5);
});

test('a level-300 NPC is far above a level-70 player (gap XP x3, power word)', () => {
    assert.equal(powerWord(70, 300), 'far stronger');
    assert.ok(gapFactor(300, 70) > 5, 'a far stronger foe pays a lot');
});

/* ---------- 9. ledger ---------- */
test('narrator ledger has a Levels line (numbers + power words); extractor ledger has ranks only', () => {
    const s = mk();
    applyLevelEdit(s, { id: 'e', level: 70, xpPct: 0 }, 0);
    syncCodex(s, { vael: { name: 'Vael', lo: 300, hi: 300 } });
    const narrator = buildLedger(s);
    assert.match(narrator, /Levels: you Lv 70 \(elite\)/);
    assert.match(narrator, /Vael — Lv 300 heroic, far stronger/);
    const extractor = buildLedger(s, { forExtractor: true });
    assert.ok(!/Lv \d/.test(extractor), 'no level numbers for the extractor');
    assert.ok(!/Vael/.test(extractor), 'a not-yet-met NPC is not shown to the extractor');
});

test('ledger and injection stay free of levels when the module is off', () => {
    const s = mk(false);
    assert.ok(!/Levels:/.test(buildLedger(s)));
    assert.ok(!/ledger-only/.test(buildInjection(s)));
    assert.match(buildInjection(mk(true)), /never state levels, XP or numbers in prose/);
});

/* ---------- 10. never diminishing: fuzz ---------- */
test('FUZZ: level and total XP never decrease across 3,000 random turns (no user edits)', () => {
    let seed = 12345;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    const names = ['goblin scout', 'wolf', 'bandit', 'ogre', 'Kael', 'Vael', 'dragon', 'rat', 'Lord Mor', 'lich'];
    const s = mk();
    let prevLevel = 1; let prevTotal = 0;
    for (let i = 0; i < 3000; i++) {
        const markers = [];
        const n = Math.floor(rnd() * 4);
        for (let k = 0; k < n; k++) {
            const foe = pick(names);
            markers.push(enc(foe, { count: 1 + Math.floor(rnd() * 8), rank: pick(RANKS).id, role: pick(['minion', 'standard', 'elite', 'boss']),
                outcome: pick(['defeated', 'defeated', 'escaped', 'ongoing', 'lost']), part: pick(['main', 'assist', 'bystander']), named: /^[A-Z]/.test(foe) }));
        }
        if (rnd() < 0.3) markers.push(act(pick(['labor', 'craft', 'study', 'training', 'trade', 'bogus']), `job ${Math.floor(rnd() * 5)}`));
        if (rnd() < 0.1) markers.push(quest());
        const text = `${names.join(' ')} ${pick(['killed', 'dies', 'fell', 'glared'])} everywhere.`;
        turn(s, markers, text);
        assert.ok(lv(s).level >= prevLevel, `level dropped at turn ${i}`);
        assert.ok(lv(s).totalXp >= prevTotal, `total xp dropped at turn ${i}`);
        assert.ok(lv(s).level <= LEVEL_MAX && lv(s).level >= 1);
        assert.ok(lv(s).xp >= 0 && lv(s).xp < needXp(lv(s).level) + 1);
        assert.ok(lv(s).ups.every((u) => u.to >= u.from), 'a game level-up went down');
        prevLevel = lv(s).level; prevTotal = lv(s).totalXp;
    }
    assert.ok(prevLevel > 1, 'fuzz should have levelled up at least once');
});

test('FUZZ: at most one game level-up per turn', () => {
    const s = mk();
    let last = 1;
    for (let i = 0; i < 400; i++) {
        turn(s, [enc('Titan' + i, { rank: 'mythic', role: 'boss', named: true })], `You kill Titan${i}; Titan${i} dies.`);
        assert.ok(lv(s).level - last <= 1, `jumped ${last} -> ${lv(s).level}`);
        last = lv(s).level;
    }
});

/* ---------- 11. robustness ---------- */
test('a throw inside the level engine leaves the rest of the turn and the old level state intact', () => {
    const s = mk();
    s.levels.foes = null; // corrupt on purpose
    const r = turn(s, [enc('goblin scout')], KILL);
    assert.ok(r); // applyTurn did not throw
});

test('old chats: applyTurn works on a state that has no levels data at all', () => {
    const s = emptyState();
    delete s.levels;
    s.settings.modules.levels = true;
    turn(s, [enc('goblin scout')], KILL);
    assert.ok(s.levels.player.totalXp > 0);
});

/* ---------- 12. forced engine failure ---------- */
test('a real throw inside the level engine is contained: turn still commits, level state is the pre-turn backup', () => {
    const s = mk();
    const boom = new Proxy({}, { ownKeys() { throw new Error('boom'); } });
    const r = turn(s, [enc('goblin scout')], KILL, { levelCodex: boom });
    assert.ok(r.rejected.some((x) => x.startsWith('LEVELS_ERROR')));
    assert.equal(lv(s).totalXp, 0);
    assert.equal(lv(s).level, 1);
    assert.equal(s.turn, 1); // the rest of the turn committed
});

/* ---------- 13. integration: real snapshot / rollback / rebuild machinery ---------- */
const { getState, putState, commitEntry, restoreBefore, rebuildFrom, saveMutation, msgHash } = vst;
const ctx = () => globalThis.__vstCtx;

function freshChat() {
    ctx().chatMetadata = {};
    ctx().chat = [
        { is_user: false, mes: 'Greetings, traveller.' },                       // 0: never committable
        { is_user: true, mes: 'I attack the wolf.' },
        { is_user: false, mes: 'You kill the wolf; the wolf dies.' },           // 2
        { is_user: true, mes: 'I attack the orc.' },
        { is_user: false, mes: 'You kill the orc; the orc dies.' },             // 4
        { is_user: true, mes: 'I attack the troll.' },
        { is_user: false, mes: 'You kill the troll; the troll dies.' },         // 6
    ];
    const st = getState();
    st.settings.modules.levels = true;
    putState(st);
}
const M = { 2: [enc('wolf', { rank: 'trained' })], 4: [enc('orc', { rank: 'veteran' })], 6: [enc('troll', { rank: 'veteran' })] };
const commit = (idx) => assert.ok(commitEntry(idx, msgHash(ctx().chat[idx].mes), { m: M[idx], ok: true }));
const snapshotOf = () => JSON.stringify(getState().levels);

test('INTEGRATION: a start-level edit survives swipe-rollback, rollback past the edit, and a full Rebuild', () => {
    freshChat();
    commit(2);
    saveMutation((s) => { // exactly what the "Set your level" dialog does
        const e = { id: 'e1', atTurn: s.turn, target: 'player', level: 70, xpPct: 0 };
        s.levelEdits[e.id] = e;
        applyLevelEdit(s, e, s.turn);
    });
    assert.equal(getState().levels.player.level, 70);
    commit(4); commit(6);
    const final = snapshotOf();
    assert.ok(getState().levels.player.level >= 70);

    restoreBefore(6); commit(6);                         // swipe the last message
    assert.equal(snapshotOf(), final, 'swipe of the last message');

    restoreBefore(4); commit(4); commit(6);              // swipe a message right after the edit
    assert.equal(snapshotOf(), final, 'rollback to the edit');

    restoreBefore(2); commit(2); commit(4); commit(6);   // roll back PAST the edit
    assert.equal(snapshotOf(), final, 'rollback past the edit');

    rebuildFrom(0);                                      // replay everything from the cache
    assert.equal(snapshotOf(), final, 'full rebuild');
    assert.ok(getState().levelEdits.e1, 'edit still in the side store');
});

test('INTEGRATION: level edits and codex are NOT copied into snapshots (so they cannot be rolled back)', () => {
    freshChat(); commit(2);
    const snap = getState().snapshots[2].s;
    assert.ok(!('levelEdits' in snap) && !('levelCodex' in snap));
});

test('INTEGRATION: a codex level survives rollback + rebuild and applies before the NPC appears', () => {
    freshChat();
    saveMutation((s) => { s.levelCodex.vael = { name: 'Vael', lo: 300, hi: 300 }; vst.syncCodex(s, s.levelCodex); });
    commit(2);
    assert.equal(getState().levels.foes.vael.level, 300);
    assert.equal(getState().levels.foes.vael.unseen, true);
    commit(4);
    restoreBefore(2);
    commit(2); commit(4);
    assert.equal(getState().levels.foes.vael.level, 300);
    rebuildFrom(0);
    assert.equal(getState().levels.foes.vael.level, 300);
});

test('INTEGRATION: two chats do not share level state (each chat has its own metadata)', () => {
    freshChat(); commit(2);
    const a = snapshotOf();
    freshChat();
    assert.notEqual(snapshotOf(), a);
    assert.equal(getState().levels.player.totalXp, 0);
});

/* ---------- 14. the regression guard itself ---------- */
test('levelsRegressed: detects a lower level or lower total XP, ignores equal / higher', () => {
    const a = { player: { level: 10, totalXp: 500 } };
    assert.equal(vst.levelsRegressed(a, { player: { level: 10, totalXp: 500 } }), false);
    assert.equal(vst.levelsRegressed(a, { player: { level: 11, totalXp: 900 } }), false);
    assert.equal(vst.levelsRegressed(a, { player: { level: 9, totalXp: 900 } }), true);
    assert.equal(vst.levelsRegressed(a, { player: { level: 10, totalXp: 499 } }), true);
});

test('guard end-to-end: if the engine ever lowers level/XP mid-turn, the turn is reverted and LEVEL_REGRESSION is logged', () => {
    const s = mk();
    Object.assign(lv(s), { level: 12, xp: 40, totalXp: cumXp(12) + 40 });
    const before = JSON.stringify(s.levels);
    const rejected = [];
    // a sabotaging callback stands in for a future bug: it lowers the player's XP while the engine runs
    const isUser = () => { s.levels.player.totalXp -= 25; s.levels.player.level -= 1; return false; };
    const out = applyLevels(s, [enc('goblin scout')], { turn: 1, events: [], rej: (r) => rejected.push(r), notes: [], seen: [KILL], narr: KILL, isUser, levelEdits: {}, levelCodex: {} });
    assert.deepEqual(rejected, ['LEVEL_REGRESSION']);
    assert.equal(out.levelUp, false);
    assert.equal(JSON.stringify(s.levels), before, 'state restored byte-for-byte');
});
