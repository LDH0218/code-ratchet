# Post-GO Release Procedure

Run this procedure only after `/pre-release-audit` returns `GO` on an audited commit `HEAD`.
Never use `--link` to point global runtime or plugin directories at the live dev repository, and never refresh global runtime/hooks during normal development.

## 1. Push Audited Main
If `main` is ahead of `origin/main`, push the audited commit:

```bash
git push origin main
```

## 2. Refresh Global Runtime & All Harnesses (Immutable Copy Mode)
Install an immutable snapshot across `~/.code-ratchet/runtime` and all supported harness plugins/hooks (explicitly forbid `--link` so in-progress dev edits never leak live):

```bash
node bin/code-ratchet.mjs install --all --copy
```

## 3. Read-Only Post-Install Sanity Check
Confirm the global runtime and plugin directories are real copy snapshots (not symlinks) and report the expected version:

```bash
test ! -L "$HOME/.code-ratchet/runtime" && test -d "$HOME/.code-ratchet/runtime"
test ! -L "$HOME/.gemini/config/plugins/code-ratchet" && test -d "$HOME/.gemini/config/plugins/code-ratchet"
node -e "console.log(JSON.parse(require('node:fs').readFileSync(process.argv[1],'utf8')).version)" "$HOME/.code-ratchet/runtime/package.json"
node "$HOME/.code-ratchet/runtime/bin/code-ratchet.mjs" status --repo-only
```

## 4. Advance `deployed/prod` Tag
Move the deployment watermark tag to the audited `HEAD` and sync it to `origin`:

```bash
git tag -f deployed/prod HEAD
git push -f origin refs/tags/deployed/prod
```
