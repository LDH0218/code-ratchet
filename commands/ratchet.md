---
description: Run code-ratchet regression checks, ROI-tiered P0-P3 debt clearing, explicit approvals, or harness status
argument-hint: "[check [--debt] | status [--debt] | approve]"
---

Run `code-ratchet` for the current workspace (default `check` auto-initializes empty repos, auto-upgrades rules, blocks new regressions, and auto-tightens improved baselines):

```bash
RATCHET_ARGS="${ARGUMENTS:-check}"
if [ -n "${CLAUDE_PLUGIN_ROOT:-}" ] && [ -f "${CLAUDE_PLUGIN_ROOT}/bin/code-ratchet.mjs" ]; then
  node "${CLAUDE_PLUGIN_ROOT}/bin/code-ratchet.mjs" $RATCHET_ARGS
elif [ -f "$HOME/.code-ratchet/runtime/bin/code-ratchet.mjs" ]; then
  node "$HOME/.code-ratchet/runtime/bin/code-ratchet.mjs" $RATCHET_ARGS
elif [ -f "$HOME/.gemini/config/plugins/code-ratchet/bin/code-ratchet.mjs" ]; then
  node "$HOME/.gemini/config/plugins/code-ratchet/bin/code-ratchet.mjs" $RATCHET_ARGS
else
  npx code-ratchet $RATCHET_ARGS
fi
```

### Active `/ratchet` Workflow (ROI-Tiered Debt Clearer)

1. **Clear new red regressions first**: Run `check` (or `check --debt`). If any blocking regression fails, fix those violations first until `check` passes. (During edits, the passive `PreToolUse` gate blocks oversized net additions `> 5L` before write—encouraging delete/extract first—and blocks new `placeholder` stubs; `Stop Hook` catches remaining regressions on modified files without clearing untouched legacy debt on pass-by.)
2. **Present the P0–P3 ROI Debt Board**: Once `check` passes, run `status --debt --repo-only` (or `check --debt`, add `--json` or `--out <file>` for large repos). If any frozen baselines or live `[yellow-zone]` debt remain, show the user the ROI-ordered P0–P3 table—item count, ROI, complexity/risk, expected reduction, and ready-made `surgical split hint` / `surgical fn hint`—and ask which tier(s) to tackle:
   - **P0 (Highest ROI · low complexity · zero risk)**: dead exports, local-only extra `export`, 1-line forwarding shims, placeholder stubs, duplicate functions.
   - **P1 (High ROI · low–medium complexity · local cleanup)**: pattern debt (`rust-silent-discard`, `ts-explicit-any`, `ts-empty-catch`, `long-line`, etc.).
   - **P2 (Medium ROI · medium–high complexity · selective logic refactoring)**: high-complexity functions (`> 35` logic / `> 55` `.tsx/.jsx`) and oversized functions (`> 150` lines logic / `> 260` `.tsx/.jsx`, with `surgical fn hint`).
   - **P3 (Low ROI / Review · high complexity · cohesive split or human approve)**: oversized source files (with `surgical split hint`) and large stylesheets (keep cohesive; prefer `ratchet-max-lines` + `approve` instead of splitting).
3. **Execute chosen tier(s) end-to-end in verified batches**: After the user confirms which tier(s) to clear (prioritize P0/P1; be selective on P2/P3), work through the selected tier(s) in small cohesive batches:
   - Refactor one cohesive batch at a time (guided by `surgical split hint` / `surgical fn hint`).
   - Run the project's test/build suite after **every batch** to verify zero regressions.
   - Run `code-ratchet check` after every batch so improved baselines auto-tighten and lock down in `.ratchet.json`.
   - Continue until every item in the chosen tier(s) is back below the default ceiling or explicitly resolved via user-approved exemption.

- **Commands**: `check [--changed] [--readonly] [--debt] [--json]` (default), `status [--repo-only] [--debt] [--json]`, `approve [--dry-run]`, `install [--link]`, `uninstall` (pass `--out <file>` for large JSON reports).
- **Handling violations & hard anti-fragmentation red line**: On `[placeholder]` errors, replace lazy omission comments, TODO throws/macros, or empty exported stubs with real implementations. On `[dead-exports]` errors, delete unused exports outright (or drop `export` if only used locally). On `[thin-shim]` or `[duplicate-code]`, prefer Hard Cutover or extracting a shared helper. On `[complexity]` errors, flatten deep nesting with early returns/guard clauses first. On `[file-size]` / `[function-size]`, extract only genuinely independent sub-domains with narrow interfaces—**HARD RED LINE: NEVER extract a single-caller helper/component passing ≥ 5 parameters/props, and NEVER create `*_helpers` / `*-parts` / `*-sections` files just to slice one transaction or render tree across files**. If code is genuinely cohesive (e.g., linear validation, protocol `match` dispatcher, composite UI view, stylesheet), keep it intact and propose `ratchet-max-lines` / `ratchet-max-fn-lines` / `ratchet-max-complexity` + `approve` instead of fragmenting it. Do NOT add unauthorized `ratchet-*` directives on uncommitted changes (`[anti-gaming]` prompts/blocks unless blessed by the user via `code-ratchet approve`).
