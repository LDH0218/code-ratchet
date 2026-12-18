---
name: harness-release-sync
description: Protocol matrix and release checklist for adding or modifying AI coding harnesses, PreToolUse/Stop hook schemas, or bumping code-ratchet versions.
---

# Harness Protocol & Release Sync Reference

Load this skill when modifying hook adapters (`src/hooks/hook.mjs`, `src/hooks/pre-edit.mjs`), installer targets (`src/hooks/installer.mjs`), plugin manifests, or cutting a release.

## 1. Enforcement Protocol Matrix

### Stop / Idle Hooks (`src/hooks/hook.mjs`, `src/hooks/hook-proto.mjs`)

| Target | Trigger Event | Allow Output | Block Output | Loop Guard |
| :--- | :--- | :--- | :--- | :--- |
| `antigravity` | `Stop` (`hooks.json`) | `{}` (`exit 0`) | `{"decision":"continue","reason":"..."}` (`exit 0`) | `terminationReason !== 'NO_TOOL_CALL'` or `continuationActive && executionNum >= 2` |
| `claude` | `Stop` (`hooks/hooks.json` / `~/.claude/settings.json`) | empty (`exit 0`) | `{"decision":"block","reason":"..."}` (`exit 0`) | `stop_hook_active === true` |
| `codex` | `Stop` (`hooks/hooks.json` / `~/.codex/config.toml`) | empty (`exit 0`) | `{"decision":"block","reason":"..."}` (`exit 0`) | `stop_hook_active === true` |
| `droid` | `Stop` (`~/.factory/settings.json`) | empty (`exit 0`) | `{"decision":"block","reason":"..."}` (`exit 0`) | `stop_hook_active === true` |
| `opencode` | `session.idle` (`~/.config/opencode/plugins/code-ratchet.mjs`) | no-op | `client.session.prompt(...)` | Per-session `retries >= 2` |
| `cursor` | `stop` (`~/.cursor/hooks.json`) | `{}` (`exit 0`) | `{"followup_message":"..."}` (`exit 0`) | `status !== 'completed'` or `loop_count >= 2` |
| `cline` | `PreToolUse` (`~/Documents/Cline/Hooks/PreToolUse`) | `{"cancel":false}` | `{"cancel":true,"errorMessage":"..."}` | Only gates `toolName === 'attempt_completion'` |
| `copilot` | `Stop` (`.github/hooks/code-ratchet.json`) | empty (`exit 0`) | `stderr` + `exit 2` | `stop_hook_active === true` |
| `windsurf` | `pre_run_command` (`~/.codeium/windsurf/hooks.json`) | empty (`exit 0`) | `stderr` + `exit 2` | Only gates commands matching `\bgit\s+commit\b` |
| `kiro` | `Stop` (`~/.kiro/hooks/code-ratchet.json`) | empty (`exit 0`) | `stderr` + `exit 2` | `stop_hook_active === true` |

### PreToolUse Write-Gate (`scripts/pre-edit-hook.mjs`, `src/hooks/pre-edit.mjs`)

| Target | Matched Tools | Allow Output | Deny / Ask Output |
| :--- | :--- | :--- | :--- |
| `antigravity` | `edit_file\|write_file\|call_mcp_tool\|run_command` | `{"decision":"allow"}` (queues session-once impact brief for `PreInvocation` `injectSteps`) | `{"decision":"deny"\|"ask","reason":"..."}` |
| `claude` | `Edit\|Write\|MultiEdit\|apply_patch\|Bash` | empty (`exit 0`), or `hookSpecificOutput.additionalContext` for session-once impact brief | `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny"\|"ask","permissionDecisionReason":"..."}}` |
| `codex` | `apply_patch\|Bash\|shell\|exec_command` | empty (`exit 0`) | `deny` via `hookSpecificOutput` (high-risk `ask` such as `.ratchet.json` / toolchain anti-gaming upgrades to `deny`; low-risk `ask` falls back to `allow`) |

### PreInvocation Brief Delivery (`scripts/pre-invocation-hook.mjs`, `src/hooks/pre-invocation.mjs`)

| Target | Structure | Empty Output | Pending Output |
| :--- | :--- | :--- | :--- |
| `antigravity` | Flat `PreInvocation` array (`hooks.json`) | `{}` (`exit 0`) | `{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}` (`exit 0`, strict protojson — never emit `additionalContext`) |

## 2. Dual Hook Manifests (Do Not Consolidate)

- `hooks.json` (repo root): Loaded by Antigravity native plugin loader (`plugin.json`, `cwd` = plugin directory).
- `hooks/hooks.json`: Referenced by `.claude-plugin/plugin.json` and `.codex-plugin/plugin.json` using `${CLAUDE_PLUGIN_ROOT}`.

## 3. Checklist for Adding / Updating a Harness

1. `src/hooks/hook-proto.mjs`, `src/hooks/hook.mjs` & `src/hooks/pre-edit.mjs`: Update `HARNESS_PROTOCOLS` / `DETECT_ORDER` and pre-edit formatters; never add standalone `gemini` CLI.
2. `src/hooks/installer.mjs` & `src/hooks/installer-templates.mjs`: Update `GLOBAL_HARNESSES`, `installHarness()`, `uninstallHarness()`, and `detectInstalledHarnesses()`. Reuse `buildSlashCommandMarkdown()` / `buildCodexSkillMarkdown()` from `src/hooks/installer-templates.mjs`.
3. `bin/code-ratchet.mjs`: Update `GLOBAL_HARNESS_FLAGS`, `COMMAND_FLAGS`, and `printHelp()`.
4. `test/contracts.test.mjs` & `test/ratchet.test.mjs`: Add protocol assertions and isolated `homeDir` install/uninstall tests.

## 4. Release & Version Sync Checklist

1. Bump `"version"` identically in all 4 manifests: `package.json`, `plugin.json`, `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`.
2. Run `npm test` (runs `check:meta`, `check:sla`, and full `node:test` suite) and `node bin/code-ratchet.mjs check .`.
