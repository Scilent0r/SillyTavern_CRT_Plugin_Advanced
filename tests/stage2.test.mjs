import test from 'node:test';
import assert from 'node:assert/strict';
import { vst } from './load.mjs';

const {
    emptyState, applyTurn, applyLevelEdit, applyLevels, resolveRoll, combatMatchup, sideOdds, matchupTable, buildLedger, buildInjection,
    buildPreflightPrompt, normalizePreflight, npcCheckCap, activeParty, levelCfg, codexFor, codexKeyFor, codexLevel, syncCodex,
    needXp, cumXp, getSettings, getState, putState, commitEntry, restoreBefore, rebuildFrom, saveMutation, msgHash,
} = vst;

const nk = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim().replace(/\s+/g, '_');
const mk = ({ you = 35, foes = [], party = [], turn = 5 } = {}) => {
    const s = emptyState();
    s.settings.modules.levels = true;
    s.turn = turn;
    Object.assign(s.levels.player, { level: you, xp: 0, totalXp: cumXp(you) });
    for (const f of foes) s.levels.foes[nk(f.name)] = { name: f.name, named: !!f.named, rank: 'trained', level: f.level, engineLevel: f.level, manual: false, unseen: false, firstTurn: 1, lastTurn: turn, defeated: false, defeatTurn: null, escTurn: null, kills: 0, live: f.live ?? 0, liveTurn: f.live ? turn : null };
    for (const m of party) s.levels.party[nk(m.name)] = { name: m.name, level: m.level, engineLevel: m.level, rank: 'x', xp: 0, totalXp: cumXp(m.level), joinedTurn: 1, lastTurn: turn, ups: [], away: !!m.away };
    return s;
};
const enc = (foe, { count = 1, rank = 'weak', role = 'standard', outcome = 'defeated', part = 'main', named = false } = {}) =>
    ({ key: 'ENCOUNTER', sign: '', args: [foe, String(count), rank, role, outcome, part, named ? '1' : '0'], src: 'llm' });
let mes = 500;
const turn = (s, markers, narrative, extra = {}) =>
    applyTurn(s, { markers }, { mesId: mes++, userName: 'Hero', narrative, recent: [], levelEdits: {}, levelCodex: {}, ...extra });
const withGlobal = (levelDefaults, fn) => { const st = getSettings(); const old = st.levelDefaults; st.levelDefaults = levelDefaults; try { fn(); } finally { getSettings().levelDefaults = old; } };

/* ================= settings precedence ================= */
test('levelCfg: built-in defaults < global defaults < this chat\'s own settings; values are bounded', () => {
    const s = mk();
    const four = (c) => ({ pace: c.pace, activityCap: c.activityCap, partyShare: c.partyShare, numbersInProse: c.numbersInProse });
    assert.deepEqual(four(levelCfg(s)), { pace: 1, activityCap: 0.05, partyShare: 0.6, numbersInProse: false });
    withGlobal({ pace: 2, activityCap: 0.1, partyShare: 0.3, numbersInProse: true }, () => {
        assert.deepEqual(four(levelCfg(s)), { pace: 2, activityCap: 0.1, partyShare: 0.3, numbersInProse: true });
        s.settings.levels = { pace: 4 };
        const c = levelCfg(s);
        assert.equal(c.pace, 4, 'chat wins');
        assert.equal(c.partyShare, 0.3, 'global fills what the chat did not set');
    });
    s.settings.levels = { pace: -3, activityCap: 9, partyShare: 5, numbersInProse: 'yes' };
    const b = levelCfg(s);
    assert.equal(b.pace, 1);
    assert.equal(b.activityCap, 0.2);
    assert.equal(b.partyShare, 1);
    assert.equal(b.numbersInProse, false, 'only a real true turns LitRPG mode on');
});

/* ================= LitRPG mode ================= */
test('LitRPG mode: off = never state levels; on = may mention them, but dice numbers stay hidden and the ledger values are the only truth', () => {
    const s = mk();
    const off = buildInjection(s, 'Hero', null);
    assert.match(off, /never state levels, XP or numbers in prose/);
    s.settings.levels = { numbersInProse: true };
    const on = buildInjection(s, 'Hero', null);
    assert.match(on, /you may mention levels and XP/);
    assert.match(on, /Dice, targets and rolls are still never shown/);
    assert.ok(!/never state levels, XP or numbers in prose/.test(on));
    assert.match(on, /overwhelming/);
    withGlobal({ numbersInProse: true }, () => { const t = mk(); assert.match(buildInjection(t, 'Hero', null), /you may mention levels and XP/); });
});

/* ================= party share ================= */
test('party share: scales what allies earn; 0 = allies never level; 100% = same as you', () => {
    const run = (share) => {
        const s = mk({ you: 30, party: [{ name: 'Diana', level: 30 }] });
        s.settings.levels = { partyShare: share };
        turn(s, [enc('wolf', { rank: 'trained' })], 'Diana and you cut down the wolf; the wolf dies.');
        return { me: s.levels.player.totalXp - cumXp(30), d: s.levels.party.diana.totalXp - cumXp(30) };
    };
    const full = run(1); const zero = run(0); const sixty = run(0.6);
    assert.ok(full.me > 0 && Math.abs(full.d - full.me) <= 1);
    assert.equal(zero.d, 0);
    assert.ok(Math.abs(sixty.d - 0.6 * sixty.me) <= 1);
});

/* ================= away ================= */
test('AWAY allies: no support in the dice, no XP, not in the battle odds, listed as away in the ledger', () => {
    const base = { foes: [{ name: 'orc', level: 50, live: 3 }] };
    const here = mk({ ...base, party: [{ name: 'Diana', level: 40 }] });
    const away = mk({ ...base, party: [{ name: 'Diana', level: 40, away: true }] });
    const r = (s) => resolveRoll(s, { roll: 5, dc: 8, domain: 'combat', player: true, target: 'orc' });
    assert.equal(r(here).lvl.support, -1);
    assert.equal(r(away).lvl.support, 0);
    assert.ok(sideOdds(here).ratio > sideOdds(away).ratio);
    assert.equal(activeParty(away).length, 0);
    const led = buildLedger(away);
    assert.match(led, /Away from the fight/);
    assert.ok(!/Party \(they fight beside you\)/.test(led));
    assert.ok(!/Party members are fighters too/.test(buildInjection(away, 'Hero', null)));
    assert.match(buildInjection(here, 'Hero', null), /Party members are fighters too/);
    // XP
    const x = mk({ you: 30, party: [{ name: 'Diana', level: 30, away: true }] });
    turn(x, [enc('wolf', { rank: 'trained' })], 'Diana and you cut down the wolf; the wolf dies.');
    assert.equal(x.levels.party.diana.totalXp, cumXp(30));
    // the simulator leaves them out too
    assert.equal(matchupTable(away, { foeLevel: 50 }).rows.length, 1);
});

test('away / back edits replay in order and a member who is away can still be edited or removed', () => {
    const levelEdits = {
        a: { id: 'a', atTurn: 0, target: 'diana', op: 'join', name: 'Diana', level: 30 },
        b: { id: 'b', atTurn: 1, target: 'diana', op: 'away', name: 'Diana' },
        c: { id: 'c', atTurn: 2, target: 'diana', op: 'back', name: 'Diana' },
    };
    const s = mk({ you: 10, turn: 0 });
    turn(s, [], 'Quiet.', { levelEdits });
    assert.equal(s.levels.party.diana.away, true, 'away applied at the end of turn 1');
    turn(s, [], 'Quiet.', { levelEdits });
    assert.equal(s.levels.party.diana.away, false, 'back applied at the end of turn 2');
    assert.match(applyLevelEdit(s, { id: 'x', target: 'nobody', op: 'away', name: 'Nobody' }, 3), /not in the party/);
});

/* ================= pattern rules ================= */
test('RULE: a word rule gives every UNNAMED foe with that word a level; named characters are never touched', () => {
    const codex = { goblin: { name: 'goblin', lo: 5, hi: 5, word: true } };
    assert.equal(codexKeyFor(codex, 'goblin scout'), 'goblin');
    assert.equal(codexKeyFor(codex, 'Goblins'), 'goblin');
    assert.equal(codexKeyFor(codex, 'orc'), null);
    assert.equal(codexKeyFor(codex, 'Goblin King', true), null, 'a named individual is not matched by a rule');
    const s = mk({ you: 20, turn: 0 });
    turn(s, [enc('goblin scout', { outcome: 'ongoing' }), enc('Goblin King', { outcome: 'ongoing', named: true, rank: 'elite' })], 'A goblin scout and Goblin King appear.', { levelCodex: codex });
    assert.equal(s.levels.foes.goblin_scout.level, 5);
    assert.equal(s.levels.foes.goblin_scout.manual, true);
    assert.ok(s.levels.foes.goblin_king.level >= 56, 'the king keeps his rank band level');
    assert.equal(s.levels.foes.goblin_king.manual, false);
});

test('RULE: an exact entry beats a rule; a range gives a stable level per kind; removing the rule restores the engine level; no placeholders', () => {
    const codex = { goblin: { name: 'goblin', lo: 3, hi: 8, word: true }, goblin_scout: { name: 'goblin scout', lo: 9, hi: 9 } };
    assert.equal(codexKeyFor(codex, 'goblin scout'), 'goblin_scout');
    const s = mk({ you: 20, turn: 0 });
    turn(s, [enc('goblin scout', { outcome: 'ongoing' }), enc('goblin archer', { outcome: 'ongoing' }), enc('goblin shaman', { outcome: 'ongoing' })], 'A goblin scout, a goblin archer and a goblin shaman.', { levelCodex: codex });
    assert.equal(s.levels.foes.goblin_scout.level, 9);
    for (const k of ['goblin_archer', 'goblin_shaman']) assert.ok(s.levels.foes[k].level >= 3 && s.levels.foes[k].level <= 8);
    const again = s.levels.foes.goblin_archer.level;
    syncCodex(s, codex);
    assert.equal(s.levels.foes.goblin_archer.level, again, 'stable');
    assert.ok(!s.levels.foes.goblin, 'a rule creates no placeholder foe');
    syncCodex(s, { goblin_scout: codex.goblin_scout });
    assert.equal(s.levels.foes.goblin_archer.manual, false);
    assert.equal(s.levels.foes.goblin_archer.level, s.levels.foes.goblin_archer.engineLevel);
    assert.equal(codexLevel({ name: 'goblin', lo: 3, hi: 8, word: true }, 'goblin archer'), again);
});

test('RULE: a party member who joins is a named person, so a rule never decides their level', () => {
    const s = mk({ you: 20, turn: 0 });
    turn(s, [{ key: 'PARTY', sign: '', args: ['Goblin Gus', 'joined', 'elite'], src: 'llm' }], 'Goblin Gus joins you.', { levelCodex: { goblin: { name: 'goblin', lo: 2, hi: 2, word: true } } });
    assert.ok(s.levels.party.goblin_gus.level >= 56);
});

/* ================= NPC check cap ================= */
test('npcCheckCap: 2 normally, +1 per ally in the fight (max 5), away allies and the level-off case stay at 2', () => {
    assert.equal(npcCheckCap(mk()), 2);
    assert.equal(npcCheckCap(mk({ party: [{ name: 'A', level: 5 }, { name: 'B', level: 5 }] })), 4);
    assert.equal(npcCheckCap(mk({ party: ['a', 'b', 'c', 'd', 'e', 'f'].map((n) => ({ name: n, level: 5 })) })), 5);
    assert.equal(npcCheckCap(mk({ party: [{ name: 'A', level: 5, away: true }] })), 2);
    const off = mk({ party: [{ name: 'A', level: 5 }] }); off.settings.modules.levels = false;
    assert.equal(npcCheckCap(off), 2);
});

test('normalizePreflight honours the cap; the judge prompt announces the override only when it applies', () => {
    const checks = ['A', 'B', 'C', 'D'].map((n) => ({ who: n, action: 'attacks the orc', risk: 'a miss', difficulty: 'moderate', domain: 'combat', target: 'orc' }));
    assert.equal(normalizePreflight({ checks }, 'Hero').filter((c) => c.kind === 'npc').length, 2);
    assert.equal(normalizePreflight({ checks }, 'Hero', 4).filter((c) => c.kind === 'npc').length, 4);
    const party = mk({ party: [{ name: 'A', level: 5 }, { name: 'B', level: 5 }] });
    assert.match(buildPreflightPrompt({ s: party, userName: 'Hero', userMsg: 'x', prevReplies: [] }).user, /OVERRIDE of the NPC limit above.*up to 4 NPC checks/);
    assert.ok(!/OVERRIDE/.test(buildPreflightPrompt({ s: mk(), userName: 'Hero', userMsg: 'x', prevReplies: [] }).user));
});

/* ================= simulator XP preview ================= */
test('SIMULATOR XP: pays by each fighter\'s own level, allies at their share, repeat kills pay less, trivial foes pay nothing', () => {
    const s = mk({ you: 35, party: [{ name: 'Diana', level: 140 }, { name: 'Tim', level: 20 }] });
    const t = matchupTable(s, { foeLevel: 50, foeCount: 3 });
    const [me, diana, tim] = t.rows;
    assert.ok(me.xp.one > 0);
    assert.ok(me.xp.all > me.xp.one && me.xp.all < 3 * me.xp.one, 'three kills pay less than 3x one kill');
    assert.equal(diana.xp.one, 0, 'Lv50 is trivial for Diana');
    assert.ok(tim.xp.one > 0);
    // a case below the half-level cap, so the repeat-kill decay (1 + 1 + 0.75) is visible
    const mid = matchupTable(mk({ you: 35 }), { foeLevel: 30, foeCount: 3 }).rows[0].xp;
    assert.ok(mid.share < 0.5, 'not capped');
    assert.ok(Math.abs(mid.all - 2.75 * mid.one) <= 3, `three kills pay 2.75x one kill, got ${mid.all} vs ${mid.one}`);
    const trivial = matchupTable(s, { foeLevel: 10 });
    assert.equal(trivial.rows[0].xp.all, 0);
    // never more than half a level from one fight
    const huge = matchupTable(mk({ you: 1 }), { foeLevel: 999, foeCount: 6 });
    assert.ok(huge.rows[0].xp.share <= levelCfg(mk()).encounterCap + 1e-9, 'never more than the chosen share of a level');
});

/* ================= integration: away and rule survive rollback and Rebuild ================= */
const ctx = () => globalThis.__vstCtx;
function freshChat() {
    ctx().chatMetadata = {};
    ctx().chat = [
        { is_user: false, mes: 'Greetings, traveller.' },
        { is_user: true, mes: 'We fight.' },
        { is_user: false, mes: 'Diana and you cut down the goblin scout; the goblin scout dies.' }, // 2
        { is_user: true, mes: 'Again.' },
        { is_user: false, mes: 'Diana and you cut down the goblin archer; the goblin archer dies.' }, // 4
    ];
    const st = getState(); st.settings.modules.levels = true; putState(st);
}
const M = { 2: [enc('goblin scout', { rank: 'trained' })], 4: [enc('goblin archer', { rank: 'trained' })] };
const commit = (idx) => assert.ok(commitEntry(idx, msgHash(ctx().chat[idx].mes), { m: M[idx], ok: true }));
const snap = () => JSON.stringify(getState().levels);

test('INTEGRATION: an away toggle and a level rule replay identically after swipe, rollback and Rebuild', () => {
    freshChat();
    saveMutation((s) => { const e = { id: 'j', atTurn: s.turn, target: 'diana', op: 'join', name: 'Diana', level: 30, xpPct: 0 }; s.levelEdits.j = e; applyLevelEdit(s, e, s.turn); });
    saveMutation((s) => { s.levelCodex.goblin = { name: 'goblin', lo: 12, hi: 12, word: true }; syncCodex(s, s.levelCodex); });
    commit(2);
    saveMutation((s) => { const e = { id: 'w', atTurn: s.turn, target: 'diana', op: 'away', name: 'Diana' }; s.levelEdits.w = e; applyLevelEdit(s, e, s.turn); });
    commit(4);
    const final = snap();
    assert.equal(getState().levels.party.diana.away, true);
    assert.equal(getState().levels.foes.goblin_scout.level, 12);
    restoreBefore(4); commit(4);
    assert.equal(snap(), final, 'swipe');
    restoreBefore(2); commit(2); commit(4);
    assert.equal(snap(), final, 'rollback past the away edit');
    rebuildFrom(0);
    assert.equal(snap(), final, 'Rebuild');
});
