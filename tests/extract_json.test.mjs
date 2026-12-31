import test from 'node:test';
import assert from 'node:assert/strict';
import { vst } from './load.mjs';

const { extractJsonObject } = vst;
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
