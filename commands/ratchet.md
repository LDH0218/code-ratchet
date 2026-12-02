---
description: Initialize, check, tighten, or upgrade code-ratchet guardrails (.ratchet.json)
argument-hint: "[init | check | tighten | upgrade | update | status]"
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

- **Subcommands & flags**: `init`, `check [--changed]`, `tighten [--dry-run]`, `upgrade [dir] [--dry-run] [--format]`, `update [--dry-run]`, `status` (pass `--out <file>` to save large reports to disk without flooding output).
- **Handling violations**: Refactor oversized files/functions or remove newly introduced anti-patterns first, then re-run `check`. Reserve escape hatches strictly for genuinely cohesive modules or intentional one-offs (`// ratchet-max-lines: <N>` in first 10 lines, `// ratchet-max-fn-lines: <N>` above signature, or inline `ratchet-ignore:<rule-id>`).
- **Locking gains**: When `check` reports metrics improved below baseline, run `tighten` to permanently lower watermarks.
