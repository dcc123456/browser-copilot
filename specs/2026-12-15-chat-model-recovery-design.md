# 对话模型调用恢复：出错不结束对话 · Chat model-call recovery

日期：2026-12-15 · 状态：实施中
范围：`src/lib/llm.ts`、`src/background/agent.ts`、`src/lib/i18n.ts`

## 1. 诉求（用户原话）

> 这个项目中 对话中 这样的报错
> `Cannot reach https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1/chat/completions: network error. Check the base URL, your network, and whether the endpoint allows browser-extension requests.`
> 不应该导致对话结束；应该要重新修改参数 或者跳过 让对话继续；包括模型断开 也要有模型重试逻辑

拆成四条可验收的行为：

1. 连接/流中断（含模型正在吐 tool call 时断开）要自动重试，不能一次断开就把整轮对话判死。
2. 传输层 10 次重连用尽后，面板对话仍不结束：继续等待/重试，直到恢复或用户按停止。
3. 模型拒绝本次请求参数时，改参数（去掉该参数 / 换可用模型）后继续，而不是报错收场。
4. 只有无法自愈的配置错误（密钥被拒、余额不足、上下文超长且压缩失败等）才按原路径报错结束。

## 2. 现状取证

- 报错文案来自 `src/lib/llm.ts` 的 `streamCompletion` catch：任何非 `AbortError` 的
  fetch/读流异常（Chromium 的 `TypeError: network error` 就是读流中断）被包成
  `LlmError(..., { transient: true })`。
- 已有的两层重试：
  - 传输层：`retry: { retries: 10, delayMs: 5000 }`（面板主循环传入），同一轮里断流会以
    「assistant 已输出文本 + 续写指令」续写；
  - 但 `resumable` 要求 `partial.toolCalls.length === 0`：**只要模型已经开始吐 tool call
    片段，断流立即成为终态**（`tests/llm-stream-retry.spec.ts` 现有用例
    `does not retry after a tool call was announced` 正是这个行为）。
- 传输层重试预算用尽后 `runAgentTurn` 把 `LlmError` 原样抛出，`background/index.ts`
  发 `error` 事件，面板追加错误条目并结束本轮（`ChatTab.tsx` 的 `case 'error'`）。
- 没有对 400/422 参数拒绝的自愈：`unsupported-thinking` 只有设置页 `testConnection`
  会用 `localizeLlmFailure` 换成提示，聊天里只会报错结束；`model` 不存在也不会换备选模型。
- 面板回合的判定：`deps.takeInterjections !== undefined && !deps.subAgent`
  （顶层交互回合；无人值守、定时任务、委派子 agent 保持 fail-fast）。

## 3. 设计

### 3.1 传输层（`src/lib/llm.ts`）

1. **tool call 断流可重试**：去掉 `partial.toolCalls.length === 0` 限制。半截 tool call
   从未被执行，重试时丢弃即可；已输出文本走既有续写路径。
   - 有文本 + 有半截 tool call：续写指令明确要求「若正在发 tool call，请重新发出完整调用」；
   - 无文本：整请求原样重发。
   - `SseAccumulator.toolCallCount` 若不再被使用则删除（§5.4）。
2. **干净关闭但无 `[DONE]` 也无 `finish_reason`** 的截断判定，在传入重试策略时也覆盖
   「只输出了 tool call」的情况（同样按可续写瞬态处理）。
3. **`StreamRequest.initialDelivered?: string`**：本轮对话此前已经显示给用户的文本（调用方
   在上一次 `streamCompletion` 失败后再次调用时传入）。首个 attempt 直接从它续写（assistant
   - 续写指令），返回值 `content` 含此前文本；没有已显示文本时省略。
     这样 agent 层的再重试不会重复或丢失已经流出的半截回答，复用的仍是同一套续写逻辑。
4. **`LlmError.code` 增加 `'model-unavailable'`**：`describeHttpFailure` 对 404 以及
   400/422 中明确指向「模型不存在/不支持」的 detail 打这个码（不能与
   `unsupported-thinking` 冲突，先判 thinking）。聊天层据此换备选模型。

### 3.2 agent 回合（`src/background/agent.ts`）

只在交互式顶层回合启用（`deps.takeInterjections !== undefined && !deps.subAgent`）；
其它调用方行为不变（传输层已有的 10×5s 重试仍在）。

`streamModelRound` 里包一层恢复循环（同一 `replyText` / `announced` / `summaryFilter` /
`totalUsage` 状态跨恢复保持）：

| 失败                                                        | 处理                                                                                                                                                   |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `AbortError`                                                | 原样抛出（用户停止 / 取消立即生效）                                                                                                                    |
| 上下文超长 400（`inputLimitFromError` 命中）                | 原样抛出，交给既有响应式压缩重试                                                                                                                       |
| `unsupported-thinking` 或其它 400/422 参数拒绝              | 依次降级：去掉 thinking → 去掉 temperature/max_tokens → 去掉 tools；每次降级后重发本回合并记住（本回合后续回合不再发送被拒参数）；无参数可降则原样抛出 |
| `model-unavailable` / 404                                   | 在 `provider.models` 里换下一个未试过的模型并重试；无备选则原样抛出                                                                                    |
| `error.transient`（网络 / 超时 / 429 / 5xx / 断流重连耗尽） | **不结束对话**：可中断退避等待（2s, 5s, 10s, 20s, 30s 封顶循环），发状态行，再调用；有已显示文本时带 `initialDelivered: replyText`；直到成功或用户取消 |
| 其它 `LlmError`（401/402/403 等）                           | 原样抛出，走既有错误结束路径                                                                                                                           |

- 参数降级与模型切换是「修改参数让对话继续」；成功恢复后保持该降级（避免每回合再撞一次 400）。
- 网络类失败递归重试是「不结束对话」；「跳过」体现为丢弃半截 tool call / 去掉不可用参数。
- 每次重试前发双语状态行，说明在等待多久或调整了什么（新增 i18n key）。
- 面板回合的可见结果：不再出现 `error` 条目结束本轮；恢复后回答照常写入历史、面板与续写
  文本连续无重复。

### 3.3 不做 / 边界

- 无人值守回合（定时任务、Feishu、workflow `ai-agent`、委派子 agent）不无限等待：
  它们有外部超时/调用方分类，保持 fail-fast。传输层的 10×5s 断流重试仍生效。
- 不自动切换 **其他 provider**：只换当前 provider 里用户已添加的 `models` 备选；跨 provider
  涉及计费/隐私，留给用户。
- 不改编辑器 AI 助手（`operator-advise-engine.ts`）的失败语义：它已有 10×10s 断流重连。
- 面板错误条目的 UI 与 fatal error 的本地化不变。

## 4. 测试

| 文件                                       | 覆盖                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/llm-stream-retry.spec.ts`           | tool call 片段后断流会重试（无文本重发 / 有文本续写并提示重发完整 tool call）、干净关闭含 tool call 视为截断、`initialDelivered` 续写与最终 content 拼接                                                                                                                                                                     |
| `tests/agent-model-recovery.spec.ts`（新） | 面板回合网络错误后自动重试并完成（无 error 事件、有状态行）；有半截文本时第二次请求带 `initialDelivered` 且历史不重复；`unsupported-thinking` 后请求去掉 thinking；400 参数拒绝逐级去掉 temperature/max_tokens/tools；404 切换到 `provider.models` 备选；取消/中止在退避中生效；401 仍报错；无人值守回合在传输层耗尽后仍抛出 |
| 真实 Chrome 探针（`tmp/`，不入库）         | 本地假 SSE 服务：① 吐半截 tool call 后断开 → 重连并完成整轮；② 连续失败超过传输层预算 → 对话不报错结束，恢复后出最终回答；③ 带 `reasoning_effort` 被 400 拒绝 → 去掉后继续                                                                                                                                                   |

## 5. 验收

1. 模拟中途断流（含 tool call 片段）后，面板继续输出、整轮完成、无重复文本；
2. 模拟端点连续不可达（超过 50s 传输层预算）后恢复，对话无 `error` 条目、最终回答正常出现；
   恢复前显示重试状态，停止按钮随时可结束等待；
3. 模拟 400 参数拒绝，请求去掉参数后成功，后续回合不再带该参数；
4. 模拟 404 模型不可用且有备选模型，自动切换后成功；
5. 401 等不可自愈错误行为不变；无人值守 / 子 agent 行为不变；
6. `pnpm typecheck`、`pnpm test`、`pnpm lint`、`pnpm format:check`、`pnpm build`、
   `pnpm server:typecheck`、`pnpm server:test` 全绿；`memory/2026-12-15.md` 与
   `memory/index.md` 今日行更新。

## 6. 证据（2026-12-15 实测）

**真实 Chrome（unpacked `dist/`，本地假 OpenAI 兼容 SSE 端点，`tmp/chat-model-recovery-probe.mjs`，
报告 `tmp/chat-model-recovery-probe-{before,after}.json`）**

| 场景                                         | 修复前（`tmp/chat-model-recovery-dist-before`）                                    | 修复后（本次 `dist/`）                                                                                                                                          |
| -------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| s1 吐半截 tool call 后断流                   | 面板 `error`：`Cannot reach …/chat/completions: network error …`，无重试，本轮结束 | 5s 后重发原请求（无续写文本），完整 tool call 被执行，半截 tool call 从未执行，最终回答渲染，无 error 条目                                                      |
| s2 连续 11 次 503/断流（穷尽传输层 1+10 次） | 第 11 次后 `error`：`Alpha request failed (503)`，本轮结束                         | 10 条 `Connection lost…(n/10)` 后出现 `Model request failed — retrying in 2s (attempt 1)…`，第 12 次请求成功，最终回答渲染，无 error 条目，等待期间面板一直存活 |
| s3 端点拒绝请求参数（400）                   | `error`：`Alpha request failed (400 Bad Request)…`，本轮结束                       | 状态行 `The model rejected the thinking setting — retrying without it…`，重试请求不再带 `reasoning_effort` 等字段，最终回答渲染，无 error 条目                  |

**门禁**：`pnpm typecheck`、`pnpm test`（560 文件 / 6364 用例）、`pnpm format:check`、`pnpm build`、
`pnpm server:typecheck`、`pnpm server:test`（16 文件 / 123 用例）全绿；改动文件 `eslint` 退出 0；
`pnpm lint` 全仓在本地受 gitignored `dist-firefox/`、`tmp/` 影响，按 CI 口径以干净检出为准。

**如实记录的限制**：

- s3 用的是通用 400 参数拒绝（额外注入未知键 `speed`）。`reasoning_effort` 的文案如果恰好是
  `Unsupported parameter …` 且 detail 里带 "supported with this model"，会被
  `isUnsupportedThinkingDetail` 判为 `unsupported-thinking`，而 `agent.ts` 在去掉 thinking 后
  已经没有任何字段可删，于是原样抛出——即「一句话写明 thinking 不支持、但实际又是该字段本身
  导致的 400」仍会报错结束。这是本模块既有的参数名匹配局限，本次未改（改动会牵动设置页
  `testConnection` 的同一分类器）。
- 连接可用但一直异常慢（网关只接受连接、不回任何数据）时页面显示的是传输层看门狗给出的通用
  文案（`stopped sending output: No output for 120 seconds`），而不是面板自己的重试文案；重试行为
  正确，只是措辞按传输层口径。
- 面板内「已写出一半的回复」在再次请求失败时的续写由 `initialDelivered` 保证（单测覆盖），真实
  浏览器探针覆盖的是「未出字就断」与「tool call 片段中断」两条。
