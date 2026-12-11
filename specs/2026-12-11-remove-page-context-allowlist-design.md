# 移除工作流的「目标站点白名单」（page-context 守卫）· 设计与计划

日期：2026-12-11 · 分支：`main`

## 1. 背景与决策

用户在编辑器/导出 JSON 里发现：工作流带一份**目标站点白名单**，`settings.pageContext = { origin, additionalOrigins[] }`。
运行时报错原文是「当前页面（A）不是该工作流的目标站点（B、C）」，但**编辑器没有任何入口**能改它，只能靠重新生成/修复
或手改 JSON。用户明确要求：**这种黑盒配置不要有**；经在场澄清，处理方式选定 **B：彻底删除白名单与站点门**
（不是"暴露成可编辑"），本次不做其它隐藏设置的顺带清理。

现状来源（全部是"记录出来的事实"被当成配置持久化）：

- `settings.pageContext` 由生成会话写入：`recordedPageContext(draft.originUrl, draft.actedOrigins)`
  （`src/background/operator-tool-handler.ts`），记录跨站点生成时实际操作过的 origin；
- 生成后修复 `page-context-reanchor` 也会改写它，用于把"记录锚点"挪到图自己导航去的站点；
- 运行时 `src/background/workflow-engine/engine.ts` 在每个触页节点前比对当前页面/导航目标，
  不在名单内就抛 `WRONG_ORIGIN` / `WRONG_PAGE`；
- 编辑器（`src/workflow-editor/**`）零命中：它不是用户配置，而是一份执行期证据，所以当年没有入口。

| 候选                                  | 结论     | 理由                                                                                                         |
| ------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------ |
| A. 暴露成可编辑的「目标站点」区块     | 否决     | 用户要的是删掉黑盒，不是再给它加一个入口；保留它等于保留一套"生成时自动产生、用户不理解的运行门"             |
| B. 保留但隐藏，只改报错文案           | 否决     | 黑盒仍在：门照旧会拦住用户手动改过图的运行                                                                   |
| C. 删除白名单字段 + 站点门 + 专用修复 | **采用** | 工作流在哪个站点运行，由图里可见的导航节点（`new-tab` / `open-url`）和用户当时打开的页面决定，不再有隐藏名单 |

### 为什么删除是安全的

这道门的两个失败模式都不健康：

1. **误拦**：生成会话只记录了"它实际做过什么"，一旦用户手工补了跨站点步骤、或生成后改了导航，名单就过期，
   而名单是隐藏的，用户无从修复——这正是 `page-context-reanchor` 修补复存在的原因，修复机器本身又是黑盒。
2. **假安全**：名单来自生成会话的观察，不校验图里的导航是否真的会去那里；一个图写着 `open https://evil.test`
   并不会因此获得许可，一个用户改过的图也不会失去许可。它证明不了"这次运行只会在预期站点动手"。

运行前仍有**可见**的保护，不受本次删除影响：

- `validateWorkflowForRun` 在"手动触发 + 无导航锚点 + 有 `generationOriginUrl`"时给出警告（提示先打开生成时的页面）；
- 运行开始时的同源提示（`run-workflow.ts`）写进 run log；
- `ensureNavigationAnchor` 在保存时给无导航的图补一个 `new-tab` 节点（可见、可编辑）。

## 2. 删除边界

**删除**（白名单与它专属的运行时/修复机器）：

- `src/lib/workflow/page-context.ts`（整个模块：fingerprint、`pageContextOf`、`recordedPageContext`、
  `checkPageContext`、`navigationDestinationOf`、`additionalOrigins` 归一化）。
- `src/lib/workflow/page-context-reanchor.ts`（整个模块：`pageContextReanchorCandidate` / `pageContextReanchorPatchSet`）。
- `WorkflowSettings.pageContext` 字段 + `asWorkflow` 白名单归一化 + 生成桥 summary 的 `pageContext` 输出。
- `WorkflowDraft.actedOrigins` + `operator-tool-run` 的采集 + compose 时的 `recordedContext` 写入。
- `engine.ts` 的 page-context 守卫（`expectedPageContext` / `pageContextCheckedForTab` / `getPageContext` 选项）。
- 失败词表与修复策略：`WRONG_ORIGIN` / `WRONG_PAGE`（`FailureCode`、`VerificationFailureType`）、
  `PAGE_CONTEXT_MISMATCH`（`WorkflowFailureType`）、`'wrong-origin'`（`WorkflowFailureKind`）、
  `RepairStrategy = 'page-context-reanchor'`、`SET_PAGE_CONTEXT_ORIGIN` 补丁操作、
  `PAGE_CONTEXT_MISMATCH → page-context-reanchor` 的首选策略映射、两条消息分类正则、恢复类别映射。
- `repair-verification.ts` 把 `pageContext` 计入"图自身 URL"的 haystack（`generationOriginUrl` 保留）；
  `seed-recall.ts` 从 `pageContext` 取站点信号的逻辑。
- 三个专用测试文件：`tests/page-context.spec.ts`、`tests/page-context-reanchor.spec.ts`、
  `tests/workflow-page-context-guard.spec.ts`。

**保留**（记录事实 / 可见提示，不是白名单）：

- `settings.generationOriginUrl`：生成会话第一次触页的 URL，用于 (a) 无导航图补 `new-tab` 锚点、(b) 运行前/保存时的
  可见提示、(c) Core 生成结果里的 provenance 字段。它不是运行门，任何地方都不会因为它拒绝执行。
- `RepairCandidate` 的其余策略、失败分类的其余词表（`NAVIGATION` 类别仍服务 `NAVIGATION_TIMEOUT`）。
- 服务器 Runner / 回放 fixture 里的 `generationOriginUrl`。

## 3. 辅助函数去向（不新建平行模块）

- `originOfUrl` 只剩 `seed-recall.ts` 一个消费者 → 迁到 `src/lib/pages.ts`（本来就是 chrome-free 的"页面/URL 规则"模块）。
- `isNavigationBlock` 只剩 `operator-tool-run.ts` 的"这个算子是否触页、要记录 originUrl"一处 →
  并入 `src/lib/workflow/runnability.ts`（该模块已经拥有"哪些块自己打开页面"的 `NAVIGATION_BLOCK_IDS`，
  顺带把历史 id `open-url` 合进同一集合，消除第二份定义）。
- `navigationDestinationOf` / `checkPageContext` / `pageContextOf` / `recordedPageContext` 无消费者，直接删除。

## 4. 数据迁移

不 bump `SCHEMA_VERSION`，理由与 `2026-11-11-remove-job-blacklist-plan.md` 相同：

- `asWorkflow`（`src/lib/workflow/storage.ts`）是**逐字段白名单构造**：旧工作流 JSON 里的 `settings.pageContext`
  读取时被静默忽略，不报错；下一次保存基于归一化结果写回，残留键自然消失。
- `asPersistedDraft`（`src/lib/workflow/draft-storage.ts`）本来就没有透传 `originUrl` / `actedOrigins`，
  删掉 `actedOrigins` 字段对已持久化草稿无影响。
- 旧运行日志里残留的 `WRONG_ORIGIN: …` 文本仍按普通未分类错误显示（分类器不再有对应规则），不迁移、不重写历史。

## 5. 改动清单（全量检索，排除 node_modules/dist/tmp/releases）

源码 28 个文件：

| 文件                                                         | 改动                                                         |
| ------------------------------------------------------------ | ------------------------------------------------------------ |
| `src/lib/workflow/page-context.ts`                           | 整文件删除                                                   |
| `src/lib/workflow/page-context-reanchor.ts`                  | 整文件删除                                                   |
| `src/lib/pages.ts`                                           | 迁入 `originOfUrl`                                           |
| `src/lib/workflow/runnability.ts`                            | 导出 `isNavigationBlock`，导航块集合合并 `open-url`          |
| `src/lib/workflow/types.ts`                                  | 删 `WorkflowSettings.pageContext`                            |
| `src/lib/workflow/storage.ts`                                | 删 `pageContext` 归一化与白名单行                            |
| `src/lib/workflow/draft-types.ts`                            | 删 `WorkflowDraft.actedOrigins`                              |
| `src/background/operator-tool-handler.ts`                    | 删 `recordedPageContext` 写入                                |
| `src/background/operator-tool-run.ts`                        | 删 `actedOrigins` 采集；改用 `runnability.isNavigationBlock` |
| `src/background/workflow-engine/engine.ts`                   | 删守卫、`getPageContext` 选项、相关 import                   |
| `src/background/workflow-engine/run-workflow.ts`             | 删 `getPageContext` 实现（保留同源提示）                     |
| `src/background/workflow-engine/failure-classifier.ts`       | 更新分类优先级注释                                           |
| `src/background/workflow-generation-bridge.ts`               | 删 summary `pageContext` 与 `PageContextFingerprint` import  |
| `src/background/workflow-engine/repair/unified-debug.ts`     | 删确定性 reanchor 分支与 import                              |
| `src/background/workflow-engine/repair/generation-repair.ts` | 同上                                                         |
| `src/background/workflow-engine/auto-repair/orchestrator.ts` | 删 `page-context-reanchor` 策略分支与 import                 |
| `src/lib/workflow/repair-candidate.ts`                       | 删 `settingsPatch` 与 `page-context-reanchor` 策略           |
| `src/lib/workflow/repair/patch-engine.ts`                    | 删 `SET_PAGE_CONTEXT_ORIGIN` 校验/应用/`isCanonicalOrigin`   |
| `src/lib/workflow/repair/types.ts`                           | 删补丁 kind 与 `WRONG_ORIGIN` / `WRONG_PAGE` 失败类型        |
| `src/lib/workflow/repair/failure-classifier.ts`              | 删两条消息规则                                               |
| `src/lib/workflow/repair/recovery-model.ts`                  | 删两张映射表里的 `WRONG_ORIGIN` / `WRONG_PAGE` 行            |
| `src/lib/workflow/repair-session.ts`                         | 删 `page-context-reanchor` 策略                              |
| `src/lib/workflow/repair-policy.ts`                          | 删 S1.5 注释与 `PAGE_CONTEXT_MISMATCH` 映射                  |
| `src/lib/workflow/repair-verification.ts`                    | 删 `pageContext` haystack（保留 `generationOriginUrl`）      |
| `src/lib/workflow/seed-recall.ts`                            | 站点信号只取 `generationOriginUrl` + `trigger.urlPattern`    |
| `src/lib/workflow/failure-code.ts`                           | 删两个 code、承重表行、`FAILURE_CODES` 项                    |
| `src/lib/workflow/failure-taxonomy.ts`                       | 删 `'wrong-origin'` kind 与两张映射表行                      |
| `src/lib/workflow/failure-classification.ts`                 | 删 `PAGE_CONTEXT_MISMATCH` 类型/策略/正则/适配分支           |

测试：删 3 个专用 spec，更新 `operator-draft-graph` / `workflow-generation-bridge` / `workflow-storage` /
`marketplace-sanitize` / `seed-recall` / `repair/unified-debug` / `failure-classification` / `failure-taxonomy` /
`recovery-model` / `repair-policy-ladder`。

文档：本文件；历史 spec 与 `docs/browser-copilot-workflow-ai-executable-plan.md` 保留（它们是当时的记录，不重写）。
`specs/Browser-Copilot_Coding-Agent_Workflow-Reliability_Spec.md` 里 "wrong-origin accidental action = 0"
这条指标随能力一起退役，不改写历史 spec；可靠性 fixture 的 R10 改为"错误站点上 strict 也如实报告定位失败"
的行为证据（`specs/reliability-fixtures/scenarios.ts`）。

## 6. 验收

- `pnpm typecheck` / `test` / `lint` / `format:check` / `build` 全绿；`pnpm server:typecheck` / `server:test` 绿
  （`src/lib/**` 被 Runner 白名单覆盖，删除后必须确认无越界引用）。
- 全仓库（排除 dist/tmp/releases/node_modules）`pageContext` / `page-context` / `WRONG_ORIGIN` / `WRONG_PAGE` /
  `PAGE_CONTEXT_MISMATCH` / `wrong-origin` / `page-context-reanchor` / `SET_PAGE_CONTEXT_ORIGIN` /
  `recordedPageContext` / `additionalOrigins` / `actedOrigins` 零命中（本设计文档与历史 spec/docs 除外）。
- 旧工作流 JSON 带 `settings.pageContext` 时：读取不报错，保存后该键消失，运行不再因站点不同被拒
  （`tests/workflow-storage.spec.ts` 的 "drops a legacy target-site allowlist" 用例锁定该迁移行为）。
- 运行行为变化：不再出现「不是该工作流的目标站点」的硬失败；同源提示与无锚点警告照旧出现。
- 无残留死导出、无未使用 import（`noUnusedLocals` 兜底）。
