/** Small pure helpers shared by index.js and registry.js. */
export const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const isObj = (e) => !!e && typeof e === 'object' && !Array.isArray(e);
export const asArr = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]);
export function withTimeout(promise, ms, label) {
    let t;
    const timer = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label || 'operation'} timed out after ${Math.round(ms / 1000)}s`)), ms); });
    return Promise.race([promise, timer]).finally(() => clearTimeout(t));
}
export const newDebug = () => ({ key: null, idx: null, when: null, error: '', raw: '', system: '', user: '', attempts: 0, attemptLog: [] });

/** Start a clean diagnostic history for one extraction pass. */
export function resetDebugAttempts(dbg) {
    dbg.attempts = 0;
    dbg.error = '';
    dbg.raw = '';
    dbg.attemptLog = [];
}

/** Keep each retry's result together; the latest attempt also populates the legacy summary fields. */
export function recordDebugAttempt(dbg, attempt, raw, error = '') {
    const entry = { attempt, raw: String(raw ?? ''), error: String(error ?? '') };
    dbg.attemptLog ??= [];
    dbg.attemptLog.push(entry);
    dbg.raw = entry.raw;
    dbg.error = entry.error;
    return entry;
}

/* ---------- tolerant JSON: models (esp. fine-tunes on single-slot backends) ---------- */

/**
 * Basalt / Muse Glimmer channel dialect: `<|start|>assistant to=self<|message|> ... to=user<|message|> ANSWER`.
 * Reasoning lives in a `to=self` message and the answer in the last `to=user` one; with no `to=user`
 * message there is no answer yet. Strips channel headers and framing tokens so the JSON in the answer survives.
 */
export function stripChannels(text) {
    let t = String(text ?? '');
    const headers = [...t.matchAll(/to=([^<|\s]+)<\|message\|>/gi)];
    if (headers.length) {
        const userHeaders = headers.filter((h) => h[1].toLowerCase() === 'user');
        if (!userHeaders.length) return '';
        const last = userHeaders[userHeaders.length - 1];
        t = t.slice(last.index + last[0].length);
        // A trailing channel (reasoning / commentary after the answer) still has a body: cut at its header, complete or not.
        const next = t.search(/(?:^|\n)\s*(?:<\|start\|>\s*)?(?:assistant\s+)?to=[A-Za-z0-9_.\-]+(?:<\|message\|>)?/i);
        if (next >= 0) t = t.slice(0, next);
    } else {
        // Open header with no <|message|> yet (e.g. `<|start|>assistant to=user` at the very end): the framing token alone must not leak into the answer.
        t = t.replace(/^\s*(?:<\|start\|>\s*)?(?:assistant\s+)?to=[A-Za-z0-9_.\-]+\s*/i, '');
    }
    // Drop framing tokens, but never inside a quoted string: a `<|...|>` inside a JSON string value is data.
    let out = ''; let inStr = false; let esc_ = false;
    for (let i = 0; i < t.length; i++) {
        const c = t[i];
        if (inStr) {
            out += c;
            if (esc_) esc_ = false; else if (c === '\\') esc_ = true; else if (c === '"') inStr = false;
            continue;
        }
        if (c === '"') { inStr = true; out += c; continue; }
        if (c === '<' && t[i + 1] === '|') {
            const end = t.indexOf('|>', i + 2);
            if (end >= 0) { i = end + 1; continue; }
        }
        out += c;
    }
    return out.replace(/to=[^<|\s]*<\|message\|>/gi, '');
}

/** Reasoning / fence cleanup shared by every extractor parser: paired <think> blocks, an unclosed one (when it holds no JSON), ``` fences. */
export function cleanModelText(text) {
    let t = stripChannels(text);
    t = t.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
    const open = t.search(/<think(?:ing)?>/i);
    if (open >= 0) {
        const rest = t.slice(open);
        t = rest.includes('{') ? t.slice(0, open) + rest.replace(/<think(?:ing)?>/i, '') : t.slice(0, open);
    }
    return t.replace(/```(?:json|JSON)?/g, '').replace(/```/g, '');
}

/** Appends the missing closing brackets of a cut-off JSON fragment (also closes an open string / fills a trailing `:`). */
export function closeJson(s) {
    const stack = [];
    let inStr = false;
    let esc_ = false;
    for (const c of s) {
        if (inStr) { if (esc_) esc_ = false; else if (c === '\\') esc_ = true; else if (c === '"') inStr = false; continue; }
        if (c === '"') inStr = true;
        else if (c === '{') stack.push('}');
        else if (c === '[') stack.push(']');
        else if (c === '}' || c === ']') stack.pop();
    }
    let out = s;
    if (inStr) out += '"';
    out = out.replace(/[,\s]+$/, '');
    if (/:$/.test(out)) out += 'null';
    return out + stack.reverse().join('');
}

/** Loosens near-JSON into JSON: single-quoted strings, unquoted keys / bare string values, True/False/None. String contents are never rewritten. */
export function loosenJson(s) {
    let out = '';
    let i = 0;
    while (i < s.length) {
        const c = s[i];
        if (c === '"') {
            let j = i + 1;
            while (j < s.length) { if (s[j] === '\\') { j += 2; continue; } if (s[j] === '"') { j++; break; } j++; }
            out += s.slice(i, j); i = j; continue;
        }
        if (c === "'") {
            let j = i + 1; let buf = '"';
            while (j < s.length && s[j] !== "'") {
                if (s[j] === '\\' && j + 1 < s.length && ['\'', '\\', '"'].includes(s[j + 1])) { buf += s[j + 1]; j += 2; continue; }
                buf += s[j] === '"' ? '\\"' : s[j]; j++;
            }
            out += buf + '"'; i = j + 1; continue;
        }
        if (/[A-Za-z_$]/.test(c)) {
            let j = i;
            while (j < s.length && /[A-Za-z0-9_$]/.test(s[j])) j++;
            const word = s.slice(i, j);
            let k = j;
            while (k < s.length && /\s/.test(s[k])) k++;
            if (s[k] === ':') { out += `"${word}":`; i = k + 1; continue; } // unquoted key
            if (word === 'True') out += 'true';
            else if (word === 'False') out += 'false';
            else if (word === 'None') out += 'null';
            else if (k >= s.length || [',', '}', ']', '\n'].includes(s[k])) out += `"${word}"`; // bare string value
            else out += word;
            i = j; continue;
        }
        out += c; i++;
    }
    return out;
}

/** Parses one JSON candidate, repairing trailing commas, smart quotes, truncation and loose syntax in turn. Returns an object or null. */
export function parseJsonLoose(body) {
    const noTrail = (b) => b.replace(/,\s*([}\]])/g, '$1');
    const attempts = [
        (b) => b,
        noTrail,
        (b) => closeJson(noTrail(b)),
        (b) => closeJson(noTrail(b).replace(/[\u201C\u201D]/g, '"').replace(/[\u2018\u2019]/g, "'")),
        (b) => loosenJson(b),
        (b) => loosenJson(noTrail(b)),
        (b) => closeJson(loosenJson(noTrail(b))),
    ];
    for (const f of attempts) {
        try { const v = JSON.parse(f(body)); if (isObj(v)) return v; } catch { /* next repair */ }
    }
    return null;
}

/** Every `{...}` candidate in the cleaned text: { raw, complete } - balanced slice, or the rest of the text when cut off. */
export function scanJsonCandidates(text) {
    const t = cleanModelText(text);
    const cands = [];
    for (let start = 0; start < t.length; start++) {
        if (t[start] !== '{') continue;
        let depth = 0; let inStr = false; let esc_ = false; let end = -1;
        for (let i = start; i < t.length; i++) {
            const c = t[i];
            if (inStr) { if (esc_) esc_ = false; else if (c === '\\') esc_ = true; else if (c === '"') inStr = false; continue; }
            if (c === '"') inStr = true;
            else if (c === '{') depth++;
            else if (c === '}') { depth--; if (depth === 0) { end = i; break; } }
        }
        cands.push(end >= 0 ? { raw: t.slice(start, end + 1), complete: true } : { raw: t.slice(start), complete: false });
    }
    return cands;
}

/** First parsed JSON object in `text` carrying one of `wantKeys` (or the first parsed object when no keys are given). Complete candidates are tried before cut-off ones. */
export function extractJsonObjectLoose(text, wantKeys) {
    const want = wantKeys && wantKeys.length ? new Set(wantKeys) : null;
    let fallback = null;
    const ordered = [...scanJsonCandidates(text)].sort((a, b) => Number(b.complete) - Number(a.complete));
    for (const { raw } of ordered) {
        const obj = parseJsonLoose(raw);
        if (!obj) continue;
        if (!want || Object.keys(obj).some((k) => want.has(k))) return obj;
        fallback ??= obj;
    }
    return want ? null : fallback;
}

/** Settings-drawer builders: every setting is one aligned row (label left, control right); groups are collapsible. */
export const row = (label, ctl, title = '') => `<div class="ff5set_row"${title ? ` title="${esc(title)}"` : ''}><span class="ff5set_lbl">${label}</span>${ctl}</div>`;
export const chk = (id, on, label, title = '') => `<label class="ff5set_chk"${title ? ` title="${esc(title)}"` : ''}><input type="checkbox" id="${id}" ${on ? 'checked' : ''}><span>${label}</span></label>`;
export const nin = (id, min, max, val, step = 1) => `<input type="number" class="text_pole ff5set_num" id="${id}" min="${min}" max="${max}"${step !== 1 ? ` step="${step}"` : ''} value="${val}">`;
export const sel = (id, opts, cur) => `<select id="${id}" class="text_pole ff5set_ctl">${opts.map(([v, l]) => `<option value="${v}" ${Number(cur) === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
export const grp = (title, hint, body, open = false) => `<details class="ff5set_grp"${open ? ' open' : ''}><summary>${title}${hint ? ` <small>${hint}</small>` : ''}</summary><div class="ff5set_body">${body}</div></details>`;

const NAME_STOP = new Set(['the', 'mr', 'mrs', 'ms', 'dr', 'sir', 'lady', 'lord', 'miss', 'old', 'young']);
export const nameTokens = (n) => String(n).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w && !NAME_STOP.has(w));

/**
 * Which of `names` does `raw` mean? Not case-sensitive. After an exact match, a SHORTER form of exactly one name fits ("Aria" for "Aria Voss"); with
 * `longer` a LONGER form of exactly one name fits too ("Aria Voss" for "Aria"). Returns { name } | { ambiguous: true } (several fit) | {} (nobody).
 */
export function matchName(raw, names, { longer = true } = {}) {
    const t = String(raw ?? '').trim();
    if (!t) return {};
    const uniq = [...new Map([...names].reverse().filter(Boolean).map((n) => [n.toLowerCase(), n])).values()].reverse(); // the first spelling wins
    const exact = uniq.find((n) => n.toLowerCase() === t.toLowerCase());
    if (exact) return { name: exact };
    const rt = nameTokens(t);
    const fits = rt.length ? uniq.filter((n) => { const nt = nameTokens(n); return nt.length && (rt.every((w) => nt.includes(w)) || (longer && nt.every((w) => rt.includes(w)))); }) : [];
    return fits.length === 1 ? { name: fits[0] } : fits.length > 1 ? { ambiguous: true } : {};
}
