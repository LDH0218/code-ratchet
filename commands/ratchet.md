---
description: Single smart /ratchet entry point — checks .ratchet.json regressions, triages architecture & P0-P3 debt, and routes automatically into deep architecture review, Kernel Recast, git bug-history mining (REVIEW.md), exemption approval, or fleet status based on repo signals or plain-language user intent
argument-hint: "[optional goal, or leave blank]"
---

Run `code-ratchet` for the current workspace (default `check` auto-initializes empty repos, blocks regressions, enforces CLI-only `layout` rules, and auto-tightens improved baselines). Note: when `$ARGUMENTS` is blank or plain-language intent (not one of the 6 CLI subcommands `check|status|audit|approve|install|uninstall`), run **`check --debt`** once (avoid running `check` and `status --debt` back-to-back), then route per **Smart Routing** below:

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

### Smart Routing & Active `/ratchet` Workflow

Act strictly in subtraction/hardening mode (no stealth features; remove scratch files before finishing). Users only need `/ratchet` — never ask them to memorize slash subcommands.

- **Bare `/ratchet`**: Run **`check --debt`** in **ONE pass** (fixes blocking regressions, calibrates `commit.modules` if needed, and reuses the same scan for `[arch-triage]` + P0–P3 debt — never scan twice with `check` then `status --debt`), check `[arch-triage]` first, and present **ONE unified menu**:
  - If **`ARCHITECTURE-FIRST`** / **`[recast-candidate]`** → run `audit . --brief` (read only Top 6–8 Focal Files), cite concrete file/edge evidence, and offer **(A) Incremental Ratchet & `.ratchet.json` locks** vs. **(B) Kernel Recast (`audit . --recast`)** vs. **code debt only**.
  - Otherwise (**`BALANCED`** / **`CLEAN-SKELETON`**) → show the **P0–P3** ROI debt board and offer clear choices: **clean selected P0–P3 batches**, **run deep architecture review (`audit . --brief`)**, or **mine git bug history (`audit . --mine --split dev` → mechanical locks + 1-screen `REVIEW.md`)**.
- **`/ratchet <natural-language intent>`** (e.g., pre-edit impact check, architecture review, bug mining, seal a repeated mistake / operator correction, recast, approve exemption, fleet status): jump straight to the matching workflow track below using the underlying 6 CLI commands (`check`, `status`, `audit [--brief|--recast|--impact|--mine]`, `approve`, `install`, `uninstall`).

1. **Fix blocking regressions, calibrate commit modules & triage in one pass (`check --debt`)**: Run **`check --debt`** once (use `--out <file>` on large repos or `audit .` for standalone read-only inspection) and resolve red violations using each error's inline `FIX:` guidance. If `[commit-calibration]` appears (`commit.calibrated !== true`), refine `commit.modules` by independent domain/infra layer (keep cohesive domain chains together, map explicit `testPaths` where needed), set `commit.calibrated = true`, and run `install --git-hook .`.
2. **Architecture Triage Gate BEFORE P0–P3 cleanup (from `check --debt` output)**: Check the top **`[arch-triage]`** verdict first:
   - **`ARCHITECTURE-FIRST`** / **`[recast-candidate]`**: **Stop before bulk P0–P3 code grinding** — immediately run `audit . --brief` on the Top 6–8 Focal Files, cite concrete mega-cycle (`[arch:cycle-scc]`), data/lifecycle mixing, cross-layer bare `data/` coupling, or workspace bloat evidence, and present the unified choice: **(A) Incremental Ratchet & `.ratchet.json` locks** vs. **(B) Kernel Recast (`audit . --recast`)** vs. **code debt only**.
   - **`BALANCED` / `CLEAN-SKELETON`**: Present the ROI-ordered **P0–P3** board (P0 dead/local exports, shims, placeholders, skips, duplicates; P1 `boundaries` [for `[boundaries:scc-cluster]`, decouple top SCC hubs first rather than patching isolated 2-node cycles]/`layout`/`hardcoding`/`doc-sync:path`/`fragmentation`/`sync-io`/`svg-inline-bloat`; P2 `HOT` complexity/fn-size; P3 `HOT` file-size & `test-only-export` review) plus dual-track `*_v1`/`legacy_*` residue, and offer clear next steps (clean selected P0–P3 batches, deep architecture review via `audit . --brief`, or git bug-history mining via `audit . --mine --split dev`).
3. **Deep Architecture Review & Patch-vs-Recast Gate (`audit . --brief`)**: Run `audit . --brief` (compact `< 4KB` X-Ray packet) and read **only** its Top 6–8 Must-Read Focal Files. If `[recast-candidate]` fires **OR** your review concludes the repo is too structurally rotten for economical incremental patching, **STOP**, show concrete evidence, and offer the user a clear choice: **(A) Incremental Ratchet** (Hard Cutover + `.ratchet.json` locks + P0–P3 cleanup) vs. **(B) Kernel Recast (`audit . --recast`)**. Otherwise report 3–5 concrete evidence-backed findings where every accepted fix closes into a Hard Cutover move and/or `.ratchet.json` lock (zero generic maintainability fluff).
4. **Kernel Recast Rebuild (`audit . --recast`, explicit user choice only)**: Run `code-ratchet audit . --recast` (read-only) to emit the measured Recast Dossier + bundled 5-stage Kernel Recast playbook; follow Stage 1 -> Stage 5 strictly and write zero business code until the user approves Stage 1's 5 top-level nails and (if the repo has a UI) explicitly chooses the Frontend Track (`Inherit Existing UI` vs. `Full UI Rebuild`).
5. **Bug-History Exam, Mistake Sealing & `REVIEW.md` Loop (`audit . --mine --split dev`, read-only)**:
   - (1) Run `code-ratchet audit . --mine --split dev` (read-only) -> review & confirm sampled `logic-fix` positives and `recurrenceClusters` (`structural-fix` noise filtered out; ~25% `holdout` withheld).
   - (2) Seal each repeat defect (`>= 2` occurrences or operator correction) at the highest mechanical level FIRST: **Architecture / Single Source of Truth** → **Types** → **Lint / `.ratchet.json` (`boundaries` / `layout` / `patterns[]`)** whose error names the fix → **Behavior contract tests** → **Prose docs last**. Prove each new check fails on a real past mistake (0 repo false positives) and drop any prose rule once its mistake can no longer happen.
   - (3) Distill only static-unreachable pure semantic / concurrency / state-machine hazards into a compact 1-screen `REVIEW.md` (max 3 lines per rule: anti-pattern + incident commit + concrete check action).
   - (4) Blind-evaluate candidate `REVIEW.md` against `dev` positives + `negativeControls` to prune noisy rules, then finalize and run `code-ratchet audit . --mine --split holdout` to verify out-of-sample generalization.
6. **Pre-Edit Design Impact (`audit . --impact <files...>`, read-only)**: Before editing high-fan-in hubs or shared contract modules, run `code-ratchet audit . --impact <files...>` (omit files to inspect current git-changed files) for a `< 4KB` brief covering reverse blast radius, explicit `parity` + auto git co-change siblings, scoped `REVIEW.md` hazards, shared anchors, and companion tests.
7. **Execute Hard Cutover in verified batches & seal recurring drift**: Migrate callers to the canonical path and delete legacy wrappers/fallbacks; run build/typecheck/tests and `code-ratchet check` after every batch. On recurring drift (`>= 2` occurrences) or repeated operator corrections, apply the 4-level escalation ladder (Architecture/SSOT → Types → `.ratchet.json` `boundaries`/`layout`/`patterns[]` → contract tests), prove the new check fails on the past mistake, and delete superseded prose rules.

### Guardrails, Red Lines & Commands

- **3-stage split**:
  - **Design-time**: `audit [dir] --impact [files...]` before editing hubs/shared contracts (reverse blast radius, explicit `parity` + auto git co-change siblings, scoped `REVIEW.md` hazards, shared anchors & companion tests; Claude Code also auto-injects session-once non-blocking `additionalContext` on high-signal edits).
  - **Real-time (`PreToolUse` + `Stop`)**: single-file & immediate cross-file hard guardrails (including `fragmentation` `maxParams`/`maxProps` signature bloat), zero mid-work false positives.
  - **Commit-time (`commit-gate`)**: atomic commits, cross-file closure (`dead-exports`, `thin-shim`, `duplicate-code`, `fragmentation:companionWarn`, `long-line`, `boy-scout`, `extraChecks`), and session-once anti-forgetting reminders (`doc-sync` + `parity`).
- **Commands**: `check [--changed] [--readonly] [--debt] [--json]`, `status [--all] [--repo-only] [--debt] [--json]`, `audit [dir] [--brief|--recast|--impact [files...]|--mine [--limit <N>] [--since <days>] [--split dev|holdout|all]] [--verbose] [--json] [--out <file>]`, `approve [--dry-run]`, `install [--link]`, `uninstall` (internal agent plumbing: `commit-plan [dir] [--json]`).
- **Atomic commits**: Run `commit-plan` before multi-file commits; stage one module batch at a time with `<type>(<scope>): <subject>` + `Why:`/`Changes:`/`Verified:` (never `--no-verify` or cross-module `git add -A`). Pure `R100` renames (`git mv` with 0 line edits, including single-pair directory moves) are exempt from `commit.maxFiles` when kept in dedicated structural commits (`refactor`/`chore`/`docs`/`test`) without mixing substantive feature/fix logic; configure `commit.opsPaths` / `commit.requireOpsOnBreaking` to enforce an `OPS: <action|none>` line on deploy-sensitive or breaking commits. Test files are exempt from `commit.maxLines` prod budgets; breaking contract Hard Cutovers from a modified `risk: 'shared'` / `allowCutover: true` anchor may span dependent modules using `<type>(<anchor>)!: <subject>`.
- **Anti-fragmentation red line**: Never extract a single-caller helper/component passing `>= 5` params/props or create `*_helpers`/`*-parts`/`*-sections` files to game line caps; exempt cohesive `COLD` files via user-approved `ratchet-max-lines` / `ratchet-max-fn-lines` / `ratchet-max-complexity` + `approve`.
- **SVG discipline (`[svg-inline-bloat]`)**: Put static illustrations in standalone `.svg` files under `assets/` or `data/`; build dynamic SVG from data arrays + reusable primitives (`SvgFrame`, `Arrow`, `Label`) + `.map()` loops.
- **Escape hatches** (only with explicit user approval + `code-ratchet approve`): `// ratchet-max-lines: <N>`, `// ratchet-max-fn-lines: <N>`, `// ratchet-max-complexity: <N>`, `// ratchet-ignore-file`, `// ratchet-ignore:<rule-id>` (e.g. `boundaries`, `hardcoding`, `sync-io`, `<!-- ratchet-ignore:doc-sync -->`).
