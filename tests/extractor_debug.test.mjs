import test from 'node:test';
import assert from 'node:assert/strict';
import { newDebug, resetDebugAttempts, recordDebugAttempt } from '../util.js';

test('a successful retry clears the current error but preserves the rejected attempt', () => {
    const dbg = newDebug();

    resetDebugAttempts(dbg);
    dbg.attempts = 1;
    recordDebugAttempt(dbg, 1, '{"location":"Dock"}', 'template not followed (missing: bonds, notebook)');

    dbg.attempts = 2;
    recordDebugAttempt(dbg, 2, '{"location":"Dock","bonds":[],"notebook":[]}', '');

    assert.equal(dbg.attempts, 2);
    assert.equal(dbg.error, '', 'the latest attempt succeeded, so the current error must be clear');
    assert.equal(dbg.raw, '{"location":"Dock","bonds":[],"notebook":[]}', 'legacy raw field follows the latest attempt');
    assert.deepEqual(dbg.attemptLog, [
        { attempt: 1, raw: '{"location":"Dock"}', error: 'template not followed (missing: bonds, notebook)' },
        { attempt: 2, raw: '{"location":"Dock","bonds":[],"notebook":[]}', error: '' },
    ], 'the failed attempt remains available with its own response and error');
});

test('starting a new extraction pass clears the previous pass history', () => {
    const dbg = newDebug();
    recordDebugAttempt(dbg, 1, '{"old":true}', 'old failure');
    dbg.attempts = 1;

    resetDebugAttempts(dbg);

    assert.equal(dbg.attempts, 0);
    assert.equal(dbg.error, '');
    assert.equal(dbg.raw, '');
    assert.deepEqual(dbg.attemptLog, []);
});

test('a failed attempt keeps its raw response and its own error together', () => {
    const dbg = newDebug();
    resetDebugAttempts(dbg);

    recordDebugAttempt(dbg, 1, '{"partial":true}', 'invalid template');

    assert.equal(dbg.error, 'invalid template');
    assert.equal(dbg.raw, '{"partial":true}');
    assert.deepEqual(dbg.attemptLog[0], { attempt: 1, raw: '{"partial":true}', error: 'invalid template' });
});
