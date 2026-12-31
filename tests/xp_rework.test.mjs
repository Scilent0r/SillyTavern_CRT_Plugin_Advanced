import test from 'node:test';
import assert from 'node:assert/strict';
import { vst } from './load.mjs';

const {
    emptyState, applyTurn, applyLevelEdit, levelCfg, gapFactor, xpFactor, tableFactor, xpTableDefault, XP_ANCHORS, payoutCurve, matchupTable,
    needXp, baseXp, cumXp, trainSkills, skillNeed, skillMinDc, LEVEL_MAX, LEVEL_PRESETS, killUnits, tableWarnings,
} = vst;

const nk = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim().replace(/\s+/g, '_');
const mk = ({ you = 25, foes = [], party = [], settings = null, turn = 5, skills = [] } = {}) => {
    const s = emptyState();
    s.settings.modules.levels = true;
    if (settings) s.settings.levels = settings;
    s.turn = turn;
    Object.assign(s.levels.player, { level: you, xp: 0, totalXp: cumXp(you) });
    for (const f of foes) s.levels.foes[nk(f.name)] = { name: f.name, named: !!f.named, rank: 'trained', level: f.level, engineLevel: f.level, manual: false, unseen: false, firstTurn: 1, lastTurn: turn, defeated: false, defeatTurn: null, escTurn: null, kills: 0, live: 0, liveTurn: null, baseLevel: f.level, grown: 0, growTurn: null };
    for (const m of party) s.levels.party[nk(m.name)] = { name: m.name, level: m.level, engineLevel: m.level, rank: 'x', xp: 0, totalXp: cumXp(m.level), joinedTurn: 1, lastTurn: turn, ups: [], away: false };
    s.inventory.skills.push(...skills);
    return s;
};
const enc = (foe, { count = 1, rank = 'trained', role = 'standard', outcome = 'defeated', part = 'main', named = false } = {}) =>
    ({ key: 'ENCOUNTER', sign: '', args: [foe, String(count), rank, role, outcome, part, named ? '1' : '0'], src: 'llm' });
const act = (kind, what) => ({ key: 'ACTIVITY', sign: '', args: [kind, what], src: 'llm' });
const quest = (status, objective = 'Save the village', kind = 'main') => ({ key: 'QUEST', sign: '', args: [kind, status, objective, '', ''], src: 'llm' });
let mes = 8000;
const turn = (s, markers, narrative, extra = {}) =>
    applyTurn(s, { markers }, { mesId: mes++, userName: 'Hero', narrative, recent: [], levelEdits: {}, levelCodex: {}, ...extra });
const KILL = (n) => `You cut down the ${n}; every ${n} dies.`;
const gained = (s, from) => s.levels.player.totalXp - cumXp(from);
const levelAfter = (level, xp) => { let l = level; let rest = xp; while (l < LEVEL_MAX && rest >= needXp(l)) { rest -= needXp(l); l++; } return { level: l, rest }; };
const NO_DECAY = { decayInFight: false };

/* ================= YOUR SCENARIOS ================= */
test('6 DIREWOLVES: with the limiter off, each kill that is worth a level gives one (Lv 10 hero, Lv 80 wolves)', () => {
    const settings = { limiter: false, ...NO_DECAY, combatMult: 10, gapMax: 50, gapPower: 3 };
    const s = mk({ you: 10, foes: [{ name: 'direwolf', level: 80 }], settings });
    const cfg = levelCfg(s);
    const perKill = baseXp(10) * gapFactor(80, 10, cfg.gapPower, cfg.gapMax) * cfg.combatMult;
    assert.ok(perKill >= needXp(10) * 2, `a single kill is worth over two levels at the start: ${Math.round(perKill)} vs ${needXp(10)}`);
    const r = turn(s, [enc('direwolf', { count: 6 })], KILL('direwolf'));
    const total = Math.round(6 * perKill);
    assert.equal(gained(s, 10), total);
    const want = levelAfter(10, total);
    assert.equal(s.levels.player.level, want.level);
    assert.equal(s.levels.player.xp, want.rest);
    assert.ok(s.levels.player.level >= 16, `six kills, at least six levels: ${s.levels.player.level}`);
    assert.ok(r.events.some((e) => /^level up ×\d+: 10 → /.test(e)), JSON.stringify(r.events));
    assert.deepEqual(r.rejected.filter((x) => x.startsWith('KILL_CAP')), []);
});

test('100 GOBLINS: with the limiter off, 100 kills pay 100 kills (not 3.5), across several levels', () => {
    const s = mk({ you: 25, foes: [{ name: 'goblin', level: 25 }], settings: { limiter: false, maxKills: 500, ...NO_DECAY } });
    turn(s, [enc('goblin', { count: 100 })], KILL('goblin'));
    const per = baseXp(25);
    assert.ok(Math.abs(gained(s, 25) - Math.round(100 * per)) <= 1, `${gained(s, 25)} vs ${Math.round(100 * per)}`);
    assert.ok(s.levels.player.level >= 30, `levels: ${s.levels.player.level}`);
    assert.equal(s.levels.player.ups.length, 1, 'one record for the whole reply');
    assert.equal(s.levels.player.ups[0].from, 25);
    assert.ok(s.levels.player.xp < needXp(s.levels.player.level), 'the remainder carries over, below the next level');
});

test('THE SAME FIGHTS WITH DEFAULTS: unchanged (kills clamp at 6 with a visible message, one level-up, ceilings)', () => {
    const s = mk({ you: 25, foes: [{ name: 'goblin', level: 25 }] });
    const r = turn(s, [enc('goblin', { count: 100 })], KILL('goblin'));
    assert.ok(r.rejected.some((x) => /^KILL_CAP: goblin: only 6 kills count per reply \(94 more were reported\)/.test(x)), JSON.stringify(r.rejected));
    assert.ok(gained(s, 25) <= Math.floor(needXp(25) * 0.75) + 1, 'the per-fight ceiling');
    assert.ok(s.levels.player.level - 25 <= 1);
    const t = mk({ you: 25, foes: [{ name: 'goblin', level: 25 }] });
    turn(t, [enc('goblin', { count: 3 })], KILL('goblin'));
    assert.ok(Math.abs(gained(t, 25) - Math.round(2.75 * baseXp(25))) <= 1);
});

/* ================= the limiter ================= */
test('LIMITER ON (default) keeps every old guarantee: one level-up per reply, leftover below a level, ceilings', () => {
    const s = mk({ you: 5, foes: [{ name: 'dragon', level: 400, named: true }], settings: { combatMult: 10, gapMax: 50, gapPower: 3, encounterCap: 1, minionMult: 1 } });
    turn(s, [enc('dragon', { named: true, role: 'boss' })], KILL('dragon'));
    assert.equal(s.levels.player.level, 6, 'exactly one level');
    assert.ok(s.levels.player.xp < needXp(6));
    const cfg = levelCfg(s);
    assert.equal(cfg.limiter, true);
    assert.equal(cfg.turnCap, 1);
});

test('LIMITER ON stays at ONE level-up even when you raise the ceilings to several levels (the surplus is discarded), and OFF gives them all', () => {
    const settings = { combatMult: 10, gapMax: 50, gapPower: 3, encounterCap: 1, bossMult: 25, turnCapPct: 5000 };
    const run = (extra) => { // two bosses in ONE reply: each fight may pay up to a whole level, so the reply can pay two or more
        const s = mk({ you: 5, foes: [{ name: 'dragon', level: 400, named: true }, { name: 'wyrm', level: 400, named: true }, { name: 'hydra', level: 400, named: true }], settings: { ...settings, ...extra } });
        turn(s, ['dragon', 'wyrm', 'hydra'].map((n) => enc(n, { named: true, role: 'boss' })), 'You cut down dragon; dragon dies. You cut down wyrm; wyrm dies. You cut down hydra; hydra dies.');
        return s;
    };
    const on = run({});
    assert.equal(levelCfg(on).turnCap, 50, 'a turn may now pay up to 50 levels worth');
    assert.equal(on.levels.player.level, 6, 'three fights each worth a level, but the limiter still grants exactly one level-up');
    assert.ok(on.levels.player.xp < needXp(6), 'and the surplus is discarded');
    const off = run({ limiter: false });
    assert.ok(off.levels.player.level >= 10, `limiter off: every level the XP pays for (${off.levels.player.level})`);
});

test('LIMITER OFF lifts the ceilings too: ONE kill can give several levels', () => {
    const s = mk({ you: 5, foes: [{ name: 'dragon', level: 400, named: true }], settings: { limiter: false, combatMult: 10, gapMax: 50, gapPower: 3, encounterCap: 0.1, bossMult: 25 } });
    turn(s, [enc('dragon', { named: true, role: 'boss' })], KILL('dragon'));
    assert.ok(s.levels.player.level >= 10, `levels: ${s.levels.player.level}`);
    const raw = baseXp(5) * gapFactor(400, 5, 3, 50) * 25 * 10;
    assert.equal(gained(s, 5), Math.round(raw), 'nothing was held back');
});

test('LIMITER OFF: allies are unlimited the same way, and the level cap still holds', () => {
    const s = mk({ you: 990, foes: [{ name: 'titan', level: 999, named: true }], party: [{ name: 'Diana', level: 900 }], settings: { limiter: false, combatMult: 10, bossMult: 25, gapMax: 50, gapPower: 3 } });
    turn(s, [enc('titan', { named: true, role: 'boss' })], 'Diana and you cut down titan; titan dies.');
    assert.equal(s.levels.player.level, LEVEL_MAX);
    assert.equal(s.levels.player.xp, 0);
    assert.ok(s.levels.party.diana.level > 900 && s.levels.party.diana.level <= LEVEL_MAX);
});

test('the Mass battles preset is exactly: limiter off, 500 kills counted, no repeat-kill loss inside a fight', () => {
    assert.deepEqual(Object.keys(LEVEL_PRESETS.mass).sort(), ['decayInFight', 'label', 'limiter', 'maxKills']);
    const cfg = levelCfg(mk({ settings: { limiter: false, maxKills: 500, decayInFight: false } }));
    assert.deepEqual([cfg.limiter, cfg.maxKills, cfg.decayInFight], [false, 500, false]);
});

/* ================= kills counted and repeat-kill payouts ================= */
test('KILLS COUNTED is a setting (1 to 500), and what is dropped is reported', () => {
    for (const [mkills, expectUnits] of [[3, 2.75], [6, 3.5], [25, 3.5]]) {
        const s = mk({ you: 25, foes: [{ name: 'goblin', level: 25 }], settings: { limiter: false, maxKills: mkills } });
        const r = turn(s, [enc('goblin', { count: 40 })], KILL('goblin'));
        assert.ok(Math.abs(gained(s, 25) - Math.round(expectUnits * baseXp(25))) <= 1, `maxKills ${mkills}`);
        assert.ok(r.rejected.some((x) => new RegExp(`only ${mkills} kills count per reply \\(${40 - mkills} more`).test(x)));
    }
    assert.equal(levelCfg(mk({ settings: { maxKills: 9999 } })).maxKills, 500);
    assert.equal(levelCfg(mk({ settings: { maxKills: 0 } })).maxKills, 1);
});

test('the REPEAT-KILL table is yours: values, length of memory, and whether it applies inside one fight', () => {
    const run = (settings, count) => { const s = mk({ you: 25, foes: [{ name: 'goblin', level: 25 }], settings: { limiter: false, ...settings } }); turn(s, [enc('goblin', { count })], KILL('goblin')); return gained(s, 25) / baseXp(25); };
    assert.ok(Math.abs(run({}, 3) - 2.75) < 0.01, 'the default table 100,100,75,50,25,0');
    assert.ok(Math.abs(run({ decay: [100, 50, 0, 0, 0, 0] }, 3) - 1.5) < 0.01, 'your own table');
    assert.ok(Math.abs(run({ decay: [100, 100, 100, 100, 100, 100] }, 6) - 6) < 0.01, 'no loss');
    assert.ok(Math.abs(run({ decay: [200, 0, 0, 0, 0, 0] }, 2) - 2) < 0.01, 'a first kill can pay double');
    assert.ok(Math.abs(run(NO_DECAY, 6) - 6) < 0.01, 'no repeat-kill loss inside the fight');
    assert.equal(levelCfg(mk({ settings: { decay: [1, 2] } })).decay.length, 6, 'a bad table falls back to the default');
});

test('killUnits (what the dialog previews) equals what the engine pays', () => {
    for (const settings of [{}, NO_DECAY, { maxKills: 3 }, { decay: [100, 50, 25, 10, 5, 0] }, { maxKills: 500, decayInFight: false }]) {
        const cfg = levelCfg(mk({ settings }));
        for (const n of [1, 3, 6, 40]) {
            const s = mk({ you: 25, foes: [{ name: 'goblin', level: 25 }], settings: { limiter: false, ...settings } });
            turn(s, [enc('goblin', { count: n })], KILL('goblin'));
            assert.ok(Math.abs(gained(s, 25) - Math.round(killUnits(n, cfg) * baseXp(25))) <= 1, `${JSON.stringify(settings)} n=${n}`);
        }
    }
});

test('inside-one-fight switch: kills of an EARLIER fight still pay less (farming across fights is not opened), and the memory has a length', () => {
    const settings = { limiter: false, ...NO_DECAY, decayWindow: 10 };
    const s = mk({ you: 25, foes: [{ name: 'goblin', level: 25 }], settings });
    turn(s, [enc('goblin', { count: 3 })], KILL('goblin'));
    assert.ok(Math.abs(gained(s, 25) - Math.round(3 * baseXp(25))) <= 1);
    const lvl1 = s.levels.player.level; const before = s.levels.player.totalXp;
    s.levels.foes.goblin.level = lvl1;
    turn(s, [enc('goblin', { count: 1 })], KILL('goblin'));
    assert.ok(Math.abs((s.levels.player.totalXp - before) - Math.round(0.5 * baseXp(lvl1))) <= 1, 'the 3 earlier kills count: the 4th pays 50%');
    for (let i = 0; i < 11; i++) turn(s, [], 'Quiet.');
    const lvl = s.levels.player.level; const t0 = s.levels.player.totalXp;
    s.levels.foes.goblin.level = lvl;
    turn(s, [enc('goblin', { count: 1 })], KILL('goblin'));
    assert.ok(Math.abs((s.levels.player.totalXp - t0) - Math.round(baseXp(lvl))) <= 1, 'full pay again');
});

/* ================= fight start ================= */
test('FIGHT START: kills are judged at the level you had when the fight began, even across replies', () => {
    const settings = { limiter: false, ...NO_DECAY };
    const run = (twoReplies) => {
        const s = mk({ you: 30, foes: [{ name: 'ogre', level: 40 }], settings });
        if (twoReplies) {
            turn(s, [enc('ogre', { count: 2, outcome: 'ongoing' })], 'Two ogres charge you.');
            assert.equal(s.levels.fight.level, 30);
            Object.assign(s.levels.player, { level: 35, xp: 0, totalXp: cumXp(35) });
        } else Object.assign(s.levels.player, { level: 35, xp: 0, totalXp: cumXp(35) });
        const before = s.levels.player.totalXp;
        turn(s, [enc('ogre', { count: 2 })], KILL('ogre'));
        return s.levels.player.totalXp - before;
    };
    const across = run(true); const fresh = run(false);
    assert.equal(across, Math.round(2 * baseXp(30) * gapFactor(40, 30)), 'judged at Lv 30, where the fight began');
    assert.equal(fresh, Math.round(2 * baseXp(35) * gapFactor(40, 35)), 'a fight that begins in the same reply is judged at the level you have then');
    assert.notEqual(across, fresh);
});

test('FIGHT lifecycle: begins with the first engagement, ends when nobody is fighting, a stale one expires, a new one starts at your current level', () => {
    const s = mk({ you: 20, foes: [{ name: 'orc', level: 20 }], settings: { limiter: false } });
    assert.equal(s.levels.fight, null);
    turn(s, [enc('orc', { count: 3, outcome: 'ongoing' })], 'Three orcs attack.');
    const id = s.levels.fight.id;
    turn(s, [enc('orc', { count: 1 })], KILL('orc'));
    assert.equal(s.levels.fight.id, id, 'still the same fight: two orcs live');
    turn(s, [enc('orc', { count: 2 })], KILL('orc'));
    assert.equal(s.levels.fight, null, 'nobody fights any more: the fight is over');
    turn(s, [enc('orc', { count: 1, outcome: 'ongoing' })], 'Another orc comes.');
    assert.ok(s.levels.fight.id > id);
    for (let i = 0; i < 6; i++) turn(s, [], 'Quiet.');
    assert.equal(s.levels.fight, null, 'an abandoned fight expires');
});

test('FIGHT: allies are judged at the level THEY had when they joined it; a level set by hand ends the record', () => {
    const settings = { limiter: false, ...NO_DECAY };
    const s = mk({ you: 30, foes: [{ name: 'ogre', level: 40 }], party: [{ name: 'Diana', level: 30 }], settings });
    turn(s, [enc('ogre', { count: 2, outcome: 'ongoing' })], 'Diana and you face two ogres.');
    turn(s, [enc('ogre', { count: 1 })], 'Diana and you cut down an ogre; the ogre dies.');
    assert.equal(s.levels.fight.allies.diana, 30);
    s.levels.party.diana.level = 36;
    const before = s.levels.party.diana.totalXp;
    turn(s, [enc('ogre', { count: 1 })], 'Diana and you cut down the last ogre; the ogre dies.');
    const per = baseXp(30) * gapFactor(40, 30) * levelCfg(s).partyShare;
    assert.ok(Math.abs((s.levels.party.diana.totalXp - before) - Math.round(per)) <= 1, 'still judged at her starting level');
    const t = mk({ you: 30, foes: [{ name: 'ogre', level: 40 }] });
    turn(t, [enc('ogre', { count: 2, outcome: 'ongoing' })], 'Two ogres.');
    assert.ok(t.levels.fight);
    applyLevelEdit(t, { id: 'x', target: 'player', op: 'set', level: 60, xpPct: 0 }, t.turn);
    assert.equal(t.levels.fight, null);
});

/* ================= the editable table ================= */
test('TABLE: anchors are exact, between them it follows a straight line in the log of the ratio, beyond them it is flat', () => {
    const table = [0, 0.1, 0.2, 0.5, 1.25, 2, 3, 4, 6, 8, 9];
    XP_ANCHORS.forEach((r, i) => assert.equal(tableFactor(r, table), table[i], `anchor ${r}`));
    assert.equal(tableFactor(0.01, table), 0);
    assert.equal(tableFactor(500, table), 9);
    assert.ok(Math.abs(tableFactor(Math.sqrt(1 * 1.5), table) - (1.25 + 2) / 2) < 1e-9, 'the geometric middle is the average');
    let last = -1; for (let r = 0.25; r <= 20; r *= 1.07) { const v = tableFactor(r, table); assert.ok(v >= last - 1e-12); last = v; }
});

test('TABLE: the starting table reproduces the curve; invalid tables fall back; values are bounded', () => {
    const def = xpTableDefault();
    assert.equal(def.length, XP_ANCHORS.length);
    assert.equal(def[4], 1, '100% at an equal level');
    assert.equal(def[0], 0, 'trivial foes pay nothing');
    assert.deepEqual(levelCfg(mk({ settings: { xpMode: 'table' } })).xpTable, def, 'no table of your own yet: the curve');
    for (const bad of [[1, 2], 'x', null, [...def.map(String), 'nope'], [NaN, ...def.slice(1)]]) assert.deepEqual(levelCfg(mk({ settings: { xpMode: 'table', xpTable: bad } })).xpTable, def);
    assert.ok(levelCfg(mk({ settings: { xpMode: 'table', xpTable: def.map(() => 999999999) } })).xpTable.every((v) => v === 1000), 'at most 100000%');
    assert.equal(levelCfg(mk({ settings: { xpMode: 'banana' } })).xpMode, 'curve');
    for (const E of [5, 20, 50, 100, 300]) assert.equal(xpFactor(E, 35, levelCfg(mk())), gapFactor(E, 35), 'curve mode is the curve');
});

test('TABLE: YOUR examples - 125% at an equal level, and chosen payouts above your level', () => {
    const table = xpTableDefault().map((v) => Math.round(v * 100));
    table[4] = 125; table[8] = 300; table[9] = 500;
    const s = mk({ you: 10, foes: [{ name: 'orc', level: 10 }], settings: { limiter: false, xpMode: 'table', xpTable: table } });
    const cfg = levelCfg(s);
    assert.equal(xpFactor(10, 10, cfg), 1.25);
    assert.equal(xpFactor(100, 10, cfg), tableFactor((100 + 5) / (10 + 5), cfg.xpTable));
    assert.ok(xpFactor(100, 10, cfg) > cfg.xpTable[8] && xpFactor(100, 10, cfg) < cfg.xpTable[9], 'between the 5x and 10x rows (3 and 5)');
    turn(s, [enc('orc')], KILL('orc'));
    assert.equal(gained(s, 10), Math.round(baseXp(10) * 1.25));
    const t = mk({ you: 10, foes: [{ name: 'giant', level: 145 }], settings: { limiter: false, xpMode: 'table', xpTable: table } });
    turn(t, [enc('giant')], KILL('giant'));
    assert.equal(gained(t, 10), Math.round(baseXp(10) * 5));
});

test('TABLE: you have full liberty: weaker foes may pay more than an equal one, trivial foes may pay (the dialog warns, the engine obeys)', () => {
    const table = xpTableDefault().map((v) => Math.round(v * 100));
    table[0] = 50; table[2] = 300;
    const s = mk({ you: 35, foes: [{ name: 'rat', level: 5 }], settings: { limiter: false, xpMode: 'table', xpTable: table } });
    turn(s, [enc('rat')], KILL('rat'));
    assert.equal(gained(s, 35), Math.round(baseXp(35) * 0.5));
    const w = tableWarnings(table);
    assert.equal(w.length, 2);
    assert.match(w[0], /Weaker foes pay more/);
    assert.match(w[1], /Trivial foes/);
    assert.deepEqual(tableWarnings(xpTableDefault().map((v) => Math.round(v * 100))), [], 'the default table has no warnings');
    const dip = xpTableDefault().map((v) => Math.round(v * 100)); dip[8] = 100;
    assert.match(tableWarnings(dip).join(' '), /stronger foe pays less/);
});

test('PAYOUT TABLE (the dialog preview): shows the nominal payout AND what the ceiling really allows; no ceiling when the limiter is off', () => {
    const cfg = levelCfg(mk({ you: 10 }));
    const big = payoutCurve(10, cfg).find((r) => r.capped);
    assert.ok(big && big.nominal > big.xp && big.xp === Math.round(cfg.encounterCap * needXp(10)));
    assert.ok(payoutCurve(10, levelCfg(mk({ you: 10, settings: { limiter: false } }))).every((r) => r.nominal === r.xp && !r.capped));
    const tbl = payoutCurve(10, levelCfg(mk({ you: 10, settings: { limiter: false, xpMode: 'table', xpTable: xpTableDefault().map(() => 200) } })));
    assert.ok(tbl.every((r) => Math.abs(r.gap - 2) < 1e-9));
});

test('the simulator\'s XP follows the table and the limiter', () => {
    const settings = { limiter: false, xpMode: 'table', xpTable: xpTableDefault().map((v, i) => (XP_ANCHORS[i] === 1 ? 300 : Math.round(v * 100))) };
    assert.equal(matchupTable(mk({ you: 35, settings }), { foeLevel: 35 }).rows[0].xp.one, Math.round(baseXp(35) * 3));
    assert.equal(matchupTable(mk({ you: 35, settings: { ...settings, limiter: true, encounterCap: 0.25 } }), { foeLevel: 35 }).rows[0].xp.one, Math.round(0.25 * needXp(35)));
});

/* ================= the other rates ================= */
test('OUTCOME and PARTICIPATION rates: defeated 125%, escaped 50%, assist 100%, bystander 25%', () => {
    const base = (settings, o = {}) => { const s = mk({ you: 25, foes: [{ name: 'ogre', level: 25, named: true }], settings: { limiter: false, ...settings } }); turn(s, [enc('ogre', { named: true, ...o })], o.outcome === 'escaped' ? 'You escape from ogre.' : KILL('ogre')); return gained(s, 25); };
    const one = baseXp(25);
    assert.equal(base({}), Math.round(one));
    assert.equal(base({ defeatedPct: 125 }), Math.round(one * 1.25));
    assert.equal(base({}, { outcome: 'escaped' }), Math.round(one * 0.15));
    assert.equal(base({ escapedPct: 50 }, { outcome: 'escaped' }), Math.round(one * 0.5));
    assert.equal(base({}, { part: 'assist' }), Math.round(one * 0.5));
    assert.equal(base({ assistPct: 100 }, { part: 'assist' }), Math.round(one));
    assert.equal(base({}, { part: 'bystander' }), 0);
    assert.equal(base({ bystanderPct: 25 }, { part: 'bystander' }), Math.round(one * 0.25));
});

test('WORK rates: XP per activity and activities counted per reply', () => {
    const run = (settings, n) => { const s = mk({ you: 40, settings: { activityCap: 0.2, ...settings } }); turn(s, Array.from({ length: n }, (_, i) => act('labor', `job ${i}`)), 'You work all day.'); return gained(s, 40); };
    const need = needXp(40);
    assert.equal(run({}, 1), Math.round(need * 0.005));
    assert.equal(run({ activityUnitPct: 1 }, 1), Math.round(need * 0.01));
    assert.equal(run({}, 5), 2 * Math.round(need * 0.005), 'two activities count by default');
    assert.equal(run({ activitiesPerTurn: 4 }, 5), 4 * Math.round(need * 0.005));
    assert.equal(run({ activitiesPerTurn: 0 }, 3), 0);
});

test('QUEST XP: pays 0% by default; a chosen share of a level, once, only for a quest seen ACTIVE in an earlier turn', () => {
    const play = (settings) => {
        const s = mk({ you: 30, settings });
        turn(s, [quest('active')], 'The elder asks you to save the village.');
        const r1 = turn(s, [quest('completed')], 'The village is saved; the quest is complete.');
        const first = gained(s, 30);
        turn(s, [quest('completed')], 'The elder thanks you again.');
        return { s, first, again: gained(s, 30), r1 };
    };
    assert.equal(play(null).first, 0, 'quests pay nothing by default');
    const p = play({ questMainPct: 50 });
    assert.equal(p.first, Math.round(needXp(30) * 0.5));
    assert.equal(p.again, p.first, 'a quest pays once');
    assert.ok(p.r1.events.some((e) => /quest completed — Save the village/.test(e)));
    const side = mk({ you: 30, settings: { questSidePct: 20 } });
    turn(side, [quest('active', 'Find the cat', 'side')], 'Find the cat.');
    turn(side, [quest('completed', 'Find the cat', 'side')], 'You found the cat; the quest is complete.');
    assert.equal(gained(side, 30), Math.round(needXp(30) * 0.2));
    const ghost = mk({ you: 30, settings: { questMainPct: 50 } });
    turn(ghost, [quest('completed', 'Ghost quest')], 'A ghost quest is complete.');
    assert.equal(gained(ghost, 30), 0, 'never seen active: not a verified completion');
    // the same quest made active AGAIN and completed a second time: it already paid, so it pays nothing more
    const again = mk({ you: 30, settings: { questMainPct: 50 } });
    turn(again, [quest('active')], 'The elder asks you to save the village.');
    turn(again, [quest('completed')], 'The village is saved; the quest is complete.');
    const afterFirst = gained(again, 30);
    turn(again, [quest('active')], 'The village is in danger again.');
    turn(again, [quest('completed')], 'The village is saved once more; the quest is complete.');
    assert.equal(afterFirst, Math.round(needXp(30) * 0.5));
    assert.equal(gained(again, 30), afterFirst, 'a quest pays once, even when it is re-activated');
    const instant = mk({ you: 30, settings: { questMainPct: 50 } });
    turn(instant, [quest('active', 'Quick job'), quest('completed', 'Quick job')], 'You take the job and finish it at once; the quest is complete.');
    assert.equal(gained(instant, 30), 0, 'started and finished in the same reply: not verified');
});

test('QUEST XP obeys the limiter: capped by the turn ceiling when on, unlimited levels when off', () => {
    const play = (settings) => { const s = mk({ you: 30, settings: { questMainPct: 500, ...settings } }); turn(s, [quest('active')], 'Go.'); const r = turn(s, [quest('completed')], 'Done; the quest is complete.'); s.__events = r.events; return s; };
    const on = play({});
    const ceiling = Math.floor(needXp(30) * levelCfg(on).turnCap);
    assert.ok(on.__events.some((e) => e === `xp +${ceiling}: quest completed — Save the village`), `the line shows what was really paid, not 500%: ${JSON.stringify(on.__events)}`);
    assert.equal(on.levels.player.level, 30, 'the turn ceiling (85% of a level) is below one level');
    assert.equal(gained(on, 30), Math.floor(needXp(30) * levelCfg(on).turnCap));
    const off = play({ limiter: false });
    assert.ok(off.levels.player.level >= 34, `levels: ${off.levels.player.level}`);
});

/* ================= skill practice and NPC growth rates ================= */
const sword = (o = {}) => ({ name: 'Swordsmanship', domain: 'combat', mod: 1, turn: 0, ...o });
const rollEntry = (o = {}) => ({ turn: 1, rollSource: 'user', used: true, domain: 'combat', dc: 8, tier: 'Success', lvl: null, ...o });
const practice = (rolls, settings, skillO = {}) => { const s = mk({ settings, skills: [sword(skillO)] }); s.dndLog.push(...rolls); trainSkills(s, 1); return s.inventory.skills[0]; };

test('SKILL rates: points per success and per critical, the per-turn cap, the need per rank, the difficulty offset', () => {
    assert.equal(practice([rollEntry()], { skillPts: 3 }).practice, 2, 'capped by the per-turn cap of 2');
    assert.equal(practice([rollEntry()], { skillPts: 3, skillTurnCap: 10 }).practice, 3);
    assert.equal(practice([rollEntry({ tier: 'Critical Success' })], { skillCritPts: 5, skillTurnCap: 10, skillNeedMult: 100 }).practice, 5);
    assert.equal(practice([rollEntry(), rollEntry(), rollEntry()], { skillTurnCap: 3, skillNeedMult: 100 }).practice, 3);
    assert.equal(practice([rollEntry()], { skillPts: 0 }).practice, 0);
    assert.equal(practice([rollEntry()], { skillNeedMult: 1 }, { rank: 1, practice: 0 }).rank, 2, 'need 1 per rank: one success is enough');
    assert.equal(skillNeed(3, 10), 30);
    assert.equal(practice([rollEntry({ dc: 3 })], {}).practice, 0, 'easy never trains by default');
    assert.equal(practice([rollEntry({ dc: 3 })], { skillDcBase: 0 }).practice, 1, 'with an offset of 0, easy tasks train a novice');
    assert.equal(skillMinDc(5, 0), 5);
});

const grow = (name, reason = 'training') => ({ key: 'GROWTH', sign: '', args: [name, reason], src: 'llm' });
test('GROWTH rates: percent per reason, quiet time, lifetime ceiling, and 0% switches a reason off', () => {
    const run = (settings, reason = 'training', lvl = 100) => { const s = mk({ foes: [{ name: 'Kael', level: lvl, named: true }], settings }); const r = turn(s, [grow('Kael', reason)], 'Kael trains.'); return { f: s.levels.foes.kael, r }; };
    assert.equal(run({ growTrainingPct: 10 }).f.level, 110);
    assert.equal(run({ growBattlePct: 20 }, 'battle').f.level, 120);
    assert.equal(run({ growPowerUpPct: 50 }, 'power_up').f.level, 150);
    const off = run({ growTrainingPct: 0 });
    assert.equal(off.f.level, 100);
    assert.ok(off.r.rejected.some((x) => x.startsWith('GROWTH_OFF')));
    const s = mk({ foes: [{ name: 'Kael', level: 100, named: true }], settings: { growCooldown: 0, growTrainingPct: 10 } });
    turn(s, [grow('Kael')], 'Kael trains.'); turn(s, [grow('Kael')], 'Kael trains again.');
    assert.equal(s.levels.foes.kael.level, 121, 'no quiet time: it grows on consecutive turns');
    const c = mk({ foes: [{ name: 'Kael', level: 100, named: true }], settings: { growMaxPct: 120, growCooldown: 0, growPowerUpPct: 15 } });
    for (let i = 0; i < 4; i++) turn(c, [grow('Kael', 'power_up')], 'Kael transforms.');
    assert.equal(c.levels.foes.kael.level, 120, 'at most 120% of the level first met at');
});

/* ================= settings are bounded ================= */
test('every new setting has sane defaults and bounds', () => {
    const d = levelCfg(mk());
    assert.deepEqual([d.limiter, d.maxKills, d.decayInFight, d.decayWindow, d.xpMode], [true, 6, true, 20, 'curve']);
    assert.deepEqual(d.decay, [1, 1, 0.75, 0.5, 0.25, 0]);
    assert.deepEqual(d.outcomeMult, { defeated: 1, escaped: 0.15, ongoing: 0, lost: 0 });
    assert.deepEqual(d.partMult, { main: 1, assist: 0.5, bystander: 0 });
    assert.deepEqual([d.activityUnit, d.activitiesPerTurn, d.questMain, d.questSide], [0.005, 2, 0, 0]);
    assert.deepEqual([d.skillPts, d.skillCritPts, d.skillTurnCap, d.skillNeedMult, d.skillDcBase], [1, 2, 2, 4, 3]);
    assert.deepEqual([d.grow.training, d.grow.battle, d.grow.power_up, d.growCooldown, d.growMaxRatio], [0.04, 0.06, 0.15, 15, 2]);
    const x = levelCfg(mk({ settings: { defeatedPct: 1e9, assistPct: -5, activitiesPerTurn: 1e6, skillNeedMult: 0, growMaxPct: 5, growCooldown: -3, questMainPct: 1e9, turnCapPct: 5, decayWindow: 0 } }));
    assert.equal(x.outcomeMult.defeated, 100);
    assert.equal(x.partMult.assist, 0);
    assert.equal(x.activitiesPerTurn, 50);
    assert.equal(x.skillNeedMult, 1);
    assert.equal(x.growMaxRatio, 1);
    assert.equal(x.growCooldown, 0);
    assert.equal(x.questMain, 100);
    assert.equal(x.turnCap, 0.1, 'a turn ceiling below 10% is raised to 10%');
    assert.equal(x.decayWindow, 1);
    assert.equal(levelCfg(mk({ settings: { turnCapPct: 300 } })).turnCap, 3);
    assert.equal(levelCfg(mk({ settings: { limiter: 'no' } })).limiter, true, 'only a real false turns the limiter off');
});

/* ================= guarantees that must hold whatever you choose ================= */
test('FUZZ with the limiter OFF and extreme rates: nobody ever loses a level or XP, level stays 1..999, XP stays below the next level', () => {
    let seed = 2468;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    const names = ['goblin', 'wolf', 'Kael', 'ogre', 'Vael', 'lich', 'rat'];
    for (let run = 0; run < 10; run++) {
        const settings = { limiter: false, maxKills: pick([1, 6, 500]), decayInFight: pick([true, false]), combatMult: pick([0.5, 10]), gapMax: pick([1, 50]), gapPower: pick([0, 3]), pace: pick([1, 8]), defeatedPct: pick([50, 5000]), partyShare: pick([0, 1]), xpMode: pick(['curve', 'table']), xpTable: pick([null, xpTableDefault().map((v) => Math.round(v * 100 * 3))]), questMainPct: pick([0, 300]), activityCap: pick([0, 0.2]) };
        const s = mk({ you: pick([1, 30, 400]), turn: 0, settings, party: [{ name: 'Diana', level: pick([1, 60]) }] });
        let prev = [s.levels.player.level, s.levels.player.totalXp, s.levels.party.diana.level, s.levels.party.diana.totalXp];
        for (let i = 0; i < 150; i++) {
            const markers = [];
            for (let k = Math.floor(rnd() * 3); k > 0; k--) { const foe = pick(names); markers.push(enc(foe, { count: 1 + Math.floor(rnd() * 200), rank: pick(['weak', 'trained', 'elite', 'epic']), role: pick(['minion', 'standard', 'boss']), outcome: pick(['defeated', 'defeated', 'escaped', 'ongoing', 'lost']), part: pick(['main', 'assist', 'bystander']), named: /^[A-Z]/.test(foe) })); }
            if (rnd() < 0.2) markers.push(act(pick(['labor', 'craft']), `job ${Math.floor(rnd() * 4)}`));
            if (rnd() < 0.05) markers.push(quest(pick(['active', 'completed']), `Quest ${Math.floor(rnd() * 3)}`, pick(['main', 'side'])));
            turn(s, markers, `${names.join(' ')} Diana ${pick(['killed', 'dies', 'fell', 'glared'])}.`);
            const L = s.levels;
            const now = [L.player.level, L.player.totalXp, L.party.diana.level, L.party.diana.totalXp];
            assert.ok(now.every((v, j) => v >= prev[j]), `something went down at run ${run} turn ${i}: ${prev} -> ${now}`);
            for (const e of [L.player, L.party.diana]) { assert.ok(e.level >= 1 && e.level <= LEVEL_MAX); assert.ok(e.xp >= 0 && (e.level >= LEVEL_MAX || e.xp < needXp(e.level)), `xp out of range at run ${run} turn ${i}`); }
            assert.ok(L.fight === null || (L.fight.level >= 1 && L.fight.level <= LEVEL_MAX));
            prev = now;
        }
    }
});

test('the whole thing is deterministic: the same story gives the same state with the same settings', () => {
    const run = () => {
        const s = mk({ you: 25, foes: [{ name: 'goblin', level: 25 }], party: [{ name: 'Diana', level: 25 }], settings: { limiter: false, maxKills: 500, decayInFight: false, xpMode: 'table', xpTable: xpTableDefault().map((v) => Math.round(v * 130)) } });
        for (let i = 0; i < 40; i++) turn(s, i % 3 === 0 ? [enc('goblin', { count: 5, outcome: 'ongoing' })] : [enc('goblin', { count: 1 + (i % 4) })], `Diana and you cut down the goblin; the goblin dies. ${i}`);
        return JSON.stringify([s.levels, s.inventory]);
    };
    assert.equal(run(), run());
});
