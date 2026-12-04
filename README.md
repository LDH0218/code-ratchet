# code-ratchet

[简体中文](./README.zh-CN.md) | English

**Zero-dependency polyglot quality ratchet & completion-hook guardrails for AI coding harnesses.**

AI coding agents love taking shortcuts: stuffing 300 extra lines into an already-bloated 1,500-line file, sprinkling magic Tailwind pixel values (`text-[11px]`), adding `: any`, dropping `.unwrap()` in production Rust, or swallowing Python exceptions with bare `except:`.

Markdown rules (`CLAUDE.md` / `AGENTS.md`) get ignored under context pressure, while strict linters fail with hundreds of errors on legacy codebases.

**`code-ratchet` solves both:**
1. **Freeze legacy debt, block new debt — automatically**: Running `code-ratchet` once snapshots existing oversized files, complex functions, and anti-pattern counts into `.ratchet.json`. Legacy code passes untouched while any **new** bloat, complexity spike, or violation is blocked. Whenever you clean up debt or update the tool, `code-ratchet` automatically upgrades rules and tightens watermarks downward.
2. **One package, every AI harness**: Built-in hook & plugin adapters speak the native protocol of **Claude Code**, **OpenAI Codex CLI**, **OpenCode**, **Cursor**, **Cline**, **GitHub Copilot / VS Code Agent**, **Windsurf**, **Antigravity**, plus **Git `pre-commit`** (covering Aider & terminal workflows)—in ~30ms with **zero npm dependencies**.

---

## Quick Start

### 1. Install into your AI coding harnesses (once per machine)

**Option A: One-command auto-install across all local harnesses (Recommended)**
```bash
npx github:LDH0218/code-ratchet install
npx github:LDH0218/code-ratchet status
```
> Automatically persists the zero-dependency runtime into `~/.code-ratchet/runtime/`, so hooks and `/ratchet` stay fast and offline-ready even after clearing npm caches.

**Option B: Native Plugin Marketplaces (Codex & Claude Code)**
```bash
# OpenAI Codex CLI / Codex App
codex plugin marketplace add LDH0218/code-ratchet
codex plugin add ratchet@code-ratchet

# Claude Code (run inside chat)
/plugin marketplace add LDH0218/code-ratchet
/plugin install ratchet@code-ratchet
```

### 2. Enable in any repository (once per repo)

Type **`/ratchet`** directly in **Codex**, **Claude Code**, **Cursor**, **OpenCode**, **Factory Droid**, **Windsurf**, **VS Code Copilot**, or **Antigravity** (or run `npx code-ratchet` in your terminal):
- `/ratchet` (or `code-ratchet check`) — The single daily command: auto-initializes empty repos, auto-upgrades rules, blocks regressions, and auto-tightens improved baselines
- `/ratchet approve` — Human sign-off after explicitly adding `ratchet-*` exemptions or editing `.ratchet.json`
- `/ratchet status` — Check repo health and hook installation status across harnesses

Commit the generated `.ratchet.json`. Repositories **without** `.ratchet.json` are completely ignored (<25ms silent exit).

---

## Supported Harnesses

| Harness | Native Mechanism | Config Managed by `code-ratchet install` | Enforcement Protocol |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `Stop` hook / `.claude-plugin` | `~/.claude/settings.json` | `{"decision":"block","reason":"..."}` |
| **Codex CLI** | `Stop` hook | `~/.codex/config.toml` (`[[hooks.Stop]]`) | `{"decision":"block","reason":"..."}` |
| **T3 Code / Botdeck / Orchestrators** | Underlying Claude + Codex hooks (`--t3code`) | `~/.claude/settings.json` + `~/.codex/config.toml` | Inherited automatically by spawned CLI turns |
| **OpenCode** | Native JS Plugin (`session.idle`) | `~/.config/opencode/plugins/code-ratchet.mjs` | `client.session.prompt(...)` auto-fix loop |
| **Factory Droid** | `Stop` hook | `~/.factory/settings.json` (`hooks.Stop`) | `{"decision":"block","reason":"..."}` |
| **Cursor** | `stop` hook | `~/.cursor/hooks.json` | `{"followup_message":"..."}` |
| **Cline** | `PreToolUse` (`attempt_completion`) | `~/Documents/Cline/Hooks/PreToolUse` | `{"cancel":true,"errorMessage":"..."}` |
| **GitHub Copilot / VS Code** | Repo `Stop` hook | `npx code-ratchet install --copilot .` (`.github/hooks/`) | `exit 2` + `stderr` feedback |
| **Windsurf (Cascade)** | `pre_run_command` (`git commit`) | `~/.codeium/windsurf/hooks.json` | `exit 2` + `stderr` (`show_output: true`) |
| **AWS Kiro** | `Stop` hook (`v1`) | `~/.kiro/hooks/code-ratchet.json` | `exit 2` + `stderr` |
| **Antigravity** | `Stop` hook plugin | `~/.gemini/config/plugins/code-ratchet` | `{"decision":"continue","reason":"..."}` |
| **Git / Aider / Augment (Universal)** | `pre-commit` hook | `npx code-ratchet install --git-hook .` | Non-zero exit + actionable report |

---

## Auto-Detected Polyglot Guardrails

`code-ratchet` (via `check` on an empty repo) inspects manifests and source roots (`src`, `src-tauri/src`, `crates`, `internal`, `cmd`, `pkg`, `backend`, `server`, `services`, `app`, `lib`, `Sources`, `packages`) and configures stack-appropriate rules out of the box:

- **Tiered File-Size Caps (`tierMaxLines`)**: Tight on UI components (`.tsx/.jsx/.vue/.svelte`: **450 lines**), moderate on general scripts (`.ts/.js/.css`: **600 lines**), and generous on cohesive backend engines (`.rs/.go/.py/.java/.kt/.cs/.cpp`: **900 lines**).
- **Cognitive Complexity & Function-Size Ratchets (`complexity`, `functionSize`)**: Scores control-flow nesting depth (`defaultMaxScore: 20`) so clean flat tables/switches pass effortlessly while deeply nested spaghetti is blocked with early-return guidance; default function cap is relaxed to **160 lines** to avoid fragmenting cohesive code.
- **Smart Auto-Exemptions**: Unit test files (`_tests.rs`, `_test.go`, `.test.ts`, etc.), pure DTO/contract/schema definitions (`dto.rs`, `contracts.ts`, `schema.ts`), migrations, and generated code (`*.gen.*`, `*.pb.*`) are automatically excluded from size caps.
- **Surgical Call-Graph Split Hints & Yellow-Zone Early Warnings**: Oversized file/function violations automatically report cohesive helper clusters and line spans to extract (`surgical split hint`), while files reaching 90% of their cap surface early warnings before breaking.
- **Anti-Gaming Directive Guard & Pragmatic Escape Hatches**: Stop hooks block AI agents from sneaking unauthorized `// ratchet-ignore`, `// ratchet-max-lines`, or `// ratchet-max-complexity` comments onto uncommitted changes relative to Git `HEAD` (`[anti-gaming]`). When a human approves an exemption for a genuinely cohesive module, run `code-ratchet approve` to bless it in `.ratchet.json`.
- **Dead Exports & Thin Forwarding Shim Guardrails (`deadExports`, `thinShim`)**:
  - `deadExports`: Blocks newly introduced 0-reference JS/TS named exports at Stop-hook time (incremental millisecond scan across the whole repo including `tests/` and `bin/`), auto-exempts framework route entries (`page.*`, `layout.*`, `route.*`, `middleware.*`, etc.), `index.*` barrels, `*.config.*`, `bin/*`, `*.d.ts`, and tests, freezes legacy baselines in `.ratchet.json`, and surfaces local-only over-exports as `[yellow-zone]` hints (set `"mode": "strict"` to hard-block local-only exports too).
  - `thinShim`: Blocks newly introduced 1-line exported pass-through wrappers (`export function oldFn(a) { return importedNewFn(a); }`) targeting internal modules at Stop-hook time (freezes legacy shims in `.ratchet.json` baseline and auto-tightens on cleanup; ignores external npm/`node:` wrappers and DI adapters; set `"warn"` or `"off"` to relax).
- **Placeholder & Duplicate-Logic Anti-Slop Guardrails (`placeholder`, `duplicateCode`)**:
  - `placeholder`: Blocks lazy AI omissions (`// ... existing code ...`, `/* ... rest of implementation */`), `throw new Error("TODO / not implemented")`, Rust `todo!()` / `unimplemented!()`, Go `panic("TODO")`, Python `raise NotImplementedError("TODO")`, and empty exported stub functions (with legacy baseline freezing and auto-tightening).
  - `duplicateCode`: Polyglot Type-2 clone detection (canonical alpha-renaming hash with `.git/code-ratchet.cache.json` incremental `mtime+size` index + anchor-word prefilter) catching newly copy-pasted helpers even after variable renaming directly at Stop-hook time (freezes legacy duplicate pairs in baseline and auto-tightens when deduplicated).
- **TypeScript / JavaScript / CSS / Tailwind / UI**:
  - `ts-explicit-any`: Blocks new `: any` / `as any`.
  - `ts-empty-catch`: Blocks empty `catch {}` blocks and silent `.catch(() => {})` handlers.
  - `tailwind-arbitrary-px`: Blocks new magic pixel/rem utilities (`text-[11px]`, `rounded-[14px]`) and suggests your CSS theme tokens (falls back to `css-important` blocking `!important` in non-Tailwind CSS projects).
  - `nestedButton`: Blocks invalid HTML `<button>` inside `<button>` or nested `role="button"`.
  - `tauriIpc`: Bidirectional check ensuring every frontend Tauri `invoke()` matches `tauri::generate_handler![]` in Rust.
- **Rust**: `rust-unwrap` & `rust-silent-discard` — Blocks new `.unwrap()` and silent `let _ = ...` Result discards in production code while automatically stopping at `#[cfg(test)]` / `#[cfg(all(test, ...))]` so inline unit tests remain unrestricted.
- **Go**: `go-panic` — Blocks new `panic(` in business packages (excludes `cmd/` and `_test.go`).
- **Python**: `python-bare-except` & `python-bare-type-ignore` — Blocks bare `except:` and uncoded `# type: ignore`.
- **Java / Kotlin**: `jvm-print-stacktrace` & `kotlin-not-null-assert` (`!!`).
- **C# / .NET**: `csharp-empty-catch` — Blocks empty `catch {}` blocks.
- **C / C++**: `cpp-unsafe-cstr` — Blocks `gets`, `strcpy`, `strcat`, `sprintf`.
- **PHP / Ruby**: Blocks leftover `var_dump`/`dd` and `binding.pry`/`debugger`.
- **Cross-Language Line Packing**: `long-line` — Blocks newly added >160-character single-line logic packing (excluding comments, tests, and generated definitions).

- **Scoped Project Checks (`extraChecks`)**: Run fast custom repo checks (e.g. `cargo fmt --check`, contract validators) with optional `extensions: [".rs"]` and `onHook: false` filters so Stop hooks never spawn irrelevant toolchains.

---

## CLI Reference

```bash
code-ratchet [check] [dir] [--changed] [--readonly] [--verbose] [--out <file>]
             # Check baselines (auto-inits empty repos, auto-upgrades rules, auto-tightens gains unless --readonly/CI)
code-ratchet approve [dir] [--dry-run]            # Human sign-off: bless ratchet-* directives & re-sample baselines
code-ratchet status [dir] [--repo-only]           # Show detected harnesses & hook status
code-ratchet install [--link] [--all | --claude | --codex | --opencode | --cursor | --cline | --windsurf | --antigravity | --copilot | --git-hook]
code-ratchet uninstall [--all | --claude | --codex | --opencode | --cursor | --cline | --windsurf | --antigravity | --copilot | --git-hook]
```

Inline exemption for a single intentional line: add `ratchet-ignore` (or `ratchet-ignore:<rule-id>`) in a comment on that line.

## Performance

Written in pure zero-dependency Node.js ESM with incremental `changedOnly` Stop hooks, shared `lexCache`, anchor-word prefiltering, and a local `.git/code-ratchet.cache.json` (`mtime + size`) index:
- Unconfigured repo skip: **< 5ms** net overhead above Node cold spawn (`0.01ms` in-process)
- 40-file incremental SLA benchmark: **~2.6ms** pure engine (`< 10ms` gate)
- 228-file Rust + React repo Stop-hook check (with `deadExports` + `thinShim` + `placeholder` + `duplicateCode`): **~16ms** engine
- 745-file Next.js/TS repo Stop-hook check (all anti-slop guardrails active): **~22ms** warm cache (**~31ms** cold anchor prefilter)

## License

MIT
