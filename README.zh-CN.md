<div align="center">
  <img src="./assets/logo.svg" alt="code-ratchet logo" width="68" height="68" />
  <h1>code-ratchet（代码棘轮）</h1>
  <p><strong>零依赖、毫秒级的架构依赖边界与代码质量棘轮（专注 JS/TS · Python · Go · Rust · C/C++）—— 用物理护栏拦住 AI 把代码库越写越烂。</strong></p>
  <p>
    <a href="./README.md">English</a> ·
    <a href="#三十秒上手">三十秒上手</a> ·
    <a href="#拦什么垃圾">核心护栏</a> ·
    <a href="#架构依赖边界与循环依赖棘轮boundaries">架构边界</a> ·
    <a href="#真实对标实测与工具链分工">对标实测</a> ·
    <a href="#已适配的-ai-harness">支持工具</a>
  </p>
  <p><code>0 第三方依赖</code> · <code>Node ≥ 18</code> · <code>JS/TS · Python · Go · Rust · C/C++</code> · <code>通吃 10+ AI Harness</code> · <code>MIT</code></p>
</div>

---

用 AI 写代码最怕的不是编译不过，而是**测试全绿、代码却在悄悄腐化**：领域层偷偷跨层引入 IO 或外层实现、重构完留下死掉的桶文件再导出和 1 行透传转发壳、往老文件硬塞 300 行、改名复制粘贴重复函数、偷懒塞 `// ... existing code ...` 占位符，甚至偷偷加 `// ignore` 注释绕过检查。

把越来越多规矩堆进 `AGENTS.md` / `CLAUDE.md` 只会制造 **Context Rot（上下文腐烂）**——文档越写越长、会话一长就被模型忘光；而把传统严格 Linter 直接套进老项目，瞬间爆出几百个历史红错根本没法干活。

**`code-ratchet` 用确定性的物理边界与只降不升的 `.ratchet.json` 基线替代臃肿的提示词约束**：通过清晰的三阶段护栏分工——**设计期（Design-time）**改前影响面简报（`audit --impact` + 非阻断 Claude `PreToolUse` `additionalContext` / Antigravity `PreInvocation` `injectSteps`）、**实时期（Real-time）**原生钩子（落盘前 **`PreToolUse` `< 1 ms`** + 收工时 **`Stop` `~2–22 ms`**）与**提交期（Commit-time）**`commit-gate` 跨文件收口及防漏提醒——把自带 `FIX:` 修法的报错直接打回让 AI 当场改干净：

```text
[code-ratchet] Blocked 5 new regression(s). Fix them before finishing:
- [boundaries:domain-pure] src/domain/order.ts:4 -> node:fs — Keep domain pure; inject IO ports from outer layers.
- [boundaries:cycle] src/core/a.ts -> src/core/b.ts -> src/core/a.ts — break circular dependency
- [dead-exports] src/ledger.ts:18 'formatOldTelemetry' has 0 references anywhere — FIX: delete this dead export
- [thin-shim] src/routes.ts:64 'legacyChapterHref' forwards directly to 'dailyChapterHref' — FIX: Hard Cutover callers & delete shim
- [anti-gaming] src/billing.ts: unauthorized 'ratchet-ignore' added vs HEAD — FIX: fix root cause or run 'code-ratchet approve'
```

### 为什么用 `code-ratchet`？

- **用物理护栏对抗 Context Rot**：把分层边界、模块封装、标准库/IO 禁令与体积复杂度上限从 `AGENTS.md`/`CLAUDE.md` 挪进可执行的 `.ratchet.json`，省下宝贵上下文窗口，并在写盘前与收工时刚性执行。
- **老债原地冻结，新债零容忍，变干净自动锁紧**：首次运行将存量超大文件、复杂函数、越界依赖、循环依赖、转发壳、重复函数与反模式拍快照冻结入 `.ratchet.json`。老代码不动永远绿灯；任何新增腐化当场打回；清掉一点旧债，基线自动永久压低。
- **零依赖专注 5 门核心语言与 10+ AI Harness**：纯 Node `≥ 18` 离线运行，深度支持 **JS/TS、Python、Go、Rust、C/C++**，原生适配 **Claude Code**、**Codex CLI**、**Antigravity**、**Cursor**、**OpenCode**、**Cline**、**Factory Droid**、**GitHub Copilot**、**Windsurf**、**AWS Kiro** 与 **Git `pre-commit` / `commit-msg`**，自带循环防呆，绝不卡死会话。

---

## 三十秒上手

### 1. 本机安装钩子（每台电脑只需跑一次）

```bash
# 一键识别并挂载本机全部 AI 工具（自动持久化离线运行时到 ~/.code-ratchet/runtime）
npx github:LDH0218/code-ratchet install
npx github:LDH0218/code-ratchet status
```

或者通过 Codex / Claude 原生插件市场安装：

```bash
# OpenAI Codex CLI / Codex App
codex plugin marketplace add LDH0218/code-ratchet
codex plugin add ratchet@code-ratchet

# Claude Code（在对话输入框中执行）
/plugin marketplace add LDH0218/code-ratchet
/plugin install ratchet@code-ratchet
```

### 2. 在项目里开启保护（每个仓库只需跑一次）

直接在 AI 对话框里敲 **`/ratchet`**（或终端执行 `npx code-ratchet`），把生成的 `.ratchet.json` 提交即可。人只需要记住**唯一一个**斜杠入口——裸敲 **`/ratchet`** 会自动检查回归、分诊架构与债务并给出最合适的下一步；直接写 **`/ratchet <大白话目标>`** 则直达对应底层 CLI 工作流：

- **日常门禁与 P0–P3 分级清债**（`code-ratchet check` · `status --debt --repo-only`）—— 自动初始化新仓、先消新增红错，再输出按 ROI 排序的 **P0–P3** 老债/`[yellow-zone]` 榜单（P2/P3 附 30 天 Git 修改热度 `HOT`/`COLD`，含 `[boundaries:scc-cluster]` 大环聚簇警告），按批次 Hard Cutover 清理 `HOT` 热点、豁免高内聚 `COLD` 模块并自动锁紧 `.ratchet.json`。
- **改前设计影响面分析**（`code-ratchet audit --impact [files...]`）—— 动高扇入枢纽或共享契约文件前的只读 `< 4 KB` 简报：一次给出反向依赖爆炸半径（1 跳调用方 + 2 跳跨模块扩散）、`.ratchet.json` 显式 `parity` 联动组与自动 Git 共变兄弟文件、定向过滤的 `REVIEW.md` 风险条目、共享契约锚点及伴生测试；在 Claude Code 上，`PreToolUse` 还会对高信号文件在写盘放行时自动注入每会话一次的非阻断 `additionalContext` 简报（纯缓存 `< 1 ms`）。
- **架构 X 光深审与可选 Kernel Recast 重铸**（`code-ratchet audit --brief` · `audit --recast`）—— 毫秒级生成 `< 4 KB` 架构 X 光包（Tarjan SCC 环团 `[arch:cycle-scc]`、工作区/大 crate 自适应子模块分桶、双向目录耦合、跨抽屉漏边、混层目录、Top 8 枢纽加权必读热点文件），引导 AI 精准审出语义级架构病并落锁进 `.ratchet.json`；当触发 `[recast-candidate]` 或判定修补 ROI 为负时，升级至只读 Kernel Recast 病灶档案并加载内置在 `skills/ratchet/` 的五阶段微内核重铸剧本（零全局 Skill 污染：先五钉拍板 + **继承现有前端外观与交互** vs **完全重构**二选一，再立 Day-1 守卫并走外部只读单向迁移）。
- **Git 历史 Bug 挖掘与 `REVIEW.md` 闭环**（`code-ratchet audit --mine --split dev` / `holdout`）—— 只读 `< 4 KB` 历史 Bug 考卷（过滤 `structural-fix` 噪音、按确定性哈希隔离 ~25% 零泄露 `holdout` 留出集，输出 `logic-fix` 正例、`recurrenceClusters` 复发簇、低置信 `suspectIntro` 与 `negativeControls` 反例）：先按机械封堵阶梯将重复缺陷封死在架构/类型、`.ratchet.json`（`boundaries`/`layout`/`patterns[]`）或契约测试中（用真实旧错验证新检查能报红，并删掉已失效的口头文档规则），再把静态规则无法触达的纯语义/并发/状态机坑浓缩成一屏 `REVIEW.md`，经 `dev` + `negativeControls` 盲测剪噪后用 `holdout` 验证样本外泛化效果。
- **人工盖章放行**（`code-ratchet approve`）—— 你亲手加了 `ratchet-*` 豁免注释后，登记放行并重采基线。
- **单仓与跨仓舰队体检**（`code-ratchet status --all` / `--debt`）—— 查看本机各 Harness 挂载状态、单仓 P0–P3 ROI 债务榜单以及跨仓巡检（含 `ARCH_STRUCTURAL_ALERT`、`CAP_CEILING_PRESSURE` 与 `LOW_RULE_PRECISION` 舰队雷达，以及全量覆盖内置护栏与动态 `patterns` 分项明细的 Guardrail Scorecard：按 `cheap-regex` / `heavy-graph` 开销归组、四档 ROI 健康态 `NOISY` / `ACTIVE` / `CLEANED` / `SILENT`，并支持不误计为噪音覆写的 `layout` 基线冷启动追踪）。

> **零打扰**：没有 `.ratchet.json` 的其他仓库纯引擎跳过仅 **0.01 ms**（相对裸 Node 启动净开销 **< 6 ms**），绝不擅自写入任何文件。

### 3. 云端项目与 GitHub Actions PR 门禁（零本机全局安装）

在云端容器或未提前执行本机 `code-ratchet install` 的团队仓库中，只需提交一份极简 `.claude/settings.json`，Claude Code 会自动从插件市场加载 `hooks/hooks.json`（`PreToolUse` + `Stop`）：

```json
{
  "extraKnownMarketplaces": {
    "code-ratchet": {
      "source": {
        "source": "github",
        "repo": "LDH0218/code-ratchet"
      }
    }
  },
  "enabledPlugins": {
    "ratchet@code-ratchet": true
  }
}
```

在无头或自动放行会话中（`permission_mode` 为 `auto`/`dontAsk`/`bypassPermissions`，或设置 `CODE_RATCHET_NON_INTERACTIVE=1`），`PreToolUse` 会自动**失败闭合（fail-closed）**：反作弊 `ask` 确认直接升级为 `deny`。

再配上一段只读 GitHub Actions PR 门禁（需 `fetch-depth: 0` 以计算 `merge-base`，同步拦截新增回归以及已提交的配置放宽与抑制注释）：

```yaml
name: code-ratchet
on: [pull_request]
jobs:
  ratchet:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - run: npx --yes github:LDH0218/code-ratchet check --base ${{ github.event.pull_request.base.sha }}
      # 可选：为 AI 代码审查提供 < 4 KB PR 爆炸半径简报
      # - run: npx --yes github:LDH0218/code-ratchet audit --impact --base ${{ github.event.pull_request.base.sha }}
```

---

## 拦什么垃圾？

### 三阶段护栏分工（设计期影响面 + 实时期 `PreToolUse`/`Stop` + 提交期 `commit-gate`）

- **设计期（`audit --impact` 与 Claude `PreToolUse` `additionalContext`）**：改高扇入枢纽或共享契约前，非阻断查看反向爆炸半径、显式 `parity` + 自动 Git 共变兄弟文件、定向 `REVIEW.md` 风险与伴生测试。
- **实时期（`PreToolUse` `< 1 ms` + `Stop` `~2–22 ms`）**：零中途误伤——仅执行高确定性单文件与即时跨文件硬门禁（`boundaries`、`fragmentation` `maxParams`/`maxProps`、`placeholder`、`testIntegrity`、`hardcoding`、`syncIo`、`noUndef`、`anti-gaming`、文件/函数体积与复杂度）。
- **提交期（`commit-gate` 与 CLI `check`）**：执行按变更性质隔离的垂直切片原子提交（裁判/锁文件/特权运维与大批量搬家隔离）、跨文件收口门禁（`deadExports`、`thinShim`、`duplicateCode`、`fragmentation:companionWarn`、`long-line`、`boyScout`、`extraChecks`）以及每会话一次防遗忘提醒（`docSync` + `parity`）。

| 护栏 | 拦截什么问题 | 老仓基线 | 说明 |
| :--- | :--- | :---: | :--- |
| **`pre-edit`（`PreToolUse`）** | 在 Antigravity / Claude Code / Codex（`Edit\|Write\|MultiEdit\|apply_patch`）落盘**之前**：拦截 `protectedPaths`（如 `migrations/**`）、净增 `> 5L` 突破文件上限（附 `surgical split hint`）、单文件新增 `boundaries` / `encapsulate` / 直连 1 跳 `denyTransitive` 越界（即便目标文件尚未创建，同时放行已有基线边）、新增 `fragmentation` 形参/Props 膨胀（`maxParams`/`maxProps`）、`placeholder`、`test-integrity` 永真/空测试/`.only`、单文件 `hardcoding`、非样式 `patterns`、`nested-button`、`*ForTest(s)` 后门与 `git commit` 越界；对 `.ratchet.json` 做**语义 JSON diff**（收紧上限/加 `boundaries` 或 `parity`/收基线静默放行，仅在放宽门禁、新增 `ratchet-*` 豁免或跳过测试时弹 `ask` / Codex `deny` 并点明放宽字段） | 自动冻结 | 边界预检 `< 1 ms`；删代码缩行数（`delta <= 0`）与 `<= 5L` 小幅过渡立即放行（Delete-First）；在 Auto / 无头模式（`permission_mode` 为 `auto`/`dontAsk`/`bypassPermissions` 或 `CODE_RATCHET_NON_INTERACTIVE=1`）下，反作弊 `ask` 自动升级为 `deny`（fail-closed）；Claude Code 放行高信号文件时自动注入每会话一次非阻断 `additionalContext` 影响面简报；支持多会话隔离 |
| **`boundaries`** | 架构依赖边界与循环依赖棘轮（覆盖 JS/TS 含 `.jsx`/`.tsx`/`.mjs`/`.cjs`、Python、Go、Rust、C/C++）：支持 `from`/`fromNot` → `deny`/`allow`/`denyTransitive`（多跳传递污点追踪）、`encapsulate` 模块门面锁、`(*)`/`$1` 同级隔离、`re:`（同时匹配目标路径与原始导入）、标准库/IO 禁用及防九头蛇假回归的 Tarjan SCC `noCycles`（`>= 3` 节点大环通过 `baseline.sccs` 包络单调收紧，默认 `ignoreTypeImports: true`，Go 按包目录聚合） | 自动冻结（`baseline`） | `PreToolUse`（`< 1 ms`）+ v5 缓存 `Stop Hook`（热跑 `~2.4 ms`）；拆环收敛自动锁紧零打地鼠误报；`status --debt` **P1** 自动聚簇提示大环与 Top 枢纽；`init` 自动识别分层目录并生成预设 |
| **`deadExports`** | **Gen-21 轻量导入图** JS/TS 死导出检测（精准捕获死桶文件再导出与同名符号碰撞，同时尊重 `package.json` 入口、`import * as ns` 与 `export *`）+ 保守模式 Python（`.py`）、Rust（`.rs`，支持 `format!("{IDENT}")` 捕获识别）与 Go（`.go`） | 自动冻结 | 区分生产调用与测试调用（`[test-only-export]`）；自动豁免 Next.js 路由、`components/ui/`、`index.*`、配置文件、`.d.ts`、`bin/*`，以及 Python 装饰器/`scripts/`/`__main__`、Rust FFI/过程宏/`#[cfg(test)]`/`lib.rs`、Go 方法接收器/`cmd/**` |
| **`thinShim`** | 新增的 1 行跨仓内模块纯形参透传转发壳，覆盖 JS/TS 及保守模式 Python、Rust、Go | 自动冻结 | 仅追踪仓内导入 + 纯形参透传，不误伤第三方库包装（如 `cn -> twMerge`）、DI 注入、装饰器处理器、FFI 导出或 Go 接收器方法 |
| **`placeholder`** | 偷懒省略注释（`// ... existing code ...`）、`throw new Error("TODO")`、Rust `todo!()`/`unimplemented!()`、Go `panic("TODO")`、Python `raise NotImplementedError("TODO")`、空导出桩 —— 同步覆盖生产代码与 `tests/` | 自动冻结 | 自动跳过 Rust `#[cfg(test)]` 与 `noop` 辅助函数；不误报字符串字面量 |
| **`testIntegrity`** | 防测试篡改（JS/TS、Python、Rust `#[cfg(test)]`、Go）：拦截新增 `.skip` / `#[ignore]` / `t.Skip` / `@pytest.mark.skip`、`.only`、永真断言与空测试体 | 自动冻结 | `PreToolUse` 对新增跳过弹 `ask`，对 `.only`/永真/空测试直接 `deny` |
| **`duplicateCode`** | 跨文件改名复制粘贴的重复函数（Baker Type-2 归一化哈希，`>= 10` 行、`>= 40` tokens） | 自动冻结 | 5 门核心语言通用；借助 `.git/code-ratchet.cache.json` + 锚点词预筛保持毫秒级速度 |
| **`fragmentation`** | 反强行拆碎门禁：拦截形参/Props 膨胀（`> 7` 参数 / `> 12` 解构 Props）与单调用方 `*_helpers` / `*-parts` / `*-sections` 伴生文件 | 自动冻结 | `maxParams`/`maxProps` 在实时期（`PreToolUse` + `Stop`）即时拦截，`companionWarn` 延后至 `commit-gate`/CLI；自动豁免 `self`/`this`、构造器与 `next/dynamic` / `React.lazy` 懒加载拆包 |
| **`hardcoding`** | 个人目录路径（`/Users/...`）、固定 `localhost:PORT`、分级静默环境变量兜底（拦截密钥/端点/URL/模型字面量，放行 `PORT`/`TIMEOUT_MS`/`LOG_LEVEL` 等运行调参默认值）与跨文件 env/URL/模型名/配置路径漂移 | 自动冻结 | 倒逼静态常量归拢单一模块、环境配置收口到单一 Crash-Early 入口；自动跳过 `node:test`/`vitest`/`pytest` 测试脚本 |
| **`docSync`** | 失效的仓库路径引用、失效 `package.json` 脚本名、静态 `HANDOFF.md` 文件以及臃肿的根目录 `AGENTS.md`/`CLAUDE.md`/`GEMINI.md`（`> 200L`） | 自动冻结 | 确定性尊重 `config.ignore`、`.gitignore`（含 `!` 取反）及 `dist/`/`build/` 等构建产物目录 |
| **`anti-gaming`** | 对比 Git `HEAD`（传入 `--base <ref>` 时对比 `merge-base`）拦截 AI 偷加 `ratchet-*` 豁免及净新增语言/Linter 抑制注释（`@ts-ignore`、`@ts-nocheck`、生产 `@ts-expect-error`、`eslint-disable`、`oxlint-disable`、`biome-ignore`、`# type: ignore`、`# noqa`、`# nosec`、`//nolint`、Rust `#[allow(warnings\|clippy::*\|dead_code\|unused*)]`、`NOLINT`），并对 `.ratchet.json` 与静态检查配置（`tsconfig*.json`、`.eslintrc.json`、`oxlintrc.json`、`biome.json(c)`、`ruff.toml`、`pyproject.toml`）做语义防暗降检查 | Git `HEAD` / `--base` + `approve` | 杜绝 AI 暗中松绑门禁或静音静态检查，同时自动冻结存量、不误伤 `package.json` 装依赖、坏配置修复及测试 `@ts-expect-error` |
| **体积、复杂度 & `boyScout`** | 深模块上限（`.ts/.tsx/.js/.jsx/.mjs/.cjs/.mts/.cts/.vue/.svelte/.css/.scss/.c/.cpp/.h` **1000 行**、`.rs/.go/.py` **1100 行**）、函数 **200 行**（JSX **300 行**）、认知复杂度 **40**（JSX **65**） | 自动冻结 + 主动退阶 | 净增回退、大幅改写（`> 5L` 或 `>= 10%` 函数体）或触及历史硬编码行硬拦截；零增量小改与无关行清理降级为 `[yellow-zone]` 温和提醒（`"boyScout": false` 可关闭） |
| **`syncIo` & `noUndef`** | 拦截 JS/TS `async` 函数体内同步阻塞调用（`syncIo`）；无 TS `checkJs` 的 JS/ESM 仓库零配置调用 `oxlint` 查 `no-undef`（`noUndef`） | 自动冻结 | 均支持存量基线冻结与逐行豁免；未安装 `oxlint` 时优雅跳过 |
| **`parity`** | `.ratchet.json` 中声明的同源联动文件组（如双语 README、镜像模板、多端清单） | 配置（`mode`） | 设计期由 `audit --impact` 与 Claude `additionalContext` 提前提示；提交期 `commit-gate` 在仅暂存部分成员时按模式执行：`warn` 触发每会话一次防遗忘提醒（`CODE_RATCHET_NON_INTERACTIVE=1` 降级为警告），`error` 在 PreToolUse 与 git `pre-commit` 硬拦截（`[commit:parity]`；删减或放宽联动组受 `config-diff` 保护） |
| **`commit` & `extraChecks`** | 按变更性质隔离的原子提交门禁（`commit-plan`、`pre-commit`、`commit-msg`）+ 挂载自定义极速项目命令（`extraChecks`，支持 `extensions`/`onHook` 过滤） | 配置 / 退出码 | 放行普通跨目录垂直切片提交（`<scope>` 可选），同时硬隔离裁判/治理（`.ratchet.json`、`AGENTS.md`、`REVIEW.md`、`.agents/skills/**`）、依赖锁文件与特权运维（`ops/vps/**`、`systemd/**`、`allowed_signers`）；拦截 `--no-verify`、混杂隔离文件或超限的全量 `git add -A`/`.` 与搬家混杂业务逻辑（`[commit:mixed-refactor]`）；测试文件、样式表（`.css/.scss/.sass/.less`）与数据资源默认豁免 `maxLines`（默认 **1000 行**），纯 `R100` `git mv` 豁免 `maxFiles`；支持可选 `opsPaths` / `requireOpsOnBreaking`（强制 `OPS: <前置动作\|none>`） |

---

## 架构依赖边界与循环依赖棘轮（`boundaries`）

在 `.ratchet.json` 中用声明式规则锁住分层依赖、路径排除（`fromNot`）、同级模块隔离（`(*)` → `$1`）、标准库/IO 禁令、严格白名单（`allow` + `denyExternal`）、多跳传递污点追踪（`denyTransitive`）、模块门面锁（`encapsulate`）以及循环依赖检测（`noCycles`）：

```json
{
  "boundaries": {
    "mode": "error",
    "noCycles": { "enabled": true, "ignoreTypeImports": true },
    "ignoreTypeImports": false,
    "aliases": { "@/*": "src/*" },
    "encapsulate": [
      { "id": "feature-facade", "dirs": ["src/features/*"], "public": ["index.*", "public.*", "__init__.py", "mod.rs"] }
    ],
    "rules": [
      {
        "id": "domain-pure",
        "from": "src/domain/**",
        "fromNot": ["src/domain/fixtures/**"],
        "deny": ["src/infra/**", "node:fs", "fs", "pathlib", "os/exec", "std::fs", "fstream", "stdio.h", "sys/socket.h"],
        "message": "保持领域层纯净，请从外层注入 IO 接口。"
      },
      {
        "id": "ui-no-fs-transitive",
        "from": "components/**",
        "denyTransitive": ["node:fs"],
        "message": "UI 层禁止直接或间接传递依赖 node:fs。"
      },
      {
        "id": "feature-isolation",
        "from": "src/features/(*)/**",
        "deny": ["src/features/**"],
        "allow": ["src/features/$1/**"]
      },
      {
        "id": "core-allowlist",
        "from": "re:^src/core/.+",
        "allow": ["src/core/**", "src/shared/**"],
        "denyExternal": true,
        "ignoreTypeImports": true
      }
    ],
    "baseline": { "edges": {}, "cycles": [] }
  }
}
```

- **两阶段拦截**：`PreToolUse` 在落盘前 **`< 1 ms`** 拦截新增单文件越界、`encapsulate` 跨模块深层导入及直连 1 跳 `denyTransitive`（即便目标文件尚未创建，同时放行已有基线边）；`Stop Hook` 与 `check` 借助 v5 `.git/` 导入边缓存（**热跑 `~2.4 ms`**）执行全图 `denyTransitive` 最短路 BFS（以稳定 `from ~~> target` 基线键冻结）与防九头蛇假回归的 Tarjan SCC 环检测（默认 `noCycles.ignoreTypeImports: true`，Go 按包目录聚合，`>= 3` 节点大环以 `baseline.sccs` 单调收紧，拆环释放文件不会因水下老环浮出而误判回归）。
- **智能精简初始化、根目录裸文件名与 P1 债单**：`code-ratchet init` 按实际检测到的语言生成精简 `.ratchet.json`，并在检测到顶层 `core`/`domain`/`engine` + 外层目录、Next.js `lib` + `app`/`components` 或工作区嵌套分层（`crates/*/src`、`packages/*/src`、`scripts/*`）时自动生成分层预设并冻结存量边；对扁平仓库保持零噪音。带源码后缀的根目录裸文件名（如 `content.js`、`content-*.js`）无需 `path:` 前缀即可直接匹配仓内根文件（同时兼容 `highlight.js` 等外部包，并对易混淆的根目录非代码裸名给出 `[boundaries:config-warn]` 提示）。清理后自动收紧基线，历史越界与环依赖统一汇总在 `status --debt` **P1**。
- **行级逃生阀**：`// ratchet-ignore:boundaries` 或 `// ratchet-ignore:boundaries:<ruleId>`（受 `anti-gaming` 保护，需人工 `code-ratchet approve` 签批）。

### 同源联动组（`parity`）与设计期影响面（`audit --impact`）

在 `.ratchet.json` 中声明需要成对核对的文件组（`mode: "off" | "warn" | "error"`），在动手前通过 `code-ratchet audit . --impact <files...>`（以及 Claude Code `< 1 ms` 纯缓存 `PreToolUse` `additionalContext`）提前亮出未改动兄弟文件，并在 `commit-gate` 仅暂存部分成员时做每会话一次防遗忘提醒：

```json
{
  "parity": {
    "mode": "warn",
    "groups": [
      {
        "id": "readme-i18n",
        "files": ["README.md", "README.zh-CN.md"],
        "reason": "保持中英文 README 文档同步。"
      }
    ]
  }
}
```

---

## 支持语言（专注 5 门核心语言）

严格收敛为 **JS/TS、Python、Go、Rust、C/C++** 5 门核心语言 —— 基于统一零依赖语言适配器注册表，配合注释/字符串感知词法扫描与按需懒加载项目清单（`tsconfig.json`、`package.json`、`pyproject.toml`、`go.mod`、`Cargo.toml`）：

| 语言 | 开箱深度支持的能力 |
| :--- | :--- |
| **JS / TS**（`.js`/`.jsx`/`.mjs`/`.cjs`/`.ts`/`.tsx`/`.mts`/`.cts`） | `boundaries`（`tsconfig` `paths`/`baseUrl`/3 层 `extends`、`package.json` `#imports`、`node:*` 内置模块）、**Gen-21 导入图 `deadExports`**（死桶文件再导出、同名碰撞、`package.json` 入口）、`thinShim`、`syncIo`、`noUndef`、`fragmentation`、`hardcoding`、`docSync`、`svg-inline-bloat`、`testIntegrity`、`ts-explicit-any`、`ts-empty-catch`、`nestedButton` |
| **Python** | `boundaries`（`pyproject.toml` 源码根、相对 `.`/`..` 导入、标准库；自动跳过 `site-packages`、`dist-packages`、`*-venv` 与含 `pyvenv.cfg` 的虚拟环境）、保守模式 `deadExports` 与 `thinShim`（豁免装饰器、`scripts/`、`__main__` 及非 `__all__` 局部辅助）、`python-bare-except`、`python-bare-type-ignore`、`placeholder`、`testIntegrity`、`duplicateCode` |
| **Rust** | `boundaries`（`Cargo.toml` 与 Workspace 成员 crate 含自定义 `[lib] name`、`mod` 含 `#[path]` 父模块 `super::` 追踪、递归 `use` 树、**无 `use` 的内联全限定 `std::`/`crate::`/`super::`/workspace 路径**、`super::` → `mod.rs` 与 Rust 2018 相对 `pub use`，遇 `#[cfg(test)]` 自动停手）、保守模式 `deadExports`（支持 `format!("{IDENT}")` 捕获识别）与 `thinShim`、`rust-unwrap`、`rust-silent-discard`、`todo!()`/`unimplemented!()`、`testIntegrity` |
| **Go** | `boundaries`（`go.mod` 模块映射、按包目录聚合 Tarjan 环检测、Go 标准库）、保守模式 `deadExports` 与 `thinShim`（豁免方法接收器、`//export`、`main.go`、`cmd/**`）、`go-panic`、`placeholder`、`testIntegrity`、`duplicateCode` |
| **C / C++** | **1000 行**文件上限（`.c/.cc/.cpp/.cxx/.h/.hpp`）、函数体积与认知复杂度、`cpp-empty-catch`（支持 `/* intentional */` 块注释豁免）、`boundaries`（`#include "..."` 本地/未创建头文件与 `#include <...>` C/C++/POSIX/Windows 标准库如 `fstream`、`stdio.h`、`sys/socket.h`）、`placeholder`、`duplicateCode` |
| **全栈通用** | 分级文件/函数上限、认知复杂度、`boyScout` 退阶、`placeholder`、`testIntegrity`、`duplicateCode`、`hardcoding`、`docSync`、`long-line`（逻辑文件 `> 160` 字符）、`commit` 变更性质隔离与体积护栏及自定义 `.ratchet.json` `patterns` / `extraChecks` |

---

## 真实对标实测与工具链分工

`code-ratchet` 用来取代臃肿的提示词红线，并与编译级工具各司其职：**Oxlint / Biome / Ruff / Clippy** 负责单文件语法与类型检查，**`code-ratchet`** 负责毫秒级跨 Harness 的 `PreToolUse` + `Stop` 棘轮与架构边界门禁，**Knip / CI** 负责定期全仓 npm 依赖与孤儿文件审计。

![主动 vs 被动护栏边界与工具链分工](./assets/workflow-layers.zh-CN.svg)

### 真实仓库硬核对标（Apple Silicon，只读实测）

| 维度 | 真实仓库 / 场景 | 2026 主流标杆工具 | `code-ratchet`（0 依赖） | 实测结论 |
| :--- | :--- | :--- | :--- | :--- |
| **JS/TS 边界与环检测** | 746 文件 Next.js/TS 仓库（6 条规则 + 运行时环） | **`dependency-cruiser v18`**（冷跑 `3,347 ms` · 热跑 `339 ms`） | **冷跑 `360 ms` · 热跑 `~2.4 ms` · `PreToolUse` `0.39 ms`** | **15/15 规则 100% 对齐** + **7/7 SCC 环全覆盖** —— **冷跑快 ~9 倍、热跑快 ~140 倍**，独享 `< 1 ms` 写前门禁与只降不升基线 |
| **Python 架构边界** | 10 文件多模块用例 + 32 个真实 `.py` 文件 | **`tach v0.35`**（`90.9 ms` / `103.4 ms`） | **`9.55 ms` / `7.75 ms` · `PreToolUse` `0.30 ms`** | **4/4 分层 100% 对齐**，**快 ~10 倍**，补齐标准库禁令与 `PreToolUse`；需符号级 `[[interfaces]]` 契约时可与 `tach` 互补 |
| **JS/TS 死导出** | 746 文件 Next.js/TS 仓库 | **`Knip v6`（Oxc）**（`1,375 ms` · 595 处未用导出） | **Gen-21 导入图（`1,084 ms` · 601 处死导出 · `0 / 601` 实测误报）** | **0% 实测误报**，精准抓死桶再导出与同名碰撞 + `[test-only-export]`；与 `Knip` 互补做 npm 依赖与孤儿文件深审 |
| **Rust 架构边界** | 146 文件多 crate Rust 工作区 | 全源码逐行真值核验 | **冷跑 `143.5 ms` · `PreToolUse` `1.31 ms`** | **99.0%** 内部路径解析命中率（`881/890`），无 `use` 内联 `std::fs`/`crate::` 与 Rust 2018 `pub use` 全捕获 |

### 核心引擎实测耗时

纯 Node.js ESM 零依赖实现，被动 `Stop` Hook 默认走 `changedOnly` 增量扫描 + 共享 `lexCache` + 锚点词预筛 + `.git/`（`mtime + size`）缓存索引：

![真实仓库 Stop-Hook 性能实测](./assets/benchmark-perf.zh-CN.svg)

| 实测场景（Apple Silicon） | 纯引擎耗时 | 备注 |
| :--- | :---: | :--- |
| 未开启 `.ratchet.json` 的仓库跳过 | **0.01 ms** | 相对裸 Node 启动净开销 `< 6 ms` |
| 40 文件增量 SLA 基准（`npm run check:sla`） | **~1.55 ms** | CI 强门禁红线 `< 10 ms` |
| 单文件 `PreToolUse` 架构边界预检 | **0.3–1.3 ms** | 写盘前拦截越界与未创建目标导入 |
| 746 文件 Next.js/TS 仓库（`Stop` Hook 改 1 文件） | **~22 ms** | `.git/` 热缓存（单独边界检查仅 `~2.4 ms`） |

---

## 已适配的 AI Harness

| Harness | 原生机制 | `install` 挂载位置 | 打回返工协议 |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `PreToolUse`（含 `additionalContext`）+ `Stop` / `.claude-plugin` | `~/.claude/settings.json` | `{"decision":"block","reason":"..."}` |
| **Codex CLI** | `PreToolUse`（`apply_patch`）+ `Stop` / `.codex-plugin` | `~/.codex/config.toml` | `{"decision":"block","reason":"..."}` |
| **Antigravity** | `PreToolUse` + `PreInvocation`（`injectSteps`）+ `Stop` 原生插件 | `~/.gemini/config/plugins/code-ratchet` | `{"decision":"continue","reason":"..."}` |
| **Cursor** | `stop` 钩子 | `~/.cursor/hooks.json` | `{"followup_message":"..."}` |
| **OpenCode** | `session.idle` 插件 | `~/.config/opencode/plugins/code-ratchet.mjs` | `client.session.prompt(...)` |
| **Factory Droid** | `Stop` 钩子 | `~/.factory/settings.json` | `{"decision":"block","reason":"..."}` |
| **Cline** | `PreToolUse`（`attempt_completion`） | `~/Documents/Cline/Hooks/PreToolUse` | `{"cancel":true,"errorMessage":"..."}` |
| **GitHub Copilot / VS Code** | 项目级 `Stop`（`--copilot`） | `.github/hooks/code-ratchet.json` | `exit 2` + `stderr` |
| **Windsurf (Cascade)** | `pre_run_command`（`git commit`） | `~/.codeium/windsurf/hooks.json` | `exit 2` + `stderr` |
| **AWS Kiro** | `Stop` 钩子（`v1`） | `~/.kiro/hooks/code-ratchet.json` | `exit 2` + `stderr` |
| **T3 Code / 编排台** | 复用底层 Claude + Codex（`--t3code`） | `~/.claude` + `~/.codex` | 子进程自动继承 |
| **Git / Aider / Augment** | `pre-commit` + `commit-msg`（`--git-hook`） | `.git/hooks/pre-commit` | 非零退出码拦截 |

---

## 常用命令 & 特批豁免

```bash
code-ratchet [check] [dir] [--changed | --base <ref>] [--readonly] [--debt] [--verbose] [--json] [--out <file>]
code-ratchet approve [dir] [--dry-run] [--json]
code-ratchet status [dir] [--all] [--fresh] [--repo-only] [--debt] [--verbose] [--json] [--out <file>]
code-ratchet audit [dir] [--brief | --recast | --impact [files... | --base <ref>] | --mine [--limit <N>] [--since <days>] [--split dev|holdout|all]] [--verbose] [--json] [--out <file>]
code-ratchet install [--link] [--all | --claude | --codex | --t3code | --opencode | --droid | --cursor | --cline | --windsurf | --kiro | --antigravity | --copilot | --git-hook]
code-ratchet uninstall [--all | ...]
```

> `--base <ref>` 会基于 `git merge-base <ref> HEAD` 运行只读 PR 校验或爆炸半径分析（CI 中需开启 `fetch-depth: 0`）。
> Agent / Hook 内部管道命令（由 `/ratchet` 或钩子自动调用）：`code-ratchet commit-plan [dir] [--json]`、`commit-gate`、`hook`。

确属人工认可的合理特例，在代码里加上豁免注释并运行 `code-ratchet approve` 即可登记放行：
- 文件头前 10 行：`// ratchet-max-lines: <N>` 或 `// ratchet-ignore-file`
- 函数签名上方：`// ratchet-max-fn-lines: <N>` 或 `// ratchet-max-complexity: <N>`
- 单行精准豁免：`// ratchet-ignore:<规则ID>`（如 `boundaries`、`boundaries:<规则ID>`、`dead-exports`、`thin-shim`、`placeholder`、`test-integrity`、`duplicate-code`、`fragmentation`、`hardcoding`、`sync-io`、`no-undef`、`doc-sync`）或 `// ratchet-ignore`

## 开源协议

MIT
