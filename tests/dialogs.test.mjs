import test from 'node:test';
import assert from 'node:assert/strict';
import { vst } from './load.mjs';

const {
    emptyState, levelCfg, levelsBody, getState, putState, saveMutation, syncDisguise, XP_ANCHORS, xpTableDefault, baseXp, needXp, cumXp, applyLevelEdit,
    dialogLevelSettings, dialogCombatXp, dialogXpTable, dialogLimits, dialogRates, dialogSkillGrowth, dialogDisguise,
} = vst;

const ctx = () => globalThis.__vstCtx;
const nk = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim().replace(/\s+/g, '_');
function freshChat(settings = null) {
    ctx().chatMetadata = {};
    ctx().chat = [{ is_user: false, mes: 'Greetings.' }];
    const st = getState();
    st.settings.modules.levels = true;
    if (settings) st.settings.levels = settings;
    putState(st);
}
const open = (fn, ...args) => { globalThis.__formSpec = null; fn(...args); return globalThis.__formSpec; };
/** The values the real form would hand back when nothing is touched (numbers as numbers, selects as strings). */
const untouched = (spec) => Object.fromEntries(spec.fields.map((f) => [f.id, f.type === 'number' ? (f.value === '' || f.value == null ? null : Number(f.value)) : f.type === 'select' ? String(f.value) : (f.value ?? '')]));
const html = (x) => String(x);

/** Every setting set to a NON-default value that the dialogs can represent. */
const CUSTOM = {
    pace: 1.5, activityCap: 0.08, partyShare: 0.45, numbersInProse: true, levelDomains: 'wide',
    combatMult: 1.25, gapPower: 1.4, gapMax: 7, encounterCap: 0.6, minionMult: 0.2, eliteMult: 3, bossMult: 6,
    limiter: false, turnCapPct: 250, maxKills: 40, decayInFight: false, decayWindow: 33, decay: [90, 80, 70, 60, 50, 40],
    xpMode: 'table', xpTable: xpTableDefault().map((v, i) => Math.round(v * 100) + i),
    defeatedPct: 125, escapedPct: 30, mainPct: 90, assistPct: 40, bystanderPct: 10, activityUnitPct: 1, activitiesPerTurn: 3, questMainPct: 25, questSidePct: 10,
    skillPts: 2, skillCritPts: 3, skillTurnCap: 4, skillNeedMult: 5, skillDcBase: 1, growTrainingPct: 5, growBattlePct: 7, growPowerUpPct: 12, growCooldown: 10, growMaxPct: 300,
};
const DIALOGS = { dialogLevelSettings, dialogCombatXp, dialogXpTable, dialogLimits, dialogRates, dialogSkillGrowth };

test('EVERY settings dialog: opening it and saving without a change leaves EVERY setting exactly as it was (also non-default ones)', () => {
    for (const [name, fn] of Object.entries(DIALOGS)) {
        freshChat(CUSTOM);
        const before = levelCfg(getState());
        const spec = open(fn);
        assert.ok(spec, `${name} opened`);
        const result = spec.onSubmit(untouched(spec));
        assert.ok(result === undefined || result === null, `${name} saved without an error message: ${result}`);
        assert.deepEqual(levelCfg(getState()), before, `${name} changed a setting by merely being saved`);
    }
});

test('EVERY settings dialog: opened on a fresh chat and saved, nothing changes either', () => {
    for (const [name, fn] of Object.entries(DIALOGS)) {
        freshChat();
        const before = levelCfg(getState());
        const spec = open(fn);
        spec.onSubmit(untouched(spec));
        assert.deepEqual(levelCfg(getState()), before, name);
    }
});

test('every dialog field is valid as shown: unique ids, labels, numbers are whole and inside their own limits (so a plain Save cannot be refused)', () => {
    for (const settings of [null, CUSTOM]) for (const [name, fn] of Object.entries(DIALOGS)) {
        freshChat(settings);
        const spec = open(fn);
        const ids = spec.fields.map((f) => f.id);
        assert.equal(new Set(ids).size, ids.length, `${name}: unique ids`);
        for (const f of spec.fields) {
            assert.ok(f.label && f.label.length > 3, `${name}.${f.id} has a label`);
            if (f.type === 'number') {
                assert.ok(Number.isInteger(Number(f.value)), `${name}.${f.id} default ${f.value} is whole`);
                assert.ok(f.min !== undefined && f.max !== undefined, `${name}.${f.id} has limits`);
                assert.ok(Number(f.value) >= f.min && Number(f.value) <= f.max, `${name}.${f.id}=${f.value} within ${f.min}..${f.max}`);
            }
            if (f.type === 'select') assert.ok(f.options.some((o) => String(o.value) === String(f.value)), `${name}.${f.id}: the current value (${f.value}) is one of the options`);
        }
        if (spec.live) assert.equal(typeof spec.live(untouched(spec)), 'string', `${name}: the live preview gives text`);
    }
});

test('the live previews give nothing (not an error) while a value is not a number yet', () => {
    freshChat();
    for (const fn of [dialogXpTable, dialogLimits, dialogRates, dialogSkillGrowth]) { // the dialogs with number fields
        const spec = open(fn);
        const v = untouched(spec);
        for (const k of Object.keys(v)) if (spec.fields.find((f) => f.id === k).type === 'number') v[k] = null;
        assert.doesNotThrow(() => spec.live(v));
        assert.equal(spec.live(v), '');
    }
});

/* ================= what each dialog saves ================= */
test('📈 XP by level: mode and rows are saved; "reset" goes back to the curve and forgets the table; the preview warns about farming', () => {
    freshChat();
    let spec = open(dialogXpTable);
    const v = untouched(spec);
    const rows = XP_ANCHORS.map((_, i) => v[`r${i}`]);
    assert.deepEqual(rows, xpTableDefault().map((x) => Math.round(x * 100)), 'starts from the curve');
    v.mode = 'table'; v.r4 = 125; v.r0 = 40;
    assert.match(spec.live(v), /Weaker foes pay more|Trivial foes/);
    assert.match(spec.live(v), /Trivial foes \(about a quarter/);
    spec.onSubmit(v);
    let cfg = levelCfg(getState());
    assert.equal(cfg.xpMode, 'table');
    assert.equal(cfg.xpTable[4], 1.25);
    assert.equal(cfg.xpTable[0], 0.4);
    spec = open(dialogXpTable);
    assert.equal(untouched(spec).mode, 'table');
    assert.equal(untouched(spec).r4, 125, 'reopened with what you saved');
    const w = untouched(spec); w.mode = 'reset'; spec.onSubmit(w);
    cfg = levelCfg(getState());
    assert.equal(cfg.xpMode, 'curve');
    assert.deepEqual(cfg.xpTable, xpTableDefault(cfg.gapPower, cfg.gapMax));
    const c = untouched(open(dialogXpTable)); assert.match(open(dialogXpTable).live({ ...c, mode: 'curve' }), /the table is not used/);
});

test('🚦 Limits & kills: saves every field and previews the kills that count', () => {
    freshChat();
    const spec = open(dialogLimits);
    const v = untouched(spec);
    assert.match(spec.live(v), /6 → <b>3\.5<\/b>/, 'with the defaults 6 foes pay 3.5 kills');
    assert.match(spec.live({ ...v, kills: 100, dif: 'off' }), /100 → <b>100<\/b>/, 'a mass battle with no loss inside the fight');
    assert.match(spec.live({ ...v, lim: 'off' }), /nothing caps the total/);
    spec.onSubmit({ ...v, lim: 'off', turn: 300, kills: 500, dif: 'off', win: 40, d0: 100, d1: 100, d2: 100, d3: 100, d4: 100, d5: 100 });
    const cfg = levelCfg(getState());
    assert.deepEqual([cfg.limiter, cfg.maxKills, cfg.decayInFight, cfg.decayWindow, cfg.turnCap], [false, 500, false, 40, 3]);
    assert.deepEqual(cfg.decay, [1, 1, 1, 1, 1, 1]);
});

test('💰 Payout rates: saves every field; work is entered per mille and stored as a percent; the preview shows real numbers', () => {
    freshChat();
    const spec = open(dialogRates);
    const v = untouched(spec);
    const P = getState().levels.player.level;
    assert.match(spec.live(v), new RegExp(`At your Lv ${P}`));
    assert.ok(spec.live({ ...v, def: 200, main: 100 }).includes(String(Math.round(baseXp(P) * 2)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')));
    spec.onSubmit({ ...v, def: 125, esc: 40, main: 100, asst: 60, by: 5, wu: 12, apt: 4, qm: 50, qs: 20 });
    const cfg = levelCfg(getState());
    assert.deepEqual([cfg.outcomeMult.defeated, cfg.outcomeMult.escaped, cfg.partMult.main, cfg.partMult.assist, cfg.partMult.bystander], [1.25, 0.4, 1, 0.6, 0.05]);
    assert.equal(cfg.activityUnit, 0.012);
    assert.deepEqual([cfg.activitiesPerTurn, cfg.questMain, cfg.questSide], [4, 0.5, 0.2]);
});

test('🎓 Skills & growth: saves every field', () => {
    freshChat();
    const spec = open(dialogSkillGrowth);
    const v = untouched(spec);
    assert.match(spec.live(v), /Rank 1 → 2 needs <b>4<\/b>/);
    assert.match(spec.live({ ...v, sn: 10 }), /Rank 1 → 2 needs <b>10<\/b>/);
    spec.onSubmit({ ...v, sp: 3, sc: 6, st: 9, sn: 2, sd: 0, gt: 8, gb: 9, gp: 30, gc: 1, gm: 500 });
    const cfg = levelCfg(getState());
    assert.deepEqual([cfg.skillPts, cfg.skillCritPts, cfg.skillTurnCap, cfg.skillNeedMult, cfg.skillDcBase], [3, 6, 9, 2, 0]);
    assert.deepEqual([cfg.grow.training, cfg.grow.battle, cfg.grow.power_up, cfg.growCooldown, cfg.growMaxRatio], [0.08, 0.09, 0.3, 1, 5]);
});

test('⚔ Combat XP and ⚙ Level: a value that is NOT one of the shortcut options is kept and shown as a custom choice', () => {
    freshChat({ combatMult: 1.25, gapPower: 1.4, gapMax: 7, encounterCap: 0.6, minionMult: 0.2, eliteMult: 3, bossMult: 6, pace: 1.5 });
    const c = open(dialogCombatXp);
    const opt = (id, value) => c.fields.find((f) => f.id === id).options.find((o) => Number(o.value) === value);
    for (const [id, value] of [['cm', 1.25], ['gp', 1.4], ['gm', 7], ['cap', 0.6], ['mn', 0.2], ['bs', 6]]) assert.ok(opt(id, value), `${id}: ${value} is offered`);
    assert.match(opt('cm', 1.25).label, /custom/);
    const l = open(dialogLevelSettings);
    assert.ok(l.fields.find((f) => f.id === 'pace').options.some((o) => Number(o.value) === 1.5 && /custom/.test(o.label)));
});

test('⚔ Combat XP: the preview shows what the ceiling holds back, and the Mass battles preset turns the limiter off', () => {
    freshChat();
    const spec = open(dialogCombatXp);
    const v = untouched(spec);
    assert.match(spec.live(v), /held back from [\d,]+ by the ceiling/);
    assert.ok(!/limiter is OFF/.test(spec.live(v)));
    assert.match(spec.live({ ...v, preset: 'mass' }), /limiter is OFF/);
    assert.ok(!/held back/.test(spec.live({ ...v, preset: 'mass' })), 'no ceiling, so nothing is held back');
    spec.onSubmit({ ...v, preset: 'mass' });
    const cfg = levelCfg(getState());
    assert.deepEqual([cfg.limiter, cfg.maxKills, cfg.decayInFight], [false, 500, false]);
    freshChat({ xpMode: 'table' });
    const t = open(dialogCombatXp);
    assert.match(t.live(untouched(t)), /Your own XP table is in use/);
});

/* ================= the disguise dialog ================= */
test('🎭 Disguise dialog: you, an ally and a foe; the real level is untouched; the same level with no cover removes it', () => {
    freshChat();
    saveMutation((s) => {
        applyLevelEdit(s, { id: 'e', atTurn: 0, target: 'player', op: 'set', level: 500, xpPct: 0 }, 0);
        s.levels.party.diana = { name: 'Diana', level: 140, engineLevel: 140, rank: 'epic', xp: 0, totalXp: cumXp(140), joinedTurn: 1, lastTurn: 1, ups: [], away: false };
        s.levels.foes.kael = { name: 'Kael', named: true, rank: 'heroic', level: 400, engineLevel: 400, manual: false, unseen: false, firstTurn: 1, lastTurn: 1, defeated: false, live: 0 };
    });
    for (const [key, real] of [['player', 500], ['diana', 140], ['kael', 400]]) {
        let spec = open(dialogDisguise, key);
        assert.ok(spec, `${key} opens`);
        assert.match(spec.intro, new RegExp(`real level \\(Lv ${real}\\)`));
        const v = untouched(spec);
        assert.match(spec.live({ ...v, level: 5, label: 'a farmer', mode: 'secret' }), /Others perceive: Lv 5 · Weak, a farmer[\s\S]*true Lv \d+ too, marked SECRET/);
        assert.match(spec.live({ ...v, level: 5, label: '', mode: 'hide' }), /The narrator will see only this/);
        spec.onSubmit({ ...v, level: 5, label: 'a farmer', mode: 'hide' });
        const rec = key === 'player' ? getState().levels.player : (getState().levels.party[key] || getState().levels.foes[key]);
        assert.deepEqual(rec.disguise, { level: 5, label: 'a farmer', hide: true });
        assert.equal(rec.level, real, 'the real level is untouched');
        spec = open(dialogDisguise, key);
        assert.equal(untouched(spec).mode, 'hide', 'reopened with what you saved');
        assert.equal(untouched(spec).level, 5);
        spec.onSubmit({ ...untouched(spec), level: real, label: '' });
        assert.equal((key === 'player' ? getState().levels.player : (getState().levels.party[key] || getState().levels.foes[key])).disguise, undefined, 'the same level and no cover removes it');
        assert.equal(getState().levelDisguise[key], undefined);
    }
    assert.equal(open(dialogDisguise, 'nobody'), null, 'an unknown key opens nothing');
});

/* ================= the panel ================= */
const body = (settings, tweak) => {
    const s = emptyState(); s.settings.modules.levels = true; if (settings) s.settings.levels = settings; s.turn = 5;
    s.levels.party.diana = { name: 'Diana', level: 140, engineLevel: 140, rank: 'epic', xp: 0, totalXp: cumXp(140), joinedTurn: 1, lastTurn: 5, ups: [], away: false };
    s.levels.foes.kael = { name: 'Kael', named: true, rank: 'heroic', level: 400, engineLevel: 400, manual: false, unseen: false, firstTurn: 1, lastTurn: 5, defeated: false, live: 0 };
    tweak?.(s);
    return s;
};
test('PANEL: every settings button is there in the editable view and none in the per-message view', () => {
    const s = body();
    const ed = levelsBody(s, true);
    for (const a of ['lvl-set', 'lvl-sim', 'lvl-cfg', 'lvl-xp', 'lvl-table', 'lvl-limits', 'lvl-rates', 'lvl-skills']) assert.match(ed, new RegExp(`data-act="${a}"`), a);
    assert.match(ed, /data-act="dz-edit" data-k="player"/);
    assert.match(ed, /data-act="dz-edit" data-k="diana"/);
    assert.match(ed, /data-act="dz-edit" data-k="kael"/);
    assert.ok(!/data-act="dz-reveal"/.test(ed), 'nothing to reveal yet');
    assert.ok(!/data-act=/.test(levelsBody(s, false)));
});

test('PANEL: a disguise shows as a chip with its cover, the Reveal button appears only for disguised rows, hidden ones say so', () => {
    const s = body(null, (x) => {
        x.levels.player.disguise = { level: 1, label: 'a farmer', hide: false };
        x.levels.foes.kael.disguise = { level: 5, label: 'an innkeeper', hide: true };
    });
    const ed = levelsBody(s, true);
    assert.match(ed, /🎭 appears as Lv 1 \(a farmer\)/);
    assert.match(ed, /🎭 appears as Lv 5 \(an innkeeper\) · hidden from the narrator/);
    assert.match(ed, /data-act="dz-reveal" data-k="player"/);
    assert.match(ed, /data-act="dz-reveal" data-k="kael"/);
    assert.ok(!/data-act="dz-reveal" data-k="diana"/.test(ed));
    assert.match(levelsBody(s, false), /🎭 appears as Lv 1/, 'also in the per-message view, without buttons');
});

test('PANEL: the fight line and the limiter indicator', () => {
    assert.ok(!/Fight in progress/.test(levelsBody(body(), true)));
    const f = body(null, (x) => { x.levels.fight = { id: 1, startTurn: 4, level: 33, allies: {}, lastTurn: 5 }; });
    assert.match(levelsBody(f, true), /Fight in progress since turn 4: kills are judged at Lv 33/);
    assert.ok(!/limiter OFF/.test(levelsBody(body(), true)));
    assert.match(levelsBody(body({ limiter: false }), true), /limiter OFF/);
});

test('texts that were true before are not left behind: quests are no longer said to give no XP by themselves', () => {
    freshChat();
    assert.ok(!/Quests give no XP by themselves/.test(open(dialogLevelSettings).intro));
    assert.match(open(dialogLevelSettings).intro, /Quest completion pays XP only if you set a rate/);
});
