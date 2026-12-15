---
name: ratchet
description: Run .ratchet.json quality checks, active Hard Cutover garbage collection, and ROI-tiered (P0-P3) debt clearing via /ratchet (check, status --debt, approve, install, uninstall).
argument-hint: "[check [--debt] | status [--debt] | approve]"
license: MIT
---

# /ratchet — Code Ratchet Guardrails & Hard Cutover Debt Clearer

Manage `.ratchet.json` baselines during daily passive Hook checks, and when invoked via `/ratchet`, execute **pure-subtraction Hard Cutover cleanup** across frozen debt, `[yellow-zone]` items (P0–P3), and dual-track legacy paths.

## Resolve CLI Runner

Locate the zero-dependency runner in this order (fast & offline-ready):
1. `"${CLAUDE_PLUGIN_ROOT}/bin/code-ratchet.mjs"` (Claude / Codex plugin)
2. `"$HOME/.code-ratchet/runtime/bin/code-ratchet.mjs"` (`code-ratchet install` runtime)
3. `"$HOME/.gemini/config/plugins/code-ratchet/bin/code-ratchet.mjs"` (Antigravity plugin)
4. Fallback: `npx code-ratchet`

## Active `/ratchet` Workflow (Hard Cutover & ROI Debt Clearing)

Passive hooks enforce a two-stage gate automatically (`PreToolUse` blocks zero-mid-state single-file hazards—`protected-path`, semantic `.ratchet.json` `anti-gaming` (silently allowing tightening/calibration/adding `boundaries` while prompting `ask` only on relaxations), `file-size` dumps, `placeholder`, `test-integrity`, single-file `hardcoding` (flagging secrets/endpoints/model literals while allowing benign tuning knobs like `PORT`/`TIMEOUT_MS`), newly introduced single-file `boundaries` violations (including flat-root `content.js` targets, `encapsulate` deep imports, and direct 1-hop `denyTransitive` hits, even to uncreated targets) while allowing existing baseline edges, non-cosmetic `patterns`, `nested-button`, and `*ForTest(s)` backdoors—without deadlocking multi-step refactors; `Stop Hook` enforces turn-end `function-size`, `complexity`, `fragmentation`, `thin-shim`, `long-line`, cross-file `hardcoding`, `dead-exports`, `duplicate-code`, full-graph `boundaries` (`deny`/`allow`, `encapsulate`, multi-hop `denyTransitive`, and Tarjan `noCycles` with `ignoreTypeImports: true` by default and Go grouped by package dir), and net-delta `boyScout` step-downs where tiny zero-delta or unrelated-line edits warn instead of blocking atomic commits). When the user actively invokes `/ratchet`:

**Cleanup Discipline**: Act strictly in subtraction/hardening mode — do **not** sneak in new product features during cleanup, and remove any one-off scratch scripts/reports before finishing.

1. **Fix new red regressions first & calibrate commit boundaries**: Run `check` (auto-initializes repos scoped to detected languages, auto-upgrades outdated rules, blocks regressions, and auto-tightens improved baselines unless `--readonly` or `CI=true`). Resolve any blocking errors until `check` passes. If `check` reports `[commit-calibration]` (or `commit.calibrated !== true` in `.ratchet.json`), inspect the repo's `AGENTS.md` / `README.md` / directory layout, refine `commit.modules` in `.ratchet.json` at **independent domain / infra-layer granularity** (isolating distinct business domains and `infra`/`ops`/`auth` layers, mapping `testPaths` where filenames differ from module names — **anti-over-splitting rule: keep a cohesive domain's call chain `config -> runner -> execution -> test` in one scope instead of splitting into competing sub-scopes**), set `commit.calibrated = true`, and run `code-ratchet install --git-hook .` so local Git `pre-commit` + `commit-msg` hooks enforce the calibrated boundaries.
2. **Audit remaining debt by ROI (P0 → P3) & dual-track residue**: Run `status --debt --repo-only` (or `check --debt`; use `--json` or `--out <file>` for large repos). Present the P0–P3 ROI debt board—item counts, ROI, expected reduction, `surgical split hint` / `surgical fn hint`—plus any spotted dual-track / `*_v1` / `legacy_*` business paths still wired across modules, and confirm scope with the user:
   - **P0 (Highest ROI · low complexity · zero risk)**: dead exports (0 refs anywhere across JS/TS plus conservative Python/Rust/Go), 1-line forwarding shims (JS/TS + Python/Rust/Go), placeholder stubs (including `tests/`), skipped/disabled tests (`testIntegrity`), duplicate functions, local-only extra `export`.
   - **P1 (High ROI · low–medium complexity · local cleanup)**: architecture `boundaries` debt (frozen/warn forbidden edges & circular dependencies `boundaries:cycle`), hardcoding/config drift (personal paths, fixed `localhost:PORT`, silent env fallbacks, multi-file env/URL/model/config-path drift), doc drift (`doc-sync:path`, `doc-sync:script`, `doc-sync:handoff`, `doc-bloat`), anti-fragmentation items (prop/param bloat `> 12` props / `> 7` params, single-caller `*_helpers` / `*-sections` companion splits to merge back), and polyglot pattern debt (`rust-silent-discard`, `ts-explicit-any`, `ts-empty-catch`, `cpp-empty-catch`, `svg-inline-bloat`, `long-line`, etc.).
   - **P2 (Medium ROI · prioritize `HOT` churn)**: high-complexity functions (`> 40` logic / `> 65` `.tsx/.jsx`) & oversized functions (`> 180` lines logic / `> 300` `.tsx/.jsx`), ranked by 30-day git churn (`HOT` first; skip `COLD` stable files).
   - **P3 (Low ROI / Review · split `HOT` only, review or approve)**: oversized source files (cliff caps: `.tsx 750L`, `.ts/.js 700L`, `.c/.cc/.cpp/.cxx/.h/.hpp 900L`, `.rs/.go/.py 1100L`, `.css 800L`; ranked by 30-day git churn), large stylesheets, and `test-only-export` review items (`[no-prod-ref]` / `[internal-tested]` — verify whether unwired domain API, contract fixture, or obsolete test-only legacy before deleting). **Exempting a cohesive `COLD` file is NOT shameful — fragmenting cohesive code just to chase zero watermarks IS.**
3. **Clear via Hard Cutover in verified batches & seal recurring drift**:
   - **Hard Cutover by default**: Migrate remaining callers to the single canonical path and physically delete legacy modules, `*_v1` / `legacy_*` wrappers, `tmp_*`/`debug_*` files, and obsolete fallback branches—never leave compatibility shims or silent `catch` fallbacks behind.
   - Refactor/delete in small cohesive batches (or merge back suspect single-caller companion splits).
   - Run the repository's build / typecheck / test suite after **every batch** (exit code 0).
   - Run `code-ratchet check` after every batch so improved baselines auto-tighten and lock into `.ratchet.json`.
   - **Seal recurring drift (`>= 2` occurrences)**: Harden repeat seam, layering, or runtime regressions in strict priority order: (1) Single Source of Truth / strong types → (2) `.ratchet.json` `boundaries` (`rules` with `fromNot`/`deny`/`allow`/`denyTransitive` taint tracking, `encapsulate` module facade locks, and `noCycles`), `patterns[]`, or `oxlint` rules → (3) end-to-end contract tests:
     ```json
     // .ratchet.json -> patterns[]
     { "id": "ban-legacy-api", "pattern": "\\blegacySyncCall\\(", "roots": ["src", "tests"], "extensions": [".js", ".mjs", ".ts"], "message": "Deprecated sync helper. FIX: call asyncHelper() instead." }
     ```
     Run `code-ratchet check .` (or `code-ratchet approve` if freezing legacy occurrences in baseline) so the rule locks in.
   - Keep cohesive `COLD` files intact and resolve via user-approved exemption instead of forced slicing.

## CLI Commands

- `check [dir] [--changed] [--readonly] [--debt] [--json]` — Daily gate: check regressions, auto-tighten baselines, and optionally emit the P0–P3 ROI debt report.
- `commit-plan [dir] [--json]` — Cluster uncommitted files by calibrated module boundaries and print atomic staging commands + commit message templates.
- `status [dir] [--all] [--repo-only] [--debt] [--verbose] [--json]` — Inspect repo ratchet health, cross-repo fleet self-audit (`--all`), P0–P3 ROI debt tiers (`--debt`), and local AI harness hook installation.
- `approve [dir] [--dry-run]` — Human sign-off: bless explicitly added `ratchet-*` directives and re-sample baselines after manual rule edits.
- `install [--link] [options]` / `uninstall [options]` — Install, live-link, or cleanly remove local AI harness hooks.
- **Output hygiene**: CLI caps terminal lists by default; pass `--out <file>` to write full JSON reports to disk without flooding context, or `--verbose` when needed.

## SVG & Vector Graphics Discipline

- **Assets in files, logic in code**: Save static/fixed illustrations as standalone `.svg` files under `assets/` or `data/` (exempt from `commit:too-large`), never hardcoding hundreds of static coordinates into `.ts`/`.tsx` functions.
- **Data-driven dynamic SVG**: Split data-driven drawings into structured data/coordinate configs + small reusable primitive components/helpers (e.g. `SvgFrame`, `Arrow`, `Label`) + `.map()` loops—never copy-paste large repetitive `<g>`/`<path>`/`<text>` nodes.
- **No ultra-long single-line SVG strings**: Break long `<path d="...">` / `points="..."` attributes across lines or load path data from external `.svg` / JSON files rather than packing inline SVG strings into `.ts`/`.js`/`.tsx` (`[svg-inline-bloat]`, `[long-line]`).

## Resolution & Escape Hatches

On `[boundaries:<ruleId>]` / `[boundaries:cycle]` violations, remove the forbidden cross-layer/stdlib import or invert the dependency through a shared domain contract to break the cycle (use `ratchet-ignore:boundaries` or `ratchet-ignore:boundaries:<ruleId>` only when approved by the user). On `[placeholder]` violations, replace lazy omission comments, `todo!()`/`throw new Error("TODO")`, or empty exported stubs with real code. On `[doc-sync:path]` / `[doc-sync:script]` / `[doc-sync:handoff]` / `[doc-bloat]` violations, update or remove dead repo paths and stale `package.json` script refs, delete static `HANDOFF.md` files, and trim oversized root `AGENTS.md`/`CLAUDE.md`/`GEMINI.md` into `skills/` (use `<!-- ratchet-ignore:doc-sync -->` only when approved). On `[svg-inline-bloat]` violations (or SVG hints on `[file-size]`/`[function-size]`/`[long-line]`), move static illustrations to standalone `.svg` in `assets/` or `data/`, load long `<path d="...">` data from JSON/data arrays, or refactor dynamic SVG into structured data + primitive helpers + `.map()`. On `[sync-io]` violations, convert blocking `*Sync` calls inside `async` functions to `fs/promises`, add `mtime`/TTL caching, or move setup to startup init (only request `ratchet-ignore:sync-io` when justified). On `[no-undef]` violations (via `oxlint` on unchecked JS/ESM repos), fix missing imports/declarations or configure globals in `.oxlintrc.json`. On `[hardcoding]` violations, put static shared URLs/paths/models in one domain constants module (do NOT invent new env vars for static facts), centralize env-dependent config in a single `env/config` entrypoint (or `hardcoding.configEntry` if declared) with Crash Early validation (never bypass via `if`/ternary fallbacks), and ask the user to approve `ratchet-ignore:hardcoding` only for genuinely fixed local defaults. On `[dead-exports]` violations, delete unused legacy exports outright (or drop `export` when only used locally). On `[thin-shim]` or `[duplicate-code]` warnings/errors, prefer Hard Cutover or extracting a single shared helper instead of keeping forwarding shims or copy-pasted functions. On `[fragmentation]` violations (`> 7` params / `> 12` props) or `[fragmentation-warn]` single-caller companion splits, merge forced splits back into the cohesive parent or pass a narrow domain model. On `[complexity]` violations, flatten deep nesting with early returns / guard clauses first. On `[file-size]` / `[function-size]` violations, extract only genuinely independent sub-domains with narrow interfaces (guided by `surgical split hint` / `surgical fn hint`)—**HARD ANTI-FRAGMENTATION RED LINE: NEVER extract a single-caller helper/component passing ≥ 5 parameters/props, and NEVER create `*_helpers` / `*-parts` / `*-sections` files just to slice one transaction or render tree across files**. If a module, linear validator, protocol `match` dispatcher, composite UI view, or stylesheet is genuinely cohesive, keep it intact and ask the user before adding an exemption. Uncommitted directive additions trigger `ask` in `PreToolUse` and are blocked by `[anti-gaming]` against Git `HEAD`; only when the user explicitly approves, add the directive and run `approve` to bless it:
- File header (first 10 lines): `// ratchet-max-lines: <N>` or `// ratchet-ignore-file`
- Above function signature: `// ratchet-max-fn-lines: <N>` or `// ratchet-max-complexity: <N>`
- Single intentional line: `ratchet-ignore:<rule-id>` (e.g., `ratchet-ignore:boundaries`, `ratchet-ignore:boundaries:<rule-id>`, `ratchet-ignore:sync-io`, `ratchet-ignore:no-undef`, `ratchet-ignore:hardcoding`, `ratchet-ignore:dead-exports`, `ratchet-ignore:thin-shim`, `ratchet-ignore:placeholder`, `ratchet-ignore:test-integrity`, `ratchet-ignore:duplicate-code`, `ratchet-ignore:fragmentation`, `ratchet-ignore:svg-inline-bloat`, `ratchet-ignore:doc-sync`, or `ratchet-ignore`)
