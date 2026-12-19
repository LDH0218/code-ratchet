# Code-Ratchet Semantic Review Rules (`REVIEW.md`)

> 仅收录 `.ratchet.json`、`check-meta` 与 `bench-sla` 无法静态捕获的语义、并发、边界与热路径红线。
> 凡命中以下任一项一律标 `Important`，并附 `file:line` 证据与触发反例；风格类 Nit 最多报 5 条。

1. **`R1` · Hook 热路径零重依赖、Fail-Open 与送达后再去重**
   - 反模式：在 `Stop` / `PreToolUse` / `PreInvocation` 正常路径静态 `import` 重模块或 `stats.mjs`；队列入队返回 `false` 前就提前写入 6 小时去重键吞掉简报；异常分支未先输出 `{}\n` 并保持 exit 0。
   - 历史事故：`ff8c123`、`cc892d2`、`36592a1`、`01f5b6a`。
   - 核查：改 `src/hooks/**` 或 `scripts/*-hook.mjs` 时确认异常/畸形 stdin 均先 fail-open 输出合法 protojson 再懒加载上报 `recordInternalError`；去重键严格绑定投递成功返回值。

2. **`R2` · 词法、正则与解析器必须按真实语法边界锚定**
   - 反模式：用无边界正则匹配注释散文或字符串（误报 `@ts-ignore` / `REVIEW.md` 的 `>` 引用块或 HTML 注释）；多行块注释/跨行参数/正则引号漏剥离导致绕过；忽略 `--exclude` 或 `skipCommentLines` 等同源口径。
   - 历史事故：`9055d35`、`dfafafa`、`4aa637e`、`2888f31`、`40c3e61`。
   - 核查：改 `src/contracts.mjs`、`src/lexer.mjs`、`src/scanner.mjs` 或 `src/arch/impact.mjs` 时，确认新增规则成对具备「真实语法命中」与「散文/注释/引号不误报」测试。

3. **`R3` · 缓存、锁与多根会话状态必须绑定完整键、防 Symlink 与 TTL Fail-Closed**
   - 反模式：按 `updatedAt` 判过期却放过缺失/非有限数（`NaN`/`Infinity`）；祖先目录缓存被子目录查询污染；多根工作区只读写首个 `gitDir` 导致跨仓队列失联；读写队列/锁未用 `lstatSync` 拒绝 symlink。
   - 历史事故：`cc892d2`、`ff8c123`、`4aa637e`、`78593fb`、`36592a1`。
   - 核查：改 `src/hooks/pre-invocation.mjs`、`src/hooks/sessions.mjs`、`src/config-io.mjs` 或导入缓存时，核验缓存键含版本号与指纹、时间戳有限校验、全路径 symlink 拒绝及过期文件回收。

4. **`R4` · 安全门禁、信任边界与原子落盘严禁静默降级**
   - 反模式：在 `commit-gate` 放行未登记信任的 `extraChecks`；shell 解析被引号/换行/pathspec/`-C`/多仓重置绕过；配置文件或 Hook 清单直接覆写而非原子 rename，或 `installHarness` 测试触碰真实用户家目录。
   - 历史事故：`6b8dda0`、`dfafafa`、`db32b96`、`78593fb`。
   - 核查：改 `src/hooks/commit-guard.mjs`、`src/hooks/commit-shell.mjs`、`src/hooks/installer.mjs` 或 `src/config-diff.mjs` 时，确认未知/损坏输入一律 Fail-Closed，写入原子且测试严格使用隔离临时 `homeDir`。

5. **`R5` · 遥测口径、评分卡与只读语义零漂移**
   - 反模式：把 `readOnly` 或 Hook 路径混入缓存写入/配置收紧；把 `onboardingApprovals` 混进 `override` 误拉低规则精准率；不同入口（`pre-edit` / `commit-gate` / `CLI`）混用 `skipReasons` 或 `byRule` 归属。
   - 历史事故：`9055d35`、`ffa6379`、`2c5ae8a`、`01f5b6a`。
   - 核查：改 `src/telemetry/**`、`src/core.mjs` 或 `src/arch/boundaries.mjs` 时，确认 `readOnly` / `isHook` 零副作用落盘，且评分卡与 `stats.mjs` 对同一事件口径一致。
