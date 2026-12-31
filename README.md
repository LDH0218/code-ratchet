<div align="center">
  <img src="./assets/logo.svg" alt="code-ratchet logo" width="68" height="68" />
  <h1>code-ratchet</h1>
  <p><strong>Zero-dependency architecture boundaries &amp; quality ratchet for JS/TS, Python, Go, Rust &amp; C/C++ — in milliseconds.</strong></p>
  <p>
    <a href="./README.zh-CN.md">简体中文</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#what-it-catches">Guardrails</a> ·
    <a href="#architecture-boundaries--cycle-ratchet-boundaries">Boundaries</a> ·
    <a href="#benchmarks--toolchain-comparison">Benchmarks</a> ·
    <a href="#supported-harnesses">Harnesses</a>
  </p>
  <p><code>Zero npm deps</code> · <code>Node ≥ 18</code> · <code>JS/TS · Python · Go · Rust · C/C++</code> · <code>10+ AI Harnesses</code> · <code>MIT</code></p>
</div>

---

AI coding agents rarely fail loudly—they rot codebases quietly. They violate layer boundaries with direct IO imports, leave behind dead barrel re-exports and 1-line forwarding shims after refactors, stuff 300 lines into oversized files, copy-paste renamed clones, drop `// ... existing code ...` stubs, or sneak `// ignore` comments to silence checks.

Piling prose warnings into `AGENTS.md` / `CLAUDE.md` causes **Context Rot**—rules bloat the prompt and fade under long sessions—while turning on strict linters explodes legacy repos with hundreds of existing errors.

**`code-ratchet` replaces prose warnings with deterministic physical boundaries and shrink-only `.ratchet.json` baselines.** It enforces a clean three-stage workflow — **Design-time** impact briefs (`audit --impact` + non-blocking Claude `PreToolUse` `additionalContext` / Antigravity `PreInvocation` `injectSteps`), **Real-time** hooks (**`PreToolUse` in `< 1 ms`** before bad edits hit disk + **`Stop` in ~2–22 ms**), and **Commit-time** `commit-gate` cross-file closure & anti-forgetting reminders — feeding actionable `FIX:` instructions straight back into the agent loop:

```text
[code-ratchet] Blocked 5 new regression(s). Fix them before finishing:
- [boundaries:domain-pure] src/domain/order.ts:4 -> node:fs — Keep domain pure; inject IO ports from outer layers.
- [boundaries:cycle] src/core/a.ts -> src/core/b.ts -> src/core/a.ts — break circular dependency
- [dead-exports] src/ledger.ts:18 'formatOldTelemetry' has 0 references anywhere — FIX: delete this dead export
- [thin-shim] src/routes.ts:64 'legacyChapterHref' forwards directly to 'dailyChapterHref' — FIX: Hard Cutover callers & delete shim
- [anti-gaming] src/billing.ts: unauthorized 'ratchet-ignore' added vs HEAD — FIX: fix root cause or run 'code-ratchet approve'
```

### Why `code-ratchet`?

- **Physical boundaries over prose rules (anti Context Rot)**: Move architectural fences, layer isolation, stdlib/IO bans, and quality caps out of bloated `AGENTS.md`/`CLAUDE.md` docs into executable `.ratchet.json` rules enforced at write time (`PreToolUse`) and turn end (`Stop`).
- **Freeze legacy debt, block only new regressions, auto-tighten on cleanup**: First run snapshots existing oversized files, complex functions, boundary edges, cycles, shims, clones, and anti-patterns into `.ratchet.json`. Untouched legacy code passes; new regressions block immediately; every cleanup ratchets baselines permanently downward.
- **Zero-dependency runtime across JS/TS, Python, Go, Rust & C/C++ and 10+ AI harnesses**: Runs offline on bare Node `≥ 18` with native adapters for **Claude Code**, **Codex CLI**, **Antigravity**, **Cursor**, **OpenCode**, **Cline**, **Factory Droid**, **GitHub Copilot**, **Windsurf**, **AWS Kiro**, and **Git `pre-commit` / `commit-msg`**, with built-in loop guards so hooks never brick a session.

---

## Quick Start

### 1. Install hooks once per machine

```bash
# Auto-detect & install into all local AI harnesses (persists offline runtime to ~/.code-ratchet/runtime)
npx github:LDH0218/code-ratchet install
npx github:LDH0218/code-ratchet status
```

Or install via native plugin marketplaces:

```bash
# OpenAI Codex CLI / Codex App
codex plugin marketplace add LDH0218/code-ratchet
codex plugin add ratchet@code-ratchet

# Claude Code (inside chat)
/plugin marketplace add LDH0218/code-ratchet
/plugin install ratchet@code-ratchet
```

### 2. Enable once per repository

Run **`/ratchet`** inside your AI coding tool (or `npx code-ratchet` in your terminal) to snapshot `.ratchet.json` and commit it. There is only **one** slash entry point to remember — bare **`/ratchet`** checks regressions, triages architecture & debt, and offers the right next step, while **`/ratchet <plain-language goal>`** routes straight to the matching CLI workflow:

- **Blocking checks & P0–P3 debt clearing** (`code-ratchet check` · `status --debt --repo-only`) — Auto-initializes new repos, blocks new regressions first, and presents an ROI-ordered **P0–P3** legacy + `[yellow-zone]` debt board (P2/P3 ranked by 30-day git churn `HOT`/`COLD`, with `[boundaries:scc-cluster]` hub warnings) so you clear `HOT` debt in verified Hard Cutover batches, keep cohesive `COLD` files exempt, and auto-tighten `.ratchet.json`.
- **Pre-edit design impact** (`code-ratchet audit --impact [files...]`) — Read-only `< 4 KB` pre-edit brief before touching high-fan-in hubs or shared contracts: shows reverse dependents (1-hop blast radius + 2-hop cross-module spread), explicit `.ratchet.json` `parity` siblings + auto git co-change siblings, scoped `REVIEW.md` hazards, shared contract anchors, and companion tests. On Claude Code, `PreToolUse` also auto-injects a session-once, non-blocking `additionalContext` impact brief (`< 1 ms`, cache-only) when editing high-signal files.
- **Architecture X-Ray review & optional Kernel Recast** (`code-ratchet audit --brief` · `audit --recast`) — Generates a compact (`< 4 KB`) Architecture X-Ray packet (Tarjan SCC cycle clusters `[arch:cycle-scc]`, adaptive workspace/crate submodule bucketing, mutual folder coupling, sparse cross-drawer leaks, mixed-role dirs, Top 8 hub-weighted focal files) to audit real design flaws and lock accepted fixes into `.ratchet.json`; when `[recast-candidate]` fires or structural rot exceeds patching ROI, escalates to the read-only Kernel Recast Dossier + bundled 5-stage microkernel playbook inside `skills/ratchet/` (5 top-level nails + **Inherit Existing UI** vs. **Full UI Rebuild** track choice before coding).
- **Git bug-history mining & `REVIEW.md` loop** (`code-ratchet audit --mine --split dev` / `holdout`) — Read-only `< 4 KB` bug-history exam (filters `structural-fix` noise, withholds a deterministic ~25% zero-leakage `holdout` split, and emits `logic-fix` positives, `recurrenceClusters`, optional low-confidence `suspectIntro`, and `negativeControls`): seals repeat defects via the mechanical escalation ladder first (architecture/types, `.ratchet.json` `boundaries`/`layout`/`patterns[]`, or boundary contract tests — proving each check fails on a real past bug and dropping superseded prose rules), then distills only static-unreachable semantic/concurrency/state-machine hazards into a 1-screen `REVIEW.md` blind-validated on `dev` + `negativeControls` and verified out-of-sample on `holdout`.
- **Human sign-off** (`code-ratchet approve`) — Blesses intentional `ratchet-*` directives and re-samples baselines.
- **Repo & cross-repo fleet health** (`code-ratchet status --all` / `--debt`) — Inspects local harness installation, repo debt tiers, and cross-repo fleet audit (`ARCH_STRUCTURAL_ALERT`, `CAP_CEILING_PRESSURE` & `LOW_RULE_PRECISION` radar signals plus a full-coverage Guardrail Scorecard spanning all built-in rules & dynamic `patterns` with per-pattern breakdown, 4-tier ROI health statuses `NOISY` / `ACTIVE` / `CLEANED` / `SILENT` grouped by `cheap-regex` vs `heavy-graph` cost, and onboarding-safe `layout` baseline tracking).

> Repositories **without** `.ratchet.json` are skipped silently in **0.01 ms** in-proc (**< 6 ms** net above bare Node spawn)—zero interference with other projects.

### 3. Cloud projects & GitHub Actions PR gate (zero global install)

For fresh cloud containers or teams that don't run `code-ratchet install` locally, commit a minimal `.claude/settings.json` so Claude Code auto-loads `hooks/hooks.json` (`PreToolUse` + `Stop`) from the plugin marketplace:

```json
{
  "extraKnownMarketplaces": {
    "code-ratchet": {
      "source": {
        "source": "github",
        "repo": "LDH0218/code-ratchet"
      }
    }
  },
  "enabledPlugins": {
    "ratchet@code-ratchet": true
  }
}
```

In headless or auto-approval sessions (`permission_mode` of `auto`/`dontAsk`/`bypassPermissions`, or `CODE_RATCHET_NON_INTERACTIVE=1`), `PreToolUse` runs **fail-closed**: anti-gaming `ask` prompts automatically upgrade to `deny`.

Pair it with a read-only GitHub Actions PR gate (requires `fetch-depth: 0` for `merge-base` diffing; catches new regressions plus committed config relaxations and suppressions):

```yaml
name: code-ratchet
on: [pull_request]
jobs:
  ratchet:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - run: npx --yes github:LDH0218/code-ratchet check --base ${{ github.event.pull_request.base.sha }}
      # Optional: < 4 KB PR blast-radius brief for AI code review context
      # - run: npx --yes github:LDH0218/code-ratchet audit --impact --base ${{ github.event.pull_request.base.sha }}
```

---

## What It Catches

### Three-Stage Guardrails (Design-Time Impact + Real-Time `PreToolUse`/`Stop` + Commit-Time `commit-gate`)

- **Design-time (`audit --impact` & Claude `PreToolUse` `additionalContext`)**: inspect reverse blast radius, explicit `parity` + auto git co-change siblings, scoped `REVIEW.md` hazards, shared anchors, and companion tests before editing high-fan-in modules — non-blocking, zero churn.
- **Real-time (`PreToolUse` `< 1 ms` + `Stop` `~2–22 ms`)**: zero mid-work false positives — enforces hard single-file & immediate cross-file guardrails (`boundaries`, `fragmentation` `maxParams`/`maxProps`, `placeholder`, `testIntegrity`, `hardcoding`, `syncIo`, `noUndef`, `anti-gaming`, file/function size & complexity).
- **Commit-time (`commit-gate` & CLI `check`)**: enforces vertical-slice atomic commits with change-kind isolation (referee/lockfile/privileged-ops & bulk renames), cross-file closure (`deadExports`, `thinShim`, `duplicateCode`, `fragmentation:companionWarn`, `long-line`, `boyScout`, `extraChecks`), and session-once anti-forgetting reminders (`docSync` + `parity`).

| Guardrail | What It Blocks | Legacy Baseline | Notes |
| :--- | :--- | :---: | :--- |
| **`pre-edit` (`PreToolUse`)** | Before writing to disk on Antigravity, Claude Code & Codex (`Edit\|Write\|MultiEdit\|apply_patch`): blocks `protectedPaths` (`migrations/**`), net additions `> 5L` over file cap (with `surgical split hint`), newly introduced single-file `boundaries` / `encapsulate` / 1-hop `denyTransitive` violations (even to uncreated target paths, while allowing legacy baseline edges), newly introduced `fragmentation` signature bloat (`maxParams`/`maxProps`), `placeholder`, `test-integrity` tautologies/empty/`.only`, single-file `hardcoding`, non-cosmetic `patterns`, `nested-button`, `*ForTest(s)` backdoors, and `git commit` policy violations; **semantic JSON diff on `.ratchet.json`** silently allows tightening edits (e.g. adding `boundaries`/`parity`, shrinking baselines) while prompting `ask` (Codex `deny`) with exact relaxation reasons on loosened rules, new `ratchet-*` directives, or skipped tests | Auto-frozen | `< 1 ms` boundary check; shrinks (`delta <= 0`) and small transitions (`<= 5L`) pass immediately (Delete-First); in Auto/Headless mode (`permission_mode`: `auto`/`dontAsk`/`bypassPermissions`, or `CODE_RATCHET_NON_INTERACTIVE=1`), anti-gaming `ask` prompts fail-closed to `deny`; on Claude Code `allow`, injects session-once non-blocking `additionalContext` design-impact brief for high-signal files; session-isolated |
| **`boundaries`** | Architecture dependency & cycle ratchet across JS/TS (`.js`/`.jsx`/`.mjs`/`.cjs`/`.ts`/`.tsx`/`.mts`/`.cts`), Python, Go, Rust, and C/C++: layered `from`/`fromNot` -> `deny`/`allow`/`denyTransitive` (multi-hop taint tracking), `encapsulate` module facade locks, `(*)`/`$1` sibling isolation, `re:` (target & raw matching), cross-language stdlib/IO fences, and Hydra-proof Tarjan SCC `noCycles` (`baseline.sccs` envelope for `>= 3`-node SCCs, `ignoreTypeImports: true` default; Go grouped by package dir) | Auto-frozen (`baseline`) | `PreToolUse` (`< 1 ms`) + v5-cached `Stop Hook` (`~2.4 ms` warm); shrinking an SCC auto-tightens monotonically with zero whack-a-mole regressions; surfaces P1 `[boundaries:scc-cluster]` hub warnings under `status --debt`; auto-presets on `init` for layered repos |
| **`deadExports`** | **Gen-21 lightweight import-graph** JS/TS dead-export detection (catches unused barrel re-exports & same-name symbol collisions while honoring `package.json` entrypoints, `import * as ns`, and `export *`) plus conservative Python (`.py`), Rust (`.rs`, incl. `format!("{IDENT}")` capture awareness), and Go (`.go`) | Auto-frozen | Separates prod vs test callers (`[test-only-export]`); auto-exempts Next.js routes, `components/ui/`, `index.*`, configs, `.d.ts`, `bin/*`, Python decorators/`scripts/`/`__main__`, Rust FFI/proc-macro/`#[cfg(test)]`/`lib.rs`, and Go receivers/`cmd/**` |
| **`thinShim`** | Newly added 1-line exported pass-through wrappers across JS/TS plus conservative Python, Rust, and Go | Auto-frozen | Tracks internal imports with pure argument pass-through only—0 FPs on npm wrappers (`cn -> twMerge`), DI facades, decorated handlers, FFI exports, or Go receivers |
| **`placeholder`** | Lazy AI comments (`// ... existing code ...`), `throw new Error("TODO")`, Rust `todo!()`/`unimplemented!()`, Go `panic("TODO")`, Python `raise NotImplementedError("TODO")`, empty exported stubs — across prod AND `tests/` | Auto-frozen | Respects `#[cfg(test)]` & `noop` helpers; ignores string literals |
| **`testIntegrity`** | Anti-test-tampering across JS/TS, Python, Rust (`#[cfg(test)]`), and Go: blocks new `.skip` / `#[ignore]` / `t.Skip` / `@pytest.mark.skip`, `.only`, tautological assertions, and empty test bodies | Auto-frozen | `PreToolUse` prompts `ask` on new skips and `deny` on `.only`/tautologies/empty tests |
| **`duplicateCode`** | Variable-renamed copy-paste functions across files (Baker Type-2 alpha-renaming hash, `>= 10` lines, `>= 40` tokens) | Auto-frozen | All 5 core languages; `.git/code-ratchet.cache.json` + anchor prefilter keeps `commit-gate` / CLI scans fast |
| **`fragmentation`** | Forced-split smells: signature bloat (`> 7` params / `> 12` destructured props) and single-caller `*_helpers` / `*-parts` / `*-sections` companion files | Auto-frozen | `maxParams`/`maxProps` enforced in real-time (`PreToolUse` + `Stop`); `companionWarn` deferred to `commit-gate`/CLI; exempts `self`/`this`, constructors, and `next/dynamic` / `React.lazy` splits |
| **`hardcoding`** | Personal paths (`/Users/...`), hardcoded `localhost:PORT`, tiered silent env fallbacks (flags secrets/endpoints/URLs/model literals while allowing benign tuning knobs like `PORT`/`TIMEOUT_MS`/`LOG_LEVEL`), and multi-file env/URL/model/config-path drift | Auto-frozen | Pushes static constants to one module and env config to a single Crash-Early entrypoint; auto-skips test runners (`node:test`, `vitest`, `pytest`) |
| **`docSync`** | Stale repo path refs, dead `package.json` script refs, static `HANDOFF.md` files, and bloated root `AGENTS.md`/`CLAUDE.md`/`GEMINI.md` (`> 200L`) | Auto-frozen | Deterministically ignores `config.ignore`, `.gitignore` (incl. `!` negations), and build dirs (`dist/`, `build/`, etc.) |
| **`anti-gaming`** | Unauthorized `ratchet-ignore`/`ratchet-max-*` directives AND net-new native tool suppressions (`@ts-ignore`, `@ts-nocheck`, prod `@ts-expect-error`, `eslint-disable`, `oxlint-disable`, `biome-ignore`, `# type: ignore`, `# noqa`, `# nosec`, `//nolint`, Rust `#[allow(warnings\|clippy::*\|dead_code\|unused*)]`, `NOLINT`) vs Git `HEAD` (or `merge-base` with `--base <ref>`), plus fail-closed semantic relaxation checks on `.ratchet.json` and static checker configs (`tsconfig*.json`, `.eslintrc.json`, `oxlintrc.json`, `biome.json(c)`, `ruff.toml`, `pyproject.toml`) | Git `HEAD` / `--base` + `approve` | Prevents agents from silently weakening guardrails or silencing static checkers without nagging on legacy suppressions, `package.json`, broken-config repairs, or test `@ts-expect-error` |
| **Size, Complexity & `boyScout`** | Deep-module caps (`.ts/.tsx/.js/.jsx/.mjs/.cjs/.mts/.cts/.vue/.svelte/.css/.scss/.c/.cpp/.h`: **1000L**, `.rs/.go/.py`: **1100L**), function cap (**200L** logic / **300L** JSX), cognitive complexity (**40** logic / **65** JSX) | Auto-frozen + step-down | Net regressions, material rewrites (`> 5L` / `>= 10%` of fn), and legacy hardcoding line touches hard-block; tiny zero-delta or unrelated-line edits emit `[yellow-zone]` warnings (`boyScout: false` to disable) |
| **`syncIo` & `noUndef`** | Blocking `*Sync` FS/process calls inside JS/TS `async` functions (`syncIo`); zero-config `oxlint` `no-undef` on unchecked JS/ESM repos (`noUndef`) | Auto-frozen | Both respect baselines and inline exemptions; `noUndef` skips cleanly if `oxlint` is absent |
| **`parity`** | Sibling file groups in `.ratchet.json` that must be reviewed together (e.g., mirrored templates, i18n READMEs, multi-harness manifests) | Config (`mode`) | Surfaced at design-time (`audit --impact` & Claude `additionalContext`) and enforced at `commit-gate`: `mode: "warn"` fires a session-once anti-forgetting reminder (`CODE_RATCHET_NON_INTERACTIVE=1` downgrades to warning), while `mode: "error"` hard-blocks partial commits (`[commit:parity]`) in both PreToolUse and git `pre-commit` hooks (weakening/removing groups requires approval) |
| **`commit` & `extraChecks`** | Change-kind atomic commit guardrails (`commit-plan`, `pre-commit`, `commit-msg`) + custom fast project commands (`extraChecks` with `extensions` / `onHook` scoping) | Config / pass-fail | Allows vertical-slice commits across directories freely (optional `<scope>`) while isolating referee/governance (`.ratchet.json`, `AGENTS.md`, `REVIEW.md`, `.agents/skills/**`), dependency lockfiles, and privileged ops (`ops/vps/**`, `systemd/**`, `allowed_signers`); blocks `--no-verify`, oversized or mixed-isolation bulk `git add -A`/`.`, and mixed bulk-rename+feature commits (`[commit:mixed-refactor]`); exempts test files, stylesheets (`.css/.scss/.sass/.less`), and data assets from `maxLines` (default **1000L**) and pure `R100` `git mv` moves from `maxFiles`; supports optional `opsPaths` / `requireOpsOnBreaking` (`OPS: <action\|none>`) |

---

## Architecture Boundaries & Cycle Ratchet (`boundaries`)

Define declarative layer fences, exclusions (`fromNot`), sibling module isolation (`(*)` -> `$1`), stdlib/IO bans, pure allowlists (`allow` + `denyExternal`), multi-hop transitive taint tracking (`denyTransitive`), module facade locks (`encapsulate`), and circular-dependency detection (`noCycles`) in `.ratchet.json`:

```json
{
  "boundaries": {
    "mode": "error",
    "noCycles": { "enabled": true, "ignoreTypeImports": true },
    "ignoreTypeImports": false,
    "aliases": { "@/*": "src/*" },
    "encapsulate": [
      { "id": "feature-facade", "dirs": ["src/features/*"], "public": ["index.*", "public.*", "__init__.py", "mod.rs"] }
    ],
    "rules": [
      {
        "id": "domain-pure",
        "from": "src/domain/**",
        "fromNot": ["src/domain/fixtures/**"],
        "deny": ["src/infra/**", "node:fs", "fs", "pathlib", "os/exec", "std::fs", "fstream", "stdio.h", "sys/socket.h"],
        "message": "Keep domain pure; inject IO ports from outer layers."
      },
      {
        "id": "ui-no-fs-transitive",
        "from": "components/**",
        "denyTransitive": ["node:fs"],
        "message": "UI must not reach node:fs directly or transitively."
      },
      {
        "id": "feature-isolation",
        "from": "src/features/(*)/**",
        "deny": ["src/features/**"],
        "allow": ["src/features/$1/**"]
      },
      {
        "id": "core-allowlist",
        "from": "re:^src/core/.+",
        "allow": ["src/core/**", "src/shared/**"],
        "denyExternal": true,
        "ignoreTypeImports": true
      }
    ],
    "baseline": { "edges": {}, "cycles": [] }
  }
}
```

- **Two-stage enforcement**: `PreToolUse` blocks newly introduced single-file, `encapsulate`, and direct 1-hop `denyTransitive` violations in **`< 1 ms`** (including uncreated target paths, while allowing edits to files with existing baseline edges). `Stop Hook` and `check` use a v5 `.git/` import-edge cache (**`~2.4 ms` warm**) to run full-graph `denyTransitive` shortest-path BFS (frozen under stable `from ~~> target` baseline keys) and Hydra-proof Tarjan SCC cycle detection (`noCycles.ignoreTypeImports: true` by default, Go grouped by package dir, tracking `>= 3`-node SCCs under `baseline.sccs` so shrinking a mega-SCC auto-tightens cleanly without unmasking false regressions).
- **Smart auto-init, flat-root targets & P1 debt**: `code-ratchet init` scopes `.ratchet.json` to detected repo languages and automatically presets `boundaries` (freezing legacy edges so existing repos pass immediately) when it detects top-level `core`/`domain`/`engine` + outer dirs, Next.js `lib` + `app`/`components`, or workspace sub-roots (`crates/*/src`, `packages/*/src`, `scripts/*`), while staying quiet on flat repos. Bare root-file patterns with code extensions (e.g. `content.js`, `content-*.js`) match flat-root internal files directly without a `path:` prefix (while keeping external packages like `highlight.js` working and warning on ambiguous bare root non-code files). Cleaned edges/cycles auto-tighten; legacy violations appear under `status --debt` **P1**.
- **Inline escape hatches**: `// ratchet-ignore:boundaries` or `// ratchet-ignore:boundaries:<ruleId>` (guarded by `anti-gaming` until blessed via `code-ratchet approve`).

### Sibling Parity Groups (`parity`) & Design-Time Impact (`audit --impact`)

Declare multi-file sibling groups in `.ratchet.json` (`mode: "off" | "warn" | "error"`) to surface untouched counterparts before editing (`code-ratchet audit . --impact <files...>`, plus Claude Code's cache-only `< 1 ms` `PreToolUse` `additionalContext`) and remind once per session at `commit-gate` if only part of a group is staged:

```json
{
  "parity": {
    "mode": "warn",
    "groups": [
      {
        "id": "readme-i18n",
        "files": ["README.md", "README.zh-CN.md"],
        "reason": "Keep English and Chinese documentation in sync."
      }
    ]
  }
}
```

---

## Supported Languages (5 Core Languages)

Focused strictly on **JS/TS, Python, Go, Rust, and C/C++** — powered by a zero-dependency language adapter registry with comment/string-aware lexing and lazy manifest loading (`tsconfig.json`, `package.json`, `pyproject.toml`, `go.mod`, `Cargo.toml`):

| Language | Out-of-the-Box Capabilities |
| :--- | :--- |
| **JS / TS** (`.js`/`.jsx`/`.mjs`/`.cjs`/`.ts`/`.tsx`/`.mts`/`.cts`) | `boundaries` (`tsconfig` `paths`/`baseUrl`/3-level `extends`, `package.json` `#imports`, `node:*` built-ins), **Gen-21 import-graph `deadExports`** (barrel re-exports, same-name collisions, `package.json` entrypoints), `thinShim`, `syncIo`, `noUndef`, `fragmentation`, `hardcoding`, `docSync`, `svg-inline-bloat`, `testIntegrity`, `ts-explicit-any`, `ts-empty-catch`, `nestedButton` |
| **Python** | `boundaries` (`pyproject.toml` roots, relative `.`/`..` imports, stdlib; auto-skips `site-packages`, `dist-packages`, `*-venv`, and `pyvenv.cfg` virtualenvs), conservative `deadExports` & `thinShim` (exempts decorators, `scripts/`, `__main__`, non-`__all__` local helpers), `python-bare-except`, `python-bare-type-ignore`, `placeholder`, `testIntegrity`, `duplicateCode` |
| **Rust** | `boundaries` (`Cargo.toml` & workspace crates incl. custom `[lib] name`, `mod` incl. `#[path]` parent `super::` tracking, recursive `use` trees, **inline fully-qualified `std::`/`crate::`/`super::`/workspace paths without `use`**, `super::` -> `mod.rs`, Rust 2018 relative `pub use`, stops at `#[cfg(test)]`), conservative `deadExports` (incl. `format!("{IDENT}")` capture awareness) & `thinShim`, `rust-unwrap`, `rust-silent-discard`, `todo!()`/`unimplemented!()`, `testIntegrity` |
| **Go** | `boundaries` (`go.mod` module mapping, package-dir Tarjan cycle detection, Go stdlib), conservative `deadExports` & `thinShim` (exempts receiver methods, `//export`, `main.go`, `cmd/**`), `go-panic`, `placeholder`, `testIntegrity`, `duplicateCode` |
| **C / C++** | **1000L** file cap across `.c/.cc/.cpp/.cxx/.h/.hpp`, function size & cognitive complexity, `cpp-empty-catch` (with `/* intentional */` exemption), `boundaries` (`#include "..."` local/uncreated headers + `#include <...>` C/C++/POSIX/Windows stdlib headers such as `fstream`, `stdio.h`, `sys/socket.h`), `placeholder`, `duplicateCode` |
| **Shared Across All Stacks** | Tiered file/function caps, cognitive complexity, `boyScout` step-down, `placeholder`, `testIntegrity`, `duplicateCode`, `hardcoding`, `docSync`, `long-line` (`> 160` chars in logic files), `commit` change-kind isolation & size guardrails, and custom `.ratchet.json` `patterns` / `extraChecks` |

---

## Benchmarks & Toolchain Comparison

`code-ratchet` replaces ad-hoc prompt rules and pairs cleanly with compiler-grade tools: **Oxlint / Biome / Ruff / Clippy** own single-file syntax & type lint, **`code-ratchet`** owns millisecond cross-harness `PreToolUse` + `Stop` ratchets & architecture boundaries, and **Knip / CI** run deep periodic npm-dependency & orphan-file audits.

![Passive vs. Active Boundary & Toolchain](./assets/workflow-layers.svg)

### Real-World Head-to-Head Benchmarks (Apple Silicon, Read-Only)

| Comparison | Real Repo / Workload | Active 2026 Leader | `code-ratchet` (Zero Deps) | Key Takeaway |
| :--- | :--- | :--- | :--- | :--- |
| **JS/TS Boundaries & Cycles** | 746-file Next.js/TS repo (6 rules + value cycles) | **`dependency-cruiser v18`** (`3,347 ms` cold · `339 ms` warm) | **`360 ms` cold · `~2.4 ms` warm · `0.39 ms` `PreToolUse`** | **15/15 exact rule parity** & **7/7 SCC cycle parity** — **~9× faster cold, ~140× faster warm**, plus `< 1 ms` write-gate & shrink-only baselines |
| **Python Boundaries** | 10-file multi-module fixture + 32 real `.py` files | **`tach v0.35`** (`90.9 ms` / `103.4 ms`) | **`9.55 ms` / `7.75 ms` · `0.30 ms` `PreToolUse`** | **4/4 exact layer parity**, **~10× faster**, adds stdlib fences & `PreToolUse`; pair with `tach` if you need symbol-level `[[interfaces]]` |
| **JS/TS Dead Exports** | 746-file Next.js/TS repo | **`Knip v6` (Oxc)** (`1,375 ms` · 595 unused exports) | **Gen-21 import-graph (`1,084 ms` · 601 dead · `0 / 601` verified FP)** | **0% verified FP**, catches unused barrel re-exports & same-name collisions + `[test-only-export]`; pair with `Knip` for unused npm deps & orphan files |
| **Rust Boundaries** | 146-file multi-crate Rust workspace | Ground-truth source audit | **`143.5 ms` cold · `1.31 ms` `PreToolUse`** | **99.0%** internal path hit rate (`881/890`), catches inline `std::fs`/`crate::` calls without `use` & Rust 2018 `pub use` |

### Core Engine Performance

Pure Node.js ESM with `changedOnly` Stop hooks, shared `lexCache`, anchor prefiltering, and `.git/` mtime+size caches:

![Real-World Stop-Hook Performance](./assets/benchmark-perf.svg)

| Benchmark (Apple Silicon) | Pure Engine | Notes |
| :--- | :---: | :--- |
| Unconfigured repo skip | **0.01 ms** | `< 6 ms` net overhead above bare Node spawn |
| 40-file incremental SLA (`npm run check:sla`) | **~1.55 ms** | Enforced `< 10 ms` CI gate |
| Single-file `PreToolUse` boundaries check | **0.3–1.3 ms** | Blocks forbidden/uncreated imports before disk write |
| 746-file Next.js/TS repo (`Stop` hook, 1 file changed) | **~22 ms** | Warm `.git/` cache (`~2.4 ms` boundaries alone) |

---

## Supported Harnesses

| Harness | Hook / Event | Config Path | Block Protocol |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `PreToolUse` (incl. `additionalContext`) + `Stop` / `.claude-plugin` | `~/.claude/settings.json` | `{"decision":"block","reason":"..."}` |
| **Codex CLI** | `PreToolUse` (`apply_patch`) + `Stop` / `.codex-plugin` | `~/.codex/config.toml` | `{"decision":"block","reason":"..."}` |
| **Antigravity** | `PreToolUse` + `PreInvocation` (`injectSteps`) + `Stop` native plugin | `~/.gemini/config/plugins/code-ratchet` | `{"decision":"continue","reason":"..."}` |
| **Cursor** | `stop` hook | `~/.cursor/hooks.json` | `{"followup_message":"..."}` |
| **OpenCode** | `session.idle` plugin | `~/.config/opencode/plugins/code-ratchet.mjs` | `client.session.prompt(...)` |
| **Factory Droid** | `Stop` hook | `~/.factory/settings.json` | `{"decision":"block","reason":"..."}` |
| **Cline** | `PreToolUse` (`attempt_completion`) | `~/Documents/Cline/Hooks/PreToolUse` | `{"cancel":true,"errorMessage":"..."}` |
| **GitHub Copilot / VS Code** | Repo `Stop` hook (`--copilot`) | `.github/hooks/code-ratchet.json` | `exit 2` + `stderr` |
| **Windsurf (Cascade)** | `pre_run_command` (`git commit`) | `~/.codeium/windsurf/hooks.json` | `exit 2` + `stderr` |
| **AWS Kiro** | `Stop` hook (`v1`) | `~/.kiro/hooks/code-ratchet.json` | `exit 2` + `stderr` |
| **T3 Code / Orchestrators** | Underlying Claude + Codex (`--t3code`) | `~/.claude` + `~/.codex` | Inherited automatically |
| **Git / Aider / Augment** | `pre-commit` + `commit-msg` (`--git-hook`) | `.git/hooks/pre-commit` | Non-zero exit + report |

---

## CLI & Escape Hatches

```bash
code-ratchet [check] [dir] [--changed | --base <ref>] [--readonly] [--debt] [--verbose] [--json] [--out <file>]
code-ratchet approve [dir] [--dry-run] [--json]
code-ratchet status [dir] [--all] [--fresh] [--repo-only] [--debt] [--verbose] [--json] [--out <file>]
code-ratchet audit [dir] [--brief | --recast | --impact [files... | --base <ref>] | --mine [--limit <N>] [--since <days>] [--split dev|holdout|all]] [--verbose] [--json] [--out <file>]
code-ratchet install [--link] [--all | --claude | --codex | --t3code | --opencode | --droid | --cursor | --cline | --windsurf | --kiro | --antigravity | --copilot | --git-hook]
code-ratchet uninstall [--all | ...]
```

> `--base <ref>` runs read-only PR validation or blast-radius analysis against `git merge-base <ref> HEAD` (requires full git history / `fetch-depth: 0` in CI).
> Agent/hook plumbing (invoked by `/ratchet` or hooks): `code-ratchet commit-plan [dir] [--json]`, `commit-gate`, `hook`.

When a human intentionally approves an exception, add a directive comment and run `code-ratchet approve`:
- File header (first 10 lines): `// ratchet-max-lines: <N>` or `// ratchet-ignore-file`
- Above function: `// ratchet-max-fn-lines: <N>` or `// ratchet-max-complexity: <N>`
- Specific line: `// ratchet-ignore:<rule-id>` (e.g., `boundaries`, `boundaries:<rule-id>`, `dead-exports`, `thin-shim`, `placeholder`, `test-integrity`, `duplicate-code`, `fragmentation`, `hardcoding`, `sync-io`, `no-undef`, `doc-sync`) or `// ratchet-ignore`

## License

MIT
