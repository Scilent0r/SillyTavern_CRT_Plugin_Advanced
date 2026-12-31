import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { vst } from './load.mjs';

const {
    emptyState, sectionsHtml, fightBody, threadsBody, castBody, meterHtml, levelsBody, modulesHtml, diceCard, buildInjectionWithStats, focusCfg, getSettings, MODULES,
    regEmpty, regEnsure, regSave, registryInner, cumXp,
} = vst;

const css = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const ctx = globalThis.__vstCtx;
const nk = (x) => x.toLowerCase().replace(/\s+/g, '_');

/** A state with something in every section, so every part of the panel gets drawn. */
function rich() {
    getSettings().rollsEnabled = true;
    Object.assign(focusCfg(), { mode: 'focus', recent: 8, notebookFull: 2, budget: 400 });
    ctx.chatMetadata = {}; ctx.chatId = 'ui'; ctx.name1 = 'Hero';
    ctx.chat = [{ mes: 'Aria Voss and Vex argue near the gate.' }];
    const s = emptyState();
    for (const m of MODULES) s.settings.modules[m] = true;
    s.turn = 20; s.location = 'Greywatch - Gate';
    for (const [n, b, g] of [['Aria Voss', 3, 0], ['Bram Hale', -4, 3], ['Cora Lane', 9, 0], ['Dov Reyes', 16, 0], ['Elin Marsh', 0, 0]]) s.bonds[nk(n)] = { name: n, bond: b, sparks: 2, grudge: g, locked: n === 'Bram Hale', history: [{ turn: 1, type: 'spark', note: 'kind' }] };
    s.agendas.aria_voss = { name: 'Aria Voss', agenda: 'buy supplies', step: 1, max: 3, location: '', setTurn: 1, done: false };
    s.agendas.bram_hale = { name: 'Bram Hale', agenda: 'rest', step: 3, max: 3, location: '', setTurn: 1, done: true };
    s.agendas.cora_lane = { name: 'Cora Lane', agenda: 'old plan', step: 0, max: 2, location: '', setTurn: 1, done: true, superseded: true };
    s.npcLocations.aria_voss = { name: 'Aria Voss', location: 'the gate', activity: 'arguing', turn: 19 };
    s.npcInfo.aria_voss = { name: 'Aria Voss', standing: 'Wary; wants the map.', body: 'tired', aware: 'a secret' };
    s.thoughts = [{ turn: 19, npc: 'Aria Voss', text: 'Can I trust him?' }];
    s.threads = [{ id: 't1', npc: 'Aria Voss', kind: 'promise', text: 'Brings the map.', status: 'open', turn: 3 }, { id: 't2', npc: 'Bram Hale', kind: 'debt', text: 'Owes gold.', status: 'resolved', turn: 1, resolvedTurn: 15 }];
    s.gmNotebook = Array.from({ length: 6 }, (_, i) => ({ tag: i ? 'T' : 'R', text: `Note number ${i} with some words in it.`, turn: i }));
    s.quests = [{ kind: 'main', status: 'active', objective: 'Find the caravan', progress: '1/3', reward: 'title', turn: 1 }];
    s.factions = { guild: { name: 'Guild', goal: 'trade', intel: '', fibs: '', state: 'calm', conflict: '', relations: '', turn: 1 } };
    s.inventory.items = [{ name: 'rope', turn: 1 }]; s.inventory.titles = [{ name: 'Charmer', domain: 'social', mod: 1, turn: 1 }];
    s.physics = { env: 'rain', physics: 'gate 3m away', updatedTurn: 20, loc: s.location };
    Object.assign(s.levels.player, { level: 40, totalXp: cumXp(40), wound: 2 });
    s.levels.party.cora_lane = { name: 'Cora Lane', level: 35, rank: 'x', xp: 0, totalXp: cumXp(35), joinedTurn: 1, lastTurn: 20, ups: [], wound: 3 };
    s.levels.foes.vex = { name: 'Vex', named: true, rank: 'trained', level: 38, engineLevel: 38, manual: false, unseen: false, firstTurn: 1, lastTurn: 20, defeated: false, defeatTurn: null, escTurn: null, kills: 0, live: 1, liveTurn: 20, wound: 3 };
    s.levels.foes.goblin = { name: 'goblin', named: false, rank: 'weak', level: 5, engineLevel: 5, manual: false, unseen: false, firstTurn: 1, lastTurn: 20, defeated: false, defeatTurn: null, escTurn: null, kills: 0, live: 3, liveTurn: 20 };
    s.levels.fight = { id: 1, startTurn: 18, level: 40, allies: {}, lastTurn: 20 };
    s.dndLog = [{ turn: 20, actor: 'Hero', action: 'strike Vex', domain: 'combat', dc: 8, dcMod: 0, roll: 15, mods: -1, need: 8, delta: 6, tier: 'Success', rollSource: 'user', used: true, hit: { who: 'Vex', kind: 'foe', from: 2, to: 3 } }];
    const r = regEmpty(); Object.assign(regEnsure(r, 'Aria Voss').fields, { age: '27', species: 'human' }); regEnsure(r, 'Aria Voss').pinned = true; regSave(r);
    s.settings.modules.registry = true;
    return s;
}

const classesIn = (html) => [...new Set([...String(html).matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/)).filter((c) => /^ff5(vst|set)_/.test(c)))];
// classes that only mark an element for a script (the look comes from another class) need no rule
const HOOKS = new Set(['ff5vst_keep', 'ff5vst_retry']);

test('every class the panel puts on screen has a style rule (all sections, a fully populated state)', () => {
    const s = rich();
    const { stats } = buildInjectionWithStats(s, 'Hero');
    const html = [sectionsHtml(s, true), sectionsHtml(s, false), fightBody(s, true), fightBody(s, false), threadsBody(s, true), castBody(s), levelsBody(s, true), modulesHtml(s),
        meterHtml({ state: stats, registry: { tokens: 300, omitted: 1 } }), diceCard(s.dndLog[0]), registryInner()].join('\n');
    const used = classesIn(html);
    assert.ok(used.length > 60, `rendered a lot of the panel (${used.length} classes)`);
    const missing = used.filter((c) => !HOOKS.has(c) && !new RegExp(`\\.${c.replace(/[-_]/g, '[-_]')}(?![\\w-])`).test(css));
    assert.deepEqual(missing, [], 'classes used in the panel without any style rule');
});
test('the Cast and thread pieces specifically are styled (the ones that shipped without a style once)', () => {
    for (const c of ['ff5vst_castc', 'ff5vst_castchip', 'ff5vst_castchips', 'ff5vst_castbody', 'ff5vst_castrow', 'ff5vst_tag', 'ff5vst_tier_warm', 'ff5vst_tier_hostile', 'ff5vst_settled']) {
        assert.ok(new RegExp(`(^|[\\s,}])\\.${c}\\s*[,{]`).test(css), `${c} has its own base rule`); // not just a variant such as .${c}.warm
    }
});
