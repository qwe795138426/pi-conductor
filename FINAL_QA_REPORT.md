# pi-conductor Final QA Report

审查范围：`/home/fyn/项目/pi-conductor`，依据 `QA_BRIEF.md` 第 1–9 节与 `TODO4_BRIEF.md`。工作区之外（包括 `~/.pi/agent` 已安装包和 `settings.json`）未做修改。

## 最终验证摘要

| 检查 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过（`tsc --noEmit`，`strict: true`） |
| `npm test` | 通过：118 passed / 0 failed |
| 聚焦 Paseo/headless 测试 | `node --test tests/paseo.test.ts tests/config.test.ts tests/session.test.ts tests/team-worktree.test.ts tests/extension.test.ts`：39 passed / 0 failed |
| Headless `pi --offline -e ... --list-models` | 通过，注册 `conductor/auto`、角色虚拟模型 |
| Headless/RPC `pi --offline -e ... --mode rpc` | 通过，`get_commands` 返回 `/conductor` |
| `npm pack --dry-run` | 通过，包含 `src/`、`examples/`、`README.md`、`SPEC.md`、`package.json`（见下方记录） |
| 外部修改检查 | 仅修改 `/home/fyn/项目/pi-conductor`；未改 `~/.pi/agent` |

## 1. 模型路由（src/model-router.ts）

**结论：通过。** 路由排序/过滤路径不使用 `cost`/`price` 字段；唯一出现位置是 usage 注释和回归测试中的假 price 数据。层级分类、模型偏好/优先级/可用性/可靠性排序、thinking clamp、sticky、rotation、escalation、虚拟模型 `conductor/*` 均有测试覆盖。

| 严重级 | 缺陷与根因 | 修复 | 回归测试 |
| --- | --- | --- | --- |
| 中 | Pi 1.10 虚拟模型 route 请求把物理模型放在 `previous.model` / `failed.model`，旧代码只读扁平 `provider/id`，导致 continuation/retry 丢失前一个/失败模型信息 | `extractRouteModelRef()` 兼容嵌套与旧扁平格式，并更新 `VirtualModelRefLike` 类型 | `virtual model definitions expose conductor/auto and role aliases with sticky and retry escalation` |
| 中 | `registry.find/getModel` 可能仍返回已不可用模型，sticky/continuation 会复用不可用模型 | 增加 `isModelUsable()`，结合 `getAvailable()`/健康状态过滤 | `sticky sessions leave a model that is no longer available even if find() still returns it`；`virtual continuation ignores an unavailable previous model and falls back to live registry` |
| 中 | `rotationReason: "explicit"` 未进入 rotation-only 分支，显式轮换可能仍保持原模型 | 将 explicit rotation 纳入 rotation 条件并记录 `explicit_rotation` signal | `explicit rotation reason rotates a sticky session within its tier` |
| 中 | retry 升级到更高 tier 但该 tier 无可用模型时直接抛错，未回退到当前 tier 轮换 | 捕获升级解析失败并回退到原 tier 内轮换 | `virtual retry falls back to rotating in the current tier when no higher tier is eligible` |
| 低 | 模型显式声明了无法识别的 thinking levels 时可能返回空支持列表 | 无有效 level 时 fail-safe 到 `["off"]` | `thinking defaults to max for fast and medium for strong, clamped to model support` |
| 中 | 虚拟模型 retry 升级时 `baseTier` 记录错误（写成升级后的 tier） | 使用 previous tier 作为 `baseTier` | 同上虚拟模型 retry 测试 |

已知限制：真实 provider 模型目录与凭据未在自动化测试中调用；测试使用 fake registry/fake model。

## 2. 会话与能力授权（src/session.ts）

**结论：通过。** 宿主 `ModelRuntime`/registry/auth 优先复用，legacy AuthStorage/ModelRegistry 与 raw ModelRuntime 路径可用；worker 独立 `SessionManager`/资源加载器/system prompt/cwd/工具白名单；只读强制、递归工具排除、网络/MCP 显式授权、扩展加载、capability 落盘、异常 dispose 均已验证。

| 严重级 | 缺陷与根因 | 修复 | 回归测试 |
| --- | --- | --- | --- |
| 高 | `planner`/`reviewer`/`goal-reviewer` 的 `readOnly` 可被 override 设为 false，且未知写工具名（如 `write_file`、`str_replace_editor`、`run_shell`）未被识别为 mutating，只读角色可能获得写工具 | 对 planner/reviewer/goal-reviewer 强制只读；扩展 mutating tool 集合与名称模式并过滤 | `read-only enforcement strips mutating tools even when configured` |
| 中 | 网络工具识别仅覆盖少数前缀，`url_fetch`、`search_web`、`network_request` 等未过滤 | 扩展网络工具名称模式 | `network and MCP grants are opt-in and recorded in effective capabilities` |
| 中 | 递归编排工具列表缺少 `conductor_status/runs/control` 等；MCP 授权 `mcp__server`/非法字符/`?` 通配符归一化与 Pi 实际命名不一致 | 补齐递归工具集合；按 `mcp__<server>__<tool>` 规则清洗并只支持 `*` | `recursive orchestration, subagent, and goal tools are excluded unless explicitly granted`；`MCP and selected extension grants load the MCP extension and bind extensions; defaults do not` |
| 中 | `modelRegistry` 直接是 raw runtime、或同时传 `modelRegistry`+`authStorage` 时解析路径不完整 | 识别 `getModel`+`streamSimple` raw runtime，保留 host registry+authStorage | `worker session preserves both host modelRegistry and authStorage and accepts raw ModelRuntime` |
| 中 | worker `SettingsManager` 未传 `projectTrusted`，未受信任项目配置可能进入 worker | 默认 `projectTrusted: false`，仅显式 opt-in 时 true | `worker sessions default project trust to false and preserve Paseo paths with spaces and Chinese` |
| 中 | 创建 session 后 capability 写入或 hook 抛错时未 dispose，可能泄漏会话 | setup 失败时调用 `session.dispose()` | `worker session is disposed when post-create capability setup fails` |
| 中 | session runner 不响应 `AbortSignal`，取消要等 prompt timeout | goal/team session runner 监听 abort，立即返回 cancelled 并 dispose | `goal and team session runners abort in-flight prompts on signal and dispose sessions` |

已知限制：`network: false` 是工具/MCP 授权过滤而非 OS 网络沙箱；被授权 `bash` 的角色仍可能通过 shell 联网。

## 3. Goal 模式（src/goal/*）

**结论：通过。** 状态机、任务图校验、独立评审、rework/升级、goal review/replan、预算/超时、pause/resume/cancel/steer、持久化恢复、原子写入、路径安全、progress/取消均已验证。

| 严重级 | 缺陷与根因 | 修复 | 回归测试 |
| --- | --- | --- | --- |
| 高 | reviewer 返回 `pass` 但没有任何通过 criteria 证据时仍可通过 | 归一化 review 时校验 passed criteria，无证据降级为 reject | `reviewer pass without passed criteria evidence is downgraded to reject` |
| 高 | goal-review 声称 `complete` 但存在 blocked/failed 任务时可误判完成 | 检查所有任务 completed，否则降级 blocked 并写入 remainingWork | `goal review cannot mark a goal complete while tasks remain blocked or failed` |
| 高 | targeted replan 的局部任务图会被全图依赖校验拒绝，且旧 blocked/failed 任务会残留阻止完成 | 支持 `knownTaskIds` 局部校验；replan 合并时剔除 blocked/failed 旧任务并重新校验结果图 | `targeted replan accepts partial graphs depending on existing tasks and drops obsolete blocked tasks` |
| 中 | 状态机 `allowedTransitionTypes` 与实际 stop/rework/review 转换不一致，review 阶段不允许 `task_blocked`，部分状态不允许 pause/stop | 统一 active phase 的 pause + global stop transitions 列表 | `allowed transition types match state machine rules for review blocks, stops, and paused states` |
| 中 | `resumeGoal` 对中断/失败任务恢复规则不完整；重复 run 可覆盖已有 state | 恢复 interrupted/failed 任务并跳过 completed；重复 run 显式报错；状态校验补充 phase/status 一致性 | `resumeGoal recovers interrupted tasks, retries incomplete failures, and skips completed tasks`；`goal store rejects unsafe run ids, contains artifacts, and cleans temporary checkpoints` |
| 中 | `runId`/artifact 路径未校验，`../` 或非法 artifact 名可逃逸；临时 checkpoint 失败后残留 `.tmp-*` | 校验 runId；清洗 task/artifact 文件名；原子写使用随机 tmp 并在失败时清理 | 同上 goal store 测试 |
| 低 | `TASK_RESULT` 解析对 markdown/CRLF/大小写/多 block 容错不足 | 使用正则扫描最后一个 block 并容错格式 | `TASK_RESULT parsing tolerates case, markdown formatting, CRLF, and multiple blocks` |
| 中 | `AbortSignal` 仅在阶段之间检查，in-flight runner 取消不及时；缺少 progress 回调 | 增加 abort race、状态复位、progress 事件与安全 bounded 输出 | `signal cancellation during an in-flight goal worker returns promptly and persists cancelled state`；`goal progress updates are bounded, omit sensitive content, and survive callback errors` |

已知限制：默认 session runner 已支持 abort；自定义 runner 若忽略 signal，engine 会返回 cancelled 但无法强制终止其后台 promise。

## 4. Team 模式（src/team/*）

**结论：通过。** 依赖 wave、并发上限、worktree 创建/清理、lease、路径/ref 安全、linked worktree、合并管线（ff/disjoint/regenerate/arbiter/escalation）、steering、共享 repo 串行化、progress/取消均已验证。

| 严重级 | 缺陷与根因 | 修复 | 回归测试 |
| --- | --- | --- | --- |
| 高 | 合并冲突升级后可能残留冲突标记、MERGE_HEAD 或部分 staged 修改，repo 不干净 | 升级前/失败路径 `reset --hard HEAD`，检测冲突标记与 unmerged files，验证 human escalation 真正解决后才 commit | `unresolved semantic merges escalate to a human and leave the repo clean`；`human escalation leaving conflict markers is rejected and rolled back cleanly`；`arbiter leaving conflict markers is treated as unresolved and escalated` |
| 高 | `worktrees: false` 并发 run 共享 repo 根目录可交错写文件 | 进程内按 repoRoot 串行化整次 run | `runTeam without worktrees serializes writers in the shared repo root`；`concurrent worktrees=false runs serialize writes to the shared repository` |
| 高 | wave 中取消时仍继续 merge/未清理 worktree；取消状态未写回 task/wave | 在 worker 返回后和 wave 结束后检查取消，跳过 merge、标记 blocked/failed、清理 worktree/branch | `runTeam cancellation during a wave skips merging and cleans worktrees`；`signal cancellation during an in-flight team worker returns promptly and cleans worktrees` |
| 中 | baseRef 在 `worktrees: false` 时校验缺失，错误 base ref 可能不被拒绝 | 两种模式统一解析并校验 baseRef | `runTeam rejects an invalid base ref in shared-repository mode` |
| 中 | gate 抛错时 finally 未清理 worktree/分支 | 统一 cleanup 跟踪并在 finally 兜底清理 | `runTeam cleans up worktrees when a gate throws unexpectedly` |
| 中 | 生成文件再生成时任务列表遗漏当前任务 | regenerate 请求加入当前 task branch/generatedFiles | `overlapping generated files are regenerated instead of semantically merged` |
| 中 | worktree root 未按 runId 隔离，Unicode/空格 taskId 分支可能碰撞；ref 未拒绝 `-`/非法字符 | `worktreeRoot/<runId>`；branch 安全清洗 + 短哈希；validate ref/path；清理拒绝 symlink/越界 | `WorktreeManager isolates concurrent runs and sanitized unicode task names`；`WorktreeManager works from a linked Paseo worktree without disturbing the parent worktree`；`createWorktree validates base refs and branch names` |
| 中 | steering `wave:0abc` 等非法目标未拒绝 | 严格解析 wave 目标为整数 | `SteeringMailbox targets tasks/waves/broadcast and records delivery events` |
| 中 | team 缺少 progress 回调/取消传播 | engine 事件转安全 progress；worker/abort race；session runner abort | `team progress updates are bounded, omit sensitive content, and survive callback errors`；`signal cancellation during an in-flight team worker returns promptly and cleans worktrees` |

已知限制：Team 模式要求 git 仓库；`worktrees: false` 跨进程写同一 checkout 仍需外部协调；默认 session arbiter 的真实模型路径未在自动化中实时测试。

## 5. Orchestrator、可观测与 TUI（src/orchestrator/*, src/tui.ts）

**结论：通过。** 角色策略、gates、handoff、usage ledger、routing log、run metadata、活跃 run 控制、progress 事件、widget/dashboard headless 降级均已验证。

| 严重级 | 缺陷与根因 | 修复 | 回归测试 |
| --- | --- | --- | --- |
| 中 | Orchestrator 的 cwd 固定在 `process.cwd()`，Paseo `ctx.cwd`/`PASEO_AGENT_CWD` 下 run 列表/相对 routing log 找不到正确目录 | 构造时支持 `PASEO_AGENT_CWD`；新增 `setCwd()`；extension `session_start` 同步 cwd | `Paseo headless extension load honors env cwd, config trust, and stable user config without UI`；`Paseo minimal goal/team flows run without UI from a linked worktree with spaces and Chinese paths` |
| 中 | 长任务工具无 `onUpdate` 进度、orchestrator 无 progress 事件，取消不能传到引擎 | `RunProgressUpdate` + engine `onProgress` + orchestrator `run_progress` + tool 节流 reporter + signal 透传 | `Orchestrator forwards progress events and signal cancellation cleans up active runs`；`Orchestrator forwards team progress updates to callers and events`；`conductor_goal and conductor_team tools wire throttled progress and signal cancellation without ctx.ui` |
| 中 | 审批 gate 在无 UI 时缺少明确安全行为 | 无 `ctx.ui.confirm` 且未 autoApprove 时返回 denied 并阻塞 | `approval gate denial blocks goal execution before any worker runs`；`team before_merge gate denial leaves the repo unchanged and cleans worktrees` |
| 低 | routing log 读取容错/路径解析在 Paseo 相对路径下不完整 | 相对 routingLogPath 按 `ctx.cwd`/`PASEO_AGENT_CWD` 解析；共享日志追加式写入；run 级 routing.jsonl 独立 | `observability resolves routing logs, reads entries, and lists runs`；`concurrent Paseo agents isolate run ids, artifacts, routing logs, and worktree roots` |

已知限制：TUI widget/dashboard 在无 UI/RPC 下不渲染交互界面，但核心命令/工具/状态快照可用。

## 6. 配置（src/config.ts, examples/pi-conductor.json）

**结论：通过。** 默认值、深度合并、未知键/类型校验、项目信任 fail-closed、损坏项目配置回退用户配置、Paseo cwd/agentDir、空格/中文路径、NUL 路径拒绝、BOM JSON 均验证。

| 严重级 | 缺陷与根因 | 修复 | 回归测试 |
| --- | --- | --- | --- |
| 高 | `projectTrusted` 默认按 true 处理，未确认信任也会读取项目配置 | 默认 fail-closed，仅 `projectTrusted === true` 读取项目配置 | `project config is fail-closed unless explicitly trusted and user config still loads` |
| 高 | 受信任项目配置损坏时整个加载失败，连有效用户级配置也丢失 | extension `safeLoadConfig` 捕获后跳过项目配置回退用户配置并提示警告 | `session_start fails closed on project trust and keeps user config when trusted project config is invalid` |
| 中 | `resolveProjectConfigPath` 未尊重 `PASEO_AGENT_CWD`；路径字段允许 NUL；UTF-8 BOM JSON 解析失败 | 增加 Paseo cwd fallback、路径 NUL 校验、BOM 剥离 | `config paths honor Paseo cwd, agent dir, spaces, and Chinese characters`；`config path validation rejects NUL characters and BOM JSON is accepted` |
| 低 | 示例配置与 README 配置片段存在字段差异 | 对齐 README/SPEC/示例配置，示例继续通过 loader 校验 | `example config validates through the loader`；`orchestrator config defaults, validation, and example config` |

## 7. 文档一致性（README.md / SPEC.md / FINAL_QA_REPORT.md）

**结论：已对齐。** README/SPEC 已补充/更新：

- Paseo/headless/RPC 使用方式、cwd 优先级、linked worktree、`PI_SESSION_FILE` 不写入、并发 agent 隔离；
- `conductor_goal`/`conductor_team` 的 `onUpdate` 节流进度与 `signal` 取消语义及已知限制；
- config trust fail-closed、用户配置稳定性、相对 routing log 路径解析；
- 新增 `src/progress.ts`、`tests/progress.test.ts`、`tests/paseo.test.ts` 目录/测试覆盖说明；
- README 配置片段与 `examples/pi-conductor.json` 对齐。

发现缺陷：文档原先未描述进度/取消、Paseo cwd/config trust 细节和新增测试；已在本报告同一轮修复，无代码行为缺口。

## 8. 工程质量

**结论：通过。**

- `tsconfig.json` 开启 `strict: true`、NodeNext module resolution、`noEmit`，typecheck 通过。
- `src/` 与 `tests/` 无遗留 `TODO`/`FIXME`/`XXX`/`HACK`（仅 goal artifact 文件名 `TODO.md` 属正常产物命名）。
- 无 cost-based 模型选择代码；`cost`/`price` 仅出现在测试假数据、注释与“不得泄露 pricing”的回归测试中。
- 未新增依赖；`package.json` 仅保留 Pi peerDependencies 与 TypeScript/@types/node devDependencies。
- `package.json` 的 `files`、`exports`、`pi.extensions`、`scripts` 与实际入口一致；`npm pack --dry-run` 包含预期文件（README、SPEC、src、examples、package.json）。
- 测试非“假绿”抽查：
  - 模型价格测试构造真实高/低价模型并验证排序不受价格影响，同时断言 routing decision 序列化不含 price；
  - Paseo 测试通过真实 Orchestrator + goal/team engine（仅 fake runner）在 linked worktree 中运行并检查真实文件、worktree 清理、git 分支/状态；
  - 取消测试使用永不 resolve 的 worker 并断言 abort 在 task timeout 前返回且清理 worktree。

已知限制：测试环境没有真实远端模型/凭据，因此未做真实 LLM 调用；`pi` CLI headless/RPC smoke 在未安装 `pi` 的环境中会跳过。

## 9. Paseo 兼容性

**结论：通过（headless/RPC、linked worktree、路径、config trust、进度/取消、并发隔离均有自动化覆盖）。**

| 严重级 | 缺陷与根因 | 修复 | 回归测试 |
| --- | --- | --- | --- |
| 高 | 扩展初始与 `session_start` cwd 使用 `process.cwd()`，忽略 `ctx.cwd`/`PASEO_AGENT_CWD`；orchestrator 不随 session cwd 更新 | 统一 `ctx.cwd > PASEO_AGENT_CWD > process.cwd()`；orchestrator 构造 fallback + `setCwd()` | `Paseo headless extension load honors env cwd, config trust, and stable user config without UI` |
| 高 | 无 `ctx.ui` 时命令/工具可能报错或长任务无进度/不可取消 | UI 访问全部 optional；tool `onUpdate` 节流 progress；`signal` 贯穿 orchestrator/engine/session runner | `conductor_goal and conductor_team tools wire throttled progress and signal cancellation without ctx.ui`；`Paseo minimal goal/team flows run without UI from a linked worktree with spaces and Chinese paths` |
| 高 | linked worktree 中创建/清理子 worktree 可能破坏父 worktree；并发 run 共享 worktree root | `worktreeRoot/<runId>` 隔离；从 linked worktree 创建子 worktree，清理只删自身；测试验证父 worktree 保留 | `WorktreeManager works from a linked Paseo worktree without disturbing the parent worktree`；`concurrent Paseo agents isolate run ids, artifacts, routing logs, and worktree roots` |
| 中 | `PASEO_AGENT_ID`/`WORKSPACE_ID`/`PI_SESSION_FILE` 等环境下 host session 文件或 env 可能被改写 | 扩展不写 host session/settings；测试断言 `PI_SESSION_FILE` 内容与 env 值保持不变 | 同上 Paseo headless 测试 |
| 中 | 并发 agent 的 runId/artifact/routing log/worktree 可能覆盖 | goal/team runId 随机后缀增强；artifact/worktree 按 runId 隔离；共享 routing log 追加式 + per-run routing.jsonl | `concurrent Paseo agents isolate run ids, artifacts, routing logs, and worktree roots` |

已知限制：

- 同一 checkout 上多个进程且 `worktrees: false` 时仍需外部 git 协调。
- 无 UI 且 gate 必需、`autoApprove: false` 时按设计安全阻塞。
- 自定义 runner 若不响应 `AbortSignal`，无法强制终止后台工作。
- Paseo 启动的 host session 文件不由本扩展管理或修改；worker 默认内存会话，除非配置 `persistSessions`。
