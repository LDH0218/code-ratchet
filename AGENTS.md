# code-ratchet — Agent Context

Zero-dependency architecture boundaries, topology audit & quality ratchet (`.ratchet.json`) for JS/TS, Python, Go, Rust & C/C++ across AI coding harnesses.

## Commands
- Full verification (meta + SLA + unit tests): `npm test` (inner-loop fast subset: `npm run test:fast` · `npm run check:meta` · `npm run check:sla`)
- Dogfooding & topology audit: `node bin/code-ratchet.mjs check .` · `node bin/code-ratchet.mjs audit . [--brief | --recast | --mine | --impact <files...>]`
- Refresh global runtime & hooks (only after `/pre-release-audit` passes `GO`; never use `--link` or refresh during normal dev): `node bin/code-ratchet.mjs install --all --copy` (see `.agents/release.md`)

## Non-Obvious Gotchas
- **Never add standalone `gemini` CLI**: `GLOBAL_HARNESSES` covers 4 targets (`claude`, `codex`, `cursor`, `antigravity`); tests assert standalone `gemini` is absent.
- **Single-source `/ratchet` templates**: Edit only `commands/ratchet.md`, `skills/ratchet/SKILL.md`, `skills/ratchet/recast-playbook.md`, and `skills/ratchet/verify-playbook.md` (`src/hooks/installer.mjs` specializes them at install time; keep `skills/` to one `SKILL.md` so no extra global skill leaks).
- **Visual self-check on `assets/logo.svg`**: Rasterize to PNG and inspect dark/light contrast after any SVG edit.
- **Harnesses, dual `hooks.json`, & 4-manifest version sync**: Load `.agents/skills/harness-release-sync/SKILL.md`.

## Safety & Architectural Boundaries
- **Zero npm dependencies**: Never add `dependencies`; runtime copies raw into `~/.code-ratchet/runtime/` (Node `>=18` built-ins only).
- **Stop Hook stays sub-10ms & fail-open**: Keep `Stop Hook` focused on fast real-time guardrails (including single-file `fragmentation` `maxParams`/`maxProps`; deferring `dead-exports`, `thin-shim`, `duplicate-code`, `fragmentation:companionWarn`, `doc-sync`, `parity`, `boy-scout`, `long-line`, `extraChecks`, `layout` & `audit` to `commit-gate`/CLI); `src/hooks/hook.mjs` must fail-open with retry loop guards.
- **Test home isolation**: Every `installHarness` / `uninstallHarness` test must pass a temp `homeDir`—never touch real `~/.claude`, `~/.codex`, or `~/.gemini`.
