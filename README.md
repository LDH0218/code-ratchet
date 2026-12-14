<div align="center">
  <img src="./assets/logo.svg" alt="code-ratchet logo" width="68" height="68" />
  <h1>code-ratchet</h1>
  <p><strong>Stop AI coding agents from rotting your codebase — in ~20ms, with zero dependencies.</strong></p>
  <p>
    <a href="./README.zh-CN.md">简体中文</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#what-it-catches">Guardrails</a> ·
    <a href="#supported-harnesses">Harnesses</a> ·
    <a href="#performance">Benchmarks</a>
  </p>
  <p><code>Zero npm deps</code> · <code>Node ≥ 18</code> · <code>10+ AI Harnesses</code> · <code>MIT</code></p>
</div>

---

AI coding agents rarely fail loudly—they rot repositories quietly. They stuff 300 lines into an already-bloated file, leave behind dead exports and 1-line forwarding shims after refactors, copy-paste helpers with renamed variables, drop `// ... existing code ...` placeholders, or sneak `// ignore` comments to bypass your checks.

`CLAUDE.md` / `AGENTS.md` rules fade under long context windows, while strict linters explode with hundreds of legacy errors on existing repos.

When an agent tries to finish a turn, **`code-ratchet` intercepts it via native `Stop` hooks and feeds actionable `FIX:` instructions straight back into the loop:**

```text
[code-ratchet] Blocked 5 new regression(s). Fix them before finishing:
- [anti-gaming] src/billing.ts: unauthorized 'ratchet-ignore' added; fix root cause or run 'code-ratchet approve'
- [placeholder] src/billing.ts: 1 > baseline 0 (L42 [lazy-omission-comment] // ... existing code ...) — FIX: replace stub with real implementation
- [dead-exports] src/ledger.ts:18 'formatOldTelemetry' has 0 references anywhere — FIX: delete this dead export instead of leaving unused code
- [thin-shim] src/routes.ts:64 'legacyChapterHref' forwards directly to imported 'dailyChapterHref' — FIX: Hard Cutover by migrating callers and deleting this shim
- [duplicate-code] src/cart.ts:12::summarizeCart duplicates src/order.ts:15::computeDigest (12 lines, 63 tokens) — FIX: extract a shared helper
```

### Why `code-ratchet`?

- **Freeze legacy debt, block only new debt**: First run snapshots existing oversized files, complex functions, shims, clones, and anti-patterns into `.ratchet.json`. Old code passes untouched; new regressions fail immediately; every cleanup automatically ratchets watermarks downward.
- **Built for AI failure modes**: Catches what standard linters miss—lazy omission stubs, 0-reference refactoring exports, 1-line compatibility shims still called by old tests, variable-renamed copy-paste clones, sneaky `.skip` / `#[ignore]` / tautological test tampering, and unauthorized `ignore` comments added relative to Git `HEAD`.
- **One zero-dependency runtime, every AI harness**: Native adapters for **Claude Code**, **Codex CLI**, **Antigravity**, **Cursor**, **OpenCode**, **Cline**, **Factory Droid**, **GitHub Copilot**, **Windsurf**, **AWS Kiro**, and **Git `pre-commit`**—with built-in loop guards so hooks never brick a session or spin infinitely.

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

Run **`/ratchet`** inside your AI coding tool (or `npx code-ratchet` in your terminal) to snapshot `.ratchet.json` and commit it:

- **`/ratchet`** (`code-ratchet check --debt`) — Active debt clearer & daily check: clears new regressions first, then presents an ROI-ordered **P0–P3** legacy + `[yellow-zone]` debt board (P2/P3 ranked by 30-day git churn `HOT`/`COLD`) so you can refactor `HOT` debt in verified batches, keep cohesive `COLD` files exempt, and auto-tighten `.ratchet.json`.
- **`/ratchet approve`** — Human sign-off: blesses intentional `ratchet-*` directives and re-samples baselines.
- **`/ratchet status [--debt]`** — Inspects repo health, P0–P3 ROI debt tiers (`--debt`), and local harness hook status.

> Repositories **without** `.ratchet.json` are skipped silently in **< 5ms** above Node startup—zero interference with other projects.

---

## What It Catches

### AI Anti-Slop & Structural Ratchets (PreToolUse + Stop-Hook Gates)

| Guardrail | What It Blocks | Legacy Baseline | Notes |
| :--- | :--- | :---: | :--- |
| **`pre-edit` (`PreToolUse`)** | Before writing to disk on Antigravity, Claude Code & Codex (`Edit\|Write\|MultiEdit\|apply_patch`): blocks `protectedPaths` (`migrations/**`), net additions `> 5L` over file cap (with `surgical split hint`), and projected regressions (`function-size`, `complexity`, `fragmentation`, `patterns`, `nested-button`, `thin-shim`, `placeholder`, `test-integrity` tautologies/empty/`.only`, and `boyScout` step-down), plus `ask` before adding `ratchet-*` directives or skipped tests; tracks per-session touched files for concurrent isolation | Auto-frozen | File-size shrinks (`delta <= 0`) and small transitions (`<= 5L`) pass immediately (Delete-First) |
| **`placeholder`** | Lazy AI comments (`// ... existing code ...`), `throw new Error("TODO")`, Rust `todo!()`/`unimplemented!()`, Go `panic("TODO")`, Python `raise NotImplementedError("TODO")`, empty exported stub functions — across production AND `tests/` | Auto-frozen | Respects `#[cfg(test)]` & `noop` helpers; strips string literals so test fixture strings do not trigger |
| **`testIntegrity`** | Anti-test-tampering across JS/TS, Python, Rust (`#[cfg(test)]`), and Go: blocks new `.skip` / `#[ignore]` / `t.Skip` / `@pytest.mark.skip`, `.only` focus locks, tautological assertions (`expect(true).toBe(true)`, `assert True`, `assert_eq!(1, 1)`), and empty test bodies | Auto-frozen (`baseline`) | Existing skips freeze into `testIntegrity.baseline` & P0 debt; `PreToolUse` prompts `ask` on new skips and `deny` on `.only`/tautologies/empty tests; never penalizes table-driven test merges |
| **`deadExports`** | Newly added 0-reference or local-only extra JS/TS named exports across `.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs` (`"mode": "strict"`, `"testOnlyMode": "warn"` by default) | Auto-frozen | Distinguishes production vs test callers: exports kept alive only by tests surface as `[yellow-zone] [test-only-export]` & P0 debt (set `"testOnlyMode": "error"` to block); auto-exempts Next.js routes, `components/ui/`, `index.*`, configs, `.d.ts`, `bin/*` |
| **`thinShim`** | Newly added 1-line exported pass-through wrappers (`export function old(a) { return importedNew(a); }`) | Auto-frozen | Only tracks internal imports (`./`, `../`, `@/`, `~/`, `#`) with pure argument pass-through—0 false positives on npm wrappers (`cn -> twMerge`) or DI facades |
| **`duplicateCode`** | Copy-pasted functions across files even after renaming function & local variables (Baker Type-2 alpha-renaming hash) | Auto-frozen | Polyglot (`>= 10` lines, `>= 40` tokens); `.git/code-ratchet.cache.json` + anchor prefilter keeps Stop hooks ~5–22ms |
| **`fragmentation`** | Forced-split smells: signature bloat (`> 7` positional params / `> 12` destructured props) and single-caller `*_helpers` / `*-parts` / `*-sections` companion files (`[fragmentation-warn]`) | Auto-frozen | Exempts receivers (`self`/`this`), `new()` constructors, and intentional `next/dynamic` / `React.lazy` code-split chunks |
| **`anti-gaming`** | Unauthorized `// ratchet-ignore`, `// ratchet-max-lines`, or `// ratchet-max-complexity` added vs Git `HEAD` | Git `HEAD` + `approve` | Prevents agents from silencing guardrails behind your back |
| **Size, Complexity & `boyScout`** | Cliff file caps (`.tsx/.jsx/.vue/.svelte`: **750L**, `.ts/.mts/.cts/.js/.mjs/.cjs`: **700L**, `.css/.scss`: **800L**, `.rs/.go/.py`: **1100L**), function cap (**180L** logic / **300L** `.tsx/.jsx`), cognitive complexity (**40** logic / **65** `.tsx/.jsx`) | Auto-frozen + active step-down | Editing inside any watermarked oversized/complex function requires stepping down by `>= 10L` / `>= 2` complexity pts per edit by default (while editing sibling/same-name peer methods stays allowed with `[boy-scout]` hints and `autoTighten` won't self-lock across turns before commit); configure `boyScout.stepDownLines` / `stepDownComplexity` or `boyScout: false` |
| **`extraChecks`** | Custom fast project commands (e.g. `cargo fmt --check`, contract validators) | Pass/fail | Supports `extensions: [".rs"]` and `onHook: false` so frontend edits never spawn backend toolchains |
| **`syncIo`** | Blocking sync FS/process calls (`readFileSync`, `existsSync`, `execSync`, `spawnSync`, etc.) inside `async` functions across JS/TS | Auto-frozen (`baseline`) | Excludes `tests/`, `scripts/`, `ops/`, `bin/`, `cli*`, `config*`, `setup*`; blocks new regressions in both `PreToolUse` and `Stop` hooks (legacy counts auto-freeze & tighten) |
| **`noUndef`** | Undefined symbols in unchecked JS/ESM repos (no root `tsconfig` `checkJs: true`), auto-detected via `oxlint` (`~10-70ms`) | Auto-frozen (`baseline`) | Zero extra dependencies: runs `oxlint -A all -D no-undef` when installed and gracefully skips when absent; respects `ratchet-ignore:no-undef` |
| **Seam Check (`Stop`)** | Cross-file edit seams (`>= 3` modified non-test/non-doc/non-config prod files in a turn) | Advisory (`1-line`) | Appends one non-blocking `[seam-check]` note in Stop hook stderr prompting agents to inspect real callee implementations rather than guessing from names |

### Focused Core Language Support (High-Determinism Only)

Instead of shallow regexes across dozens of languages, `code-ratchet` focuses deeply on the 4 core stacks most used in AI coding:

| Stack | Out-of-the-Box Rules |
| :--- | :--- |
| **TypeScript / JavaScript / React / Tailwind / Tauri** | Full `.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs` coverage: `syncIo` (blocking sync I/O in `async`), `noUndef` (zero-config JS/ESM `oxlint` `no-undef`), `deadExports`, `thinShim`, `fragmentation`, `testIntegrity`, `ts-explicit-any`, `ts-empty-catch`, `tailwind-arbitrary-px` (suggests your CSS theme tokens; falls back to `css-important`), `nestedButton`, bidirectional `tauriIpc` sync |
| **Python** | `python-bare-except` (`except:`), `python-bare-type-ignore` (uncoded `# type: ignore`), `placeholder`, `testIntegrity`, `duplicateCode` |
| **Rust** | `rust-unwrap`, `rust-silent-discard` (`let _ = ...`), `todo!()`/`unimplemented!()` (production stops at `#[cfg(test)]`), `testIntegrity` (`#[ignore]` / `assert!(true)` / empty `#[test]`) |
| **Go** | `go-panic` in business packages (excludes `cmd/` and `_test.go`), `placeholder`, `testIntegrity` (`t.Skip` / empty `Test*`), `duplicateCode` |
| **Shared Across All 4** | Tiered file/function caps, cognitive complexity, `boyScout` step-down, `placeholder`, `testIntegrity`, `duplicateCode`, `long-line` (`> 160` chars in logic files; excludes `.tsx/.jsx`), and custom `.ratchet.json` `patterns` / `extraChecks` for any other language |

---

## How It Compares & Fits with Your Toolchain

`code-ratchet` complements compiler-grade tools rather than replacing them—use **Oxlint / Biome / Ruff / Clippy** for single-file lint, **`code-ratchet`** for 20ms cross-harness `Stop`-hook ratchets, and **Knip / CI** for deep full-graph dead-file & dependency audits:

![Passive vs. Active Boundary & Toolchain](./assets/workflow-layers.svg)

| Capability | **code-ratchet** | **slopguard** | **aislop** | **test-ratchet** | **Knip** | **Oxlint / Biome** | **imbue/ratchets** |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Zero dependencies (0 npm / no external binary) | **✔** | ✔ | ✖ | ✔ | ✖ | ✖ | ✖ |
| Legacy baseline freeze + auto-tighten ratchet | **✔** | ✖ | ✖ | ◐ *(PR skip count)* | ✖ *(DIY CI)* | ✖ | ✔ |
| `PreToolUse` write-gate + `Stop` hooks (10+ harnesses, session-isolated) | **✔** | ◐ *(Claude/Codex)* | ◐ *(Claude)* | ✖ *(CI only)* | ✖ | ✖ | ✖ |
| Anti-gaming (`ignore` vs `HEAD`) + anti-test-tampering (`testIntegrity`) | **✔** | ✖ | ✖ | ◐ *(JS/Py skips)* | ✖ | ✖ | ✖ |
| `thinShim` + anti-fragmentation (`>7` params / `>12` props) + `boyScout` | **✔** | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ |
| Placeholder stubs + variable-renamed clone detection | **✔** | ✔ *(stubs)* | ✔ | ✖ | ✖ | ✖ | ✖ |
| Call-graph `surgical split hint` + 30d churn P0–P3 debt | **✔** | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ |
| Full AST module reachability & npm dep audit | ◐ *(lexical)* | ✖ | ◐ | ✖ | **✔** | ✖ | ✖ |

---

## Supported Harnesses

| Harness | Hook / Event | Config Path | Block Protocol |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `PreToolUse` + `Stop` / `.claude-plugin` | `~/.claude/settings.json` | `{"decision":"block","reason":"..."}` |
| **Codex CLI** | `PreToolUse` (`apply_patch`) + `Stop` / `.codex-plugin` | `~/.codex/config.toml` | `{"decision":"block","reason":"..."}` |
| **Antigravity** | `PreToolUse` + `Stop` native plugin | `~/.gemini/config/plugins/code-ratchet` | `{"decision":"continue","reason":"..."}` |
| **Cursor** | `stop` hook | `~/.cursor/hooks.json` | `{"followup_message":"..."}` |
| **OpenCode** | `session.idle` plugin | `~/.config/opencode/plugins/code-ratchet.mjs` | `client.session.prompt(...)` |
| **Factory Droid** | `Stop` hook | `~/.factory/settings.json` | `{"decision":"block","reason":"..."}` |
| **Cline** | `PreToolUse` (`attempt_completion`) | `~/Documents/Cline/Hooks/PreToolUse` | `{"cancel":true,"errorMessage":"..."}` |
| **GitHub Copilot / VS Code** | Repo `Stop` hook (`--copilot`) | `.github/hooks/code-ratchet.json` | `exit 2` + `stderr` |
| **Windsurf (Cascade)** | `pre_run_command` (`git commit`) | `~/.codeium/windsurf/hooks.json` | `exit 2` + `stderr` |
| **AWS Kiro** | `Stop` hook (`v1`) | `~/.kiro/hooks/code-ratchet.json` | `exit 2` + `stderr` |
| **T3 Code / Orchestrators** | Underlying Claude + Codex (`--t3code`) | `~/.claude` + `~/.codex` | Inherited automatically |
| **Git / Aider / Augment** | `pre-commit` (`--git-hook`) | `.git/hooks/pre-commit` | Non-zero exit + report |

---

## Performance

Pure zero-dependency Node.js ESM with `changedOnly` Stop hooks, shared `lexCache`, anchor-word prefiltering, and a `.git/code-ratchet.cache.json` (`mtime + size`) local index:

![Real-World Stop-Hook Performance](./assets/benchmark-perf.svg)

| Benchmark (measured on Apple Silicon) | Pure Engine | Notes |
| :--- | :---: | :--- |
| Unconfigured repo skip | **0.01 ms** | `< 5 ms` net overhead above bare Node spawn |
| 40-file incremental SLA (`npm run check:sla`) | **~2.4 ms** | Enforced `< 10 ms` CI gate |
| 228-file Rust + React repo (`Stop` hook, 1 file changed) | **~16 ms** | All anti-slop guardrails active |
| 745-file Next.js/TS repo (`Stop` hook, 1 file changed) | **~22 ms** | Warm `.git/` cache (**~31 ms** cold anchor prefilter) |

---

## CLI & Escape Hatches

```bash
code-ratchet [check] [dir] [--changed] [--readonly] [--debt] [--verbose] [--json] [--out <file>]
code-ratchet approve [dir] [--dry-run] [--json]
code-ratchet status [dir] [--repo-only] [--debt] [--verbose] [--json]
code-ratchet install [--link] [--all | --claude | --codex | --opencode | --cursor | --cline | --windsurf | --antigravity | --copilot | --git-hook]
code-ratchet uninstall [--all | ...]
```

When a human intentionally approves an exception, add a directive comment and run `code-ratchet approve`:
- File header (first 10 lines): `// ratchet-max-lines: <N>` or `// ratchet-ignore-file`
- Above function: `// ratchet-max-fn-lines: <N>` or `// ratchet-max-complexity: <N>`
- Specific line: `// ratchet-ignore:<rule-id>` (e.g., `dead-exports`, `thin-shim`, `placeholder`, `test-integrity`, `duplicate-code`, `fragmentation`) or `// ratchet-ignore`

## License

MIT
