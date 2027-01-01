# Verification Skill & Verification Loop Playbook (Bundled with `/ratchet`)

On-demand playbook for building, auto-maintaining, and auditing a repository's real-world E2E verification system. Load this file ONLY when the user selects or requests one of the three modes below (or when `code-ratchet` emits `[verify-skill:missing]`, `[verify-skill:index]`, or `[verify-skill:stale]`).

- **Mode A — Create & Prove E2E Verification Skill**: Generate `<skills>/verify-<app>/` that launches, doctors, drives, captures proof from, and tears down the real app, then prove it live end to end once.
- **Mode B — Maintain & Audit Existing E2E Verification Skill**: Reconcile `<skills>/verify-<app>/` against source drift, fix index/recipe gaps, and run live feature passes (never touch product code during Mode B; commit separately per `referee` isolation).
- **Mode C — Verification Loop Audit (Lean / Fast / Robust)**: Strictly read-only, empirically measured diagnostic of the repo's AI agent check & test loop with an ROI-ranked remediation plan.

---

## Mode A: Create & Prove a Project-Local Verification Skill

Target directory: `<skills>/verify-<app>/`, where `<skills>` matches the repo's existing project skill folder (`.agents/skills/` for Antigravity/Codex/OpenCode, `.claude/skills/` for Claude Code, `.cursor/skills/` for Cursor, `.pi/skills/` for Pi; default `.agents/skills/`). Write for the next cold agent, not a human.

### A1. Interview the Repo (Not the User)

Answer from the codebase; ask the user only what cannot be observed:

- **Surface**: Web UI, CLI/TUI, desktop app, API, mobile app, or multi-surface? Pick the primary user surface and note secondary ones. (Skip Mode A for pure libraries with no runnable surface.)
- **Run**: Exact documented local start command (`package.json` scripts, `Makefile`, `Cargo.toml`, `pyproject.toml`, `README`). Note ports, env vars, migrations, seed data, and auth.
- **Drive**: Prefer existing harnesses first (Playwright/Cypress, expect/PTY helpers, curl endpoints, debug port), then generic recipes (browser/CDP for web/Electron, tmux/PTY for CLI/TUI, HTTP for APIs).
- **Observe**: Concrete proof artifacts (screenshots + ARIA snapshots, terminal transcripts + exit codes, HTTP responses, DB/file side effects).
- **Isolate**: Can two instances run side by side (ephemeral ports, temp data dir, separate profile)? If not, state it explicitly—refusing to double-drive beats corrupting a live session.

If the checkout does not build or start as-is, fix or report that first. Never write a verification skill against a broken base.

### A2. Generate `<skills>/verify-<app>/SKILL.md`

Must start with valid YAML frontmatter (`name: verify-<app>` and `description` naming the app, surface, and when to use it) and contain six concrete sections grounded in A1 (zero placeholders):

1. **Launch**: Exact startup command + readiness signal (usable state from empty data dir, including migrations/seed—not merely port open). For short-lived CLIs/TUIs, build once and start each drive in an isolated PTY/tmux or temp dir. Include teardown.
2. **Doctor**: One read-only check answering "is this instance worth driving?" (process alive, right build/version, port owned by us, auth valid).
3. **Drive**: Real selectors/commands from this repo (prefer ARIA roles/accessible names, data attributes, prompt strings, or route paths over coordinates/DOM order).
4. **Evidence**: Exact proof standards & output path—drive the real user path (no internal setters/test-only backdoors), capture action + resulting state + side effects (files/rows/second read-only view), mock only across existing production boundaries, and verify what any dry-run mode actually skips.
5. **Cleanup**: Tear down only instances started by this run (never kill by generic process name). Remove instances and scratch state, **never** the proof artifacts.
6. **Helpers**: Any shipped script must be executable and its exact invocation shown in `SKILL.md`.

### A3. Seed the Feature Map (`features/README.md` + top 3–5 `features/*.md`)

Create `<skills>/verify-<app>/features/README.md` (baseline preconditions, driving conventions, proof/skip rules, feature index with relative links `./<feature>.md`) and one file per top user-facing feature (3–5 to start). Every feature file uses an H1 + 1-paragraph summary and **exactly four H2 sections in order**:

```markdown
# <Feature Title>
<One paragraph describing the user-visible behavior.>

## Sub-features
- `<id>` <one-line user behavior>

## How to get to it (user POV)
- <Every user entry point: button, shortcut, route, CLI command>

## Driving it with <harness>
Preconditions:
- <Exact healthy URL/binary/data state + doctor check>

- **<Step>.** <User action>. Run `<exact literal command>`. <Observable result>.
- **Proof.** Run `<capture command>`. <What the saved artifact must show>.

## Gotchas
- <Real traps or unmet seed preconditions; never weaken a journey to pass>
```

Keep implementation internals out of the map—name only user paths, stable handles, required state, commands, and observable proof.

### A4. Prove Before Handing Over & Commit Separately

1. Run the generated skill end to end once: `Launch` → `Doctor` → drive **one** mapped feature → capture proof → `Cleanup`.
2. Confirm proof artifacts still exist after cleanup (cleanup that deletes proof fails A4), and clean up after every failed attempt too.
3. If proved in a stand-in environment, list every unverified target step explicitly.
4. Commit `<skills>/verify-<app>/` in its **own dedicated commit** (`docs(verify): add verify-<app> E2E skill`) — never mix `.agents/skills/**` with business code (`commit-policy` `referee` isolation).

---

## Mode B: Maintain & Audit an Existing E2E Verification Skill

Triggered on demand or when `code-ratchet` signals `[verify-skill:index]`, `[verify-skill:stale]`, or `doc-sync` drift on `verify-*`. **Only edit files inside `<skills>/verify-<app>/` during Mode B** (never edit product code in the same pass):

1. **Index hygiene**: Compare `features/README.md` against sibling `features/*.md` and check `SKILL.md` YAML frontmatter; fix missing, orphan, or dead links.
2. **Source drift wave**: Check source entry points (parallel read-only subagents on large maps) and flag doc/command/selector drift vs. live code; sweep recent git commits since the last verify-skill update for unmapped routes, pages, commands, or APIs.
3. **Live pass**: Run `Doctor` and exercise every mapped feature live in one session (or isolated PTY/tmux per CLI drive). Confirm proof artifacts survive cleanup and leave zero stranded processes/ports/temp files.
4. **Triage & Ship**: Fix doc drift and harness gaps inside `<skills>/verify-<app>/` (re-driving every harness fix live). Report product regressions to the user without papering over them in docs. Commit skill updates separately (`docs(verify): reconcile verify-<app>`) and report outcome as **clean**, **changed**, or **blocked** (exact blocker).

---

## Mode C: Verification Loop Audit (Lean / Fast / Robust)

Strictly **read-only** empirical diagnosis of the repo's AI agent check & test loop. Run real commands, cite measured durations, counts, and `file:line` evidence (never speculate), adapt to project type (skip browser QA for pure CLIs/libraries), and wait for user approval before editing anything.

1. **Phase 0 — Baseline Capture**: Measure cold vs. warm duration of static checks (lint/typecheck/format), total test wall time & count, per-file timing leaderboard (parallel stragglers), Top 10 slowest individual tests, and whether an edit-time fast inner loop (`<3–5s`) is split from full pre-commit/CI checks.
2. **Phase 1 — Lean (Signal-to-Noise & Weeding)**: Flag implementation-coupled brittle tests (private helpers, call-order mocks, fragile DOM snapshots, 1:1 mirror micro-tests), distorted mocks diverging from prod, dead/skipped/tautological/kitchen-sink tests, and missing critical-path boundary/E2E tests. Output concrete delete/merge/rewrite targets with `file:line`.
3. **Phase 2 — Fast (Feedback Speed)**: Audit missing incremental caches (`eslint --cache`, `tsc --incremental`, `pytest` cache), serial long-tail test files, repeated expensive I/O (redundant subprocesses / `git init` / cold boots), heavy legacy toolchains, and fast/slow loop splits.
4. **Phase 3 — Robust (Beyond Unit Tests)**:
   - **Real-environment / Visual QA**: Recommend Mode A (`verify-<app>`) if runnable UI/service/CLI lacks live proof.
   - **Property-Based Testing / Fuzzing**: Pick 2–4 pure-logic modules (parsers, round-trips, risk/auth/pricing math, state transitions, bypass guards), define concrete invariants, and match tool (`fast-check`, `hypothesis`, `testing.F`, `proptest`, or zero-dep PRNG).
   - **Concurrency / State-Machine Verification**: Flag stateful/lock/funds/sync/idempotency races needing multi-process stress tests or small-scope model checking.
   - **Anti-Recurrence Guardrails**: Specify which bad patterns should be sealed into `.ratchet.json`, lint, CI, or `REVIEW.md`.
5. **Deliverable**: Output a **One-Page Health Scorecard** (Lean / Fast / Robust Red/Yellow/Green + metrics), **Evidence-Backed Issue List** (`file:line`), and **ROI-Ranked Roadmap** (Quick Wins <= 0.5d, Medium-Term 1–2d, Long-Term Moat), then ask the user which item to execute first.
