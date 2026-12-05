---
name: ratchet
description: Run .ratchet.json quality checks and active ROI-tiered (P0-P3) debt clearing via /ratchet (check, status --debt, approve, install, uninstall).
argument-hint: "[check [--debt] | status [--debt] | approve]"
license: MIT
---

# /ratchet — Code Ratchet Guardrails & ROI Debt Clearer

Manage `.ratchet.json` baselines to freeze legacy technical debt during daily passive Stop-Hook checks, and actively clear frozen + `[yellow-zone]` technical debt by ROI tier (P0–P3) when invoked via `/ratchet`.

## Resolve CLI Runner

Locate the zero-dependency runner in this order (fast & offline-ready):
1. `"${CLAUDE_PLUGIN_ROOT}/bin/code-ratchet.mjs"` (Claude / Codex plugin)
2. `"$HOME/.code-ratchet/runtime/bin/code-ratchet.mjs"` (`code-ratchet install` runtime)
3. `"$HOME/.gemini/config/plugins/code-ratchet/bin/code-ratchet.mjs"` (Antigravity plugin)
4. Fallback: `npx code-ratchet`

## Active `/ratchet` Workflow (ROI-Tiered Debt Clearing)

Passive hooks stay restrained: `PreToolUse` blocks oversized net additions (`> 5` lines over cap, prompting delete/extract first with `surgical split hint`) and new `placeholder` stubs before disk write, while `Stop Hook` blocks remaining regressions on modified files and never clears untouched legacy debt on pass-by. When the user actively invokes `/ratchet`:

1. **Fix new red regressions first**: Run `check` (auto-initializes empty repos, auto-upgrades outdated rules, blocks regressions, and auto-tightens improved baselines unless `--readonly` or `CI=true`). Resolve any blocking errors until `check` passes.
2. **Audit remaining debt by ROI (P0 → P3)**: Run `status --debt --repo-only` (or `check --debt`; use `--json` or `--out <file>` for large repos). If frozen baselines or live `[yellow-zone]` items remain, present the P0–P3 ROI debt board—item counts, ROI, complexity/risk, expected reduction, and `surgical split hint` / `surgical fn hint`—and ask the user which tier(s) to clear:
   - **P0 (Highest ROI · low complexity · zero risk)**: dead exports, local-only extra `export`, 1-line forwarding shims, placeholder stubs, duplicate functions.
   - **P1 (High ROI · low–medium complexity · local cleanup)**: pattern debt (`rust-silent-discard`, `ts-explicit-any`, `ts-empty-catch`, `long-line`, etc.).
   - **P2 (Medium ROI · medium–high complexity · selective logic refactoring)**: high-complexity functions (`> 35` logic / `> 55` `.tsx/.jsx`) & oversized functions (`> 150` lines logic / `> 260` `.tsx/.jsx`, with `surgical fn hint`).
   - **P3 (Low ROI / Review · high complexity · cohesive split or human approve)**: oversized source files (with `surgical split hint`) & large stylesheets (high cohesion—do not fragment; consider `ratchet-max-lines` + `approve`).
3. **Clear chosen tier(s) end-to-end in verified batches**: Prioritize P0/P1; be selective on P2/P3 (never chase zero watermarks by fragmenting cohesive code). Once the user confirms the selected tier(s), execute them in small cohesive batches:
   - Refactor in small cohesive batches (following `surgical split hint` / `surgical fn hint` where useful).
   - Run the repository's test/build checks after **every batch** to verify zero behavior regression.
   - Run `code-ratchet check` after every batch so improved baselines auto-tighten and lock into `.ratchet.json`.
   - Keep going until every item in the chosen tier(s) drops below default ceilings or is explicitly approved by the user.

## CLI Commands

- `check [dir] [--changed] [--readonly] [--debt] [--json]` — Daily gate: check regressions, auto-tighten baselines, and optionally emit the P0–P3 ROI debt report.
- `status [dir] [--repo-only] [--debt] [--verbose] [--json]` — Inspect repo ratchet health, P0–P3 ROI debt tiers (`--debt`), and local AI harness hook installation.
- `approve [dir] [--dry-run]` — Human sign-off: bless explicitly added `ratchet-*` directives and re-sample baselines after manual rule edits.
- `install [--link] [options]` / `uninstall [options]` — Install, live-link, or cleanly remove local AI harness hooks.
- **Output hygiene**: CLI caps terminal lists by default; pass `--out <file>` to write full JSON reports to disk without flooding context, or `--verbose` when needed.

## Resolution & Escape Hatches

On `[placeholder]` violations, replace lazy omission comments, `todo!()`/`throw new Error("TODO")`, or empty exported stubs with real code. On `[dead-exports]` violations, delete unused legacy exports outright (or drop `export` when only used locally). On `[thin-shim]` or `[duplicate-code]` warnings/errors, prefer Hard Cutover or extracting a single shared helper instead of keeping forwarding shims or copy-pasted functions. On `[complexity]` violations, flatten deep nesting with early returns / guard clauses first. On `[file-size]` / `[function-size]` violations, extract only genuinely independent sub-domains with narrow interfaces (guided by `surgical split hint` / `surgical fn hint`)—**HARD ANTI-FRAGMENTATION RED LINE: NEVER extract a single-caller helper/component passing ≥ 5 parameters/props, and NEVER create `*_helpers` / `*-parts` / `*-sections` files just to slice one transaction or render tree across files**. If a module, linear validator, protocol `match` dispatcher, composite UI view, or stylesheet is genuinely cohesive, keep it intact and ask the user before adding an exemption. Uncommitted directive additions trigger `ask` in `PreToolUse` and are blocked by `[anti-gaming]` against Git `HEAD`; only when the user explicitly approves, add the directive and run `approve` to bless it:
- File header (first 10 lines): `// ratchet-max-lines: <N>` or `// ratchet-ignore-file`
- Above function signature: `// ratchet-max-fn-lines: <N>` or `// ratchet-max-complexity: <N>`
- Single intentional line: `ratchet-ignore:<rule-id>` (e.g., `ratchet-ignore:dead-exports`, `ratchet-ignore:thin-shim`, `ratchet-ignore:placeholder`, `ratchet-ignore:duplicate-code`, or `ratchet-ignore`)
