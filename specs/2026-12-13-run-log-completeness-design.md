# 工作流运行日志数据完整性 · Run-log completeness

日期：2026-12-13 区域：workflow / background / runner

## 需求

用户要求（2026-12-13）：**工作流的日志数据要完整，禁止被截断**。经确认，范围限定在两类截断点，
落地方式选「只放宽数值，不改架构」：

1. 内容层的单行文本预览（`logPreview` 120/200 字、`.slice(0, 80)` 的 `ctx.emit('result', …)` 行、
   条件判定描述 80 字）；
2. 持久层对日志文本的 8KB 字符串裁剪（`MAX_PERSISTED_STRING`）。

**不在本次范围**（用户未勾选，保持现状）：

- `MAX_RUN_STEPS = 500` 步骤条数上限；
- `MAX_FINISHED = 30` / `MAX_STORED_RUN_BYTES = 1_500_000` 运行条数与键预算；
- `KEEP_FINISHED_VAR_RUNS = 3`、`MAX_RUN_VARS_CHARS = 32KB`、`MAX_RUN_VAR_KEYS = 200` 调试变量包上限；
- `read-page` 的 `maxChars` 正文截断（那是变量内容，不是日志行）；
- `task-chain.ts` 的 `MAX_OUTPUT_STRING` 跨任务交接包（有意保持窄预算）。

## 现有截断层与取证

日志生命周期：算子 `ctx.emit` → `running-tasks.addStep` → 看板轮询 / `finishRun` →
`task-store.recordFinishedRun` → `persistRuns` → 读取 `asRun` → `RunDetailModal` /
`log-view.formatRunLogText`。展示层（`log-view.tsx`）只折叠不裁剪，`buildTrace` 与
`formatRunLogText` 原样输出，**无数据丢失**；丢失只发生在下面三层。

| 层   | 位置                                                       | 现状                                                      | 结论                  |
| ---- | ---------------------------------------------------------- | --------------------------------------------------------- | --------------------- |
| 内容 | `src/background/workflow-engine/executors.ts:1152`         | `logPreview(value, max = 120)` 压成单行再截断             | 去掉长度上限          |
| 内容 | `executors.ts:1317/1990/2386/3039/3493`                    | `ctx.emit('result', x.slice(0, 80))`                      | 去掉截断              |
| 内容 | `condition-runtime.ts:364/374`                             | `…slice(0, 80)`                                           | 去掉截断              |
| 内容 | `server/src/executors.ts:135/780/1071/1167/1350/1890/2201` | 与扩展侧镜像的同名逻辑                                    | 同步落地（§5.6 锁步） |
| 采集 | `running-tasks.ts:308/434/442`                             | 步骤文本、summary、error 过 `capPersistedStrings(…, 8KB)` | 改用日志专用上限      |
| 持久 | `task-store.ts:311`                                        | 读路径再次按 8KB 裁剪步骤文本                             | 同步改用日志专用上限  |

### 为什么不直接删掉裁剪

`task-store.ts:47-55` 的注释是本次的硬约束：所有集合都在**同一个键**下整体重写，写不进数据目录时
落到 outbox fallback，而 fallback 拒绝超预算的单值——**被拒绝时丢的是整个键，不是那一条**。
所以日志文本仍需要一个上限，只是把它抬到真实工作流日志不可能触及的量级（1 MB / 条），
而不是 8 KB。整体键预算 `MAX_STORED_RUN_BYTES` 与按运行淘汰的逻辑保持不动，作为兜底。

`capPersistedStrings` 的默认值 `MAX_PERSISTED_STRING = 8KB` 继续服务**变量包与草稿**（那里可能真的
躺着几 MB 的 base64 截图），只新增一个日志专用数值，不新增第二套裁剪实现（§5.6）。

## 验收判据

- 一次循环工作流跑完，`[识别输出]` / `[表单输入]` / `result` 行显示完整原文，无 `…` 与
  `(N chars, truncated)` 标记；
- 一条超过 8KB（旧上限）但不超过 1MB 的日志行，在运行历史里重开仍是完整文本；
- 超过 1MB 的病态值仍留标记而不是拖垮整个运行日志键；
- 调试变量包的 32KB / 200 键 / 最近 3 次运行等上限**行为不变**（有测试锁住）；
- 步骤条数上限 500 的行为**不变**（有测试锁住）。
