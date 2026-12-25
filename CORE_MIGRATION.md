# 0.2 编排内核迁移账本

基线 `68080f6`，保留公开命令、用户配置、原检查点和现有安装。此文档记录迁移边界，不是发布声明。

## P0：基线检查

| 入口 | 基线行为与缺口 | 迁移验收 |
|---|---|---|
| `orchestrator/orchestrator.ts` | 7 处手写资源池选择，3 份 session options；内置角色表还在 config 与 orchestrator/types 各维护一次 | 一个角色表，统一资源、授权和运行时接线，自定义 runner 不绕过名额 |
| `goal/engine.ts` | planner 按异常类型重试，`goal/planner.ts` 丢结构化错误；worker 按失败次数，不总是检查 retry.enabled 和副作用 | 区分业务返工与通道重放；显式禁用、额度、取消、时限有测试 |
| `team/engine.ts` | worker 只轮换三种错误；与 Goal 分别实现超时、计费 | 共享故障决策；不重放有副作用的失败会话 |
| `goal/review-retry.ts` | 三个评审入口共用重试，但是策略、延迟归属于 reviewer | 策略下移，评审层只解析决定、扣回合并通知 |
| `team/session-runners.ts`, `team/merge.ts` | arbiter 丢失败元数据，未反馈健康；缺少明确成功状态也可进入 resolved；超时 race 不取消执行 | 非 done 不准提交；仅明确未调用工具可重试；取消传到底层 |
| `model-router.ts` | 虚拟模型属于宿主流式 API；请求与工具会话语义不同 | 一旦发出可见内容不重放，不能把流当作无副作用 runner |
| DAG / checkout | Goal 共享工作区受限并行，Team 独立工作树；两套 ready 循环 | 共用就绪判定，区分完成与发布；保留分支、审批和恢复边界 |
| 跨进程 | 旧版只有 Linux `flock`/Unix socket；非 Linux 退化为进程内 | Linux 保留 `flock`/Unix socket；macOS/Windows 使用原子锁目录、心跳和回环 TCP 控制；已用强制 portable/TCP 后端回归 |

## 0.2.0 交付边界

- P1–P2：角色注册、尝试租约、故障分类和重放策略在 src/core 中。业务返工、Git 集成与最终目标判断仍由领域适配器处理。虚拟模型流沿用宿主语义，不由通用尝试循环重播。
- P3–P5：共用 frontier、dispatch、published、withDeadline 和工作区身份。Team 的集成阶段区分评审通过与实际发布；Goal 与 Team 保留不同的证据结构。恢复限制见 README，不能将运行中每次进度写入视作可恢复点。
- P6：同一用户和 agentDir 的独立进程共享角色名额、轮候、来源流名额和运行控制。Linux 使用 `flock` 与 Unix socket；macOS/Windows 使用原子锁目录、心跳和回环 TCP 端点。0.4 开始由原控制端点转发显式互联的在线 worker 备忘录；仅宿主写本运行审计信箱。来源窗口、动态退避和 RPM 也在相同 agentDir 的新进程间共享，旧进程不会参与这些新增机制。
- 0.4 迁移：原检查点格式保留，新增反馈指纹与依赖证据均为可选字段；恢复快照排除更精确，旧摘要不匹配时拒绝自动恢复。retention 由删除改为保守同根隔离，默认仍关闭。升级或回退前让运行自然结束，不在新旧进程间共写同一检查点。回退基线 v0.2.6，回退前先关闭 retention。
- P7–P8：先运行 npm run check，再重复 tests/control.test.ts、tests/resources.test.ts、tests/checkout-lock.test.ts 检查竞争与退出恢复。用 npm_config_offline=true npm run check:install 复核独立包和 Pi RPC。0.2.3–0.2.5 发布包含跨平台资源调度、清理/checkout 锁、TCP 控制、符号链接根目录修复、扫描心跳刷新和可选旧已完成运行 retention；回退基线为 0.2.0 的 821ba98，先隔离任务目录，不跨版本双写。

## 自定义 runner 迁移

可写 Goal worker 与 Team worker、arbiter 一样，只有能证明失败发生在任何工具执行前时才报告 `beforeTools:true`。如自定义执行器会直接写入或调用外部服务，已有副作用或无法确定时必须省略或设为 false。对没有标准错误码的可恢复故障，另传 `retryable:true`。该字段不能覆盖副作用保护。评审退回后按要求返工不是通道重试。旧测试的无副作用模拟器按新契约声明；另有未声明和明确发生副作用的反例。

## 不变量

- 前端描述任务；内核决定资源池与安全恢复；适配器负责解析协议、写检查点及领域验收。每次重试重新租用资源，等待期间不占会话名额。
- 角色授权不能因失败扩大。工具调用后的写入失败与业务拒绝都不是可自由重放的请求。超时、拒绝、空结果不能升级为成功。
- 不按价格选择模型。新角色必须明确声明执行阶段、资源池、强制只读与重放策略。
- 仅在临时仓库、离线 SDK 或隔离副本验证；发布前核对安装、回滚和多进程行为。原版与新分支不能共用生产任务做双写实验。
