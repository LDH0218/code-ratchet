# code-ratchet（代码棘轮）

[English](./README.md) | 简体中文

**零依赖、全语言通用的 AI 编程质量棘轮与跨 Harness 收工门禁插件。**

用 AI 写代码最头疼的不是它不会写，而是它为了图省事经常干这些事：
- 往已经 1200 行的老文件里继续硬塞 300 行，造成改不动的巨石文件；
- 随手糊 `text-[11px]`、`: any`、生产环境的 `.unwrap()` 或裸 `except:` 吞报错；
- 写在 `CLAUDE.md` / `AGENTS.md` 里的软提示词一到上下文变长就被当耳旁风；而传统 Linter 往老项目里一放就报几百个红错，逼你停工返工。

**`code-ratchet` 用两个核心设计彻底治好这个痛点：**
1. **老债原地免死，新债零容忍，收紧全自动**：首次运行 `code-ratchet` 自动将老文件行数、函数复杂度和历史坏味道拍照记入 `.ratchet.json`。老代码不动永远绿灯；新增坏味道或深嵌套当场拦截；工具升级或代码变干净后，下一次检查自动补齐新规则并把水位线永久往下锁死。
2. **一套代码，通吃主流 AI Harness**：内置多协议原生适配器，完整支持 **Claude Code**、**Codex CLI**、**OpenCode**、**Cursor**、**Cline**、**GitHub Copilot / VS Code Agent**、**Windsurf**、**Antigravity** 以及 **Git `pre-commit`**（兼容 Aider 等终端工具），纯 Node 原生实现、**0 第三方依赖**、单次检查仅需约 **30 毫秒**。

---

## 三十秒上手

### 1. 在电脑上安装插件（每台电脑只需跑一次）

**方式 A：一键通装本机所有已检测到的 AI 工具（推荐）**
```bash
npx github:LDH0218/code-ratchet install
npx github:LDH0218/code-ratchet status
```
> 安装时会自动将零依赖运行时持久化到 `~/.code-ratchet/runtime/`，即便后续清理 npm 缓存或断网离线，钩子与 `/ratchet` 命令也永久秒开。

**方式 B：通过 Codex / Claude 原生插件市场安装**
```bash
# OpenAI Codex CLI / Codex App
codex plugin marketplace add LDH0218/code-ratchet
codex plugin add ratchet@code-ratchet

# Claude Code（在对话输入框中执行）
/plugin marketplace add LDH0218/code-ratchet
/plugin install ratchet@code-ratchet
```

### 2. 在任意项目中开启保护（每个项目只需跑一次）

直接在 **Codex**、**Claude Code**、**Cursor**、**OpenCode**、**Factory Droid**、**Windsurf**、**VS Code Copilot**、**Antigravity** 对话框里输入 **`/ratchet`**（或终端执行 `npx code-ratchet`）：
- `/ratchet`（或 `code-ratchet check`）—— **唯一日常命令**：空仓自动初始化、工具升级自动补新规则、违规报错拦截、修完过关自动压低水位线
- `/ratchet approve` —— 人工盖章放行：你亲手加了 `ratchet-*` 豁免注释或手改规则后，重新采样基线
- `/ratchet status` —— 查看当前仓库健康度与本机各 Harness 挂载状态

生成 `.ratchet.json` 后即可全自动运行——每次 AI 改完代码准备收工时，若违规会自动把报错塞回给 AI 逼它当场拆文件、修干净再交差。**没有 `.ratchet.json` 的其他项目 25ms 内静默跳过，零打扰。**

---

## 已适配的主流 Harness 列表

| Harness | 原生拦截机制 | `code-ratchet install` 挂载位置 | 打回返工协议 |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `Stop` 钩子 / `.claude-plugin` | `~/.claude/settings.json` | `{"decision":"block","reason":"..."}` |
| **Codex CLI** | `Stop` 钩子 | `~/.codex/config.toml` (`[[hooks.Stop]]`) | `{"decision":"block","reason":"..."}` |
| **T3 Code / Botdeck 等编排台** | 穿透复用底层 CLI 钩子 (`--t3code`) | 自动同时配置 `~/.claude` + `~/.codex` | 子进程每轮收工自动拦截返工 |
| **OpenCode** | 原生 JS 插件 (`session.idle`) | `~/.config/opencode/plugins/code-ratchet.mjs` | 调用 `client.session.prompt` 自动追问重修 |
| **Factory Droid** | `Stop` 钩子 | `~/.factory/settings.json` (`hooks.Stop`) | `{"decision":"block","reason":"..."}` |
| **Cursor** | `stop` 钩子 | `~/.cursor/hooks.json` | `{"followup_message":"..."}` |
| **Cline** | `PreToolUse` (拦截 `attempt_completion`) | `~/Documents/Cline/Hooks/PreToolUse` | `{"cancel":true,"errorMessage":"..."}` |
| **GitHub Copilot / VS Code** | 项目级 `Stop` 钩子 | `npx code-ratchet install --copilot .` | `exit 2` + `stderr` 自动打回 |
| **Windsurf (Cascade)** | `pre_run_command` (守门 `git commit`) | `~/.codeium/windsurf/hooks.json` | `exit 2` + `stderr` (`show_output: true`) |
| **AWS Kiro** | `Stop` 钩子 (`v1`) | `~/.kiro/hooks/code-ratchet.json` | `exit 2` + `stderr` |
| **Antigravity** | `Stop` 钩子插件 | `~/.gemini/config/plugins/code-ratchet` | `{"decision":"continue","reason":"..."}` |
| **Git / Aider / Augment (通用兜底)** | `pre-commit` 钩子 | `npx code-ratchet install --git-hook .` | 非零退出码拦截脏提交 |

---

## 开箱自动识别的前后端语言规则

首次运行 `code-ratchet`（`check`）会自动扫描 `src`、`src-tauri/src`、`crates`、`internal`、`cmd`、`pkg`、`backend`、`server`、`services` 等前后端目录：

- **前紧后松，按职责分级（`tierMaxLines`）**：UI 界面组件（`.tsx/.jsx/.vue/.svelte`）严卡 **450 行**；通用脚本与样式（`.ts/.js/.css`）**600 行**；后端核心引擎与状态机（`.rs/.go/.py/.java/.kt/.cs/.cpp`）放宽到 **900 行**。
- **认知复杂度 + 函数长度双棘轮（`complexity`, `functionSize`）**：按控制流嵌套深度打分（默认上限 **20**），平铺配置表/大 `switch` 零误伤，深层嵌套屎山当场拦截并提示用早返回（early return）拉平；函数行数上限放宽至 **160 行**并禁止 AI 为了凑行数造 `helpers`/`part2` 假拆分。
- **测试、DTO、生成代码自动免检**：全语言单测文件、纯数据结构定义（`dto.rs`、`contracts.ts`、`schema.ts`）、数据库迁移与自动生成代码（`*.gen.*`、`*.pb.*`）默认豁免体积限制。
- **手术刀级拆分导航 & 90% 黄灯早鸟预警**：文件或函数超标时自动分析局部调用图闭包，直接指出耦合度最低、最适合独立抽离的函数簇与行号区间（`surgical split hint`）；接近上限 90% 时提前亮黄灯提醒。
- **反 AI 作弊守卫（`[anti-gaming]`）与受控特批口子**：对比 Git `HEAD` 自动拦截 AI 偷偷塞入 `// ratchet-max-lines: 9999`、`// ratchet-max-complexity: 999` 或 `ratchet-ignore` 逃避检查的行为；若确属人类认可的高内聚特例，执行 `code-ratchet approve` 即可登记放行。
- **重构防留垃圾双棘轮（`deadExports`, `thinShim`）**：
  - `deadExports`：Stop Hook 毫秒级增量拦截新增的全仓 0 引用 JS/TS 具名导出（引用扫描覆盖全仓含 `tests/` 与 `bin/`），自动豁免 Next.js 等框架入口（`page.*`、`layout.*`、`route.*`、`middleware.*` 等）、`index.*` 桶文件、`*.config.*`、`bin/*`、`*.d.ts` 与测试文件；老仓存量自动冻结进 `.ratchet.json` 水位线，清理后自动收紧；仅本文件内部使用的多余 `export` 默认走 `[yellow-zone]` 提醒（配 `"mode": "strict"` 可切全量硬拦）。
  - `thinShim`：精准识别并硬拦截新增的跨仓内模块 1 行纯形参透传转发壳（`export function oldFn(a) { return importedNewFn(a); }`，自动冻结老仓存量、清理自动收紧，排除第三方库/`node:` 包装与 DI 注入；支持设为 `"warn"`/`"off"` 或行内 `// ratchet-ignore:thin-shim` 豁免）。
- **反偷懒占位符 & 重复逻辑检测（`placeholder`, `duplicateCode`）**：
  - `placeholder`：硬拦截 AI 偷懒留下的省略注释（`// ... existing code ...`、`/* ... rest of ... */`）、`throw new Error("TODO / not implemented")`、Rust `todo!()` / `unimplemented!()`、Go `panic("TODO")`、Python `raise NotImplementedError("TODO")` 及空导出桩函数（老仓基线自动冻结、清理即收紧）。
  - `duplicateCode`：跨语言 Type-2 重复函数检测（参数化局部变量归一化哈希 + `.git/code-ratchet.cache.json` 增量索引与锚点词预筛），即使 AI 复制粘贴后改了函数名和局部变量名也能在 Stop Hook 毫秒级拦截（老仓存量重复对自动冻结，去重即自动收紧；支持设为 `"warn"`/`"off"`）。
- **前端 / TS / CSS / Tailwind / Tauri**：禁止新增 `: any` / `as any`、禁止空 `catch {}` 或静默 `.catch(() => {})`、禁止新增 Tailwind 任意像素魔法值（自动提示项目 CSS Token；非 Tailwind 项目自动拦截新增 `!important`）、禁止 `<button>` 非法嵌套、Tauri 前后端 IPC 命令双向对账。
- **Rust**：禁止在生产代码新增 `.unwrap()` 与静默丢弃结果的 `let _ = ...`（遇到 `#[cfg(test)]` 或 `#[cfg(all(test, ...))]` 自动停手，绝不误伤单测）。
- **Go**：禁止在非 `cmd/` 业务包新增 `panic(`。
- **Python**：禁止新增裸 `except:` 吞异常与无错误码的裸 `# type: ignore`。
- **Java / Kotlin**：禁止新增 `.printStackTrace()` 与 Kotlin `!!` 强行非空断言。
- **C# / .NET**：禁止新增空 `catch {}` 块。
- **C / C++**：禁止新增 `gets / strcpy / strcat / sprintf` 高危调用。
- **PHP / Ruby**：禁止遗留 `var_dump / dd`、`binding.pry / debugger` 调试代码。
- **跨语言超长单行拦截（`long-line`）**：禁止新增超过 160 字符的单行逻辑堆砌（注释、测试与生成代码自动豁免）。

- **按后缀过滤的自定义门禁（`extraChecks`）**：支持为项目自定义命令（如 `cargo fmt --check`）配置 `extensions: [".rs"]` 与 `onHook: false`，改前端 `.tsx` 时不白启后端工具链。

---

## 常用命令（仅 5 个）

```bash
npx code-ratchet [check] [dir] [--changed] [--readonly] [--verbose] [--out <file>]
             # 唯一日常命令：检查报错；空仓自动初始化、升级自动补规则、过关自动收紧（--readonly 或 CI 只读）
npx code-ratchet approve [dir] [--dry-run]   # 人工盖章：批准手动添加的豁免注释并重采基线
npx code-ratchet status [dir] [--repo-only]  # 查看仓库健康度与本机各 Harness 挂载状态
npx code-ratchet install [--link] [--all]    # 一键安装/刷新本机 AI 钩子（--link 软链源码）
npx code-ratchet uninstall --all             # 一键干净卸载所有已挂载钩子
```

单行豁免：若某一行确实需要特殊写法，在该行注释里加上 `ratchet-ignore`（或 `ratchet-ignore:<规则ID>`）即可精准放行。

## 性能实测

纯 Node.js ESM 零依赖实现，被动 `Stop` Hook 默认走增量 `changedOnly` + 共享 `lexCache` + 锚点词预筛 + `.git/code-ratchet.cache.json`（`mtime + size`）本地索引：
- 未开启 `.ratchet.json` 的项目跳过：净开销 **< 5ms**（进程内 `0.01ms`）
- 40 文件增量 SLA 基准：纯引擎 **~2.6ms**（红线 `< 10ms`）
- 228 文件 Rust + React 仓库 Stop Hook 全护栏增量检查：纯引擎 **~16ms**
- 745 文件 Next.js/TS 仓库 Stop Hook 全护栏增量检查：热缓存 **~22ms**（冷启锚点预筛 **~31ms**）

## 开源协议

MIT
