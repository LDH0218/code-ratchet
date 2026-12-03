---
description: Initialize, check, tighten, or sync code-ratchet guardrails (.ratchet.json)
argument-hint: "[init | check | tighten | sync | upgrade | update | status]"
---

Run `code-ratchet` for the current workspace based on `$ARGUMENTS` (when `$ARGUMENTS` is empty: run `check` if `.ratchet.json` exists, otherwise `init`):

```bash
RATCHET_ARGS="${ARGUMENTS:-$([ -f .ratchet.json ] && echo check || echo init)}"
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

- **Subcommands & flags**: `init`, `check [--changed]`, `tighten [--dry-run]`, `sync [dir] [--link] [--dry-run]`, `upgrade [dir] [--dry-run] [--format]`, `update [--dry-run]`, `status` (pass `--out <file>` to save large reports to disk without flooding output).
- **Handling violations**: On `[complexity]` errors, flatten deep nesting with early returns/guard clauses first. On `[file-size]` / `[function-size]` errors, extract only genuinely cohesive modules with narrow interfaces—**never** split into single-use multi-param `helpers`/`part2` fragments just to pass line counts. If code is genuinely cohesive, explain to the user rather than fragmenting it. Do NOT add unauthorized `ratchet-ignore` / `ratchet-max-lines` / `ratchet-max-complexity` directives on uncommitted changes (`[anti-gaming]` blocks them unless blessed by the user via `code-ratchet update`).
- **Locking gains**: When `check` reports metrics improved below baseline, run `tighten` to permanently lower watermarks.
