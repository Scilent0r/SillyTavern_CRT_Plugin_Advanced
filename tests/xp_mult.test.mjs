import test from 'node:test';
import assert from 'node:assert/strict';
import { vst } from './load.mjs';

const {
    emptyState, applyTurn, gapFactor, payoutCurve, levelCfg, matchupTable, levelsBody, needXp, baseXp, cumXp, getSettings, LEVEL_PRESETS, LEVEL_MAX,
} = vst;

const nk = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim().replace(/\s+/g, '_');
const mk = ({ you = 35, foes = [], party = [], settings = null, turn = 5 } = {}) => {
    const s = emptyState();
    s.settings.modules.levels = true;
    if (settings) s.settings.levels = settings;
    s.turn = turn;
    Object.assign(s.levels.player, { level: you, xp: 0, totalXp: cumXp(you) });
    for (const f of foes) s.levels.foes[nk(f.name)] = { name: f.name, named: !!f.named, rank: 'trained', level: f.level, engineLevel: f.level, manual: false, unseen: false, firstTurn: 1, lastTurn: turn, defeated: false, defeatTurn: null, escTurn: null, kills: 0, live: 0, liveTurn: null };
    for (const m of party) s.levels.party[nk(m.name)] = { name: m.name, level: m.level, engineLevel: m.level, rank: 'x', xp: 0, totalXp: cumXp(m.level), joinedTurn: 1, lastTurn: turn, ups: [], away: false };
    return s;
};
const enc = (foe, { count = 1, rank = 'trained', role = 'standard', outcome = 'defeated', part = 'main', named = false } = {}) =>
    ({ key: 'ENCOUNTER', sign: '', args: [foe, String(count), rank, role, outcome, part, named ? '1' : '0'], src: 'llm' });
const act = (kind, what) => ({ key: 'ACTIVITY', sign: '', args: [kind, what], src: 'llm' });
let mes = 900;
const turn = (s, markers, narrative, extra = {}) =>
    applyTurn(s, { markers }, { mesId: mes++, userName: 'Hero', narrative, recent: [], levelEdits: {}, levelCodex: {}, ...extra });
const gain = (s) => s.levels.player.totalXp - cumXp(s.levels.player.level - (s.levels.player.ups.at(-1) ? 1 : 0)); // not used for level-ups
const KILL = (n) => `You cut down the ${n}; the ${n} dies.`;
const paid = (settings, { you = 35, foe = 35, role = 'standard', named = false, name = 'ogre' } = {}) => {
    const s = mk({ you, foes: [{ name, level: foe, named }], settings });
    turn(s, [enc(name, { role, named })], KILL(name));
    return s.levels.player.totalXp - cumXp(you);
};

/* ================= YOUR REQUIREMENT: the greater the level difference, the higher the payout ================= */
test('gapFactor never goes DOWN as a foe gets stronger (all levels, all steepness values), and rises until the chosen maximum', () => {
    for (const P of [1, 10, 35, 100, 400]) for (const power of [0, 0.8, 1.2, 1.6, 2]) for (const max of [2, 10, 50]) {
        let prev = gapFactor(P, P, power, max);
        assert.equal(prev, 1);
        for (let E = P; E <= 999; E++) {
            const g = gapFactor(E, P, power, max);
            assert.ok(g >= prev - 1e-12, `P${P} power${power} max${max}: dropped at E${E}`);
            assert.ok(g <= max + 1e-12);
            prev = g;
        }
    }
    // strictly rising until the maximum is reached (default steepness)
    let last = 0; let hitCap = false;
    for (let E = 35; E <= 999; E++) { const g = gapFactor(E, 35); if (!hitCap) assert.ok(g > last || g === 10, `stalled early at E${E}`); if (g === 10) hitCap = true; last = g; }
    assert.ok(hitCap, 'the default maximum is reachable');
});

test('AT YOUR Lv 35: a stronger foe pays more at every step up (equal < 1.5x < 2x < 3x), a weaker foe pays less', () => {
    const rows = payoutCurve(35, levelCfg(mk()));
    const byK = Object.fromEntries(rows.map((r) => [r.foeLevel, r]));
    const xp = rows.map((r) => r.xp);
    // rows are foe = 0.5x, 1x, 1.5x, 2x, 3x, 5x, 10x of the player's level
    assert.ok(xp[0] < xp[1], 'a weaker foe pays less than an equal one');
    assert.ok(xp[1] < xp[2] && xp[2] < xp[3] && xp[3] < xp[4], `pays more with every step up: ${xp.slice(0, 5)}`);
    assert.ok(xp[5] >= xp[4] && xp[6] >= xp[5], 'and never less beyond that');
    assert.equal(byK[35].xp, Math.round(baseXp(35)), 'an equal-level foe pays one standard fight');
    // the old behaviour (bonus stopped at x3) paid the same for a 2.6x foe and a 15x foe; now they differ until the per-fight ceiling
    const old = payoutCurve(35, { ...levelCfg(mk()), gapMax: 3, encounterCap: 0.5 });
    assert.equal(old[5].xp, old[6].xp, 'old settings: flat');
    const open = payoutCurve(35, { ...levelCfg(mk()), encounterCap: 1 });
    assert.ok(open[4].xp < open[5].xp, 'with the ceiling opened, a 5x foe pays more than a 3x foe');
});

test('weaker foes ALWAYS pay less than equal ones, whatever you pick (no farming)', () => {
    for (const power of [0, 0.8, 1.2, 1.6, 2]) for (const max of [2, 50]) for (const cm of [0.5, 5]) {
        const cfg = { ...levelCfg(mk()), gapPower: power, gapMax: max, combatMult: cm, encounterCap: 1 };
        const rows = payoutCurve(35, cfg);
        assert.ok(rows[0].xp < rows[1].xp);
        assert.equal(gapFactor(5, 35, power, max), 0, 'a trivial foe pays nothing');
    }
});

/* ================= each knob ================= */
test('steepness 0 = flat: a stronger foe pays no extra; the weaker side is unchanged by steepness and maximum', () => {
    assert.equal(gapFactor(300, 50, 0, 10), 1);
    assert.equal(gapFactor(20, 50, 0, 10), gapFactor(20, 50, 1.6, 50));
    assert.ok(paid({ gapPower: 0 }, { foe: 100 }) === paid({ gapPower: 0 }, { foe: 35 }));
    assert.ok(paid({ gapPower: 2 }, { foe: 100 }) > paid({ gapPower: 0.8 }, { foe: 100 }));
});

test('maximum: a low maximum flattens the bonus, a high one lets it grow', () => {
    const lo = paid({ gapMax: 2, encounterCap: 1 }, { foe: 200 });
    const hi = paid({ gapMax: 20, encounterCap: 1 }, { foe: 200 });
    assert.ok(hi > lo);
    assert.ok(Math.abs(lo - 2 * baseXp(35)) <= 2, 'capped at x2');
});

test('combat multiplier scales COMBAT XP only; pace scales work as well', () => {
    const run = (settings) => {
        const s = mk({ you: 40, foes: [{ name: 'ogre', level: 40 }], settings: { encounterCap: 1, activityCap: 0.2, ...settings } });
        turn(s, [enc('ogre')], KILL('ogre'));
        const fight = s.levels.player.totalXp - cumXp(40);
        const s2 = mk({ you: 40, settings: { activityCap: 0.2, ...settings } });
        turn(s2, [act('labor', 'hauls stone')], 'You haul stone all day.');
        return { fight, work: s2.levels.player.totalXp - cumXp(40) };
    };
    const base = run({}); const cm = run({ combatMult: 3 }); const pace = run({ pace: 3 });
    assert.ok(Math.abs(cm.fight - 3 * base.fight) <= 2);
    assert.equal(cm.work, base.work, 'work XP ignores the combat multiplier');
    assert.ok(Math.abs(pace.fight - 3 * base.fight) <= 2);
    assert.ok(pace.work > base.work, 'pace scales work too');
});

test('role multipliers are pickable (minion / elite / boss), and unnamed foes still cannot be elite or boss', () => {
    const o = { encounterCap: 1 };
    const boss5 = paid({ ...o }, { role: 'boss', named: true, name: 'Gorlak' });
    const boss3 = paid({ ...o, bossMult: 3 }, { role: 'boss', named: true, name: 'Gorlak' });
    assert.ok(Math.abs(boss3 / boss5 - 0.6) < 0.01);
    const el4 = paid({ ...o, eliteMult: 4 }, { role: 'elite', named: true, name: 'Gorlak' });
    const el25 = paid({ ...o }, { role: 'elite', named: true, name: 'Gorlak' });
    assert.ok(Math.abs(el4 / el25 - 4 / 2.5) < 0.01);
    const m5 = paid({ ...o, minionMult: 0.5 }, { role: 'minion' });
    const m25 = paid({ ...o }, { role: 'minion' });
    assert.ok(Math.abs(m5 / m25 - 2) < 0.02);
    assert.equal(paid({ ...o, bossMult: 20 }, { role: 'boss' }), paid({ ...o }, { role: 'standard' }), 'an unnamed foe is never a boss, whatever the multiplier');
});

test('the per-fight ceiling is pickable; the turn ceiling is 10% above it (max 100%); still ONE level-up per turn', () => {
    assert.equal(levelCfg(mk({ settings: { encounterCap: 0.5 } })).turnCap, 0.6);
    assert.equal(levelCfg(mk({ settings: { encounterCap: 1 } })).turnCap, 1);
    assert.equal(levelCfg(mk({ settings: { encounterCap: 0.1 } })).turnCap, 0.2);
    const boss = (settings) => { const s = mk({ you: 35, settings }); turn(s, [enc('Azathor', { rank: 'mythic', role: 'boss', named: true })], KILL('Azathor')); return s; };
    const small = boss({ encounterCap: 0.25 });
    assert.ok(small.levels.player.xp <= Math.floor(needXp(35) * 0.25));
    assert.equal(small.levels.player.level, 35);
    const whole = boss({ encounterCap: 1 });
    assert.equal(whole.levels.player.level, 36, 'a whole level in one fight');
    // two such bosses in ONE turn: still just one level-up, and the leftover is below the next level
    const s = mk({ you: 35, settings: { encounterCap: 1, combatMult: 10 } });
    turn(s, [enc('Azathor', { rank: 'mythic', role: 'boss', named: true }), enc('Mordan', { rank: 'mythic', role: 'boss', named: true })], 'You cut down Azathor and Mordan; Azathor dies; Mordan dies.');
    assert.equal(s.levels.player.level, 36);
    assert.ok(s.levels.player.xp < needXp(36));
});

test('allies use the same settings at THEIR level (share of yours when levels are equal)', () => {
    for (const settings of [{ encounterCap: 1 }, { encounterCap: 1, gapMax: 2, gapPower: 0.8 }, { encounterCap: 1, combatMult: 2, bossMult: 3 }]) {
        const s = mk({ you: 30, foes: [{ name: 'ogre', level: 60 }], party: [{ name: 'Diana', level: 30 }], settings });
        turn(s, [enc('ogre')], 'Diana and you cut down the ogre; the ogre dies.');
        const me = s.levels.player.totalXp - cumXp(30);
        const d = s.levels.party.diana.totalXp - cumXp(30);
        assert.ok(me > 0 && Math.abs(d - 0.6 * me) <= 1, JSON.stringify(settings));
    }
});

/* ================= the preview is the engine ================= */
test('the dialog\'s payout table equals what the engine really pays, for default and for custom settings', () => {
    // the last case makes the MAXIMUM bind well below the per-fight ceiling, so a preview that ignored it would differ
    for (const settings of [null, { combatMult: 2, gapPower: 1.6, gapMax: 20, encounterCap: 1, pace: 2 }, { combatMult: 0.5, gapPower: 0, gapMax: 2, encounterCap: 0.25 }, { combatMult: 0.5, gapPower: 1.6, gapMax: 2, encounterCap: 1 }]) {
        const base = mk({ you: 35, settings });
        const rows = payoutCurve(35, levelCfg(base));
        for (const r of rows) {
            if (r.foeLevel === 35) continue;
            const s = mk({ you: 35, foes: [{ name: 'ogre', level: r.foeLevel }], settings });
            turn(s, [enc('ogre')], KILL('ogre'));
            const got = s.levels.player.level > 35 ? needXp(35) + s.levels.player.xp : s.levels.player.totalXp - cumXp(35);
            assert.equal(got, r.xp, `foe Lv ${r.foeLevel} with ${JSON.stringify(settings)}`);
        }
    }
});

test('the simulator\'s XP preview follows the chosen settings', () => {
    const base = matchupTable(mk({ you: 35 }), { foeLevel: 70 }).rows[0].xp.one;
    const doubled = matchupTable(mk({ you: 35, settings: { combatMult: 2, encounterCap: 1 } }), { foeLevel: 70 }).rows[0].xp.one;
    assert.ok(Math.abs(doubled - 2 * base) <= 2);
    const flat = matchupTable(mk({ you: 35, settings: { gapPower: 0 } }), { foeLevel: 70 }).rows[0].xp.one;
    assert.equal(flat, Math.round(baseXp(35)));
});

/* ================= settings plumbing ================= */
test('levelCfg: new keys are bounded and follow built-in < global < chat', () => {
    const c = levelCfg(mk({ settings: { combatMult: 99, gapPower: -4, gapMax: 1e6, encounterCap: 7, minionMult: 5, eliteMult: 0, bossMult: 999 } }));
    assert.equal(c.combatMult, 10);
    assert.equal(c.gapPower, 0);
    assert.equal(c.gapMax, 50);
    assert.equal(c.encounterCap, 1);
    assert.equal(c.roleMult.minion, 1);
    assert.equal(c.roleMult.elite, 1);
    assert.equal(c.roleMult.boss, 25);
    assert.equal(c.roleMult.standard, 1);
    const g = getSettings(); const old = g.levelDefaults;
    try {
        g.levelDefaults = { combatMult: 2, gapPower: 1.6, gapMax: 20 };
        const c2 = levelCfg(mk());
        assert.deepEqual([c2.combatMult, c2.gapPower, c2.gapMax], [2, 1.6, 20]);
        const c3 = levelCfg(mk({ settings: { combatMult: 3 } }));
        assert.deepEqual([c3.combatMult, c3.gapPower], [3, 1.6], 'chat wins for what it set; global fills the rest');
    } finally { getSettings().levelDefaults = old; }
});

test('presets: every preset is within bounds, the default preset equals the built-in defaults, bold pays more than slow', () => {
    const strip = (p) => Object.fromEntries(Object.entries(p).filter(([k]) => k !== 'label'));
    const def = levelCfg(mk());
    for (const [name, p] of Object.entries(LEVEL_PRESETS)) {
        const c = levelCfg(mk({ settings: strip(p) }));
        for (const k of ['combatMult', 'gapPower', 'gapMax', 'encounterCap', 'activityCap']) if (k in p) assert.equal(c[k], p[k], `${name}.${k} survives the bounds`);
        if ('minionMult' in p) { assert.equal(c.roleMult.minion, p.minionMult); assert.equal(c.roleMult.elite, p.eliteMult); assert.equal(c.roleMult.boss, p.bossMult); }
        if ('limiter' in p) { assert.equal(c.limiter, p.limiter); assert.equal(c.maxKills, p.maxKills); assert.equal(c.decayInFight, p.decayInFight); }
    }
    const combat = levelCfg(mk({ settings: strip(LEVEL_PRESETS.combat) }));
    for (const k of ['combatMult', 'gapPower', 'gapMax', 'encounterCap', 'activityCap']) assert.equal(combat[k], def[k], `the default preset matches the built-in ${k}`);
    assert.ok(paid(strip(LEVEL_PRESETS.bold), { foe: 100 }) > paid(strip(LEVEL_PRESETS.slow), { foe: 100 }));
    assert.equal(levelCfg(mk({ settings: strip(LEVEL_PRESETS.balanced) })).activityCap, 0.15);
});

test('UI: the combat multiplier shows next to the pace when it is not x1, and the Combat XP button is in the editable view only', () => {
    const s = mk({ settings: { combatMult: 1.5 } });
    assert.match(levelsBody(s, true), /pace ×1 · combat ×1\.5/);
    assert.match(levelsBody(s, true), /data-act="lvl-xp"/);
    assert.ok(!/combat ×/.test(levelsBody(mk(), true)));
    assert.ok(!/data-act="lvl-xp"/.test(levelsBody(s, false)));
});

/* ================= fuzz: whatever the multipliers, the guarantees hold ================= */
test('FUZZ with random multipliers (incl. extreme ones): nobody ever loses level or XP, at most one level-up per turn, XP stays below the next level', () => {
    let seed = 424242;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    const names = ['goblin', 'wolf', 'Kael', 'ogre', 'Vael', 'lich', 'rat', 'Lord Mor'];
    for (let run = 0; run < 12; run++) {
        const settings = { pace: pick([0.5, 1, 4]), combatMult: pick([0.5, 1, 5, 10]), gapPower: pick([0, 1.2, 3]), gapMax: pick([1, 10, 50]), encounterCap: pick([0.1, 0.5, 1]), minionMult: pick([0, 1]), eliteMult: pick([1, 10]), bossMult: pick([1, 25]), partyShare: pick([0, 0.6, 1]), activityCap: pick([0, 0.2]) };
        const s = mk({ you: pick([1, 20, 200]), turn: 0, settings, party: [{ name: 'Diana', level: pick([1, 50]) }, { name: 'Tim', level: 10 }] });
        let prev = JSON.stringify([s.levels.player.level, s.levels.player.totalXp, s.levels.party.diana.level, s.levels.party.diana.totalXp, s.levels.party.tim.level, s.levels.party.tim.totalXp]);
        for (let i = 0; i < 250; i++) {
            const markers = [];
            for (let k = Math.floor(rnd() * 4); k > 0; k--) {
                const foe = pick(names);
                markers.push(enc(foe, { count: 1 + Math.floor(rnd() * 8), rank: pick(['weak', 'trained', 'elite', 'epic', 'mythic']), role: pick(['minion', 'standard', 'elite', 'boss']), outcome: pick(['defeated', 'defeated', 'escaped', 'ongoing', 'lost']), part: pick(['main', 'assist', 'bystander']), named: /^[A-Z]/.test(foe) }));
            }
            if (rnd() < 0.3) markers.push(act(pick(['labor', 'craft', 'study']), `job ${Math.floor(rnd() * 5)}`));
            const lvBefore = s.levels.player.level; const dBefore = s.levels.party.diana.level; const tBefore = s.levels.party.tim.level;
            turn(s, markers, `${names.join(' ')} Diana Tim ${pick(['killed', 'dies', 'fell', 'glared'])}.`);
            const L = s.levels;
            assert.ok(L.player.level - lvBefore >= 0 && L.player.level - lvBefore <= 1, `player jumped at run ${run} turn ${i}`);
            assert.ok(L.party.diana.level - dBefore <= 1 && L.party.tim.level - tBefore <= 1, 'an ally jumped');
            for (const e of [L.player, L.party.diana, L.party.tim]) { assert.ok(e.xp >= 0 && (e.level >= LEVEL_MAX || e.xp < needXp(e.level)), `xp out of range at run ${run} turn ${i}`); assert.ok(e.level >= 1 && e.level <= LEVEL_MAX); }
            const now = JSON.stringify([L.player.level, L.player.totalXp, L.party.diana.level, L.party.diana.totalXp, L.party.tim.level, L.party.tim.totalXp]);
            const a = JSON.parse(prev); const b = JSON.parse(now);
            assert.ok(b.every((v, idx) => v >= a[idx]), `something went down at run ${run} turn ${i}: ${prev} -> ${now}`);
            prev = now;
        }
    }
});
