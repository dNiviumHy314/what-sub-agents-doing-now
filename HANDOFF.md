# HANDOFF · what-sub-agents-doing-now fork

> 2026-12-18 · deepseek-v4.1-flash-1214 · 给下一次接手这个 fork 的 AI / 会话
>
> 上游：[REALOIYO/what-sub-agents-doing-now](https://github.com/REALOIYO/what-sub-agents-doing-now)（MIT，DSH 子代理进度插件）
> 我们的 fork：[dNiviumHy314/what-sub-agents-doing-now](https://github.com/dNiviumHy314/what-sub-agents-doing-now)（公开，用户决定保留公开）
> 内部交接文件；本仓库当前是公开的，请勿把个人路径/内部信息继续扩散到其他公开材料。
> 本地：`D:\Coding\Projects\Fix\what-sub-agents-doing-now`，工作分支 `dsh-0.3.0-fix`

## 当前状态（先看这里）

- 已安装到本机 DSH Desktop profile：`C:\Users\Administrator\.dsh\profiles\desktop\node_modules\what-sub-agents-doing-now`，工具名 `what_subagents_are_doing`，**重启 DSH 后已实测生效**（主进程 21:55:38 启动，21:56 起用探针子代理验证）。
- profile `package.json` 写的是 `link:D:/Coding/Projects/Fix/what-sub-agents-doing-now`，但**实际 `node_modules` 里是拷贝而不是符号链接/硬链接**：改完仓库文件后必须手动同步 `lib\*.js`、`docs/README/CHANGELOG/package.json` 到安装目录，否则不生效；改完还需完整重启 DSH Desktop（不是刷新页面，也不热更新）。
- 工作区干净：`dsh-0.3.0-fix` 与 `origin/dsh-0.3.0-fix` 同步；功能提交是 `90cccf1`，其后只有交接文档提交（确切 HEAD 以 `git log --oneline -1` 为准，文档不写自身哈希以免循环）。`main` 只指向上游 `d2a2d36`，不要直接提交到 `main`（会与上游分叉）。
- 远端：
  - `origin` → `https://github.com/dNiviumHy314/what-sub-agents-doing-now.git`（我们的公开 fork）
  - `upstream` → `https://github.com/REALOIYO/what-sub-agents-doing-now.git`（只 fetch；push URL 已改为 `DISABLED_DO_NOT_PUSH_TO_UPSTREAM`，防误推原作者）
- 此前短暂建过的私有副本仓库 `what-sub-agents-doing-now-private` 已按用户要求删除（它无独有提交）。**不要再把公开 fork 尝试改私有**：GitHub 对公开 fork 返回 `422 Public forks can't be made private`。
- `.installed-backup-6a4040a/` 是同步到安装目录前的旧插件副本，已加到 `.git/info/exclude`，不提交。

## 提交历史（分支 dsh-0.3.0-fix）

| 提交 | 内容 | 作者/说明 |
|---|---|---|
| `d2a2d36` | 上游 v0.2.3 | 原作者 REALOIYO |
| `6a4040a` | `fix(dsh-0.3)`：适配 DSH 0.3 `sessionProjections.register()` 返回 `Promise<ProjectionHandle>`，改用 `handle.stateOf`，保留旧回退；新增 `recentTools`（最近工具调用摘要）与 `test/dsh030-and-tools.test.mjs` | 用户与另一个 AI 做的改动，本轮由我们整理提交 |
| `90cccf1` | `feat(fork)`：噪音治理、全量脱敏、观测范围扩展到思考链 / 完整入参 / 工具输出 | 本轮 deepseek-v4.1-flash-1214（Codex 桌面会话） |
| 本次交接文档提交 | `docs`: 本 HANDOFF.md | 本轮 deepseek-v4.1-flash-1214 |

## `90cccf1` 改了什么

- 默认 `detail: 'full'`：每个子代理返回 `thinking`（投影 `reasoning`，思考链条目）、`recentTools[].arguments`（完整工具入参）、`toolResults`（工具输出/错误，`isError`+`callId` 关联）、旁白、收尾语。`detail: 'compact'` 保留上游轻量形态（仅状态、5 条摘要、旁白）。
- 默认 `includeSettled: false`：只列仍在内存里的子代理（有投影=活跃/驻留；无投影但 agent running 也算）；已结算卸载的历史子代理默认隐藏，`includeSettled: true` 回看。`possibly-stuck` 的驻留会话仍会显示（不会被误隐藏）。
- 入库前统一 `redactText()`：`password/secret/token/api_key/authorization/...` 的 key=value、`Bearer/Basic` 凭据、`ghp_/github_pat_/sk-/xox*/AKIA/AIza` 令牌、JWT、PEM 私钥整段 → `[REDACTED]` / `[REDACTED_TOKEN]` 等；旁白、思考、入参、输出、收尾语都过这一层。
- 上限：思考链最近 40 条、工具输出最近 40 条、工具调用 40 条；单条思考/入参/输出 4000 字符（`…` 截断），旁白仍 200 字 × 200 条；`STATE_VERSION` 5。
- 新增 `test/expand-v5.test.mjs`（17 项）；更新 `test/dsh030-and-tools.test.mjs`（8 项）、`test/schema.dsh.mjs`、`test/integration.dsh.mjs`。README/CHANGELOG/package.json（version `0.3.0-fork.1`）同步更新。

## 验证记录（2026-12-18 晚）

- 单测：`node test/projection.test.mjs` 59 通过；`node test/dsh030-and-tools.test.mjs` 8 通过；`node test/expand-v5.test.mjs` 17 通过。
- DSH 真实 schema/校验器（Electron-as-Node）：
  `$env:ELECTRON_RUN_AS_NODE='1'; & 'D:\DSHDesktop\DeepSeek Harness.exe' test\schema.dsh.mjs D:\DSHDesktop <repo>` → 总体 ALL OK；
  同样方式 `test\integration.dsh.mjs` → 总体 ALL OK。
- 真实数据回放：把旧探针子代理的 43 个真实事件喂给新投影：`steps=9, narration=4, reasoning=3条/2365字符, recentTools=9（全部带入参/callId）, toolResults=9`；`full` 渲染 8187 字符，`compact` 不含 reasoning/toolResults/入参。
- **重启后实跑**（新 DSH 主进程 21:55:38）：`cordis_inspect` 工具清单已见新描述/新参数；起 `postrestart-probe` 只读探针（`29453016-…`）：
  - 运行中 `what_subagents_are_doing` 实时看到 `[running]`、步数、`thinking (… entries)`（含原始推理片段）、`recent tools` 带完整 `args`、`tool outputs`（含 `read` 的 AGENTS.md 首行）、旁白与 `(+2 since you last looked)` 增量；
  - 用假密码/假 token/假 key 测试：上级视角下入参、工具输出、收尾语中均变为 `[REDACTED]` / `[REDACTED_TOKEN]`，`RESULT_OK`、`ordinary_line`、`FINAL_CHECK_OK` 原样保留；
  - 探针结束后默认调用返回 `(no subagents)`；`includeSettled: true` 时 4 个已结束子代理全部列出并带 closing message。

## 已知边界 / 不要踩的坑

1. **脱敏只作用于“回传给父代理的投影”**，不会拦截/修改子代理自己上下文里通过原生工具看到的输出。探针子代理自述“它自己看到的输出未脱敏”是预期行为，不是 bug。
2. 脱敏是正则模式匹配，不是 DLP；不要喂真实凭据去做测试，也不要宣称能识别自由文本里的任意秘密。敏感任务可用 `detail: 'compact'`。
3. `detail: 'full'` 输出较大：长任务每步思考可达数千到 5 万字符（本轮前三个子代理分别 28万/31万/41万字符 reasoning），请按需 `limit` 调用，不要循环轮询。投影只存最后 40 条×4000 字符，历史完整日志不在插件里。
4. `reasoning` 在 `compact` 下仍不返回；`image` block 始终跳过；终止原因仍不提供。
5. `isActive` 对“会话仍在内存但长时间无活动”的会话视为活跃（包括 `possibly-stuck`）；只有卸载/不在 agents 的才默认隐藏。若要更严格的“最近 N 秒内有活动才算活跃”，属于后续可选改动，需要同步改测试。
6. 子代理结束后的收尾语来自父会话投影中缓存的结算事件；插件重启前已结束的子代理只会显示为 `(no subagents)`（默认）或仅有 unloaded 说明。
7. 编辑仓库后别忘：同步安装目录 + 重启 DSH。同步命令（PowerShell）：
   ```powershell
   $repo='D:\Coding\Projects\Fix\what-sub-agents-doing-now'
   $nm=Join-Path $env:USERPROFILE '.dsh\profiles\desktop\node_modules\what-sub-agents-doing-now'
   Copy-Item "$repo\lib\*" "$nm\lib\" -Force
   foreach($f in 'package.json','README.md','CHANGELOG.md'){ Copy-Item "$repo\$f" "$nm\$f" -Force }
   ```
   注意 `lib\*.js` 有新增/删除文件时请整目录核对，不要只拷固定清单。

## 建议的下一步（由用户定优先级）

- 真实验证更复杂的 `subagent_fork`、多级嵌套 `scope: 'descendants'`、长任务截断提示是否好用；本轮只实跑了 `subagent` 单层。
- 如觉得 `thinking` 太吵：可在 full 下再加一个 `includeReasoning`/`includeToolOutputs` 开关，或让 `limit` 分别控制三类条目（当前三者共用一个 `limit`）。
- 考虑把 `isActive` 改成“近 N 秒有事件”并补测试；目前默认隐藏已卸载即可消除历史噪音。
- 等用户确认插件稳定后，再决定是否向上游发 PR（**未经明确授权不要 push upstream / 提 PR**）。当前 fork 是公开的，提交前别把个人路径/内部信息写进去（本文件原本是内部交接，若不该公开可移到 workspace 私有侧或改写为通用说明）。

## 交接时的外部状态

- DSH Desktop 版本 `0.3.0-rc.4`，本轮重启后 Web GUI `http://127.0.0.1:13690`（重启前的旧地址会变，以会话环境为准）。
- 相关全局文件：`C:\Users\Administrator\.dsh\scripts\peek_subagents.py`（只读巡检脚本，另一 AI 提供）、`C:\Users\Administrator\.dsh\AGENTS.md`（含“子代理巡检与止损”规则；备份 `AGENTS.md.bak-20261218`）。
- 本机 AL＆Cars 工作区与插件无代码依赖；本 fork 只增删了自身仓库与 profile 安装目录。
