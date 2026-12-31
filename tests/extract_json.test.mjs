import test from 'node:test';
import assert from 'node:assert/strict';
import { vst } from './load.mjs';

const { extractJsonObject, stripBlocks } = vst;
const KEYS = ['location', 'bonds', 'notebook'];

/* The main extractor's parser must survive what fine-tuned reasoning models actually emit. */
test('plain, fenced and think-wrapped answers parse', () => {
    assert.deepEqual(extractJsonObject('{"location":"Dock","bonds":[],"notebook":[]}', KEYS), { location: 'Dock', bonds: [], notebook: [] });
    assert.equal(extractJsonObject('```json\n{"location":"Dock"}\n```', KEYS).location, 'Dock');
    assert.equal(extractJsonObject('<think>plan {draft}</think>{"location":"Dock"}', KEYS).location, 'Dock');
});
test('Basalt channel dialect: reasoning in to=self is dropped, the to=user message is the answer', () => {
    const raw = '<|start|>assistant to=self<|message|>{"draft": true} think aloud <|start|>assistant to=user<|message|>{"location":"Dock","bonds":[]}';
    assert.equal(extractJsonObject(raw, KEYS).location, 'Dock');
    assert.equal(extractJsonObject('<|start|>assistant to=self<|message|>still reasoning', KEYS), null, 'no to=user message yet');
});
test('Basalt channel edge cases: trailing reasoning after the answer, open header, commentary-only', () => {
    const withTail = '<|start|>assistant to=user<|message|>{"location":"Dock"}<|start|>assistant to=self<|message|>more reasoning {"location":"WRONG"}';
    assert.equal(extractJsonObject(withTail, KEYS).location, 'Dock');
    assert.equal(extractJsonObject('<|start|>assistant to=user', KEYS), null, 'open header with no <|message|> is no answer yet');
    assert.equal(extractJsonObject('<|start|>assistant to=commentary<|message|>just an update', KEYS), null, 'commentary-only reply has no answer');
    assert.equal(extractJsonObject('{"location":"A<|x|>B"}', KEYS).location, 'A<|x|>B', 'a framing token inside a string value is data');
});
test('stripBlocks: leaked reasoning-model framing is removed from narrator text, story kept', () => {
    assert.equal(stripBlocks('<|start|>assistant to=self<|message|>plan <think>secret</think><|start|>assistant to=user<|message|>The dock was quiet.'), 'The dock was quiet.');
});
test('loose syntax is repaired: trailing commas, single quotes, unquoted keys, Python booleans', () => {
    assert.equal(extractJsonObject('{"location":"Dock",}', KEYS).location, 'Dock');
    assert.equal(extractJsonObject("{'location': 'Dock', 'note': \"O'Brien\"}", ['location']).location, 'Dock');
    assert.equal(extractJsonObject('{location: "Dock", flag: True, other: None}', ['location']).location, 'Dock');
});
test('a cut-off answer is closed rather than lost', () => {
    assert.equal(extractJsonObject('{"location":"Dock","bonds":[{"npc":"Mi', KEYS).location, 'Dock');
    assert.equal(extractJsonObject('{"location":"Dock","bonds":', KEYS).location, 'Dock');
});
test('prose around the object is skipped and wantKeys picks the template, not an earlier object', () => {
    assert.equal(extractJsonObject('Here is my answer: {"location":"Dock"} done.', KEYS).location, 'Dock');
    assert.equal(extractJsonObject('{"draft":1} then {"location":"Dock"}', KEYS).location, 'Dock');
    assert.equal(extractJsonObject('{"other":1}', KEYS), null, 'no template key: rejected');
    assert.equal(extractJsonObject('no json at all', KEYS), null);
    assert.equal(extractJsonObject('', KEYS), null);
});
