# Tests

No installs needed (Node 18 or newer). Run from the plugin folder:

    node --test tests/*.test.mjs        # the test suite (458 tests)
    node tests/mutants.mjs              # breakage check: 359 deliberate breakages, each must be caught by a failing test
    node tests/mutants.mjs G            # only the breakages whose id starts with G (growth)
    node tests/mutants.mjs --list       # what each breakage does

`mutants.mjs` copies the plugin to a temporary folder, breaks one thing (see `mutants.json`), runs the suite, and reports
`caught` or `SURVIVED`. A survivor means a rule that no test protects. It exits with a non-zero code if anything survives
or if a breakage no longer applies (`ANCHOR MISSING`: the code it targets was changed; update `mutants.json`).
The full run takes several minutes on one CPU core; use `JOBS=4 node tests/mutants.mjs` on a bigger machine.

`load.mjs` loads `index.js` outside SillyTavern by stubbing its two host imports. **Test-only:** it also replaces `openForm` with a recorder and exports the `dialog*` functions, so the dialogs' fields, previews and save logic can be tested without a browser (the real `openForm` is untouched in the plugin). The panel, dialogs and live LLM calls are not
covered here; see the checklist in `VST_TASKS.md`.

| File | Covers |
|---|---|
| `levels.test.mjs` | level engine, XP, work cap, level edits, codex, ledger, regression guard |
| `party_dice.test.mjs` | combat dice with levels, auto results, party, edits through snapshots / rebuild |
| `stage2.test.mjs` | settings, LitRPG, word rules, party share, away, NPC-check cap, simulator |
| `xp_mult.test.mjs` | combat XP multipliers, stronger-foe curve, presets, preview equals engine |
| `skills.test.mjs` | skill ranks, training rules, slots, regression guard |
| `growth.test.mjs` | NPC growth, level gap on stealth / physical checks |
| `xp_rework.test.mjs` | the limiter, kills counted, repeat-kill payouts, fight start, the editable XP table, every payout rate, quest XP, skill and growth rates |
| `disguise.test.mjs` | the impostor: what the narrator and the extractor are told, that the engine always uses the real level, persistence |
| `dialogs.test.mjs` | every settings dialog's fields, preview and save, **and that opening a dialog and saving without a change never alters a setting**; the panel |
| `export_import.test.mjs` | Export / Import: the file contents, a full round trip, older files, bad files, and that an import survives a swipe or a deleted message |
| `registry_edit.test.mjs` | registry v0.19: name matching, the pure edit functions, prompt selection and cap, settings group, source guards (confirm before delete, no import cycle) |
| `scene_plans.test.mjs` | plans on hold / dropped while an NPC is in the scene, activity stamps, the narrator and agendas views, the Cast header, settled threads |
| `ui_styles.test.mjs` | every class the whole panel renders (all sections, a full state) has a style rule |
| `identity.test.mjs` | one name per character: the shared matcher, resolving every kind of report, aliases and ignored names, the commit path |
| `merge.test.mjs` | merging two characters (tracker and registry), swipe safety, duplicate suggestions, the Cast buttons, export/import |
| `ignore.test.mjs` | removing and ignoring: removal everywhere, swipe/Rebuild safety, un-ignore, the Cast list and buttons |
| `threads.test.mjs` | open threads (extractor field, engine limits, ledgers, panel) and the Cast view |
| `manual_edits.test.mjs` | BUG-1: manual edits survive swipes and deletes (they fail without the fix) |
| `standing.test.mjs` | standing lines (extractor field, engine rules, narrator and extractor ledgers, panel) and the compact bond row |
| `focus.test.mjs` | the narrator ledger: who is in focus, one-line "other known", note tiers, trim levels, the state budget, the prompt meter, the drawer controls |
| `wounds.test.mjs` | wounds and the fight card: roll penalty, who gets hurt by which verified check, healing (quiet and treatment), hand edits, narrator/extractor text, the card, settings |
| `registry.test.mjs` | the Character registry module: module wiring and presets, settings carry-over, merging (locks, auto-lock, append-only facts, conflicts), relationships, prompt, parsing, injection and its gating, full extraction passes (repair, chat switch, edits during the call, no overlap), seeding, export/import, the panel markup and its CSS |
| `modules_ui.test.mjs` | the Modules tab, display preferences, settings storage, and the stylesheet (well-formed, every class styled, state rules present) |
