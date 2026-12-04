---
description: Check code-ratchet guardrails (.ratchet.json), approve explicit exemptions, or inspect AI harness hooks
argument-hint: "[check | approve | status]"
---

Run `code-ratchet` for the current workspace (default `check` auto-initializes empty repos, auto-upgrades rules, checks regressions, and auto-tightens improved baselines):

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

- **Commands**: `check [--changed] [--readonly]` (default), `approve [--dry-run]`, `status [--repo-only]`, `install [--link]`, `uninstall` (pass `--out <file>` to save large JSON reports to disk).
- **Handling violations**: On `[placeholder]` errors, replace lazy omission comments, TODO throws/macros, or empty exported stubs with real implementations. On `[dead-exports]` errors, delete unused exports outright (or drop `export` if only used locally). On `[thin-shim]` or `[duplicate-code]` warnings/errors, prefer Hard Cutover or extracting a shared helper. On `[complexity]` errors, flatten deep nesting with early returns/guard clauses first. On `[file-size]` / `[function-size]` errors, extract only genuinely cohesive modules with narrow interfaces—**never** split into single-use multi-param `helpers`/`part2` fragments just to pass line counts. If code is genuinely cohesive, explain to the user rather than fragmenting it. Do NOT add unauthorized `ratchet-ignore` / `ratchet-max-lines` / `ratchet-max-complexity` directives on uncommitted changes (`[anti-gaming]` blocks them unless blessed by the user via `code-ratchet approve`).
