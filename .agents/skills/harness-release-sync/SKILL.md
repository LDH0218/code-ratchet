---
name: harness-release-sync
description: Protocol matrix and release checklist for adding or modifying AI coding harnesses, Stop-hook schemas, or bumping code-ratchet versions.
---

# Harness Protocol & Release Sync Reference

Load this skill when modifying hook adapters (`src/hook.mjs`), installer targets (`src/installer.mjs`), plugin manifests, or cutting a release.

## 1. Enforcement Protocol Matrix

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

## 2. Dual Hook Manifests (Do Not Consolidate)

- `hooks.json` (repo root): Required by Antigravity native plugin loader (`plugin.json` disables extension staging; executes with `cwd` = plugin directory).
- `hooks/hooks.json`: Referenced by `.claude-plugin/plugin.json` and `.codex-plugin/plugin.json` using `${CLAUDE_PLUGIN_ROOT}`.

## 3. Checklist for Adding / Updating a Harness

1. `src/hook-proto.mjs` & `src/hook.mjs`: Update `HARNESS_PROTOCOLS` (and `DETECT_ORDER` if payload-detected) in `src/hook-proto.mjs`; verify re-exports and `evaluateHookResult()` in `src/hook.mjs`. Never add standalone `gemini` CLI.
2. `src/installer.mjs`: Update `GLOBAL_HARNESSES` (if global), `installHarness()`, `uninstallHarness()`, and `detectInstalledHarnesses()`. Reuse `buildSlashCommandMarkdown()` / `buildCodexSkillMarkdown()` instead of inline prompt strings.
3. `bin/code-ratchet.mjs`: Update `GLOBAL_HARNESS_FLAGS`, `COMMAND_FLAGS`, and `printHelp()` if a new install/uninstall flag is added.
4. `test/contracts.test.mjs` & `test/ratchet.test.mjs`: Add 10-harness protocol matrix assertions in `test/contracts.test.mjs` and isolated `homeDir` install/uninstall assertions in `test/ratchet.test.mjs`.

## 4. Release & Version Sync Checklist

1. Bump `"version"` identically in all 4 manifests:
   - `package.json`
   - `plugin.json`
   - `.claude-plugin/plugin.json`
   - `.codex-plugin/plugin.json`
2. Run `npm test` (runs `scripts/check-meta.mjs` + full `node:test` suite) and `node bin/code-ratchet.mjs check .`.
