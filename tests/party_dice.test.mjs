import test from 'node:test';
import assert from 'node:assert/strict';
import { vst } from './load.mjs';

const {
    emptyState, applyTurn, applyLevels, applyLevelEdit, resolveRoll, combatMatchup, levelShift, engagedFoes, sideOdds,
    matchupTable, lvlNote, levelsBody, diceCard, normalizePreflight, buildPreflightPrompt, buildInjection, buildLedger,
    levelsRegressed, rollParts, needXp, cumXp, bandLevel, findFoe, partyKey, PARTY_MAX,
    getState, putState, commitEntry, restoreBefore, rebuildFrom, saveMutation, msgHash,
} = vst;

/* ---------- helpers ---------- */
const nk = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim().replace(/\s+/g, '_');
const mk = ({ you = 35, foes = [], party = [], turn = 5 } = {}) => {
    const s = emptyState();
    s.settings.modules.levels = true;
    s.turn = turn;
    Object.assign(s.levels.player, { level: you, xp: 0, totalXp: cumXp(you) });
    for (const f of foes) {
        s.levels.foes[nk(f.name)] = { name: f.name, named: !!f.named, rank: 'trained', level: f.level, engineLevel: f.level, manual: false, unseen: false, firstTurn: 1, lastTurn: turn, defeated: false, defeatTurn: null, escTurn: null, kills: 0, live: f.live ?? 0, liveTurn: f.live ? turn : null };
    }
    for (const m of party) {
        s.levels.party[nk(m.name)] = { name: m.name, level: m.level, engineLevel: m.level, rank: 'x', xp: m.xp ?? 0, totalXp: cumXp(m.level) + (m.xp ?? 0), joinedTurn: 1, lastTurn: turn, ups: [] };
    }
    return s;
};
const enc = (foe, { count = 1, rank = 'weak', role = 'standard', outcome = 'defeated', part = 'main', named = false } = {}) =>
    ({ key: 'ENCOUNTER', sign: '', args: [foe, String(count), rank, role, outcome, part, named ? '1' : '0'], src: 'llm' });
const party = (name, action = 'joined', rank = 'trained') => ({ key: 'PARTY', sign: '', args: [name, action, rank], src: 'llm' });
let mes = 100;
const turn = (s, markers, narrative, extra = {}) =>
    applyTurn(s, { markers }, { mesId: mes++, userName: 'Hero', narrative, recent: [], levelEdits: {}, levelCodex: {}, ...extra });
const roll = (s, o) => resolveRoll(s, { dc: 8, domain: 'combat', player: true, ...o });
const KILL_WOLF = 'You and your allies cut down the wolf; the wolf dies.';

/* ================= levelShift ================= */
test('levelShift: symmetric, clamped to ±6, 0 at equal levels', () => {
    assert.equal(levelShift(50, 50), 0);
    assert.equal(levelShift(35, 18), -2);
    assert.equal(levelShift(35, 100), 4);
    assert.equal(levelShift(35, 300), 6);
    assert.equal(levelShift(300, 35), -6);
    assert.equal(levelShift(1, 999), 6);
});

/* ================= YOUR SCENARIO: Lv 35 hero vs Lv 16 goblin ================= */
test('SCENARIO: Lv35 vs Lv16 goblin -> automatic success for you, whatever the roll or the difficulty', () => {
    const s = mk({ foes: [{ name: 'goblin', level: 16 }] });
    for (const dc of [3, 8, 13, 18]) {
        for (const r of [1, 2, 10, 19]) {
            const x = roll(s, { roll: r, dc, target: 'goblin' });
            assert.equal(x.lvl.auto, 'win');
            assert.equal(x.tier, 'Success', `roll ${r} dc ${dc}`);
            assert.ok(x.delta >= 0 && x.delta <= 7);
        }
        assert.equal(roll(s, { roll: 20, dc, target: 'goblin' }).tier, 'Critical Success');
    }
});

test('SCENARIO: the goblin attacking Lv35 automatically FAILS (benefits you), even on a natural 20', () => {
    const s = mk({ foes: [{ name: 'goblin', level: 16 }] });
    for (const r of [1, 10, 20]) {
        const x = resolveRoll(s, { roll: r, dc: 3, domain: 'combat', player: false, who: 'goblin', target: '' });
        assert.equal(x.lvl.auto, 'fail');
        assert.equal(x.tier, 'Failure');
        assert.ok(x.delta <= -4 && x.delta >= -7);
    }
});

test('the 50% boundary: Lv35 auto-wins vs Lv17 (below 17.5) but not vs Lv18', () => {
    const s = mk({ foes: [{ name: 'a', level: 17 }, { name: 'b', level: 18 }] });
    assert.equal(roll(s, { roll: 5, target: 'a' }).lvl.auto, 'win');
    const b = roll(s, { roll: 5, target: 'b' });
    assert.equal(b.lvl.auto, null);
    assert.equal(b.lvlMod, -2);
    assert.equal(b.need, 6); // 8 - 2
});

/* ================= never on the foe's behalf ================= */
test('NO AUTO-LOSS for you: Lv35 vs Lv300 is hard (+6, capped by the 2..18 range) but never automatic', () => {
    const s = mk({ foes: [{ name: 'Vael', level: 300 }] });
    for (const dc of [3, 8, 13, 18]) {
        const x = roll(s, { roll: 20, dc, target: 'Vael' });
        assert.equal(x.lvl.auto, null);
        assert.ok(x.need <= 18);
        assert.equal(x.tier, 'Critical Success'); // a natural 20 still works
    }
    const mid = roll(s, { roll: 13, dc: 8, target: 'Vael' });
    assert.equal(mid.need, 14);
    assert.equal(mid.tier, 'Near Miss');
});

test('NO AUTO-WIN for the foe: Lv300 foe vs Lv35 you gets at most -3 and a normal roll', () => {
    const s = mk({ foes: [{ name: 'Vael', level: 300 }] });
    const x = resolveRoll(s, { roll: 2, dc: 13, domain: 'combat', player: false, who: 'Vael', target: '' });
    assert.equal(x.lvl.auto, null);
    assert.equal(x.lvl.lvlShift, -6);
    assert.equal(x.lvl.shift, -3);
    assert.equal(x.need, 10);
    assert.ok(x.tier !== 'Success' && x.tier !== 'Critical Success', 'a low roll still fails for the foe');
    for (let r = 2; r <= 19; r++) assert.ok(resolveRoll(s, { roll: r, dc: 18, domain: 'combat', player: false, who: 'Vael', target: '' }).lvl.auto === null);
});

test('no foe can ever get an automatic success: sweep every level pair', () => {
    for (const E of [1, 5, 20, 100, 400, 999]) for (const P of [1, 10, 35, 200, 999]) {
        const s = mk({ you: P, foes: [{ name: 'foe', level: E }] });
        const x = resolveRoll(s, { roll: 1, dc: 18, domain: 'combat', player: false, who: 'foe', target: '' });
        assert.notEqual(x.lvl?.auto, 'win', `foe ${E} vs ${P}`);
        assert.ok(x.lvl.shift >= -3, `foe ease capped: ${E} vs ${P}`);
        const mine = roll(s, { roll: 20, dc: 18, target: 'foe' });
        assert.notEqual(mine.lvl?.auto, 'fail', `you ${P} vs ${E}`);
    }
});

/* ================= scoping ================= */
test('level matchup only applies to combat checks, and only when the module is on', () => {
    const s = mk({ foes: [{ name: 'goblin', level: 16 }] });
    assert.equal(roll(s, { roll: 5, target: 'goblin', domain: 'social' }).lvl, null);
    assert.equal(roll(s, { roll: 5, target: 'goblin', domain: 'stealth' }).lvlMod, 0);
    s.settings.modules.levels = false;
    const off = roll(s, { roll: 5, target: 'goblin' });
    assert.equal(off.lvl, null);
    assert.equal(off.need, 8);
});

test('unknown foe without a rank: no level effect; with the judge\'s rank: estimated, and it matches the later registered level', () => {
    const s = mk();
    assert.equal(roll(s, { roll: 5, target: 'Gorlak' }).lvl, null);
    const est = roll(s, { roll: 5, target: 'Gorlak', targetRank: 'veteran' });
    assert.equal(est.lvl.opp.est, true);
    assert.ok(est.lvl.opp.level >= 31 && est.lvl.opp.level <= 55);
    turn(s, [enc('Gorlak', { rank: 'veteran', named: true, outcome: 'ongoing' })], 'Gorlak charges at you.');
    assert.equal(s.levels.foes.gorlak.level, est.lvl.opp.level, 'first-contact estimate == frozen level');
});

test('no matchup between the same side (you vs an ally), or when an NPC actor\'s level is unknown', () => {
    const s = mk({ party: [{ name: 'Diana', level: 140 }] });
    assert.equal(roll(s, { roll: 5, target: 'Diana' }).lvl, null);
    assert.equal(resolveRoll(s, { roll: 5, dc: 8, domain: 'combat', player: false, who: 'Stranger', target: '' }).lvl, null);
});

test('findFoe: exact, plural kind and a shared word', () => {
    const s = mk({ foes: [{ name: 'goblin', level: 16 }, { name: 'Ogre Chief', level: 60 }] });
    assert.equal(findFoe(s, 'goblins').level, 16);
    assert.equal(findFoe(s, 'the ogre').level, 60);
    assert.equal(findFoe(s, 'dragon'), null);
});

/* ================= party in the dice ================= */
test('ALLIES ease your roll (-1 each, max -3); weak allies do not count', () => {
    const base = mk({ foes: [{ name: 'orc', level: 50, live: 1 }] });
    const alone = roll(base, { roll: 5, target: 'orc' });
    assert.equal(alone.lvl.lvlShift, 1);
    assert.equal(alone.lvl.support, 0);
    const two = mk({ foes: [{ name: 'orc', level: 50, live: 1 }], party: [{ name: 'Diana', level: 40 }, { name: 'Heather', level: 30 }] });
    const x = roll(two, { roll: 5, target: 'orc' });
    assert.equal(x.lvl.support, -2);
    assert.equal(x.lvlMod, -1);
    assert.deepEqual(x.lvl.allies.sort(), ['Diana', 'Heather']);
    const weak = mk({ foes: [{ name: 'orc', level: 50, live: 1 }], party: [{ name: 'Heather', level: 10 }] });
    assert.equal(roll(weak, { roll: 5, target: 'orc' }).lvl.support, 0);
    const many = mk({ foes: [{ name: 'orc', level: 50, live: 1 }], party: ['a', 'b', 'c', 'd', 'e'].map((n) => ({ name: n, level: 40 })) });
    assert.equal(roll(many, { roll: 5, target: 'orc' }).lvl.support, -3);
});

test('OUTNUMBERED: more non-trivial foes than fighters hardens the roll (+1 each, max +3); trivial foes are not pressure', () => {
    const alone = mk({ foes: [{ name: 'orc', level: 50, live: 3 }] });
    const a = roll(alone, { roll: 5, target: 'orc' });
    assert.equal(a.lvl.outnumber, 2);
    assert.equal(a.lvlMod, 1 + 2);
    const withHelp = mk({ foes: [{ name: 'orc', level: 50, live: 3 }], party: [{ name: 'Diana', level: 40 }, { name: 'Heather', level: 30 }] });
    assert.equal(roll(withHelp, { roll: 5, target: 'orc' }).lvl.outnumber, 0);
    const swarm = mk({ foes: [{ name: 'orc', level: 50, live: 6 }] });
    assert.equal(roll(swarm, { roll: 5, target: 'orc' }).lvl.outnumber, 3);
    const trivial = mk({ foes: [{ name: 'orc', level: 50, live: 1 }, { name: 'rat', level: 5, live: 9 }] });
    assert.equal(roll(trivial, { roll: 5, target: 'orc' }).lvl.outnumber, 0, 'rats far below you add no pressure');
});

test('AN ALLY\'S own attack is resolved with their level (auto-win vs a foe far below them, support from you and the others)', () => {
    const s = mk({ you: 35, foes: [{ name: 'goblin', level: 16, live: 1 }, { name: 'orc', level: 50, live: 1 }], party: [{ name: 'Diana', level: 140 }, { name: 'Heather', level: 30 }] });
    const gob = resolveRoll(s, { roll: 1, dc: 18, domain: 'combat', player: false, who: 'Diana', target: 'goblin' });
    assert.equal(gob.lvl.auto, 'win');
    assert.equal(gob.tier, 'Success');
    const orc = resolveRoll(s, { roll: 5, dc: 8, domain: 'combat', player: false, who: 'Heather', target: 'orc' });
    assert.equal(orc.lvl.friendActs, true);
    assert.equal(orc.lvl.auto, null);
    assert.ok(orc.lvl.allies.includes('you') && orc.lvl.allies.includes('Diana'));
});

test('a foe attacking an ally uses the ally\'s level (and cannot hurt one far above it)', () => {
    const s = mk({ foes: [{ name: 'goblin', level: 16 }, { name: 'orc', level: 50 }], party: [{ name: 'Diana', level: 140 }] });
    assert.equal(resolveRoll(s, { roll: 20, dc: 3, domain: 'combat', player: false, who: 'goblin', target: 'Diana' }).lvl.auto, 'fail');
    const orc = resolveRoll(s, { roll: 5, dc: 8, domain: 'combat', player: false, who: 'orc', target: 'Diana' });
    assert.equal(orc.lvl.auto, 'fail'); // 50 < 70
});

/* ================= narrator ================= */
test('lvlNote: words only, no numbers; empty for ordinary matchups', () => {
    const s = mk({ foes: [{ name: 'goblin', level: 16 }, { name: 'Vael', level: 300 }, { name: 'orc', level: 40 }] });
    const win = lvlNote(roll(s, { roll: 5, target: 'goblin' }));
    assert.match(win, /Effortless/);
    assert.ok(!/\d/.test(win));
    assert.match(lvlNote(roll(s, { roll: 5, target: 'Vael' })), /hard-won/);
    assert.match(lvlNote(resolveRoll(s, { roll: 5, dc: 8, domain: 'combat', player: false, who: 'goblin', target: '' })), /cannot work/i);
    assert.match(lvlNote(resolveRoll(s, { roll: 5, dc: 8, domain: 'combat', player: false, who: 'Vael', target: '' })), /never kills outright/);
    assert.equal(lvlNote(roll(s, { roll: 5, target: 'orc' })), '');
    assert.equal(lvlNote({}), '');
});

test('buildInjection: effortless / cannot-work notes, the no-instant-death rule, and the allies rule only with a party', () => {
    const s = mk({ foes: [{ name: 'goblin', level: 16 }] });
    const c = { id: 'c0', kind: 'player', who: 'Hero', action: 'slit its throat', risk: 'it screams', dc: 8, domain: 'combat', target: 'goblin', roll: 3, ...roll(s, { roll: 3, target: 'goblin' }) };
    const text = buildInjection(s, 'Hero', { key: 'k', checks: [c] });
    assert.match(text, /Effortless/);
    assert.match(text, /never kills or removes Hero outright/);
    assert.ok(!/Party members are fighters too/.test(text));
    const s2 = mk({ foes: [{ name: 'goblin', level: 16 }], party: [{ name: 'Diana', level: 140 }] });
    assert.match(buildInjection(s2, 'Hero', null), /Party members are fighters too/);
    const off = mk({ party: [{ name: 'Diana', level: 140 }] }); off.settings.modules.levels = false;
    const t = buildInjection(off, 'Hero', null);
    assert.ok(!/never kills or removes Hero/.test(t) && !/Party members are fighters/.test(t));
});

test('ledger: narrator sees Party + Battle lines; the extractor sees ranks only', () => {
    const s = mk({ foes: [{ name: 'goblin', level: 16, live: 3 }], party: [{ name: 'Diana', level: 140 }] });
    s.levels.party.diana.rank = 'epic';
    const n = buildLedger(s);
    assert.match(n, /Party \(they fight beside you\): Diana — Lv 140 epic/);
    assert.match(n, /fighting now ×3/);
    assert.match(n, /Battle now: your side vs 3 foes — /);
    const e = buildLedger(s, { forExtractor: true });
    assert.match(e, /Party: Diana \(epic\)/);
    assert.ok(!/Lv \d/.test(e));
});

/* ================= judge ================= */
test('judge: target_rank / actor_rank are normalized; the actor rank is dropped for the player', () => {
    const out = normalizePreflight({ checks: [
        { who: 'player', action: 'stab goblin', risk: 'it fights back', difficulty: 'moderate', domain: 'combat', target: 'goblin', target_rank: 'Weak', actor_rank: 'elite' },
        { who: 'Kael', action: 'attacks you', risk: 'miss', difficulty: 'hard', domain: 'combat', target: '', target_rank: 'unknown', actor_rank: 'elite' },
    ] }, 'Hero');
    assert.equal(out[0].targetRank, 'weak');
    assert.equal(out[0].actorRank, '');
    assert.equal(out[1].actorRank, 'elite');
    assert.equal(out[1].targetRank, '');
});

test('judge prompt asks for ranks only when the level system is on', () => {
    const on = buildPreflightPrompt({ s: mk(), userName: 'Hero', userMsg: 'I attack', prevReplies: [] });
    assert.match(on.user, /target_rank/);
    const s = mk(); s.settings.modules.levels = false;
    assert.ok(!/target_rank/.test(buildPreflightPrompt({ s, userName: 'Hero', userMsg: 'I attack', prevReplies: [] }).user));
});

/* ================= dice log + card ================= */
test('applyTurn logs the matchup with the roll, and the dice card explains it', () => {
    const s = mk({ foes: [{ name: 'goblin', level: 16 }] });
    const r = roll(s, { roll: 3, target: 'goblin' });
    const check = { id: 'c0', kind: 'player', who: 'Hero', action: 'slit its throat', risk: 'it screams', dc: 8, difficulty: 'moderate', domain: 'combat', target: 'goblin', roll: 3, ...r };
    turn(s, [], 'You slit the goblin\'s throat.', { resolved: { key: 'k1', gen: 0, checks: [check] } });
    const e = s.dndLog.at(-1);
    assert.equal(e.lvl.auto, 'win');
    assert.equal(e.tier, 'Success');
    const html = diceCard(e);
    assert.match(html, /Auto/);
    assert.match(html, /automatic/);
    assert.match(html, /Lv 35/);
    // an ordinary matchup lists the gap, allies and outnumbering
    const s2 = mk({ foes: [{ name: 'orc', level: 50, live: 3 }], party: [{ name: 'Diana', level: 40 }] });
    const r2 = roll(s2, { roll: 9, target: 'orc' });
    const html2 = diceCard({ turn: 1, actor: 'Hero', action: 'x', rollSource: 'user', used: true, dc: 8, difficulty: 'moderate', domain: 'combat', target: 'orc', roll: 9, ...r2 });
    assert.match(html2, /level gap/);
    assert.match(html2, /Diana/);
    assert.match(html2, /outnumbered/);
});

/* ================= engagement tracking ================= */
test('live foes: ongoing sets them, defeats reduce them, stale ones expire', () => {
    const s = mk({ you: 20, turn: 0 });
    turn(s, [enc('goblin scout', { count: 3, outcome: 'ongoing' })], 'Three goblin scouts rush you.');
    assert.equal(s.levels.foes.goblin_scout.live, 3);
    assert.equal(engagedFoes(s).length, 1);
    turn(s, [enc('goblin scout', { count: 2 })], 'You cut down two goblin scouts; the goblin scouts die.');
    assert.equal(s.levels.foes.goblin_scout.live, 1);
    turn(s, [enc('goblin scout', { count: 1 })], 'You cut down the last goblin scout; it dies.');
    assert.equal(s.levels.foes.goblin_scout.live, 0);
    assert.equal(engagedFoes(s).length, 0);
    const t = mk({ foes: [{ name: 'orc', level: 50, live: 2 }] });
    assert.equal(engagedFoes(t).length, 1);
    t.levels.foes.orc.liveTurn = t.turn - 4;
    assert.equal(engagedFoes(t).length, 0);
});

test('sideOdds words for 1v1, outnumbered and with allies', () => {
    const solo = mk({ foes: [{ name: 'goblin', level: 16, live: 1 }] });
    assert.equal(sideOdds(solo).word, 'overwhelming advantage');
    const three = mk({ foes: [{ name: 'goblin', level: 16, live: 3 }] });
    assert.equal(sideOdds(three).word, 'favorable');
    const hard = mk({ foes: [{ name: 'orc', level: 50, live: 3 }] });
    assert.match(sideOdds(hard).word, /hopeless/);
    const helped = mk({ foes: [{ name: 'orc', level: 50, live: 3 }], party: [{ name: 'Diana', level: 40 }, { name: 'Heather', level: 30 }] });
    assert.match(sideOdds(helped).word, /dangerous/);
    assert.equal(sideOdds(mk()), null);
});

/* ================= party engine ================= */
test('PARTY: joining needs the name in the reply; rank band or codex sets the level; leaving removes', () => {
    const s = mk({ you: 20, turn: 0 });
    let r = turn(s, [party('Diana Noru', 'joined', 'epic')], 'You walk through the quiet market.');
    assert.ok(r.rejected.some((x) => x.startsWith('PARTY_NOT_IN_TEXT')));
    assert.equal(Object.keys(s.levels.party).length, 0);
    r = turn(s, [party('Diana Noru', 'joined', 'epic')], 'Diana Noru falls into step beside you.');
    const d = s.levels.party.diana_noru;
    assert.ok(d && d.level >= 101 && d.level <= 200 && d.rank === 'epic');
    assert.ok(r.events.some((e) => /party: Diana Noru joined/.test(e)));
    turn(s, [party('Diana Noru', 'left')], 'Diana Noru turns away and leaves.');
    assert.equal(Object.keys(s.levels.party).length, 0);
    const s2 = mk({ you: 20, turn: 0 });
    turn(s2, [party('Diana Noru', 'joined', 'weak')], 'Diana Noru joins you.', { levelCodex: { diana_noru: { name: 'Diana Noru', lo: 140, hi: 140 } } });
    assert.equal(s2.levels.party.diana_noru.level, 140);
});

test('PARTY: a recruited foe stops being a foe and keeps their level; a returning ally keeps level and XP', () => {
    const s = mk({ you: 20, foes: [{ name: 'Kael', level: 44, named: true }] });
    turn(s, [party('Kael', 'joined', 'trained')], 'Kael lowers his sword and joins you.');
    assert.equal(s.levels.party.kael.level, 44);
    assert.ok(!s.levels.foes.kael);
    s.levels.party.kael.level = 46; s.levels.party.kael.xp = 77; s.levels.party.kael.totalXp = cumXp(46) + 77;
    turn(s, [party('Kael', 'left')], 'Kael leaves.');
    assert.ok(s.levels.alumni.kael);
    turn(s, [party('Kael', 'joined', 'weak')], 'Kael returns and joins you again.');
    assert.equal(s.levels.party.kael.level, 46);
    assert.equal(s.levels.party.kael.xp, 77);
});

test('PARTY: max size, and a party member can never be reported as a foe', () => {
    const s = mk({ you: 20, turn: 0 });
    const names = ['Ann', 'Bob', 'Cid', 'Dee', 'Eli', 'Fay', 'Gus'];
    const r = turn(s, names.map((n) => party(n)), `${names.join(', ')} all join you.`);
    assert.equal(Object.keys(s.levels.party).length, PARTY_MAX);
    assert.ok(r.rejected.some((x) => x.startsWith('PARTY_FULL')));
    const r2 = turn(s, [enc('Ann', { named: true })], 'You strike down Ann; Ann dies.');
    assert.ok(r2.rejected.some((x) => x.startsWith('PARTY_MEMBER_AS_FOE')));
});

test('PARTY XP: allies in the reply earn 60% of what you earn on the same level, absent ones earn nothing', () => {
    const s = mk({ you: 30, party: [{ name: 'Diana', level: 30 }, { name: 'Heather', level: 30 }] });
    const before = { me: s.levels.player.totalXp, d: s.levels.party.diana.totalXp, h: s.levels.party.heather.totalXp };
    turn(s, [enc('wolf', { rank: 'trained' })], 'Diana and you cut down the wolf; the wolf dies.');
    const me = s.levels.player.totalXp - before.me;
    const d = s.levels.party.diana.totalXp - before.d;
    assert.ok(me > 0);
    assert.ok(Math.abs(d - 0.6 * me) <= 1, `diana ${d} vs 0.6*${me}`);
    assert.equal(s.levels.party.heather.totalXp, before.h, 'Heather is not in the reply');
});

test('PARTY XP: each ally is paid on THEIR OWN level (a Lv140 ally gets nothing from a weak foe) and bystander/maxed players do not block allies', () => {
    const s = mk({ you: 30, party: [{ name: 'Diana', level: 140 }, { name: 'Tim', level: 20 }] });
    turn(s, [enc('wolf', { rank: 'trained', part: 'bystander' })], 'Diana and Tim cut down the wolf; the wolf dies.');
    assert.equal(s.levels.party.diana.totalXp, cumXp(140), 'trivial for Diana');
    assert.ok(s.levels.party.tim.totalXp > cumXp(20), 'Tim earned');
    assert.equal(s.levels.player.totalXp, cumXp(30), 'you only watched');
    const m = mk({ you: 999, party: [{ name: 'Tim', level: 20 }] });
    turn(m, [enc('wolf', { rank: 'trained' })], 'Tim cuts down the wolf; the wolf dies.');
    assert.equal(m.levels.player.level, 999);
    assert.ok(m.levels.party.tim.totalXp > cumXp(20));
});

test('PARTY: allies level up on their own curve, one level per turn, and announce it', () => {
    const s = mk({ you: 30, party: [{ name: 'Tim', level: 20 }] });
    s.levels.party.tim.xp = needXp(20) - 1;
    s.levels.party.tim.totalXp = cumXp(20) + s.levels.party.tim.xp;
    const r = turn(s, [enc('Gorlak', { rank: 'veteran', role: 'boss', named: true })], 'Tim strikes down Gorlak; Gorlak dies.');
    assert.equal(s.levels.party.tim.level, 21);
    assert.ok(r.events.some((e) => /Tim level up: 20 → 21/.test(e)));
});

/* ================= user edits for the party ================= */
test('party edit ops replay in order: join -> set -> leave; an edit made after turn T applies at the END of turn T, once', () => {
    const levelEdits = {
        a: { id: 'a', atTurn: 0, target: 'diana', op: 'join', name: 'Diana', level: 120, xpPct: 0 },   // before the first turn
        b: { id: 'b', atTurn: 1, target: 'diana', op: 'set', name: 'Diana', level: 130, xpPct: 25 },  // after turn 1
        c: { id: 'c', atTurn: 2, target: 'diana', op: 'leave', name: 'Diana' },                       // after turn 2
    };
    const s = mk({ you: 10, turn: 0 });
    turn(s, [enc('wolf', { rank: 'trained', outcome: 'ongoing' })], 'Diana and you meet a wolf.', { levelEdits });
    assert.equal(s.levels.party.diana.level, 130, 'a applied at the start, b at the end of turn 1');
    assert.equal(s.levels.party.diana.xp, Math.floor(needXp(130) * 0.25));
    turn(s, [], 'Quiet.', { levelEdits });
    assert.ok(!s.levels.party.diana, 'c applied at the end of turn 2');
    assert.equal(s.levels.alumni.diana.level, 130);
    const frozen = JSON.stringify(s.levels.alumni);
    turn(s, [], 'Quiet.', { levelEdits });
    assert.equal(JSON.stringify(s.levels.alumni), frozen, 'nothing is applied twice');
    assert.deepEqual(s.levels.applied, { a: 1, b: 1, c: 1 });
});

test('applyLevelEdit: set / join when full / leave of a stranger are safe', () => {
    const s = mk({ you: 10, turn: 0 });
    for (let i = 0; i < PARTY_MAX; i++) applyLevelEdit(s, { id: `j${i}`, target: `m${i}`, op: 'join', name: `M${i}`, level: 10 }, 0);
    assert.match(applyLevelEdit(s, { id: 'x', target: 'extra', op: 'join', name: 'Extra', level: 10 }, 0), /full/);
    assert.match(applyLevelEdit(s, { id: 'y', target: 'nobody', op: 'leave', name: 'Nobody' }, 0), /not in the party/);
    assert.equal(Object.keys(s.levels.party).length, PARTY_MAX);
});

/* ================= the guard covers allies ================= */
test('levelsRegressed sees an ally losing level or XP; a member who left is not a regression', () => {
    const before = { player: { level: 5, totalXp: 100 }, party: { a: { level: 5, totalXp: 50 } } };
    assert.equal(levelsRegressed(before, { player: { level: 5, totalXp: 100 }, party: { a: { level: 5, totalXp: 49 } } }), true);
    assert.equal(levelsRegressed(before, { player: { level: 5, totalXp: 100 }, party: { a: { level: 4, totalXp: 99 } } }), true);
    assert.equal(levelsRegressed(before, { player: { level: 5, totalXp: 100 }, party: {} }), false);
});

test('guard end-to-end with allies: sabotaging an ally mid-turn reverts everything', () => {
    const s = mk({ you: 30, party: [{ name: 'Tim', level: 20 }] });
    const before = JSON.stringify(s.levels);
    const rejected = [];
    const isUser = () => { s.levels.party.tim.totalXp -= 10; return false; };
    applyLevels(s, [enc('wolf')], { turn: 6, events: [], rej: (r) => rejected.push(r), notes: [], seen: ['Tim kills the wolf; it dies.'], narr: 'Tim kills the wolf; it dies.', isUser, levelEdits: {}, levelCodex: {} });
    assert.deepEqual(rejected, ['LEVEL_REGRESSION']);
    assert.equal(JSON.stringify(s.levels), before);
});

/* ================= simulator ================= */
test('SIMULATOR: Lv35 vs Lv16 -> auto win for you, the goblin cannot hurt you; Lv300 foe -> hard for you, a normal (never auto) roll for it', () => {
    const s = mk({ you: 35 });
    const t = matchupTable(s, { foeLevel: 16 });
    assert.equal(t.rows[0].mine.auto, 'win');
    assert.equal(t.rows[0].mine.chance, 1);
    assert.equal(t.rows[0].foe.auto, 'fail');
    assert.equal(t.rows[0].foe.chance, 0);
    const big = matchupTable(s, { foeLevel: 300 });
    assert.equal(big.rows[0].mine.auto, null);
    assert.equal(big.rows[0].mine.need, 14);
    assert.equal(big.rows[0].mine.chance, 7 / 20);
    assert.equal(big.rows[0].foe.auto, null);
    assert.equal(big.rows[0].foe.need, 5);
    assert.equal(big.rows[0].foe.chance, 16 / 20);
});

test('SIMULATOR: overrides your level, adds the party, never touches real state', () => {
    const s = mk({ you: 35, party: [{ name: 'Diana', level: 140 }] });
    const snap = JSON.stringify(s);
    const t = matchupTable(s, { you: 100, foeLevel: 100, foeCount: 3 });
    assert.equal(t.rows.length, 2);
    assert.equal(t.rows[0].level, 100);
    assert.ok(t.rows[0].mine.lvl.support < 0, 'Diana helps');
    const alone = matchupTable(s, { you: 100, foeLevel: 100, foeCount: 3, party: false });
    assert.equal(alone.rows.length, 1);
    assert.ok(alone.rows[0].mine.lvl.outnumber > 0);
    assert.equal(JSON.stringify(s), snap, 'state untouched');
});

/* ================= the XP bar (your screenshot) ================= */
test('UI: ONE XP bar with a combat part and a work part (no separate WORK bar); numbers add up', () => {
    const s = mk({ you: 35 });
    s.settings.levels = { pace: 2, activityCap: 0.1 };
    const need = needXp(35);
    Object.assign(s.levels.player, { xp: 292, activityXp: 100, totalXp: cumXp(35) + 292 });
    const html = levelsBody(s, true);
    assert.equal((html.match(/ff5vst_btrack/g) || []).length, 1, 'exactly one bar');
    assert.match(html, /ff5vst_btrack xpt/);
    assert.match(html, /<i class="xp"/);
    assert.match(html, /<i class="work"/);
    assert.match(html, /<b class="cap"/);
    assert.ok(!/WORK \d/.test(html), 'the confusing second WORK bar is gone');
    assert.match(html, /fighting 192/);
    assert.match(html, /work 100/);
    assert.match(html, new RegExp(`/ ${need.toLocaleString('en-US')} XP`));
    const fight = html.match(/<i class="xp" style="width:([\d.]+)%/)[1];
    const work = html.match(/<i class="work" style="width:([\d.]+)%/)[1];
    assert.ok(Math.abs(Number(fight) + Number(work) - (292 / need) * 100) < 0.01, 'segments sum to the XP total');
});

test('UI: party, simulator button and the edit list (with party ops) appear in the editable view only', () => {
    const s = mk({ you: 35, party: [{ name: 'Diana', level: 140 }] });
    s.levelEdits = { e1: { id: 'e1', atTurn: 3, target: 'diana', op: 'join', name: 'Diana', level: 140, xpPct: 0 } };
    const ed = levelsBody(s, true);
    assert.match(ed, /Diana<\/b> Lv 140/);
    assert.match(ed, /data-act="lvl-sim"/);
    assert.match(ed, /data-act="party-add"/);
    assert.match(ed, /data-act="party-del"/);
    assert.match(ed, /add Diana Lv 140/);
    const view = levelsBody(s, false);
    assert.match(view, /Diana/);
    assert.ok(!/data-act=/.test(view));
});

/* ================= integration: real snapshot / rebuild machinery ================= */
const ctx = () => globalThis.__vstCtx;
function freshChat() {
    ctx().chatMetadata = {};
    ctx().chat = [
        { is_user: false, mes: 'Greetings, traveller.' },
        { is_user: true, mes: 'We fight.' },
        { is_user: false, mes: 'Diana and you cut down the wolf; the wolf dies.' },        // 2
        { is_user: true, mes: 'Again.' },
        { is_user: false, mes: 'Diana and you cut down the orc; the orc dies.' },          // 4
        { is_user: true, mes: 'Again.' },
        { is_user: false, mes: 'Diana and you cut down the troll; the troll dies.' },       // 6
    ];
    const st = getState();
    st.settings.modules.levels = true;
    putState(st);
}
const M = { 2: [enc('wolf', { rank: 'trained' })], 4: [enc('orc', { rank: 'veteran' })], 6: [enc('troll', { rank: 'veteran' })] };
const commit = (idx) => assert.ok(commitEntry(idx, msgHash(ctx().chat[idx].mes), { m: M[idx], ok: true }));
const snap = () => JSON.stringify(getState().levels);

test('INTEGRATION: a party member added by the user (and their level edit and removal) survives swipe, rollback past it, and Rebuild', () => {
    freshChat();
    commit(2);
    saveMutation((s) => { const e = { id: 'p1', atTurn: s.turn, target: 'diana', op: 'join', name: 'Diana', level: 120, xpPct: 0 }; s.levelEdits.p1 = e; applyLevelEdit(s, e, s.turn); });
    commit(4);
    saveMutation((s) => { const e = { id: 'p2', atTurn: s.turn, target: 'diana', op: 'set', name: 'Diana', level: 125, xpPct: 10 }; s.levelEdits.p2 = e; applyLevelEdit(s, e, s.turn); });
    commit(6);
    const final = snap();
    assert.ok(getState().levels.party.diana.level >= 125);

    restoreBefore(6); commit(6);
    assert.equal(snap(), final, 'swipe of the last message');
    restoreBefore(4); commit(4); commit(6);
    assert.equal(snap(), final, 'rollback to the first edit');
    restoreBefore(2); commit(2); commit(4); commit(6);
    assert.equal(snap(), final, 'rollback past both edits');
    rebuildFrom(0);
    assert.equal(snap(), final, 'full rebuild');

    saveMutation((s) => { const e = { id: 'p3', atTurn: s.turn, target: 'diana', op: 'leave', name: 'Diana' }; s.levelEdits.p3 = e; applyLevelEdit(s, e, s.turn); });
    assert.ok(!getState().levels.party.diana);
    const afterLeave = snap();
    rebuildFrom(0);
    assert.equal(snap(), afterLeave, 'the removal also replays');
});

test('INTEGRATION: party membership learned from the story replays identically after a rebuild', () => {
    freshChat();
    const withJoin = { ...M, 2: [party('Diana', 'joined', 'epic'), enc('wolf', { rank: 'trained' })] };
    commitEntry(2, msgHash(ctx().chat[2].mes), { m: withJoin[2], ok: true });
    commit(4); commit(6);
    const final = snap();
    assert.ok(getState().levels.party.diana, 'joined from the extractor marker');
    rebuildFrom(0);
    assert.equal(snap(), final);
    restoreBefore(4); commit(4); commit(6);
    assert.equal(snap(), final);
});

/* ================= fuzz: allies never regress either ================= */
test('FUZZ: with a party, nobody\'s level or total XP ever decreases; no foe ever gets an automatic win', () => {
    let seed = 987654;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    const names = ['goblin', 'wolf', 'Kael', 'ogre', 'Vael', 'lich', 'rat', 'Lord Mor'];
    const allies = ['Diana', 'Heather', 'Tim'];
    const s = mk({ you: 5, turn: 0 });
    for (const a of allies) applyLevelEdit(s, { id: `j${a}`, target: a.toLowerCase(), op: 'join', name: a, level: 1 + Math.floor(rnd() * 80) }, 0);
    let prev = JSON.stringify({ l: s.levels.player.level, t: s.levels.player.totalXp, p: Object.fromEntries(Object.entries(s.levels.party).map(([k, m]) => [k, [m.level, m.totalXp]])) });
    for (let i = 0; i < 1500; i++) {
        const markers = [];
        for (let k = Math.floor(rnd() * 4); k > 0; k--) {
            const foe = pick(names);
            markers.push(enc(foe, { count: 1 + Math.floor(rnd() * 8), rank: pick(['weak', 'trained', 'veteran', 'elite', 'epic', 'heroic']), role: pick(['minion', 'standard', 'boss']),
                outcome: pick(['defeated', 'defeated', 'escaped', 'ongoing', 'lost']), part: pick(['main', 'assist', 'bystander']), named: /^[A-Z]/.test(foe) }));
        }
        const text = `${names.join(' ')} ${allies.join(' ')} ${pick(['killed', 'dies', 'fell', 'glared'])}.`;
        turn(s, markers, text);
        const cur = { l: s.levels.player.level, t: s.levels.player.totalXp, p: Object.fromEntries(Object.entries(s.levels.party).map(([k, m]) => [k, [m.level, m.totalXp]])) };
        const old = JSON.parse(prev);
        assert.ok(cur.l >= old.l && cur.t >= old.t, `player regressed at ${i}`);
        for (const [k, [lv, tx]] of Object.entries(old.p)) assert.ok(cur.p[k][0] >= lv && cur.p[k][1] >= tx, `${k} regressed at ${i}`);
        prev = JSON.stringify(cur);
    }
    // matchup sweep on the fuzzed world: no automatic foe wins, ever
    for (const f of Object.values(s.levels.foes)) {
        const x = resolveRoll(s, { roll: 1, dc: 18, domain: 'combat', player: false, who: f.name, target: '' });
        assert.notEqual(x.lvl?.auto, 'win');
    }
});


/* ================= edits made AFTER the last message (regression: they used to wait for the next message) ================= */
test('INTEGRATION: a start level set in a brand-new chat (no AI message yet) survives Rebuild', () => {
    ctx().chatMetadata = {};
    ctx().chat = [{ is_user: false, mes: 'Greetings, traveller.' }];
    const st = getState(); st.settings.modules.levels = true; putState(st);
    saveMutation((s) => { const e = { id: 's1', atTurn: s.turn, target: 'player', op: 'set', level: 70, xpPct: 0 }; s.levelEdits.s1 = e; applyLevelEdit(s, e, s.turn); });
    assert.equal(getState().levels.player.level, 70);
    rebuildFrom(0);
    assert.equal(getState().levels.player.level, 70, 'Rebuild with no messages must not lose the start level');
    assert.equal(getState().levels.player.totalXp, cumXp(70));
});

test('INTEGRATION: an edit made after the last message survives Rebuild and a swipe of that last message', () => {
    freshChat();
    commit(2); commit(4); commit(6);
    saveMutation((s) => { const e = { id: 'z1', atTurn: s.turn, target: 'player', op: 'set', level: 90, xpPct: 0 }; s.levelEdits.z1 = e; applyLevelEdit(s, e, s.turn); });
    const live = snap();
    assert.equal(getState().levels.player.level, 90);
    rebuildFrom(0);
    assert.equal(snap(), live, 'Rebuild');
    restoreBefore(6); commit(6);
    assert.equal(snap(), live, 'swipe of the message the edit follows');
    restoreBefore(4); commit(4); commit(6);
    assert.equal(snap(), live, 'rollback of two messages');
});

test('INTEGRATION: an edit made after message 4 is not applied while message 4 is rolled back, and returns with the replay', () => {
    freshChat();
    commit(2); commit(4);
    saveMutation((s) => { const e = { id: 'z2', atTurn: s.turn, target: 'player', op: 'set', level: 60, xpPct: 0 }; s.levelEdits.z2 = e; applyLevelEdit(s, e, s.turn); });
    commit(6);
    const live = snap();
    restoreBefore(4);
    assert.ok(getState().levels.player.level < 60, 'before the edit point the level is the old one');
    commit(4); commit(6);
    assert.equal(snap(), live);
});


/* ================= the judge's ranks really reach the dice (first roll and re-roll share rollParts) ================= */
test('rollParts hands the judge\'s target_rank / actor_rank to the matchup (first-contact foe, NPC actor)', () => {
    const s = mk({ party: [{ name: 'Diana', level: 40 }] });
    const player = { kind: 'player', who: 'Hero', dc: 8, domain: 'combat', target: 'Gorlak', targetRank: 'elite', actorRank: '' };
    const a = rollParts(s, player, 10);
    assert.equal(a.lvl.opp.est, true);
    assert.ok(a.lvl.opp.level >= 56 && a.lvl.opp.level <= 100);
    const npc = { kind: 'npc', who: 'Gorlak', dc: 8, domain: 'combat', target: '', targetRank: '', actorRank: 'elite' };
    const b = rollParts(s, npc, 10);
    assert.equal(b.lvl.friendActs, false);
    assert.equal(b.lvl.actor.level, a.lvl.opp.level, 'same name + rank = same estimated level for both directions');
    const none = rollParts(s, { ...player, targetRank: '' }, 10);
    assert.equal(none.lvl, null);
});
