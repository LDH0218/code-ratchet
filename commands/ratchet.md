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

1. **Clear new red regressions first**: Run `check` (or `check --debt`). If any blocking regression fails, fix those violations first until `check` passes. (During edits, the passive `PreToolUse` gate blocks oversized net additions `> 5L` over file cap and projected regressions—`function-size`, `complexity`, `fragmentation`, `patterns`, `nested-button`, `thin-shim`, `placeholder`, and `boyScout` step-down—before disk write while isolating touched files per session; `Stop Hook` catches remaining regressions on modified files without clearing untouched legacy debt on pass-by.)
2. **Present the P0–P3 ROI Debt Board**: Once `check` passes, run `status --debt --repo-only` (or `check --debt`, add `--json` or `--out <file>` for large repos). If any frozen baselines or live `[yellow-zone]` debt remain, show the user the ROI-ordered P0–P3 table—item count, ROI, complexity/risk, expected reduction, and ready-made `surgical split hint` / `surgical fn hint`—and ask which tier(s) to tackle:
   - **P0 (Highest ROI · low complexity · zero risk)**: dead exports, test-only legacy exports (0 prod callers), local-only extra `export`, 1-line forwarding shims, placeholder stubs (including `tests/`), skipped/disabled tests (`testIntegrity`), duplicate functions.
   - **P1 (High ROI · low–medium complexity · local cleanup)**: anti-fragmentation items (prop/param bloat `> 12` props / `> 7` params, single-caller `*_helpers` / `*-sections` companion splits to merge back) and pattern debt (`rust-silent-discard`, `ts-explicit-any`, `ts-empty-catch`, `long-line`, etc.).
   - **P2 (Medium ROI · prioritize `HOT` churn)**: high-complexity functions (`> 40` logic / `> 65` `.tsx/.jsx`) and oversized functions (`> 180` lines logic / `> 300` `.tsx/.jsx`), ranked by 30-day git churn (`HOT` first; skip `COLD` stable files).
   - **P3 (Low ROI / Review · split `HOT` only or approve)**: oversized source files (cliff caps: `.tsx 750L`, `.ts/.js 700L`, `.rs/.go/.py 1100L`, `.css 800L`; ranked by 30-day git churn) and large stylesheets. **Exempting a cohesive `COLD` file is NOT shameful — fragmenting cohesive code just to chase zero watermarks IS.**
3. **Execute chosen tier(s) end-to-end in verified batches**: After the user confirms which tier(s) to clear (prioritize P0/P1; on P2/P3 touch `HOT` churn files only and skip or approve `COLD` cohesive files), work through the selected tier(s) in small cohesive batches:
   - Refactor one cohesive batch at a time (or merge back suspect single-caller companion splits!).
   - Run the project's test/build suite after **every batch** to verify zero regressions.
   - Run `code-ratchet check` after every batch so improved baselines auto-tighten and lock down in `.ratchet.json`.
   - Never chase zero watermarks by slicing cohesive code; explicitly propose `approve` / `ratchet-max-*` for cohesive `COLD` files.

- **Commands**: `check [--changed] [--readonly] [--debt] [--json]` (default), `status [--repo-only] [--debt] [--json]`, `approve [--dry-run]`, `install [--link]`, `uninstall` (pass `--out <file>` for large JSON reports).
- **Step-down & Test Rules**: `boyScout` step-down is active by default (`>= 10L` / `>= 2 complexity pts` per edit inside a watermarked function); to ban deprecated APIs across both prod & tests, add `tests` to custom `patterns[].roots` (ensure `config.ignore` does not exclude any targeted directory such as `scripts`).
- **Handling violations & hard anti-fragmentation red line**: On `[placeholder]` errors, replace lazy omission comments, TODO throws/macros, or empty exported stubs with real implementations. On `[test-integrity]` errors, fix failing tests instead of adding `.skip`/`#[ignore]`, `.only`, tautological assertions, or empty test bodies. On `[dead-exports]` errors, delete unused exports outright (or drop `export` if only used locally). On `[thin-shim]` or `[duplicate-code]`, prefer Hard Cutover or extracting a shared helper. On `[fragmentation]` errors (`> 7` params / `> 12` props) or `[fragmentation-warn]` single-caller companion files, merge forced splits back into the cohesive parent or pass a narrow domain model. On `[complexity]` errors, flatten deep nesting with early returns/guard clauses first. On `[file-size]` / `[function-size]`, extract only genuinely independent sub-domains with narrow interfaces—**HARD RED LINE: NEVER extract a single-caller helper/component passing ≥ 5 parameters/props, and NEVER create `*_helpers` / `*-parts` / `*-sections` files just to slice one transaction or render tree across files**. If code is genuinely cohesive (e.g., linear validation, protocol `match` dispatcher, composite UI view, stylesheet), keep it intact and propose `ratchet-max-lines` / `ratchet-max-fn-lines` / `ratchet-max-complexity` + `approve` instead of fragmenting it. Do NOT add unauthorized `ratchet-*` directives on uncommitted changes (`[anti-gaming]` prompts/blocks unless blessed by the user via `code-ratchet approve`).
