// Breakage check: deliberately breaks the plugin in many specific ways (tests/mutants.json) and runs the test suite on each broken copy.
// A broken copy that still passes every test is a SURVIVOR: a guarantee that no test protects.
//   node tests/mutants.mjs            run all (in parallel)
//   node tests/mutants.mjs G          run the ones whose id starts with G
//   node tests/mutants.mjs --list     list them
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mutants = JSON.parse(fs.readFileSync(path.join(root, 'tests', 'mutants.json'), 'utf8'));
const arg = process.argv[2];
if (arg === '--list') { for (const m of mutants) console.log(`${m.id.padEnd(4)} ${m.what}`); process.exit(0); }
const chosen = arg ? mutants.filter((m) => m.id.startsWith(arg)) : mutants;
const JOBS = Math.max(1, Math.min(8, Number(process.env.JOBS) || os.cpus().length));

const runTests = (dir) => new Promise((resolve) => {
    const files = fs.readdirSync(path.join(dir, 'tests')).filter((f) => f.endsWith('.test.mjs')).map((f) => `tests/${f}`);
    const p = spawn(process.execPath, ['--test', ...files], { cwd: dir });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', () => resolve({ pass: Number(out.match(/^# pass (\d+)/m)?.[1] ?? NaN), fail: Number(out.match(/^# fail (\d+)/m)?.[1] ?? NaN) }));
});

const base = await runTests(root);
console.log(`unmodified plugin: ${base.pass} passed, ${base.fail} failed (running ${chosen.length} breakages, ${JOBS} at a time)`);
if (base.fail !== 0 || !(base.pass > 0)) { console.log('The unmodified plugin must pass its tests first.'); process.exit(2); }

const results = new Array(chosen.length);
let next = 0;
async function worker() {
    while (next < chosen.length) {
        const i = next++;
        const m = chosen[i];
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vst-mut-'));
        for (const f of ['index.js', 'registry.js', 'util.js', 'style.css', 'manifest.json']) fs.copyFileSync(path.join(root, f), path.join(dir, f));
        fs.cpSync(path.join(root, 'tests'), path.join(dir, 'tests'), { recursive: true });
        const file = m.file || 'index.js'; // a breakage can target the stylesheet as well
        const src = fs.readFileSync(path.join(dir, file), 'utf8');
        if (!src.includes(m.old)) results[i] = { m, status: 'MISSING' };
        else {
            fs.writeFileSync(path.join(dir, file), src.replace(m.old, () => m.new));
            const r = await runTests(dir);
            results[i] = { m, status: r.fail > 0 ? 'caught' : 'SURVIVED', fail: r.fail };
        }
        fs.rmSync(dir, { recursive: true, force: true });
    }
}
await Promise.all(Array.from({ length: JOBS }, worker));

let caught = 0; const bad = [];
for (const { m, status, fail } of results) {
    if (status === 'caught') { caught++; console.log(`${m.id.padEnd(4)} caught (${fail} failing)  ${m.what}`); }
    else { bad.push(`${m.id} ${status}: ${m.what}`); console.log(`${m.id.padEnd(4)} ${status.padEnd(18)} ${m.what}`); }
}
console.log(`\n${caught}/${chosen.length} breakages caught${bad.length ? `\nPROBLEMS:\n  ${bad.join('\n  ')}` : ''}`);
process.exit(bad.length ? 1 : 0);
