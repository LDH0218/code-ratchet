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

### Active `/ratchet` Workflow (Hard Cutover & ROI Debt Clearer)

**Cleanup Discipline**: Act strictly in subtraction/hardening mode — do **not** sneak in new product features while cleaning, and delete any scratch scripts/files before finishing.

1. **Clear new red regressions first & calibrate commit boundaries**: Run `check` (or `check --debt`). If any blocking regression fails, fix those violations first until `check` passes. If `check` reports `[commit-calibration]` (or `commit.calibrated !== true` in `.ratchet.json`), read the repo's `AGENTS.md` / `README.md` / directory tree, refine `commit.modules` in `.ratchet.json` (separating independent business domains, isolating high-risk `infra`/`ops`/`auth` layers, splitting sub-domains such as `execution` vs `research`, and mapping test paths), set `commit.calibrated = true`, and run `code-ratchet install --git-hook .` so Git `pre-commit` + `commit-msg` hooks enforce the calibrated boundaries. (Two-stage guardrails: `PreToolUse` stays fast & deadlock-free—blocking zero-mid-state file hazards plus strict `git commit` gate blocking `--no-verify`, bulk `git add -A`/`.`, mixed-module staging, and mismatched commit messages—while `Stop Hook` enforces turn-end coherence across `function-size`, `complexity`, `fragmentation`, `thin-shim`, `long-line`, cross-file `hardcoding`, `dead-exports`, `duplicate-code`, and all `boyScout` step-downs.)
2. **Present the P0–P3 ROI Debt Board & dual-track residue**: Once `check` passes, run `status --debt --repo-only` (or `check --debt`, add `--json` or `--out <file>` for large repos). If any frozen baselines, live `[yellow-zone]` debt, or dual-track `*_v1` / `legacy_*` business paths remain, show the ROI-ordered P0–P3 table—item count, ROI, expected reduction, and `surgical split hint` / `surgical fn hint`—and confirm scope:
   - **P0 (Highest ROI · low complexity · zero risk)**: dead exports (0 refs anywhere), 1-line forwarding shims, placeholder stubs (including `tests/`), skipped/disabled tests (`testIntegrity`), duplicate functions, local-only extra `export`.
   - **P1 (High ROI · low–medium complexity · local cleanup)**: hardcoding/config drift (personal paths, fixed `localhost:PORT`, silent env fallbacks, multi-file env/URL/model/config-path drift), anti-fragmentation items (prop/param bloat `> 12` props / `> 7` params, single-caller `*_helpers` / `*-sections` companion splits to merge back), and pattern debt (`rust-silent-discard`, `ts-explicit-any`, `ts-empty-catch`, `long-line`, etc.).
   - **P2 (Medium ROI · prioritize `HOT` churn)**: high-complexity functions (`> 40` logic / `> 65` `.tsx/.jsx`) and oversized functions (`> 180` lines logic / `> 300` `.tsx/.jsx`), ranked by 30-day git churn (`HOT` first; skip `COLD` stable files).
   - **P3 (Low ROI / Review · split `HOT` only, review or approve)**: oversized source files (cliff caps: `.tsx 750L`, `.ts/.js 700L`, `.rs/.go/.py 1100L`, `.css 800L`; ranked by 30-day git churn), large stylesheets, and `test-only-export` review items (`[no-prod-ref]` / `[internal-tested]` — verify whether unwired domain API, contract fixture, or obsolete test-only legacy before deleting). **Exempting a cohesive `COLD` file is NOT shameful — fragmenting cohesive code just to chase zero watermarks IS.**
3. **Execute Hard Cutover in verified batches & seal recurring drift**: After confirming scope (prioritize P0/P1 & dual-track deletions; on P2/P3 touch `HOT` churn files only and skip or approve `COLD` cohesive files):
   - Default to **Hard Cutover**: migrate active callers to the canonical path and physically delete legacy modules, `*_v1`/`legacy_*` paths, `tmp_*`/`debug_*` artifacts, and silent fallback branches.
   - Refactor/delete one cohesive batch at a time (or merge back suspect single-caller companion splits).
   - Run the project's build / typecheck / test suite after **every batch** to verify zero regressions.
   - Run `code-ratchet check` after every batch so improved baselines auto-tighten and lock down in `.ratchet.json`.
   - **Seal recurring drift (`>= 2` occurrences)**: encode repeated bad patterns or forbidden imports directly into `.ratchet.json` `patterns[]` (with `FIX:` guidance) or project lint/architecture tests.
   - Never chase zero watermarks by slicing cohesive code; explicitly propose `approve` / `ratchet-max-*` for cohesive `COLD` files.

- **Commands**: `check [--changed] [--readonly] [--debt] [--json]` (default), `status [--all] [--repo-only] [--debt] [--json]`, `commit-plan [dir] [--json]`, `approve [--dry-run]`, `install [--link]`, `uninstall` (pass `--out <file>` for large JSON reports).
- **Atomic Commit Discipline**: Before committing multi-file work, run `code-ratchet commit-plan` and stage/verify one module batch at a time (`git add <batch files>`) with `<type>(<scope>): <subject>` + `Why:` / `Changes:` / `Verified:` body matching the staged scope (never `git add -A && git commit` across modules or `--no-verify`).
- **Step-down & Test Rules**: `boyScout` step-down is active by default (`>= 10L` / `>= 2 complexity pts` per edit inside a watermarked function, plus `>= 1` legacy `hardcoding` hit / spread reduction whenever editing a file with frozen hardcoding debt); to ban deprecated APIs across both prod & tests, add `tests` to custom `patterns[].roots` (ensure `config.ignore` does not exclude any targeted directory such as `scripts`).
- **Handling violations & hard anti-fragmentation red line**: On `[placeholder]` errors, replace lazy omission comments, TODO throws/macros, or empty exported stubs with real implementations. On `[hardcoding]` errors, keep static shared URLs/paths/models in a single domain constants module (do NOT invent new env vars for static facts), centralize env-dependent settings in one `env/config` entrypoint (or `hardcoding.configEntry` if declared) with Crash Early validation (never bypass via `if`/ternary/temp-var fallbacks), use dynamic ports (`:0`) or `os.homedir()` for local paths, and ask the user to approve `ratchet-ignore:hardcoding` only for genuinely fixed local defaults. On `[test-integrity]` errors, fix failing tests instead of adding `.skip`/`#[ignore]`, `.only`, tautological assertions, or empty test bodies. On `[dead-exports]` errors, delete unused exports outright (or drop `export` if only used locally). On `[thin-shim]` or `[duplicate-code]`, prefer Hard Cutover or extracting a shared helper. On `[fragmentation]` errors (`> 7` params / `> 12` props) or `[fragmentation-warn]` single-caller companion files, merge forced splits back into the cohesive parent or pass a narrow domain model. On `[complexity]` errors, flatten deep nesting with early returns/guard clauses first. On `[file-size]` / `[function-size]`, extract only genuinely independent sub-domains with narrow interfaces—**HARD RED LINE: NEVER extract a single-caller helper/component passing ≥ 5 parameters/props, and NEVER create `*_helpers` / `*-parts` / `*-sections` files just to slice one transaction or render tree across files**. If code is genuinely cohesive (e.g., linear validation, protocol `match` dispatcher, composite UI view, stylesheet), keep it intact and propose `ratchet-max-lines` / `ratchet-max-fn-lines` / `ratchet-max-complexity` + `approve` instead of fragmenting it. Do NOT add unauthorized `ratchet-*` directives on uncommitted changes (`[anti-gaming]` prompts/blocks unless blessed by the user via `code-ratchet approve`).
