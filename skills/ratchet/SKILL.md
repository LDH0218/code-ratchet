---
name: ratchet
description: Run .ratchet.json quality checks, read-only architecture topology triage (audit), Hard Cutover garbage collection, and ROI-tiered (P0-P3) debt clearing via /ratchet.
argument-hint: "[check [--debt] | status [--debt] | audit [--brief] | review | approve]"
license: MIT
---

# /ratchet — Architecture Triage, Boundaries & Hard Cutover Debt Clearer

Enforce `.ratchet.json` shrink-only baselines and clear technical debt strictly in **subtraction/hardening mode** (no stealth feature additions; remove any scratch files before finishing).

## Resolve CLI Runner

Locate the zero-dependency runner in order:
1. `"${CLAUDE_PLUGIN_ROOT}/bin/code-ratchet.mjs"` (Claude / Codex plugin)
2. `"$HOME/.code-ratchet/runtime/bin/code-ratchet.mjs"` (`code-ratchet install` runtime)
3. `"$HOME/.gemini/config/plugins/code-ratchet/bin/code-ratchet.mjs"` (Antigravity plugin)
4. Fallback: `npx code-ratchet`

## Active `/ratchet` Workflow

1. **Clear blocking regressions & calibrate commit modules**:
   - Run `check` (auto-initializes new repos, blocks regressions, enforces CLI-only `layout` rules, and auto-tightens improved baselines unless `--readonly` or `CI=true`). Fix blocking errors first following each error's inline `FIX:` guidance.
   - If `[commit-calibration]` appears (`commit.calibrated !== true`), inspect repo docs/layout, refine `commit.modules` by independent domain/infra layer (keep one cohesive domain chain `config -> runner -> execution -> test` in one scope; map explicit `testPaths` if filenames differ), set `commit.calibrated = true`, and run `install --git-hook .`.
2. **Architecture Triage Gate BEFORE P0–P3 code cleanup**:
   - Run `status --debt --repo-only` (or `audit .` for standalone read-only topology inspection; use `--out <file>` on large repos).
   - Check the top **`[arch-triage]`** verdict first:
     - **`ARCHITECTURE-FIRST`** (e.g., mixed tracked/untracked or multi-lifecycle `data/` trees, cross-layer bare `data/` path coupling, heavy workspace bloat): **STOP before bulk P0–P3 cleanup**. Present the structural findings first and confirm whether to fix the data/directory boundaries first (then lock with `boundaries.rules[].denyPaths` and CLI-only `layout`) or explicitly defer architecture and clean code debt only.
     - **`BALANCED` / `CLEAN-SKELETON`**: Summarize any medium structural notes (`flat-dir`, `git-bloat`, `io-spread`, `orphan-files`), then present the **P0–P3 ROI debt board** + any dual-track `*_v1`/`legacy_*` residue and confirm scope:
       - **P0 (Highest ROI · zero risk)**: dead/local-only exports, 1-line forwarding shims, placeholders, skipped tests, duplicate code.
       - **P1 (High ROI · local cleanup)**: `boundaries` (edges, `denyPaths`, cycles), CLI-only `layout`, `hardcoding`, `doc-sync:path` / `doc-sync:script` / `doc-sync:handoff`, `fragmentation`, `sync-io`, `no-undef`, pattern debt (`svg-inline-bloat`, `long-line`, etc.).
       - **P2 (Medium ROI · `HOT` churn first)**: high-complexity & oversized functions (skip `COLD` stable files).
       - **P3 (Review · `HOT` only or approve)**: oversized files, stylesheets, `test-only-export` review subqueue.
3. **On-Demand AI Architectural Review (`/ratchet review` or when `ARCHITECTURE-FIRST` needs deeper design review)**:
   - Run `audit . --brief` (compact `< 4KB` Architecture X-Ray packet: bidirectional folder coupling `A <-> B`, sparse cross-drawer leaks, mixed-role directories, runtime `data/` coupling, and Top 6–8 Must-Read Focal Files).
   - Read **only** the listed Must-Read Focal Files (never scan the whole repo blindly) and evaluate against the packet's 4 anti-fluff lenses (wrong-drawer utilities, mixed-layer concepts, data truth-source ownership, mechanical lock candidates).
   - Present **3–5 evidence-backed architectural findings** (each citing exact files/edges + a concrete Hard Cutover move or `.ratchet.json` `boundaries` / `denyPaths` / `layout` lock—zero generic "improve maintainability" fluff) and ask the user which ones to execute and lock.
4. **Execute Hard Cutover in verified batches & seal recurring drift**:
   - Migrate callers to the single canonical path and delete legacy wrappers/fallbacks outright.
   - Run build/typecheck/tests and `code-ratchet check` after **every cohesive batch** so baselines auto-tighten.
   - Seal recurring drift (`>= 2` occurrences) in order: Single Source of Truth / types → `.ratchet.json` `boundaries` (`deny`, `allow`, `denyTransitive`, `denyPaths`, `encapsulate`, `noCycles`), CLI-only `layout`, or `patterns[]` → contract tests.

## Core Red Lines & Escape Hatches

- **Anti-fragmentation red line**: Never extract a single-caller helper/component passing `>= 5` params/props or create `*_helpers`/`*-parts`/`*-sections` files just to beat a line cap. Exempting a cohesive `COLD` file is good engineering; fragmenting cohesive code is not.
- **SVG discipline (`[svg-inline-bloat]`)**: Keep static illustrations as standalone `.svg` files in `assets/` or `data/`; build dynamic SVG from data arrays + small primitives (`SvgFrame`, `Arrow`, `Label`) + `.map()` loops instead of bulky inline strings.
- **Follow inline `FIX:` output** from `check` / `PreToolUse` for rule-specific fixes (for doc drift, fix stale refs or ask approval for `<!-- ratchet-ignore:doc-sync -->`).
- **Human-approved directives** (never add silently; requires explicit approval + `code-ratchet approve`):
  - File header (first 10 lines): `// ratchet-max-lines: <N>` or `// ratchet-ignore-file`
  - Above function: `// ratchet-max-fn-lines: <N>` or `// ratchet-max-complexity: <N>`
  - Single line: `// ratchet-ignore:<rule-id>` (e.g., `boundaries`, `boundaries:<id>`, `hardcoding`, `sync-io`, `dead-exports`, `doc-sync`) or `// ratchet-ignore`

## CLI Commands

- `audit [dir] [--brief] [--verbose] [--json] [--out <file>]` — Read-only architecture & topology triage (`--brief` emits compact AI review X-Ray packet; CLI-only, zero Stop Hook overhead).
- `check [dir] [--changed] [--readonly] [--debt] [--json]` — Daily gate, CLI-only `layout` enforcement, baseline auto-tightening.
- `status [dir] [--all] [--repo-only] [--debt] [--verbose] [--json]` — Health dashboard, `[arch-triage]` + P0–P3 debt, fleet audit (`--all`).
- `commit-plan [dir] [--json]` — Cluster uncommitted changes into atomic module commit batches.
- `approve [dir] [--dry-run]` — Bless explicitly added `ratchet-*` directives & re-sample baselines.
- `install [--link] [options]` / `uninstall [options]` — Manage local AI harness & Git hooks.
