import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { vst } from './load.mjs';

const {
    emptyState, applyTurn, MODULES, MODULE_INFO, MODULE_GROUPS, MODULE_PRESETS, MSG_BLOCK_MODES, presetModules, allModules, matchingPreset,
    uiCfg, setUi, modulesHtml, modulesCount, messageHtml, sectionsHtml, statusText, levelsBody, getSettings,
} = vst;

const PANEL = MODULES.filter((m) => m !== 'dnd');
const withGlobals = (fn) => {
    const st = getSettings(); const old = { ui: st.ui, rolls: st.rollsEnabled };
    try { fn(); } finally { const s2 = getSettings(); s2.ui = old.ui; s2.rollsEnabled = old.rolls; }
};
const quest = { key: 'QUEST', sign: '', args: ['main', 'active', 'Save the village', '1/3', ''], src: 'llm' };
let mes = 4000;
const stateWithChange = () => {
    const s = emptyState();
    applyTurn(s, { markers: [quest] }, { mesId: mes++, userName: 'Hero', narrative: 'The elder asks you to save the village.', recent: [], levelEdits: {}, levelCodex: {} });
    return s;
};
const snapOf = (s) => ({ s });

/* ================= settings storage (a bug found by writing these tests) ================= */
test('getSettings returns ONE stable object, so a handler writing through an old reference is not lost', () => {
    const cfg = getSettings();
    for (let i = 0; i < 5; i++) getSettings();
    assert.equal(getSettings(), cfg, 'same object every call');
    const old = cfg.rollsEnabled;
    try {
        cfg.rollsEnabled = !old;                       // what a drawer checkbox handler does with the reference it captured
        assert.equal(getSettings().rollsEnabled, !old, 'the write is kept');
    } finally { cfg.rollsEnabled = old; }
});

test('getSettings fills missing defaults and never shares nested default objects', () => {
    const cfg = getSettings();
    const keep = { ui: cfg.ui, ld: cfg.levelDefaults };
    try {
        delete cfg.ui; delete cfg.levelDefaults;
        const a = getSettings();
        assert.deepEqual(a.ui, { events: true, msgBlock: 'always' });
        assert.equal(a.levelDefaults.pace, 1);
        a.ui.events = false; a.levelDefaults.pace = 9;  // mutate the nested objects in place
        delete cfg.ui; delete cfg.levelDefaults;
        const b = getSettings();
        assert.equal(b.ui.events, true, 'the shared defaults were not touched');
        assert.equal(b.levelDefaults.pace, 1);
    } finally { cfg.ui = keep.ui; cfg.levelDefaults = keep.ld; }
});

/* ================= the data behind the cards ================= */
test('every module has an icon, a plain name, a group and a real description (no raw ids on screen)', () => {
    assert.deepEqual(Object.keys(MODULE_INFO).sort(), [...MODULES].sort());
    for (const [id, i] of Object.entries(MODULE_INFO)) {
        assert.ok(i.icon && i.name && i.desc.length >= 30, id);
        assert.ok(MODULE_GROUPS.includes(i.group), `${id} has a known group`);
        assert.notEqual(i.name, id, `${id} is not shown as its raw id`);
        assert.match(i.name, /^[A-Z]/, `${id}: a proper name`);
    }
    assert.equal(MODULE_INFO.dnd.global, true, 'only the Dice system is global');
    assert.equal(Object.values(MODULE_INFO).filter((i) => i.global).length, 1);
});

test('presets set per-chat modules only: never the Dice system, always booleans, and only RPG enables levels', () => {
    for (const name of Object.keys(MODULE_PRESETS)) {
        const p = presetModules(name);
        assert.deepEqual(Object.keys(p).sort(), [...PANEL].sort());
        assert.ok(!('dnd' in p));
        assert.ok(Object.values(p).every((v) => typeof v === 'boolean'));
        assert.equal(p.levels, name === 'rpg', `${name}.levels`);
    }
    assert.equal(presetModules('minimal').quests, false);
    assert.equal(presetModules('story').thoughts, true);
});

test('allModules and matchingPreset: bulk on/off, and a preset is recognised only when it matches exactly', () => {
    assert.ok(Object.values(allModules(true)).every((v) => v === true));
    assert.ok(Object.values(allModules(false)).every((v) => v === false));
    for (const name of Object.keys(MODULE_PRESETS)) assert.equal(matchingPreset(presetModules(name)), name);
    assert.equal(matchingPreset(allModules(false)), null);
    assert.equal(matchingPreset({ ...presetModules('story'), bonds: false }), null);
    assert.equal(matchingPreset({}), null, 'an old chat (missing keys = on, levels off) is no preset');
});

test('display preferences: defaults, merging, a new object each time, bad values fall back', () => {
    withGlobals(() => {
        getSettings().ui = undefined;
        assert.deepEqual(uiCfg(), { events: true, msgBlock: 'always' });
        setUi({ events: false });
        assert.deepEqual(uiCfg(), { events: false, msgBlock: 'always' });
        setUi({ msgBlock: 'never' });
        assert.deepEqual(uiCfg(), { events: false, msgBlock: 'never' }, 'one preference does not reset the other');
        const a = getSettings().ui; setUi({ events: true });
        assert.notEqual(getSettings().ui, a);
        getSettings().ui = { events: 'maybe', msgBlock: 'sometimes' };
        assert.deepEqual(uiCfg(), { events: true, msgBlock: 'always' });
        assert.deepEqual(MSG_BLOCK_MODES.map(([v]) => v), ['always', 'problems', 'never']);
    });
});

/* ================= the tab ================= */
test('the tab: one card per module with the right switch, the Dice system and "This turn" as global switches, no raw ids', () => {
    withGlobals(() => {
        getSettings().rollsEnabled = true; getSettings().ui = undefined;
        const s = emptyState();
        const html = modulesHtml(s);
        for (const m of PANEL) assert.match(html, new RegExp(`data-mod="${m}"`), m);
        assert.ok(!/data-mod="dnd"/.test(html), 'the Dice system is not a per-chat module');
        assert.match(html, /data-ui="dice"/);
        assert.match(html, /data-ui="events"/);
        for (const g of MODULE_GROUPS) assert.ok(html.includes(`>${g}<`), g);
        assert.ok(html.includes('Inventory &amp; skills'));
        assert.ok(!/> ?(bonds|inventory|notebook|agendas|thoughts|physics|factions|quests) ?</.test(html), 'no raw ids shown');
        assert.match(html, /data-modall="on"/);
        assert.match(html, /data-modall="off"/);
        for (const p of Object.keys(MODULE_PRESETS)) assert.match(html, new RegExp(`data-preset="${p}"`));
    });
});

test('the tab shows the real state: switches, counter, special chips, the preset in use', () => {
    withGlobals(() => {
        getSettings().rollsEnabled = true; getSettings().ui = undefined;
        const s = emptyState();
        const cardOf = (html, mod) => html.match(new RegExp(`<label class="ff5vst_mcard( on)?">(?:(?!</label>).)*data-mod="${mod}"[^>]*>`, 's'));
        let html = modulesHtml(s);
        assert.match(html, /<b>11 of 13<\/b> dropdowns on/, 'levels and registry are off by default, everything else is on');
        assert.ok(cardOf(html, 'bonds')[1], 'bonds is on');
        assert.ok(!cardOf(html, 'levels')[1], 'levels is off');
        assert.ok(!/data-mod="levels"[^>]* checked/.test(html));
        assert.match(html, /off by default/);
        assert.match(html, /all chats/);
        s.settings.modules.bonds = false;
        html = modulesHtml(s);
        assert.ok(!cardOf(html, 'bonds')[1]);
        assert.match(html, /<b>10 of 13<\/b>/);
        Object.assign(s.settings.modules, presetModules('rpg'));
        html = modulesHtml(s);
        assert.match(html, /ff5vst_seg_b on" data-preset="rpg"/);
        assert.ok(!/ff5vst_seg_b on" data-preset="story"/.test(html));
        assert.deepEqual(modulesCount(s), { count: 11, all: 13 }, '9 modules + dice + this turn');
        assert.match(html, /<b>11 of 13<\/b>/);
    });
});

test('the tab warns that levels do nothing in dice rolls while the Dice system is off', () => {
    withGlobals(() => {
        const s = emptyState(); s.settings.modules.levels = true;
        getSettings().rollsEnabled = true;
        assert.ok(!/will not use levels/.test(modulesHtml(s)));
        getSettings().rollsEnabled = false;
        assert.match(modulesHtml(s), /Fights will not use levels in dice rolls while the Dice system is off/);
        assert.match(modulesHtml(s), /data-ui="dice"(?! checked)/);
        s.settings.modules.levels = false;
        assert.ok(!/will not use levels/.test(modulesHtml(s)));
    });
});

test('the block-under-each-reply control marks the current mode', () => {
    withGlobals(() => {
        for (const [v] of MSG_BLOCK_MODES) {
            getSettings().ui = { events: true, msgBlock: v };
            const html = modulesHtml(emptyState());
            assert.match(html, new RegExp(`ff5vst_seg_b on" data-msgblock="${v}"`));
            assert.equal((html.match(/data-msgblock="[a-z]+"/g) || []).length, 3);
            assert.equal((html.match(/data-msgblock="[a-z]+"[^>]*>/g) || []).filter((x) => x.includes(` on" data-msgblock`)).length, 0);
        }
    });
});

/* ================= what the preferences do to the dropdowns ================= */
test('"This turn" can be switched off, in the panel and under replies', () => {
    withGlobals(() => {
        const s = stateWithChange();
        getSettings().ui = { events: true, msgBlock: 'always' };
        assert.match(sectionsHtml(s, true), /This turn/);
        assert.match(messageHtml(snapOf(s), 1), /This turn/);
        getSettings().ui = { events: false, msgBlock: 'always' };
        assert.ok(!/This turn/.test(sectionsHtml(s, true)));
        const m = messageHtml(snapOf(s), 1);
        assert.ok(!/This turn/.test(m));
        assert.match(m, /Quests/, 'the module sections are unaffected');
    });
});

test('block under replies: Always shows changed sections, Only problems shows just trouble, Never shows nothing', () => {
    withGlobals(() => {
        const s = stateWithChange();
        getSettings().ui = { events: true, msgBlock: 'always' };
        const always = messageHtml(snapOf(s), 1);
        assert.match(always, /INTERNAL STATES/);
        assert.match(always, /1 changed/);
        assert.match(always, /Quests/);

        getSettings().ui = { events: true, msgBlock: 'problems' };
        assert.equal(messageHtml(snapOf(s), 1), '', 'nothing went wrong: nothing shown');
        const trouble = stateWithChange(); trouble.lastCommit.rejected = ['FOE_NOT_IN_TEXT: dragon']; trouble.lastCommit.extract = 'failed';
        const p = messageHtml(snapOf(trouble), 1);
        assert.match(p, /INTERNAL STATES/);
        assert.match(p, /problems/);
        assert.ok(!/ 1 changed/.test(p));
        assert.match(p, /Run extractor/, 'the retry button is there');
        assert.match(p, /FOE_NOT_IN_TEXT/, 'what was rejected is listed');
        assert.ok(!/Quests/.test(p), 'the module sections are left out');
        const noted = stateWithChange(); noted.lastCommit.notes = ['Work XP cap reached'];
        assert.match(messageHtml(snapOf(noted), 1), /Work XP cap reached/);

        getSettings().ui = { events: true, msgBlock: 'never' };
        assert.equal(messageHtml(snapOf(s), 1), '');
        assert.equal(messageHtml(snapOf(trouble), 1), '');
    });
});

test('DISABLE ALL: with every module, the Dice system and "This turn" off, the panel has no dropdowns except Modules and Extractor debug', () => {
    withGlobals(() => {
        const s = stateWithChange();
        Object.assign(s.settings.modules, allModules(false));
        getSettings().rollsEnabled = false;
        getSettings().ui = { events: false, msgBlock: 'always' };
        assert.equal(sectionsHtml(s, true), '', 'no section is rendered');
        assert.equal(messageHtml(snapOf(s), 1), '', 'and nothing appears under replies');
        assert.deepEqual(modulesCount(s), { count: 0, all: 13 });
        assert.match(modulesHtml(s), /<b>0 of 13<\/b>/, 'the Modules tab itself is still there to turn things back on');
        assert.ok(!/data-mod="[a-z]+"[^>]* checked/.test(modulesHtml(s)));
    });
});

test('turning everything back on restores every dropdown', () => {
    withGlobals(() => {
        const s = emptyState();
        Object.assign(s.settings.modules, allModules(true));
        getSettings().rollsEnabled = true; getSettings().ui = { events: true, msgBlock: 'always' };
        const html = sectionsHtml(s, true);
        for (const t of ['NPC Agendas', 'Factions', 'Bonds', 'Quests', 'Levels', 'Inv &amp; Skills', 'Internal Thoughts', "GM's Notebook", 'DnD Task Sim', 'Physics', 'Character registry']) assert.ok(html.includes(t) || html.includes(t.replace('&amp;', '&')), t);
        assert.deepEqual(modulesCount(s), { count: 13, all: 13 });
    });
});

/* ================= the status line ================= */
test('the status line reports extraction problems, so hiding the block under replies never hides them', () => {
    const s = stateWithChange();
    assert.ok(!/extraction/.test(statusText(s)));
    for (const x of ['failed', 'missing', 'legacy']) { s.lastCommit.extract = x; assert.match(statusText(s), new RegExp(`⚠ extraction ${x}`)); }
    s.lastCommit.extract = 'ok';
    assert.ok(!/⚠/.test(statusText(s)));
});

/* ================= the stylesheet: the bug class the logic tests cannot see ================= */
const css = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
const selectors = [...stripped.matchAll(/([^{}]+)\{/g)].map((m) => m[1].trim());

test('CSS is well-formed: no leftover escape sequences, balanced braces, no broken selector', () => {
    assert.ok(!/\\n/.test(css), 'a literal backslash-n (a build escaping mistake) is in the stylesheet');
    assert.equal(stripped.split('{').length, stripped.split('}').length);
    assert.deepEqual(selectors.filter((s) => !s || /\\/.test(s)), []);
    assert.ok(selectors.length > 100);
});

test('every ff5vst_ class the new tab and message block put on screen has a CSS rule', () => {
    withGlobals(() => {
        getSettings().rollsEnabled = false; // show the warning note as well
        const s = stateWithChange(); s.settings.modules.levels = true;
        const trouble = stateWithChange(); trouble.lastCommit.rejected = ['X']; trouble.lastCommit.extract = 'failed';
        const html = [modulesHtml(s), messageHtml(snapOf(s), 1), messageHtml(snapOf(trouble), 1), levelsBody(s, true)].join('');
        const used = [...new Set([...html.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/)).filter((c) => c.startsWith('ff5vst_')))];
        const defined = (c) => selectors.some((sel) => sel.split(',').some((part) => new RegExp(`\\.${c}(?![\\w-])`).test(part)));
        const hookOnly = ['ff5vst_retry']; // classes that only mark a button for a click handler (the look comes from ff5vst_btn_s)
        const missing = used.filter((c) => !hookOnly.includes(c) && !defined(c));
        assert.deepEqual(missing, [], `classes with no CSS rule: ${missing.join(', ')}`);
        assert.ok(used.includes('ff5vst_mcard') && used.includes('ff5vst_switch') && used.includes('ff5vst_seg_b'));
    });
});

test('the XP bar rules are real selectors (the two-part bar needs display:flex on the track)', () => {
    assert.ok(selectors.includes('.ff5vst_btrack.xpt'));
    assert.match(css, /\.ff5vst_btrack\.xpt \{[^}]*display: flex/);
    assert.ok(selectors.includes('.ff5vst_switch input:checked + .ff5vst_slider'));
});

test('the state rules that make a switch and a card LOOK on or off exist (class presence alone would not notice their loss)', () => {
    for (const sel of ['.ff5vst_mcard.on', '.ff5vst_seg_b.on', '.ff5vst_switch input:checked + .ff5vst_slider', '.ff5vst_switch input:checked + .ff5vst_slider::after', '.ff5vst_mcard:not(.on) .ff5vst_mtext > b', '.ff5vst_slider::after']) {
        assert.ok(selectors.includes(sel), `missing CSS rule: ${sel}`);
    }
});
