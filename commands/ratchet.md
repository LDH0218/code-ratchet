---
description: Run code-ratchet regression checks, architecture topology triage (audit), AI review, optional Kernel Recast rebuild (recast), git bug-history mining (mine), ROI-tiered P0-P3 debt clearing, approvals, or harness status
argument-hint: "[check [--debt] | status [--debt] | audit [--brief] | review | recast | mine [--limit <N>] [--since <days>] [--split dev|holdout|all] | approve]"
---

Run `code-ratchet` for the current workspace (default `check` auto-initializes empty repos, blocks regressions, enforces CLI-only `layout` rules, and auto-tightens improved baselines):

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

### Active `/ratchet` Workflow

Act strictly in subtraction/hardening mode (no stealth features; remove scratch files before finishing).

1. **Fix blocking regressions & calibrate commit modules**: Run `check` and resolve red violations using each error's inline `FIX:` guidance. If `[commit-calibration]` appears (`commit.calibrated !== true`), refine `commit.modules` by independent domain/infra layer (keep cohesive domain chains together, map explicit `testPaths` where needed), set `commit.calibrated = true`, and run `install --git-hook .`.
2. **Architecture Triage Gate BEFORE P0–P3 cleanup**: Run `status --debt --repo-only` (or `audit .`; pass `--out <file>` for large repos). Check the top **`[arch-triage]`** verdict first:
   - **`ARCHITECTURE-FIRST`**: **Stop before bulk P0–P3 code grinding**—present mega dependency cycles (`[arch:cycle-scc]`), data/lifecycle mixing, cross-layer bare `data/` coupling, or workspace bloat findings. If `[recast-candidate]` fires, offer the Patch-vs-Recast choice below; otherwise ask whether to fix architecture first (then lock with `boundaries` / `denyPaths` and CLI-only `layout`) or clean code debt only.
   - **`BALANCED` / `CLEAN-SKELETON`**: Present the ROI-ordered **P0–P3** board (P0 dead/local exports, shims, placeholders, skips, duplicates; P1 `boundaries` [for `[boundaries:scc-cluster]`, decouple top SCC hubs first rather than patching isolated 2-node cycles]/`layout`/`hardcoding`/`doc-sync:path`/`fragmentation`/`sync-io`/`svg-inline-bloat`; P2 `HOT` complexity/fn-size; P3 `HOT` file-size & `test-only-export` review) plus dual-track `*_v1`/`legacy_*` residue and confirm scope.
3. **On-Demand AI Architecture Review (`/ratchet review`) & Patch-vs-Recast Gate**: Run `audit . --brief` (compact `< 4KB` X-Ray packet) and read **only** its Top 6–8 Must-Read Focal Files. If `[recast-candidate]` fires **OR** your review concludes the repo is too structurally rotten for economical incremental patching, **STOP**, show concrete evidence, and offer the user a clear choice: **(A) Incremental Ratchet** (Hard Cutover + `.ratchet.json` locks + P0–P3 cleanup) vs. **(B) Kernel Recast (`/ratchet recast`)**. Otherwise report 3–5 concrete evidence-backed findings where every accepted fix closes into a Hard Cutover move and/or `.ratchet.json` lock (zero generic maintainability fluff).
4. **Kernel Recast Rebuild (`/ratchet recast`, explicit user choice only)**: Run `code-ratchet recast .` (read-only) to emit the measured Recast Dossier + bundled 5-stage Kernel Recast playbook; follow Stage 1 -> Stage 5 strictly and write zero business code until the user approves Stage 1's 5 top-level nails and (if the repo has a UI) explicitly chooses the Frontend Track (`Inherit Existing UI` vs. `Full UI Rebuild`).
5. **Bug-History Exam & `REVIEW.md` Loop (`/ratchet mine`, read-only)**:
   - (1) Run `code-ratchet mine . --split dev` (read-only) -> review & confirm sampled `logic-fix` positives and `recurrenceClusters` (`structural-fix` noise filtered out; ~25% `holdout` withheld).
   - (2) Triage via `/correct` ladder FIRST: seal repeat defects in architecture/types, `.ratchet.json` (`boundaries` / `layout` / `patterns[]` — verify 0 false positives across the repo first), or boundary contract tests. Never write mechanically checkable rules into prose docs.
   - (3) Distill only static-unreachable pure semantic / concurrency / state-machine hazards into a compact 1-screen `REVIEW.md` (max 3 lines per rule: anti-pattern + incident commit + concrete check action).
   - (4) Blind-evaluate candidate `REVIEW.md` against `dev` positives + `negativeControls` to prune noisy rules, then finalize and run `code-ratchet mine . --split holdout` to verify out-of-sample generalization.
6. **Execute Hard Cutover in verified batches & seal recurring drift**: Migrate callers to the canonical path and delete legacy wrappers/fallbacks; run build/typecheck/tests and `code-ratchet check` after every batch. Seal repeat drift (`>= 2` occurrences) in `.ratchet.json` (`boundaries` incl. `denyPaths`/`encapsulate`/`noCycles`, CLI-only `layout`, or `patterns[]`).

### Guardrails, Red Lines & Commands

- **Commands**: `audit [dir] [--brief] [--verbose] [--json]`, `recast [dir] [--json] [--out <file>]`, `mine [dir] [--limit <N>] [--since <days>] [--split dev|holdout|all] [--json] [--out <file>]`, `check [--changed] [--readonly] [--debt] [--json]`, `status [--all] [--repo-only] [--debt] [--json]`, `commit-plan [dir] [--json]`, `approve [--dry-run]`, `install [--link]`, `uninstall`.
- **Atomic commits**: Run `commit-plan` before multi-file commits; stage one module batch at a time with `<type>(<scope>): <subject>` + `Why:`/`Changes:`/`Verified:` (never `--no-verify` or cross-module `git add -A`).
- **Anti-fragmentation red line**: Never extract a single-caller helper/component passing `>= 5` params/props or create `*_helpers`/`*-parts`/`*-sections` files to game line caps; exempt cohesive `COLD` files via user-approved `ratchet-max-lines` / `ratchet-max-fn-lines` / `ratchet-max-complexity` + `approve`.
- **SVG discipline (`[svg-inline-bloat]`)**: Put static illustrations in standalone `.svg` files under `assets/` or `data/`; build dynamic SVG from data arrays + reusable primitives (`SvgFrame`, `Arrow`, `Label`) + `.map()` loops.
- **Escape hatches** (only with explicit user approval + `code-ratchet approve`): `// ratchet-max-lines: <N>`, `// ratchet-max-fn-lines: <N>`, `// ratchet-max-complexity: <N>`, `// ratchet-ignore-file`, `// ratchet-ignore:<rule-id>` (e.g. `boundaries`, `hardcoding`, `sync-io`, `<!-- ratchet-ignore:doc-sync -->`).
