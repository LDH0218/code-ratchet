---
name: ratchet
description: Manage .ratchet.json quality watermarks via /ratchet (init, check, tighten, sync, upgrade, update, status) and inspect AI harness hooks.
argument-hint: "[init | check | tighten | sync | upgrade | update | status]"
license: MIT
---

# /ratchet — Code Ratchet Guardrails

Manage `.ratchet.json` baselines to freeze legacy technical debt while blocking new file/function bloat and language-specific anti-patterns.

## Resolve CLI Runner

Locate the zero-dependency runner in this order (fast & offline-ready):
1. `"${CLAUDE_PLUGIN_ROOT}/bin/code-ratchet.mjs"` (Claude / Codex plugin)
2. `"$HOME/.code-ratchet/runtime/bin/code-ratchet.mjs"` (`code-ratchet install` runtime)
3. `"$HOME/.gemini/config/plugins/code-ratchet/bin/code-ratchet.mjs"` (Antigravity plugin)
4. Fallback: `npx code-ratchet`

## Workflow & Flags

Default subcommand when `/ratchet` has no arguments: `check` if `.ratchet.json` exists in workspace root, otherwise `init`.

- `init [dir]` — Auto-detect stack and freeze existing file/function/anti-pattern baselines.
- `check [dir] [--changed]` — Verify baselines (`--changed` scans only Git-modified files on large repos).
- `tighten [dir] [--dry-run]` — Permanently lower watermarks after refactoring reduces debt.
- `sync [dir] [--link] [--dry-run] [--format]` — One-command full-stack sync: refreshes `~/.code-ratchet/runtime` (`--link` live-symlinks local source), updates installed global AI harnesses, upgrades all `.ratchet.json` projects under `dir`, and refreshes Copilot / Git repo hooks.
- `upgrade [dir] [--dry-run] [--format]` — Non-destructively backfill newly added rules across a project or parent workspace directory (`--format` runs formatters before locking baselines).
- `update [dir] [--dry-run]` — Re-measure baselines after manually editing `.ratchet.json` rules.
- `status [dir] [--repo-only]` — Inspect repo ratchet health and local AI harness hook installation.
- **Output hygiene**: CLI caps terminal lists at 15 items by default; pass `--out <file>` to write full JSON reports to disk without flooding context, or `--verbose` when needed.

## Resolution & Escape Hatches

On `[complexity]` violations, flatten deep nesting with early returns / guard clauses first. On `[file-size]` / `[function-size]` violations, extract only cohesive modules with narrow interfaces (guided by `surgical split hint`)—**never** create single-use multi-param `helpers`/`part2` fragments just to satisfy a line count. If a module or flat table is genuinely cohesive, ask the user before adding an exemption. Uncommitted directive additions are blocked by `[anti-gaming]` against Git `HEAD`; only when the user explicitly approves, add the directive and run `update` to bless it:
- File header (first 10 lines): `// ratchet-max-lines: <N>` or `// ratchet-ignore-file`
- Above function signature: `// ratchet-max-fn-lines: <N>` or `// ratchet-max-complexity: <N>`
- Single intentional line: `ratchet-ignore:<rule-id>` (or `ratchet-ignore`)
