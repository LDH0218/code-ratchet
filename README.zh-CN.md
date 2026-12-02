# code-ratchet（代码棘轮）

[English](./README.md) | 简体中文

**零依赖、全语言通用的 AI 编程质量棘轮与跨 Harness 收工门禁插件。**

用 AI 写代码最头疼的不是它不会写，而是它为了图省事经常干这些事：
- 往已经 1200 行的老文件里继续硬塞 300 行，造成改不动的巨石文件；
- 随手糊 `text-[11px]`、`: any`、生产环境的 `.unwrap()` 或裸 `except:` 吞报错；
- 写在 `CLAUDE.md` / `AGENTS.md` 里的软提示词一到上下文变长就被当耳旁风；而传统 Linter 往老项目里一放就报几百个红错，逼你停工返工。

**`code-ratchet` 用两个核心设计彻底治好这个痛点：**
1. **老债原地免死，新债零容忍**：`init` 一键将老文件当前的行数和历史坏味道拍照记入 `.ratchet.json`。老代码不动永远绿灯；谁敢让大文件多长一行、或多写一个坏味道，当场拦截。重构瘦身后跑 `tighten`，“咔哒”一声把上限永久往下锁死。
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

直接在 **Codex**、**Claude Code**、**Cursor**、**OpenCode**、**Factory Droid**、**Windsurf**、**VS Code Copilot**、**Antigravity** 对话框里输入 **`/ratchet`**（或终端执行 `npx code-ratchet init`）：
- `/ratchet init` —— 自动识别语言并冻结当前老文件与老函数基线
- `/ratchet check` —— 执行检查（超标时自动给出调用簇级“手术刀拆分处方”与 90% 黄灯预警）
- `/ratchet tighten` —— 重构瘦身后把水位线永久往下锁死
- `/ratchet sync` —— 全栈一键自治同步：刷新本机运行时（`--link` 支持源码软链秒级生效）、9 大全局钩子、子项目 `.ratchet.json` 与仓库级钩子
- `/ratchet upgrade` —— 无损为单个或批量存量项目补齐新规则并收紧水位线
- `/ratchet status` —— 查看本机各 Harness 挂载状态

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

`init` 会自动扫描 `src`、`src-tauri/src`、`crates`、`internal`、`cmd`、`pkg`、`backend`、`server`、`services` 等前后端目录：

- **前紧后松，按职责分级（`tierMaxLines`）**：UI 界面组件（`.tsx/.jsx/.vue/.svelte`）严卡 **450 行**；通用脚本与样式（`.ts/.js/.css`）**600 行**；后端核心引擎与状态机（`.rs/.go/.py/.java/.kt/.cs/.cpp`）放宽到 **900 行**。
- **抓「单函数长度」棘轮（`functionSize`）**：默认严禁新写出超过 **120 行** 的巨无霸函数（存量超长老函数自动拍照免死、只降不升）。
- **测试、DTO、生成代码自动免检**：全语言单测文件、纯数据结构定义（`dto.rs`、`contracts.ts`、`schema.ts`）、数据库迁移与自动生成代码（`*.gen.*`、`*.pb.*`）默认豁免体积限制。
- **手术刀级拆分导航 & 90% 黄灯早鸟预警**：文件或函数超标时自动分析局部调用图闭包，直接指出耦合度最低、最适合独立抽离的函数簇与行号区间（`surgical split hint`）；接近上限 90% 时提前亮黄灯提醒。
- **反 AI 作弊守卫（`[anti-gaming]`）与受控特批口子**：对比 Git `HEAD` 自动拦截 AI 偷偷塞入 `// ratchet-max-lines: 9999` 或 `ratchet-ignore` 逃避检查的行为；若确属人类认可的高内聚特例，执行 `code-ratchet update` 即可登记放行。
- **前端 / TS / CSS / Tailwind / Tauri**：禁止新增 `: any` / `as any`、禁止空 `catch {}` 或静默 `.catch(() => {})`、禁止新增 Tailwind 任意像素魔法值（自动提示项目 CSS Token；非 Tailwind 项目自动拦截新增 `!important`）、禁止 `<button>` 非法嵌套、Tauri 前后端 IPC 命令双向对账。
- **Rust**：禁止在生产代码新增 `.unwrap()` 与静默丢弃结果的 `let _ = ...`（遇到 `#[cfg(test)]` 或 `#[cfg(all(test, ...))]` 自动停手，绝不误伤单测）。
- **Go**：禁止在非 `cmd/` 业务包新增 `panic(`。
- **Python**：禁止新增裸 `except:` 吞异常与无错误码的裸 `# type: ignore`。
- **Java / Kotlin**：禁止新增 `.printStackTrace()` 与 Kotlin `!!` 强行非空断言。
- **C# / .NET**：禁止新增空 `catch {}` 块。
- **C / C++**：禁止新增 `gets / strcpy / strcat / sprintf` 高危调用。
- **PHP / Ruby**：禁止遗留 `var_dump / dd`、`binding.pry / debugger` 调试代码。
- **跨语言超长单行拦截（`long-line`）**：禁止新增超过 160 字符的单行逻辑堆砌（注释、测试与生成代码自动豁免）。

---

## 常用命令

```bash
npx code-ratchet init [dir] [--out <file>]            # 初始化项目并冻结现有历史基线
npx code-ratchet check [dir] [--changed] [--verbose]  # 检查是否违规（默认最多展示 15 条；--changed 仅扫改动文件）
npx code-ratchet tighten [dir] [--dry-run]            # 重构清理后永久下调水位线
npx code-ratchet sync [dir] [--link] [--dry-run]      # 全栈同步本机运行时（--link 软链热更新）、全局钩子与目录下所有项目配置
npx code-ratchet upgrade [dir] [--dry-run] [--format] # 无损升级单个或整个父目录老项目配置（--out <file> 可将全量报告落盘）
npx code-ratchet update [dir] [--dry-run]             # 手动调整规则后重新测量基线
npx code-ratchet status [dir] [--repo-only]           # 查看本机各 Harness 钩子安装状态
npx code-ratchet uninstall --all                      # 一键干净卸载所有已挂载钩子
```

单行豁免：若某一行确实需要特殊写法，在该行注释里加上 `ratchet-ignore`（或 `ratchet-ignore:<规则ID>`）即可精准放行。

## 开源协议

MIT
