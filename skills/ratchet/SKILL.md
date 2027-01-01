---
name: ratchet
description: "Smart /ratchet entry point: check .ratchet.json regressions, triage architecture & P0-P3 debt, create/maintain project E2E verification skills (verify-<app>) & audit test loops, seal repeated mistakes, run Kernel Recast, mine REVIEW.md, approve exemptions, or inspect fleet status."
argument-hint: "[optional goal, or leave blank]"
license: MIT
---

# /ratchet — Single Smart Entry Point for Guardrails, Architecture & Debt

Enforce `.ratchet.json` shrink-only baselines and clear technical debt strictly in **subtraction/hardening mode** (no stealth feature additions; remove any scratch files before finishing). Users only ever need `/ratchet` — never ask them to memorize slash subcommands.

## Resolve CLI Runner

Locate the zero-dependency runner in order:
1. `"${CLAUDE_PLUGIN_ROOT}/bin/code-ratchet.mjs"` (Claude / Codex plugin)
2. `"$HOME/.code-ratchet/runtime/bin/code-ratchet.mjs"` (`code-ratchet install` runtime)
3. `"$HOME/.gemini/config/plugins/code-ratchet/bin/code-ratchet.mjs"` (Antigravity plugin)
4. Fallback: `npx code-ratchet`

## Smart Routing

- **Bare `/ratchet`**:
  1. Run **`check --debt`** in **ONE pass** (auto-initializes if needed, checks regressions, and reuses the same measurement to emit `[arch-triage]` + the P0–P3 debt board — never run `check` and `status --debt` back-to-back). Fix blocking errors first if red.
  2. Inspect the top **`[arch-triage]`** verdict and **`[verify-skill:*]`** probe first and present **ONE unified menu**:
     - If **`ARCHITECTURE-FIRST`** or **`[recast-candidate]`**: immediately run `audit . --brief` (read **only** the Top 6–8 Must-Read Focal Files), cite concrete file/edge evidence, and offer **(A) Incremental Ratchet & `.ratchet.json` locks** vs. **(B) Kernel Recast (`audit . --recast`)** vs. **code debt only**.
     - Otherwise (**`BALANCED`** / **`CLEAN-SKELETON`**): show the **P0–P3** ROI debt board and offer clear choices — **clean selected P0–P3 batches**, **run deep architecture review (`audit . --brief`)**, **mine git bug history (`audit . --mine --split dev` → mechanical locks + 1-screen `REVIEW.md`)**, or (when `[verify-skill:missing|index|stale]` fires) **create/maintain E2E verification skill (`verify-playbook.md` Mode A/B)** / **audit verification loop (Mode C)**.
- **`/ratchet <natural-language intent>`** (e.g., pre-edit impact check, architecture review, bug mining, seal a repeated mistake / operator correction, create/maintain E2E verification skill, audit test/verification loop, recast, approve exemption, fleet status): jump straight to the matching workflow track below using the underlying 6 CLI commands (`check`, `status`, `audit [--brief|--recast|--impact|--mine]`, `approve`, `install`, `uninstall`) and bundled playbooks (`recast-playbook.md`, `verify-playbook.md`).

## 3-Stage Guardrail Split

- **Design-time (before editing hubs/shared contracts)**: `code-ratchet audit [dir] --impact [files...]` surfaces reverse blast radius, explicit `parity` + auto git co-change siblings, scoped `REVIEW.md` hazards, shared anchors, and companion tests (Claude auto-injects session-once non-blocking `additionalContext`, and Antigravity delivers it via `PreInvocation` `injectSteps` on high-signal edits).
- **Real-time (`PreToolUse` + `Stop`)**: enforces single-file & immediate cross-file hard guardrails (including `fragmentation` `maxParams`/`maxProps` signature bloat) with zero mid-work false positives.
- **Commit-time (`commit-gate`)**: enforces vertical-slice atomic commits with change-kind isolation (referee/governance, dependency/lockfile, and privileged-ops files stay isolated from ordinary code; bulk pure `R100` renames stay isolated from behavior edits), cross-file closure (`dead-exports`, `thin-shim`, `duplicate-code`, `fragmentation:companionWarn`, `long-line`, `boy-scout`, `extraChecks`), and session-once non-blocking prompts (`doc-sync`, `parity`, `[test-sync]`, `[verify-skill:index|stale]`, and `[refactor-hint]` when a near-cap file is also a recent churn hotspot). Pure `R100` renames and `refactor:` cross-file moves (`M->M` and `D->M`) offset double-counting under `commit.maxLines`.

## Workflow Tracks

1. **Blocking Regressions & Debt Triage (`check --debt`)**:
   - Run **`check --debt`** once (auto-initializes new repos, blocks regressions, enforces CLI-only `layout` rules, auto-tightens improved baselines unless `--readonly` or `CI=true`, and emits `[arch-triage]` + P0–P3 debt from the same scan; use `--out <file>` on large repos or `audit .` for standalone read-only topology inspection). Fix blocking errors first following each error's inline `FIX:` guidance.
   - Commit hygiene defaults to vertical-slice atomic commits (ordinary cross-directory code/test/doc slices pass freely; `<scope>` is optional) with hard change-kind isolation for referee/governance (`.ratchet.json`, `AGENTS.md`, `REVIEW.md`, `.agents/skills/**`), dependency manifests/lockfiles, and privileged ops (`ops/vps/**`, `systemd/**`, `allowed_signers`). Stylesheets (`.css/.scss/.sass/.less`), data assets, and tests are exempt from `commit.maxLines` (default `1000L`), pure `R100` `git mv` refactors are exempt from `commit.maxFiles` when separated from substantive logic, and `commit.opsPaths` / `commit.requireOpsOnBreaking` optionally require `OPS: <action|none>`.
2. **Architecture Triage Gate & P0–P3 Debt Board (from `check --debt` output)**:
   - Check **`[arch-triage]`** before touching P0–P3 cleanup:
     - **`ARCHITECTURE-FIRST`** (e.g., mega dependency cycles `[arch:cycle-scc]`, mixed tracked/untracked or multi-lifecycle `data/` trees, cross-layer bare `data/` path coupling, heavy workspace bloat) or **`[recast-candidate]`**: **STOP before bulk P0–P3 cleanup** and run the Deep Architecture Review (`audit . --brief`) below so the user gets concrete file/edge evidence before choosing **(A) Incremental Ratchet & `.ratchet.json` locks** vs. **(B) Kernel Recast (`audit . --recast`)** vs. **code debt only**.
     - **`BALANCED` / `CLEAN-SKELETON`**: Summarize any medium structural notes (`flat-dir`, `git-bloat`, `io-spread`, `orphan-files`), then present the **P0–P3 ROI debt board** + any dual-track `*_v1`/`legacy_*` residue and offer clear next steps (clean selected P0–P3 batches, deep architecture review via `audit . --brief`, or git bug-history mining via `audit . --mine --split dev`):
       - **P0 (Highest ROI · zero risk)**: dead/local-only exports, 1-line forwarding shims, placeholders, skipped tests, duplicate code.
       - **P1 (High ROI · local cleanup)**: `boundaries` (edges, `denyPaths`, cycles; when `[boundaries:scc-cluster]` appears, decouple top SCC hub(s) first to shatter the cluster instead of patching isolated 2-node cycles), CLI-only `layout`, `hardcoding`, `doc-sync:path` / `doc-sync:script` / `doc-sync:handoff` / `doc-sync:bloat`, `fragmentation`, `sync-io`, `no-undef`, pattern debt (`svg-inline-bloat`, `long-line`, etc.).
       - **P2 (Medium ROI · `HOT` churn first)**: high-complexity & oversized functions (skip `COLD` stable files).
       - **P3 (Review · `HOT` only or approve)**: oversized files, stylesheets, `test-only-export` review subqueue.
3. **Deep Architecture Review & Patch-vs-Recast Choice Gate (`audit . --brief`)**:
   - Run `audit . --brief` (compact `< 4KB` Architecture X-Ray packet: bidirectional folder coupling `A <-> B`, sparse cross-drawer leaks, mixed-role directories, runtime `data/` coupling, recast escalation signal, and Top 6–8 Must-Read Focal Files).
   - Read **only** the listed Must-Read Focal Files (never scan the whole repo blindly) and evaluate against the packet's 5 anti-fluff lenses (wrong-drawer utilities, mixed-layer concepts, data truth-source ownership, mechanical lock candidates, and patch-vs-recast ROI).
   - **Patch-vs-Recast Escalation Gate**: Whenever `[recast-candidate]` fires **OR** your focal-file review concludes the architecture is structurally too rotten for economical incremental patching (e.g., deep code/business-data entanglement, pervasive cross-layer coupling, tangled domain monolith), **STOP before bulk patching**. Show concrete file/edge evidence and explicitly offer the user a choice:
     - **Option A — Incremental Ratchet**: keep the current codebase, execute concrete Hard Cutover moves + lock `.ratchet.json` (`boundaries` / `denyPaths` / `layout`), and clear P0–P3 debt in batches.
     - **Option B — Kernel Recast (`audit . --recast`)**: run `code-ratchet audit . --recast` to generate the measured Recast Dossier and load the bundled 5-stage Kernel Recast playbook (`recast-playbook.md`), then enter Stage 1 (Pathology Triage & 5-Nail Lock-In).
   - Otherwise, present **3–5 evidence-backed architectural findings** (each citing exact files/edges + a concrete Hard Cutover move or `.ratchet.json` lock—zero generic "improve maintainability" fluff) and ask the user which ones to execute and lock.
4. **Kernel Recast Rebuild (`audit . --recast`, explicit user choice only)**:
   - Run `code-ratchet audit . --recast` (100% read-only) to emit the measured Recast Dossier (pathologies, external data-domain candidates, stable hard-asset candidates, focal files) alongside the bundled single-source `recast-playbook.md`.
   - Follow Stage 1 -> Stage 5 strictly; **never write business code before the user confirms Recast, signs off Stage 1's 5 top-level nails, AND explicitly chooses the Frontend Track (`Track F1: Inherit Existing UI` vs. `Track F2: Full UI Rebuild`) when the repo has a UI**.
5. **Bug-History Exam, Mistake Sealing & `REVIEW.md` Loop (`audit . --mine --split dev`, read-only)**:
   - Run `code-ratchet audit . --mine --split dev` (read-only) -> review & confirm sampled `logic-fix` positives and `recurrenceClusters` (`structural-fix` noise filtered out; ~25% `holdout` withheld).
   - **Seal each mistake class (`>= 2` occurrences or operator correction) at the highest mechanical level FIRST**: **Architecture / Single Source of Truth** (hide internals, delete old ways an agent would copy) → **Types** → **Lint / `.ratchet.json` (`boundaries` / `layout` / `patterns[]`)** whose error names the fix → **Behavior contract tests** → **Prose docs / `REVIEW.md` last** (only for judgment calls).
   - **Prove each new check fails on a real past mistake** (and has 0 false positives across the repo) before keeping it; **drop any prose rule in `AGENTS.md` / `CLAUDE.md` once its mistake can no longer happen** (if an unenforced doc rule repeats, escalate it in the same change).
   - Distill only static-unreachable pure semantic / concurrency / state-machine hazards into a compact 1-screen `REVIEW.md` (define what severe failure means as Important, require `file:line` evidence, skip CI/ratchet-covered checks, cap style nits at 5, and keep each rule <= 3 lines: anti-pattern + incident commit + concrete check action).
   - Blind-evaluate candidate `REVIEW.md` against `dev` positives + `negativeControls` to prune noisy rules, then finalize and run `code-ratchet audit . --mine --split holdout` to verify out-of-sample generalization.
6. **Pre-Edit Design Impact (`audit . --impact <files...>`, read-only)**:
   - Before editing high-fan-in hubs, shared contract modules, or multi-file parity groups, run `code-ratchet audit . --impact <files...>` (or omit `<files...>` to inspect current git-changed files) to get a `< 4KB` brief covering reverse dependents, explicit `parity` + git co-change siblings, scoped `REVIEW.md` hazards, shared contract anchors, and companion tests.
7. **Execute Hard Cutover in Verified Batches & Seal Recurring Drift**:
   - Migrate callers to the single canonical path and delete legacy wrappers/fallbacks outright.
   - Run build/typecheck/tests and `code-ratchet check` after **every cohesive batch** so baselines auto-tighten.
   - On recurring drift (`>= 2` occurrences) or repeated operator corrections, immediately apply the 4-level escalation ladder above (Architecture/SSOT → Types → `.ratchet.json` `boundaries`/`layout`/`patterns[]` → contract tests), prove the new check catches the past mistake, and prune superseded prose rules.
8. **E2E Verification Skill & Verification-Loop Audit (`verify-playbook.md`, on-demand)**:
   - Load the bundled `verify-playbook.md` next to this `SKILL.md` only when triggered by user intent or `[verify-skill:missing|index|stale]` / `doc-sync` drift on `verify-*`:
     - **Mode A (Create & Prove)**: On `[verify-skill:missing]` (after user confirms) or `/ratchet create verify skill`, generate `<skills>/verify-<app>/SKILL.md` + `features/README.md` + top 3–5 `features/*.md`, prove one mapped feature end to end live (evidence surviving cleanup), and commit `<skills>/verify-<app>/` separately (`referee` isolation).
     - **Mode B (Maintain & Live Pass)**: On `[verify-skill:index|stale]` or `doc-sync` drift touching `verify-*`, reconcile index/recipes against source drift and run live feature passes without editing product code; commit skill updates separately.
     - **Mode C (Lean / Fast / Robust Loop Audit)**: Strictly read-only empirical diagnosis of static checks, test suite speed/weeding, and visual/property/concurrency blind spots with a One-Page Scorecard and ROI roadmap.

## Core Red Lines & Escape Hatches

- **Anti-fragmentation red line**: Never extract a single-caller helper/component passing `>= 5` params/props or create `*_helpers`/`*-parts`/`*-sections` files just to beat a line cap. Exempting a cohesive `COLD` file is good engineering; fragmenting cohesive code is not.
- **SVG discipline (`[svg-inline-bloat]`)**: Keep static illustrations as standalone `.svg` files in `assets/` or `data/`; build dynamic SVG from data arrays + small primitives (`SvgFrame`, `Arrow`, `Label`) + `.map()` loops instead of bulky inline strings.
- **Follow inline `FIX:` output** from `check` / `PreToolUse` for rule-specific fixes (for doc drift, fix stale refs or ask approval for `<!-- ratchet-ignore:doc-sync -->`).
- **Opportunistic Simplification Menu (signal-gated, never silent scope creep)**: After finishing the user's primary task green, if `check`, `commit-gate`, or `audit . --brief` surfaced concrete tool data (`[yellow-zone]` high density, `[refactor-hint]` churn hotspot, `[verify-skill:index|stale]`, sparse cross-folder back-edge, or `>= 2` repeated errors), append at most **3 numbered items** citing exact file(s), measured numbers, minimal split/cut/maintenance scope, and the matching `.ratchet.json` lock (or separate Mode B verify-skill commit). Stay silent when no signal fired; do **not** refactor unprompted — execute selected numbers as separate `refactor:`/`docs(verify):` commits with locks attached.
- **Human-approved directives** (never add silently; requires explicit approval + `code-ratchet approve`):
  - File header (first 10 lines): `// ratchet-max-lines: <N>` or `// ratchet-ignore-file`
  - Above function: `// ratchet-max-fn-lines: <N>` or `// ratchet-max-complexity: <N>`
  - Single line: `// ratchet-ignore:<rule-id>` (e.g., `boundaries`, `boundaries:<id>`, `hardcoding`, `sync-io`, `dead-exports`, `doc-sync`) or `// ratchet-ignore`

## CLI Commands

- `check [dir] [--changed] [--readonly] [--debt] [--json]` — Daily gate, CLI-only `layout` enforcement, baseline auto-tightening.
- `status [dir] [--all] [--repo-only] [--debt] [--verbose] [--json]` — Health dashboard, `[arch-triage]` + P0–P3 debt, fleet audit (`--all`).
- `audit [dir] [--brief | --recast | --impact [files...] | --mine [--limit <N>] [--since <days>] [--split dev|holdout|all]] [--verbose] [--json] [--out <file>]` — Read-only architecture triage (`--brief` X-Ray packet, `--recast` Kernel Recast Dossier + playbook, `--impact` `< 4KB` pre-edit blast-radius/parity/co-change/REVIEW brief, `--mine` `< 4KB` bug-history exam; CLI-only, zero Stop Hook overhead).
- `approve [dir] [--dry-run]` — Bless explicitly added `ratchet-*` directives & re-sample baselines.
- `install [--link] [options]` / `uninstall [options]` — Manage local AI harness & Git hooks.
- *Internal agent plumbing*: `commit-plan [dir] [--json]` splits uncommitted changes by change kind (isolated governance/deps/ops, bulk renames, and vertical slice).
