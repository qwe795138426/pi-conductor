# TODO 4 续作任务书（Paseo 集成、文档、最终验证）

前一个 goal 已完成 TODO 1–3，改动已存在于工作区（未提交）：
- 104 tests passing / typecheck passing
- 模型路由、session/能力授权、config、goal、team/worktree/merge/steering 已加固
- Paseo 相关部分已做：`PASEO_AGENT_CWD` 配置路径、linked worktree 测试、config trust fail-closed、RPC/headless 加载测试、tool signal 传递
- **未完成**：TODO 4 在开始时被外层 signal 中止（运行超时），请只做 TODO 4 剩余部分，不要重做 TODO 1–3。

## 必做剩余项

1. **工具进度与取消（Paseo 关键）**
   - `conductor_goal` 与 `conductor_team` 的 `execute(..., signal, onUpdate, ctx)` 目前接收了 `onUpdate` 但未使用（参数名 `_onUpdate`）。请把引擎的 progress 事件接到 `onUpdate`（Pi 工具部分进度输出），并确保 `signal` 取消可传入 goal/team engine；检查 `orchestrator.runGoal/runTeam` 是否支持 `onProgress`/`signal`，如缺则补齐并测试。
   - 进度输出应精简、限频，不泄露敏感信息，headless/Paseo 下也安全。

2. **Paseo 模拟测试**
   - 增加测试模拟：无 `ctx.ui`、无 TTY、`mode: "rpc"`/headless、设置 `PASEO_AGENT_ID/PASEO_WORKSPACE_ID/PASEO_AGENT_CWD/PI_SESSION_FILE`、linked worktree cwd、含空格/中文路径。
   - 覆盖：extension 加载注册工具/虚拟模型不报错、`conductor_goal`/`conductor_team` 接受 signal 与 onUpdate、取消/进度路径、config trust、用户配置稳定。
   - 最小 goal/team 流程（可用 fake sessions/测试 helper）在无 UI 环境下跑通。

3. **文档与元数据核对**
   - 核对 README、SPEC、examples/pi-conductor.json、package.json 与实际实现一致；补充 Paseo 用法/限制/进度与取消说明、已知限制。
   - 检查 `npm pack` / package metadata（如可执行）；检查 strict TS、死 import/TODO/FIXME。

4. **最终验证与交付报告**
   - 运行 `npm run typecheck`、`npm test`、headless `pi -e`/RPC smoke（现有 extension test）。
   - 确认没有修改 `~/.pi/agent` 已装包或 settings。
   - 写 `FINAL_QA_REPORT.md`（仓库内）：按 QA_BRIEF 1–9 给出审查结论、发现缺陷（严重级/根因/修复/回归测试）、验证命令与结果、已知限制。
   - 提交所有修改（注意：worker 的 cwd 可能不是仓库根，git 命令必须显式 `git -C /home/fyn/项目/pi-conductor ...` 或在仓库目录执行）。提交信息用 `fix:` / `test:` / `docs:`。

## 约束

- 只改 `/home/fyn/项目/pi-conductor`。
- 不按 cost 选模型（不要引入任何 cost 排序）。
- 不新增不必要依赖。
- 全部测试和 typecheck 必须通过。
