---
name: ratchet
description: Check .ratchet.json quality watermarks via /ratchet (check, approve, status, install, uninstall) and inspect AI harness hooks.
argument-hint: "[check | approve | status]"
license: MIT
---

# /ratchet — Code Ratchet Guardrails

Manage `.ratchet.json` baselines to freeze legacy technical debt while blocking new file/function bloat, cognitive complexity spikes, dead refactoring exports, thin forwarding shims, placeholder stubs, duplicate functions, and language-specific anti-patterns.

## Resolve CLI Runner

Locate the zero-dependency runner in this order (fast & offline-ready):
1. `"${CLAUDE_PLUGIN_ROOT}/bin/code-ratchet.mjs"` (Claude / Codex plugin)
2. `"$HOME/.code-ratchet/runtime/bin/code-ratchet.mjs"` (`code-ratchet install` runtime)
3. `"$HOME/.gemini/config/plugins/code-ratchet/bin/code-ratchet.mjs"` (Antigravity plugin)
4. Fallback: `npx code-ratchet`

## Workflow & Commands

Default subcommand when `/ratchet` has no arguments: `check` (auto-initializes empty repos, auto-upgrades outdated rules, blocks regressions, and auto-tightens improved baselines unless `--readonly` or `CI=true`).

- `check [dir] [--changed] [--readonly]` — The single daily command: check regressions and keep `.ratchet.json` up to date automatically.
- `approve [dir] [--dry-run]` — Human sign-off: bless explicitly added `ratchet-*` directives and re-sample baselines after manual rule edits.
- `status [dir] [--repo-only]` — Inspect repo ratchet health and local AI harness hook installation.
- `install [--link] [options]` / `uninstall [options]` — Install, live-link, or cleanly remove local AI harness hooks.
- **Output hygiene**: CLI caps terminal lists at 15 items by default; pass `--out <file>` to write full JSON reports to disk without flooding context, or `--verbose` when needed.

## Resolution & Escape Hatches

On `[placeholder]` violations, replace lazy omission comments, `todo!()`/`throw new Error("TODO")`, or empty exported stubs with real code. On `[dead-exports]` violations, delete unused legacy exports outright (or drop `export` when only used locally). On `[thin-shim]` or `[duplicate-code]` warnings/errors, prefer Hard Cutover or extracting a single shared helper instead of keeping forwarding shims or copy-pasted functions. On `[complexity]` violations, flatten deep nesting with early returns / guard clauses first. On `[file-size]` / `[function-size]` violations, extract only cohesive modules with narrow interfaces (guided by `surgical split hint`)—**never** create single-use multi-param `helpers`/`part2` fragments just to satisfy a line count. If a module or flat table is genuinely cohesive, ask the user before adding an exemption. Uncommitted directive additions are blocked by `[anti-gaming]` against Git `HEAD`; only when the user explicitly approves, add the directive and run `approve` to bless it:
- File header (first 10 lines): `// ratchet-max-lines: <N>` or `// ratchet-ignore-file`
- Above function signature: `// ratchet-max-fn-lines: <N>` or `// ratchet-max-complexity: <N>`
- Single intentional line: `ratchet-ignore:<rule-id>` (e.g., `ratchet-ignore:dead-exports`, `ratchet-ignore:thin-shim`, `ratchet-ignore:placeholder`, `ratchet-ignore:duplicate-code`, or `ratchet-ignore`)
