import test from 'node:test';
import assert from 'node:assert/strict';
import { vst } from './load.mjs';

const {
    emptyState, applyTurn, applyLevels, resolveRoll, modsFor, buildLedger, invBody, needXp, cumXp,
    SKILL_RANK_MAX, skillMod, skillRankName, skillRankOf, skillNeed, skillMinDc, skillSlots, initialSkillRank, trainSkills, skillsRegressed,
} = vst;

const mk = ({ you = 1, turn = 0, skills = [], levels = true } = {}) => {
    const s = emptyState();
    s.settings.modules.levels = levels;
    s.turn = turn;
    Object.assign(s.levels.player, { level: you, xp: 0, totalXp: cumXp(you) });
    s.inventory.skills.push(...skills);
    return s;
};
const sword = (o = {}) => ({ name: 'Swordsmanship', domain: 'combat', mod: 1, turn: 0, ...o });
const roll = (o = {}) => ({ turn: 1, rollSource: 'user', used: true, domain: 'combat', dc: 8, tier: 'Success', lvl: null, ...o });
const SKILL = (name, domain = 'combat', mod = '') => ({ key: 'SKILL', sign: '+', args: [name, domain, mod], src: 'llm' });
const UNSKILL = (name) => ({ key: 'SKILL', sign: '-', args: [name], src: 'llm' });
let mes = 2000;
const turn = (s, markers, narrative = 'Time passes.', extra = {}) =>
    applyTurn(s, { markers }, { mesId: mes++, userName: 'Hero', narrative, recent: [], levelEdits: {}, levelCodex: {}, ...extra });
/** Practice a skill ends a turn with after the given rolls (the skill starts at rank 1 with no practice). */
const practice = (rolls, skillO = {}) => {
    const s = mk({ skills: [sword(skillO)] });
    s.dndLog.push(...rolls);
    const events = trainSkills(s, 1);
    return { s, events, sk: s.inventory.skills[0] };
};

/* ================= pure maths ================= */
test('rank maths: modifier, names, need, slots, starting rank', () => {
    assert.deepEqual([1, 5, 6, 10].map(skillMod), [1, 1, 2, 2]);
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(skillRankName), ['Novice', 'Novice', 'Apprentice', 'Apprentice', 'Adept', 'Adept', 'Expert', 'Expert', 'Master', 'Master']);
    assert.equal(skillNeed(1), 4);
    assert.equal(skillNeed(9), 36);
    assert.equal(skillMinDc(1), 4);
    assert.equal(skillMinDc(5), 8, 'moderate trains up to rank 5');
    assert.equal(skillMinDc(10), 13, 'hard trains up to rank 10');
    assert.deepEqual([1, 9, 10, 35, 100, 999].map(skillSlots), [3, 3, 4, 6, 13, 40]);
    assert.equal(initialSkillRank(1), 1);
    assert.equal(initialSkillRank(2), 6);
    assert.equal(initialSkillRank(0), 1);
    assert.equal(skillRankOf({ mod: 2 }), 6, 'a skill made before ranks gets its rank from its modifier');
    assert.equal(skillRankOf({ mod: 1 }), 1);
    assert.equal(skillRankOf({ mod: 1, rank: 99 }), 10);
    assert.equal(skillRankOf({ mod: 1, rank: -4 }), 1);
});

/* ================= what trains a skill ================= */
test('a successful used roll in the skill\'s domain trains it: Success +1, Critical Success +2', () => {
    assert.equal(practice([roll()]).sk.practice, 1);
    assert.equal(practice([roll({ tier: 'Critical Success' })]).sk.practice, 2);
});

test('failures, near misses and criticals failures teach nothing', () => {
    for (const tier of ['Near Miss', 'Failure', 'Critical Failure']) assert.equal(practice([roll({ tier })]).sk.practice, 0, tier);
});

test('only VERIFIED player use counts: unused rolls, NPC rolls, other domains, other turns, automatic wins', () => {
    assert.equal(practice([roll({ used: false })]).sk.practice, 0, 'a prediction that did not happen');
    assert.equal(practice([roll({ rollSource: 'npc' })]).sk.practice, 0, 'an NPC\'s roll');
    assert.equal(practice([roll({ domain: 'social' })]).sk.practice, 0, 'another domain');
    assert.equal(practice([roll({ turn: 0 })]).sk.practice, 0, 'another turn');
    assert.equal(practice([roll({ lvl: { auto: 'win' } })]).sk.practice, 0, 'a trivial foe teaches nothing');
    assert.equal(practice([roll({ lvl: { auto: null, shift: 2 } })]).sk.practice, 1, 'an ordinary matchup still trains');
});

test('a skill with domain "any" and a skill with no bonus are never trained', () => {
    const any = practice([roll(), roll({ domain: 'any' })], { domain: 'any' });
    assert.equal(any.sk.rank, undefined);
    assert.equal(any.sk.practice, undefined);
    assert.equal(practice([roll()], { mod: 0 }).sk.rank, undefined);
    assert.equal(practice([roll()], { mod: -1 }).sk.rank, undefined);
});

test('the task must be hard enough for the rank: easy tasks stop teaching, harder ones keep going', () => {
    assert.equal(practice([roll({ dc: 3 })]).sk.practice, 0, 'easy never trains, even a novice');
    assert.equal(practice([roll({ dc: 8 })], { rank: 5 }).sk.practice, 1, 'moderate still trains an Adept (rank 5)');
    assert.equal(practice([roll({ dc: 8 })], { rank: 6 }).sk.practice, 0, 'moderate no longer trains rank 6');
    assert.equal(practice([roll({ dc: 13 })], { rank: 6 }).sk.practice, 1, 'hard does');
    assert.equal(practice([roll({ dc: 18 })], { rank: 9 }).sk.practice, 1);
});

test('at most +2 practice per skill per turn, however many rolls', () => {
    assert.equal(practice([roll(), roll(), roll(), roll({ tier: 'Critical Success' })]).sk.practice, 2);
});

/* ================= ranking up ================= */
test('rank up: the practice resets, the event is announced, and a rank never lowers the modifier', () => {
    const a = practice([roll()], { rank: 1, practice: 3 });
    assert.equal(a.sk.rank, 2);
    assert.equal(a.sk.practice, 0);
    assert.equal(a.sk.mod, 1);
    assert.deepEqual(a.events, ['skill rank up: Swordsmanship 1 → 2 (Novice)']);
    const keep = practice([roll()], { rank: 1, practice: 3, mod: 2 });
    assert.equal(keep.sk.rank, 2);
    assert.equal(keep.sk.mod, 2, 'a hand-set +2 is kept');
});

test('rank 5 -> 6 is where the dice bonus grows from +1 to +2 (and the dice really use it)', () => {
    const s = mk({ skills: [sword({ rank: 5, practice: skillNeed(5) - 1 })] });
    assert.equal(modsFor(s, 'combat'), 1);
    s.dndLog.push(roll());
    const ev = trainSkills(s, 1);
    assert.equal(s.inventory.skills[0].rank, 6);
    assert.equal(s.inventory.skills[0].mod, 2);
    assert.equal(modsFor(s, 'combat'), 2);
    assert.match(ev[0], /Swordsmanship 5 → 6 \(Adept\)/);
    // the bonus stays inside the +2 cap even with a title on top
    s.inventory.titles.push({ name: 'Champion', domain: 'combat', mod: 2, turn: 0 });
    assert.equal(modsFor(s, 'combat'), 2);
});

test('rank 10 is the end: no more ranks and no practice piling up', () => {
    const { sk, events } = practice([roll({ dc: 18, tier: 'Critical Success' })], { rank: 10, mod: 2, practice: 0 });
    assert.equal(sk.rank, SKILL_RANK_MAX);
    assert.equal(sk.practice, 0);
    assert.deepEqual(events, []);
    // right at the edge: enough practice for a rank 11 that must not exist
    const edge = practice([roll({ dc: 18, tier: 'Critical Success' })], { rank: 10, mod: 2, practice: skillNeed(10) - 1 });
    assert.equal(edge.sk.rank, SKILL_RANK_MAX);
    assert.equal(edge.sk.practice, 0);
    assert.deepEqual(edge.events, []);
});

test('at most ONE rank-up per skill per turn, even with a huge practice pile', () => {
    const s = mk({ skills: [sword({ rank: 1, practice: 500 })] });
    s.dndLog.push(roll());
    trainSkills(s, 1);
    assert.equal(s.inventory.skills[0].rank, 2);
    const s2 = mk({ skills: [sword({ rank: 1, practice: 500 })] });
    assert.equal(trainSkills(s2, 1).length, 0, 'no practice earned = nothing is processed');
    assert.equal(s2.inventory.skills[0].rank, 1);
});

test('skillsRegressed notices a lower rank or modifier, and ignores removed or equal skills', () => {
    const before = [{ name: 'A', mod: 1, rank: 3 }, { name: 'B', mod: 2, rank: 6 }];
    assert.equal(skillsRegressed(before, [{ name: 'A', mod: 1, rank: 3 }, { name: 'B', mod: 2, rank: 6 }]), false);
    assert.equal(skillsRegressed(before, [{ name: 'A', mod: 1, rank: 2 }, { name: 'B', mod: 2, rank: 6 }]), true);
    assert.equal(skillsRegressed(before, [{ name: 'A', mod: 1, rank: 3 }, { name: 'B', mod: 1, rank: 6 }]), true);
    assert.equal(skillsRegressed(before, [{ name: 'A', mod: 1, rank: 3 }]), false, 'a removed skill is not a regression');
});

test('GUARD end-to-end: if training ever lowers a rank or modifier, the skills are reverted and SKILL_REGRESSION is logged', () => {
    const s = mk({ skills: [sword({ rank: 4, practice: 2, mod: 1 }), { name: 'Archery', domain: 'combat', mod: 2, rank: 7, practice: 0, turn: 0 }] });
    const before = JSON.stringify(s.inventory.skills);
    let calls = 0;
    const log = Object.assign([], { filter(...args) { if (++calls === 2) { s.inventory.skills[1].rank = 3; s.inventory.skills[1].mod = 1; } return Array.prototype.filter.apply(this, args); } });
    s.dndLog = log;
    const rejected = [];
    applyLevels(s, [], { turn: 1, events: [], rej: (r) => rejected.push(r), notes: [], seen: [''], narr: '', isUser: () => false, levelEdits: {}, levelCodex: {} });
    assert.ok(rejected.includes('SKILL_REGRESSION'));
    assert.equal(JSON.stringify(s.inventory.skills), before);
});

/* ================= slots and starting rank (the story's skills) ================= */
test('SLOTS: the story may add 3 skills at Lv 1, one more every 10 levels; the rest is rejected', () => {
    const s = mk({ you: 1 });
    const r = turn(s, ['A', 'B', 'C', 'D'].map((n) => SKILL(n)));
    assert.deepEqual(s.inventory.skills.map((x) => x.name), ['A', 'B', 'C']);
    assert.ok(r.rejected.some((x) => x.startsWith('SKILL_SLOTS_FULL') && /D/.test(x)));
    const t = mk({ you: 10 });
    turn(t, ['A', 'B', 'C', 'D', 'E'].map((n) => SKILL(n)));
    assert.equal(t.inventory.skills.length, 4);
    const u = mk({ you: 35 });
    turn(u, ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((n) => SKILL(n)));
    assert.equal(u.inventory.skills.length, 6);
});

test('SLOTS: removing a skill frees a slot; hand-added skills are never blocked or removed; levels off = no limit', () => {
    const s = mk({ you: 1 });
    turn(s, ['A', 'B', 'C'].map((n) => SKILL(n)));
    turn(s, [UNSKILL('B')]);
    turn(s, [SKILL('D')]);
    assert.deepEqual(s.inventory.skills.map((x) => x.name).sort(), ['A', 'C', 'D']);
    s.inventory.skills.push({ name: 'ByHand', domain: 'any', mod: 1, turn: 0 }, { name: 'ByHand2', domain: 'any', mod: 1, turn: 0 });
    turn(s, [], 'Quiet.');
    assert.equal(s.inventory.skills.length, 5, 'nothing is removed when over the slots');
    const off = mk({ you: 1, levels: false });
    turn(off, ['A', 'B', 'C', 'D', 'E'].map((n) => SKILL(n)));
    assert.equal(off.inventory.skills.length, 5);
    assert.equal(off.inventory.skills[0].rank, undefined, 'no ranks without the level system');
});

test('a skill granted by the story starts at rank 1, or at rank 6 when it is a +2 skill; skills made without the level system get no stored rank', () => {
    const s = mk({ you: 20 });
    turn(s, [SKILL('Novice trick', 'stealth', '1'), SKILL('Master trick', 'combat', '2'), SKILL('Plain trick', 'social', '')]);
    const by = Object.fromEntries(s.inventory.skills.map((x) => [x.name, x]));
    assert.equal(by['Novice trick'].rank, 1);
    assert.equal(by['Master trick'].rank, 6);
    assert.equal(by['Master trick'].mod, 2);
    assert.equal(by['Plain trick'].rank, 1);
    assert.equal(by['Plain trick'].practice, 0);
});

/* ================= through the real turn pipeline ================= */
const check = (s, r, dc = 8, domain = 'combat') => ({ id: 'c0', kind: 'player', who: 'Hero', action: 'swing the sword', risk: 'it bites back', dc, difficulty: dc === 8 ? 'moderate' : 'hard', domain, target: '', roll: r, ...resolveRoll(s, { roll: r, dc, domain, target: '', player: true }) });
const runOnce = () => {
    const s = mk({ you: 12, skills: [sword({ rank: 1, practice: 0 })] });
    const rolls = [15, 3, 20, 12, 9, 17, 14, 2, 11, 18, 19, 8, 13, 16, 10, 6, 14, 15, 12, 17];
    rolls.forEach((r, i) => turn(s, [], 'You fight.', { resolved: { key: `k${i}`, gen: 0, checks: [check(s, r)] } }));
    return s;
};
test('PIPELINE: rolls resolved by the dice log train the skill through applyTurn, and the whole run is deterministic', () => {
    const a = runOnce(); const b = runOnce();
    assert.equal(JSON.stringify(a.inventory.skills), JSON.stringify(b.inventory.skills));
    const sk = a.inventory.skills[0];
    assert.ok(sk.rank >= 2, `rank after 20 rolls: ${sk.rank} (practice ${sk.practice})`);
    assert.ok(a.levels.log.some((e) => e.src === 'skill'), 'the rank-up is in the XP log');
});

test('PIPELINE: rank-up events appear in the turn\'s events', () => {
    const s = mk({ you: 12, skills: [sword({ rank: 1, practice: 3 })] });
    const r = turn(s, [], 'You fight.', { resolved: { key: 'k', gen: 0, checks: [check(s, 15)] } });
    assert.ok(r.events.some((e) => /skill rank up: Swordsmanship 1 → 2/.test(e)), JSON.stringify(r.events));
});

test('PIPELINE: nothing trains when the level system is off', () => {
    const s = mk({ you: 12, levels: false, skills: [sword({ rank: 1, practice: 3 })] });
    turn(s, [], 'You fight.', { resolved: { key: 'k', gen: 0, checks: [check(s, 15)] } });
    assert.equal(s.inventory.skills[0].rank, 1);
    assert.equal(s.inventory.skills[0].practice, 3);
});

/* ================= what the narrator and the panel show ================= */
test('LEDGER: skill rank words only when the level system is on', () => {
    const s = mk({ you: 12, skills: [sword({ rank: 3, practice: 0 }), { name: 'Cooking', domain: 'any', mod: 0, turn: 0 }] });
    assert.match(buildLedger(s), /skills: Swordsmanship \(combat, apprentice\), Cooking \(any\)/);
    s.settings.modules.levels = false;
    assert.match(buildLedger(s), /skills: Swordsmanship \(combat\), Cooking \(any\)/);
});

test('PANEL: skills show rank, practice and slots when the level system is on', () => {
    const s = mk({ you: 35, skills: [sword({ rank: 3, practice: 5 })] });
    const html = invBody(s, true);
    assert.match(html, /Apprentice 3, 5\/12 practice/);
    assert.match(html, /1\/6 slots/);
    assert.match(html, /\+1/);
    s.settings.modules.levels = false;
    const off = invBody(s, true);
    assert.ok(!/slots/.test(off) && !/practice/.test(off));
});

/* ================= fuzz ================= */
test('FUZZ: whatever is rolled, ranks and modifiers never drop, never exceed 10 / +2, at most one rank-up per skill per turn', () => {
    let seed = 777;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    const s = mk({ you: 40, skills: [sword({ rank: 1, practice: 0 }), { name: 'Sneak', domain: 'stealth', mod: 1, turn: 0 }, { name: 'Lore', domain: 'knowledge', mod: 2, turn: 0 }, { name: 'Cooking', domain: 'any', mod: 1, turn: 0 }] });
    let prev = s.inventory.skills.map((x) => [skillRankOf(x), x.mod]);
    for (let i = 0; i < 2500; i++) {
        s.turn = i; // dndLog entries are matched on the turn number
        const rolls = [];
        for (let k = Math.floor(rnd() * 4); k > 0; k--) rolls.push({ turn: i + 1, rollSource: pick(['user', 'user', 'npc']), used: rnd() < 0.8, domain: pick(['combat', 'stealth', 'knowledge', 'social', 'any']), dc: pick([3, 8, 13, 18, 5]), tier: pick(['Critical Success', 'Success', 'Near Miss', 'Failure', 'Critical Failure']), lvl: rnd() < 0.1 ? { auto: 'win' } : null });
        s.dndLog = rolls;
        const ev = trainSkills(s, i + 1);
        const now = s.inventory.skills.map((x) => [skillRankOf(x), x.mod]);
        now.forEach(([r, m], idx) => {
            assert.ok(r >= prev[idx][0] && m >= prev[idx][1], `dropped at ${i}`);
            assert.ok(r - prev[idx][0] <= 1, `two ranks in one turn at ${i}`);
            assert.ok(r <= SKILL_RANK_MAX && m <= 2);
            const sk = s.inventory.skills[idx];
            if (sk.rank !== undefined) assert.ok(sk.practice >= 0 && (r >= SKILL_RANK_MAX || sk.practice < skillNeed(r)), `practice out of range at ${i}`);
        });
        assert.ok(ev.length <= s.inventory.skills.length);
        prev = now;
    }
    assert.ok(s.inventory.skills[0].rank > 1, 'the fuzz trained something');
    assert.equal(s.inventory.skills[3].rank, undefined, 'the "any" skill was never trained');
});
