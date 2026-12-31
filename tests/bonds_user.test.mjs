import test from 'node:test';
import assert from 'node:assert/strict';
import { vst } from './load.mjs';

const { emptyState, applyTurn, normalizeProposal, buildExtractionPrompt, buildInjection, scrubUser, userRole, normalizePreflight } = vst;

let mes = 9000;
const turn = (s, markers, narrative = 'Aria laughs at Bram in front of everyone. Bram storms off.') =>
    applyTurn(s, { markers }, { mesId: mes++, userName: 'Hero', narrative, recent: [], levelEdits: {}, levelCodex: {} });
const bond = (o) => ({ npc: 'Bram', event: 'drop_minor', cause: 'Aria insults Bram', ...o });

/* ================= bonds only move on what happens between an NPC and the user ================= */
test('the exact bug: one NPC is rude to another, the user does nothing: no bond moves', () => {
    const s = emptyState();
    turn(s, normalizeProposal({ bonds: [bond({ with_user: false })] }, { bonds: true }, 'Hero').markers);
    assert.equal(s.bonds.bram, undefined, 'no entry was even created');
    assert.equal(s.lastCommit.rejected.length, 1);
    assert.match(s.lastCommit.rejected[0], /^BOND_NOT_WITH_USER: Bram/);
    assert.match(s.lastCommit.rejected[0], /Hero/);
});
test('every event kind is held back when with_user is false: spark, grudge, minor and major drops', () => {
    for (const event of ['spark', 'grudge', 'drop_minor', 'drop_major']) {
        const s = emptyState();
        turn(s, normalizeProposal({ bonds: [bond({ event, with_user: false })] }, { bonds: true }, 'Hero').markers);
        assert.equal(s.bonds.bram, undefined, event);
        assert.match(s.lastCommit.rejected[0], /BOND_NOT_WITH_USER/, event);
    }
});
test('the same event with the user as the other party still works', () => {
    const s = emptyState();
    turn(s, normalizeProposal({ bonds: [bond({ with_user: true, cause: 'Hero insults Bram' })] }, { bonds: true }, 'Hero').markers, 'Hero insults Bram.');
    assert.equal(s.bonds.bram.bond, -1);
    assert.equal(s.lastCommit.rejected.length, 0);
});
test('string and legacy forms: "false" / "no" are held back; a missing flag (old cached extractions) is trusted as before', () => {
    for (const v of ['false', 'No', '0']) assert.equal(normalizeProposal({ bonds: [bond({ with_user: v })] }, { bonds: true }).markers[0].withUser, false, v);
    const legacy = normalizeProposal({ bonds: [bond({})] }, { bonds: true }).markers[0];
    assert.equal(legacy.withUser, undefined);
    const s = emptyState(); turn(s, [legacy], 'Hero insults Bram.');
    assert.equal(s.bonds.bram.bond, -1);
});
test('mixed answer: only the entry that involves the user is applied', () => {
    const s = emptyState();
    const { markers } = normalizeProposal({ bonds: [bond({ npc: 'Bram', with_user: false }), bond({ npc: 'Cora', event: 'spark', cause: 'Hero shares food with Cora', with_user: true })] }, { bonds: true }, 'Hero');
    turn(s, markers, 'Aria laughs at Bram. Hero shares food with Cora.');
    assert.equal(s.bonds.bram, undefined);
    assert.equal(s.bonds.cora.sparks, 1);
});
test('the extractor is told: the schema requires with_user and the rules say NPC-to-NPC never counts', () => {
    const { system, user } = buildExtractionPrompt({ s: emptyState(), userName: 'Hero', userMsg: '', prevReplies: [], reply: 'x', modules: { bonds: true } });
    assert.match(user, /"with_user"/);
    assert.match(user, /NEVER report what happens between two NPCs/);
    assert.match(user, /ANOTHER NPC changes nothing about their bond to Hero/);
    assert.match(user, /with_user = true/);
    assert.ok(system.length > 0);
});

/* ================= the word "player" ================= */
test('the extractor prompt names the user: no "the player" in the rules, shapes or system text; protocol keys survive', () => {
    const { system, user } = buildExtractionPrompt({ s: emptyState(), userName: 'Hero', userMsg: 'hello', prevReplies: [], reply: 'x', modules: Object.fromEntries(['bonds', 'inventory', 'agendas', 'notebook', 'thoughts', 'dnd', 'physics', 'factions', 'quests', 'levels'].map((m) => [m, true])) });
    const text = `${system}\n${user}`.split('\n').filter((l) => !l.startsWith('7. ')).join('\n'); // rule 7 names the forbidden words on purpose
    assert.ok(!/\bthe player\b/i.test(text), 'no "the player"');
    assert.ok(!/\bplayer character\b/i.test(text));
    assert.ok(!/## PLAYER/.test(text));
    assert.match(user, /## LAST MESSAGE FROM Hero/);
    assert.match(user, /"player_role"/, 'the field name the engine reads is untouched');
    assert.match(system, /call them "Hero"/);
    assert.match(system, /Never list Hero as an NPC/);
});
test('scrubUser: the two stray phrases become the name; ordinary uses of "player" stay', () => {
    assert.equal(scrubUser("The player's sword and the player character's cloak", 'Hero'), "Hero's sword and Hero's cloak");
    assert.equal(scrubUser('the chess player, a piano player, the player piano', 'Hero'), 'the chess player, a piano player, the player piano');
    assert.equal(scrubUser('x the player y', ''), 'x the player y');
    assert.equal(scrubUser('the player', 'the player'), 'the player');
    assert.equal(scrubUser('the player $& test', 'A$&B'), 'A$&B $& test', 'a name with $ is not interpreted');
    assert.equal(userRole('the player attacks; the PLAYER only; player_role; "player"', 'Hero'), 'Hero attacks; Hero only; player_role; "Hero"');
});
test('state written by the extractor is cleaned on the way in (notes, objectives, causes)', () => {
    const { markers } = normalizeProposal({ notebook: [{ tag: 'T', text: 'The player owes the guild a favour' }], bonds: [bond({ with_user: true, cause: 'the player insults Bram' })] }, { notebook: true, bonds: true }, 'Hero');
    assert.match(markers.find((m) => m.key === 'NOTE').args[0], /Hero owes the guild/);
    assert.match(markers.find((m) => m.key === 'BONDDROP').args[2], /Hero insults Bram/);
});
test('the narrator never reads "the player": old stored text, resolved checks, the inventory line and the rules are all cleaned', () => {
    const s = emptyState();
    s.settings.modules.levels = true;
    s.inventory.items.push({ name: 'rope', turn: 1 });
    s.gmNotebook.push({ tag: 'T', text: 'The player promised the player character would return', turn: 1, manual: false });
    const c = { id: 'c0', kind: 'player', who: 'Hero', action: 'the player picks the lock', risk: 'the player is caught', dc: 8, domain: 'stealth', target: '', roll: 12, tier: 'Success', delta: 4 };
    const text = buildInjection(s, 'Hero', { key: 'k', checks: [c] });
    assert.ok(!/\bthe player\b/i.test(text) && !/player character/i.test(text) && !/Player inventory/.test(text), text.match(/.{20}player.{20}/i)?.[0]);
    assert.match(text, /Your inventory — items: rope/);
    assert.match(text, /Hero promised Hero would return/);
    assert.match(text, /"Hero picks the lock" \(risk: Hero is caught\)/);
});
test('the judge is told how to word its free text, and still answers "who: player" for the engine', () => {
    const out = normalizePreflight({ checks: [{ who: 'player', action: 'pick the lock', risk: 'noise', difficulty: 'moderate', domain: 'stealth', target: '' }] }, 'Hero');
    assert.equal(out[0].kind, 'player');
});
