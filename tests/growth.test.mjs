import test from 'node:test';
import assert from 'node:assert/strict';
import { vst } from './load.mjs';

const {
    emptyState, applyTurn, applyLevels, resolveRoll, levelsRegressed, syncCodex, normalizeProposal, buildTemplate, buildLedger, buildPreflightPrompt,
    levelCfg, diceCard, needXp, cumXp, rankOf, LEVEL_MAX, GROWTH_REASONS, getState, putState, commitEntry, restoreBefore, rebuildFrom, msgHash,
} = vst;

const nk = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim().replace(/\s+/g, '_');
const mk = ({ you = 35, foes = [], party = [], settings = null, turn = 5 } = {}) => {
    const s = emptyState();
    s.settings.modules.levels = true;
    if (settings) s.settings.levels = settings;
    s.turn = turn;
    Object.assign(s.levels.player, { level: you, xp: 0, totalXp: cumXp(you) });
    for (const f of foes) s.levels.foes[nk(f.name)] = { name: f.name, named: f.named ?? true, rank: rankOf(f.level).id, level: f.level, engineLevel: f.level, manual: !!f.manual, unseen: !!f.unseen, firstTurn: 1, lastTurn: turn, defeated: !!f.defeated, defeatTurn: null, escTurn: null, kills: 0, live: f.live ?? 0, liveTurn: f.live ? turn : null, baseLevel: f.baseLevel ?? f.level, grown: 0, growTurn: f.growTurn ?? null };
    for (const m of party) s.levels.party[nk(m.name)] = { name: m.name, level: m.level, engineLevel: m.level, rank: 'x', xp: 0, totalXp: cumXp(m.level), joinedTurn: 1, lastTurn: turn, ups: [], away: false };
    return s;
};
const grow = (name, reason = 'training') => ({ key: 'GROWTH', sign: '', args: [name, reason], src: 'llm' });
const enc = (foe, { count = 1, rank = 'trained', role = 'standard', outcome = 'ongoing', part = 'main', named = true } = {}) =>
    ({ key: 'ENCOUNTER', sign: '', args: [foe, String(count), rank, role, outcome, part, named ? '1' : '0'], src: 'llm' });
let mes = 3000;
const turn = (s, markers, narrative = 'Time passes.', extra = {}) =>
    applyTurn(s, { markers }, { mesId: mes++, userName: 'Hero', narrative, recent: [], levelEdits: {}, levelCodex: {}, ...extra });
const kael = (s) => s.levels.foes.kael;

/* ================= the basic event ================= */
test('GROWTH: a named foe grows by a share of its level (training 4%, battle 6%, power-up 15%), with the new rank derived from the level', () => {
    for (const [reason, add] of [['training', 4], ['battle', 6], ['power_up', 15]]) {
        const s = mk({ foes: [{ name: 'Kael', level: 100 }] });
        const r = turn(s, [grow('Kael', reason)], 'Kael trains with a grim focus.');
        assert.equal(kael(s).level, 100 + add, reason);
        assert.equal(kael(s).engineLevel, 100 + add);
        assert.equal(kael(s).baseLevel, 100);
        assert.equal(kael(s).grown, add);
        assert.equal(kael(s).growTurn, s.turn);
        assert.ok(r.events.some((e) => e.startsWith('foe grows: Kael 100 →')), JSON.stringify(r.events));
    }
    const s = mk({ foes: [{ name: 'Kael', level: 98 }] });
    turn(s, [grow('Kael', 'power_up')], 'Kael is transformed.');
    assert.equal(kael(s).level, 113);
    assert.equal(kael(s).rank, 'epic', 'crossed from elite into epic');
});

test('GROWTH: at least +1, and the narrator ledger shows the grown level', () => {
    const s = mk({ foes: [{ name: 'Kael', level: 10 }] });
    turn(s, [grow('Kael')], 'Kael practises all day.');
    assert.equal(kael(s).level, 11);
    assert.match(buildLedger(s), /Kael — Lv 11/);
});

/* ================= what must be true for it to count ================= */
test('GROWTH: only NAMED foes you have met; unnamed kinds, strangers and not-yet-met NPCs cannot grow', () => {
    const s = mk({ foes: [{ name: 'wolf', level: 20, named: false }, { name: 'Vael', level: 300, unseen: true, manual: true }] });
    const r = turn(s, [grow('wolf'), grow('Nobody'), grow('Vael')], 'The wolf, Nobody and Vael all train.', { levelCodex: { vael: { name: 'Vael', lo: 300, hi: 300 } } });
    assert.equal(r.rejected.filter((x) => x.startsWith('GROWTH_UNKNOWN')).length, 3);
    assert.equal(s.levels.foes.wolf.level, 20);
    assert.equal(s.levels.foes.vael.level, 300);
});

test('GROWTH: the reply must show them; a bad reason, a party member, a defeated foe and a level you fixed are all refused', () => {
    const s = mk({ foes: [{ name: 'Kael', level: 40 }, { name: 'Dead Dan', level: 40, defeated: true }, { name: 'Fixed Fred', level: 40, manual: true }], party: [{ name: 'Diana', level: 50 }] });
    const r = turn(s, [grow('Kael'), grow('Dead Dan'), grow('Fixed Fred'), grow('Diana'), grow('Kael', 'because')], 'Dead Dan, Fixed Fred and Diana train. Someone else watches.', { levelCodex: { fixed_fred: { name: 'Fixed Fred', lo: 40, hi: 40 } } });
    const codes = r.rejected.map((x) => x.split(':')[0]).sort();
    assert.deepEqual(codes, ['GROWTH_DEFEATED', 'GROWTH_FIXED_LEVEL', 'GROWTH_NOT_IN_REPLY', 'GROWTH_PARTY', 'GROWTH_REASON'].sort());
    for (const k of ['kael', 'dead_dan', 'fixed_fred']) assert.equal(s.levels.foes[k].level, 40);
});

test('GROWTH: a quiet time of 15 turns between events, then it works again', () => {
    const s = mk({ foes: [{ name: 'Kael', level: 100 }] });
    turn(s, [grow('Kael')], 'Kael trains.');
    assert.equal(kael(s).level, 104);
    for (let i = 0; i < 13; i++) turn(s, [], 'Quiet.');
    const early = turn(s, [grow('Kael')], 'Kael trains again.'); // 14 turns after
    assert.ok(early.rejected.some((x) => x.startsWith('GROWTH_COOLDOWN')));
    assert.equal(kael(s).level, 104);
    turn(s, [], 'Quiet.');
    turn(s, [grow('Kael')], 'Kael trains again.');             // 16 turns after
    assert.ok(kael(s).level > 104);
});

test('GROWTH: a lifetime ceiling of twice the level the foe was first met at (and never above 999)', () => {
    const s = mk({ foes: [{ name: 'Kael', level: 40 }] });
    let last = 40;
    for (let i = 0; i < 40 && kael(s).level < 80; i++) { kael(s).growTurn = null; turn(s, [grow('Kael', 'power_up')], 'Kael is transformed.'); assert.ok(kael(s).level > last); last = kael(s).level; }
    assert.equal(kael(s).level, 80);
    kael(s).growTurn = null;
    const r = turn(s, [grow('Kael', 'power_up')], 'Kael is transformed again.');
    assert.ok(r.rejected.some((x) => x.startsWith('GROWTH_LIMIT')));
    assert.equal(kael(s).level, 80);
    const big = mk({ foes: [{ name: 'Titan', level: 900 }] });
    for (let i = 0; i < 6; i++) { big.levels.foes.titan.growTurn = null; turn(big, [grow('Titan', 'power_up')], 'Titan grows.'); }
    assert.equal(big.levels.foes.titan.level, LEVEL_MAX);
});

/* ================= what it changes ================= */
test('GROWTH changes the dice and the codex fallback: a grown foe is a tougher matchup, and removing a fixed level returns to the GROWN level', () => {
    const s = mk({ foes: [{ name: 'Kael', level: 60 }] });
    const before = resolveRoll(s, { roll: 10, dc: 8, domain: 'combat', player: true, target: 'Kael' });
    turn(s, [grow('Kael', 'power_up')], 'Kael is transformed.');
    const after = resolveRoll(s, { roll: 10, dc: 8, domain: 'combat', player: true, target: 'Kael' });
    assert.equal(kael(s).level, 69);
    assert.ok(after.lvl.lvlShift > before.lvl.lvlShift || after.lvl.opp.level > before.lvl.opp.level);
    assert.equal(after.lvl.opp.level, 69);
    syncCodex(s, { kael: { name: 'Kael', lo: 200, hi: 200 } });
    assert.equal(kael(s).level, 200);
    syncCodex(s, {});
    assert.equal(kael(s).level, 69, 'back to the grown level, not the first-met one');
});

test('GROWTH happens after the turn\'s fights: XP that turn is paid at the level the foe had when it was fought', () => {
    const run = (withGrowth) => {
        const s = mk({ you: 35, foes: [{ name: 'Kael', level: 40 }] });
        turn(s, [enc('Kael', { outcome: 'escaped' }), ...(withGrowth ? [grow('Kael', 'power_up')] : [])], 'You escape from Kael. Kael hardens his resolve.');
        return s.levels.player.totalXp;
    };
    assert.equal(run(true), run(false));
});

/* ================= the extractor side ================= */
test('the extractor is asked about growth only with the level system on; its answer becomes GROWTH markers; reasons are the three allowed', () => {
    assert.ok('growth' in buildTemplate({ levels: true }).levels);
    assert.deepEqual(GROWTH_REASONS, ['training', 'battle', 'power_up']);
    const obj = { levels: { growth: [{ name: 'Kael', reason: 'training' }, { name: '', reason: 'x' }, 'junk'] } };
    const on = normalizeProposal(obj, { levels: true });
    assert.deepEqual(on.markers.map((m) => [m.key, ...m.args]), [['GROWTH', 'Kael', 'training']]);
    assert.ok(on.issues.length >= 2);
    assert.equal(normalizeProposal(obj, { levels: false }).markers.length, 0);
    const s = mk({ foes: [{ name: 'Kael', level: 40 }] });
    assert.match(buildLedger(s, { forExtractor: true }), /Known foes: Kael \(/);
});

/* ================= guard and replay ================= */
test('levelsRegressed sees a foe losing a level; GUARD end-to-end reverts a turn that lowers one', () => {
    assert.equal(levelsRegressed({ player: { level: 1, totalXp: 0 }, foes: { a: { level: 10 } } }, { player: { level: 1, totalXp: 0 }, foes: { a: { level: 9 } } }), true);
    assert.equal(levelsRegressed({ player: { level: 1, totalXp: 0 }, foes: { a: { level: 10 } } }, { player: { level: 1, totalXp: 0 }, foes: {} }), false);
    const s = mk({ foes: [{ name: 'Kael', level: 40 }] });
    const before = JSON.stringify(s.levels);
    const rejected = [];
    const isUser = () => { s.levels.foes.kael.level -= 3; return false; };
    applyLevels(s, [enc('Kael')], { turn: 6, events: [], rej: (r) => rejected.push(r), notes: [], seen: ['Kael attacks.'], narr: 'Kael attacks.', isUser, levelEdits: {}, levelCodex: {} });
    assert.deepEqual(rejected, ['LEVEL_REGRESSION']);
    assert.equal(JSON.stringify(s.levels), before);
});

test('FUZZ: random growth reports never lower a foe, never exceed 2x its first level or 999, and never come closer than 15 turns', () => {
    let seed = 31337;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    const s = mk({ you: 20, turn: 0, foes: [{ name: 'Kael', level: 30 }, { name: 'Vael', level: 400 }, { name: 'Tiny', level: 3 }, { name: 'Lord Mor', level: 700 }] });
    const names = ['Kael', 'Vael', 'Tiny', 'Lord Mor', 'wolf'];
    const lastGrowth = {}; const prev = {};
    for (const [k, f] of Object.entries(s.levels.foes)) prev[k] = f.level;
    for (let i = 0; i < 1500; i++) {
        const markers = []; for (let n = Math.floor(rnd() * 3); n > 0; n--) markers.push(grow(pick(names), pick([...GROWTH_REASONS, 'bogus'])));
        turn(s, markers, `${names.join(' ')} ${pick(['train', 'rest'])}.`);
        for (const [k, f] of Object.entries(s.levels.foes)) {
            if (f.named === false) continue;
            assert.ok(f.level >= prev[k], `${k} dropped`);
            assert.ok(f.level <= Math.min(LEVEL_MAX, f.baseLevel * 2), `${k} above the ceiling`);
            if (f.level > prev[k]) { assert.ok(lastGrowth[k] === undefined || s.turn - lastGrowth[k] >= 15, `${k} grew too soon`); lastGrowth[k] = s.turn; }
            prev[k] = f.level;
        }
    }
    assert.ok(Object.values(lastGrowth).length >= 3, 'the fuzz made things grow');
});

test('replay is deterministic: the same story gives the same foes', () => {
    const run = () => {
        const s = mk({ you: 20, turn: 0, foes: [{ name: 'Kael', level: 30 }, { name: 'Vael', level: 90 }] });
        for (let i = 0; i < 80; i++) turn(s, i % 7 === 0 ? [grow(i % 14 === 0 ? 'Kael' : 'Vael', i % 3 === 0 ? 'battle' : 'training')] : [], 'Kael and Vael train.');
        return JSON.stringify(s.levels.foes);
    };
    assert.equal(run(), run());
});

/* ================= integration: real snapshot / rebuild machinery ================= */
const ctx = () => globalThis.__vstCtx;
function freshChat() {
    ctx().chatMetadata = {};
    ctx().chat = [
        { is_user: false, mes: 'Greetings, traveller.' },
        { is_user: true, mes: 'Who is there?' },
        { is_user: false, mes: 'Kael steps out of the fog and eyes you.' },                   // 2: met
        { is_user: true, mes: 'I wait.' },
        { is_user: false, mes: 'Kael trains in the courtyard until dawn.' },                  // 4: grows
        { is_user: true, mes: 'I wait.' },
        { is_user: false, mes: 'Kael watches you from the wall.' },                           // 6
    ];
    const st = getState(); st.settings.modules.levels = true; putState(st);
}
const M = { 2: [enc('Kael', { rank: 'veteran' })], 4: [grow('Kael', 'training')], 6: [] };
const commit = (idx) => assert.ok(commitEntry(idx, msgHash(ctx().chat[idx].mes), { m: M[idx], ok: true }));
const snap = () => JSON.stringify(getState().levels.foes);
test('INTEGRATION: growth replays identically after a swipe, a rollback past it and a Rebuild', () => {
    freshChat();
    commit(2); commit(4); commit(6);
    const final = snap();
    const f = getState().levels.foes.kael;
    assert.ok(f.level > f.baseLevel && f.grown > 0, 'Kael grew');
    restoreBefore(6); commit(6);
    assert.equal(snap(), final, 'swipe');
    restoreBefore(4); commit(4); commit(6);
    assert.equal(snap(), final, 'rollback of the growth message');
    restoreBefore(2); commit(2); commit(4); commit(6);
    assert.equal(snap(), final, 'rollback to the start');
    rebuildFrom(0);
    assert.equal(snap(), final, 'Rebuild');
    restoreBefore(4);
    assert.equal(getState().levels.foes.kael.level, getState().levels.foes.kael.baseLevel, 'before the growth message Kael is at his first level');
});

/* ================= opt-in: the level gap on stealth and physical checks ================= */
const rollD = (s, domain, o = {}) => resolveRoll(s, { roll: 10, dc: 8, domain, player: true, target: 'orc', ...o });
const world = (settings) => mk({ you: 35, settings, foes: [{ name: 'orc', level: 16, named: false, live: 3 }, { name: 'Vael', level: 300 }], party: [{ name: 'Diana', level: 40 }] });

test('WIDE: off by default, stealth and physical checks ignore levels; combat always uses them', () => {
    assert.equal(levelCfg(world()).levelDomains, 'combat');
    assert.equal(rollD(world(), 'stealth').lvl, null);
    assert.equal(rollD(world(), 'physical').lvl, null);
    assert.ok(rollD(world(), 'combat').lvl);
    assert.equal(levelCfg(world({ levelDomains: 'nonsense' })).levelDomains, 'combat');
});

test('WIDE: when chosen, stealth and physical checks get the level gap only: -3..+4, no automatic result, no allies, no crowding', () => {
    const w = world({ levelDomains: 'wide' });
    const weak = rollD(w, 'stealth');                      // Lv 35 vs a Lv 16 orc: trivial in combat, but never automatic here
    assert.equal(weak.lvl.auto, null);
    assert.equal(weak.lvl.nonCombat, true);
    assert.equal(weak.lvlMod, -3);
    assert.equal(weak.need, 8 - 3);
    assert.equal(weak.lvl.support, 0, 'allies do not help you sneak');
    assert.equal(weak.lvl.outnumber, 0);
    const strong = rollD(w, 'physical', { target: 'Vael' });
    assert.equal(strong.lvlMod, 4, 'at most +4');
    assert.equal(strong.need, 12);
    assert.equal(strong.lvl.lvlShift, strong.lvl.shift, 'the card shows the number actually used');
    const combat = rollD(w, 'combat');
    assert.equal(combat.lvl.auto, 'win', 'combat is unchanged');
    for (const roll of [1, 10, 20]) assert.equal(rollD(w, 'stealth', { roll }).lvl.auto, null);
});

test('WIDE: other domains never use levels, and a foe acting (tracking you) gets at most -3', () => {
    const w = world({ levelDomains: 'wide' });
    for (const d of ['social', 'knowledge', 'survival', 'craft', 'magic', 'any']) assert.equal(rollD(w, d).lvl, null, d);
    const foe = resolveRoll(w, { roll: 10, dc: 13, domain: 'stealth', player: false, who: 'Vael', target: '' });
    assert.equal(foe.lvl.friendActs, false);
    assert.equal(foe.lvlMod, -3);
    assert.equal(foe.lvl.auto, null);
});

test('WIDE: the dice log keeps it, the card explains it, and the judge is told which checks need ranks', () => {
    const w = world({ levelDomains: 'wide' });
    const r = rollD(w, 'stealth', { target: 'Vael' });
    const check = { id: 'c0', kind: 'player', who: 'Hero', action: 'slip past Vael', risk: 'he notices', dc: 8, difficulty: 'moderate', domain: 'stealth', target: 'Vael', roll: 10, ...r };
    turn(w, [], 'You slip along the wall.', { resolved: { key: 'k1', gen: 0, checks: [check] } });
    const e = w.dndLog.at(-1);
    assert.equal(e.lvl.nonCombat, true);
    assert.match(diceCard(e), /level gap/);
    assert.match(buildPreflightPrompt({ s: w, userName: 'Hero', userMsg: 'x', prevReplies: [] }).user, /combat, stealth and physical checks only/);
    assert.match(buildPreflightPrompt({ s: world(), userName: 'Hero', userMsg: 'x', prevReplies: [] }).user, /\(combat checks only\)/);
});
