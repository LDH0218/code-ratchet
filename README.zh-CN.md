<div align="center">
  <img src="./assets/logo.svg" alt="code-ratchet logo" width="68" height="68" />
  <h1>code-ratchet（代码棘轮）</h1>
  <p><strong>用 20 毫秒、零依赖的收工门禁，拦住 AI 把你的代码库越写越烂。</strong></p>
  <p>
    <a href="./README.md">English</a> ·
    <a href="#三十秒上手">三十秒上手</a> ·
    <a href="#拦什么垃圾">核心护栏</a> ·
    <a href="#已适配的-ai-harness">支持工具</a> ·
    <a href="#真实性能实测">性能实测</a>
  </p>
  <p><code>0 第三方依赖</code> · <code>Node ≥ 18</code> · <code>通吃 10+ AI Harness</code> · <code>MIT</code></p>
</div>

---

用 AI 写代码最怕的不是编译不过，而是**测试全绿、代码却在悄悄腐化**：往 1500 行老文件继续硬塞 300 行、重构完留下 0 引用死导出和 1 行兼容转发壳、换个变量名直接复制粘贴重复函数、偷懒塞 `// ... existing code ...` 占位符，甚至为了过检查偷偷往代码里塞 `// ignore` 注释。

写在 `CLAUDE.md` / `AGENTS.md` 里的软约束，上下文一长就会被模型忘光；而把传统严格 Linter 直接套进老项目，瞬间爆出几百个历史红错，根本没法干活。

**每次 AI 改完代码准备收工，`code-ratchet` 通过原生 `Stop` Hook 毫秒级拦截，并把自带 `FIX:` 修法的报错直接打回让它当场改干净：**

```text
[code-ratchet] Blocked 5 new regression(s). Fix them before finishing:
- [anti-gaming] src/billing.ts: unauthorized 'ratchet-ignore' added; fix root cause or run 'code-ratchet approve'
- [placeholder] src/billing.ts: 1 > baseline 0 (L42 [lazy-omission-comment] // ... existing code ...) — FIX: replace stub with real implementation
- [dead-exports] src/ledger.ts:18 'formatOldTelemetry' has 0 references anywhere — FIX: delete this dead export instead of leaving unused code
- [thin-shim] src/routes.ts:64 'legacyChapterHref' forwards directly to imported 'dailyChapterHref' — FIX: Hard Cutover by migrating callers and deleting this shim
- [duplicate-code] src/cart.ts:12::summarizeCart duplicates src/order.ts:15::computeDigest (12 lines, 63 tokens) — FIX: extract a shared helper
```

### 为什么用 `code-ratchet`？

- **老债原地冻结，新债零容忍，变干净自动锁紧**：首次运行把存量超标文件、复杂函数、旧转发壳和重复代码拍快照记入 `.ratchet.json`。老代码不动永远绿灯；任何新增腐化当场打回；只要你清掉一点旧债，水位线自动永久往下压低。
- **专治 AI 编程时代的新型“屎山”**：补齐传统 Linter 管不到的盲区——偷懒省略注释/空实现桩、重构死导出、还被老测试调着的 1 行透传壳、改名复制粘贴的重复函数、偷加 `.skip` / `#[ignore]` / 永真断言的测试作弊，以及对比 Git `HEAD` 拦住 AI 自己偷加豁免注释作弊。
- **零依赖一套通吃 10+ AI Harness**：原生适配 **Claude Code**、**Codex CLI**、**Antigravity**、**Cursor**、**OpenCode**、**Cline**、**Factory Droid**、**GitHub Copilot**、**Windsurf**、**AWS Kiro** 与 **Git `pre-commit`**，自带循环防呆，绝不卡死会话或无限烧额度。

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

直接在 AI 对话框里敲 **`/ratchet`**（或终端执行 `npx code-ratchet`），把生成的 `.ratchet.json` 提交即可：

- **`/ratchet`**（`code-ratchet check --debt`）—— 主动分级清债 + 日常巡检：先消新增红错，再输出按 ROI 排序的 **P0–P3** 老债/`[yellow-zone]` 榜单（P2/P3 附 30 天 Git 修改热度 `HOT`/`COLD`），优先重构 `HOT` 热点、直接豁免高内聚 `COLD` 模块，并自动锁紧 `.ratchet.json`。
- **`/ratchet approve`** —— 人工盖章：你亲手加了 `ratchet-*` 豁免注释后，登记放行并重采基线。
- **`/ratchet status [--debt]`** —— 查看仓库健康度、P0–P3 ROI 债务榜单（`--debt`）与本机各 Harness 挂载状态。

> **零打扰**：没有 `.ratchet.json` 的其他仓库在 **< 5ms** 内静默跳过，绝不擅自写入任何文件。

---

## 拦什么垃圾？

### AI Anti-Slop 与结构棘轮（PreToolUse 写前门禁 + Stop Hook 被动兜底）

| 护栏 | 拦截什么问题 | 老仓基线 | 说明 |
| :--- | :--- | :---: | :--- |
| **`pre-edit`（`PreToolUse`）** | 在 Antigravity / Claude Code / Codex（`Edit\|Write\|MultiEdit\|apply_patch`）落盘**之前**：拦截 `protectedPaths`（如 `migrations/**`）、净增 `> 5L` 突破文件上限（附 `surgical split hint`）以及按写后内容预检的退化（`function-size`、`complexity`、`fragmentation`、`patterns`、`nested-button`、`thin-shim`、`placeholder`、`test-integrity` 永真/空测试/`.only` 与 `boyScout` 退阶），新增 `ratchet-*` 豁免或测试跳过弹 `ask`；并按会话记录触碰文件以支持多会话并发隔离 | 自动冻结 | 文件级删代码/缩行数（`delta <= 0`）与 `<= 5L` 小幅过渡立即放行（Delete-First） |
| **`placeholder`** | 偷懒省略注释（`// ... existing code ...`）、`throw new Error("TODO")`、Rust `todo!()`/`unimplemented!()`、Go `panic("TODO")`、Python `raise NotImplementedError("TODO")`、空导出桩函数 —— 同步扫描生产目录与 `tests/` | 自动冻结 | 自动跳过 Rust `#[cfg(test)]` 与 `noop` 工具函数；只扫真实代码与注释，字符串 Fixture 字面量不会误报 |
| **`testIntegrity`** | 多语言防测试篡改（JS/TS、Python、Rust `#[cfg(test)]`、Go）：拦截新增 `.skip` / `#[ignore]` / `t.Skip` / `@pytest.mark.skip`、`.only` 聚焦测试、永真断言（`expect(true).toBe(true)`、`assert True`、`assert_eq!(1, 1)`）与空测试体 | 自动冻结（`baseline`） | 存量跳过自动冻结入 `testIntegrity.baseline` 与 P0 债单；写前门禁对新增跳过弹 `ask`、对永真/空测试体/`.only` 直接 `deny`；不误伤表驱动测试合并 |
| **`deadExports`** | 新增的全仓 0 引用、同文件多余或**仅剩测试在调的半死兼容导出**，覆盖 `.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs`（默认 `"mode": "strict"`、`"testOnlyMode": "warn"`） | 自动冻结 | 区分生产调用与测试调用：0 生产引用但被测试引用的导出标为 `[yellow-zone] [test-only-export]` 并入 P0 债单（改 `"testOnlyMode": "error"` 可硬拦截）；自动豁免 Next.js 路由、`components/ui/`、`index.*`、`*.config.*`、`.d.ts`、`bin/*` |
| **`thinShim`** | 新增的 1 行跨仓内模块纯形参透传转发壳（`export function old(a) { return importedNew(a); }`） | 自动冻结 | 仅追踪仓内导入（`.` / `..` / `@/` / `~/` / `#`）+ 纯形参透传，不误伤第三方库包装（如 `cn -> twMerge`）与 DI 注入；可设 `"warn"`/`"off"` |
| **`duplicateCode`** | 跨文件复制粘贴且改了函数名/局部变量的重复函数（Baker Type-2 归一化哈希） | 自动冻结 | 多语言通用（默认 `>= 10` 行、`>= 40` tokens）；借助 `.git/code-ratchet.cache.json` + 锚点词预筛，745 文件增量检查仅 **~5–22ms** |
| **`fragmentation`** | 反强行拆碎门禁：拦截函数形参/组件 Props 膨胀（`> 7` 位置参数 / `> 12` 解构 Props），并对仅 1 处调用的 `*_helpers` / `*-parts` / `*-sections` 伴生文件给出 `[fragmentation-warn]` | 自动冻结 | 自动豁免接收器（`self`/`this`）、`new()` 构造器以及 `next/dynamic` / `React.lazy` 懒加载拆包 |
| **`anti-gaming`** | 对比 Git `HEAD` 拦截 AI 偷加 `// ratchet-ignore`、`// ratchet-max-lines`、`// ratchet-max-complexity` | Git `HEAD` + `approve` | 防止 AI 偷偷给自己开后门绕过门禁 |
| **体积、复杂度 & `boyScout`** | 悬崖级上限（`.tsx/.jsx/.vue/.svelte` **750 行**、`.ts/.mts/.cts/.js/.mjs/.cjs` **700 行**、`.css/.scss` **800 行**、`.rs/.go/.py` **1100 行**）、函数 **180 行**（`.tsx/.jsx` **300 行**）、认知复杂度 **40**（`.tsx/.jsx` **65**） | 自动冻结 + 默认主动退阶 | 默认只要改到历史超大/高复杂度函数内部，就必须顺手缩掉至少 **10 行 / 2 分复杂度**（同文件改其他小函数或跨类同名未动函数直接放行并附 `[boy-scout]` 提醒；未提交前连续收紧也不会自锁）；可通过 `boyScout.stepDownLines` / `stepDownComplexity` 调幅或 `"boyScout": false` 关闭 |
| **`extraChecks`** | 挂载项目自己的极速检查命令（如 `cargo fmt --check`、契约校验） | 退出码裁决 | 支持 `extensions: [".rs"]` 与 `onHook: false`，改前端 `.tsx` 时绝不白启后端工具链 |
| **`syncIo`** | 拦截 JS/TS `async` 函数体内新增的同步阻塞调用（`readFileSync`、`existsSync`、`execSync`、`spawnSync` 等） | 自动冻结（`baseline`） | 自动排除 `tests/`、`scripts/`、`ops/`、`bin/`、`cli*`、`config*`、`setup*`；同时覆盖 `PreToolUse` 写前拦截与 `Stop` Hook（存量自动冻结并只降不升） |
| **`noUndef`** | 无全量 TS `checkJs` 检查的 JS/ESM 仓库 `no-undef` 零配置防线，自动调用环境中极速 `oxlint` | 自动冻结（`baseline`） | 零额外依赖：存在 `oxlint` 时执行 `-A all -D no-undef`，未安装时优雅跳过；支持 `ratchet-ignore:no-undef` 逐行豁免 |
| **接缝核对（`Stop`）** | 单轮修改 `>= 3` 个非测试/非文档/非配置生产文件且门禁通过时触发 | 1 行轻提醒 | 仅追加 1 行不阻塞的 `[seam-check]` 结构化提醒，督促核对跨文件被调函数的真实实现（阻塞 I/O/网络/口径/顺序） |

### 聚焦 4 大高频高确定性语言

不做浮于表面的“几十门语言凑数正则”，只把 AI 编程最常用、确定性最高的 4 大技术栈做透：

| 技术栈 | 开箱深度支持的规则 |
| :--- | :--- |
| **TypeScript / JavaScript / React / Tailwind / Tauri** | 完整覆盖 `.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs`：`syncIo`（`async` 内同步阻塞 I/O）、`noUndef`（JS/ESM 零配置 `oxlint` `no-undef`）、`deadExports`、`thinShim`、`fragmentation`、`testIntegrity`、`ts-explicit-any`、`ts-empty-catch`、`tailwind-arbitrary-px`（自动提示项目 CSS Token；非 Tailwind 回退 `css-important`）、`nestedButton`、Tauri IPC 双向对账 |
| **Python** | 裸 `except:`、无错误码的裸 `# type: ignore`、`placeholder`、`testIntegrity`、`duplicateCode` |
| **Rust** | 生产代码 `.unwrap()`、`let _ = ...`、`todo!()`/`unimplemented!()`（遇到 `#[cfg(test)]` 自动停手），以及 `testIntegrity`（`#[ignore]` / `assert!(true)` / 空 `#[test]`） |
| **Go** | 业务包 `panic(`（豁免 `cmd/` 与 `_test.go`）、`placeholder`、`testIntegrity`（`t.Skip` / 空 `Test*`）、`duplicateCode` |
| **全 4 栈通用** | 分级文件/函数上限、认知复杂度、`boyScout` 退阶、`placeholder`、`testIntegrity`、`duplicateCode`、`long-line`（逻辑文件 `> 160` 字符，默认跳过 `.tsx/.jsx`）；其他语言也随时可通过 `.ratchet.json` 自定义 `patterns` / `extraChecks` 扩展 |

---

## 同类工具对比 & 工具链分工

`code-ratchet` 与编译级工具定位互补：**Oxlint / Biome / Ruff / Clippy** 管语法与单文件正确性，**`code-ratchet`** 当 20ms 跨 Harness 的 `Stop` Hook 贴身门禁，**Knip / CI** 做定期全图死文件与依赖审计：

![主动 vs 被动护栏边界与工具链分工](./assets/workflow-layers.zh-CN.svg)

| 能力 | **code-ratchet** | **slopguard** | **aislop** | **test-ratchet** | **Knip** | **Oxlint / Biome** | **imbue/ratchets** |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| 零依赖（0 npm / 无外部二进制） | **✔** | ✔ | ✖ | ✔ | ✖ | ✖ | ✖ |
| 老仓棘轮冻结 + 清理自动收紧 | **✔** | ✖ | ✖ | ◐ *(PR 跳过计数)* | ✖ *(需自写 CI)* | ✖ | ✔ |
| `PreToolUse` 写前门禁 + 10+ Harness Stop Hook（会话隔离） | **✔** | ◐ *(Claude/Codex)* | ◐ *(Claude)* | ✖ *(仅 CI)* | ✖ | ✖ | ✖ |
| 反 `ignore` 作弊（vs `HEAD`）+ 防测试篡改（`testIntegrity`） | **✔** | ✖ | ✖ | ◐ *(JS/Py skip)* | ✖ | ✖ | ✖ |
| 1 行转发壳（`thinShim`）+ 反碎片化 + `boyScout` 退阶 | **✔** | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ |
| 假实现占位符 + 改名重复函数检测 | **✔** | ✔ *(占位符)* | ✔ | ✖ | ✖ | ✖ | ✖ |
| 局部调用图拆分导航（`surgical split`）+ 30 天热度债务榜 | **✔** | ✖ | ✖ | ✖ | ✖ | ✖ | ✖ |
| 完整 TS/AST 模块可达性图 & 依赖审计 | ◐ *(词法增量)* | ✖ | ◐ | ✖ | **✔** | ✖ | ✖ |

---

## 已适配的 AI Harness

| Harness | 原生机制 | `install` 挂载位置 | 打回返工协议 |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `PreToolUse` + `Stop` / `.claude-plugin` | `~/.claude/settings.json` | `{"decision":"block","reason":"..."}` |
| **Codex CLI** | `PreToolUse`（`apply_patch`）+ `Stop` / `.codex-plugin` | `~/.codex/config.toml` | `{"decision":"block","reason":"..."}` |
| **Antigravity** | `PreToolUse` + `Stop` 原生插件 | `~/.gemini/config/plugins/code-ratchet` | `{"decision":"continue","reason":"..."}` |
| **Cursor** | `stop` 钩子 | `~/.cursor/hooks.json` | `{"followup_message":"..."}` |
| **OpenCode** | `session.idle` 插件 | `~/.config/opencode/plugins/code-ratchet.mjs` | `client.session.prompt(...)` |
| **Factory Droid** | `Stop` 钩子 | `~/.factory/settings.json` | `{"decision":"block","reason":"..."}` |
| **Cline** | `PreToolUse`（`attempt_completion`） | `~/Documents/Cline/Hooks/PreToolUse` | `{"cancel":true,"errorMessage":"..."}` |
| **GitHub Copilot / VS Code** | 项目级 `Stop`（`--copilot`） | `.github/hooks/code-ratchet.json` | `exit 2` + `stderr` |
| **Windsurf (Cascade)** | `pre_run_command`（`git commit`） | `~/.codeium/windsurf/hooks.json` | `exit 2` + `stderr` |
| **AWS Kiro** | `Stop` 钩子（`v1`） | `~/.kiro/hooks/code-ratchet.json` | `exit 2` + `stderr` |
| **T3 Code / 编排台** | 复用底层 Claude + Codex（`--t3code`） | `~/.claude` + `~/.codex` | 子进程自动继承 |
| **Git / Aider / Augment** | `pre-commit`（`--git-hook`） | `.git/hooks/pre-commit` | 非零退出码拦截 |

---

## 真实性能实测

纯 Node.js ESM 零依赖实现，被动 `Stop` Hook 默认走 `changedOnly` 增量检查 + 共享 `lexCache` + 锚点词预筛 + `.git/code-ratchet.cache.json`（`mtime + size`）本地索引：

![真实仓库 Stop-Hook 性能实测](./assets/benchmark-perf.zh-CN.svg)

| 实测场景（Apple Silicon） | 纯引擎耗时 | 备注 |
| :--- | :---: | :--- |
| 未开启 `.ratchet.json` 的仓库跳过 | **0.01 ms** | 相对裸 Node 启动净开销 `< 5 ms` |
| 40 文件增量 SLA 基准（`npm run check:sla`） | **~2.4 ms** | CI 强门禁红线 `< 10 ms` |
| 228 文件 Rust + React 仓库（Stop Hook 改 1 文件） | **~16 ms** | 全部 Anti-Slop 硬门禁全开 |
| 745 文件 Next.js/TS 仓库（Stop Hook 改 1 文件） | **~22 ms** | `.git/` 热缓存（无缓存冷跑锚点预筛 **~31 ms**） |

---

## 常用命令 & 特批豁免

```bash
code-ratchet [check] [dir] [--changed] [--readonly] [--debt] [--verbose] [--json] [--out <file>]
code-ratchet approve [dir] [--dry-run] [--json]
code-ratchet status [dir] [--repo-only] [--debt] [--verbose] [--json]
code-ratchet install [--link] [--all | --claude | --codex | --opencode | --cursor | --cline | --windsurf | --antigravity | --copilot | --git-hook]
code-ratchet uninstall [--all | ...]
```

确属人工认可的合理特例，在代码里加上豁免注释并运行 `code-ratchet approve` 即可登记放行：
- 文件头前 10 行：`// ratchet-max-lines: <N>` 或 `// ratchet-ignore-file`
- 函数签名上方：`// ratchet-max-fn-lines: <N>` 或 `// ratchet-max-complexity: <N>`
- 单行精准豁免：`// ratchet-ignore:<规则ID>`（如 `dead-exports`、`thin-shim`、`placeholder`、`test-integrity`、`duplicate-code`、`fragmentation`）或 `// ratchet-ignore`

## 开源协议

MIT
