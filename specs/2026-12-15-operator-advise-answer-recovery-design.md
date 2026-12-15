# 编辑器 AI 助手「读不出 JSON」失败的可恢复化 · Operator-advise answer recovery

日期：2026-12-15 · 状态：已实现（D0–D3 全部落地，见 §8 实现记录）
范围：`src/lib/workflow/operator-advise.ts`、`src/background/operator-advise-engine.ts`、
`src/workflow-editor/ai/OperatorChatDock.tsx`、`tests/operator-advise*.spec.ts`

## 1. 现象（用户原话）

> 现在AI助手经常会 报这个错误 `The AI answer was not a readable JSON object, so nothing was added.`
> `AI 助手未能给出结果`

编辑器浮动 AI 助手（OperatorChatDock）里越来越常见。用户看不到下一步该做什么，只能重发。

## 2. 取证：这条文案只有一个来源

- `src/background/operator-advise-engine.ts:453`：`parseOperatorAdviseReply(text, …)` 返回
  `null` 时的固定 reason（对话框把它当作 `failed` 回合渲染，附「AI 助手未能给出结果」）。
- 同一路径的截图重试分支（`:515`）另有一条「was not readable」。
- 因此问题不是传输层、不是 key、不是模型不可达：**模型答了，但答案不是可解析的 JSON**。

`parseOperatorAdviseReply`（`src/lib/workflow/operator-advise.ts:1286`）当前在以下任一情况返回 `null`：

1. 文本里找不到 `{`…`}`，或 `JSON.parse` 抛出；
2. `action` 不是 append/prepend/edit/replace；
3. `rawOps !== undefined && parseOperatorEditOps(...) === undefined`（ops 结构不合法）。

## 3. 为什么「经常」——按概率排序

1. **输出被截断**（最可能）。该请求不传 `max_tokens`（`defaultCallModel` 只传 thinking 与
   messages），长 JSON 被服务端默认上限或网关截断后是**合法前缀但不是完整 JSON**，`JSON.parse`
   必失败；`parseOperatorAdviseReply` 没有任何 `finish_reason === 'length'` 判定，也没有续写。
2. **答案前面/后面带散文**（「好的，这是结果：」+ JSON + 解释）。虽然截取了首个 `{` 到末个 `}`，
   但散文里出现**成对花括号**（`{…}` 示例）或 JSON 之后的解释里含 `}` 时，截取区间就被拉坏。
   注意 `parseOperatorAdviseReply` **没有**用 `unwrapFencedAnswer` 之外的处理：代码块外的散文不会剥除。
3. **JSON 本身不合法**：尾逗号、行内注释、单引号、未转义换行——模型手写大段 schema 时的常见错。
4. **ops 结构不合法**：`kind:"insert"` 缺 `anchorNodeId`/`side`；`patch` 写了无法识别的 `action`。
   这类在 `parseOperatorEditOps` 里直接 `return undefined` → 整个回合作废（`:1353`）。
5. **`action` 写错**：模型改用 `{action:"add"}` 之类，`parseOperatorAdviseReply` 视为违约 →
   整个回合作废（`:1304-1315`）。**这是最廉价的可恢复点：action 只影响单链落点，不该作废整答。**
6. 思考标签未剥离：`stripThinkBlocks` 已处理 `<think|thinking|thought|reasoning>`；若模型用别的
   标签名（如 `<analysis>`）则整段进入 `{}` 截取区间。

## 4. 设计（分三层，由便宜到贵）

### D1 本地容错解析（不花 token，先做）

- 剥除代码块外的散文：优先取 ` ```json ` 代码块内容；没有代码块时，用**括号配平**扫描
  （跳过字符串与转义）找到第一个完整平衡的 `{…}`，而不是首个 `{` 到末个 `}`。
- 解析失败时做**一次**本地修复重试：去掉尾逗号、`//` 与 `/* */` 注释、把智能引号还原为 `"`。
  修复只作用于待解析文本，不改模型原文（原文仍进 `raw` 供用户在「原始回复」里查看）。
- `action` 不认识时**不再作废整答**：按 `append` 继续，并在 `reply` 后追加一句「已按追加处理」
  （或复用既有警告行渲染）。依据：`action` 只决定单链落点，答出的 ops 才是实质。
- ops 行级容错：`insert` 缺 `anchorNodeId`/`side` 时尝试从 `nodeId`/缺省 `after` 推断；仍不合法
  才丢弃**该行**并把它记进 `rejected`，不再整答作废（与既有「行级拒绝」口径一致）。

### D2 一次「请重发 JSON」修复调用（花一次 token，仅在 D1 仍失败时）

- 用**同一条对话**再发一次请求：附带原始答案与固定指令
  「Your previous answer was not valid JSON. Return the same decision as ONE JSON object only.」
  并要求**只输出 JSON**。已有截取+配平后仍失败时才会走到这里。
- 编辑器已支持取消；该修复调用沿用同一个 `callModel`，计入同一 `attribution`。
- 失败即按今天的路径如实报错（不无限重试）。

### D3 截断感知与续写（针对成因 1）

- `streamModel` 已把 `finish_reason` 带回（`StreamResult.content` 之外的字段见实现）；当
  `finish_reason === 'length'` 或答案不均衡时，按与 `llm.ts` 既有续写同样的机制补一次续写
  （`continueOnLength` 已在 `streamCompletion` 实现，编辑器路径传 `continueOnLength: 1`）。
- 同时**显式传 `maxTokens`**（建议 4096，可配置）——不传时不同网关默认值差异极大，是截断的主因之一。

### 立即改文案（D0，必做）

现在的 reason 只说「解析不了」，用户无法判断是模型答歪还是参数被截断。改为可操作的双语文案：
例如「模型回复不是可用的 JSON（可能被截断或格式不符），已尝试自动修复；可在『原始回复』里查看并重试」。

## 5. 测试

| 文件                                   | 覆盖                                                                                                            |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `tests/operator-advise.spec.ts`        | 散文+花括号示例、尾逗号/注释/智能引号、`action` 不认识按 append、ops 行级容错、配平截取取第一个完整对象         |
| `tests/operator-advise-engine.spec.ts` | 第一次答案不可解析 → 发修复请求 → 第二次成功后正常返回 landing；两次都失败 → 今天的失败语义（含新文案）与 `raw` |
| `tests/llm-stream-retry.spec.ts`       | `continueOnLength` 在编辑器请求上生效（若 D3 实施）                                                             |

## 6. 验收

1. 构造「散文 + `json` 块 + 解释（含花括号）」的回答 → 能解析并落地；
2. 构造尾逗号/注释/单引号的回答 → 能解析；
3. 构造 `{"reply":"…","action":"add","ops":[…]}` → 落到追加并提示；
4. 构造截断的 ops（`finish_reason:length`）→ 续写或修复调用后成功；
5. 两次都不可解析 → 如实报错但文案可操作、`raw` 可见；
6. `pnpm typecheck` / `test` / `lint`（改动文件）/ `format:check` / `build` 全绿；真机在编辑器里
   用真实模型复现至少一次「散文+JSON」回答。

## 7. 排查提示（给用户）

若仍频频出现：先在设置里把编辑器使用的模型换成输出更守格式的模型；把「读取页面」开关关掉可
缩短上下文；在草稿对话框里点「原始回复」把模型原文发回，便于判断是截断还是格式歪。

## 8. 实现记录（2026-12-15）

- **D1 解析**：`src/lib/workflow/operator-advise.ts` 新增导出的 `jsonObjectFromModelAnswer`
  （围栏优先 → 括号配平扫描，跳过字符串与转义 → 首个「平衡且可解析」的对象；每个候选先原样、
  再经 `repairJsonBody` 修复：尾逗号、`//` 与 `/* */` 注释、弯引号→直引号，全部在字符串内外敏感）。
  `parseOperatorAdviseReply` 改为基于它；`action` 不认识时按 `append` 落地并带 `actionFallback`
  （编辑器黄字提示），不再作废整答。
- **ops 行级容错**：`insert` 缺 anchor 时继承答案顶层的 `anchorNodeId`/`selectedNodeId`，
  `side` 缺省 `after`；仍不可用的行被丢弃并以 `ops[<i>]: <原因>` 记入 `rejected`。真正致命的
  保留：完全无 JSON、`ops` 非数组/空、`patch` 无 `nodeId`、未知 `kind`、无任何可用行。
- **D2 修复回合**：`operator-advise-engine.ts` 的 `readAnswer`，同一次 `callModel`（同 attribution、
  同信号、同 `onDelta`），提示词 = 原提示 + 上一份答案（`<previous_answer>` 引用，上限 8000 字符），
  只允许一次；截图轮不再叠加修复。
- **D3 截断**：显式 `maxTokens: provider.maxTokens ?? 4096` + `continueOnLength: 1`
  （`StreamRequest` 已支持，无需改传输层）。
- **D0 文案（已被 D4 取代）**：最初把失败原因改成可操作句子并新增 `operatorAiFailedHint`；
  按用户后续要求（见下）该提示行已删除，改为「读不出就展示模型原文、不报错」。
- 测试：`tests/operator-advise.spec.ts`、`tests/operator-advise-engine.spec.ts`、
  `tests/model-transport.spec.ts`。新增用例在修复前 16 条失败，修复后全绿；既有
  「action 写错即整答作废」用例按新契约改写（未知 action 仍不会覆盖已知 action）。
- 遗留：修复回合在模型确实不会输出 JSON 时会让每次失败多花一次调用（只一次、不循环）；
  显式 `max_tokens` 对拒绝该参数的网关未经真机验证。

## 9. D4 读不出就展示模型原文（2026-12-15 用户追加要求）

用户原话：「回答读不出json 时 就直接给用户看模型的回答 不要报错」。

- **引擎**：`readAnswer` 的不可读分支不再产出错误文案，而是 `{ ok:false, prose }`；`advise()` 据此
  返回 `{ ok:true, unreadable:true, reply: <模型原文>, raw, proposals:[], rejected:[], page }`。
  仍保留**一次**修复回合（它只是抢救落地的机会，不是第二重失败态）；两份答案都不可读时
  **采用第一份**——那是模型真正对用户说的话，第二份是我们逼出来的一次补答。
  修复调用本身抛错也不升级为错误态（用户屏幕上已经有答案）。
- **编辑器**（`OperatorChatDock`）：`unreadable` 回合按**普通助手消息**渲染模型原文（正文可见，
  不进「原始回复」折叠），下方一行灰色说明「本次回答里没有可落到画布的步骤。」；
  不调用 `onApply`、不出现 Undo、不显示红色「AI 助手未能给出结果」。`hydrateTurns` 同步该标记，
  刷新后仍是普通消息。
- **真实浏览器证据**（Playwright + 未打包 `dist/` + 本地假模型端点，`tmp/` 脚本）：向
  `workflows.operatorAdvise` 发一次请求，假端点只回散文（「好的，我先帮你在浏览器里打开百度…」）→
  返回 `{ ok:true, unreadable:true, reply:<该散文>, proposals:[] }`；把端点改成不可达 → 仍是
  `{ ok:false, reason:"Cannot reach …" }`，错误态保留。
- **不变的**：真正的失败（没有可用模型 / 密钥错 / 网络错 / 取消）仍是红色错误 + 原因；
  `operatorAiFailedHint` 已从 en / zh 两侧删除。
- 测试：`tests/operator-advise-engine.spec.ts`（不可读 → ok+unreadable、第一份原文、修复抛错同论）、
  `tests/acceptance-operator-chat-dock.spec.tsx`（正文可见、无错误、无落地；传输失败仍红）、
  `tests/operator-chat-dock-history.spec.tsx`（刷新后仍是普通消息）。
