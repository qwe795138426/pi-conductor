# pi-conductor 自审与交付验证

## 适用范围

本轮验证支持在 Linux、Pi 1.10.0、Node 26.15.1 环境使用 Goal 和隔离工作树的 Team。Paseo 的证据包括无界面宿主模拟、独立 Pi RPC 进程和真实模型审查。尚未覆盖所有 Paseo 客户端版本、生产 MCP 服务或非 Linux 平台。

## 证据

| 验证 | 结果 |
|---|---|
| 真实模型 Goal `goal-20261219200042-1b6d91b83e7d` | 11 项专项审查均通过任务评审。审查期间源码变更，旧报告含已修复的问题，最终目标判为 `unmet`。 |
| 冻结快照 `goal-20261219235004-61dfd4e6fe13` | 基于 178 项测试版本复核前一份报告，独立评审与最终目标验收均通过，校验清单一致。 |
| 真实模型 Team `team-20261219235556-b28464f0e211` | 并行只读复核。审批任务通过。MCP 任务遇到 403 额度耗尽，整次运行失败。 |
| 真实模型 Team `team-20261219235833-2b0976a34a14` | 增加只读额度轮换后单独重跑 MCP 审查，独立评审通过。此次未再触发 403，轮换路径由自动化测试覆盖。 |
| 最终 `npm run check` | TypeScript 通过，180 项测试通过，无失败、跳过或取消。 |
| `npm run check:install` | 在临时目录打包并独立安装，加载 8 个虚拟模型。独立 Pi RPC 进程经本地模拟服务完成 Goal、实际文件写入、评审和验收。 |

最终源码、测试、脚本、包描述和 README 的清单摘要为 `f4079c82a7bece9bfcf1743f927839c61d82aa4548bfbe42810e89508b635500`。在仓库根目录可用以下命令复核。

```bash
git ls-files -- src tests scripts package.json README.md | LC_ALL=C sort | xargs sha256sum | sha256sum
npm run check
npm run check:install
```

## 关键回归与操作建议

- `tests/goal.test.ts` 覆盖失败输出误判、波次预算和中断恢复。恢复评审会校验已有 worker 产物。`resume` 用于暂停的 Goal，`continue` 可继续未完成的 Goal。取消后需显式指定运行 ID。
- `tests/offline-sdk.test.ts` 使用真实 Pi SDK 与模拟模型检验求助、定向回复、Team 评审拒绝和通过、单回合工具循环中断。该用例也检查拒绝后主分支未收到文件。真实模型 Team 本轮只执行只读任务。
- `tests/team-waves.test.ts` 和 `tests/team-merge.test.ts` 覆盖并发异常、文件范围、合并期间用户写入和产物保留。保留 `worktrees=true`，为写入任务填写非空的 `predictedFiles`。留空时自动提交覆盖整个任务工作树。失败后检查运行目录 `events.jsonl` 中的 `worktree_retained` 和 `branch_retained`，人工取回成果后再清理。共享目录模式不提供写入回滚。
- `tests/local-tools.test.ts` 使用本地 stdio MCP 与回环 HTTP。可信原项目的禁用规则优先于临时工作树配置。SDK 调用方需正确绑定可信根目录。工具授权不能替代操作系统隔离，授予 shell 或扩展权限前需明确其访问范围。
- `tests/orchestrator.test.ts` 覆盖过期审批。默认开启 Team 独立评审，自定义 worker 需提供 reviewer。自定义回调应响应取消信号，插件无法强制终止忽略信号的外部程序。
- `tests/rate-limit.test.ts` 和 `tests/checkout-lock.test.ts` 检查退避、冷却记录和锁。只读 Team 任务在额度耗尽时可按剩余预算轮换。写入任务保留现场，避免自动重放副作用。提供方仍可能因额度、认证或超时而不可用。
- 实时消息总线作用于同一进程。独立进程之间依赖持久化记录在任务边界恢复。Team 尚不支持跨进程重启续跑。非 Linux 环境的并发锁和健康记录未达到本轮 Linux 验证范围。
