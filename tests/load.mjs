// Loads ../index.js (+ registry.js, util.js) outside SillyTavern by stubbing the SillyTavern imports.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const stubs = `
globalThis.__vstCtx ||= { chatMetadata: {}, name1: 'Hero', chat: [], saveMetadataDebounced() {}, setExtensionPrompt() {} };
const getContext = () => globalThis.__vstCtx;
const extension_settings = globalThis.__vstExt ||= {};
// TEST-ONLY: SillyTavern provides the toastr notification global; tests record what was shown in globalThis.__toasts.
globalThis.toastr ||= Object.fromEntries(['info', 'success', 'warning', 'error'].map((k) => [k, (...a) => { (globalThis.__toasts ||= []).push([k, ...a]); }]));
// TEST-ONLY: handlers the plugin registers are kept in globalThis.__vstHandlers[eventName], so a test can fire a real SillyTavern event.
const eventSource = { on(ev, fn) { ((globalThis.__vstHandlers ||= {})[ev] ||= []).push(fn); }, makeFirst() {} };
const event_types = new Proxy({}, { get: (_, k) => String(k) });
const extension_prompt_roles = { SYSTEM: 0 };
const extension_prompt_types = { IN_PROMPT: 0, IN_CHAT: 1 };
const saveSettingsDebounced = () => {};
`;
// The plugin is three files (index.js, registry.js, util.js). They are copied into a temp folder with the host imports
// ('../../../extensions.js', '../../../../script.js') pointed at a stub module, and index.js imported from there.
const read = (f) => fs.readFileSync(path.join(here, '..', f), 'utf8');
const toStub = (code) => code.replace(/^(import .* from )'\.\.\/\.\.\/\.\.\/(?:\.\.\/)?[\w.]+';$/gm, "$1'./host_stubs.mjs';");
let src = toStub(read('index.js'));
// TEST-ONLY: the dialogs need a browser, so openForm is replaced by a recorder (globalThis.__formSpec = what the dialog asked for) and the
// dialog functions are exported. This lets the tests run each dialog's fields, live preview and save logic without a DOM.
src = src.replace(/^export function openForm\(\{[^}]*\}\) \{/m, "export function openForm(spec) { globalThis.__formSpec = spec; }\nfunction __domOpenForm_unused({ title, intro = '', fields, submit = 'Save', live, onSubmit }) {");
src = src.replace(/^function (dialog\w+)\(/gm, 'export function $1(');
src = src.replace(/^function wireEvents\(/m, 'export function wireEvents(');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), `vst_under_test_${process.pid}_`));
fs.writeFileSync(path.join(dir, 'host_stubs.mjs'), stubs.replace(/^const /gm, 'export const '));
fs.writeFileSync(path.join(dir, 'util.js'), read('util.js'));
fs.writeFileSync(path.join(dir, 'registry.js'), toStub(read('registry.js')));
fs.writeFileSync(path.join(dir, 'index.js'), src);
export const vst = await import(pathToFileURL(path.join(dir, 'index.js')).href);
fs.rmSync(dir, { recursive: true, force: true });
