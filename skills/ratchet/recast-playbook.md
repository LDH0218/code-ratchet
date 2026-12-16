# Kernel Recast Playbook (Domain-Agnostic Microkernel Rebuild)

> **Entry Gate**: Never start a full rebuild unilaterally. Only enter Stage 1 after presenting concrete structural evidence from `code-ratchet audit --brief` / `code-ratchet audit --recast` and getting explicit user confirmation to choose **Kernel Recast** over incremental `.ratchet.json` patching.

Core thesis: **Separate true structural pathologies from validated hard assets first; seal regression paths before writing line 1 of feature code via Contract Freeze + Dual-Orthogonal Dry-Run + Day-1 Mechanical Guards; finish with an external read-only migration compiler (Hard Cutover, zero legacy compatibility shims in the new kernel).**

## 4 Non-Negotiable Architectural Iron Laws

1. **Physical hard isolation of code vs. business data**: Keep only the kernel, contracts, guards, and tiny synthetic fixtures inside the engine repo. Mount business packs (`$PACKS_DIR`), sovereign user state (`$USER_DIR`), audit/step logs (`$AUDIT_DIR`), and rebuildable derived indexes (`$CACHE_DIR`) externally as four non-nested sibling domains.
2. **Three-layer unidirectional DAG + static sub-entry isolation for sensitive domains**: Enforce `Apps -> Kernel Layer 2 -> Layer 1 -> Layer 0 Contracts`. Isolate sovereign/mutable stores (user records, ledger, billing) behind dedicated static sub-entrypoints (e.g., `@kernel/contracts/user-storage`, `@kernel/storage/user`) so offline pipelines, evals, and CLI code physically cannot import write handles in the static import graph.
3. **Asymmetric frontend/backend extensibility + Authoring/Runtime compilation split**: Frontend composes kernel-controlled UI primitives (no untrusted dynamic external TSX micro-frontends). Backend allows thin external ESM SPI plugins, and untrusted generated code must run inside an OS-level restricted sandbox. Humans/LLMs author flat source lowered by a deterministic compiler into strict Runtime IR.
4. **Hard Cutover with zero compatibility rot**: Support zero legacy formats inside the new kernel. Convert legacy data strictly outside the engine repo via an idempotent, read-only one-way migration compiler—never let legacy debt pollute the new IR.

---

## 5-Stage Execution Workflow

### Stage 1 · Pathology Triage & 5-Nail Lock-In (Anti Second-System Effect)
1. Using the `code-ratchet audit --recast` dossier, split the legacy repo into **True Structural Pathologies** vs. **Validated Hard Assets** worth salvaging or porting cleanly (explicitly evaluate any existing frontend/design system as a candidate Hard Asset rather than assuming it must be discarded).
2. Brutally surface **3–5 architectural tensions** most prone to over-engineering or mutual conflict (e.g., generic AST vs. LLM generation yield, concurrency vs. KV-cache prefix reuse, plain-text Git truth vs. query speed).
3. Lock **5 top-level nails** with the user in one pass—write **zero business code** until signed off:
   - **(1) Deployment & trust boundaries** (trusting local plugins != trusting generated artifacts);
   - **(2) Four-domain external storage & derived read-index model** (single source of truth + zero-copy serving);
   - **(3) Domain-pack extension boundary** (controlled frontend primitives vs. thin backend SPI);
   - **(4) External SDK / AI gateway control-plane isolation** (lock each 3rd-party SDK inside a single adapter file);
   - **(5) Greenfield execution & legacy cutover strategy** (clean new engine + external one-way migration).
4. **Mandatory Frontend Strategy Choice (when the repo has a UI — NEVER default to redesigning)**:
   - **Track F1 — Inherit Existing Frontend (Preserve Visual & UX Fidelity)**: Treat the legacy UI's visual appearance, layout, CSS/design tokens, typography, component structure, and interaction flows as a **Validated Hard Asset**. Keep the existing look-and-feel intact while porting it onto the new kernel's Layer-0 contracts & thin API adapters (strip legacy backend coupling, do NOT redesign the interface).
   - **Track F2 — Full Frontend Rebuild**: Discard the legacy UI and rebuild a clean thin Web UI from scratch against the new kernel contracts using specialized frontend polish skills and anti-admin-slop discipline.

### Stage 2 · Contract-First Layer-0 Freeze & 5-Item Ambiguity Sweep
1. Define only zero-dependency Layer-0 public types and runtime schemas (Manifest, 4-domain Storage, Graph/AST, Core IR, Control-Plane Gateway, Step Workflow + SPI + Eval). If **Track F1 (Inherit Existing Frontend)** was selected, cross-check the preserved UI's view-model and API needs before freezing so clean kernel contracts serve the existing UI cleanly without leaking legacy backend formats.
2. **Make illegal states unrepresentable + Crash Early**: Use discriminated unions instead of loose optional booleans; fail explicitly on missing fields, path escapes, cycles, capability mismatches, or budget overruns—never silently degrade.
3. Clear a **5-item one-shot ambiguity checklist** (e.g., SHA-256 content keys, source vs. compiled artifact boundary, streaming guardrail chunking, concurrent write model, external plugin loading rules), then freeze Layer-0.

### Stage 3 · Dual-Orthogonal Extreme Dry-Run
1. Pick **two maximally contrasting hypothetical packs (Pack A x Pack B)** and paper-walk the frozen contracts end-to-end across every core pipeline (compile/render -> offline production -> deterministic verification -> eval calibration -> online interaction & persistence).
2. Hunt every gap that would force `if (domain === ...)` or backdoors inside the kernel; patch Layer-0 contracts directly before implementation starts.

### Stage 4 · Day-1 Mechanical Guards + Walking Skeleton + Frontend (Signed-Off Track)
1. **Stand up Day-1 guards BEFORE writing implementation** (with counter-example self-tests proving violations are blocked):
   - Configure `.ratchet.json` (`boundaries` unidirectional DAG + `denyPaths` + `noCycles`, `layout`, `hardcoding`, `deadExports`, and deep-module file/function/complexity caps so monolith bloat never recurs inside `apps/` or `packages/`).
   - Pair with a repo `arch-guard` (wired into `extraChecks` / `check:all`) enforcing: zero domain/subject vocabulary leakage in kernel code, zero business data committed to the engine repo, single-adapter 3rd-party SDK isolation, static isolation of sensitive sovereign sub-entrypoints, sandbox ban on bare `child_process` in external SPI packs, and no hardcoded model IDs or bare `process.env` flow switches.
2. **Build in parallel / modular batches with disjoint directory ownership**: kernel layers -> two real (non-toy) orthogonal SPI synthetic test packs -> E2E CLI -> Web UI (per signed-off Stage 1 Frontend Track).
3. **Frontend UI execution (strictly follow the user's Stage 1 Frontend Track)**:
   - **If Track F1 — Inherit Existing Frontend**:
     - Before porting, inspect the legacy UI's exact CSS/design tokens, layout, and flows (and capture baseline light/dark reference screenshots if a runnable build exists).
     - Port the visual design, layout, styling tokens, components, and user flows faithfully onto the new kernel's Layer-0 contracts & thin API client—decoupling legacy backend/storage imports without altering visual appearance or UX.
     - Do **NOT** run unsolicited redesigns or restyling via `design-taste-frontend` / `emil-design-eng`; only split oversized legacy UI monoliths along cohesive view/hook seams (preserving exact look-and-feel) or apply user-approved cap directives where cohesive.
     - Verify static/compiled SVGs still render cleanly in both light and dark themes.
   - **If Track F2 — Full Frontend Rebuild**:
     - If the host environment provides specialized frontend skills, load them by surface type before coding: landing/brand/showcase pages -> `design-taste-frontend`; high-frequency workbenches/readers/forms -> `emil-design-eng` (zero sluggish animations, explicit transition properties—no `transition: all`, restrained `:active` press feedback, `tabular-nums`, `ease-out` drawers, `prefers-reduced-motion`).
     - **Anti-admin-slop & icon discipline**:
       - Hide internal versions, language codes, machine slug IDs, model/token/internal tier labels, and redundant capability pills from user-facing UI.
       - Enforce a strict **functional-icon whitelist**: strip decorative icons from headings, cards, list rows, navigation items, and callout boxes; build editorial hierarchy through type scale, weight, whitespace, and hairlines.
       - Verify static/compiled SVGs render with transparent adaptive styling in both light and dark themes (zero harsh white boxes or overlapping text).
4. **Independent read-only verification**: Run full `check:all` (arch guards + typecheck + lint + contract test matrix + `code-ratchet check`) + real CLI E2E + real 1440x900 browser visual inspection (Track F1: visual/layout/UX parity against legacy UI; Track F2: anti-slop quality & interactions); bounce any defect back to authors and re-verify.

### Stage 5 · External Read-Only Migration Compiler + Layered Atomic Commits + Cutover Archival
1. Place the **external migration compiler** in the standalone data directory (never inside the engine repo), operating strictly **read-only** on the legacy repo. Validate all outputs through the new kernel CLI + full index rebuild, emit an exact **source-vs-migrated reconciliation table**, and prove idempotency on a second run (`0` duplicate user state events).
2. When real legacy data exposes a missing capability (e.g., static media passthrough, pagination/FTS5), backport **only 100% domain-agnostic primitives** to the kernel—never weaken red lines for one domain; normalize migrated images/SVGs for light/dark themes.
3. Add `.gitignore` inside the external data directory to exclude user DBs, caches, and audit logs.
4. **Layered atomic local commits**: Split commits along the unidirectional dependency hierarchy (root config -> Layer-0 contracts -> Day-1 guards -> core storage/logic -> gateway/runtime -> workflow/eval/CLI -> synthetic test packs -> preserved UI port / rebuilt Web UI). Never bulk `git add . && commit "init"`; never `git push` without explicit authorization.
5. **Final Cutover Rename & Legacy Archival (explicit user sign-off required)**:
   - Only after migration reconciliation passes and both repos have clean git status with no active dev servers, background jobs, or concurrent agent sessions:
   - Rename the legacy directory `<project>` -> `<project>-archive` (if `<project>-archive` already exists, never overwrite—confirm a timestamped name such as `<project>-archive-YYYYMMDD` with the user first), then promote the recast repo into `<project>`.
   - Re-bind any external path references (`.env` / data-dir pointers, symlinks, `code-ratchet install --git-hook .`, and `git remote` only if explicitly requested) and re-run `check:all` + `code-ratchet check` inside the renamed `<project>` to verify zero broken paths.

---

## Hard Delivery Self-Check
- [ ] Engine repo passes `code-ratchet check` + `check:arch` with 0 violations (zero domain leakage, zero business data, static isolation of sensitive sub-entries & 3rd-party SDKs, no micro-monolith files).
- [ ] Both orthogonal synthetic packs pass real OS sandbox, deterministic verification, E2E CLI pipeline, and contract matrix tests.
- [ ] Frontend verified in a real browser (light & dark themes) per the signed-off Stage 1 track: **Track F1 (Inherit)** preserves legacy visual/layout/UX parity cleanly wired to the new kernel contracts; **Track F2 (Full Rebuild)** has zero decorative icon clutter, zero leaked internal IDs/labels, and crisp typography/interactions.
- [ ] External migration made 0 edits to the legacy repo, reconciled with zero data loss, and proved 100% idempotent on re-run.
- [ ] Git history uses layered atomic local commits, clean working tree, zero leftover scratch files or orphan processes.
- [ ] Final cutover confirmed with user (when replacing in-place): legacy repo archived as `<project>-archive` (without clobbering existing archives), recast repo promoted to `<project>`, external path/hook bindings refreshed, and post-rename `check:all` + `code-ratchet check` pass.
