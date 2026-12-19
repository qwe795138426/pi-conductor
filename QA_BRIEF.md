# pi-conductor QA Brief（goal 审查与调试任务书）

目标：对 `/home/fyn/项目/pi-conductor` 进行**充分、独立、可验证的审查与调试**，修复发现的真实缺陷，并**保证全部测试、typecheck、headless 加载通过**。只在本仓库内工作，不改 `~/.pi/agent` 下的已装包与用户配置。

## 当前基线（goal 启动前已验证）

- `npm test`：74 passed / 0 failed
- `npm run typecheck`：通过
- headless `pi -e` 加载（`tests/extension.test.ts`）：通过
- git  HEAD：`328ca97`

## 审查范围（逐项给出结论+证据，不泛泛而谈）

### 1. 模型路由（src/model-router.ts）
- 确认**任何路径都不使用 cost/pricing 字段**做排序或过滤；抽查 `model-router.test.ts` 与 `src/` 全部 `cost`/`price` 引用。
- tier 选择、tier 内排序、思考档位默认与 clamp、sticky、旋转、升级、指标记录、决策日志路径安全。
- 无偏好/偏好消失/registry 为空/contextWindow 未知/非 reasoning 模型等边界。
- 虚拟模型定义（`conductor/auto` 与角色别名）的 `route()` 正确性：首次请求、tool 续接、retry、state。

### 2. 会话与能力授权（src/session.ts）
- 共享宿主 ModelRuntime / registry / auth 的解析路径与兜底路径是否正确（含 legacy AuthStorage 分支）。
- 工具白名单、递归工具排除、只读强制、网络/MCP 授权解析（含 `*`、通配符、mcp__ 前缀、非法字符）边界。
- system prompt 注入、extensions 绑定、MCP 扩展加载是否与实际可用工具一致。
- 并发/重复创建、dispose 泄漏、cwd/agentDir 路径处理。

### 3. Goal 模式（src/goal/*）
- 状态机合法转换、plan/replan、wave 计算、eligible/依赖、blocked 级联。
- 独立 review 解析、rework 次数、升级、goal-review 决策、remaining work、预算（turns/waves/time/迭代）与停顿。
- pause/resume/cancel/steer 一致性；checkpoint 落盘原子性（写临时文件再 rename）；run 目录清理。
- 重复运行同一 goal、恢复后任务去重、TASK_RESULT 证据读取与解析容错。

### 4. Team 模式（src/team/*）
- 依赖图分层、并发上限、wave 串并行、worktree 生命周期（创建/租约/清理/失败路径）。
- worktree/分支名/路径安全（遍历、绝对路径、符号链接逃逸、`..`、非法 ref）。
- merge/arbiter：ff、disjoint、生成文件再生成、语义冲突仲裁、冲突标记残留、人工介入、失败回滚后仓库干净。
- steering mailbox 目标解析与投递顺序。共享仓库串行模式（worktrees=false）写入互斥。

### 5. Orchestrator 与可观测（src/orchestrator/*, src/tui.ts）
- gates 强制点是否都生效且不可绕过；handoff 路径与索引；usage 聚合；routing 日志读取；widget/dashboard 渲染在 headless/RPC 下降级。

### 6. 配置（src/config.ts, examples/pi-conductor.json）
- 校验路径信息完整、默认值合理、项目/用户配置优先级与信任门、示例配置与 README 一致、schema 无未知键误杀。

### 7. 文档一致性（README.md / SPEC.md）
- 命令、工具、配置字段、限制说明与实现一致；补全任何缺失或过时描述。

### 8. 工程质量
- 无 `TODO/FIXME` 遗留、无死代码/未导出符号、import 是否全部被使用（至少抽查）、TS 严格模式是否开启、Node builder 约束。
- 测试是否真的覆盖声称的行为（抽查 2–3 个关键测试是否只是"假绿"）。
- `package.json`（files/exports/pi manifest/peerDependencies）与 `tsconfig.json` 正确性；`npm pack` 可打包（如需 tooling）。

## 调试/修复规则

- 先复现、定位根因，再修；每个修复附上对应回归测试。
- 不因"顺手"而扩大范围改无关代码；除非确认缺陷。
- 不新增不必要依赖；优先 Node 内置与现有依赖。
- 修复后必须：`npm run typecheck` + `npm test` 全绿，并运行 headless 加载测试。
- 完成的任务用 git 提交（`feat/fix/test/docs` 前缀均可），最终提交干净可重现。

## 完成标准

- 一切审查结论都有代码/测试/命令证据；
- 无未解释的失败；无未处理的真实缺陷（无法修复的必须记录为已知限制并说明理由）；
- README 更新为最终状态；提交历史清晰；
- 最终报告列出：审查到的缺陷（严重级/根因/修复/回归测试）、验证命令与结果、已知限制。
## 9. Paseo 兼容性（用户实际在 Paseo 中运行 Pi agent）

当前环境由 Paseo 启动（可见 `PASEO_AGENT_ID`、`PASEO_WORKSPACE_ID`、`PASEO_AGENT_CWD`、`PI_SESSION_FILE`、`PI_MODEL` 等变量）。必须验证并修复以下方面：

- **无 TTY / 无交互 UI 模式**：Paseo 下 Pi 不是传统终端 TUI。扩展必须在 `ctx.ui` 缺失、widget 不可用、slash command 不可交互时安全降级；核心能力必须通过 LLM 工具（`conductor_goal` / `conductor_team` / `conductor_status` / `conductor_runs` / `conductor_control`）完整可用。
- **加载方式**：验证 `pi -e /home/fyn/项目/pi-conductor` 以及通过 `~/.pi/agent/settings.json` 的 package 安装在非交互/headless/RPC/print 模式下都能注册工具和虚拟模型，且不依赖 TTY。
- **工作目录与环境变量**：使用 `ctx.cwd` / `PASEO_AGENT_CWD`，不得假设 `/home/fyn` 或仓库根目录；支持 Paseo worktree（git linked worktree）、含空格/中文路径。
- **Git worktree 兼容**：Paseo 自己可能已把 agent 放在 linked worktree 中；`WorktreeManager` 从 linked worktree 创建/清理子 worktree、分支、merge 时必须正确工作，不能破坏 Paseo 管理的 worktree。
- **项目配置信任**：Paseo 下项目配置 `.pi/pi-conductor.json` 的信任判断要安全且可用；至少用户级 `~/.pi/agent/pi-conductor.json` 必须稳定生效。
- **长任务工具与进度/取消**：`conductor_goal` / `conductor_team` 的 tool `execute` 应接入 `signal` 取消和 `onUpdate` 进度回调（如 Pi SDK 支持），避免 Paseo 长任务无进度、不可取消或超时误判。
- **并发/多 agent**：同一仓库可能同时有多个 Paseo agent 运行；run id、artifact 目录、routing log、worktree 根不能互相覆盖或竞争。
- **Paseo 环境 smoke test**：在测试中模拟无 `ctx.ui`、无 TTY、设置 Paseo 环境变量、linked worktree cwd 的加载与最小 goal/team 流程。
