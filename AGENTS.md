# code-ratchet — Agent Context

Zero-dependency polyglot quality ratchet (`.ratchet.json`) and cross-harness completion-hook guardrails for AI coding agents.

## Commands
- Full verification (metadata + SLA benchmark + unit tests): `npm test`
- Metadata / SLA gates individually: `npm run check:meta` · `npm run check:sla`
- Full-stack local sync (live-links runtime & upgrades workspace repos): `node bin/code-ratchet.mjs sync ~/Projects --link`
- Local CLI dogfooding: `node bin/code-ratchet.mjs check .` (pass `--out <file>` when inspecting large JSON reports)

## Non-Obvious Gotchas
- **Never add a `gemini` CLI harness target**: `GLOBAL_HARNESSES` covers 9 global targets (including `antigravity`); `test/ratchet.test.mjs` explicitly asserts standalone `gemini` is absent.
- **Dual `hooks.json` files are both required**: Root `hooks.json` is loaded by Antigravity native plugins (`plugin.json`, `cwd = pluginDir`), while `hooks/hooks.json` (`${CLAUDE_PLUGIN_ROOT}`) serves Claude Code and Codex plugins. Do not delete or merge them.
- **4 manifests must share the exact version**: Bump `package.json`, `plugin.json`, `.claude-plugin/plugin.json`, and `.codex-plugin/plugin.json` together (`npm run check:meta` enforces this).
- **Single-source prompt templates**: Edit `/ratchet` instructions only in `commands/ratchet.md` and `skills/ratchet/SKILL.md`; `src/installer.mjs` reads and specializes those files at install time.
- **Visual asset self-check**: After editing `assets/logo.svg` (used as both marketplace logo and 24px `composerIcon`), rasterize to PNG and visually inspect stroke clarity and dark/light contrast via multimodal file read.

## Safety & Architectural Boundaries
- **Zero npm dependencies**: Never add `dependencies` in `package.json`; the runtime is copied raw into `~/.code-ratchet/runtime/` and must run offline on Node `>=18` built-ins only.
- **Hooks must fail-open with loop guards**: `src/hook.mjs` must return allow on malformed stdin or unexpected errors and enforce retry caps (`stop_hook_active`, `executionNum >= 2`, `loop_count >= 2`, OpenCode `retries >= 2`) so broken hooks never brick host sessions or cause infinite billing loops.
- **Test home isolation**: Every `installHarness` / `uninstallHarness` test must pass a temporary `homeDir`—never touch real `~/.claude`, `~/.codex`, or `~/.gemini` configs.
